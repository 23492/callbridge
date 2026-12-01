// Small shared helpers: JSON answers, ids, hashing, time on the Amsterdam wall clock.

export class HttpError extends Error {
  constructor(status, message, code = 'error') {
    super(message)
    this.status = status
    this.code = code
  }
}

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } })

export const nowIso = () => new Date().toISOString()

const SF_ID_RE = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/
/** A Salesforce id of 15 or 18 characters (CallBridge is_valid_sf_id). */
export const isSfId = (v) => typeof v === 'string' && SF_ID_RE.test(v)

/** CallBridge's ledger rule for a session id: 8 to 64 letters, digits and hyphens. */
export const CLIENT_REF_RE = /^[A-Za-z0-9-]{8,64}$/
export const isClientRef = (v) => typeof v === 'string' && CLIENT_REF_RE.test(v)

export const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('')

export async function sha256Hex(text) {
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
}

export function randomId(prefix, bytes = 12) {
  return `${prefix}_${hex(crypto.getRandomValues(new Uint8Array(bytes)))}`
}

/** Constant-time comparison of two equal-length hex strings. */
export function sameHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

const AMS = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit' })
/** YYYY-MM-DD on the Amsterdam wall clock. */
export const amsterdamDate = (d = new Date()) => AMS.format(new Date(d))

export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

export function parseJson(text, fallback = null) {
  if (typeof text !== 'string' || !text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}
