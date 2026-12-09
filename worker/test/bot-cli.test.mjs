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
  // The CLI works from the bot's folder and only inside its jobs/ (see the next test).
  const root = await mkdtemp(join(tmpdir(), 'cb-bot-'))
  const dir = join(root, 'jobs', 'callbridge-test')
  const cwd = process.cwd()
  process.chdir(root)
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
    process.chdir(cwd)
    await rm(root, { recursive: true, force: true })
    await t.mf.dispose()
  }
})

test('bot-CLI: fetch en deliver alleen binnen jobs/, zodat de allowlist geen bestand van elders kan versturen', async () => {
  const t = await start({ bindings: SF_BINDINGS })
  t.mocks.autoBot = false
  const home = await mkdtemp(join(tmpdir(), 'cb-bothome-'))
  const cwd = process.cwd()
  try {
    const token = await pairClient(t)
    await upload(t, token, FIELDS)
    await cronUntil(t, token, REF, ['summarizing/waiting_for_summary'])
    const env = { CALLBRIDGE_URL: (await t.mf.ready).toString(), CALLBRIDGE_BOT_TOKEN: BOT_TOKEN }
    const log = () => {}
    const id = t.mocks.hooks[0].jobId
    process.chdir(home)
    await writeFile(join(home, 'geheim.json'), JSON.stringify(goodResult(t.mocks)))
    await assert.rejects(run(['deliver', id, join(home, 'geheim.json')], { env, log }), /jobs\//)
    await assert.rejects(run(['deliver', id, 'jobs/../geheim.json'], { env, log }), /jobs\//)
    await assert.rejects(run(['fetch', id, '--dir', '/tmp/ergens'], { env, log }), /jobs\//)
    assert.equal((await botJobsCount(t)), 1, 'er is niets geleverd')
    assert.equal(await run(['fetch', id, '--dir', `jobs/callbridge-${id}`], { env, log }), 0)
    await writeFile(join(home, `jobs/callbridge-${id}/result.json`), JSON.stringify(goodResult(t.mocks)))
    assert.equal(await run(['deliver', id, `jobs/callbridge-${id}/result.json`], { env, log }), 0)
  } finally {
    process.chdir(cwd)
    await rm(home, { recursive: true, force: true })
    await t.mf.dispose()
  }
})

async function botJobsCount(t) {
  const r = await t.fetch('/api/bot/jobs?status=klaar', { headers: { authorization: `Bearer ${BOT_TOKEN}` } })
  return (await r.json()).jobs.length === 0 ? 1 : 0
}
