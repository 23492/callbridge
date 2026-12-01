// Pure functions against the Python originals (services/*.py) and the cockpit.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatTranscript, formatTimeMs } from '../src/assemblyai.js'
import { normalizeDueDate, extractText } from '../src/gemini.js'
import { callbackTaskPayload, callTaskPayload, nnoTaskPayload, noteRecord, overdueFollowupsSoql, searchTerm, isFollowupSubject } from '../src/salesforce.js'
import { followUpDateOf } from '../src/pipeline.js'
import { readMultipart } from '../src/multipart.js'

const CONTACT = { type: 'Contact', id: '003000000000001AAA', name: 'Jan', accountId: '001000000000001AAA', accountName: 'Acme' }
const ACCOUNT = { type: 'Account', id: '001000000000001AAA', name: 'Acme', accountId: '001000000000001AAA', accountName: 'Acme' }

test('NNO payloads as create_nno_task and create_callback_task', () => {
  assert.deepEqual(nnoTaskPayload(CONTACT, '2026-12-01'), { Subject: 'NNO', Type: 'Call', TaskSubtype: 'Call', Status: 'Completed', Priority: 'Normal', ActivityDate: '2026-12-01', WhoId: CONTACT.id, WhatId: CONTACT.accountId })
  assert.deepEqual(callbackTaskPayload(CONTACT, '2026-12-02'), { Subject: 'Call back', Type: 'Call', Status: 'Open', Priority: 'Normal', ActivityDate: '2026-12-02', WhoId: CONTACT.id, WhatId: CONTACT.accountId })
  // An Account is never a WhoId (FIELD_INTEGRITY_EXCEPTION in Python before the fix).
  assert.equal(nnoTaskPayload(ACCOUNT, '2026-12-01').WhoId, undefined)
  assert.equal(nnoTaskPayload(ACCOUNT, '2026-12-01').WhatId, ACCOUNT.id)
})

test('call Task for an Account and a Lead', () => {
  const a = callTaskPayload({ contact: ACCOUNT, summary: 's', durationSec: 59.6, direction: 'Inbound', callDate: '2026-12-01', followUpDate: null })
  assert.equal(a.WhoId, undefined)
  assert.equal(a.WhatId, ACCOUNT.id)
  assert.equal(a.CallType, 'Inbound')
  assert.equal(a.CallDurationInSeconds, 60)
  assert.equal('Auto_Generate_Follow_Up_Task__c' in a, false)
  const l = callTaskPayload({ contact: { type: 'Lead', id: '00Q000000000001AAA', name: 'L', accountId: null }, summary: 's', durationSec: 1, direction: 'x', callDate: '2026-12-01' })
  assert.equal(l.WhoId, '00Q000000000001AAA')
  assert.equal(l.WhatId, undefined)
  assert.equal(l.CallType, 'Outbound')
})

test('note body escapes HTML like html.escape(quote=False)', () => {
  const n = noteRecord({ fullText: 'A & B <x>\n"q"', contact: CONTACT, phone: '', callDate: '2026-01-05' })
  assert.equal(Buffer.from(n.Content, 'base64').toString(), '<p>A &amp; B &lt;x&gt;</p><p>"q"</p>')
  assert.equal(n.Title, 'Transcript call Jan 05-01-2026')
})

test('follow-up subjects match exactly, case and space insensitive', () => {
  assert.ok(isFollowupSubject('  call BACK '))
  assert.ok(!isFollowupSubject('send follow up email'))
  assert.ok(!isFollowupSubject('Call'))
  assert.match(overdueFollowupsSoql(CONTACT.id, '005000000000001AAA'), /Subject IN \('Call back', 'Follow up', 'Check in'\)/)
  assert.throws(() => overdueFollowupsSoql("x' OR 1=1", '005000000000001AAA'))
})

test('phone search term and follow-up date as main.py', () => {
  assert.equal(searchTerm('+31 6 1234 5678'), '31612345678')
  assert.equal(searchTerm('ab'), '')
  assert.equal(followUpDateOf([{ is_follow_up_call: true, due_date: '2027-01-01' }, { is_follow_up_call: false, due_date: '2027-02-01' }, { is_follow_up_call: true, due_date: '2027-03-01' }]), '2027-03-01')
  assert.equal(followUpDateOf([{ is_follow_up_call: true, due_date: null }]), null)
})

test('_normalize_due_date', () => {
  const today = '2026-12-01'
  assert.equal(normalizeDueDate('2026-12-15', today), '2026-12-15')
  assert.equal(normalizeDueDate('2026-11-20', today), null, 'recent past')
  assert.equal(normalizeDueDate('2026-01-15', today), '2027-01-15', 'missed year rollover')
  assert.equal(normalizeDueDate('2026-02-30', today), null)
  assert.equal(normalizeDueDate(null, today), null)
})

test('_format_transcript and _extract_text', () => {
  assert.equal(formatTimeMs(125_999), '2:05')
  const t = formatTranscript({ utterances: [{ speaker: 'A', start: 0, end: 1500, text: 'Hoi' }], audio_duration: 2 })
  assert.equal(t.full_text, '[0:00 - 0:01] Speaker A: Hoi')
  assert.equal(t.language_code, 'unknown')
  assert.equal(formatTranscript({ text: 'plain', audio_duration: 1 }).full_text, 'plain')
  assert.equal(extractText({ candidates: [{ content: { parts: [{ text: 'x', thought: true }, { text: 'a' }, { text: 'b' }] } }] }), 'a\nb')
  assert.throws(() => extractText({ candidates: [] }), /geen candidates/)
})

test('multipart: a boundary split over chunks, fields first, file bytes intact', async () => {
  const b = 'XyZ'
  const enc = new TextEncoder()
  const file = new Uint8Array(5000).map((_, i) => (i * 7) % 256)
  const parts = [enc.encode(`--${b}\r\nContent-Disposition: form-data; name="client_ref"\r\n\r\nABCDEFGH-1\r\n--${b}\r\nContent-Disposition: form-data; name="audio"; filename="a.mp3"\r\nContent-Type: audio/mpeg\r\n\r\n`), file, enc.encode(`\r\n--${b}--\r\n`)]
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) (all.set(p, o), (o += p.length))
  for (const size of [1, 3, 7, 64, 4096]) {
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < all.length; i += size) c.enqueue(all.slice(i, i + size))
        c.close()
      },
    })
    const got = []
    const r = await readMultipart(stream, { boundary: b, maxFileBytes: 10_000, onFile: async ({ fields }) => (assert.equal(fields.client_ref, 'ABCDEFGH-1'), { write: async (c) => got.push(...c), end: async () => {} }) })
    assert.equal(r.file.size, 5000, `chunk ${size}`)
    assert.deepEqual(Uint8Array.from(got), file, `chunk ${size}`)
  }
})
