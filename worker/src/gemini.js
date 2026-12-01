// Gemini: the summary and the action items, with the prompts, payloads and parsing of services/summarizer.py.
//
//   summarize(env, transcript, today)     -> the summary text (generate_summary)
//   extractActions(env, summary, today)   -> [{ description, due_date, is_follow_up_call }] (extract_action_items)
//   normalizeDueDate(value, today)        -> YYYY-MM-DD or null (_normalize_due_date)
//
// One HTTP attempt per call. The Python retry rules map onto ServiceError.transient (5xx, 429, network); the pipeline
// tries again on the next tick. A daily-quota 429 is final, as in Python. The key (secret GEMINI_API_KEY) never reaches
// an error or log line.

import { ServiceError } from './assemblyai.js'
import { ACTION_EXTRACT_PROMPT, SUMMARY_PROMPT } from './prompts.js'

const BASE = 'https://generativelanguage.googleapis.com/v1beta/models/'

const model = (env) => String(env.GEMINI_MODEL || 'gemini-3-flash-preview')

async function post(env, payload, label) {
  const k = typeof env.GEMINI_API_KEY === 'string' ? env.GEMINI_API_KEY.trim() : ''
  if (!k) throw new ServiceError('Gemini-key ontbreekt: zet de Worker-secret GEMINI_API_KEY.', false)
  let res
  try {
    res = await fetch(`${BASE}${model(env)}:generateContent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': k }, body: JSON.stringify(payload) })
  } catch {
    throw new ServiceError(`Gemini is niet bereikbaar (${label}).`, true)
  }
  if (res.status === 429) {
    const lowered = (await res.text().catch(() => '')).toLowerCase()
    if (lowered.includes('resource_exhausted') && (lowered.includes('per day') || lowered.includes('perday'))) {
      throw new ServiceError('Gemini dagelijkse quota is op — probeer het morgen opnieuw.', false)
    }
    throw new ServiceError(`Gemini antwoordt 429 (${label}).`, true)
  }
  if ([500, 502, 503, 504].includes(res.status)) throw new ServiceError(`Gemini antwoordt ${res.status} (${label}).`, true)
  if (!res.ok) throw new ServiceError(`Gemini weigert het verzoek (${res.status}, ${label}).`, false)
  return res.json()
}

/** _extract_text: the non-thought text parts of the first candidate. */
export function extractText(data) {
  const candidates = data?.candidates ?? []
  if (!candidates.length) throw new ServiceError(`Gemini gaf geen antwoord (geen candidates, blockReason: ${data?.promptFeedback?.blockReason ?? 'unknown'})`, false)
  const parts = candidates[0]?.content?.parts ?? []
  const text = parts.filter((p) => p && typeof p === 'object' && !p.thought && p.text).map((p) => p.text).join('\n')
  if (!text.trim()) throw new ServiceError(`Gemini gaf een leeg antwoord (finishReason: ${candidates[0]?.finishReason ?? 'unknown'})`, false)
  return text
}

export const summaryPayload = (transcript, today) => ({
  contents: [{ parts: [{ text: `${SUMMARY_PROMPT}\n\nDe datum van vandaag is: ${today}\n\n<transcript>\n${transcript}\n</transcript>` }] }],
  generationConfig: { thinkingConfig: { thinkingLevel: 'high' } },
})

export const actionsPayload = (summary, today) => ({
  contents: [{ parts: [{ text: `${ACTION_EXTRACT_PROMPT}\n\nDe datum van vandaag is: ${today}\n\n<samenvatting>\n${summary}\n</samenvatting>` }] }],
  generationConfig: { responseMimeType: 'application/json' },
})

export async function summarize(env, transcript, today) {
  return extractText(await post(env, summaryPayload(transcript, today), 'summary'))
}

const DAY = 86_400_000
const toDate = (s) => new Date(`${s}T00:00:00Z`)
const iso = (d) => d.toISOString().slice(0, 10)

/** _normalize_due_date: a valid date on or after today; more than 30 days back rolls to the next year; else null. */
export function normalizeDueDate(value, today) {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null
  const due = toDate(v)
  if (Number.isNaN(due.getTime()) || iso(due) !== v) return null
  if (v >= today) return v
  if ((toDate(today) - due) / DAY <= 30) return null
  const md = v.slice(5)
  const y = Number(today.slice(0, 4))
  for (const year of [y, y + 1]) {
    const cand = `${year}-${md}`
    if (iso(toDate(cand)) !== cand) return null // 29-02 in a non-leap year
    if (cand >= today) return cand
  }
  return null
}

export async function extractActions(env, summary, today) {
  const text = extractText(await post(env, actionsPayload(summary, today), 'action extraction'))
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ServiceError('Gemini gaf geen geldige JSON voor de actiepunten.', false)
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsed = Object.values(parsed).find(Array.isArray) ?? null
  if (!Array.isArray(parsed)) return []
  const out = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.description !== 'string' || !item.description.trim()) continue
    out.push({ description: item.description.trim(), due_date: normalizeDueDate(item.due_date, today), is_follow_up_call: item.is_follow_up_call === true })
  }
  return out
}
