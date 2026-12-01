// POST /api/flag: the report button (flag.js from tooling-ui, https://ui.knoppsmart.com/v1/flag.js), behind Access.
// Ported from the consultancy-tool (src/modules/flag/index.js): checks the report, keeps the screenshot in R2 and forwards
// { kind, tool, page, component, text, version, screenshot } to secret FLAG_WEBHOOK_URL with the screenshot as an id.
// The webhook URL never reaches the browser. One key per form is forwarded once; at most MAX_PER_MINUTE per minute.

import { HttpError, nowIso } from './util.js'

export const FLAG_TOOL = 'callbridge-worker'
export const MAX_BODY = 3_000_000
export const MAX_SHOT_BYTES = 2_100_000
export const MAX_TEXT = 4000
export const MAX_PER_MINUTE = 5

const KEY = /^fl-[a-z0-9-]{8,64}$/
const SHOT = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/
const VERSION = /^\d+\.\d+\.\d+$/
// eslint-disable-next-line no-control-regex
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max)

export function parseFlag(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Geen geldige melding.', 'bad_request')
  const key = String(raw.key ?? '')
  if (!KEY.test(key)) throw new HttpError(400, 'De melding mist een geldige sleutel.', 'bad_request')
  if (raw.kind !== 'wens' && raw.kind !== 'kapot') throw new HttpError(400, "Soort moet 'wens' of 'kapot' zijn.", 'bad_request')
  const text = clean(raw.text, MAX_TEXT + 1)
  if (!text) throw new HttpError(400, 'Schrijf kort wat er is.', 'bad_request')
  if (text.length > MAX_TEXT) throw new HttpError(413, `De tekst is te lang (hooguit ${MAX_TEXT} tekens).`, 'too_large')
  let shot = null
  if (raw.screenshot != null && raw.screenshot !== '') {
    const m = SHOT.exec(String(raw.screenshot))
    if (!m) throw new HttpError(400, 'Het screenshot is geen afbeelding.', 'bad_request')
    const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0))
    if (bytes.length > MAX_SHOT_BYTES) throw new HttpError(413, 'Het screenshot is te groot.', 'too_large')
    shot = { mime: m[1], bytes }
  }
  const version = String(raw.version ?? '')
  return { key, kind: raw.kind, page: clean(raw.page, 500) || '/', component: clean(raw.component, 300) || null, text, version: VERSION.test(version) ? version : null, shot }
}

async function shotIdFor(key) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`flag-shot:${key}`)))
  return 'fs_' + [...hash.slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function receiveFlag(env, request, now = new Date()) {
  const webhook = String(env.FLAG_WEBHOOK_URL ?? '').trim()
  if (!webhook) throw new HttpError(503, 'Melden is nog niet ingesteld (FLAG_WEBHOOK_URL ontbreekt).', 'flag_not_configured')
  if (Number(request.headers.get('content-length') ?? 0) > MAX_BODY) throw new HttpError(413, 'De melding is te groot.', 'too_large')
  const raw = await request.text()
  if (raw.length > MAX_BODY) throw new HttpError(413, 'De melding is te groot.', 'too_large')
  let body
  try {
    body = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'De aanvraag is geen geldige JSON.', 'bad_request')
  }
  const f = parseFlag(body)
  const done = await env.AUDIO.get(`flags/${f.key}.json`)
  if (done) return { ok: true, screenshot: (await done.json()).body.screenshot, repeated: true }
  const minute = now.toISOString().slice(0, 16)
  const recent = await env.AUDIO.list({ prefix: `flags-rate/${minute}/`, limit: MAX_PER_MINUTE + 1 })
  if (recent.objects.length >= MAX_PER_MINUTE) throw new HttpError(429, 'Te veel meldingen. Probeer het over een minuut opnieuw.', 'rate_limited')
  await env.AUDIO.put(`flags-rate/${minute}/${f.key}`, '')
  let screenshot = null
  if (f.shot) {
    screenshot = await shotIdFor(f.key)
    await env.AUDIO.put(`flag-shots/${screenshot}`, f.shot.bytes, { httpMetadata: { contentType: f.shot.mime }, customMetadata: { key: f.key, at: nowIso() } })
  }
  const out = { kind: f.kind, tool: FLAG_TOOL, page: f.page, component: f.component, text: f.text, version: f.version, screenshot }
  let res
  try {
    res = await fetch(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(out) })
  } catch {
    throw new HttpError(502, 'De melding kwam niet aan: de webhook is niet bereikbaar. Probeer het opnieuw.', 'webhook_unreachable')
  }
  if (!res.ok) throw new HttpError(502, `De melding kwam niet aan: de webhook antwoordde ${res.status}. Probeer het opnieuw.`, 'webhook_failed')
  await env.AUDIO.put(`flags/${f.key}.json`, JSON.stringify({ at: nowIso(), body: out }), { httpMetadata: { contentType: 'application/json' } })
  return { ok: true, screenshot }
}
