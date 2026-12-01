# CallBridge-Worker

Een kleine Cloudflare Worker die de rol van de DSH-cockpit overneemt voor CallBridge op de v3-lijn: opnames ontvangen volgens het callbridge/v1-contract, transcriberen met AssemblyAI, samenvatten met Gemini en de Salesforce-records schrijven (in fase 1 alleen als dry-run-log). Het contract staat in [`../docs/worker-contract.md`](../docs/worker-contract.md).

## Opbouw

| Bestand | Wat |
|---|---|
| `src/index.js` | router en cron |
| `src/calls.js` | de callbridge/v1-routes, upload naar R2, view, retry |
| `src/pipeline.js` | de stappen per gesprek met lease en checkpoints |
| `src/assemblyai.js`, `src/gemini.js`, `src/prompts.js` | transcriptie en samenvatting zoals `services/*.py` |
| `src/salesforce.js` | payloads, contact zoeken, `sfWrite` (het enige schrijfpunt, met dry-run) |
| `src/testroutes.js` | de testroutes met scenario's |
| `src/access.js` | Cloudflare Access en het client-token (koppelen) |
| `src/flag.js` | `POST /api/flag` voor de meldknop |
| `public/` | de statuspagina (tooling-ui van `ui.knoppsmart.com/v1/`, geen build) |
| `migrations/0001_init.sql` | D1-schema |

## Lokaal

```sh
cp .dev.vars.example .dev.vars        # DEV_SKIP_ACCESS=true, CALLBRIDGE_SWITCH=live
npm run db:migrate:local
npm run dev                            # wrangler dev
npm test                               # prompts-check + alle tests (node --test, Worker in workerd via Miniflare)
node scripts/screenshots.mjs <map>     # screenshots van de statuspagina
```

De tests draaien de echte Worker in workerd met echte lokale D1 en R2. AssemblyAI, Gemini, Salesforce en de meldknop-webhook zijn nagebootst; elke andere uitgaande host laat de test falen.

`node_modules` is op deze machine een symlink naar die van tooling-ui (wrangler 4.169.1, Miniflare 5), omdat `npm install` hier door geheugentekort werd gestopt. Op een andere machine: `npm install`.

## Schakelaars (vars)

| Var | Standaard | |
|---|---|---|
| `CALLBRIDGE_SWITCH` | `off` | `live` neemt uploads aan |
| `SF_DRY_RUN` | `true` | alleen exact `false` schrijft echt naar Salesforce |
| `SF_READS` | `off` | `on` zoekt contact en open taken op in Salesforce |

Secrets (nooit in dit bestand of in git): `ASSEMBLYAI_API_KEY`, `GEMINI_API_KEY`, `FLAG_WEBHOOK_URL`, later de Salesforce-auth.
