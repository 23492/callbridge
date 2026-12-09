#!/usr/bin/env bash
# Deploys the CallBridge-Worker to callbridge.knoppsmart.com, safely off: CALLBRIDGE_SWITCH=off, SF_DRY_RUN=true,
# SF_READS=on. Idempotent: an existing D1 database or R2 bucket is reused, migrations only add what is missing.
#
#   ACCESS_AUD=<aud-tag> scripts/deploy-worker.sh      the real run (from worker/); `npm run deploy` runs this script
#   scripts/deploy-worker.sh --check                    bundles locally (wrangler deploy --dry-run), touches nothing
#
# The script refuses any config that receives calls or writes to Salesforce, unless the run says so on purpose, and then
# only for exactly that change (each flag also demands the matching value in wrangler.toml):
#   --allow-receive       CALLBRIDGE_SWITCH = "live"    (only after Kiran's go for receiving calls)
#   --allow-live-writes   SF_DRY_RUN = "false"          (only after Kiran's go for the first real write; needs --allow-receive)
#
# Before: the Cloudflare Access application for the host exists (a agent makes it with the Cloudflare MCP; it is not
# in this script) and its AUD tag is in ACCESS_AUD, or already in wrangler.toml. Wrangler is logged in with OAuth
# (`npx wrangler login`); CLOUDFLARE_API_TOKEN is ignored on purpose.
# After: the secrets (ASSEMBLYAI_API_KEY, ORCA_JOB_WEBHOOK_URL, BOT_API_TOKEN, FLAG_WEBHOOK_URL via stdin; SF_REFRESH_TOKEN via
# scripts/sf-login-worker.sh). The script lists which are missing; it never sets or prints one.
#
# Overrides for tests: WRANGLER (command), CURL (command), CONFIG (path of wrangler.toml).
set -euo pipefail
set +x

cd "$(dirname "$0")/.."
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL
WRANGLER=${WRANGLER:-"npx --no-install wrangler"}
CURL=${CURL:-curl}
CONFIG=${CONFIG:-wrangler.toml}
HOST=callbridge.knoppsmart.com
DB=callbridge
BUCKET=callbridge-audio
ZERO_ID=00000000-0000-0000-0000-000000000000
SECRETS=(ASSEMBLYAI_API_KEY ORCA_JOB_WEBHOOK_URL BOT_API_TOKEN FLAG_WEBHOOK_URL SF_REFRESH_TOKEN)

w() { $WRANGLER "$@" --config "$CONFIG"; }
say() { printf '\n== %s\n' "$*"; }
die() { printf 'STOP: %s\n' "$*" >&2; exit 1; }

ALLOW_RECEIVE=0
ALLOW_LIVE_WRITES=0
CHECK=0
for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --allow-receive) ALLOW_RECEIVE=1 ;;
    --allow-live-writes) ALLOW_LIVE_WRITES=1 ;;
    *) die "onbekende optie $arg" ;;
  esac
done

if ((CHECK)); then
  out=$(mktemp -d)
  trap 'rm -rf "$out"' EXIT
  say "Bundelen zonder deploy (wrangler deploy --dry-run)"
  w deploy --dry-run --outdir "$out"
  echo "OK: de Worker bundelt; er is niets naar Cloudflare gestuurd."
  exit 0
fi

say "Geheugen (op deze server stopt de bewaking zware processen)"
free -m 2>/dev/null | sed -n 1,2p || true

say "1. Wrangler-login (OAuth)"
w whoami >/dev/null 2>&1 || die "wrangler is niet ingelogd. Voer 'npx wrangler login' uit (OAuth in de browser) en start opnieuw."
echo "ingelogd"

say "2. Veilige standaardwaarden in $CONFIG"
# Each setting must have exactly one of the allowed spellings; anything else stops the run.
if ((ALLOW_RECEIVE)); then
  grep -Eq '^CALLBRIDGE_SWITCH = "live"$' "$CONFIG" || die '--allow-receive vraagt CALLBRIDGE_SWITCH = "live" in de config.'
  receive="AAN (bewust, --allow-receive)"
else
  grep -Eq '^CALLBRIDGE_SWITCH = "off"$' "$CONFIG" || die 'CALLBRIDGE_SWITCH moet "off" zijn. Ontvangen aanzetten kan alleen bewust, met --allow-receive en Kirans akkoord.'
  receive="uit"
fi
if ((ALLOW_LIVE_WRITES)); then
  ((ALLOW_RECEIVE)) || die '--allow-live-writes kan alleen samen met --allow-receive.'
  grep -Eq '^SF_DRY_RUN = "false"$' "$CONFIG" || die '--allow-live-writes vraagt SF_DRY_RUN = "false" in de config.'
  writes="ECHT (bewust, --allow-live-writes)"
else
  grep -Eq '^SF_DRY_RUN = "true"$' "$CONFIG" || die 'SF_DRY_RUN moet "true" zijn. Echt schrijven kan alleen bewust, met --allow-live-writes en Kirans akkoord.'
  writes="dry-run"
fi
grep -Eq '^SF_READS = "on"$' "$CONFIG" || die 'SF_READS moet "on" zijn.'
grep -Fq "pattern = \"$HOST\"" "$CONFIG" || die "de route voor $HOST ontbreekt in $CONFIG."
echo "ontvangen $receive, Salesforce $writes, lezen aan, host $HOST"

say "3. Access-AUD"
if grep -Eq '^ACCESS_AUD = "PLACEHOLDER' "$CONFIG"; then
  [[ "${ACCESS_AUD:-}" =~ ^[0-9a-f]{64}$ ]] || die "ACCESS_AUD ontbreekt. Maak eerst de Access-applicatie voor $HOST (Cloudflare-MCP) en start met ACCESS_AUD=<aud-tag>."
  sed -i.bak -E "s/^ACCESS_AUD = \"PLACEHOLDER[^\"]*\"/ACCESS_AUD = \"$ACCESS_AUD\"/" "$CONFIG" && rm -f "$CONFIG.bak"
  echo "AUD ingevuld in $CONFIG (geen geheim; commit dit)"
else
  echo "AUD staat al in $CONFIG"
fi

say "4. D1-database $DB"
db_id() { w d1 list --json | python3 -I -c 'import json,sys; n=sys.argv[1]; print(next((d.get("uuid","") for d in json.load(sys.stdin) if d.get("name")==n), ""))' "$DB"; }
id=$(db_id)
if [[ -z "$id" ]]; then
  w d1 create "$DB" >/dev/null
  id=$(db_id)
  echo "aangemaakt"
else
  echo "bestaat al"
fi
[[ "$id" =~ ^[0-9a-f-]{36}$ ]] || die "geen geldige database_id voor $DB."
if grep -Fq "database_id = \"$ZERO_ID\"" "$CONFIG"; then
  sed -i.bak "s/database_id = \"$ZERO_ID\"/database_id = \"$id\"/" "$CONFIG" && rm -f "$CONFIG.bak"
  echo "database_id ingevuld in $CONFIG (geen geheim; commit dit)"
fi
grep -Fq "database_id = \"$id\"" "$CONFIG" || die "$CONFIG wijst naar een andere database dan $DB ($id)."

say "5. R2-bucket $BUCKET"
if w r2 bucket list | grep -Eq "^name:[[:space:]]+$BUCKET\$"; then
  echo "bestaat al"
else
  w r2 bucket create "$BUCKET" >/dev/null
  echo "aangemaakt"
fi

say "6. Migraties (remote)"
CI=1 w d1 migrations apply "$DB" --remote

say "7. Deploy"
w deploy

say "8. Secrets (alleen namen)"
have=$(w secret list --format json | python3 -I -c 'import json,sys; print(" ".join(s.get("name","") for s in json.load(sys.stdin)))')
missing=()
for s in "${SECRETS[@]}"; do [[ " $have " == *" $s "* ]] || missing+=("$s"); done
if ((${#missing[@]})); then
  echo "Ontbreekt nog: ${missing[*]}"
  echo "  API-keys en webhook: scripts/put-secrets.sh (Kiran plakt alleen de waarde; verborgen invoer)"
  echo "  SF_REFRESH_TOKEN: scripts/sf-login-worker.sh (Kiran logt in en kopieert het adres uit de tab)"
else
  echo "alle secrets staan"
fi

say "9. Staat Access voor de host?"
# Only Cloudflare Access counts: without a login it answers 302 to <team>.cloudflareaccess.com. The Worker's own 403
# (it checks the Access token itself) proves nothing about Access, so a 403 or 401 fails this check too.
answer=$($CURL -s -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 20 "https://$HOST/" || echo "000 ")
code=${answer%% *}
location=${answer#* }
if [[ "$code" == 302 && "$location" =~ ^https://[a-z0-9-]+\.cloudflareaccess\.com/ ]]; then
  echo "HTTP 302 naar de Access-login: afgeschermd door Cloudflare Access"
elif [[ "$code" == 000 ]]; then
  echo "LET OP: $HOST nog niet bereikbaar (DNS van het custom domain kan even duren). Draai het script later opnieuw voor deze controle."
  exit 2
else
  die "HTTP $code zonder login op https://$HOST/, zonder doorverwijzing naar cloudflareaccess.com: Access staat niet voor de host. Zet de Access-applicatie aan voor je verdergaat."
fi

say "Klaar"
echo "Ontvangen: $receive. Salesforce: $writes. Volgende stappen staan in het fase-2-rapport."
