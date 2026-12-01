import { test } from 'node:test'
import assert from 'node:assert/strict'
import { start, pairClient } from './helpers.mjs'

test('health answers with a paired client', async () => {
  const t = await start()
  try {
    const token = await pairClient(t)
    const res = await t.fetch('/api/callbridge/v1/health', { headers: { authorization: `Bearer ${token}` } })
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.data.switch, 'live')
  } finally {
    await t.mf.dispose()
  }
})
