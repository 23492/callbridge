// The chain test without a real call: a test call with a fixed test transcript, started from the status page (behind
// Access for Kiran). It skips the recording and AssemblyAI and starts at summarizing, so the real job, the real webhook,
// the Orca automation, the bot-API and the Salesforce steps run as for a real call. It exists only in dry-run: with
// SF_DRY_RUN anything but "true" it is refused, so a test call can never be written to Salesforce.

import { advance } from './pipeline.js'
import { ContactError, createSalesforce, dryRun, readsOn, RECORD_TYPES, resolveContact, SalesforceError, targetOf } from './salesforce.js'
import { HttpError, hex, isSfId, nowIso, randomId } from './util.js'

export const VIA = 'proefgesprek'

export const TEST_TRANSCRIPT = Object.freeze({
  language_code: 'nl',
  audio_duration: 95,
  utterances: [
    { speaker: 'A', start: 0, end: 6000, text: 'Goedemiddag, met Kiran van Welisa. Dit is een proefgesprek om de koppeling met de Orca-bot te testen.' },
    { speaker: 'B', start: 6500, end: 15000, text: 'Hoi Kiran. Prima, dan bespreken we kort de planning. Kun je volgende week dinsdag het voorstel sturen?' },
    { speaker: 'A', start: 15500, end: 24000, text: 'Ja, ik stuur het voorstel dinsdag. Zullen we daarna over twee weken een vervolgcall plannen?' },
    { speaker: 'B', start: 24500, end: 30000, text: 'Goed idee. Dan hoor ik je dan. Tot ziens.' },
  ],
})

const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor((ms % 60000) / 1000)).padStart(2, '0')}`
export const testFullText = () => TEST_TRANSCRIPT.utterances.map((u) => `[${fmt(u.start)} - ${fmt(u.end)}] Speaker ${u.speaker}: ${u.text}`).join('\n\n')

/** POST /api/test-call { salesforceId?, salesforceType? }: answers { clientRef, status } after the job is notified. */
export async function startTestCall(env, body) {
  if (!dryRun(env)) throw new HttpError(409, 'Een proefgesprek kan alleen in dry-run (SF_DRY_RUN niet "false"), zodat er nooit iets naar Salesforce gaat.', 'conflict')
  const sfId = typeof body?.salesforceId === 'string' && body.salesforceId.trim() ? body.salesforceId.trim() : null
  const sfType = sfId ? String(body?.salesforceType ?? 'Contact') : null
  if (sfId && (!isSfId(sfId) || !RECORD_TYPES.includes(sfType))) throw new HttpError(400, 'Geef een geldig Salesforce-id met type Contact, Lead of Account.', 'bad_request')
  let contact = null
  if (sfId) {
    try {
      contact = (await resolveContact(env, readsOn(env) ? createSalesforce(env) : null, { salesforceId: sfId, salesforceType: sfType, phone: null })).contact
    } catch (e) {
      if (e instanceof ContactError) throw new HttpError(422, 'Dat Salesforce-record bestaat niet.', 'not_found')
      if (e instanceof SalesforceError) throw new HttpError(503, e.message, 'salesforce')
      throw e
    }
  }
  const raw = hex(crypto.getRandomValues(new Uint8Array(12))).toUpperCase()
  const ref = `PROEF-${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16)}`
  const now = nowIso()
  const transcript = { ...TEST_TRANSCRIPT, full_text: testFullText() }
  await env.DB.prepare('INSERT INTO calls (client_ref, id, created_at, updated_at, status, direction, started_at, sf_id, sf_type, contact, via, target, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(ref, randomId('trx', 12), now, now, 'summarizing', 'Outbound', now, sfId, sfType, contact ? JSON.stringify(contact) : null, VIA, targetOf(contact), JSON.stringify(transcript))
    .run()
  const row = await advance(env, ref)
  return { clientRef: ref, status: row?.status ?? 'summarizing' }
}
