// Phase 2: the Salesforce access token from SF_REFRESH_TOKEN (Salesforce CLI login, client PlatformCLI, no secret).
// The token endpoint is mocked in helpers.mjs; nothing reaches Salesforce.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMocks, cronUntilSettled, FIELDS, pairClient, REF, SF_BINDINGS, sfLog, start, upload } from './helpers.mjs'

const OTHER = '7A2C4D3B-2222-4333-8444-A55566667777'
const THIRD = '8B3D5E4C-3333-4444-8555-B66677778888'
const tokenPosts = (t) => t.mocks.calls.filter((c) => c.url.endsWith('/services/oauth2/token'))

test('exchange: refresh_token grant with client PlatformCLI and no secret; the access token is used and cached', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    assert.equal((await upload(t, token, FIELDS, new Uint8Array([1, 2, 3, 4]))).status, 202)
    assert.equal((await upload(t, token, { ...FIELDS, client_ref: OTHER }, new Uint8Array([5, 6, 7, 8]))).status, 202)
    assert.equal(t.mocks.tokenRequests.length, 1, 'two uploads, each with a Salesforce lookup, one exchange')
    assert.deepEqual(t.mocks.tokenRequests[0], { grant_type: 'refresh_token', client_id: 'PlatformCLI', refresh_token: 'test-refresh-token-0123456789', client_secret: null })
    assert.ok(t.mocks.apiTokens.length >= 2)
    assert.ok(t.mocks.apiTokens.every((b) => b === 'AT-1'), 'every API call carries the exchanged token')
    // The refresh token never reaches a page or an answer.
    const overview = await (await t.fetch('/api/overview')).text()
    assert.equal(overview.includes('test-refresh-token'), false)
  } finally {
    await t.mf.dispose()
  }
})

test('a 401 from the API fetches a new access token once and repeats the call', async () => {
  // AssemblyAI stays 'processing', so the pipelines of these uploads never reach Salesforce in the
  // background: only the uploads themselves use tokens, and the counts below are deterministic.
  const mocks = createMocks()
  mocks.aaiPollsUntilDone = 1_000_000
  const t = await start({ mocks, bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS, new Uint8Array([1, 2, 3, 4]))
    // The session of AT-1 expires.
    t.mocks.sf.rejectTokens.add('AT-1')
    const res = await upload(t, token, { ...FIELDS, client_ref: OTHER }, new Uint8Array([5, 6, 7, 8]))
    assert.equal(res.status, 202)
    assert.equal((await res.json()).data.contact.name, 'Jan Jansen', 'the lookup succeeded after the refresh')
    assert.equal(t.mocks.tokenRequests.length, 2)
    assert.deepEqual(t.mocks.apiTokens.slice(-2), ['AT-1', 'AT-2'], 'one failed try, one repeat with the new token')
    // A 401 with the new token too: no loop, a clear refusal (503 salesforce to the app, retried later).
    t.mocks.sf.rejectTokens.add('AT-2').add('AT-3')
    const again = await upload(t, token, { ...FIELDS, client_ref: THIRD }, new Uint8Array([9, 9, 9, 9]))
    assert.equal(again.status, 503)
    assert.equal(t.mocks.tokenRequests.length, 3, 'exactly one more exchange')
  } finally {
    await t.mf.dispose()
  }
})

test('invalid_grant: the status page says Kiran must log in again; a good exchange clears it', async () => {
  const mocks = createMocks()
  mocks.tokenError = 'invalid_grant'
  const t = await start({ mocks, bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    const res = await upload(t, token, FIELDS)
    assert.equal(res.status, 503)
    const body = await res.json()
    assert.equal(body.error.code, 'salesforce')
    assert.match(body.error.message, /ingetrokken of verlopen\. Kiran moet opnieuw inloggen/)
    const o = await (await t.fetch('/api/overview')).json()
    assert.match(o.sfAuthError.value, /Kiran moet opnieuw inloggen: voer worker\/scripts\/sf-login-worker\.sh uit/)
    assert.ok(o.sfAuthError.at)
    // No retry storm: an invalid grant is final per request.
    assert.equal(mocks.tokenRequests.length, 1)

    // After a new login (a new secret), the next exchange works and the banner goes.
    mocks.tokenError = null
    assert.equal((await upload(t, token, FIELDS)).status, 202)
    assert.equal((await (await t.fetch('/api/overview')).json()).sfAuthError, null)
  } finally {
    await t.mf.dispose()
  }
})

test('invalid_grant during a live write fails the call at writing with the login message', async () => {
  const mocks = createMocks()
  mocks.sfWritesOk = true
  mocks.aaiPollsUntilDone = 3 // the pipeline waits at transcribing until the cron, so the login can end in between
  const t = await start({ mocks, bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    t.mocks.tokenError = 'invalid_grant'
    t.mocks.sf.rejectTokens.add('AT-1') // the cached session ends, the refresh is refused
    const view = await cronUntilSettled(t, token, REF)
    assert.deepEqual([view.status, view.step], ['failed', 'writing'])
    assert.match(view.error, /Kiran moet opnieuw inloggen/)
    // The Task POST went out once with the expired session and was refused with 401; Salesforce created nothing.
    assert.equal(t.mocks.sfSeq, 0, 'no record created with a refused login')
  } finally {
    await t.mf.dispose()
  }
})

test('dry-run with the real token exchange: logins and reads, never a write', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const view = await cronUntilSettled(t, token, REF)
    assert.deepEqual([view.status, view.step], ['done', 'dry_run'])
    assert.equal((await sfLog(t, REF)).length, 5)
    const sf = t.mocks.calls.filter((c) => c.host === 'welisa.my.salesforce.com')
    const nonGet = sf.filter((c) => c.method !== 'GET')
    assert.ok(nonGet.length >= 1)
    assert.ok(nonGet.every((c) => c.method === 'POST' && c.url.endsWith('/services/oauth2/token')), 'the only POST is the login')
    assert.equal(sf.some((c) => c.url.includes('/sobjects/')), false, 'no sobjects call at all')
  } finally {
    await t.mf.dispose()
  }
})

test('GET /api/salesforce-check: the user id with a good login, the login message with a revoked one', async () => {
  const mocks = createMocks()
  const t = await start({ mocks, bindings: SF_BINDINGS })
  try {
    const ok = await t.fetch('/api/salesforce-check')
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true, userId: '005000000000001AAA' })
    assert.equal(t.mocks.calls.filter((c) => c.method !== 'GET' && !c.url.endsWith('/services/oauth2/token')).length, 0, 'read-only')
    mocks.tokenError = 'invalid_grant'
    mocks.sf.rejectTokens.add('AT-1')
    const revoked = await t.fetch('/api/salesforce-check')
    assert.equal(revoked.status, 503)
    assert.match((await revoked.json()).error.message, /Kiran moet opnieuw inloggen/)
  } finally {
    await t.mf.dispose()
  }
})
