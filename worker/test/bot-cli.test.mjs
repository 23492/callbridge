// The bot CLI (scripts/callbridge-bot.mjs) against the real Worker over HTTP: list, fetch into a work folder, deliver,
// a refused delivery (exit 2), a second delivery (exit 0, nothing changes) and a wrong token (error).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BOT_TOKEN, cronUntil, cronUntilSettled, FIELDS, goodResult, pairClient, REF, SF_BINDINGS, start, upload } from './helpers.mjs'
import { run } from '../scripts/callbridge-bot.mjs'
import { SUMMARY_PROMPT } from '../src/prompts.js'

test('bot-CLI: list, fetch, geweigerd, deliver en een tweede deliver', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.autoBot = false
  const dir = await mkdtemp(join(tmpdir(), 'cb-bot-'))
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    await cronUntil(t, token, REF, ['summarizing/waiting_for_summary'])
    const env = { CALLBRIDGE_URL: (await t.mf.ready).toString(), CALLBRIDGE_BOT_TOKEN: BOT_TOKEN }
    const lines = []
    const log = (l) => lines.push(l)
    const id = t.mocks.hooks[0].jobId

    assert.equal(await run(['list'], { env, log }), 0)
    assert.match(lines.join('\n'), new RegExp(`^${id}\tcallbridge-samenvatting\topen\t`, 'm'))

    assert.equal(await run(['fetch', id, '--dir', dir], { env, log }), 0)
    assert.ok((await readFile(join(dir, 'prompt-samenvatting.txt'), 'utf8')).startsWith(SUMMARY_PROMPT))
    assert.match(await readFile(join(dir, 'transcript.txt'), 'utf8'), /Speaker A: Goedemiddag/)
    const facts = JSON.parse(await readFile(join(dir, 'facts.json'), 'utf8'))
    assert.equal(facts.job.id, id)
    assert.equal(facts.prompts.summary, 'prompt-samenvatting.txt')
    assert.ok(!JSON.stringify(facts).includes('Goedemiddag'), 'facts.json zonder transcripttekst')

    await writeFile(join(dir, 'bad.json'), JSON.stringify({ summary: 'kort', actions: [] }))
    assert.equal(await run(['deliver', id, join(dir, 'bad.json')], { env, log }), 2)
    await writeFile(join(dir, 'result.json'), JSON.stringify(goodResult(t.mocks)))
    assert.equal(await run(['deliver', id, join(dir, 'result.json')], { env, log }), 0)
    assert.match(lines.at(-1), /Geaccepteerd: samenvatting en 2 actiepunt/)
    assert.equal(await run(['deliver', id, join(dir, 'result.json')], { env, log }), 0)
    assert.match(lines.at(-1), /Al geleverd/)
    assert.ok(!lines.join('\n').includes(BOT_TOKEN), 'het token komt nooit in de uitvoer')

    await assert.rejects(run(['list'], { env: { ...env, CALLBRIDGE_BOT_TOKEN: 'fout-token-0123456789abcdefghijklmnop' }, log }), /Geen geldige bot-token/)
    assert.equal((await cronUntilSettled(t, token, REF)).step, 'dry_run')
  } finally {
    await rm(dir, { recursive: true, force: true })
    await t.mf.dispose()
  }
})
