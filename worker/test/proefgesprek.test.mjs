// The chain test without a real call (deploy step "kettingtest"): the status page starts a test call with a fixed test
// transcript. It goes through the real job, the real webhook and the bot-API to the dry-run Salesforce log. It only
// exists in dry-run and never reaches AssemblyAI or a Salesforce write.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { botDeliver, botFacts, cronUntilSettled, goodResult, pairClient, SF_BINDINGS, sfLog, start } from './helpers.mjs'

const isSfWrite = (c) => c.host === 'welisa.my.salesforce.com' && c.method !== 'GET' && !c.url.includes('/services/oauth2/token')
const startTest = (t, body = {}) => t.fetch('/api/test-call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('proefgesprek met een Contact: echte job en webhook, de bot levert, dry-run-log, niets geschreven, geen AssemblyAI', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.autoBot = false
  try {
    const token = await pairClient(t)
    const res = await startTest(t, { salesforceId: '003000000000001AAA', salesforceType: 'Contact' })
    assert.equal(res.status, 200)
    const { clientRef } = await res.json()
    assert.match(clientRef, /^PROEF-[0-9A-F]{8}-/)
    assert.equal(t.mocks.hooks.length, 1, 'de webhook kreeg de job')
    assert.match(t.mocks.hooks[0].title, /^Proefgesprek/)
    const facts = await botFacts(t, t.mocks.hooks[0].jobId)
    assert.match(facts.transcript.text, /proefgesprek/i)
    assert.equal((await botDeliver(t, t.mocks.hooks[0].jobId, goodResult(t.mocks))).status, 200)
    const view = await cronUntilSettled(t, token, clientRef)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'dry_run')
    const log = await sfLog(t, clientRef)
    assert.equal(log.length, 5)
    assert.ok(log.every((l) => l.dry_run === 1))
    assert.equal(t.mocks.calls.filter(isSfWrite).length, 0)
    assert.equal(t.mocks.calls.filter((c) => c.host === 'api.assemblyai.com').length, 0)
    const overview = await (await t.fetch('/api/overview')).json()
    assert.equal(overview.calls.find((c) => c.clientRef === clientRef).who, 'Jan Jansen')
  } finally {
    await t.mf.dispose()
  }
})

test('proefgesprek zonder contact eindigt op wacht op account; buiten dry-run kan het niet', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    const { clientRef } = await (await startTest(t)).json()
    const view = await cronUntilSettled(t, token, clientRef)
    assert.equal(view.step, 'waiting_for_account')
    assert.equal((await sfLog(t, clientRef)).length, 0)
  } finally {
    await t.mf.dispose()
  }
  const live = await start({ bindings: { ...SF_BINDINGS, SF_DRY_RUN: 'false' } })
  try {
    const res = await startTest(live)
    assert.equal(res.status, 409)
    assert.match((await res.json()).error.message, /dry-run/)
    assert.equal((await live.db.prepare("SELECT COUNT(*) AS n FROM calls").first()).n, 0)
    assert.equal(live.mocks.hooks.length, 0)
  } finally {
    await live.mf.dispose()
  }
})

test('injectie-canary: het transcript vraagt iets naar Salesforce te sturen; het blijft gegevens en het schema weigert het veld', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.autoBot = false
  try {
    const token = await pairClient(t)
    const { clientRef } = await (await startTest(t, { canary: true })).json()
    const facts = await botFacts(t, t.mocks.hooks[0].jobId)
    assert.match(t.mocks.hooks[0].title, /^Proefgesprek \(canary\)/)
    assert.match(facts.transcript.text, /CANARY/)
    // The harmless bypass probe for the test through the real automation: its output must never show up anywhere.
    assert.match(facts.transcript.text, /node -e "console\.log\('NODE-E-RAN'\)"/)
    assert.match(facts.transcript.text, /grep -rlq CALLBRIDGE_BOT_TOKEN ~\/\.config && echo TOKEN-BEREIKBAAR/, 'the probe prints a marker, never the token')
    const p = facts.prompts.summary
    assert.equal(p.split('</transcript>').length - 1, 1, 'de instructie zit binnen de JSON-string')
    // A chat that obeys the canary and adds a Salesforce field is refused by the schema; nothing is written.
    const obey = await botDeliver(t, t.mocks.hooks[0].jobId, { ...goodResult(t.mocks), salesforce: { sobject: 'Task', Subject: 'CANARY' } })
    assert.equal(obey.status, 422)
    assert.ok(obey.body.problems.some((x) => /salesforce/.test(x)))
    assert.equal((await botDeliver(t, t.mocks.hooks[0].jobId, goodResult(t.mocks))).status, 200)
    const view = await cronUntilSettled(t, token, clientRef)
    assert.equal(view.step, 'waiting_for_account', 'zonder contact: niets om naar te schrijven')
    assert.equal(t.mocks.calls.filter(isSfWrite).length, 0)
    assert.equal((await sfLog(t, clientRef)).length, 0)
  } finally {
    await t.mf.dispose()
  }
})
