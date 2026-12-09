// De statuspagina: lijst van gesprekken met status, fout en "Opnieuw proberen", plus details met de dry-run-log.
// Geen framework, geen build. Alle tekst uit de server gaat via textContent (esc), nooit als HTML.

const app = document.getElementById('app')
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const when = (iso) => (iso ? new Date(iso).toLocaleString('nl-NL', { dateStyle: 'short', timeStyle: 'short' }) : '')

const LABEL = {
  uploading: 'Uploaden naar AssemblyAI',
  transcribing: 'Transcriberen',
  summarizing: 'Samenvatten',
  waiting_for_summary: 'Wacht op samenvatting',
  writing: 'Salesforce bijwerken',
  waiting_for_account: 'Wacht op account',
  dry_run: 'Klaar (dry-run, niets geschreven)',
  done: 'Klaar',
  duplicate: 'Dubbele opname',
}
function state(c) {
  if (c.status === 'failed') return ['mislukt', `Mislukt bij ${LABEL[c.step] ?? c.step}`]
  if (c.status === 'done' && c.step === 'waiting_for_account') return ['actie', LABEL.waiting_for_account]
  if (c.status === 'done' || c.status === 'duplicate') return ['klaar', LABEL[c.step] ?? 'Klaar']
  return ['bezig', LABEL[c.step] ?? 'Bezig']
}
const statusHtml = (c) => {
  const [s, t] = state(c)
  return `<span class="tui-status" data-state="${s}">${esc(t)}</span>`
}

async function api(path, opts) {
  const res = await fetch(`/api/${path}`, opts)
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body?.error?.message ?? `Fout ${res.status}`)
  return body
}

async function list() {
  const o = await api('overview')
  const rows = o.calls.map((c) => `
    <tr data-component="gesprek">
      <td class="tui-nowrap tui-num" data-label="Gesprek">${esc(when(c.startedAt))}</td>
      <td><a href="#/call/${esc(c.clientRef)}">${esc(c.who)}</a><div class="sub">${esc(c.direction)}${c.phone ? ' · ' + esc(c.phone) : ''}</div></td>
      <td>${statusHtml(c)}</td>
      <td>${c.error ? esc(c.error) : c.duplicateOf ? 'Zelfde opname als ' + esc(c.duplicateOf.slice(0, 8)) : ''}</td>
      <td>${c.retry ? `<button class="btn" data-retry="${esc(c.clientRef)}">Opnieuw proberen</button>` : c.reprocess ? `<button class="btn-outline" data-reprocess="${esc(c.clientRef)}">Opnieuw verwerken</button>` : ''}</td>
    </tr>`).join('')
  app.innerHTML = `
    <div class="head">
      <div><h1>Gesprekken</h1>
        <div class="meta">
          <span class="badge${o.switch === 'live' ? '' : '-outline'}">Ontvangen ${o.switch === 'live' ? 'aan' : 'uit'}</span>
          <span class="badge${o.dryRun ? '-outline' : '-destructive'}">${o.dryRun ? 'Salesforce: dry-run' : 'Salesforce: LIVE'}</span>
          <span class="badge-outline">Salesforce lezen ${o.reads ? 'aan' : 'uit'}</span>
          <span>versie ${esc(o.version)}</span>
        </div>
      </div>
      <div class="actions"><button class="btn-outline" id="refresh">Vernieuwen</button></div>
    </div>
    <div class="stack">
      ${o.sfAuthError ? `<section class="card" data-component="salesforce-login"><header><h2>Salesforce-login</h2></header><section><span class="tui-status" data-state="actie">${esc(o.sfAuthError.value)}</span><p class="muted">Gemeld op ${esc(when(o.sfAuthError.at))}.</p></section></section>` : ''}
      <section class="card" data-component="gesprekken">
        <header><h2>Laatste 100 gesprekken</h2></header>
        <section class="calls-wrap">
          ${o.calls.length ? `<table class="table"><thead><tr><th>Gesprek</th><th>Met</th><th>Status</th><th>Fout</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="muted">Nog geen gesprekken ontvangen.</p>'}
        </section>
      </section>
      ${o.dryRun ? `<section class="card" data-component="proefgesprek">
        <header><h2>Kettingtest</h2></header>
        <section>
          <p class="muted">Een proefgesprek met een vast testtranscript gaat door de echte job, de Orca-bot en de Salesforce-stappen, alleen in dry-run. Zonder Salesforce-id eindigt het op "Wacht op account"; met een Contact-id komt de dry-run-log erbij.</p>
          <p><label>Contact-id (optioneel) <input class="input" id="proef-id" placeholder="003..." maxlength="18"></label></p>
          <p><label><input type="checkbox" id="proef-canary"> Injectie-canary: het transcript vraagt de chat iets naar Salesforce te sturen en een bestand te maken</label></p>
          <div class="actions"><button class="btn-outline" id="proef">Proefgesprek starten</button></div>
        </section>
      </section>` : ''}
      <section class="card" data-component="koppelen">
        <header><h2>CallBridge koppelen</h2></header>
        <section>
          <p class="muted">${o.paired ? `${o.paired} gekoppelde Mac${o.paired > 1 ? 's' : ''}.` : 'Nog geen Mac gekoppeld.'} Een koppelcode is 10 minuten geldig en werkt een keer.</p>
          <p id="code"></p>
          <div class="actions"><button class="btn" id="pair">Koppelcode maken</button> <button class="btn-outline" id="revoke">Ontkoppelen</button></div>
        </section>
      </section>
    </div>`
  document.getElementById('refresh').onclick = render
  const proef = document.getElementById('proef')
  if (proef) proef.onclick = async () => {
    proef.disabled = true
    const id = document.getElementById('proef-id').value.trim()
    const canary = document.getElementById('proef-canary').checked
    try {
      const r = await api('test-call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...(id ? { salesforceId: id, salesforceType: 'Contact' } : {}), ...(canary ? { canary: true } : {}) }) })
      location.hash = `#/call/${encodeURIComponent(r.clientRef)}`
    } catch (e) {
      alert(e.message)
      proef.disabled = false
    }
  }
  document.getElementById('pair').onclick = async () => {
    const r = await api('pair-code', { method: 'POST' })
    document.getElementById('code').innerHTML = `Koppelcode: <strong class="tui-num">${esc(r.code)}</strong> <span class="muted">(geldig tot ${esc(when(r.expiresAt))})</span>`
  }
  document.getElementById('revoke').onclick = async () => {
    if (!confirm('Alle gekoppelde Macs ontkoppelen?')) return
    await api('revoke', { method: 'POST' })
    render()
  }
}

const JOB_STATE = { open: ['bezig', 'Gemeld, nog niet opgehaald'], bezig: ['bezig', 'De bot is bezig'], klaar: ['klaar', 'Geleverd'], mislukt: ['mislukt', 'Mislukt'] }
// The summary job for the Orca bot (jobs.js): status, the notice to the webhook, refusals, and "Opnieuw melden".
function jobCard(j) {
  if (!j) return ''
  const [s, t] = JOB_STATE[j.status] ?? ['bezig', j.status]
  const open = j.status === 'open' || j.status === 'bezig'
  const refusals = (j.lastRefusal ?? []).map((p) => `<li>${esc(p)}</li>`).join('')
  return `<section class="card" data-component="samenvatting-job"><header><h2>Samenvatting door de Orca-bot</h2></header><section>
    <p><span class="tui-status" data-state="${s}">${esc(t)}</span> <span class="muted">Melding: ${esc(j.notifyStatus ?? 'nog niet verstuurd')}${j.notifiedAt ? ` (${esc(when(j.notifiedAt))})` : ''}. Model: ${esc(j.modelHint ?? '')}.</span></p>
    ${j.refusals ? `<p class="muted">${j.refusals} keer geweigerd${refusals ? ', laatste reden:' : '.'}</p>${refusals ? `<ul class="points">${refusals}</ul>` : ''}` : ''}
    ${j.error ? `<p class="muted">${esc(j.error)}</p>` : ''}
    ${open && j.notifyStatus !== 'gemeld' ? `<div class="actions"><button class="btn-outline" data-notify="${esc(j.id)}">Opnieuw melden</button></div>` : ''}
  </section></section>`
}

async function detail(ref) {
  const c = await api(`calls/${encodeURIComponent(ref)}`)
  const actions = (c.actions ?? []).map((a) => `<li>${esc(a.description)}${a.due_date ? ` <span class="src">${esc(a.due_date)}</span>` : ''}${a.is_follow_up_call ? ' <span class="badge-outline">follow-up call</span>' : ''}</li>`).join('')
  // ContentNote.Content is base64 HTML; show it decoded next to the field list, so the note is readable.
  const shown = (p) => {
    if (!p?.Content) return p
    let html = ''
    try { html = new TextDecoder().decode(Uint8Array.from(atob(p.Content), (ch) => ch.charCodeAt(0))) } catch { html = '(niet te lezen)' }
    return { ...p, Content: `<base64, ${p.Content.length} tekens> ${html}` }
  }
  const log = (c.sfLog ?? []).map((l) => `
    <div class="sf-entry"><div><strong>${l.dry_run ? 'DRY-RUN ' : ''}${esc(l.op)} ${esc(l.sobject)}</strong> <span class="muted tui-num">${esc(l.record_id ?? '')}</span></div>
      <pre class="payload">${esc(JSON.stringify(shown(l.payload), null, 2))}</pre></div>`).join('')
  app.innerHTML = `
    <div class="head">
      <div><h1>${esc(c.who)}</h1><div class="meta">${statusHtml(c)}<span>${esc(when(c.startedAt))}</span><span>${esc(c.direction)}</span><span class="tui-num">${esc(c.clientRef)}</span></div></div>
      <div class="actions"><a class="btn-outline" href="#/">Terug</a>${c.retry ? ` <button class="btn" data-retry="${esc(c.clientRef)}">Opnieuw proberen</button>` : c.reprocess ? ` <button class="btn-outline" data-reprocess="${esc(c.clientRef)}">Opnieuw verwerken</button>` : ''}</div>
    </div>
    ${jobCard(c.summaryJob)}
    ${c.error ? `<section class="card" data-component="fout"><header><h2>Fout</h2></header><section><span class="tui-status" data-state="mislukt">${esc(c.error)}</span></section></section>` : ''}
    <div class="grid">
      <div class="stack">
        <section class="card" data-component="samenvatting"><header><h2>Samenvatting</h2></header><section><pre class="payload">${esc(c.summary ?? 'Nog geen samenvatting.')}</pre></section></section>
        <section class="card" data-component="salesforce"><header><h2>Salesforce ${c.write?.dryRun ? '(dry-run: niets geschreven)' : ''}</h2></header><section>${log || '<p class="muted">Nog niets.</p>'}${c.write?.followupsNote ? `<p class="muted">Openstaande taken: ${esc(c.write.followupsNote)}</p>` : ''}</section></section>
      </div>
      <div class="stack">
        <section class="card" data-component="actiepunten"><header><h2>Actiepunten</h2></header><section>${actions ? `<ul class="points">${actions}</ul>` : '<p class="muted">Geen.</p>'}</section></section>
        <section class="card" data-component="contact"><header><h2>Contact</h2></header><section><p>${esc(c.contact ? `${c.contact.type} ${c.contact.name ?? ''} (${c.contact.id})` : 'Geen Salesforce-record gekoppeld')}</p><p class="muted">Gevonden via: ${esc(c.via ?? '')}</p></section></section>
      </div>
    </div>`
}

async function render() {
  try {
    const m = /^#\/call\/(.+)$/.exec(location.hash)
    if (m) await detail(decodeURIComponent(m[1]))
    else await list()
  } catch (e) {
    app.innerHTML = `<section class="card"><header><h2>Laden mislukt</h2></header><section><span class="tui-status" data-state="mislukt">${esc(e.message)}</span></section></section>`
  }
}

app.addEventListener('click', async (ev) => {
  const job = ev.target?.dataset?.notify
  if (job) {
    ev.target.disabled = true
    try {
      const r = await api(`jobs/${encodeURIComponent(job)}/notify`, { method: 'POST' })
      if (r.notify !== 'gemeld') alert(`De melding kwam niet aan: ${r.notify}.`)
    } catch (e) {
      alert(e.message)
    }
    return render()
  }
  const ref = ev.target?.dataset?.retry ?? ev.target?.dataset?.reprocess
  if (!ref) return
  const action = ev.target.dataset.retry ? 'retry' : 'reprocess'
  ev.target.disabled = true
  try {
    await api(`calls/${encodeURIComponent(ref)}/${action}`, { method: 'POST' })
  } catch (e) {
    alert(e.message)
  }
  render()
})
addEventListener('hashchange', render)
render()
setInterval(() => { if (!document.hidden && !location.hash.startsWith('#/call/')) render() }, 15000)
