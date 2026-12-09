// The second factor of the bot-API: besides the bearer BOT_API_TOKEN, the Access token must belong to the bot's own
// service token (common_name equal to BOT_ACCESS_CLIENT_ID). Here Access is on (DEV_SKIP_ACCESS=false) and the test
// signs real RS256 JWTs with a key whose public half the mocked team serves at /cdn-cgi/access/certs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, createSign } from 'node:crypto'
import { BOT_TOKEN, start } from './helpers.mjs'

const TEAM = 'team.example.test'
const AUD = 'aud-callbridge-test'
const BOT_ID = 'bot-client-id.access'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const other = generateKeyPairSync('rsa', { modulusLength: 2048 })
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')

function jwt(claims, key = privateKey, kid = 'k1') {
  const head = `${b64({ alg: 'RS256', kid, typ: 'JWT' })}.${b64({ aud: [AUD], iss: `https://${TEAM}`, exp: Math.floor(Date.now() / 1000) + 600, ...claims })}`
  const sig = createSign('RSA-SHA256').update(head).sign(key).toString('base64url')
  return `${head}.${sig}`
}

const call = (t, token) => t.fetch('/api/bot/jobs', { headers: { authorization: `Bearer ${BOT_TOKEN}`, ...(token ? { 'cf-access-jwt-assertion': token } : {}) } })

test('bot-API met Access aan: alleen het service token van de bot komt binnen', async () => {
  const t = await start({ bindings: { DEV_SKIP_ACCESS: 'false', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, BOT_ACCESS_CLIENT_ID: BOT_ID, CALLBRIDGE_ACCESS_CLIENT_ID: 'mac-app-id.access' } })
  t.mocks.accessJwks = [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }]
  try {
    const ok = await call(t, jwt({ common_name: BOT_ID }))
    assert.equal(ok.status, 200, 'het service token van de bot')
    assert.deepEqual((await ok.json()).jobs, [])
    assert.equal((await call(t, jwt({ common_name: 'mac-app-id.access' }))).status, 403, 'het service token van de Mac-app')
    assert.equal((await call(t, jwt({ email: 'kiran@example.test' }))).status, 403, 'een gebruikerslogin, ook die van Kiran')
    assert.equal((await call(t, jwt({ common_name: BOT_ID }, other.privateKey))).status, 403, 'een vervalste handtekening')
    assert.equal((await call(t, jwt({ common_name: BOT_ID, aud: ['andere-app'] }))).status, 403, 'een token voor een andere Access-app')
    assert.equal((await call(t, null)).status, 403, 'zonder Access-token')
  } finally {
    await t.mf.dispose()
  }
  // Zonder BOT_ACCESS_CLIENT_ID komt niemand binnen, ook niet met een geldig token.
  const t2 = await start({ bindings: { DEV_SKIP_ACCESS: 'false', ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, BOT_ACCESS_CLIENT_ID: '' } })
  t2.mocks.accessJwks = [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' }]
  try {
    assert.equal((await call(t2, jwt({ common_name: BOT_ID }))).status, 403)
  } finally {
    await t2.mf.dispose()
  }
})
