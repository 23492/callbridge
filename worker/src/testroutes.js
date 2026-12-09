// The test routes under callbridge/v1/test/ (contract "Testroutes", as the cockpit's testroutes.js). Same auth as the real
// routes. They never call AssemblyAI, the Orca bot or Salesforce and never store audio: the audio streams through a SHA-256 and
// is dropped; only metadata lives in D1 table test_calls. A record advances by time since its upload, computed on read.
// Records older than 24 hours are ignored and swept.

import { fieldsOf, LINES, tooLargeLine, MAX_BYTES, BAD_TYPE, VERSION, checkFile } from './calls.js'
import { boundaryOf, MultipartError, readMultipart } from './multipart.js'
import { hex, isClientRef, json, nowIso } from './util.js'

export const SCENARIOS = Object.freeze(['ok', 'waiting_for_account', 'failed', 'salesforce_503', 'duplicate', 'too_large', 'bad_type', 'not_found'])
const DAY_MS = 24 * 3600_000
const TIMELINE = [
  [0, 'uploading'],
  [3, 'transcribing'],
  [10, 'summarizing'],
  [18, 'writing'],
  [24, 'done'],
]
const START_OF = { uploading: 0, transcribing: 3, summarizing: 10, writing: 18, done: 24 }
const FAILED_LINE = 'Testfout: de transcriptie mislukte. Probeer opnieuw.'
const SF_LINE = 'Testfout: Salesforce gaf geen antwoord.'

// As the cockpit (plugin/lib/callbridge/testroutes.js maskHeader): secrets show at most their last 4 characters.
const SECRET_NAMES = new Set(['cf-access-token', 'cf-access-jwt-assertion', 'cf-access-client-secret', 'proxy-authorization', 'x-api-key', 'x-auth-token'])
const tail = (v) => (v.length >= 8 ? v.slice(-4) : '')
export function maskHeader(name, value) {
  const v = String(value ?? '')
  if (name === 'authorization') {
    const m = /^(\S+)\s+(\S+)$/.exec(v)
    return m ? `${m[1]} ***${tail(m[2])}` : `***${tail(v)}`
  }
  if (name === 'cookie' || name === 'set-cookie') return '***'
  if (SECRET_NAMES.has(name)) return `***${tail(v)}`
  return v.slice(0, 512)
}

const tOk = (status, data) => json(status, { ok: true, data: { ...data, test: true }, at: nowIso(), test: true })
const tFail = (status, code, message) => json(status, { ok: false, error: { code, message }, at: nowIso(), test: true })

const fake = (prefix, ref) => `${prefix}${ref.replace(/-/g, '').slice(0, 10).padEnd(10, '0')}`

function stepAt(seconds) {
  let s = 'uploading'
  for (const [t, name] of TIMELINE) if (seconds >= t) s = name
  return s
}

/** The view of a test record at `now` (ms). */
export function testView(row, now = Date.now()) {
  const ref = row.client_ref
  const base = { id: `trx_test_${ref.slice(0, 8)}`, clientRef: ref, taskId: null, noteId: null, actionTaskIds: [], error: null, retry: false }
  if (row.scenario === 'duplicate' || row.duplicate_of) return { ...base, id: null, status: 'duplicate', step: 'duplicate', duplicateOf: row.duplicate_of ?? ref }
  // Seconds on the timeline: since the upload, or since a retry restarted it at a later step.
  const seconds = row.restart_at ? START_OF[row.restart_step] + (now - row.restart_at) / 1000 : (now - row.created_at) / 1000
  const contact = { type: 'Contact', id: fake('003_TEST', ref), name: 'Test Contact' }
  const account = { id: fake('001_TEST', ref), name: 'Test Account' }
  if (!row.restart_at && row.scenario === 'failed' && seconds >= 10) return { ...base, contact, account, status: 'failed', step: 'transcribing', error: FAILED_LINE, retry: true }
  if (!row.restart_at && row.scenario === 'salesforce_503' && seconds >= 24) return { ...base, contact, account, status: 'failed', step: 'writing', error: SF_LINE, retry: true }
  let step = stepAt(seconds)
  if (row.scenario === 'waiting_for_account') {
    if (seconds >= 18) return { ...base, contact: null, account: null, status: 'done', step: 'waiting_for_account' }
    return { ...base, contact: null, account: null, status: step === 'writing' ? 'summarizing' : step, step: step === 'writing' ? 'summarizing' : step }
  }
  if (step === 'done') return { ...base, contact, account, status: 'done', step: 'done', taskId: fake('00T_TEST', ref), noteId: fake('069_TEST', ref) }
  return { ...base, contact, account, status: step, step }
}

async function sweep(env) {
  await env.DB.prepare('DELETE FROM test_calls WHERE created_at < ?').bind(Date.now() - DAY_MS).run()
}

async function getTest(env, ref) {
  const row = await env.DB.prepare('SELECT * FROM test_calls WHERE client_ref = ? AND created_at >= ?').bind(ref, Date.now() - DAY_MS).first()
  return row
}

async function upload(request, env) {
  const boundary = boundaryOf(request.headers.get('content-type'))
  if (!boundary) return tFail(400, 'bad_request', LINES.badRequest)
  let ref = null
  let known = null
  let fields = null
  let scenario = 'ok'
  const digest = new crypto.DigestStream('SHA-256')
  const w = digest.getWriter()
  let parsed
  try {
    parsed = await readMultipart(request.body, {
      boundary,
      maxFileBytes: MAX_BYTES,
      onFile: async ({ fields: f, name, fileName, mimeType }) => {
        ref = String(f.client_ref ?? '').trim()
        if (name !== 'audio' || !isClientRef(ref)) return { refuse: { status: 400, code: 'bad_request', message: LINES.badRequest } }
        scenario = String(f.scenario ?? '').trim() || 'ok'
        if (!SCENARIOS.includes(scenario)) return { refuse: { status: 400, code: 'bad_request', message: LINES.badRequest } }
        if (scenario === 'too_large') return { refuse: { status: 413, code: 'too_large', message: tooLargeLine(MAX_BYTES) } }
        if (scenario === 'bad_type') return { refuse: { status: 415, code: 'bad_type', message: BAD_TYPE } }
        known = await getTest(env, ref)
        if (known) return { skip: true }
        fields = fieldsOf(f)
        if (!fields) return { refuse: { status: 400, code: 'bad_request', message: LINES.badRequest } }
        const refused = checkFile({ fileName, mimeType, size: 0 })
        if (refused) return { refuse: refused }
        return { write: (c) => w.write(c), end: () => w.close() }
      },
    })
  } catch (e) {
    if (e instanceof MultipartError && e.code === 'too_large') return tFail(413, 'too_large', tooLargeLine(MAX_BYTES + 1))
    return tFail(400, 'bad_request', LINES.badRequest)
  }
  if (known) return tOk(200, testView(known))
  if (parsed.refused) return tFail(parsed.refused.status, parsed.refused.code, parsed.refused.message)
  if (!parsed.file?.size) return tFail(400, 'bad_request', LINES.badRequest)
  const sha256 = hex(await digest.digest)
  await sweep(env)
  const other = await env.DB.prepare('SELECT client_ref FROM test_calls WHERE sha256 = ? AND client_ref != ? AND duplicate_of IS NULL AND created_at >= ? ORDER BY created_at LIMIT 1').bind(sha256, ref, Date.now() - DAY_MS).first()
  const dupOf = scenario === 'duplicate' ? ref : other?.client_ref ?? null
  await env.DB.prepare('INSERT INTO test_calls (client_ref, created_at, scenario, sha256, size, duplicate_of) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (client_ref) DO NOTHING')
    .bind(ref, Date.now(), scenario, sha256, parsed.file.size, other ? other.client_ref : scenario === 'duplicate' ? ref : null)
    .run()
  const row = await getTest(env, ref)
  return tOk(dupOf ? 200 : 202, testView(row))
}

export async function handleTest(request, env, parts) {
  const [a, b, c] = parts
  const method = request.method
  if (a === 'echo' && parts.length === 1 && method === 'GET') {
    const headers = {}
    for (const [k, v] of request.headers) headers[k] = maskHeader(k, v)
    return tOk(200, {
      method,
      headers,
      hasOrigin: request.headers.has('origin'),
      hasCookie: request.headers.has('cookie'),
      hasBearer: /^Bearer\s+\S+$/i.test(request.headers.get('authorization') ?? ''),
      hasAccessToken: request.headers.has('cf-access-token'),
    })
  }
  if (a === 'health' && parts.length === 1 && method === 'GET') return tOk(200, { version: VERSION, access: 'ok', switch: 'live' })
  if (a === 'calls' && parts.length === 1 && method === 'POST') return upload(request, env)
  if (a === 'calls' && isClientRef(b)) {
    const row = await getTest(env, b)
    if (!row || row.scenario === 'not_found') return tFail(404, 'not_found', LINES.notFound)
    if (parts.length === 2 && method === 'GET') return tOk(200, testView(row))
    if (parts.length === 3 && c === 'retry' && method === 'POST') {
      const view = testView(row)
      if (view.status !== 'failed') return tFail(409, 'conflict', LINES.notFailed)
      await env.DB.prepare('UPDATE test_calls SET restart_at = ?, restart_step = ? WHERE client_ref = ?').bind(Date.now(), view.step, b).run()
      return tOk(200, testView(await getTest(env, b)))
    }
  }
  return tFail(404, 'not_found', LINES.notFound)
}
