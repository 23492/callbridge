// Salesforce: who the call was with, what gets written, and the one function that writes.
//
// Payloads are field for field those of the local Python pipeline (services/salesforce.py) and the cockpit
// (Cockpit plugin/lib/callbridge/write.js), which wrote the same records:
//   callTaskPayload        create_call_log / callTaskPayload
//   noteRecord             create_transcript_content_note (body) with the cockpit's title
//   linkPayload            link_note_to_task
//   actionTaskPayload      create_action_task
//   FOLLOWUP_SUBJECTS      complete_due_followup_tasks
//   nnoTaskPayload, callbackTaskPayload   create_nno_task, create_callback_task (the NNO flow)
//
// sfWrite() is the only function that writes. With SF_DRY_RUN not exactly "false" (the default) it writes nothing: it
// stores the full payload in D1 table sf_log (shown on the status page) and returns a fake DRYRUN-<sobject>-<n> id. The
// console line names only the operation, object and field names, never field values (customer data).
//
// Reads (contact lookup, overdue tasks) go through createSalesforce(env). Phase 1 builds no live auth: the client needs
// SF_INSTANCE_URL plus SF_ACCESS_TOKEN (a short-lived token, for local tests only). Phase 2 replaces token() with the
// chosen auth (see the phase-1 report).

import { isSfId, nowIso } from './util.js'

export const API_VERSION = 'v62.0'
export const RECORD_TYPES = Object.freeze(['Contact', 'Lead', 'Account'])
export const DIRECTIONS = Object.freeze(['Inbound', 'Outbound'])
export const FOLLOWUP_SUBJECTS = Object.freeze(['Call back', 'Follow up', 'Check in'])
const FOLLOWUP_NORM = new Set(FOLLOWUP_SUBJECTS.map((s) => s.trim().toLowerCase()))
export const isFollowupSubject = (s) => FOLLOWUP_NORM.has(String(s ?? '').trim().toLowerCase())

export const dryRun = (env) => env.SF_DRY_RUN !== 'false'
export const readsOn = (env) => env.SF_READS === 'on'

// ---------- the client ----------

export class SalesforceError extends Error {
  constructor(message, transient = true) {
    super(message)
    this.transient = transient
  }
}

function token(env) {
  const t = String(env.SF_ACCESS_TOKEN ?? '').trim()
  if (!t) throw new SalesforceError('Salesforce-authenticatie is nog niet ingesteld (fase 2).', false)
  return t
}

export function createSalesforce(env) {
  const base = String(env.SF_INSTANCE_URL ?? '').replace(/\/+$/, '')
  async function call(method, path, body) {
    if (!/^https:\/\/[a-z0-9.-]+\.salesforce\.com$/.test(base)) throw new SalesforceError('SF_INSTANCE_URL ontbreekt of is ongeldig.', false)
    let res
    try {
      res = await fetch(`${base}/services/data/${API_VERSION}${path}`, {
        method,
        headers: { authorization: `Bearer ${token(env)}`, 'content-type': 'application/json', accept: 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      throw new SalesforceError('Salesforce gaf geen antwoord.')
    }
    if (res.status === 204) return null
    const data = await res.json().catch(() => null)
    if (res.status === 401) throw new SalesforceError('Salesforce weigert de sessie.', false)
    if (res.status >= 500 || res.status === 429) throw new SalesforceError('Salesforce gaf geen antwoord.')
    if (!res.ok) {
      const first = Array.isArray(data) ? data[0] : data
      throw new SalesforceError(`Salesforce weigert: ${String(first?.errorCode ?? res.status)} ${String(first?.message ?? '').slice(0, 200)}`.trim(), false)
    }
    return data
  }
  return {
    query: async (soql) => (await call('GET', `/query?q=${encodeURIComponent(soql)}`))?.records ?? [],
    search: async (sosl) => (await call('GET', `/search?q=${encodeURIComponent(sosl)}`))?.searchRecords ?? [],
    create: async (sobject, payload) => (await call('POST', `/sobjects/${sobject}`, payload))?.id ?? null,
    update: async (sobject, id, payload) => {
      await call('PATCH', `/sobjects/${sobject}/${id}`, payload)
      return id
    },
    userId: async () => (await call('GET', '/chatter/users/me'))?.id ?? null,
  }
}

// ---------- who the call was with (Python resolve_provided_record / find_contact_by_phone, as the cockpit ported it) ----------

const text = (v) => (typeof v === 'string' ? v.trim() : '')

/** _sanitize_phone: digits and '+'. */
export const sanitizePhone = (phone) => String(phone ?? '').replace(/[^\d+]/g, '')
/** The SOSL term: digits only, without the leading '+' (a '+' broke SOSL). */
export function searchTerm(phone) {
  const t = sanitizePhone(phone).replace(/^\++/, '')
  return /^\d{3,20}$/.test(t) ? t : ''
}

export class ContactError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

const PHONE_RETURNING = {
  Contact: 'Contact(Id, Name, AccountId, Account.Name, Phone, MobilePhone LIMIT 1)',
  Account: 'Account(Id, Name, Phone LIMIT 1)',
  Lead: 'Lead(Id, Name, Company, Phone, MobilePhone LIMIT 1)',
}

function contactOf(type, row) {
  if (type === 'Account') return { type, id: row.Id, name: text(row.Name), accountId: row.Id, accountName: text(row.Name) }
  if (type === 'Lead') return { type, id: row.Id, name: text(row.Name), accountId: null, accountName: text(row.Company) || null }
  return { type, id: row.Id, name: text(row.Name), accountId: isSfId(row.AccountId) ? row.AccountId : null, accountName: text(row.Account?.Name) || null }
}

/**
 * The contact of a call: { contact, via }. With SF_READS on, the picked record is checked to exist (ContactError
 * 'not_found' otherwise) or the number is looked up (Contact, then Account, then Lead). With reads off (phase 1), the
 * picked record is taken unchecked and a bare number stays unmatched.
 */
export async function resolveContact(env, sf, { salesforceId, salesforceType, phone }) {
  if (salesforceId) {
    if (!readsOn(env)) {
      const isAccount = salesforceType === 'Account'
      return { contact: { type: salesforceType, id: salesforceId, name: null, accountId: isAccount ? salesforceId : null, accountName: null }, via: 'provided_unchecked' }
    }
    const q =
      salesforceType === 'Contact'
        ? `SELECT Id, Name, AccountId, Account.Name FROM Contact WHERE Id = '${salesforceId}' LIMIT 1`
        : salesforceType === 'Lead'
          ? `SELECT Id, Name, Company FROM Lead WHERE Id = '${salesforceId}' LIMIT 1`
          : `SELECT Id, Name FROM Account WHERE Id = '${salesforceId}' LIMIT 1`
    const row = (await sf.query(q))[0]
    if (!row || !isSfId(row.Id)) throw new ContactError('not_found')
    return { contact: contactOf(salesforceType, row), via: 'provided' }
  }
  if (!readsOn(env)) return { contact: null, via: 'none' }
  const term = searchTerm(phone)
  if (!term) return { contact: null, via: 'none' }
  for (const type of ['Contact', 'Account', 'Lead']) {
    const row = (await sf.search(`FIND {${term}} IN Phone FIELDS RETURNING ${PHONE_RETURNING[type]}`))[0]
    if (row && isSfId(row.Id)) return { contact: contactOf(type, row), via: 'phone' }
  }
  return { contact: null, via: 'none' }
}

/** The record a duplicate is keyed on: the person, else the account. */
export function targetOf(contact) {
  if (!contact) return null
  if (contact.type !== 'Account' && isSfId(contact.id)) return contact.id
  return isSfId(contact.accountId) ? contact.accountId : null
}

/**
 * A call can be written when its Task has a WhatId (an account) or a WhoId (a Contact or Lead). A Contact without a known
 * account is written with WhoId only, as main.py create_call_log did. Only a call without any Salesforce record waits.
 */
export const hasTarget = (contact) => Boolean(contact && (isSfId(contact.accountId) || ((contact.type === 'Lead' || contact.type === 'Contact') && isSfId(contact.id))))

// ---------- payloads ----------

const whoId = (contact) => (contact && contact.type !== 'Account' && isSfId(contact.id) ? contact.id : null)
const whatId = (contact) => (contact && isSfId(contact.accountId) ? contact.accountId : null)

export const TASK_DESCRIPTION_MAX = 32000

/** create_call_log, with ActivityDate the call date on the Amsterdam clock (as the cockpit). */
export function callTaskPayload({ contact, summary, durationSec, direction, callDate, followUpDate }) {
  const task = {
    Subject: 'Call',
    Type: 'Call',
    TaskSubtype: 'Call',
    Status: 'Completed',
    Priority: 'Normal',
    Log_Type__c: 'Sales Call',
    CallType: DIRECTIONS.includes(direction) ? direction : 'Outbound',
    CallDurationInSeconds: Number.isFinite(durationSec) ? Math.round(durationSec) : 0,
    ActivityDate: callDate,
    Description: String(summary ?? '').slice(0, TASK_DESCRIPTION_MAX),
  }
  if (whoId(contact)) task.WhoId = whoId(contact)
  if (followUpDate) task.Auto_Generate_Follow_Up_Task__c = followUpDate
  if (whatId(contact)) task.WhatId = whatId(contact)
  return task
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const b64 = (s) => {
  const bytes = new TextEncoder().encode(s)
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** The transcript note: body as create_transcript_content_note, title as the cockpit ('Transcript call <wie> dd-mm-jjjj'). */
export function noteRecord({ fullText, contact, phone, callDate }) {
  const who = text(contact?.name) || text(contact?.accountName) || text(phone) || 'call'
  const title = `Transcript call ${who} ${callDate.split('-').reverse().join('-')}`.replace(/\s+/g, ' ').trim().slice(0, 255)
  const html = `<p>${escapeHtml(fullText).replace(/\n/g, '</p><p>')}</p>`
  return { Title: title, Content: b64(html) }
}

export const linkPayload = (noteId, taskId) => ({ ContentDocumentId: noteId, LinkedEntityId: taskId, ShareType: 'V', Visibility: 'AllUsers' })

/** create_action_task. */
export function actionTaskPayload(contact, description, dueDate) {
  const task = { Subject: description.slice(0, 255), Status: 'Not Started', Priority: 'Normal', Description: description }
  if (whoId(contact)) task.WhoId = whoId(contact)
  if (dueDate) task.ActivityDate = dueDate
  if (whatId(contact)) task.WhatId = whatId(contact)
  return task
}

/** create_nno_task: a completed NNO call Task today. */
export function nnoTaskPayload(contact, today) {
  const t = { Subject: 'NNO', Type: 'Call', TaskSubtype: 'Call', Status: 'Completed', Priority: 'Normal', ActivityDate: today }
  if (whoId(contact)) t.WhoId = whoId(contact)
  if (whatId(contact)) t.WhatId = whatId(contact)
  return t
}

/** create_callback_task: an open 'Call back' Task tomorrow. */
export function callbackTaskPayload(contact, tomorrow) {
  const t = { Subject: 'Call back', Type: 'Call', Status: 'Open', Priority: 'Normal', ActivityDate: tomorrow }
  if (whoId(contact)) t.WhoId = whoId(contact)
  if (whatId(contact)) t.WhatId = whatId(contact)
  return t
}

/** SOQL of complete_due_followup_tasks: the API user's open follow-up reminders on the person, due today or earlier. */
export function overdueFollowupsSoql(who, ownerId) {
  if (!isSfId(who) || !isSfId(ownerId)) throw new Error('invalid id')
  const subjects = FOLLOWUP_SUBJECTS.map((s) => `'${s}'`).join(', ')
  return `SELECT Id, Subject FROM Task WHERE WhoId = '${who}' AND Subject IN (${subjects}) AND IsClosed = false AND ActivityDate <= TODAY AND OwnerId = '${ownerId}'`
}

/** The cockpit's lost-answer lookup: a Sales Call Task on the same person or account since the attempt. */
export function lostTaskSoql(whoOrWhat, sinceIso, ownerId) {
  if (!isSfId(whoOrWhat) || !isSfId(ownerId)) throw new Error('invalid id')
  const since = new Date(Date.parse(sinceIso) - 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return `SELECT Id, CreatedDate FROM Task WHERE (WhoId = '${whoOrWhat}' OR WhatId = '${whoOrWhat}') AND Log_Type__c = 'Sales Call' AND Subject = 'Call' AND OwnerId = '${ownerId}' AND CreatedDate >= ${since} ORDER BY CreatedDate DESC LIMIT 5`
}

// ---------- the one write ----------

/**
 * create or update one record. Dry-run (default): nothing leaves the Worker; the payload goes to sf_log and a fake id
 * comes back. Live: the record is written through sf and logged in sf_log with dry_run 0.
 */
export async function sfWrite(env, sf, clientRef, op, sobject, payload, recordId = null) {
  if (op !== 'create' && op !== 'update') throw new Error(`unsupported op ${op}`)
  const at = nowIso()
  if (dryRun(env)) {
    const res = await env.DB.prepare('INSERT INTO sf_log (client_ref, at, op, sobject, record_id, payload, dry_run) VALUES (?, ?, ?, ?, ?, ?, 1)')
      .bind(clientRef, at, op, sobject, recordId, JSON.stringify(payload))
      .run()
    const seq = res.meta?.last_row_id ?? 0
    const fake = op === 'update' ? recordId : `DRYRUN-${sobject}-${String(seq).padStart(4, '0')}`
    if (op === 'create') await env.DB.prepare('UPDATE sf_log SET record_id = ? WHERE seq = ?').bind(fake, seq).run()
    console.log(`DRY-RUN ${op} ${sobject} ${fake} fields=${Object.keys(payload).join(',')} ref=${clientRef}`)
    return fake
  }
  if (!sf) throw new SalesforceError('Salesforce is niet ingesteld.', false)
  const id = op === 'create' ? await sf.create(sobject, payload) : await sf.update(sobject, recordId, payload)
  if (!isSfId(id)) throw new SalesforceError('Salesforce gaf geen id terug.')
  await env.DB.prepare('INSERT INTO sf_log (client_ref, at, op, sobject, record_id, payload, dry_run) VALUES (?, ?, ?, ?, ?, ?, 0)').bind(clientRef, at, op, sobject, id, JSON.stringify(payload)).run()
  return id
}
