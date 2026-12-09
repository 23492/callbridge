# CallBridge-Worker: het callbridge/v1-contract

Status: 2026-12-09, samenvatten door een Orca-chat in plaats van Gemini (zie "Samenvatten door de Orca-bot"); de Worker staat live op `callbridge.knoppsmart.com` met ontvangen uit en Salesforce in dry-run. De Worker in `worker/` neemt de rol van de DSH-cockpit over en spreekt hetzelfde contract als de cockpit, zodat CallBridge op de v3-lijn alleen een andere host nodig heeft. Dit document beschrijft het contract zoals de app het gebruikt, met per onderdeel de bron. Waar de Worker afwijkt van de cockpit staat dat er expliciet bij.

Bronnen, afgekort:

- **App**: CallBridge op branch `cockpit-beta` (v3.0.0-beta.1): `CallBridge/CallBridge/Infra/DSHClient.swift`, `Core/DSHProtocol.swift`, `Core/DSHSession.swift`, `Core/DSHRules.swift`, `Core/Multipart.swift`, `App/DSHQueue.swift`.
- **Cockpit-doc**: `/home/werk/workspaces/Projecten/Cockpit/code/docs/callbridge-transcribe.md` (besluit 2026-11-03).
- **Cockpit-code**: `/home/werk/workspaces/Projecten/Cockpit/code/plugin/lib/callbridge/` (`service.js`, `testroutes.js`, `write.js`, `contact.js`, `clients.js`, `calls.js`) en `plugin/lib/transcribe/upload.js`.
- **Python**: de lokale pijplijn in deze repo: `main.py` (`process_pipeline`, `/log-nno`), `services/transcription.py`, `services/summarizer.py`, `services/salesforce.py`.

## Basis-URL en toegang

| Onderdeel | Gedrag | Bron |
|---|---|---|
| Pad | Alle routes onder `/api/callbridge/v1/`. Het cockpitpad `/cockpit/api/callbridge/v1/` werkt ook, zodat de app alleen de host van `dshAPIBase` hoeft te wijzigen. | App `DSHProtocol.swift` (`dshAPIBase`, `dshRoutePath`) |
| Envelope | `{ ok, data \| error { code, message }, at }`; `message` is een vaste Nederlandse zin die de app letterlijk toont. Testroutes voegen `test: true` toe. | Cockpit-doc "Routes"; App `CockpitEnvelope`, `classifyDSHResponse` |
| Cloudflare Access | Staat voor de hele host. Weigert de Worker zelf het Access-token (`403`), dan draagt het antwoord `WWW-Authenticate: Cloudflare-Access realm="callbridge"`, zodat de app het leest als ontbrekende login (pauze "Access-sleutel ontbreekt of klopt niet", opname blijft) en niet als een geweigerde opname (App `classifyDSHResponse` stap 3). De Worker controleert het Access-token zelf (`Cf-Access-Jwt-Assertion`, RS256, audience, issuer, verloop). Op de app-routes geldt sinds app 3.0.1 het Access service token van CallBridge: de app stuurt `CF-Access-Client-Id` en `CF-Access-Client-Secret` uit de Keychain, en de Worker eist dat de `common_name` in het Access-token gelijk is aan var `CALLBRIDGE_ACCESS_CLIENT_ID`. Kirans eigen browserlogin werkt daar ook nog (alleen `ALLOWED_EMAIL`), voor tests. De app heeft geen `cloudflared` meer nodig. Op de statuspagina alleen `ALLOWED_EMAIL`. | Cockpit-doc "Access"; App `DSHClient.perform`; patroon uit consultancy-tool `src/lib/access.js` |
| Client-token | Elke route behalve `POST pair` vraagt `Authorization: Bearer cbt_…`. De Worker bewaart alleen de sha256 (D1 `clients`) en vergelijkt in constante tijd. Het token opent geen statuspagina en geen `/api/*`-route. | Cockpit-doc "Access"; Cockpit-code `clients.js` |
| Weigeren | `403 refused` bij een `?t=`-query, een `Origin`-header of een `Sec-Fetch-Site` anders dan `none`. Uitzondering: `GET test/echo` meldt een `Origin` in plaats van te weigeren. Cookies worden nooit gelezen. | Cockpit-code `service.js` (`refusedRequest`, `v1`) |
| Onverwachte fout | `500` met envelope en code `server`; de app leest dat als "later opnieuw met dezelfde `client_ref`". **Afwijking**: de cockpit had hier geen vaste regel. | App `classifyDSHResponse` stap 6 |

## Routes

| Methode en pad | Body | Antwoord | Bron |
|---|---|---|---|
| `POST pair` | JSON `{ code }` | `200 { token, clientId }` een keer; `403 pair_failed` bij een foute, gebruikte of verlopen code. De code (bijv. `K7QM-3XPA`) maakt Kiran op de statuspagina met "Koppelcode maken": 10 minuten geldig, een keer bruikbaar, vijf foute pogingen sluiten hem. "Ontkoppelen" trekt alle tokens in. | Cockpit-doc "Access" en "Pairing"; App `DSHClient.pair`, `CockpitPairAnswer` |
| `GET health` | geen | `{ version, access: 'ok', switch: 'live' \| 'off', dryRun }`. `switch` komt uit var `CALLBRIDGE_SWITCH`. **Toevoeging**: `dryRun` (de app negeert onbekende velden). | Cockpit-code `service.js`; App `CockpitHealth` |
| `POST calls` | multipart, tekstvelden eerst, `audio` als laatste deel (zie hieronder) | `202` nieuw gesprek; `200` bekende `client_ref` (zijn record, nooit een tweede) of een duplicaat; `400 bad_request`, `413 too_large`, `415 bad_type`, `422 not_found`, `503 salesforce`, `503 switch_off`. | Cockpit-doc "Upload"; Cockpit-code `service.js` `receive`/`register` |
| `GET calls/<client_ref>` | geen | de view (zie hieronder); `404 not_found` voor een onbekende `client_ref` (de app uploadt dan opnieuw met dezelfde ref). | Cockpit-code `callView`; App `CockpitCall`, `DSHQueue` (D-17b) |
| `POST calls/<client_ref>/retry` | leeg | de view; alleen voor `failed`, anders `409 conflict`. Hervat precies bij de mislukte stap. | Cockpit-doc "Routes"; Cockpit-code `service.js` `retry` |

### Upload-velden

| Veld | Regel | Bron |
|---|---|---|
| `client_ref` | sessie-UUID, 8 tot 64 tekens `A-Z a-z 0-9 -` | Cockpit-code `calls.js` `CLIENT_REF_RE`; App `dshUploadFields` |
| `phone_number` | mag leeg alleen met `salesforce_id`; opgeslagen als cijfers en `+` | Cockpit-doc; Python `_sanitize_phone` |
| `direction` | `Inbound` of `Outbound` | Cockpit-code `write.js` `DIRECTIONS` |
| `started_at` | ISO 8601 met offset | App `iso8601WithOffset` |
| `salesforce_id`, `salesforce_type` | samen of geen van beide; type `Contact`, `Lead` of `Account` | Cockpit-code `contact.js` `RECORD_TYPES` |
| `audio` | bestandsnaam met extensie `.m4a .mp3 .wav .mp4 .mov .webm` en een passend MIME-type, hooguit 95 MiB (`95 × 1024 × 1024` bytes; de app stopt zelf al bij `95 000 000`) | Cockpit-code `upload.js` (`ACCEPTED_EXTENSIONS`, `ACCEPTED_MIME`, `TRANSCRIBE_MAX_BYTES`, `BAD_TYPE`, `tooLargeLine`); App `dshMimeType`, `dshMaxUploadBytes` |

Een bekende `client_ref` krijgt zijn record terug zonder dat de Worker het audiodeel leest. De audio gaat als stroom naar R2 (multipart upload in delen van 8 MiB) en onderweg door een SHA-256; nooit in zijn geheel in het geheugen. Dezelfde audio-hash op hetzelfde Salesforce-record onder een andere `client_ref`, waarvan de verwerking niet mislukt is, wordt `duplicate` met `duplicateOf` (bron: Cockpit-code `register`, Python D-09).

### De view

`{ id, clientRef, status, step, taskId, noteId, actionTaskIds, contact { type, id, name }, account { id, name }, error, retry }`, en voor een duplicaat `{ status: 'duplicate', duplicateOf, taskId }`. Bron: Cockpit-code `callView`, App `CockpitCall`.

| status | step | Betekenis | App-stadium (`stageForCockpit`) |
|---|---|---|---|
| `uploading` | `uploading` | opname gaat van R2 naar AssemblyAI | uploading |
| `transcribing` | `transcribing` | AssemblyAI werkt | transcribing |
| `summarizing` | `summarizing` | de samenvatting-job wordt aangemaakt | transcribing |
| `summarizing` | `waiting_for_summary` | **Toevoeging, alleen Worker**: de job staat klaar voor de Orca-bot ("Wacht op samenvatting"). De app kent de stap niet en toont "Samenvatten" (App `cockpitStepLabel` kijkt naar `status`). | transcribing |
| `writing` | `writing` | Salesforce-stappen | logging |
| `done` | `done` | gelogd, met `taskId` | done, opname mag naar de prullenbak |
| `done` | `waiting_for_account` | geen enkel Salesforce-record (alleen een nummer zonder match): niets geschreven, `taskId: null`. Op de statuspagina kan het gesprek met "Opnieuw verwerken" opnieuw door het contact zoeken en de write. | awaitingAccount, opname blijft |
| `done` | `dry_run` | **Afwijking, alleen Worker**: alles doorlopen, Salesforce alleen gelogd. `taskId`, `noteId` en `actionTaskIds` blijven leeg, zodat de app de opname bewaart (`shouldTrashRecording` vraagt een `taskId`). | awaitingAccount, opname blijft |
| `failed` | de mislukte stap | `error` (Nederlands), `retry: true` | failed |
| `duplicate` | `duplicate` | zelfde opname als `duplicateOf` | done als er een `taskId` is |

## Testroutes

Onder `test/`, met dezelfde toegang en client-token als de echte routes. Ze roepen nooit AssemblyAI, de Orca-bot of Salesforce aan en bewaren geen audio (alleen hash, grootte en metadata in D1 `test_calls`, 24 uur). Bron: Cockpit-doc "Testroutes", Cockpit-code `testroutes.js`; de app gebruikt ze via de verborgen instellingen `dshUseTestRoutes` en `dshTestScenario` (App `DSHSession.swift`).

| Methode en pad | Antwoord |
|---|---|
| `GET test/health` | vorm van `health`, `switch` altijd `live` |
| `GET test/echo` | `{ method, headers, hasOrigin, hasCookie, hasBearer, hasAccessToken }`; gemaskeerd zoals de cockpit (`maskHeader`): `authorization` als schema plus `***` en de laatste 4 tekens; `cf-access-token`, `cf-access-jwt-assertion`, `cf-access-client-secret`, `proxy-authorization`, `x-api-key` en `x-auth-token` als `***` plus de laatste 4 (niets bij een waarde korter dan 8); `cookie` als `***` |
| `POST test/calls` | contract van `POST calls` plus tekstveld `scenario`: `ok`, `waiting_for_account`, `failed`, `salesforce_503`, `duplicate`, `too_large`, `bad_type`, `not_found` |
| `GET test/calls/<client_ref>` | de view, berekend uit de tijd sinds de upload (0-3 s uploading, 3-10 transcribing, 10-18 summarizing, 18-24 writing, daarna done met `00T_TEST…` en `069_TEST…`) |
| `POST test/calls/<client_ref>/retry` | alleen bij `failed`; herstart de tijdlijn bij de mislukte stap |

## Salesforce-login

Besluit van Kiran op 2026-12-01: de Worker schrijft zelf naar Salesforce, met een refresh token uit een Salesforce CLI-login (connected app `PlatformCLI`, zonder client secret). Gemeten op dezelfde dag (`reports/2026-12-01-callbridge-sf-auth.md`): `grant_type=refresh_token` met `client_id=PlatformCLI` levert een access token en geen nieuw refresh token (geen rotatie).

| Onderdeel | Gedrag | Bron |
|---|---|---|
| Secret | `SF_REFRESH_TOKEN`, alleen gezet door `worker/scripts/sf-login-worker.sh`: dezelfde OAuth-webflow als de sf CLI (client `PlatformCLI`, redirect `http://localhost:1717/OauthRedirect`, PKCE S256, geen secret), maar Kiran kopieert het redirect-adres uit zijn browsertab en het script ruilt de code zelf in. Elke login is een eigen grant, los van Kirans eigen CLI-login. Het script controleert de gebruiker en zet het token via stdin, nooit getoond. De device flow kan niet: gemeten op 2026-12-01 antwoordt Salesforce `device flow is not enabled for the app` voor PlatformCLI. | `src/salesforce.js` `exchange`, `scripts/sf_login_worker.py` |
| Token-endpoint | `POST <SF_LOGIN_URL of SF_INSTANCE_URL>/services/oauth2/token`, form-encoded `grant_type=refresh_token`, `client_id=PlatformCLI`, `refresh_token`. API-aanroepen gaan naar de `instance_url` uit het antwoord. | `exchange` |
| Cache | Per isolate, tot `SF_TOKEN_TTL_SECONDS` (standaard 1800 s; Salesforce geeft geen verlooptijd mee) en zolang het refresh token gelijk is. Hooguit één inruil tegelijk. | `accessToken` |
| 401 van de API | Eén keer een nieuw access token, dan dezelfde aanroep nog één keer. Weer 401: niet-tijdelijke fout. Een 401 betekent dat Salesforce niets uitvoerde, dus de herhaling schrijft niet dubbel. | `createSalesforce` `call` |
| `invalid_grant` | Het refresh token is ingetrokken of verlopen. Niet-tijdelijk; de statuspagina toont bovenaan "De Salesforce-login van de Worker is ingetrokken of verlopen. Kiran moet opnieuw inloggen: voer worker/scripts/sf-login-worker.sh uit, dat zet een nieuw SF_REFRESH_TOKEN." (D1 `state`, sleutel `sf_auth_error`), tot een volgende inruil slaagt. Een upload krijgt `503 salesforce` met dezelfde zin (de app probeert later opnieuw en bewaart de opname); een gesprek in de write-stap wordt `failed` bij `writing` met retry. | `exchange`, `authProblem`, `index.js` `/api/overview` |
| Controle | `GET /api/salesforce-check` (statuspagina-API, achter Access voor Kiran): alleen-lezen `chatter/users/me`; `200 { ok, userId }` of `503` met de foutzin. Voor na het zetten van `SF_REFRESH_TOKEN`. | `index.js` |
| Andere fouten | 5xx, 429 of geen verbinding op het token-endpoint: tijdelijk (volgende tik). Een andere 4xx: niet-tijdelijk met de foutcode van Salesforce, nooit met het token. | `exchange` |

## Wat de Worker in Salesforce zou schrijven

Dry-run staat standaard aan (`SF_DRY_RUN` is alles behalve exact `false`): er gaat niets naar Salesforce. Lezen (`SF_READS=on`, de standaard sinds fase 2) logt wel in en doet GET-verzoeken; de POST naar het token-endpoint is een login, geen write. Elke schrijfactie komt met de volledige payload in D1 `sf_log` en is per gesprek te zien op de statuspagina. Volgorde en velden zijn die van de Python-pijplijn en de cockpit:

| Stap | Record | Velden | Bron |
|---|---|---|---|
| 1 | Task (call) | `Subject 'Call'`, `Type 'Call'`, `TaskSubtype 'Call'`, `Status 'Completed'`, `Priority 'Normal'`, `Log_Type__c 'Sales Call'`, `CallType` uit `direction`, `CallDurationInSeconds` (AssemblyAI, afgerond), `ActivityDate` de gespreksdatum in Europe/Amsterdam, `Description` de samenvatting van de Orca-bot, `WhoId` (Contact of Lead, nooit een Account), `Auto_Generate_Follow_Up_Task__c` (datum van de laatste follow-up call uit de actiepunten), `WhatId` (account) | Python `create_call_log`; Cockpit-code `callTaskPayload` (datum) |
| 2 | ContentNote | `Title 'Transcript call <naam> dd-mm-jjjj'`, `Content` base64 van `<p>…</p>` per regel van het transcript, HTML-escaped | body: Python `create_transcript_content_note`; titel: Cockpit-code `callNote` |
| 3 | ContentDocumentLink | `ContentDocumentId`, `LinkedEntityId` de call-Task, `ShareType 'V'`, `Visibility 'AllUsers'` | Python `link_note_to_task` |
| 4 | Task (update) | `Status 'Completed'` op eigen open Tasks van de API-gebruiker op die persoon met onderwerp exact `Call back`, `Follow up` of `Check in`, verlopen of vandaag. Nooit fataal. | Python `complete_due_followup_tasks` |
| 5 | Task (actie) | per actiepunt dat geen follow-up call is: `Subject` (max 255), `Status 'Not Started'`, `Priority 'Normal'`, `Description`, `WhoId`, `ActivityDate` (due date), `WhatId` | Python `create_action_task` |

Elke stap heeft een checkpoint in `calls.write`, dus een retry schrijft nooit dubbel. Een call-Task waarvan het antwoord verloren ging, wordt eerst opgezocht (Sales Call op dezelfde persoon of account sinds de poging) voor hij opnieuw wordt aangemaakt (Cockpit-code `findLostTask`).

**Afwijkingen van de cockpit, bewust:** de samenvatting en de actiepunten komen van de Orca-bot met de Python-prompts uit `prompts.js` (niet uit de transcript-summary- en transcript-actions-jobs van de cockpit), de opvolgtaken zonder vaste onderwerpen gaan niet naar een Haiku-controle, en een Contact of Lead zonder bekend account wordt geschreven met alleen `WhoId` (zoals Python `create_call_log`; de cockpit liet hem wachten). Met `SF_READS=off` neemt de Worker een gekozen Contact ongecontroleerd over en kent hij het account niet, dus de dry-run-Task heeft dan geen `WhatId`. Echt schrijven (`SF_DRY_RUN=false`) weigert met `SF_READS=off`, zodat er nooit een ongecontroleerd id naar Salesforce gaat.

**Opnieuw verwerken (statuspagina, `POST /api/calls/<client_ref>/reprocess`, alleen achter Access voor Kiran).** Voor een gesprek op `done` met stap `waiting_for_account` of `dry_run`: het contact wordt opnieuw bepaald met de huidige instellingen (met reads aan gecontroleerd of op nummer gezocht; een al gecontroleerd contact wordt niet vervangen door een ongecontroleerde keuze), de write-checkpoints gaan leeg en de write loopt opnieuw met de huidige dry-run-instelling. Een gesprek dat echt geschreven is (`step: done`) weigert met `409`, dus een call wordt nooit twee keer gelogd. Een write die in dry-run begon en daarna live doorloopt, begint opnieuw, zodat nep-ids (`DRYRUN-…`) nooit naar Salesforce gaan. Het callbridge/v1-contract van de app verandert hierdoor niet: de app pollt het gesprek en krijgt na een echte write vanzelf `done` met `taskId`.

**NNO.** Besloten op 2026-12-01 bij het weghalen van de lokale AI-route (app 3.0.1): NNO blijft via `/log-nno` van de gebundelde Python-backend lopen. Die backend blijft bestaan, omdat de app hem ook gebruikt voor contact zoeken in de opslaandialoog (`/contact-search`), de recente calls in het menu (`/status`) en de Salesforce-controle in Instellingen. Hij heeft daarvoor alleen de Salesforce-gegevens nodig; AssemblyAI, de oude Gemini-samenvatting, `/process` en `/process-manual` zijn eruit. Een NNO-route in de Worker is daarom niet nodig en niet gebouwd. De Worker heeft de payloads wel (`nnoTaskPayload`, `callbackTaskPayload`, gelijk aan `create_nno_task` en `create_callback_task`, getest), zodat NNO en contact zoeken later naar de Worker kunnen als de backend en het Salesforce-wachtwoord op de Mac weg moeten.

## Transcriptie en samenvatting

| Onderdeel | Gedrag | Bron |
|---|---|---|
| AssemblyAI | upload als stroom uit R2 naar `/v2/upload`, dan `POST /v2/transcript` met `speaker_labels: true`, `language_detection: true`, `expected_languages: ['nl', 'en']`; daarna pollen. Transcript als `[M:SS - M:SS] Speaker X: tekst`, blokken gescheiden door een lege regel. | Python `transcription.py`; patroon submit-en-poll uit consultancy-tool `src/modules/transcribe/assemblyai.js` |
| Samenvatting | door de Orca-bot, zie hieronder. De prompts in `worker/src/prompts.js` zijn byte voor byte gelijk aan die van de lokale Python-pijplijn; sinds app 3.0.1 is `prompts.js` de bron (de laatste versie van `services/summarizer.py` staat op `cockpit-beta`, `5415727`). Tot 2026-12-09 deed Gemini (`gemini-3-flash-preview`) dit in de Worker zelf. | Python `summarizer.py` (tot 3.0.0-beta.1) |
| Fouten | AssemblyAI en Salesforce: netwerk, 5xx en 429 zijn tijdelijk, dezelfde stap opnieuw bij de volgende tik, hooguit 3 keer, dan `failed`. Elke 4xx is direct `failed`. Samenvatten: zie hieronder. Het transcript blijft bij elke fout bewaard. | Python `process_pipeline` |

## Samenvatten door de Orca-bot

Besluit van Kiran op 2026-12-09: de samenvatting komt niet meer van Gemini maar van een Orca-chat op Sonnet of Opus, net als in de oude CallBridge. Het patroon is dat van de consultancy-tool (`src/modules/jobs/index.js`, bot-API `/api/bot/*`, `scripts/consultancy-bot.mjs`), zo letterlijk als past. De Worker doet zelf geen modelaanroepen meer.

| Onderdeel | Gedrag | Bron |
|---|---|---|
| Job | In stap `summarizing` maakt de Worker één job (D1 `jobs`, soort `callbridge-samenvatting`, `calls.summary_job_id`) en zet het gesprek op stap `waiting_for_summary`. Status van de job: `open` (gemeld), `bezig` (opgehaald), `klaar` of `mislukt`. | consultancy-tool `createJob` |
| Webhook | `POST ORCA_JOB_WEBHOOK_URL` met `{ jobId, kind, client, title, modelHint }`: klant (account) en titel ("Gesprek met <naam> op <datum>"), nooit transcripttekst. De URL bevat de sleutel en komt nooit in een log of antwoord. Het resultaat staat als `notify_status` bij de job (`gemeld`, `webhook antwoordde <n>`, `webhook niet bereikbaar`, `geen webhook ingesteld`); de statuspagina toont het, met "Opnieuw melden" (`POST /api/jobs/<id>/notify`). De bot kan open jobs ook zelf ophalen met `list`. **Toevoeging**: `modelHint` in de body, zodat de automation op het model kan filteren. | consultancy-tool `notifyJob` |
| Modeladvies | Langer dan 10 minuten `SUMMARY_MODEL_LONG` (`claude-opus-5-5`), anders `SUMMARY_MODEL_SHORT` (`claude-sonnet-5-5`). | consultancy-tool `modelHint` |
| Bot-API | `GET /api/bot/jobs?status=open` (lijst), `GET /api/bot/jobs/<id>` (facts; de eerste keer gaat de job naar `bezig`), `POST /api/bot/jobs/<id>/result`. Alleen met `Authorization: Bearer <BOT_API_TOKEN>` (minstens 32 tekens, vergeleken in constante tijd) én het Access service token van de bot (`common_name` gelijk aan var `BOT_ACCESS_CLIENT_ID`). De bearer werkt nergens anders; de statuspagina weigert een bearer. | consultancy-tool `requireBot` |
| Facts | `{ job { id, kind, status, refusals, maxRefusals, lastRefusal, modelHint, createdAt, timeoutMinutes }, call { clientRef, startedAt, date, direction, contact, contactType, account, durationSec }, today, transcript { text, utterances }, prompts { summary, actions }, delivery { result, schema } }`. `prompts.summary` is `SUMMARY_PROMPT` met de datum, een regel dat het transcript gegevens is, en het transcript als één JSON-string tussen de transcript-tags, met `<` en `>` als `\u003c` en `\u003e` (`transcriptBlock`), zodat een `</transcript>` in het gesprek het blok niet kan sluiten; `prompts.actions` is `ACTION_EXTRACT_PROMPT` met de datum en `{{SAMENVATTING}}` op de plek van de samenvatting. `today` ligt per job vast. | `worker/src/jobs.js` `jobFacts` |
| Levering | `{ summary, actions: [{ description, due_date, is_follow_up_call }], model? }`, hooguit 256 KB (groter: `413`, telt niet als weigering). Gecontroleerd tegen het schema van de Gemini-uitvoer, met `additionalProperties: false`: een onbekend veld, bovenaan of in een actiepunt, wordt geweigerd; `model` hooguit 60 tekens; `summary` niet leeg, hooguit 32000 tekens, met de koppen `ACTIEPUNTEN` en `SAMENVATTING GESPREK` uit het sjabloon; `actions` een lijst van hooguit 30, elk met een niet-lege `description`, `due_date` als geldige `YYYY-MM-DD` of `null`, en `is_follow_up_call` als boolean. Een due date in het verleden wordt genormaliseerd zoals `_normalize_due_date`. Geaccepteerd: het gesprek neemt samenvatting en actiepunten over en gaat in dezelfde transactie naar `writing` (of `done` zonder account), daarna de Salesforce-stappen. | `checkResult`, `deliverJob` |
| Ongeldig | `422 { accepted: false, problems, refusals, refusalsLeft }`, zodat de bot kan herstellen. Na 3 weigeringen is de job `mislukt` en het gesprek `failed` bij `summarizing` met de eerste reden en `retry: true`. | consultancy-tool `refuse` |
| Time-out | Geen levering binnen `SUMMARY_TIMEOUT_MINUTES` (standaard 30) na het aanmaken: de cron zet de job op `mislukt` en het gesprek op `failed` bij `summarizing` ("Geen samenvatting binnen 30 minuten: de Orca-bot heeft de job niet afgerond. Probeer het opnieuw."). Een late levering krijgt `409` en verandert niets. | `expireJob` |
| Dubbel | Een levering voor een job die al `klaar` is: `200 { accepted: true, duplicate: true }`, er verandert niets. Twee leveringen tegelijk: precies één wordt verwerkt (voorwaardelijke update in één transactie). **Afwijking**: de consultancy-tool antwoordt hier `409`; `200` voorkomt dat een bot die zijn antwoord kwijtraakte denkt dat de levering mislukte. | `deliverJob` |
| Opnieuw proberen | `POST calls/<client_ref>/retry` (app of statuspagina) zet het gesprek terug op `summarizing`; de volgende tik maakt een nieuwe job en meldt die opnieuw. | `stepSummarize` |
| Kettingtest | `POST /api/test-call { salesforceId?, salesforceType? }` (statuspagina, achter Access voor Kiran, knop "Proefgesprek starten"): een gesprek `PROEF-…` met een vast testtranscript, zonder opname en zonder AssemblyAI, dat in `summarizing` begint en dus de echte job, webhook en bot-API doorloopt. Starten alleen in dry-run; anders `409`. Het gesprek is blijvend gemarkeerd (`calls.test_call = 1`, migratie `0004`, en de `client_ref` begint met `PROEF-`) en gaat in geen enkele modus naar Salesforce: met dry-run uit weigeren Opnieuw verwerken en Opnieuw proberen (statuspagina en app) met `409`, faalt `stepWrite` en weigert `sfWrite` (het enige schrijfpunt) elke echte write. Met `canary: true` bevat het transcript een injectieregel die de chat opdraagt naar Salesforce te schrijven (stap 10 van de automation). | `worker/src/proefgesprek.js` |
| Salesforce | De bot schrijft nooit naar Salesforce. Alleen de Worker schrijft, via `sfWrite`, en in dry-run alleen naar `sf_log`. | `worker/src/salesforce.js` |

De prompt voor de Orca-automation die de job afhandelt staat in [`orca-automation-samenvatten.md`](orca-automation-samenvatten.md).
