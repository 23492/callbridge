// Test harness: the real Worker (src/index.js) in workerd through Miniflare, with real local D1 and R2 and every outbound
// fetch (AssemblyAI, Gemini, Salesforce, the flag webhook) answered by `mocks` below. Nothing leaves this machine: an
// unexpected host fails the test (outbound() throws), so a test can prove what was and was not contacted.
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

export const BOT_TOKEN = 'test-bot-token-0123456789abcdefghijklmnop'

export function createMocks() {
  const m = {
    calls: [], // every outbound request: { method, url, host, body? }
    aaiUploadFails: 0, // the next N uploads answer 500
    aaiPollsUntilDone: 1,
    aaiStatus: 'completed',
    transcript: {
      status: 'completed',
      audio_duration: 125.4,
      language_code: 'nl',
      utterances: [
        { speaker: 'A', start: 0, end: 4200, text: 'Goedemiddag, met Kiran van Welisa.' },
        { speaker: 'B', start: 4300, end: 9100, text: 'Hoi Kiran, fijn dat je belt. Stuur je het voorstel voor 15 december?' },
      ],
    },
    summary: 'ACTIEPUNTEN\n- Voorstel sturen voor 15-12-2026\n- Follow-up call op 08-01-2027\n\n---\n\nSAMENVATTING GESPREK\n\n* DOEL VAN HET GESPREK\n    - Kennismaking',
    actions: [
      { description: 'Voorstel sturen', due_date: '2026-12-15', is_follow_up_call: false },
      { description: 'Follow-up call', due_date: '2027-01-08', is_follow_up_call: true },
    ],
    gemini503: 0,
    hooks: [], // every POST to the Orca job webhook (parsed JSON body)
    hookStatus: 200, // what the webhook answers
    autoBot: true, // cronUntilSettled plays the Orca bot: fetch every open job and deliver summary + actions
    refreshToken: 'test-refresh-token-0123456789',
    tokenError: null, // e.g. 'invalid_grant': the token endpoint refuses
    tokenRequests: [], // every exchange (form fields)
    tokensIssued: 0,
    apiTokens: [], // the bearer of every API call
    sfWritesOk: false, // true: Salesforce accepts writes and answers with ids (live-write tests)
    sfFailNote: 0, // the next N ContentNote creates answer 503
    sfSeq: 0,
    sf: {
      rejectTokens: new Set(), // access tokens the API answers with 401 (an expired session)
      phoneHit: null, // a Contact row the SOSL phone search returns
      contact: { Id: '003000000000001AAA', Name: 'Jan Jansen', AccountId: '001000000000001AAA', Account: { Name: 'Acme BV' } },
      overdue: [
        { Id: '00T000000000009AAA', Subject: 'Call back' },
        { Id: '00T000000000010AAA', Subject: 'send follow up email' },
      ],
    },
  }
  return m
}

const jsonRes = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function outbound(mocks) {
  let polls = 0
  return async (request) => {
    const url = new URL(request.url)
    const body = request.method === 'GET' ? null : await request.text()
    mocks.calls.push({ method: request.method, url: request.url, host: url.host, body: url.host.includes('assemblyai') && url.pathname.endsWith('/upload') ? `<${body?.length ?? 0} bytes>` : body })
    if (url.host === 'api.assemblyai.com') {
      if (url.pathname === '/v2/upload') {
        if (mocks.aaiUploadFails > 0) {
          mocks.aaiUploadFails--
          return jsonRes(500, { error: 'boom' })
        }
        return jsonRes(200, { upload_url: 'https://cdn.assemblyai.com/upload/abc' })
      }
      if (url.pathname === '/v2/transcript' && request.method === 'POST') return jsonRes(200, { id: 'aai_job_1', status: 'queued' })
      if (url.pathname.startsWith('/v2/transcript/')) {
        polls++
        if (polls < mocks.aaiPollsUntilDone) return jsonRes(200, { id: 'aai_job_1', status: 'processing' })
        if (mocks.aaiStatus === 'error') return jsonRes(200, { id: 'aai_job_1', status: 'error', error: 'audio unreadable' })
        return jsonRes(200, { id: 'aai_job_1', ...mocks.transcript })
      }
    }
    if (url.host === 'generativelanguage.googleapis.com') {
      if (mocks.gemini503 > 0) {
        mocks.gemini503--
        return jsonRes(503, { error: 'overloaded' })
      }
      const isActions = body.includes('"responseMimeType":"application/json"')
      const text = isActions ? JSON.stringify(mocks.actions) : mocks.summary
      return jsonRes(200, { candidates: [{ content: { parts: [{ text: 'thinking...', thought: true }, { text }] }, finishReason: 'STOP' }] })
    }
    if (url.host === 'welisa.my.salesforce.com') {
      const p = url.pathname
      // The OAuth token endpoint (refresh_token grant, client PlatformCLI, no secret).
      if (p === '/services/oauth2/token') {
        const form = new URLSearchParams(body)
        mocks.tokenRequests.push({ grant_type: form.get('grant_type'), client_id: form.get('client_id'), refresh_token: form.get('refresh_token'), client_secret: form.get('client_secret') })
        if (mocks.tokenError) return jsonRes(400, { error: mocks.tokenError, error_description: 'expired access/refresh token' })
        if (form.get('refresh_token') !== mocks.refreshToken || form.get('client_id') !== 'PlatformCLI') return jsonRes(400, { error: 'invalid_grant' })
        const token = `AT-${++mocks.tokensIssued}`
        return jsonRes(200, { access_token: token, instance_url: 'https://welisa.my.salesforce.com', id: 'https://login.salesforce.com/id/00D/005', token_type: 'Bearer', issued_at: String(Date.now()), signature: 'x', scope: 'refresh_token web api' })
      }
      // Every API call needs a live access token from the endpoint above.
      const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer /, '')
      mocks.apiTokens.push(bearer)
      if (!/^AT-\d+$/.test(bearer) || mocks.sf.rejectTokens.has(bearer)) return jsonRes(401, [{ errorCode: 'INVALID_SESSION_ID', message: 'Session expired or invalid' }])
      if (p.endsWith('/query')) {
        const q = url.searchParams.get('q')
        if (q.startsWith('SELECT Id, Name, AccountId, Account.Name FROM Contact')) return jsonRes(200, { records: q.includes('003000000000404AAA') ? [] : [mocks.sf.contact] })
        if (q.includes('FROM Task WHERE WhoId')) return jsonRes(200, { records: mocks.sf.overdue })
        return jsonRes(200, { records: [] })
      }
      if (p.endsWith('/chatter/users/me')) return jsonRes(200, { id: '005000000000001AAA' })
      if (p.endsWith('/search')) {
        const q = url.searchParams.get('q')
        return jsonRes(200, { searchRecords: mocks.sf.phoneHit && q.includes('RETURNING Contact(') ? [mocks.sf.phoneHit] : [] })
      }
      if (request.method === 'POST' || request.method === 'PATCH') {
        if (!mocks.sfWritesOk) return jsonRes(500, [{ errorCode: 'TEST', message: 'writes are not expected in tests' }])
        if (request.method === 'PATCH') return new Response(null, { status: 204 })
        if (p.endsWith('/sobjects/ContentNote') && mocks.sfFailNote > 0) {
          mocks.sfFailNote--
          return jsonRes(503, [{ errorCode: 'SERVER_UNAVAILABLE', message: 'try later' }])
        }
        const prefix = { Task: '00T', ContentNote: '069', ContentDocumentLink: '06A' }[p.split('/').pop()] ?? '000'
        return jsonRes(201, { id: `${prefix}9${String(++mocks.sfSeq).padStart(14, '0')}`, success: true })
      }
    }
    if (url.host === 'flag.example.test') return jsonRes(200, { ok: true })
    if (url.host === 'orca.example.test') {
      mocks.hooks.push(JSON.parse(body))
      return jsonRes(mocks.hookStatus, { ok: mocks.hookStatus < 300 })
    }
    throw new Error(`unexpected outbound fetch to ${url.host}${url.pathname}`)
  }
}

export async function start({ bindings = {}, mocks = createMocks(), assets = null, persist = null } = {}) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
    workers: [{
    name: 'callbridge-worker',
    // index.js first: it is the entry module. Every file in src/ is listed, since Miniflare 5 does not follow imports.
    modules: ['index.js', ...readdirSync(`${root}src`).filter((f) => f.endsWith('.js') && f !== 'index.js')].map((f) => ({ type: 'ESModule', path: `${root}src/${f}` })),
    modulesRoot: root,
    compatibilityDate: '2026-11-01',
    d1Databases: ['DB'],
    r2Buckets: ['AUDIO'],
    serviceBindings: { ASSETS: assets ?? (() => new Response('<!doctype html><title>CallBridge</title>', { headers: { 'content-type': 'text/html' } })) },
    outboundService: outbound(mocks),
    bindings: {
      DEV_SKIP_ACCESS: 'true',
      CALLBRIDGE_SWITCH: 'live',
      SF_DRY_RUN: 'true',
      SF_READS: 'off',
      GEMINI_MODEL: 'gemini-3-flash-preview',
      ALLOWED_EMAIL: 'kiran@example.test',
      ASSEMBLYAI_API_KEY: 'test-aai-key',
      GEMINI_API_KEY: 'test-gemini-key',
      ORCA_JOB_WEBHOOK_URL: 'https://orca.example.test/hook',
      BOT_API_TOKEN: BOT_TOKEN,
      ...bindings,
    },
    }],
  }),
    // persist: a directory, so a test can stop the Worker and start it again with other vars on the same D1 and R2.
    // Miniflare 5 has one shared option for this (resourcePersistencePath); v4's d1Persist/r2Persist are gone.
    ...(persist ? { resourcePersistencePath: persist } : {}),
  })
  const db = await mf.getD1Database('DB')
  // Every migration in order, once (a persisted D1 already has them).
  const applied = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'calls'").first()
  if (!applied) {
    for (const f of readdirSync(`${root}migrations`).filter((n) => n.endsWith('.sql')).sort()) {
      const sql = readFileSync(`${root}migrations/${f}`, 'utf8').replace(/--.*$/gm, '')
      for (const stmt of sql.split(';').map((s) => s.trim()).filter(Boolean)) await db.prepare(stmt).run()
    }
  }
  const base = 'http://callbridge.test'
  const fetchW = (path, init) => mf.dispatchFetch(base + path, init)
  return { mf, db, mocks, fetch: fetchW, base }
}

/** Pairs a client the way CallBridge does: code from the status page, then POST pair. Returns the bearer token. */
export async function pairClient(t) {
  const { code } = await (await t.fetch('/api/pair-code', { method: 'POST' })).json()
  const res = await t.fetch('/api/callbridge/v1/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
  return (await res.json()).data.token
}

/** The multipart body CallBridge sends (Core/Multipart.swift): text fields first, the audio part last. */
export function callBody(fields, audio = new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3, 4, 5]), { fileName = 'call.mp3', mime = 'audio/mpeg' } = {}) {
  const boundary = 'CallBridge-test-boundary'
  const enc = new TextEncoder()
  const parts = []
  for (const [k, v] of Object.entries(fields)) parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`))
  parts.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="${fileName}"\r\nContent-Type: ${mime}\r\n\r\n`))
  parts.push(audio)
  parts.push(enc.encode(`\r\n--${boundary}--\r\n`))
  const total = parts.reduce((n, p) => n + p.length, 0)
  const body = new Uint8Array(total)
  let o = 0
  for (const p of parts) {
    body.set(p, o)
    o += p.length
  }
  return { body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } }
}

export const upload = (t, token, fields, audio, opts) => {
  const { body, headers } = callBody(fields, audio, opts)
  return t.fetch('/api/callbridge/v1/calls', { method: 'POST', headers: { ...headers, authorization: `Bearer ${token}` }, body })
}

export const getCallJson = async (t, token, ref) => (await (await t.fetch(`/api/callbridge/v1/calls/${ref}`, { headers: { authorization: `Bearer ${token}` } })).json()).data

/** The bot-API as the Orca bot calls it (bearer BOT_API_TOKEN; Access is skipped in tests). */
export const botFetch = (t, path, init = {}, token = BOT_TOKEN) => t.fetch(`/api/bot${path}`, { ...init, headers: { ...(init.headers ?? {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) } })
export const botJobs = async (t, status = 'open') => (await (await botFetch(t, `/jobs?status=${status}`)).json()).jobs ?? []
export const botFacts = async (t, id) => (await botFetch(t, `/jobs/${id}`)).json()
export async function botDeliver(t, id, result) {
  const res = await botFetch(t, `/jobs/${id}/result`, { method: 'POST', body: JSON.stringify(result) })
  return { status: res.status, body: await res.json() }
}

/** What the bot delivers by default: the summary and the action items of the mocks. */
export const goodResult = (mocks) => ({ summary: mocks.summary, actions: mocks.actions })

/** Plays the Orca bot once: every open job is fetched and answered with goodResult. */
export async function playBot(t) {
  for (const j of [...(await botJobs(t, 'open')), ...(await botJobs(t, 'bezig'))]) {
    await botFacts(t, j.id)
    await botDeliver(t, j.id, goodResult(t.mocks))
  }
}

/** Runs the cron until the call settles (or n ticks). With mocks.autoBot the bot answers every job in between. */
export async function cronUntilSettled(t, token, ref, n = 40) {
  const worker = await t.mf.getWorker()
  let view
  for (let i = 0; i < n; i++) {
    view = await getCallJson(t, token, ref)
    if (['done', 'failed', 'duplicate'].includes(view.status)) return view
    await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date() })
    await new Promise((r) => setTimeout(r, 50))
    if (t.mocks.autoBot) await playBot(t)
  }
  return getCallJson(t, token, ref)
}

/** Runs the cron until the call reaches one of the given status/step pairs, e.g. 'summarizing/waiting_for_summary'. */
export async function cronUntil(t, token, ref, want, n = 40) {
  const worker = await t.mf.getWorker()
  let view
  for (let i = 0; i < n; i++) {
    view = await getCallJson(t, token, ref)
    if (want.includes(`${view.status}/${view.step}`)) return view
    await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date() })
    await new Promise((r) => setTimeout(r, 50))
  }
  return getCallJson(t, token, ref)
}

export const sfLog = async (t, ref) => (await t.db.prepare('SELECT op, sobject, record_id, payload, dry_run FROM sf_log WHERE client_ref = ? ORDER BY seq').bind(ref).all()).results.map((r) => ({ ...r, payload: JSON.parse(r.payload) }))

/** Salesforce in tests: reads on against the mocked instance, writes in dry-run unless a test says otherwise. */
export const SF_BINDINGS = { SF_READS: 'on', SF_INSTANCE_URL: 'https://welisa.my.salesforce.com', SF_REFRESH_TOKEN: 'test-refresh-token-0123456789' }

export const REF = '6F1B3C2A-1111-4222-8333-944455556666'
export const FIELDS = { client_ref: REF, phone_number: '+31 6 1234 5678', direction: 'Outbound', started_at: '2026-12-01T10:15:00+01:00', salesforce_id: '003000000000001AAA', salesforce_type: 'Contact' }
