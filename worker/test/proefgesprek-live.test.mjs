// A test call (proefgesprek) never reaches Salesforce, in any mode. The hercontrole measured one real Task POST when
// SF_DRY_RUN was switched to false after a test call and "Opnieuw verwerken" was clicked. Every path is tried here with
// dry-run OFF and a Salesforce that accepts writes, so a missed guard shows up as a real POST: reprocess, retry from the
// status page and from the app, a call that sits in writing when the cron runs, and the write chokepoint itself.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { botDeliver, createMocks, cronUntilSettled, goodResult, pairClient, SF_BINDINGS, start } from './helpers.mjs'

const isSfWrite = (c) => c.host === 'welisa.my.salesforce.com' && c.method !== 'GET' && !c.url.includes('/services/oauth2/token')
const LIVE = { ...SF_BINDINGS, SF_DRY_RUN: 'false' }

/** A finished test call (dry_run) with a Contact, then the Worker restarted live on the same D1. */
async function liveAfterTestCall() {
  const dir = mkdtempSync(join(tmpdir(), 'cbw-proef-'))
  const mocks = createMocks()
  mocks.autoBot = false
  let t = await start({ persist: dir, mocks, bindings: SF_BINDINGS })
  const token = await pairClient(t)
  const { clientRef } = await (await t.fetch('/api/test-call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ salesforceId: '003000000000001AAA', salesforceType: 'Contact' }) })).json()
  await botDeliver(t, mocks.hooks[0].jobId, goodResult(mocks))
  const view = await cronUntilSettled(t, token, clientRef)
  assert.equal(view.step, 'dry_run')
  await t.mf.dispose()
  mocks.sfWritesOk = true // a missed guard would now really write
  t = await start({ persist: dir, mocks, bindings: LIVE })
  return { t, token, clientRef, mocks, cleanup: async () => { await t.mf.dispose(); rmSync(dir, { recursive: true, force: true }) } }
}

test('proefgesprek live: Opnieuw verwerken wordt geweigerd en schrijft niets', async () => {
  const { t, token, clientRef, mocks, cleanup } = await liveAfterTestCall()
  try {
    const r = await t.fetch(`/api/calls/${clientRef}/reprocess`, { method: 'POST' })
    assert.equal(r.status, 409)
    assert.match((await r.json()).error.message, /proefgesprek/i)
    await cronUntilSettled(t, token, clientRef)
    const overview = await (await t.fetch('/api/overview')).json()
    assert.equal(overview.calls.find((c) => c.clientRef === clientRef).reprocess, false, 'geen knop Opnieuw verwerken')
    assert.equal(mocks.calls.filter(isSfWrite).length, 0)
  } finally {
    await cleanup()
  }
})

test('proefgesprek live: Opnieuw proberen (statuspagina en app) wordt geweigerd en schrijft niets', async () => {
  const { t, token, clientRef, mocks, cleanup } = await liveAfterTestCall()
  try {
    await t.db.prepare("UPDATE calls SET status = 'failed', failed_step = 'writing', error = 'x', write = '{}' WHERE client_ref = ?").bind(clientRef).run()
    const page = await t.fetch(`/api/calls/${clientRef}/retry`, { method: 'POST' })
    assert.equal(page.status, 409)
    const app = await t.fetch(`/api/callbridge/v1/calls/${clientRef}/retry`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    assert.equal(app.status, 409)
    assert.equal((await app.json()).ok, false)
    await (await t.mf.getWorker()).scheduled({ cron: '* * * * *', scheduledTime: new Date() })
    assert.equal((await t.db.prepare('SELECT status FROM calls WHERE client_ref = ?').bind(clientRef).first()).status, 'failed')
    assert.equal(mocks.calls.filter(isSfWrite).length, 0)
  } finally {
    await cleanup()
  }
})

test('proefgesprek live: een proefgesprek in writing faalt bij de cron, zonder schrijfactie', async () => {
  const { t, token, clientRef, mocks, cleanup } = await liveAfterTestCall()
  try {
    await t.db.prepare("UPDATE calls SET status = 'writing', write = '{}' WHERE client_ref = ?").bind(clientRef).run()
    const view = await cronUntilSettled(t, token, clientRef)
    assert.equal(view.status, 'failed')
    assert.equal(view.step, 'writing')
    assert.match(view.error, /proefgesprek/i)
    assert.equal(mocks.calls.filter(isSfWrite).length, 0)
  } finally {
    await cleanup()
  }
})

test('proefgesprek live: de markering blijft, ook als via is overschreven', async () => {
  const { t, token, clientRef, mocks, cleanup } = await liveAfterTestCall()
  try {
    // Even with via overwritten (as reprocess does when it finds another contact), the call stays a test call.
    await t.db.prepare("UPDATE calls SET via = 'provided', status = 'writing', write = '{}' WHERE client_ref = ?").bind(clientRef).run()
    const view = await cronUntilSettled(t, token, clientRef)
    assert.equal(view.status, 'failed')
    assert.equal(mocks.calls.filter(isSfWrite).length, 0)
    assert.equal((await t.db.prepare('SELECT test_call FROM calls WHERE client_ref = ?').bind(clientRef).first()).test_call, 1)
  } finally {
    await cleanup()
  }
})
