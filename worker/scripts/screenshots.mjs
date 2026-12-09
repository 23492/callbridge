// Screenshots of the status page as evidence (phase 1). The real Worker runs in workerd through the test harness: real
// D1, R2 and pipeline; AssemblyAI, the Orca bot and Salesforce are the test mocks, Salesforce in dry-run. Three calls go
// through the pipeline (done in dry-run, waiting for an account, failed at AssemblyAI), then Chromium photographs the page.
//   node scripts/screenshots.mjs <output dir>
import { readFileSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { join, extname } from 'node:path'
import { homedir } from 'node:os'
import { existsSync } from 'node:fs'
import { chromium } from 'playwright'
import { cronUntilSettled, FIELDS, pairClient, SF_BINDINGS, start, upload } from '../test/helpers.mjs'

const out = process.argv[2]
mkdirSync(out, { recursive: true })
const pub = new URL('../public/', import.meta.url).pathname
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }
const assets = (req) => {
  const p = new URL(req.url).pathname
  const f = p === '/' ? 'index.html' : p.slice(1)
  try {
    return new Response(readFileSync(join(pub, f)), { headers: { 'content-type': TYPES[extname(f)] ?? 'application/octet-stream' } })
  } catch {
    return new Response('not found', { status: 404 })
  }
}

const t = await start({ bindings: SF_BINDINGS, assets })
const token = await pairClient(t)
const refs = ['1A2B3C4D-0001-4000-8000-000000000001', '1A2B3C4D-0002-4000-8000-000000000002', '1A2B3C4D-0003-4000-8000-000000000003']
await upload(t, token, { ...FIELDS, client_ref: refs[0] }, new Uint8Array([1, 2, 3, 4]))
await cronUntilSettled(t, token, refs[0])
await upload(t, token, { ...FIELDS, client_ref: refs[1], phone_number: '+31 20 123 4567', salesforce_id: '', salesforce_type: '', direction: 'Inbound', started_at: '2026-12-01T11:40:00+01:00' }, new Uint8Array([5, 6, 7, 8]))
await cronUntilSettled(t, token, refs[1])
t.mocks.aaiUploadFails = 99
await upload(t, token, { ...FIELDS, client_ref: refs[2], started_at: '2026-12-01T13:05:00+01:00' }, new Uint8Array([9, 9, 9, 9]))
await cronUntilSettled(t, token, refs[2])

const url = (await t.mf.ready).toString().replace(/\/$/, '')
const libs = join(homedir(), '.cache/tooling-ui-chromium-libs/root/usr/lib/x86_64-linux-gnu')
const browser = await chromium.launch({ env: existsSync(libs) ? { ...process.env, LD_LIBRARY_PATH: libs } : process.env })
try {
  const shots = [
    ['01-lijst-laptop.png', '/#/', { width: 1280, height: 860 }],
    ['02-lijst-telefoon.png', '/#/', { width: 390, height: 844 }],
    [`03-detail-dry-run.png`, `/#/call/${refs[0]}`, { width: 1280, height: 1400 }],
    [`04-detail-mislukt.png`, `/#/call/${refs[2]}`, { width: 1280, height: 860 }],
  ]
  for (const [name, path, viewport] of shots) {
    const page = await browser.newPage({ viewport })
    await page.goto(url + path, { waitUntil: 'networkidle' })
    await page.waitForTimeout(500)
    await page.screenshot({ path: join(out, name), fullPage: true })
    await page.close()
    console.log(`wrote ${name}`)
  }
  // The retry button, clicked in the browser: AssemblyAI answers again, the call runs to the end.
  t.mocks.aaiUploadFails = 0
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } })
  await page.goto(`${url}/#/`, { waitUntil: 'networkidle' })
  await page.click(`button[data-retry="${refs[2]}"]`)
  await cronUntilSettled(t, token, refs[2])
  await page.click('#refresh')
  await page.waitForSelector('text=Klaar (dry-run, niets geschreven) >> nth=1')
  await page.screenshot({ path: join(out, '05-na-opnieuw-proberen.png'), fullPage: true })
  console.log('wrote 05-na-opnieuw-proberen.png')
} finally {
  await browser.close()
  await t.mf.dispose()
}
