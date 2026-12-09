#!/usr/bin/env node
// CLI for the Orca bot: fetch a summary job from the CallBridge-Worker and deliver the result. A copy of the
// consultancy-tool's scripts/consultancy-bot.mjs (list, fetch, deliver), with the same environment and exit codes.
//
//   node scripts/callbridge-bot.mjs list [open|bezig|klaar|mislukt]
//   (run from the bot's folder; every path must lie inside its jobs/ folder)
//   node scripts/callbridge-bot.mjs fetch <jobId> --dir <werkmap>     writes facts.json, transcript.txt,
//                                                                      prompt-samenvatting.txt and prompt-actiepunten.txt
//   node scripts/callbridge-bot.mjs deliver <jobId> <result.json>     exit 0 accepted (or already done), 2 refused, 1 error
//
// Environment (never in files or output):
//   CALLBRIDGE_URL            https://callbridge.knoppsmart.com (locally http://127.0.0.1:8787)
//   CALLBRIDGE_BOT_TOKEN      the bearer of the bot-API (same value as the Worker secret BOT_API_TOKEN)
//   CF_ACCESS_CLIENT_ID       the bot's Access service token (not needed locally)
//   CF_ACCESS_CLIENT_SECRET
//
// The bot never writes to Salesforce: this script only talks to the Worker, and the Worker writes (in dry-run, only to
// its own log).

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

export function botClient(env = process.env) {
  const base = String(env.CALLBRIDGE_URL ?? '').replace(/\/+$/, '')
  const token = String(env.CALLBRIDGE_BOT_TOKEN ?? '')
  if (!base || !token) throw new Error('Zet CALLBRIDGE_URL en CALLBRIDGE_BOT_TOKEN in de omgeving.')
  const headers = { authorization: `Bearer ${token}` }
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    headers['cf-access-client-id'] = env.CF_ACCESS_CLIENT_ID
    headers['cf-access-client-secret'] = env.CF_ACCESS_CLIENT_SECRET
  }
  async function call(method, path, body) {
    const res = await fetch(`${base}/api/bot${path}`, { method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {
      // Access answers a missing or wrong service token with an HTML page or a redirect.
    }
    return { status: res.status, data }
  }
  return {
    list: (status = 'open') => call('GET', `/jobs?status=${encodeURIComponent(status)}`),
    fetch: (id) => call('GET', `/jobs/${encodeURIComponent(id)}`),
    deliver: (id, result) => call('POST', `/jobs/${encodeURIComponent(id)}/result`, result),
  }
}

/** Writes the job into dir: facts.json without the long texts, and the transcript and both prompts as text files. */
export async function writeJob(dir, facts) {
  await mkdir(dir, { recursive: true })
  const { transcript, prompts, ...rest } = facts
  await writeFile(join(dir, 'transcript.txt'), `${transcript?.text ?? ''}\n`)
  await writeFile(join(dir, 'prompt-samenvatting.txt'), `${prompts?.summary ?? ''}\n`)
  await writeFile(join(dir, 'prompt-actiepunten.txt'), `${prompts?.actions ?? ''}\n`)
  rest.transcript = { file: 'transcript.txt', utterances: transcript?.utterances ?? null }
  rest.prompts = { summary: 'prompt-samenvatting.txt', actions: 'prompt-actiepunten.txt' }
  await writeFile(join(dir, 'facts.json'), `${JSON.stringify(rest, null, 2)}\n`)
  return rest
}

/**
 * Paths are confined to jobs/ under the bot's folder (the working directory): the allowlist of the bot only permits this
 * script, so the script itself must not read or write a file elsewhere, such as ~/.sf or the env file.
 */
export function insideJobs(path) {
  const jobs = resolve(process.cwd(), 'jobs')
  const full = resolve(process.cwd(), String(path ?? ''))
  if (full !== jobs && !full.startsWith(jobs + sep)) throw new Error(`Alleen paden binnen jobs/ van de bot zijn toegestaan (gekregen: ${path}).`)
  return full
}

const errorLine = (r) => r.data?.error?.message ?? r.data?.problems?.join(' ') ?? `HTTP ${r.status}${r.data ? '' : ' (geen JSON; klopt het Access service token?)'}`

/** Runs one command. Answers the exit code; log receives every output line. */
export async function run(argv, { env = process.env, log = console.log } = {}) {
  const [cmd, ...args] = argv
  const bot = botClient(env)
  if (cmd === 'list') {
    const r = await bot.list(args[0] || 'open')
    if (r.status !== 200) throw new Error(errorLine(r))
    for (const j of r.data.jobs) log(`${j.id}\t${j.kind}\t${j.status}\t${j.created_at}`)
    return 0
  }
  if (cmd === 'fetch') {
    const id = args[0]
    const di = args.indexOf('--dir')
    if (!id) throw new Error('Gebruik: fetch <jobId> --dir <werkmap>')
    const dir = insideJobs(di >= 0 ? args[di + 1] : join('jobs', `callbridge-${id}`))
    const r = await bot.fetch(id)
    if (r.status !== 200) throw new Error(errorLine(r))
    const facts = await writeJob(dir, r.data)
    log(`Job ${facts.job.id}: ${facts.job.kind}, status ${facts.job.status}, ${facts.job.refusals} van ${facts.job.maxRefusals} keer geweigerd. Voorgesteld model: ${facts.job.modelHint}.`)
    if (facts.call) log(`Gesprek: ${facts.call.contact ?? 'onbekend'}${facts.call.account ? ` (${facts.call.account})` : ''} op ${facts.call.date}, ${facts.call.durationSec ?? '?'} s. Transcript: ${facts.transcript.utterances ?? '?'} uitspraken.`)
    log(`Geschreven in ${dir}: facts.json, transcript.txt, prompt-samenvatting.txt, prompt-actiepunten.txt.`)
    return 0
  }
  if (cmd === 'deliver') {
    const [id, file] = args
    if (!id || !file) throw new Error('Gebruik: deliver <jobId> <result.json>')
    const result = JSON.parse(await readFile(insideJobs(file), 'utf8'))
    const r = await bot.deliver(id, result)
    if (r.status === 200 && r.data?.accepted) {
      log(r.data.duplicate ? 'Al geleverd: deze job was al klaar, er is niets veranderd.' : `Geaccepteerd: samenvatting en ${r.data.actions} actiepunt(en).`)
      return 0
    }
    if (r.status === 422 && r.data?.problems) {
      log(`Geweigerd (${r.data.refusals ?? '?'} van 3)${r.data.failed ? ': de job is nu mislukt.' : `. Nog ${r.data.refusalsLeft} poging(en).`}`)
      for (const p of r.data.problems) log(`- ${p}`)
      return 2
    }
    throw new Error(errorLine(r))
  }
  throw new Error('Gebruik: list [status] | fetch <jobId> --dir <werkmap> | deliver <jobId> <result.json>')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  run(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e.message)
      process.exit(1)
    },
  )
}
