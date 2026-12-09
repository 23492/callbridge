// CallBridge-Worker: takes over the role of the DSH cockpit for CallBridge (v3 line). Contract: docs/worker-contract.md.
//
// Routes:
//   /api/callbridge/v1/*  and  /cockpit/api/callbridge/v1/*   the app (calls.js); the second prefix keeps the app's path
//   /api/bot/*                                                the bot-API for the Orca bot that writes the summary (requireBot)
//   /api/*                                                    the status page, behind Access for Kiran (requireUser)
//   everything else                                           the static status page (public/), behind Access as well
// Cron (every minute): tick() moves every open call one round further (pipeline.js).

import { makePairCode, pairedCount, requireBot, requireUser, revokeAll } from './access.js'
import { callView, fail, getCall, reprocessable, reprocessCall, retryCall, statusOf, v1, VERSION } from './calls.js'
import { receiveFlag } from './flag.js'
import { BODY_MAX, deliverJob, getJob, jobFacts, notifyJob } from './jobs.js'
import { tick } from './pipeline.js'
import { startTestCall } from './proefgesprek.js'
import { authProblem, createSalesforce, dryRun, readsOn, SalesforceError } from './salesforce.js'
import { HttpError, isClientRef, json, parseJson } from './util.js'

const V1 = /^\/(?:cockpit\/)?api\/callbridge\/v1\/(.*)$/

function listItem(row, env) {
  const view = callView(row)
  const contact = parseJson(row.contact)
  return {
    clientRef: row.client_ref,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    phone: row.phone,
    direction: row.direction,
    who: contact?.name || contact?.id || row.phone || 'onbekend',
    status: view.status,
    step: view.step,
    error: row.status === 'failed' ? row.error : null,
    retry: view.retry,
    reprocess: reprocessable(row, env),
    attempts: row.attempts,
    duplicateOf: row.duplicate_of,
  }
}

const jobView = (j) => (j ? { id: j.id, kind: j.kind, status: j.status, refusals: j.refusals, lastRefusal: parseJson(j.last_refusal, null), error: j.error, modelHint: j.model_hint, notifyStatus: j.notify_status, notifiedAt: j.notified_at, createdAt: j.created_at, doneAt: j.done_at } : null)

/** A delivery of the bot: at most BODY_MAX bytes, read as text first so a large body is refused before parsing. */
async function readBody(request) {
  const tooLarge = () => new HttpError(413, `De levering is te groot (hooguit ${BODY_MAX / 1024} KB).`, 'too_large')
  if (Number(request.headers.get('content-length') ?? 0) > BODY_MAX) throw tooLarge()
  const text = await request.text()
  if (new TextEncoder().encode(text).length > BODY_MAX) throw tooLarge()
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, 'De body moet geldige JSON zijn.', 'bad_request')
  }
}

// The bot-API (consultancy-tool /api/bot/*): list, fetch and deliver jobs. Access service token plus bearer.
async function botApi(request, env, ctx, path) {
  await requireBot(request, env)
  const method = request.method
  if (path === 'jobs' && method === 'GET') {
    const status = new URL(request.url).searchParams.get('status') || 'open'
    return json(200, { jobs: (await env.DB.prepare('SELECT id, kind, status, created_at FROM jobs WHERE status = ? ORDER BY created_at LIMIT 20').bind(status).all()).results ?? [] })
  }
  const m = /^jobs\/(job_[0-9a-f]{24})(\/result)?$/.exec(path)
  if (m) {
    const job = await getJob(env, m[1])
    if (!job) throw new HttpError(404, 'Job niet gevonden.', 'not_found')
    if (!m[2] && method === 'GET') return json(200, await jobFacts(env, job))
    if (m[2] && method === 'POST') {
      const r = await deliverJob(env, ctx, job, await readBody(request))
      return json(r.status, r.body)
    }
  }
  if (/^jobs\/[^/]+(\/result)?$/.test(path)) throw new HttpError(404, 'Job niet gevonden.', 'not_found')
  throw new HttpError(404, 'Onbekende route.', 'not_found')
}

async function api(request, env, ctx, path) {
  await requireUser(request, env)
  const method = request.method
  if (path === 'overview' && method === 'GET') {
    const rows = (await env.DB.prepare('SELECT * FROM calls ORDER BY created_at DESC LIMIT 100').all()).results ?? []
    return json(200, { version: VERSION, switch: env.CALLBRIDGE_SWITCH === 'live' ? 'live' : 'off', dryRun: dryRun(env), reads: readsOn(env), sfAuthError: await authProblem(env), paired: await pairedCount(env), calls: rows.map((r) => listItem(r, env)) })
  }
  const rp = /^calls\/([^/]+)\/reprocess$/.exec(path)
  if (rp && isClientRef(rp[1]) && method === 'POST') {
    const r = await reprocessCall(env, ctx, rp[1])
    return json(r.status, r.body)
  }
  const m = /^calls\/([^/]+)(\/retry)?$/.exec(path)
  if (m && isClientRef(m[1])) {
    if (m[2] && method === 'POST') {
      const res = await retryCall(env, ctx, m[1])
      const body = await res.json()
      return body.ok ? json(200, { ok: true }) : json(res.status, { error: body.error })
    }
    if (!m[2] && method === 'GET') {
      const row = await getCall(env, m[1])
      if (!row) throw new HttpError(404, 'Dit gesprek bestaat niet.', 'not_found')
      const log = (await env.DB.prepare('SELECT seq, at, op, sobject, record_id, payload, dry_run FROM sf_log WHERE client_ref = ? ORDER BY seq').bind(m[1]).all()).results ?? []
      return json(200, {
        ...listItem(row, env),
        contact: parseJson(row.contact),
        via: row.via,
        summary: row.summary,
        actions: parseJson(row.actions, []),
        followUpDate: row.follow_up_date,
        summaryJob: row.summary_job_id ? jobView(await getJob(env, row.summary_job_id)) : null,
        write: parseJson(row.write, {}),
        sfLog: log.map((l) => ({ ...l, payload: parseJson(l.payload) })),
        view: statusOf(row),
      })
    }
  }
  // A read-only check of the Salesforce login (after sf-login-worker.sh): who the Worker is in Salesforce.
  if (path === 'salesforce-check' && method === 'GET') {
    try {
      const id = await createSalesforce(env).userId()
      return json(200, { ok: true, userId: id })
    } catch (e) {
      if (e instanceof SalesforceError) return json(503, { error: { code: e.code ?? 'salesforce', message: e.message } })
      throw e
    }
  }
  // Notify the bot again (consultancy-tool POST /api/jobs/:id/notify), e.g. after the webhook was unreachable.
  const nj = /^jobs\/(job_[0-9a-f]{24})\/notify$/.exec(path)
  if (nj && method === 'POST') {
    const job = await getJob(env, nj[1])
    if (!job) throw new HttpError(404, 'Job niet gevonden.', 'not_found')
    if (job.status === 'klaar' || job.status === 'mislukt') throw new HttpError(409, `Deze job is al ${job.status}.`, 'conflict')
    return json(200, { notify: await notifyJob(env, job) })
  }
  // The chain test without a real call (proefgesprek.js): only in dry-run.
  if (path === 'test-call' && method === 'POST') return json(200, await startTestCall(env, await readBody(request)))
  if (path === 'pair-code' && method === 'POST') return json(200, await makePairCode(env))
  if (path === 'revoke' && method === 'POST') {
    await revokeAll(env)
    return json(200, { ok: true })
  }
  if (path === 'flag' && method === 'POST') return json(200, await receiveFlag(env, request))
  throw new HttpError(404, 'Onbekende route.', 'not_found')
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    try {
      const v = V1.exec(url.pathname)
      if (v) {
        try {
          return await v1(request, env, ctx, v[1].split('/').filter(Boolean), url)
        } catch (e) {
          // Always the envelope on the app routes: CallBridge reads a 5xx envelope as "try again later, same client_ref".
          console.error(`v1 unhandled: ${e?.stack ?? e}`)
          return fail(500, 'server', 'De server kon dit verzoek nu niet afhandelen. CallBridge probeert het later opnieuw.')
        }
      }
      if (url.pathname.startsWith('/api/bot/')) return await botApi(request, env, ctx, url.pathname.slice(9))
      if (url.pathname.startsWith('/api/')) return await api(request, env, ctx, url.pathname.slice(5))
      await requireUser(request, env)
      return env.ASSETS.fetch(request)
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: { code: e.code, message: e.message } })
      console.error(`unhandled: ${e?.stack ?? e}`)
      return json(500, { error: { code: 'error', message: 'Er ging iets mis op de server.' } })
    }
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(tick(env))
  },
}
