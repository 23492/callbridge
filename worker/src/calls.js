// The callbridge/v1 routes (docs/worker-contract.md). Every answer is the cockpit envelope { ok, data | error, at }.
//
//   v1(request, env, ctx, parts)   one request below /api/callbridge/v1/ (or /cockpit/api/callbridge/v1/)
//   callView(row)                  GET calls/<client_ref>: the record as CallBridge reads it
//   retryCall(env, ctx, ref)       POST calls/<client_ref>/retry, also used by the status page
//
// Idempotency: calls.client_ref is the primary key. POST calls claims it with INSERT ... ON CONFLICT DO NOTHING before
// the audio is stored, so the same recording is never processed twice; a known client_ref is answered from D1 without
// reading the audio part. The audio streams to R2 (multipart upload, 8 MiB parts) and through a SHA-256 on the way.

import { bearerOf, pair, requireAppAccess, verifyClient } from './access.js'
import { boundaryOf, MultipartError, readMultipart } from './multipart.js'
import { advance } from './pipeline.js'
import { ContactError, createSalesforce, dryRun, hasTarget, isTestCall, TEST_CALL_LINE, RECORD_TYPES, DIRECTIONS, resolveContact, sanitizePhone, targetOf } from './salesforce.js'
import { handleTest } from './testroutes.js'
import { HttpError, isClientRef, isSfId, json, nowIso, parseJson, randomId, hex } from './util.js'

export const VERSION = '0.1.0'
export const MAX_BYTES = 95 * 1024 * 1024
export const PART_BYTES = 8 * 1024 * 1024
export const ACCEPTED_EXTENSIONS = Object.freeze(['.m4a', '.mp3', '.wav', '.mp4', '.mov', '.webm'])
export const ACCEPTED_MIME = Object.freeze(['audio/mp4', 'audio/x-m4a', 'audio/m4a', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/wave', 'video/mp4', 'audio/webm', 'video/webm', 'video/quicktime'])
export const BAD_TYPE = 'Dit bestandstype wordt niet ondersteund. Kies .m4a, .mp3, .wav, .mp4, .mov of .webm.'
const mb = (n) => (n / 1024 / 1024).toFixed(1).replace('.', ',')
export const tooLargeLine = (bytes, max = MAX_BYTES) => `Dit bestand is te groot (${mb(bytes)} MB). Het maximum is ${mb(max)} MB.`

export const LINES = Object.freeze({
  switchOff: 'Verwerken via de CallBridge-server staat uit.',
  unauthorized: 'CallBridge is niet gekoppeld aan de server. Koppel opnieuw.',
  refused: 'Dit verzoek hoort niet bij CallBridge.',
  badRequest: 'Het verzoek mist een veld of heeft een veld in de verkeerde vorm.',
  notFound: 'Dit gesprek kent de server niet.',
  busy: 'Dit gesprek wordt al ontvangen.',
  pairFailed: 'De koppelcode klopt niet of is verlopen. Maak een nieuwe code op de statuspagina.',
  salesforce: 'Salesforce gaf geen antwoord. Probeer het later opnieuw.',
  noRecord: 'Het gekozen Salesforce-record bestaat niet.',
  notFailed: 'Dit gesprek is niet mislukt.',
  storage: 'De server kon de opname niet opslaan.',
  interrupted: 'De opname kwam niet volledig aan. Stuur hem opnieuw.',
})

export const ok = (status, data, extra = {}) => json(status, { ok: true, data, at: nowIso(), ...extra })
export const fail = (status, code, message, extra = {}, headers = {}) => json(status, { ok: false, error: { code, message }, at: nowIso(), ...extra }, headers)
/**
 * The app (Core/DSHProtocol.swift classifyDSHResponse, step 3) reads a WWW-Authenticate header starting with
 * "Cloudflare-Access" as accessMissing: it pauses the queue with "Log in bij DSH" and keeps the recording. A JSON 403
 * without it would read as rejected and fail the session, so every Access refusal of the Worker carries the header.
 */
export const ACCESS_CHALLENGE = { 'www-authenticate': 'Cloudflare-Access realm="callbridge"' }

/** A request that looks like it came from a browser or carries a page token. */
export function refusedRequest(request, url) {
  if (url.searchParams.has('t')) return true
  if (request.headers.get('origin') !== null) return true
  const site = request.headers.get('sec-fetch-site')
  return site !== null && site !== 'none'
}

export function checkFile({ fileName, mimeType, size }) {
  const name = String(fileName ?? '').toLowerCase()
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : ''
  const mime = String(mimeType ?? '').split(';')[0].trim().toLowerCase()
  if (!ACCEPTED_EXTENSIONS.includes(ext) || !ACCEPTED_MIME.includes(mime)) return { status: 415, code: 'bad_type', message: BAD_TYPE }
  if (size > MAX_BYTES) return { status: 413, code: 'too_large', message: tooLargeLine(size) }
  return null
}

// ---------- the view ----------

const write = (row) => parseJson(row?.write, {}) ?? {}

/** status and step as CallBridge reads them. */
export function statusOf(row) {
  const s = row.status
  // summarizing with a job: the call waits for the Orca bot (jobs.js). The app keeps reading status summarizing.
  if (s === 'summarizing' && row.summary_job_id) return { status: s, step: 'waiting_for_summary' }
  if (s === 'uploading' || s === 'transcribing' || s === 'summarizing' || s === 'writing') return { status: s, step: s }
  if (s === 'failed') return { status: 'failed', step: row.failed_step || 'unknown' }
  if (s === 'done') {
    const contact = parseJson(row.contact)
    if (!hasTarget(contact)) return { status: 'done', step: 'waiting_for_account' }
    // Dry-run: nothing was logged in Salesforce. Step dry_run and no taskId, so CallBridge keeps the recording.
    if (write(row).dryRun) return { status: 'done', step: 'dry_run' }
    return { status: 'done', step: 'done' }
  }
  return { status: 'failed', step: 'unknown' }
}

export function callView(row) {
  if (row.status === 'duplicate') {
    return { id: null, clientRef: row.client_ref, status: 'duplicate', step: 'duplicate', duplicateOf: row.duplicate_of, taskId: write(row).taskId ?? null, noteId: null, actionTaskIds: [], error: null, retry: false }
  }
  const { status, step } = statusOf(row)
  const w = write(row)
  const real = !w.dryRun
  const contact = parseJson(row.contact)
  return {
    id: row.id,
    clientRef: row.client_ref,
    status,
    step,
    taskId: real ? w.taskId ?? null : null,
    noteId: real ? w.noteId ?? null : null,
    actionTaskIds: real ? Object.values(w.actionTaskIds ?? {}).filter(isSfId) : [],
    contact: contact ? { type: contact.type, id: contact.id, name: contact.name } : null,
    account: contact && isSfId(contact.accountId) ? { id: contact.accountId, name: contact.accountName ?? '' } : null,
    error: status === 'failed' ? row.error ?? null : null,
    retry: status === 'failed',
  }
}

export const getCall = (env, ref) => env.DB.prepare('SELECT * FROM calls WHERE client_ref = ?').bind(ref).first()

// ---------- POST calls ----------

const textOf = (v) => (typeof v === 'string' ? v.trim() : '')

/** Text fields of an upload, checked as the cockpit did. null when one is missing or malformed. */
export function fieldsOf(f) {
  const phone = sanitizePhone(f.phone_number).slice(0, 32)
  const direction = DIRECTIONS.includes(textOf(f.direction)) ? textOf(f.direction) : null
  const t = Date.parse(textOf(f.started_at))
  const startedAt = Number.isFinite(t) ? new Date(t).toISOString() : null
  const sfId = textOf(f.salesforce_id) || null
  const sfType = textOf(f.salesforce_type) || null
  if (!direction || !startedAt || (!phone && !sfId) || (sfId && (!isSfId(sfId) || !RECORD_TYPES.includes(sfType))) || (!sfId && sfType)) return null
  return { phone, direction, startedAt, sfId, sfType }
}

/** An R2 multipart upload fed in fixed 8 MiB parts (R2 wants equal parts but the last), plus a SHA-256 on the way. */
function audioSink(env, key, mimeType) {
  let upload = null
  let pending = []
  let pendingBytes = 0
  const parts = []
  const digest = new crypto.DigestStream('SHA-256')
  const hashWriter = digest.getWriter()
  async function flush(final) {
    while (pendingBytes >= PART_BYTES || (final && pendingBytes > 0)) {
      const n = Math.min(PART_BYTES, pendingBytes)
      const chunk = new Uint8Array(n)
      let off = 0
      while (off < n) {
        const head = pending[0]
        const take = Math.min(head.length, n - off)
        chunk.set(head.subarray(0, take), off)
        off += take
        if (take === head.length) pending.shift()
        else pending[0] = head.subarray(take)
      }
      pendingBytes -= n
      upload ??= await env.AUDIO.createMultipartUpload(key, { httpMetadata: { contentType: mimeType } })
      parts.push(await upload.uploadPart(parts.length + 1, chunk))
    }
  }
  return {
    async write(chunk) {
      await hashWriter.write(chunk)
      pending.push(chunk)
      pendingBytes += chunk.length
      await flush(false)
    },
    async end() {
      await flush(true)
      await hashWriter.close()
      if (upload) await upload.complete(parts)
      return hex(await digest.digest)
    },
    async abort() {
      pending = []
      await hashWriter.abort().catch(() => {})
      if (upload) await upload.abort().catch(() => {})
    },
  }
}

async function receive(request, env, ctx) {
  if (env.CALLBRIDGE_SWITCH !== 'live') return fail(503, 'switch_off', LINES.switchOff)
  const boundary = boundaryOf(request.headers.get('content-type'))
  if (!boundary) return fail(400, 'bad_request', LINES.badRequest)
  const length = Number(request.headers.get('content-length'))
  if (Number.isFinite(length) && length > MAX_BYTES + 64 * 1024) return fail(413, 'too_large', tooLargeLine(length))

  let ref = null
  let known = null
  let sink = null
  let fields = null
  let key = null
  let sha256 = null
  let parsed
  try {
    parsed = await readMultipart(request.body, {
      boundary,
      maxFileBytes: MAX_BYTES,
      onFile: async ({ fields: f, name, fileName, mimeType }) => {
        ref = textOf(f.client_ref)
        if (name !== 'audio' || !isClientRef(ref)) return { refuse: { status: 400, code: 'bad_request', message: LINES.badRequest } }
        known = await getCall(env, ref)
        if (known) return { skip: true }
        fields = fieldsOf(f)
        if (!fields) return { refuse: { status: 400, code: 'bad_request', message: LINES.badRequest } }
        const refused = checkFile({ fileName, mimeType, size: 0 })
        if (refused) return { refuse: refused }
        key = `audio/${ref}/${crypto.randomUUID()}`
        sink = audioSink(env, key, String(mimeType).split(';')[0].trim().toLowerCase())
        return {
          write: (chunk) => sink.write(chunk),
          end: async () => {
            sha256 = await sink.end()
          },
        }
      },
    })
  } catch (e) {
    await sink?.abort()
    if (key) await env.AUDIO.delete(key).catch(() => {})
    if (e instanceof MultipartError && e.code === 'too_large') return fail(413, 'too_large', tooLargeLine(MAX_BYTES + 1))
    if (e instanceof MultipartError) return fail(400, 'bad_request', e.message)
    console.warn(`callbridge receive failed: ${e?.name ?? 'error'}`)
    return fail(400, 'interrupted', LINES.interrupted)
  }
  if (known) return ok(200, callView(known))
  if (parsed.refused) return fail(parsed.refused.status, parsed.refused.code, parsed.refused.message)
  if (!parsed.file || parsed.file.size === 0) {
    if (key) await env.AUDIO.delete(key).catch(() => {})
    return fail(400, 'bad_request', LINES.badRequest)
  }
  return register(env, ctx, { ref, fields, file: parsed.file, key, sha256 })
}

async function register(env, ctx, { ref, fields, file, key, sha256 }) {
  const dropAudio = () => env.AUDIO.delete(key).catch(() => {})
  let found
  try {
    found = await resolveContact(env, createSalesforce(env), { salesforceId: fields.sfId, salesforceType: fields.sfType, phone: fields.phone })
  } catch (e) {
    await dropAudio()
    if (e instanceof ContactError) return fail(422, 'not_found', LINES.noRecord)
    console.warn(`callbridge contact lookup failed: ${e?.name ?? 'error'}`)
    return fail(503, 'salesforce', e?.code === 'login_revoked' ? e.message : LINES.salesforce)
  }
  const contact = found.contact
  const target = targetOf(contact)
  const now = nowIso()

  // The same audio on the same Salesforce record under another client_ref that is not failed: a duplicate.
  if (target) {
    const other = await env.DB.prepare("SELECT * FROM calls WHERE sha256 = ? AND target = ? AND client_ref != ? AND status NOT IN ('failed', 'duplicate') ORDER BY created_at LIMIT 1").bind(sha256, target, ref).first()
    if (other) {
      await dropAudio()
      const taskId = write(other).dryRun ? null : write(other).taskId ?? null
      await env.DB.prepare("INSERT INTO calls (client_ref, id, created_at, updated_at, status, direction, started_at, phone, sha256, target, duplicate_of, write) VALUES (?, ?, ?, ?, 'duplicate', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (client_ref) DO NOTHING")
        .bind(ref, randomId('dup'), now, now, fields.direction, fields.startedAt, fields.phone, sha256, target, other.client_ref, JSON.stringify(taskId ? { taskId } : {}))
        .run()
      return ok(200, callView(await getCall(env, ref)))
    }
  }

  const id = randomId('trx')
  const claim = await env.DB.prepare(
    `INSERT INTO calls (client_ref, id, created_at, updated_at, status, phone, direction, started_at, sf_id, sf_type, contact, via, sha256, target, file_name, mime, size, audio_key)
     VALUES (?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (client_ref) DO NOTHING`,
  )
    .bind(ref, id, now, now, fields.phone, fields.direction, fields.startedAt, fields.sfId, fields.sfType, contact ? JSON.stringify(contact) : null, found.via, sha256, target, file.fileName.slice(0, 200), String(file.mimeType).split(';')[0].trim().toLowerCase(), file.size, key)
    .run()
  if (!claim.meta?.changes) {
    // Another request with this client_ref won the race: its record is the one; this copy of the audio goes.
    await dropAudio()
    return ok(200, callView(await getCall(env, ref)))
  }
  console.log(`callbridge received ${id} (${found.via}, ${file.size} bytes)`)
  ctx.waitUntil(advance(env, ref))
  return ok(202, callView(await getCall(env, ref)))
}

// ---------- retry ----------

export async function retryCall(env, ctx, ref) {
  const row = await getCall(env, ref)
  if (!row) return fail(404, 'not_found', LINES.notFound)
  if (row.status !== 'failed') return row.status === 'duplicate' ? ok(200, callView(row)) : fail(409, 'conflict', LINES.notFailed)
  // A test call is retried only in dry-run; live it would reach Salesforce.
  if (isTestCall(row) && !dryRun(env)) return fail(409, 'conflict', TEST_CALL_LINE)
  const step = row.failed_step && row.failed_step !== 'unknown' ? row.failed_step : 'uploading'
  // A retry at summarizing lets go of the failed job, so the next step makes and notifies a new one.
  const res = await env.DB.prepare("UPDATE calls SET status = ?, failed_step = NULL, error = NULL, attempts = 0, summary_job_id = CASE WHEN ? = 'summarizing' THEN NULL ELSE summary_job_id END, updated_at = ? WHERE client_ref = ? AND status = 'failed'").bind(step, step, nowIso(), ref).run()
  if (!res.meta?.changes) return fail(409, 'conflict', LINES.notFailed)
  ctx.waitUntil(advance(env, ref))
  return ok(200, callView(await getCall(env, ref)))
}

// ---------- reprocess (status page) ----------

/** True when a done call may be processed again: it waits for an account, or it was only logged in dry-run. */
export function reprocessable(row, env) {
  if (row?.status !== 'done' || !row.summary) return false
  // A test call may only be processed again in dry-run, so it can never be written for real.
  if (isTestCall(row) && !dryRun(env)) return false
  const { step } = statusOf(row)
  return step === 'waiting_for_account' || step === 'dry_run'
}

/**
 * POST /api/calls/<ref>/reprocess: the contact is resolved again with the current settings (reads on: checked or looked
 * up by number) and the write runs again from the start with the current dry-run setting. Never for a call that was
 * written for real, so a call is never logged twice. Returns { status, body } for the status page API.
 */
export async function reprocessCall(env, ctx, ref) {
  const row = await getCall(env, ref)
  if (!row) return { status: 404, body: { error: { code: 'not_found', message: LINES.notFound } } }
  if (isTestCall(row) && !dryRun(env)) return { status: 409, body: { error: { code: 'conflict', message: TEST_CALL_LINE } } }
  if (!reprocessable(row, env)) return { status: 409, body: { error: { code: 'conflict', message: 'Alleen een gesprek dat op een account wacht of alleen in dry-run gelogd is, kan opnieuw verwerkt worden.' } } }
  let found
  try {
    found = await resolveContact(env, createSalesforce(env), { salesforceId: row.sf_id, salesforceType: row.sf_type, phone: row.phone })
  } catch (e) {
    if (e instanceof ContactError) return { status: 422, body: { error: { code: 'not_found', message: LINES.noRecord } } }
    return { status: 503, body: { error: { code: 'salesforce', message: e?.code === 'login_revoked' ? e.message : LINES.salesforce } } }
  }
  // An unchecked pick never replaces a contact that was already checked.
  const old = parseJson(row.contact)
  const contact = found.via === 'provided_unchecked' && old && row.via === 'provided' ? old : found.contact
  const next = hasTarget(contact) ? 'writing' : 'done'
  const res = await env.DB.prepare("UPDATE calls SET contact = ?, via = ?, target = ?, status = ?, write = '{}', attempts = 0, error = NULL, updated_at = ? WHERE client_ref = ? AND status = 'done'")
    .bind(contact ? JSON.stringify(contact) : null, contact === old ? row.via : found.via, targetOf(contact), next, nowIso(), ref)
    .run()
  if (!res.meta?.changes) return { status: 409, body: { error: { code: 'conflict', message: LINES.notFailed } } }
  console.log(`callbridge reprocess ${ref} (${found.via}) -> ${next}`)
  if (next === 'writing') ctx.waitUntil(advance(env, ref))
  return { status: 200, body: { ok: true, status: next } }
}

// ---------- the router ----------

export async function v1(request, env, ctx, parts, url) {
  const [a, b, c] = parts
  const method = request.method
  const echo = a === 'test' && b === 'echo' && parts.length === 2 && method === 'GET'
  if (echo ? url.searchParams.has('t') : refusedRequest(request, url)) return fail(403, 'refused', LINES.refused, a === 'test' ? { test: true } : {})
  try {
    await requireAppAccess(request, env)
  } catch (e) {
    if (e instanceof HttpError) return fail(e.status, e.code, e.message, {}, e.status === 403 ? ACCESS_CHALLENGE : {})
    throw e
  }
  if (a === 'pair' && parts.length === 1) {
    if (method !== 'POST') return fail(405, 'method', LINES.badRequest)
    const raw = await request.text()
    if (raw.length > 1024) return fail(413, 'too_large', LINES.badRequest)
    const body = parseJson(raw)
    const paired = await pair(env, body?.code)
    if (!paired) return fail(403, 'pair_failed', LINES.pairFailed)
    console.log(`callbridge paired client ${paired.clientId}`)
    return ok(200, paired)
  }
  if (!(await verifyClient(env, bearerOf(request)))) return fail(401, 'unauthorized', LINES.unauthorized, a === 'test' ? { test: true } : {})
  if (a === 'test') return handleTest(request, env, parts.slice(1))
  if (a === 'health' && parts.length === 1) {
    if (method !== 'GET') return fail(405, 'method', LINES.badRequest)
    return ok(200, { version: VERSION, access: 'ok', switch: env.CALLBRIDGE_SWITCH === 'live' ? 'live' : 'off', dryRun: dryRun(env) })
  }
  if (a === 'calls' && parts.length === 1) {
    if (method !== 'POST') return fail(405, 'method', LINES.badRequest)
    return receive(request, env, ctx)
  }
  if (a === 'calls' && parts.length === 2 && isClientRef(b)) {
    if (method !== 'GET') return fail(405, 'method', LINES.badRequest)
    const row = await getCall(env, b)
    return row ? ok(200, callView(row)) : fail(404, 'not_found', LINES.notFound)
  }
  if (a === 'calls' && parts.length === 3 && isClientRef(b) && c === 'retry') {
    if (method !== 'POST') return fail(405, 'method', LINES.badRequest)
    return retryCall(env, ctx, b)
  }
  return fail(404, 'not_found', LINES.notFound)
}
