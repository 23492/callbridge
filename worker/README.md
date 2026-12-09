# CallBridge-Worker

Een kleine Cloudflare Worker die de rol van de DSH-cockpit overneemt voor CallBridge op de v3-lijn: opnames ontvangen volgens het callbridge/v1-contract, transcriberen met AssemblyAI, laten samenvatten door een Orca-chat op Sonnet of Opus (een job voor de Orca-bot, zoals bij de consultancy-tool) en de Salesforce-records schrijven (standaard als dry-run-log). Host: `callbridge.knoppsmart.com`, achter Cloudflare Access. Het contract staat in [`../docs/worker-contract.md`](../docs/worker-contract.md).

## Opbouw

| Bestand | Wat |
|---|---|
| `src/index.js` | router en cron |
| `src/calls.js` | de callbridge/v1-routes, upload naar R2, view, retry |
| `src/pipeline.js` | de stappen per gesprek met lease en checkpoints |
| `src/assemblyai.js` | transcriptie zoals `services/transcription.py` |
| `src/jobs.js`, `src/prompts.js` | de samenvatting-job voor de Orca-bot: job maken, webhook, facts voor de bot (transcript, prompts, uitvoerformaat), levering controleren, time-out |
| `src/salesforce.js` | Salesforce-login (refresh token, PlatformCLI), payloads, contact zoeken, `sfWrite` (het enige schrijfpunt, met dry-run) |
| `src/testroutes.js` | de testroutes met scenario's |
| `src/access.js` | Cloudflare Access, het client-token (koppelen) en de bot-API (`requireBot`) |
| `src/flag.js` | `POST /api/flag` voor de meldknop |
| `public/` | de statuspagina (tooling-ui van `ui.knoppsmart.com/v1/`, geen build) |
| `migrations/` | D1-schema (`0002_state.sql`: de melding over de Salesforce-login; `0003_jobs.sql`: de jobs voor de Orca-bot) |
| `scripts/deploy-worker.sh` | deploy naar `callbridge.knoppsmart.com` (zie hieronder) |
| `scripts/sf-login-worker.sh`, `scripts/sf_login_worker.py` | eigen Salesforce-login voor de Worker via een gekopieerd redirect-adres, refresh token naar het secret |
| `scripts/put-secrets.sh` | de overige secrets: Kiran plakt alleen de waarde, verborgen |
| `scripts/callbridge-bot.mjs` | CLI voor de Orca-bot: `list`, `fetch`, `deliver` tegen de bot-API |
| `scripts/bot-env-setup.sh` | schrijft het env-bestand van de bot; Kiran plakt de client-id en het secret van het Access service token, verborgen |
| `src/proefgesprek.js` | de kettingtest zonder echt gesprek (statuspagina, alleen in dry-run) |
| `scripts/test-scripts.sh`, `scripts/test_sf_login.py` | test de scripts tegen nagebootste Salesforce, `wrangler` en `curl` |

## Lokaal

```sh
cp .dev.vars.example .dev.vars        # DEV_SKIP_ACCESS=true, CALLBRIDGE_SWITCH=live
npm run db:migrate:local
npm run dev                            # wrangler dev
npm test                               # prompts-check + scripttests + alle Worker-tests (node --test, workerd via Miniflare)
scripts/deploy-worker.sh --check       # bundelt lokaal (wrangler deploy --dry-run), raakt Cloudflare niet
node scripts/screenshots.mjs <map>     # screenshots van de statuspagina
```

De tests draaien de echte Worker in workerd met echte lokale D1 en R2. AssemblyAI, Salesforce, de meldknop-webhook en de Orca-webhook zijn nagebootst, en de tests spelen zelf de Orca-bot via de bot-API; elke andere uitgaande host laat de test falen.

`node_modules` is op deze machine een symlink naar die van tooling-ui (wrangler 4.169.1, Miniflare 5), omdat `npm install` hier door geheugentekort werd gestopt. Op een andere machine: `npm install`.

## Schakelaars (vars)

| Var | Standaard | |
|---|---|---|
| `CALLBRIDGE_SWITCH` | `off` | `live` neemt uploads aan |
| `SF_DRY_RUN` | `true` | alleen exact `false` schrijft echt naar Salesforce |
| `SF_READS` | `on` | zoekt contact en open taken op in Salesforce; lokaal in `.dev.vars` `off` |
| `SF_INSTANCE_URL` | `https://welisa.my.salesforce.com` | de org; ook het token-endpoint tenzij `SF_LOGIN_URL` gezet is |
| `SF_TOKEN_TTL_SECONDS` | `1800` | hoe lang een access token hergebruikt wordt; bij een 401 eerder een nieuw |
| `SUMMARY_TIMEOUT_MINUTES` | `30` | zonder levering van de bot binnen deze tijd is het gesprek mislukt bij samenvatten, met Opnieuw proberen |
| `SUMMARY_MODEL_SHORT`, `SUMMARY_MODEL_LONG` | `claude-sonnet-5-5`, `claude-opus-5-5` | modeladvies in de job en de webhook: langer dan 10 minuten Opus |
| `BOT_ACCESS_CLIENT_ID` | leeg | client-id van het Access service token van de Orca-bot; leeg weigert de bot-API |

Secrets (nooit in een bestand of in git, altijd via stdin): `ASSEMBLYAI_API_KEY`, `ORCA_JOB_WEBHOOK_URL`, `BOT_API_TOKEN`, `FLAG_WEBHOOK_URL`, `SF_REFRESH_TOKEN` (alleen via `scripts/sf-login-worker.sh`).

## Samenvatten door de Orca-bot

Sinds 2026-12-09 vat een Orca-chat het gesprek samen in plaats van Gemini, naar het job-patroon van de consultancy-tool. In stap `summarizing` maakt de Worker een job (`jobs`-tabel) en post `{ jobId, kind: 'callbridge-samenvatting', client, title, modelHint }` naar `ORCA_JOB_WEBHOOK_URL`, nooit transcripttekst. Het gesprek staat dan op status `summarizing`, stap `waiting_for_summary` ("Wacht op samenvatting"). De bot haalt de job op met `GET /api/bot/jobs/:id` (de prompts uit `prompts.js` met het transcript als ge-escapete JSON-string, en het uitvoerformaat) en levert met `POST /api/bot/jobs/:id/result` `{ summary, actions }`. De Worker controleert de levering tegen hetzelfde schema als de Gemini-uitvoer, weigert onbekende velden en leveringen boven 256 KB; een ongeldige levering wordt geweigerd met de reden, na drie weigeringen is het gesprek mislukt. Zonder levering binnen `SUMMARY_TIMEOUT_MINUTES` ook. Een tweede levering voor een job die al klaar is, wordt genegeerd. Daarna gaat het gesprek door naar de Salesforce-stappen (dry-run zolang `SF_DRY_RUN` niet `false` is). De bot-API vraagt de bearer `BOT_API_TOKEN` en het Access service token met client-id `BOT_ACCESS_CLIENT_ID`. De prompt voor de Orca-automation staat in [`../docs/orca-automation-samenvatten.md`](../docs/orca-automation-samenvatten.md).

## Deploy

De volledige volgorde met wie wat doet staat in het fase-2-rapport. Kort:

1. Een agent maakt via de Cloudflare-MCP de Access-applicatie voor `callbridge.knoppsmart.com` (alleen Kirans e-mail) en noteert de AUD-tag. Dat zit bewust niet in het script.
2. `npx wrangler login` (OAuth). De scripts negeren `CLOUDFLARE_API_TOKEN`.
3. `ACCESS_AUD=<aud-tag> npm run deploy` (dat is `scripts/deploy-worker.sh`): D1 en R2 aanmaken of hergebruiken, `database_id` en AUD in `wrangler.toml`, migraties, deploy met ontvangen uit, dry-run aan en lezen aan, en controle dat Cloudflare Access voor de host staat (een 302 naar `cloudflareaccess.com`; de eigen 403 van de Worker telt niet). Commit daarna de ingevulde `wrangler.toml` (geen geheimen).
4. `scripts/put-secrets.sh` in een terminal: Kiran plakt per vraag alleen de waarde (verborgen invoer) voor `ASSEMBLYAI_API_KEY`, `ORCA_JOB_WEBHOOK_URL` en `FLAG_WEBHOOK_URL`. `BOT_API_TOKEN` komt uit een gegenereerd bestand op stdin (zie `docs/orca-automation-samenvatten.md`).
5. `scripts/sf-login-worker.sh`: het script toont een login-URL, Kiran logt in op welk apparaat dan ook en kopieert daarna het adres uit de tab (`http://localhost:1717/OauthRedirect?...`, die pagina laadt niet en dat hoort zo); een agent geeft dat adres als één regel aan het script (bijvoorbeeld via een fifo). Het script controleert de gebruiker en zet `SF_REFRESH_TOKEN` zonder het te tonen.

Ontvangen aanzetten of echt naar Salesforce schrijven gaat alleen bewust: `CALLBRIDGE_SWITCH = "live"` in `wrangler.toml` plus `npm run deploy -- --allow-receive`, en voor echt schrijven daarnaast `SF_DRY_RUN = "false"` plus `--allow-live-writes`. Zonder die vlag weigert het script. `npx wrangler deploy` rechtstreeks gaat om deze controles heen; gebruik het niet.

Ingetrokken Salesforce-login: de statuspagina zegt het bovenaan; voer `scripts/sf-login-worker.sh` opnieuw uit.
