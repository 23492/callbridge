# CallBridge-Worker

Een kleine Cloudflare Worker die de rol van de DSH-cockpit overneemt voor CallBridge op de v3-lijn: opnames ontvangen volgens het callbridge/v1-contract, transcriberen met AssemblyAI, samenvatten met Gemini en de Salesforce-records schrijven (standaard als dry-run-log). Host: `callbridge.knoppsmart.com`, achter Cloudflare Access. Het contract staat in [`../docs/worker-contract.md`](../docs/worker-contract.md).

## Opbouw

| Bestand | Wat |
|---|---|
| `src/index.js` | router en cron |
| `src/calls.js` | de callbridge/v1-routes, upload naar R2, view, retry |
| `src/pipeline.js` | de stappen per gesprek met lease en checkpoints |
| `src/assemblyai.js`, `src/gemini.js`, `src/prompts.js` | transcriptie en samenvatting zoals `services/*.py` |
| `src/salesforce.js` | Salesforce-login (refresh token, PlatformCLI), payloads, contact zoeken, `sfWrite` (het enige schrijfpunt, met dry-run) |
| `src/testroutes.js` | de testroutes met scenario's |
| `src/access.js` | Cloudflare Access en het client-token (koppelen) |
| `src/flag.js` | `POST /api/flag` voor de meldknop |
| `public/` | de statuspagina (tooling-ui van `ui.knoppsmart.com/v1/`, geen build) |
| `migrations/` | D1-schema (`0002_state.sql`: de melding over de Salesforce-login) |
| `scripts/deploy-worker.sh` | deploy naar `callbridge.knoppsmart.com` (zie hieronder) |
| `scripts/sf-login-worker.sh` | eigen Salesforce-login voor de Worker, refresh token naar het secret |
| `scripts/test-scripts.sh` | test beide scripts met nagebootste `sf`, `wrangler` en `curl` |

## Lokaal

```sh
cp .dev.vars.example .dev.vars        # DEV_SKIP_ACCESS=true, CALLBRIDGE_SWITCH=live
npm run db:migrate:local
npm run dev                            # wrangler dev
npm test                               # prompts-check + scripttests + alle Worker-tests (node --test, workerd via Miniflare)
scripts/deploy-worker.sh --check       # bundelt lokaal (wrangler deploy --dry-run), raakt Cloudflare niet
node scripts/screenshots.mjs <map>     # screenshots van de statuspagina
```

De tests draaien de echte Worker in workerd met echte lokale D1 en R2. AssemblyAI, Gemini, Salesforce en de meldknop-webhook zijn nagebootst; elke andere uitgaande host laat de test falen.

`node_modules` is op deze machine een symlink naar die van tooling-ui (wrangler 4.169.1, Miniflare 5), omdat `npm install` hier door geheugentekort werd gestopt. Op een andere machine: `npm install`.

## Schakelaars (vars)

| Var | Standaard | |
|---|---|---|
| `CALLBRIDGE_SWITCH` | `off` | `live` neemt uploads aan |
| `SF_DRY_RUN` | `true` | alleen exact `false` schrijft echt naar Salesforce |
| `SF_READS` | `on` | zoekt contact en open taken op in Salesforce; lokaal in `.dev.vars` `off` |
| `SF_INSTANCE_URL` | `https://welisa.my.salesforce.com` | de org; ook het token-endpoint tenzij `SF_LOGIN_URL` gezet is |
| `SF_TOKEN_TTL_SECONDS` | `1800` | hoe lang een access token hergebruikt wordt; bij een 401 eerder een nieuw |

Secrets (nooit in een bestand of in git, altijd via stdin): `ASSEMBLYAI_API_KEY`, `GEMINI_API_KEY`, `FLAG_WEBHOOK_URL`, `SF_REFRESH_TOKEN` (alleen via `scripts/sf-login-worker.sh`).

## Deploy

De volledige volgorde met wie wat doet staat in het fase-2-rapport. Kort:

1. Een agent maakt via de Cloudflare-MCP de Access-applicatie voor `callbridge.knoppsmart.com` (alleen Kirans e-mail; optioneel een service token voor CallBridge) en noteert de AUD-tag. Dat zit bewust niet in het script.
2. `npx wrangler login` (OAuth). De scripts negeren `CLOUDFLARE_API_TOKEN`.
3. `ACCESS_AUD=<aud-tag> scripts/deploy-worker.sh`: D1 en R2 aanmaken of hergebruiken, `database_id` en AUD in `wrangler.toml` zetten, migraties, deploy met ontvangen uit, dry-run aan en lezen aan, controle dat de host niet open staat. Commit daarna de ingevulde `wrangler.toml` (geen geheimen).
4. Secrets: `printf '%s' "$KEY" | npx wrangler secret put ASSEMBLYAI_API_KEY` (idem `GEMINI_API_KEY`, `FLAG_WEBHOOK_URL`), en `scripts/sf-login-worker.sh` voor `SF_REFRESH_TOKEN` (Kiran logt in de browser in).

Ingetrokken Salesforce-login: de statuspagina zegt het bovenaan; voer `scripts/sf-login-worker.sh` opnieuw uit.
