#!/usr/bin/env bash
# Deploys the CallBridge-Worker to callbridge.knoppsmart.com, safely off: CALLBRIDGE_SWITCH=off, SF_DRY_RUN=true,
# SF_READS=on. Idempotent: an existing D1 database or R2 bucket is reused, migrations only add what is missing.
#
#   ACCESS_AUD=<aud-tag> scripts/deploy-worker.sh      the real run (from worker/)
#   scripts/deploy-worker.sh --check                    bundles locally (wrangler deploy --dry-run), touches nothing
#
# Before: the Cloudflare Access application for the host exists (a agent makes it with the Cloudflare MCP; it is not
# in this script) and its AUD tag is in ACCESS_AUD, or already in wrangler.toml. Wrangler is logged in with OAuth
# (`npx wrangler login`); CLOUDFLARE_API_TOKEN is ignored on purpose.
# After: the secrets (ASSEMBLYAI_API_KEY, GEMINI_API_KEY, FLAG_WEBHOOK_URL via stdin; SF_REFRESH_TOKEN via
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
SECRETS=(ASSEMBLYAI_API_KEY GEMINI_API_KEY FLAG_WEBHOOK_URL SF_REFRESH_TOKEN)

w() { $WRANGLER "$@" --config "$CONFIG"; }
say() { printf '\n== %s\n' "$*"; }
die() { printf 'STOP: %s\n' "$*" >&2; exit 1; }

if [[ "${1:-}" == "--check" ]]; then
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
grep -Eq '^CALLBRIDGE_SWITCH = "off"$' "$CONFIG" || die 'CALLBRIDGE_SWITCH moet "off" zijn voor deze deploy.'
grep -Eq '^SF_DRY_RUN = "true"$' "$CONFIG" || die 'SF_DRY_RUN moet "true" zijn voor deze deploy.'
grep -Eq '^SF_READS = "on"$' "$CONFIG" || die 'SF_READS moet "on" zijn.'
grep -Fq "pattern = \"$HOST\"" "$CONFIG" || die "de route voor $HOST ontbreekt in $CONFIG."
echo "switch uit, dry-run aan, lezen aan, host $HOST"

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
  echo "  API-keys en webhook: printf '%s' \"\$WAARDE\" | npx wrangler secret put <NAAM>   (stdin, nooit als argument)"
  echo "  SF_REFRESH_TOKEN: scripts/sf-login-worker.sh (Kiran logt in de browser in)"
else
  echo "alle secrets staan"
fi

say "9. Staat Access voor de host?"
code=$($CURL -s -o /dev/null -w '%{http_code}' --max-time 20 "https://$HOST/" || echo 000)
case "$code" in
  302|401|403) echo "HTTP $code zonder login: afgeschermd" ;;
  000) echo "LET OP: $HOST nog niet bereikbaar (DNS van het custom domain kan even duren). Controleer later opnieuw." ;;
  *) die "HTTP $code zonder login op https://$HOST/: Access lijkt niet actief. Zet de Access-applicatie aan voor je verdergaat." ;;
esac

say "Klaar"
echo "Ontvangen staat UIT en Salesforce in DRY-RUN. Volgende stappen: secrets, koppelen, testroutes (zie het fase-2-rapport)."
