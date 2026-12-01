// The callbridge/v1 contract as CallBridge (App/DSHQueue.swift, Infra/DSHClient.swift, Core/DSHProtocol.swift) uses it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { callBody, cronUntilSettled, FIELDS, pairClient, REF, SF_BINDINGS, start, upload } from './helpers.mjs'

const auth = (token) => ({ authorization: `Bearer ${token}` })

test('auth: pairing once, refusals, unknown token, revoke', async () => {
  const t = await start()
  try {
    const { code } = await (await t.fetch('/api/pair-code', { method: 'POST' })).json()
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    const wrong = await t.fetch('/api/callbridge/v1/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'AAAA-BBBB' }) })
    assert.equal(wrong.status, 403)
    assert.equal((await wrong.json()).error.code, 'pair_failed')
    const okRes = await t.fetch('/api/callbridge/v1/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
    const paired = (await okRes.json()).data
    assert.match(paired.token, /^cbt_[0-9a-f]{48}$/)
    assert.match(paired.clientId, /^cbc_/)
    const reuse = await t.fetch('/api/callbridge/v1/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
    assert.equal(reuse.status, 403, 'a code works once')

    const noToken = await t.fetch('/api/callbridge/v1/health')
    assert.equal(noToken.status, 401)
    assert.equal((await noToken.json()).error.code, 'unauthorized')
    const origin = await t.fetch('/api/callbridge/v1/health', { headers: { ...auth(paired.token), origin: 'https://evil.test' } })
    assert.equal(origin.status, 403)
    assert.equal((await origin.json()).error.code, 'refused')
    const pageToken = await t.fetch('/api/callbridge/v1/health?t=x', { headers: auth(paired.token) })
    assert.equal(pageToken.status, 403)
    // The cockpit path prefix works too, so the app only needs a new host.
    const health = await (await t.fetch('/cockpit/api/callbridge/v1/health', { headers: auth(paired.token) })).json()
    assert.deepEqual({ ok: health.ok, version: health.data.version, access: health.data.access, switch: health.data.switch }, { ok: true, version: '0.1.0', access: 'ok', switch: 'live' })
    // A client token never opens the status page API.
    assert.equal((await t.fetch('/api/overview', { headers: auth(paired.token) })).status, 403)

    await t.fetch('/api/revoke', { method: 'POST' })
    assert.equal((await t.fetch('/api/callbridge/v1/health', { headers: auth(paired.token) })).status, 401)
  } finally {
    await t.mf.dispose()
  }
})

test('without DEV_SKIP_ACCESS every route needs a valid Access token', async () => {
  const t = await start({ bindings: { DEV_SKIP_ACCESS: 'false', ACCESS_AUD: 'PLACEHOLDER-access-aud' } })
  try {
    for (const path of ['/', '/api/overview', '/api/callbridge/v1/health']) {
      const res = await t.fetch(path)
      assert.equal(res.status, 403, path)
    }
  } finally {
    await t.mf.dispose()
  }
})

test('upload errors: switch off, bad type, missing field, too large, unknown ref, not_found record', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    const badType = await upload(t, token, FIELDS, undefined, { fileName: 'call.txt', mime: 'text/plain' })
    assert.equal(badType.status, 415)
    assert.equal((await badType.json()).error.message, 'Dit bestandstype wordt niet ondersteund. Kies .m4a, .mp3, .wav, .mp4, .mov of .webm.')
    const noDir = await upload(t, token, { ...FIELDS, direction: 'Sideways' })
    assert.equal(noDir.status, 400)
    // 96 MiB streamed (no content-length), so the multipart reader itself must stop at 95 MiB.
    const { body: small, headers } = callBody({ ...FIELDS, client_ref: 'BBBBBBBB-0000' }, new Uint8Array(0))
    const head = small.slice(0, small.length - '\r\n--CallBridge-test-boundary--\r\n'.length)
    let sent = 0
    const chunk = new Uint8Array(1024 * 1024)
    const stream = new ReadableStream({
      pull(c) {
        if (sent === 0) c.enqueue(head)
        if (sent >= 96) return c.close()
        sent++
        c.enqueue(chunk)
      },
    })
    const big = await t.fetch('/api/callbridge/v1/calls', { method: 'POST', headers: { ...headers, ...auth(token) }, body: stream, duplex: 'half' })
    assert.equal(big.status, 413)
    assert.equal((await big.json()).error.message, 'Dit bestand is te groot (95,0 MB). Het maximum is 95,0 MB.')
    assert.equal((await t.fetch('/api/callbridge/v1/calls/BBBBBBBB-0000', { headers: auth(token) })).status, 404)
    const missing = await upload(t, token, { ...FIELDS, salesforce_id: '003000000000404AAA' })
    assert.equal(missing.status, 422)
    assert.equal((await missing.json()).error.code, 'not_found')
    assert.equal((await t.fetch(`/api/callbridge/v1/calls/${REF}`, { headers: auth(token) })).status, 404, 'a refused upload leaves no record')
    assert.equal((await t.mf.getR2Bucket('AUDIO').then((b) => b.list({ prefix: 'audio/' }))).objects.length, 0, 'and no audio')
  } finally {
    await t.mf.dispose()
  }
  const off = await start({ bindings: { CALLBRIDGE_SWITCH: 'off' } })
  try {
    const token = await pairClient(off)
    const res = await upload(off, token, FIELDS)
    assert.equal(res.status, 503)
    assert.equal((await res.json()).error.code, 'switch_off')
    assert.equal((await (await off.fetch('/api/callbridge/v1/health', { headers: auth(token) })).json()).data.switch, 'off')
  } finally {
    await off.mf.dispose()
  }
})

test('control: with SF_DRY_RUN=false the writer does call Salesforce (so the dry-run negative test can fail)', async () => {
  const t = await start({ bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const view = await cronUntilSettled(t, token, REF)
    // The mock refuses every write, so the call fails at writing, after a real POST to Salesforce.
    assert.equal(view.status, 'failed')
    assert.equal(view.step, 'writing')
    assert.ok(t.mocks.calls.some((c) => c.host === 'welisa.my.salesforce.com' && c.method === 'POST' && c.url.endsWith('/sobjects/Task')))
  } finally {
    await t.mf.dispose()
  }
})

test('test routes: health, echo masks secrets, scenarios advance by time, retry, nothing external', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    const h = await (await t.fetch('/api/callbridge/v1/test/health', { headers: auth(token) })).json()
    assert.equal(h.test, true)
    assert.equal(h.data.switch, 'live')
    const echo = await (await t.fetch('/api/callbridge/v1/test/echo', { headers: { ...auth(token), 'cf-access-token': 'abcdefghij1234', origin: 'https://x.test' } })).json()
    assert.equal(echo.data.headers.authorization, `Bearer ***${token.slice(-4)}`)
    assert.equal(echo.data.headers['cf-access-token'], '***1234')
    assert.equal(echo.data.hasOrigin, true)
    assert.equal(echo.data.hasAccessToken, true)

    const { body, headers } = callBody({ ...FIELDS, scenario: 'failed' })
    const up = await t.fetch('/api/callbridge/v1/test/calls', { method: 'POST', headers: { ...headers, ...auth(token) }, body })
    assert.equal(up.status, 202)
    assert.equal((await up.json()).data.status, 'uploading')
    // Ten seconds later the 'failed' scenario has failed at transcribing.
    await t.db.prepare('UPDATE test_calls SET created_at = created_at - 11000 WHERE client_ref = ?').bind(REF).run()
    const failed = (await (await t.fetch(`/api/callbridge/v1/test/calls/${REF}`, { headers: auth(token) })).json()).data
    assert.deepEqual([failed.status, failed.step, failed.retry], ['failed', 'transcribing', true])
    const retried = (await (await t.fetch(`/api/callbridge/v1/test/calls/${REF}/retry`, { method: 'POST', headers: auth(token) })).json()).data
    assert.equal(retried.status, 'transcribing')
    await t.db.prepare('UPDATE test_calls SET restart_at = restart_at - 30000 WHERE client_ref = ?').bind(REF).run()
    const done = (await (await t.fetch(`/api/callbridge/v1/test/calls/${REF}`, { headers: auth(token) })).json()).data
    assert.equal(done.status, 'done')
    assert.match(done.taskId, /^00T_TEST/)

    const tl = callBody({ ...FIELDS, client_ref: 'AAAAAAAA-0000', scenario: 'too_large' })
    assert.equal((await t.fetch('/api/callbridge/v1/test/calls', { method: 'POST', headers: { ...tl.headers, ...auth(token) }, body: tl.body })).status, 413)
    assert.deepEqual(t.mocks.calls, [], 'the test routes call nothing outside the Worker')
    assert.equal((await t.mf.getR2Bucket('AUDIO').then((b) => b.list())).objects.length, 0, 'and store no audio')
  } finally {
    await t.mf.dispose()
  }
})

test('status page API: overview, detail with dry-run log, flag forwards to the webhook', async () => {
  const t = await start({ bindings: { ...SF_BINDINGS, FLAG_WEBHOOK_URL: 'https://flag.example.test/hook' } })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    await cronUntilSettled(t, token, REF)
    const o = await (await t.fetch('/api/overview')).json()
    assert.equal(o.dryRun, true)
    assert.equal(o.calls.length, 1)
    assert.equal(o.calls[0].who, 'Jan Jansen')
    const d = await (await t.fetch(`/api/calls/${REF}`)).json()
    assert.equal(d.sfLog.length, 5)
    assert.equal(d.sfLog[0].payload.Subject, 'Call')
    const page = await t.fetch('/')
    assert.equal(page.status, 200)

    const flag = await t.fetch('/api/flag', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'fl-test-12345678', kind: 'kapot', page: '/#/', text: 'Knop doet niets', version: '1.7.1' }) })
    assert.equal(flag.status, 200)
    const sent = t.mocks.calls.find((c) => c.host === 'flag.example.test')
    assert.deepEqual(JSON.parse(sent.body), { kind: 'kapot', tool: 'callbridge-worker', page: '/#/', component: null, text: 'Knop doet niets', version: '1.7.1', screenshot: null })
  } finally {
    await t.mf.dispose()
  }
})
