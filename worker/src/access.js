// Who may call what.
//
// Cloudflare Access stands in front of the whole host. The Worker checks the Access token itself as well
// (Cf-Access-Jwt-Assertion: RS256 signature against the team keys, audience, issuer, expiry), ported from the
// consultancy-tool (src/lib/access.js):
//
//   requireUser(request, env)    the status page and /api/*: a person with e-mail ALLOWED_EMAIL; a bearer header is refused
//   requireBot(request, env)     the bot-API /api/bot/* (the Orca bot that writes the summary): the Access service token
//                                BOT_ACCESS_CLIENT_ID PLUS the bearer BOT_API_TOKEN, as the consultancy-tool's bot-API
//   requireApp(request, env)     the callbridge/v1 routes: Access for Kiran (cloudflared browser login, as the app does now)
//                                or the optional Access service token CALLBRIDGE_ACCESS_CLIENT_ID, PLUS the paired client
//                                token (Authorization: Bearer cbt_...), checked by its sha256 in D1 in constant time.
//
// Locally (wrangler dev, tests) DEV_SKIP_ACCESS=true skips only the Access JWT; the client token check always runs.

import { HttpError, randomId, sameHex, sha256Hex } from './util.js'

let certCache = { at: 0, keys: new Map(), team: '' }
const CERT_TTL_MS = 10 * 60_000

const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0))
const decodeJson = (s) => JSON.parse(new TextDecoder().decode(b64url(s)))

async function keysFor(team) {
  if (certCache.team === team && Date.now() - certCache.at < CERT_TTL_MS && certCache.keys.size) return certCache.keys
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`)
  if (!res.ok) throw new HttpError(503, 'De sleutels van Cloudflare Access zijn niet op te halen.', 'access_unavailable')
  const body = await res.json()
  const keys = new Map()
  for (const jwk of body.keys ?? []) keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']))
  certCache = { at: Date.now(), keys, team }
  return keys
}

/** The claims of a valid Access token, or HttpError 403. */
export async function verifyAccess(request, env) {
  const team = String(env.ACCESS_TEAM_DOMAIN ?? '').trim()
  const aud = String(env.ACCESS_AUD ?? '').trim()
  if (!team || !aud || aud.startsWith('PLACEHOLDER')) throw new HttpError(403, 'Cloudflare Access is niet ingesteld (ACCESS_TEAM_DOMAIN en ACCESS_AUD).', 'access_not_configured')
  const token = request.headers.get('cf-access-jwt-assertion')
  if (!token) throw new HttpError(403, 'Geen toegang: het Access-token ontbreekt.', 'forbidden')
  const [h, p, s] = token.split('.')
  if (!h || !p || !s) throw new HttpError(403, 'Geen toegang: ongeldig Access-token.', 'forbidden')
  let header, claims
  try {
    header = decodeJson(h)
    claims = decodeJson(p)
  } catch {
    throw new HttpError(403, 'Geen toegang: ongeldig Access-token.', 'forbidden')
  }
  const key = (await keysFor(team)).get(header.kid)
  const ok = key && header.alg === 'RS256' && (await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(s), new TextEncoder().encode(`${h}.${p}`)))
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud]
  const now = Math.floor(Date.now() / 1000)
  if (!ok || !auds.includes(aud) || claims.iss !== `https://${team}` || !(claims.exp > now)) throw new HttpError(403, 'Geen toegang: Access-token klopt niet.', 'forbidden')
  return claims
}

const devSkip = (env) => env.DEV_SKIP_ACCESS === 'true'

async function sha256Bytes(text) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
}

/** Compares the sha256 of both values in constant time. */
async function sameSecret(a, b) {
  const [x, y] = await Promise.all([sha256Bytes(a), sha256Bytes(b)])
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

/** The bot-API (consultancy-tool requireBot): bearer BOT_API_TOKEN and the bot's own Access service token. */
export async function requireBot(request, env) {
  const expected = String(env.BOT_API_TOKEN ?? '')
  if (expected.length < 32) throw new HttpError(503, 'De bot-API is niet ingesteld (BOT_API_TOKEN).', 'bot_not_configured')
  const m = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '')
  if (!m || !(await sameSecret(m[1], expected))) throw new HttpError(401, 'Geen geldige bot-token.', 'unauthorized')
  if (devSkip(env)) return { common_name: 'dev' }
  const claims = await verifyAccess(request, env)
  const id = String(env.BOT_ACCESS_CLIENT_ID ?? '').trim()
  if (!id || claims.common_name !== id) throw new HttpError(403, 'Dit Access-token hoort niet bij de bot.', 'forbidden')
  return claims
}
const allowed = (env) => String(env.ALLOWED_EMAIL ?? '').trim().toLowerCase()

export async function requireUser(request, env) {
  if (request.headers.get('authorization')) throw new HttpError(403, 'Een bearer-token geldt alleen voor de CallBridge-routes.', 'forbidden')
  if (devSkip(env)) return { email: 'dev@localhost' }
  const claims = await verifyAccess(request, env)
  if (!allowed(env) || String(claims.email ?? '').toLowerCase() !== allowed(env)) throw new HttpError(403, 'Geen toegang voor dit account.', 'forbidden')
  return claims
}

/** Access for the app routes: Kiran's own sign-in, or the optional CallBridge service token. */
export async function requireAppAccess(request, env) {
  if (devSkip(env)) return { email: 'dev@localhost' }
  const claims = await verifyAccess(request, env)
  const service = String(env.CALLBRIDGE_ACCESS_CLIENT_ID ?? '').trim()
  if (service && claims.common_name === service) return claims
  if (allowed(env) && String(claims.email ?? '').toLowerCase() === allowed(env)) return claims
  throw new HttpError(403, 'Dit Access-token hoort niet bij CallBridge.', 'forbidden')
}

// ---------- the client token (pairing, contract "Access") ----------

export const CODE_TTL_MS = 10 * 60_000
export const CODE_MAX_TRIES = 5
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

/** The bearer token of a request, or ''. */
export function bearerOf(request) {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')
  return m ? m[1] : ''
}

/** True when the token belongs to a paired, not revoked client. */
export async function verifyClient(env, token) {
  if (!/^cbt_[0-9a-f]{48}$/.test(token)) return false
  const hash = await sha256Hex(token)
  const rows = (await env.DB.prepare('SELECT token_hash FROM clients WHERE revoked_at IS NULL').all()).results ?? []
  let ok = false
  for (const r of rows) ok = sameHex(r.token_hash, hash) || ok
  return ok
}

/** A one-time code such as K7QM-3XPA, valid 10 minutes. Opening a new code closes every open one. */
export async function makePairCode(env, now = Date.now()) {
  const raw = crypto.getRandomValues(new Uint8Array(8))
  const chars = [...raw].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
  const code = `${chars.slice(0, 4)}-${chars.slice(4)}`
  await env.DB.batch([
    env.DB.prepare('UPDATE pair_codes SET used = 1 WHERE used = 0'),
    env.DB.prepare('INSERT INTO pair_codes (code_hash, expires_at) VALUES (?, ?)').bind(await sha256Hex(code), now + CODE_TTL_MS),
  ])
  return { code, expiresAt: new Date(now + CODE_TTL_MS).toISOString() }
}

/** POST pair: a valid open code gives a new client token, once. Five wrong tries close the open code. */
export async function pair(env, code, now = Date.now()) {
  const open = await env.DB.prepare('SELECT code_hash, expires_at, tries FROM pair_codes WHERE used = 0 ORDER BY expires_at DESC LIMIT 1').first()
  if (!open || open.expires_at < now) return null
  const given = typeof code === 'string' ? await sha256Hex(code.trim().toUpperCase()) : ''
  if (!sameHex(open.code_hash, given)) {
    await env.DB.prepare('UPDATE pair_codes SET tries = tries + 1, used = CASE WHEN tries + 1 >= ? THEN 1 ELSE used END WHERE code_hash = ?').bind(CODE_MAX_TRIES, open.code_hash).run()
    return null
  }
  const claimed = await env.DB.prepare('UPDATE pair_codes SET used = 1 WHERE code_hash = ? AND used = 0').bind(open.code_hash).run()
  if (!claimed.meta?.changes) return null
  const token = `cbt_${[...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('')}`
  const id = randomId('cbc', 8)
  await env.DB.prepare('INSERT INTO clients (id, token_hash, created_at) VALUES (?, ?, ?)').bind(id, await sha256Hex(token), new Date(now).toISOString()).run()
  return { token, clientId: id }
}

/** Ontkoppelen: revokes every client token and closes every open code. */
export async function revokeAll(env, now = Date.now()) {
  await env.DB.batch([
    env.DB.prepare('UPDATE clients SET revoked_at = ? WHERE revoked_at IS NULL').bind(new Date(now).toISOString()),
    env.DB.prepare('UPDATE pair_codes SET used = 1 WHERE used = 0'),
  ])
}

export async function pairedCount(env) {
  return (await env.DB.prepare('SELECT COUNT(*) AS n FROM clients WHERE revoked_at IS NULL').first())?.n ?? 0
}
