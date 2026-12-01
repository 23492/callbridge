// The four points of the phase-1 verification (reports/2026-12-01-callbridge-fase1-verificatie.md), each written to
// fail on commit d0fe8a3 before its fix.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMocks, cronUntilSettled, FIELDS, getCallJson, pairClient, REF, SF_BINDINGS, sfLog, start, upload } from './helpers.mjs'

const auth = (token) => ({ authorization: `Bearer ${token}` })
const sfPosts = (t, obj) => t.mocks.calls.filter((c) => c.host === 'welisa.my.salesforce.com' && c.method === 'POST' && c.url.endsWith(`/sobjects/${obj}`))

// 1a. With reads off (the phase-1 default) a picked Contact is written as main.py create_call_log does for a contact
// without a known account: a call Task with WhoId only. Before the fix it ended on waiting_for_account, untouched.
test('1a: reads off, Contact picked: the call goes through the (dry-run) write with WhoId, not waiting_for_account', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'dry_run')
    const task = (await sfLog(t, REF))[0]
    assert.equal(task.sobject, 'Task')
    assert.equal(task.payload.WhoId, '003000000000001AAA')
    assert.equal('WhatId' in task.payload, false)
  } finally {
    await t.mf.dispose()
  }
})

// 1b. A call that is done (waiting for an account, or only logged in dry-run) can be processed again from the status
// page: the contact is looked up again with the current settings and the write runs with the current dry-run setting.
// Dry-run fake ids are never reused in a live write.
test('1b: POST /api/calls/<ref>/reprocess re-resolves the contact and writes again, live after dry-run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbw-'))
  const mocks = createMocks()
  let t = await start({ persist: dir, mocks })
  try {
    const token = await pairClient(t)
    // Only a phone number, reads off: nothing to write to, so it waits.
    await upload(t, token, { ...FIELDS, salesforce_id: '', salesforce_type: '' })
    assert.equal((await cronUntilSettled(t, token, REF)).step, 'waiting_for_account')
    await t.mf.dispose()

    // Reads on, still dry-run: the phone lookup finds the contact now.
    mocks.sf.phoneHit = { Id: '003000000000002AAA', Name: 'Piet Pieters', AccountId: '001000000000002AAA', Account: { Name: 'Beta BV' } }
    t = await start({ persist: dir, mocks, bindings: SF_BINDINGS })
    const r = await t.fetch(`/api/calls/${REF}/reprocess`, { method: 'POST' })
    assert.equal(r.status, 200)
    let view = await cronUntilSettled(t, token, REF)
    assert.deepEqual([view.status, view.step, view.account?.id], ['done', 'dry_run', '001000000000002AAA'])
    const dry = await sfLog(t, REF)
    assert.equal(dry[0].payload.WhatId, '001000000000002AAA')
    assert.equal(dry[0].dry_run, 1)
    await t.mf.dispose()

    // Live: the reprocess writes for real, with real ids in the note link, and the app gets its taskId.
    mocks.sfWritesOk = true
    t = await start({ persist: dir, mocks, bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
    assert.equal((await t.fetch(`/api/calls/${REF}/reprocess`, { method: 'POST' })).status, 200)
    view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'done')
    assert.match(view.taskId, /^00T9/)
    const link = JSON.parse(mocks.calls.find((c) => c.url.endsWith('/sobjects/ContentDocumentLink')).body)
    assert.match(link.ContentDocumentId, /^0699/)
    assert.equal(link.LinkedEntityId, view.taskId)
    // Written for real: reprocess is refused now, so a call is never logged twice.
    assert.equal((await t.fetch(`/api/calls/${REF}/reprocess`, { method: 'POST' })).status, 409)
  } finally {
    await t.mf.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

// 2. Echo masks every secret header the cockpit masks, the Access service token secret above all.
test('2: test/echo masks cf-access-client-secret and the other secret headers', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    const secrets = { 'cf-access-client-secret': 'supersecretvalue99', 'proxy-authorization': 'Basic abcdefgh1234', 'x-api-key': 'key-abcdefgh5678', 'x-auth-token': 'tok-abcdefgh9012' }
    const res = await t.fetch('/api/callbridge/v1/test/echo', { headers: { ...auth(token), 'cf-access-client-id': 'id.access', ...secrets } })
    const text = await res.text()
    for (const v of Object.values(secrets)) assert.equal(text.includes(v), false, `${v} leaked`)
    const h = JSON.parse(text).data.headers
    assert.equal(h['cf-access-client-secret'], '***ue99')
    assert.equal(h['x-api-key'], '***5678')
    assert.equal(h['cf-access-client-id'], 'id.access', 'the client id is not a secret')
  } finally {
    await t.mf.dispose()
  }
})

// 3. The call Task checkpoint: a live write that fails after the Task and is retried creates the call Task once.
test('3: a failed live write retried twice creates the call Task exactly once', async () => {
  const mocks = createMocks()
  mocks.sfWritesOk = true
  mocks.sfFailNote = 4
  const t = await start({ mocks, bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    let view = await cronUntilSettled(t, token, REF)
    assert.deepEqual([view.status, view.step], ['failed', 'writing'])
    for (let i = 0; i < 2 && view.status === 'failed'; i++) {
      assert.equal((await t.fetch(`/api/callbridge/v1/calls/${REF}/retry`, { method: 'POST', headers: auth(token) })).status, 200)
      view = await cronUntilSettled(t, token, REF)
    }
    assert.equal(view.status, 'done')
    const subjects = sfPosts(t, 'Task').map((c) => JSON.parse(c.body).Subject)
    assert.deepEqual(subjects, ['Call', 'Voorstel sturen'])
    assert.equal(sfPosts(t, 'ContentDocumentLink').length, 1)
  } finally {
    await t.mf.dispose()
  }
})

// 4. An Access refusal by the Worker itself must read as "log in" in the app, not as a rejected recording.
// App rule (Core/DSHProtocol.swift classifyDSHResponse, step 3): a WWW-Authenticate header starting with
// "Cloudflare-Access" is accessMissing, whatever the status; a JSON 403 without it is rejected (session failed).
test('4: an Access refusal on the app routes carries WWW-Authenticate: Cloudflare-Access', async () => {
  const t = await start({ bindings: { DEV_SKIP_ACCESS: 'false', ACCESS_AUD: 'PLACEHOLDER-access-aud' } })
  try {
    for (const path of ['/api/callbridge/v1/health', '/api/callbridge/v1/calls/' + REF, '/cockpit/api/callbridge/v1/pair']) {
      const res = await t.fetch(path, { method: path.endsWith('pair') ? 'POST' : 'GET' })
      assert.equal(res.status, 403, path)
      assert.match(res.headers.get('www-authenticate') ?? '', /^Cloudflare-Access/, path)
      assert.equal((await res.json()).ok, false)
    }
  } finally {
    await t.mf.dispose()
  }
  // A refusal of the client token stays a JSON 401 (app: "Koppel opnieuw"), without the Access header.
  const u = await start()
  try {
    const res = await u.fetch('/api/callbridge/v1/health')
    assert.equal(res.status, 401)
    assert.equal(res.headers.get('www-authenticate'), null)
  } finally {
    await u.mf.dispose()
  }
})

// A write that began in dry-run and is retried after the switch to live starts over: no DRYRUN id may reach Salesforce.
test('dry-run to live: a half-done dry-run write retried live starts over with real ids', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cbw-'))
  const mocks = createMocks()
  let t = await start({ persist: dir, mocks, bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    assert.equal((await cronUntilSettled(t, token, REF)).step, 'dry_run')
    // As if the dry-run write had stopped after the note: failed at writing, with fake ids in the checkpoints.
    await t.db.prepare("UPDATE calls SET status = 'failed', failed_step = 'writing', error = 'x', write = ? WHERE client_ref = ?")
      .bind(JSON.stringify({ dryRun: true, taskId: 'DRYRUN-Task-0001', noteId: 'DRYRUN-ContentNote-0002' }), REF)
      .run()
    await t.mf.dispose()

    mocks.sfWritesOk = true
    t = await start({ persist: dir, mocks, bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
    assert.equal((await t.fetch(`/api/callbridge/v1/calls/${REF}/retry`, { method: 'POST', headers: auth(token) })).status, 200)
    const view = await cronUntilSettled(t, token, REF)
    assert.deepEqual([view.status, view.step], ['done', 'done'])
    const writes = mocks.calls.filter((c) => c.host === 'welisa.my.salesforce.com' && c.url.includes('/sobjects/'))
    assert.deepEqual(writes.map((c) => `${c.method} ${c.url.split('/sobjects/')[1].split('/')[0]}`), ['POST Task', 'POST ContentNote', 'POST ContentDocumentLink', 'PATCH Task', 'POST Task'])
    assert.equal(writes.some((c) => String(c.body).includes('DRYRUN')), false, 'no fake id reached Salesforce')
  } finally {
    await t.mf.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
