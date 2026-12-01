// The pipeline of one call, as the local Python pipeline (main.py process_pipeline) ran it, split into resumable steps:
//
//   uploading     the audio from R2 to AssemblyAI, transcript job submitted          -> transcribing
//   transcribing  poll AssemblyAI; an empty transcript fails the call                 -> summarizing
//   summarizing   Gemini summary, then action items (their failure is non-fatal)      -> writing, or done (no account)
//   writing       Salesforce, each step checkpointed in calls.write:                  -> done
//                   1. call Task  2. ContentNote  3. ContentDocumentLink  4. overdue follow-ups  5. action Tasks
//
// advance(env, ref) runs as many steps as it can now. It is started right after an upload and a retry, and by the cron
// every minute for whatever is still open. A lease (calls.lease_until) makes sure two invocations never work on the same
// call at once, so AssemblyAI, Gemini and Salesforce are never asked twice for the same step.
//
// Errors: a transient one (network, 5xx, 429) leaves the step in place for the next tick, up to MAX_ATTEMPTS; anything
// else fails the call at that step with a Dutch message, and POST retry resumes at exactly that step.

import { poll, ServiceError, submit } from './assemblyai.js'
import { extractActions, summarize } from './gemini.js'
import {
  actionTaskPayload,
  callTaskPayload,
  createSalesforce,
  dryRun,
  hasTarget,
  isFollowupSubject,
  linkPayload,
  lostTaskSoql,
  noteRecord,
  overdueFollowupsSoql,
  readsOn,
  SalesforceError,
  sfWrite,
} from './salesforce.js'
import { amsterdamDate, isSfId, nowIso, parseJson } from './util.js'

export const MAX_ATTEMPTS = 3
export const LEASE_MS = 5 * 60_000
const OPEN = ['uploading', 'transcribing', 'summarizing', 'writing']

const get = (env, ref) => env.DB.prepare('SELECT * FROM calls WHERE client_ref = ?').bind(ref).first()

async function patch(env, ref, fields) {
  const keys = Object.keys(fields)
  const sets = keys.map((k) => `${k} = ?`).join(', ')
  await env.DB.prepare(`UPDATE calls SET ${sets}, updated_at = ? WHERE client_ref = ?`).bind(...keys.map((k) => fields[k]), nowIso(), ref).run()
}

async function takeLease(env, ref) {
  const now = Date.now()
  const r = await env.DB.prepare('UPDATE calls SET lease_until = ? WHERE client_ref = ? AND (lease_until IS NULL OR lease_until < ?)').bind(now + LEASE_MS, ref, now).run()
  return Boolean(r.meta?.changes)
}

const releaseLease = (env, ref) => env.DB.prepare('UPDATE calls SET lease_until = NULL WHERE client_ref = ?').bind(ref).run()

/** The follow-up date as process_pipeline picks it: the due date of the last follow-up call among the actions. */
export function followUpDateOf(actions) {
  let date = null
  for (const a of actions ?? []) if (a?.is_follow_up_call && a.due_date) date = a.due_date
  return date
}

// ---------- the steps ----------

async function stepUpload(env, row) {
  const obj = await env.AUDIO.get(row.audio_key)
  if (!obj) throw new ServiceError('De opname staat niet meer in de opslag. Stuur hem opnieuw vanuit CallBridge.', false)
  const id = await submit(env, obj.body, obj.size)
  await patch(env, row.client_ref, { aai_id: id, status: 'transcribing', attempts: 0, error: null })
  return true
}

async function stepTranscribe(env, row) {
  if (!row.aai_id) {
    await patch(env, row.client_ref, { status: 'uploading' })
    return true
  }
  const r = await poll(env, row.aai_id)
  if (r.status === 'processing') return false
  if (r.status === 'error') {
    // The job itself failed: a retry submits the audio again.
    await patch(env, row.client_ref, { aai_id: null })
    throw new ServiceError(r.error, false)
  }
  if (!String(r.transcript.full_text ?? '').trim()) {
    await patch(env, row.client_ref, { aai_id: null })
    throw new ServiceError('Leeg transcript: AssemblyAI hoorde geen spraak in de opname.', false)
  }
  await patch(env, row.client_ref, { transcript: JSON.stringify(r.transcript), status: 'summarizing', attempts: 0, error: null })
  return true
}

async function stepSummarize(env, row) {
  const transcript = parseJson(row.transcript, {})
  const today = amsterdamDate()
  let summary = row.summary
  if (!summary) {
    summary = await summarize(env, transcript.full_text, today)
    await patch(env, row.client_ref, { summary, attempts: 0 })
  }
  let actions = []
  try {
    actions = await extractActions(env, summary, today)
  } catch (e) {
    // As main.py: a failed extraction is non-fatal; a transient one is worth the next tick.
    if (e instanceof ServiceError && e.transient && row.attempts + 1 < MAX_ATTEMPTS) throw e
    console.warn(`action extraction failed (non-fatal) for ${row.client_ref}`)
  }
  const contact = parseJson(row.contact)
  const next = hasTarget(contact) ? 'writing' : 'done'
  await patch(env, row.client_ref, { actions: JSON.stringify(actions), follow_up_date: followUpDateOf(actions), status: next, attempts: 0, error: null })
  return next === 'writing'
}

async function stepWrite(env, row) {
  const ref = row.client_ref
  const contact = parseJson(row.contact)
  const transcript = parseJson(row.transcript, {})
  const actions = parseJson(row.actions, []) ?? []
  const w = parseJson(row.write, {}) ?? {}
  const sf = readsOn(env) || !dryRun(env) ? createSalesforce(env) : null
  const save = async (change) => {
    Object.assign(w, change)
    await patch(env, ref, { write: JSON.stringify(w) })
  }
  // A write that started in dry-run and now runs live starts over: fake DRYRUN ids must never reach Salesforce.
  if (w.dryRun === true && !dryRun(env)) {
    for (const k of Object.keys(w)) delete w[k]
  }
  if (w.dryRun === undefined) await save({ dryRun: dryRun(env) })
  // Live writes only for records the Worker looked up itself: with reads off a picked id is unchecked.
  if (!dryRun(env) && !readsOn(env)) throw new SalesforceError('Echt schrijven vraagt SF_READS=on, zodat het gekozen Salesforce-record eerst gecontroleerd is.', false)
  const callDate = amsterdamDate(row.started_at)
  let ownerId = null
  const owner = async () => (ownerId ??= await sf.userId())

  // 1. The call Task. A create whose answer was lost is looked up before it is tried again (the cockpit rule).
  if (!w.taskId) {
    let taskId = null
    if (w.taskAttemptAt && !w.dryRun && sf) {
      const key = contact?.type !== 'Account' && isSfId(contact?.id) ? contact.id : contact.accountId
      taskId = (await sf.query(lostTaskSoql(key, w.taskAttemptAt, await owner())))[0]?.Id ?? null
    }
    if (!taskId) {
      await save({ taskAttemptAt: nowIso() })
      const payload = callTaskPayload({ contact, summary: row.summary, durationSec: transcript.audio_duration, direction: row.direction, callDate, followUpDate: row.follow_up_date })
      taskId = await sfWrite(env, sf, ref, 'create', 'Task', payload)
    }
    await save({ taskId, taskAttemptAt: null })
  }
  // 2. The transcript note.
  if (!w.noteId) {
    const noteId = await sfWrite(env, sf, ref, 'create', 'ContentNote', noteRecord({ fullText: transcript.full_text, contact, phone: row.phone, callDate }))
    await save({ noteId })
  }
  // 3. The note on the Task.
  if (!w.noteLinked) {
    await sfWrite(env, sf, ref, 'create', 'ContentDocumentLink', linkPayload(w.noteId, w.taskId))
    await save({ noteLinked: true })
  }
  // 4. Overdue follow-up reminders on the person (complete_due_followup_tasks). Never fatal, as in Python.
  if (!w.followupsDone) {
    const completed = []
    const who = contact?.type !== 'Account' && isSfId(contact?.id) ? contact.id : null
    let note = null
    if (!who) note = 'geen persoon (WhoId) bij dit gesprek'
    else if (!sf || !readsOn(env)) note = 'overgeslagen: Salesforce lezen staat uit (SF_READS)'
    else {
      try {
        for (const r of await sf.query(overdueFollowupsSoql(who, await owner()))) {
          if (!isSfId(r?.Id) || !isFollowupSubject(r.Subject)) continue
          await sfWrite(env, sf, ref, 'update', 'Task', { Status: 'Completed' }, r.Id)
          completed.push(r.Id)
        }
      } catch {
        note = 'mislukt (niet fataal)'
        console.warn(`follow-ups failed (non-fatal) for ${ref}`)
      }
    }
    await save({ followupsDone: true, followupsCompleted: completed, followupsNote: note })
  }
  // 5. A Task per action item that is not the follow-up call (that one rides on the call Task's follow-up date).
  const done = { ...(w.actionTaskIds ?? {}) }
  for (const [i, a] of actions.entries()) {
    if (a.is_follow_up_call || done[String(i)]) continue
    done[String(i)] = await sfWrite(env, sf, ref, 'create', 'Task', actionTaskPayload(contact, a.description, a.due_date))
    await save({ actionTaskIds: { ...done } })
  }
  await patch(env, ref, { status: 'done', attempts: 0, error: null })
  return false
}

const STEPS = { uploading: stepUpload, transcribing: stepTranscribe, summarizing: stepSummarize, writing: stepWrite }

/** Runs the open steps of one call. Never throws; returns the final row. */
export async function advance(env, ref) {
  if (!(await takeLease(env, ref))) return null
  try {
    for (let i = 0; i < 8; i++) {
      const row = await get(env, ref)
      if (!row || !OPEN.includes(row.status)) return row
      try {
        if (!(await STEPS[row.status](env, row))) return await get(env, ref)
      } catch (e) {
        const transient = (e instanceof ServiceError || e instanceof SalesforceError) && e.transient
        const message = e instanceof ServiceError || e instanceof SalesforceError ? e.message : 'Onverwachte fout in de verwerking.'
        if (!(e instanceof ServiceError || e instanceof SalesforceError)) console.error(`pipeline ${ref} ${row.status}: ${e?.stack ?? e}`)
        const attempts = (row.attempts ?? 0) + 1
        if (transient && attempts < MAX_ATTEMPTS) await patch(env, ref, { attempts, error: message })
        else await patch(env, ref, { status: 'failed', failed_step: row.status, error: message, attempts })
        console.warn(`pipeline ${ref} ${row.status}: ${transient && attempts < MAX_ATTEMPTS ? 'will retry' : 'failed'}`)
        return await get(env, ref)
      }
    }
    return await get(env, ref)
  } finally {
    await releaseLease(env, ref)
  }
}

/** The cron: every open call one round further, oldest first. */
export async function tick(env, limit = 25) {
  const rows = (await env.DB.prepare(`SELECT client_ref FROM calls WHERE status IN (${OPEN.map(() => '?').join(',')}) ORDER BY updated_at LIMIT ?`).bind(...OPEN, limit).all()).results ?? []
  for (const r of rows) await advance(env, r.client_ref)
  return rows.length
}
