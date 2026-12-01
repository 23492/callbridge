// Integration: an upload by the contract, through AssemblyAI and Gemini (mocked) to the dry-run Salesforce log.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cronUntilSettled, FIELDS, getCallJson, pairClient, REF, SF_BINDINGS, sfLog, start, upload } from './helpers.mjs'
import { SUMMARY_PROMPT, ACTION_EXTRACT_PROMPT } from '../src/prompts.js'

// A write is any non-GET to the data API; the POST to the OAuth token endpoint is a login, not a write.
const isSfWrite = (c) => c.host === 'welisa.my.salesforce.com' && c.method !== 'GET' && !c.url.includes('/services/oauth2/token')

test('upload -> transcript -> summary -> dry-run Salesforce log, nothing written to Salesforce', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    // 9 MiB of audio: more than one R2 part (8 MiB), so the streamed multipart upload is exercised.
    const audio = new Uint8Array(9 * 1024 * 1024).map((_, i) => i % 251)
    const res = await upload(t, token, FIELDS, audio)
    const first = await res.json()
    assert.equal(res.status, 202)
    assert.equal(first.ok, true)
    assert.equal(first.data.clientRef, REF)
    assert.match(first.data.id, /^trx_/)

    const view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'dry_run')
    assert.equal(view.taskId, null, 'dry-run never reports a taskId, so CallBridge keeps the recording')
    assert.deepEqual(view.contact, { type: 'Contact', id: '003000000000001AAA', name: 'Jan Jansen' })
    assert.deepEqual(view.account, { id: '001000000000001AAA', name: 'Acme BV' })

    // The audio reached AssemblyAI whole, once, with the Python request body.
    const aai = t.mocks.calls.filter((c) => c.host === 'api.assemblyai.com')
    assert.equal(aai.filter((c) => c.url.endsWith('/v2/upload')).length, 1)
    assert.equal(aai.find((c) => c.url.endsWith('/v2/upload')).body, `<${9 * 1024 * 1024} bytes>`)
    assert.deepEqual(JSON.parse(aai.find((c) => c.url.endsWith('/v2/transcript')).body), {
      audio_url: 'https://cdn.assemblyai.com/upload/abc',
      speaker_labels: true,
      language_detection: true,
      language_detection_options: { expected_languages: ['nl', 'en'] },
    })

    // Gemini got the Python prompts.
    const gem = t.mocks.calls.filter((c) => c.host === 'generativelanguage.googleapis.com').map((c) => JSON.parse(c.body))
    assert.equal(gem.length, 2)
    assert.ok(gem[0].contents[0].parts[0].text.startsWith(SUMMARY_PROMPT + '\n\nDe datum van vandaag is: '))
    assert.ok(gem[0].contents[0].parts[0].text.includes('<transcript>\n[0:00 - 0:04] Speaker A: Goedemiddag, met Kiran van Welisa.\n\n[0:04 - 0:09] Speaker B:'))
    assert.deepEqual(gem[0].generationConfig, { thinkingConfig: { thinkingLevel: 'high' } })
    assert.ok(gem[1].contents[0].parts[0].text.startsWith(ACTION_EXTRACT_PROMPT))
    assert.deepEqual(gem[1].generationConfig, { responseMimeType: 'application/json' })

    // Exactly what would have been written, in order.
    const log = await sfLog(t, REF)
    assert.deepEqual(log.map((l) => `${l.op} ${l.sobject}`), ['create Task', 'create ContentNote', 'create ContentDocumentLink', 'update Task', 'create Task'])
    assert.ok(log.every((l) => l.dry_run === 1))
    assert.deepEqual(log[0].payload, {
      Subject: 'Call',
      Type: 'Call',
      TaskSubtype: 'Call',
      Status: 'Completed',
      Priority: 'Normal',
      Log_Type__c: 'Sales Call',
      CallType: 'Outbound',
      CallDurationInSeconds: 125,
      ActivityDate: '2026-12-01',
      Description: t.mocks.summary,
      WhoId: '003000000000001AAA',
      Auto_Generate_Follow_Up_Task__c: '2027-01-08',
      WhatId: '001000000000001AAA',
    })
    assert.equal(log[1].payload.Title, 'Transcript call Jan Jansen 01-12-2026')
    assert.equal(Buffer.from(log[1].payload.Content, 'base64').toString('utf8'), '<p>[0:00 - 0:04] Speaker A: Goedemiddag, met Kiran van Welisa.</p><p></p><p>[0:04 - 0:09] Speaker B: Hoi Kiran, fijn dat je belt. Stuur je het voorstel voor 15 december?</p>')
    assert.deepEqual(log[2].payload, { ContentDocumentId: log[1].record_id, LinkedEntityId: log[0].record_id, ShareType: 'V', Visibility: 'AllUsers' })
    // Only the overdue 'Call back' is completed; 'send follow up email' is left alone (exact subject match).
    assert.equal(log[3].record_id, '00T000000000009AAA')
    assert.deepEqual(log[3].payload, { Status: 'Completed' })
    // One action Task: the follow-up call rides on Auto_Generate_Follow_Up_Task__c, as in main.py.
    assert.deepEqual(log[4].payload, { Subject: 'Voorstel sturen', Status: 'Not Started', Priority: 'Normal', Description: 'Voorstel sturen', WhoId: '003000000000001AAA', ActivityDate: '2026-12-15', WhatId: '001000000000001AAA' })

    // Negative: dry-run sent nothing to Salesforce but reads.
    assert.deepEqual(t.mocks.calls.filter(isSfWrite), [])
    assert.ok(t.mocks.calls.some((c) => c.host === 'welisa.my.salesforce.com' && c.method === 'GET'), 'reads did happen, so the mock was reachable')
  } finally {
    await t.mf.dispose()
  }
})

test('negative: dry-run with Salesforce reads off contacts Salesforce not at all', async () => {
  const t = await start({ bindings: { SF_INSTANCE_URL: 'https://welisa.my.salesforce.com', SF_REFRESH_TOKEN: 'test-refresh-token-0123456789' } })
  try {
    const token = await pairClient(t)
    await upload(t, token, { ...FIELDS, salesforce_id: '001000000000001AAA', salesforce_type: 'Account' })
    const view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'dry_run')
    assert.equal((await sfLog(t, REF)).filter((l) => l.sobject === 'Task').length, 2)
    assert.deepEqual(t.mocks.calls.filter((c) => c.host === 'welisa.my.salesforce.com'), [])
  } finally {
    await t.mf.dispose()
  }
})

test('idempotent: the same client_ref twice is processed once; same audio under another ref is a duplicate', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  try {
    const token = await pairClient(t)
    const a = await (await upload(t, token, FIELDS)).json()
    const again = await upload(t, token, FIELDS)
    const b = await again.json()
    assert.equal(again.status, 200)
    assert.equal(b.data.id, a.data.id)
    await cronUntilSettled(t, token, REF)
    const third = await (await upload(t, token, FIELDS)).json()
    assert.equal(third.data.id, a.data.id)
    assert.equal(third.data.status, 'done')
    const worker = await t.mf.getWorker()
    for (let i = 0; i < 3; i++) await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date() })
    assert.equal(t.mocks.calls.filter((c) => c.url.endsWith('/v2/upload')).length, 1, 'AssemblyAI got the audio once')
    assert.equal(t.mocks.calls.filter((c) => c.host === 'generativelanguage.googleapis.com').length, 2, 'Gemini summary + actions once')
    assert.equal((await sfLog(t, REF)).filter((l) => l.op === 'create' && l.sobject === 'Task').length, 2, 'one call Task, one action Task')
    const objects = await (await t.mf.getR2Bucket('AUDIO')).list({ prefix: 'audio/' })
    assert.equal(objects.objects.length, 1, 'one stored recording')

    const OTHER = '7A2C4D3B-2222-4333-8444-A55566667777'
    const dup = await upload(t, token, { ...FIELDS, client_ref: OTHER })
    const d = await dup.json()
    assert.equal(dup.status, 200)
    assert.equal(d.data.status, 'duplicate')
    assert.equal(d.data.duplicateOf, REF)
    assert.equal((await getCallJson(t, token, OTHER)).status, 'duplicate')
    assert.equal(t.mocks.calls.filter((c) => c.url.endsWith('/v2/upload')).length, 1)
  } finally {
    await t.mf.dispose()
  }
})

test('an AssemblyAI failure ends in failed with retry, and POST retry recovers it', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.aaiUploadFails = 3
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const failed = await cronUntilSettled(t, token, REF)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.step, 'uploading')
    assert.equal(failed.retry, true)
    assert.equal(failed.error, 'AssemblyAI is tijdelijk niet bereikbaar (500).')
    assert.equal((await sfLog(t, REF)).length, 0)

    const retry = await t.fetch(`/api/callbridge/v1/calls/${REF}/retry`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    assert.equal(retry.status, 200)
    const done = await cronUntilSettled(t, token, REF)
    assert.equal(done.status, 'done')
    assert.equal(done.step, 'dry_run')
    assert.equal((await sfLog(t, REF)).filter((l) => l.sobject === 'Task' && l.op === 'create').length, 2)
    const again = await t.fetch(`/api/callbridge/v1/calls/${REF}/retry`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    assert.equal(again.status, 409, 'retry only for a failed call')
  } finally {
    await t.mf.dispose()
  }
})

test('an AssemblyAI job error fails at transcribing; the status page retry submits the audio again', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.aaiStatus = 'error'
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const failed = await cronUntilSettled(t, token, REF)
    assert.equal(failed.step, 'transcribing')
    assert.match(failed.error, /AssemblyAI meldt een fout: audio unreadable/)
    t.mocks.aaiStatus = 'completed'
    const r = await t.fetch(`/api/calls/${REF}/retry`, { method: 'POST' })
    assert.equal(r.status, 200)
    assert.equal((await cronUntilSettled(t, token, REF)).status, 'done')
    assert.equal(t.mocks.calls.filter((c) => c.url.endsWith('/v2/upload')).length, 2)
  } finally {
    await t.mf.dispose()
  }
})

test('a transient Gemini 503 is retried on the next tick without failing the call', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.gemini503 = 1
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    const view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
  } finally {
    await t.mf.dispose()
  }
})

test('without an account the call waits for one and nothing is written', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    await upload(t, token, { ...FIELDS, salesforce_id: '', salesforce_type: '' })
    const view = await cronUntilSettled(t, token, REF)
    assert.equal(view.status, 'done')
    assert.equal(view.step, 'waiting_for_account')
    assert.equal(view.taskId, null)
    assert.equal((await sfLog(t, REF)).length, 0)
  } finally {
    await t.mf.dispose()
  }
})
