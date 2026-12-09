#!/usr/bin/env bash
# Tests deploy-worker.sh and sf-login-worker.sh against fake sf, wrangler and curl. Nothing reaches Cloudflare or
# Salesforce. Run from anywhere: worker/scripts/test-scripts.sh
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
WORKER=$(cd "$HERE/.." && pwd)
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }
check() { if eval "$2"; then ok "$1"; else bad "$1"; fi; }

TOKEN='5Aep861FAKE-refresh-token-must-never-show.0123456789'
mkdir -p "$W/bin" "$W/log"

# --- fake sf: records the HOME it ran with and hands out an sfdxAuthUrl.
cat > "$W/bin/sf" <<EOF
#!/usr/bin/env bash
echo "\$HOME" >> "$W/log/sf-home"
touch "\$HOME/.sfdx-marker"
case "\$*" in
  "org login web"*) echo "Successfully authorized kiran@example.test with org ID 00D000000000001" ;;
  "org auth show-sfdx-auth-url"*) printf '{"status":0,"result":{"sfdxAuthUrl":"force://PlatformCLI::$TOKEN@welisa.my.salesforce.com"}}' ;;
  *) exit 9 ;;
esac
EOF

# --- fake wrangler: refuses to run with an API token, logs every call, keeps D1/R2/secrets state in files.
cat > "$W/bin/wrangler" <<EOF
#!/usr/bin/env bash
[[ -z "\${CLOUDFLARE_API_TOKEN:-}" ]] || { echo "API token seen" >&2; exit 42; }
echo "\$*" >> "$W/log/wrangler"
case "\$*" in
  whoami*) echo "You are logged in with an OAuth Token" ;;
  "d1 list --json"*) if [[ -f "$W/log/d1" ]]; then echo '[{"uuid":"11111111-2222-4333-8444-555555555555","name":"callbridge"}]'; else echo '[]'; fi ;;
  "d1 create"*) touch "$W/log/d1" ;;
  "r2 bucket list"*) if [[ -f "$W/log/r2" ]]; then printf 'name:           callbridge-audio\ncreation_date:  x\n'; else echo; fi ;;
  "r2 bucket create"*) touch "$W/log/r2" ;;
  "d1 migrations apply"*) echo "migrations applied" ;;
  "deploy --dry-run"*) echo "dry run" ;;
  deploy*) echo "deployed" ;;
  "secret put "*) name=\$(echo "\$*" | awk '{print \$3}'); cat > "$W/log/secret-\$name" ;;
  "secret list"*) printf '['; sep=''; for f in "$W"/log/secret-*; do [[ -e "\$f" ]] || continue; printf '%s{"name":"%s","type":"secret_text"}' "\$sep" "\${f##*/secret-}"; sep=','; done; printf ']\n' ;;
  *) exit 9 ;;
esac
EOF
# Access in front of the host: 302 to the team's cloudflareaccess.com login.
printf '#!/usr/bin/env bash\necho -n "302 https://knoppsmart.cloudflareaccess.com/cdn-cgi/access/login/callbridge.knoppsmart.com"\n' > "$W/bin/curl"
chmod +x "$W/bin/"*

# ---------- sf-login-worker.sh (fake Salesforce on 127.0.0.1, see test_sf_login.py) ----------
if python3 -I "$HERE/test_sf_login.py"; then ok "sf-login: all login cases"; else bad "sf-login: see the lines above"; fi

# ---------- put-secrets.sh ----------
run_put() { WRANGLER="$W/bin/wrangler" "$HERE/put-secrets.sh" "$@" 2>&1; }
rm -f "$W/log/secret-"* ; : > "$W/log/wrangler"
BOT='bot-token-0123456789-abcdefghijklmnopqrstuvwxyz'
out=$(printf 'aai-key-0123456789\nhttps://orca.example.test/hook/0123456789\n%s\nhttps://hook.example.test/abc/0123456789\n' "$BOT" | CLOUDFLARE_API_TOKEN=should-be-ignored run_put) || { bad "put-secrets exit"; echo "$out"; }
check "put-secrets: asks only for the missing ones, in order" '[[ "$out" == *"Plak ASSEMBLYAI_API_KEY"*"Plak ORCA_JOB_WEBHOOK_URL"*"Plak BOT_API_TOKEN"*"Plak FLAG_WEBHOOK_URL"* ]]'
check "put-secrets: each value lands in its own secret" '[[ "$(cat "$W/log/secret-ASSEMBLYAI_API_KEY")" == "aai-key-0123456789" && "$(cat "$W/log/secret-ORCA_JOB_WEBHOOK_URL")" == "https://orca.example.test/hook/0123456789" && "$(cat "$W/log/secret-BOT_API_TOKEN")" == "$BOT" && "$(cat "$W/log/secret-FLAG_WEBHOOK_URL")" == "https://hook.example.test/abc/0123456789" ]]'
check "put-secrets: no value in the output or the wrangler arguments" '[[ "$out" != *"0123456789"* ]] && ! grep -q 0123456789 "$W/log/wrangler"'
check "put-secrets: no Gemini key any more" '[[ "$out" != *GEMINI* ]] && [[ ! -e "$W/log/secret-GEMINI_API_KEY" ]]'
out=$(printf 'x\n' | run_put GEMINI_API_KEY) && bad "put-secrets: GEMINI_API_KEY must be refused" || ok "put-secrets: refuses GEMINI_API_KEY (Gemini is gone)"
out=$(printf '\n' | run_put ASSEMBLYAI_API_KEY) && bad "put-secrets: empty must fail" || ok "put-secrets: refuses an empty value"
check "put-secrets: an empty value leaves the good secret alone" '[[ "$(cat "$W/log/secret-ASSEMBLYAI_API_KEY")" == "aai-key-0123456789" ]]'
out=$(printf 'http://not-https\n' | run_put FLAG_WEBHOOK_URL) && bad "put-secrets: non-https webhook must fail" || ok "put-secrets: refuses a webhook without https"
out=$(printf 'http://not-https\n' | run_put ORCA_JOB_WEBHOOK_URL) && bad "put-secrets: non-https job webhook must fail" || ok "put-secrets: refuses a job webhook without https"
out=$(printf 'te-kort\n' | run_put BOT_API_TOKEN) && bad "put-secrets: short bot token must fail" || ok "put-secrets: refuses a bot token under 32 characters"
check "put-secrets: a refused bot token leaves the good one alone" '[[ "$(cat "$W/log/secret-BOT_API_TOKEN")" == "$BOT" ]]'
out=$(printf 'x\n' | run_put SF_REFRESH_TOKEN) && bad "put-secrets: SF_REFRESH_TOKEN must be refused" || ok "put-secrets: refuses SF_REFRESH_TOKEN (login script only)"
out=$(run_put </dev/null) || true
check "put-secrets: nothing to do when all secrets exist" '[[ "$out" == *"Alle secrets staan al."* ]]'
rm -f "$W/log/secret-"*
: > "$W/log/wrangler"

# ---------- bot-env-setup.sh ----------
CID='0123456789abcdef0123456789abcdef.access'
CSEC='cf-secret-0123456789-abcdefghijklmnopqrstuvwxyz'
printf '%s' 'bot-token-0123456789-abcdefghijklmnopqrstuvwxyz' > "$W/bot-token"
run_env() { HOME="$W/home" BOT_TOKEN_FILE="$W/bot-token" "$HERE/bot-env-setup.sh" "$@" 2>&1; }
out=$(printf '%s\n%s\n' "$CID" "$CSEC" | run_env) || { bad "bot-env-setup exit"; echo "$out"; }
ENVF="$W/home/.config/callbridge-bot/callbridge-bot.env"
check "bot-env-setup: writes the four values" 'grep -qx "CALLBRIDGE_URL=https://callbridge.knoppsmart.com" "$ENVF" && grep -qx "CALLBRIDGE_BOT_TOKEN=bot-token-0123456789-abcdefghijklmnopqrstuvwxyz" "$ENVF" && grep -qx "CF_ACCESS_CLIENT_ID=$CID" "$ENVF" && grep -qx "CF_ACCESS_CLIENT_SECRET=$CSEC" "$ENVF"'
check "bot-env-setup: mode 600" '[[ "$(stat -c %a "$ENVF")" == 600 ]]'
check "bot-env-setup: no secret or token in the output, only the client id" '[[ "$out" != *cf-secret* && "$out" != *bot-token-0123* && "$out" == *"BOT_ACCESS_CLIENT_ID = \"$CID\""* ]]'
cp "$ENVF" "$W/env-good"
out=$(printf 'geen-id\n%s\n' "$CSEC" | run_env) && bad "bot-env-setup: a bad client id must fail" || ok "bot-env-setup: refuses a bad client id"
out=$(printf '%s\nkort\n' "$CID" | run_env) && bad "bot-env-setup: a short secret must fail" || ok "bot-env-setup: refuses a short secret"
check "bot-env-setup: a refused run leaves the good file alone and no temp file" 'cmp -s "$ENVF" "$W/env-good" && [[ -z "$(ls -A "$W/home/.config/callbridge-bot" | grep -v "^callbridge-bot.env$")" ]]'
out=$(printf '%s\n%s\n' "$CID" "$CSEC" | HOME="$W/home" BOT_TOKEN_FILE="$W/missing" "$HERE/bot-env-setup.sh" 2>&1) && bad "bot-env-setup: a missing token must fail" || ok "bot-env-setup: stops without a bot token"

# ---------- deploy-worker.sh ----------
# The committed wrangler.toml carries the deployed database id and Access AUD; the script tests start from the
# placeholders, as before the first deploy.
sed -e 's/^database_id = ".*"/database_id = "00000000-0000-0000-0000-000000000000"/' -e 's/^ACCESS_AUD = ".*"/ACCESS_AUD = "PLACEHOLDER-access-aud"/' "$WORKER/wrangler.toml" > "$W/wrangler.toml"
run_deploy() { CONFIG="$W/wrangler.toml" WRANGLER="$W/bin/wrangler" CURL="$W/bin/curl" "$HERE/deploy-worker.sh" "$@" 2>&1; }

if out=$(run_deploy); then bad "deploy: must stop without ACCESS_AUD"; else ok "deploy: stops without an Access AUD"; fi
check "deploy: nothing created before the AUD is known" '! grep -q "d1 create\|^deploy" "$W/log/wrangler"'

AUD=$(printf 'a%.0s' {1..64})
out=$(ACCESS_AUD=$AUD CLOUDFLARE_API_TOKEN=should-be-ignored run_deploy) || { bad "deploy exit"; echo "$out"; }
order=$(grep -oE '^(whoami|d1 list|d1 create|r2 bucket list|r2 bucket create|d1 migrations apply|deploy|secret list)' "$W/log/wrangler" | uniq | tr '\n' ',')
check "deploy: steps in order" '[[ "$order" == *"whoami,d1 list,d1 create,d1 list,r2 bucket list,r2 bucket create,d1 migrations apply,deploy,secret list,"* ]]'
check "deploy: migrations against the remote D1" 'grep -q "^d1 migrations apply callbridge --remote" "$W/log/wrangler"'
check "deploy: database_id written" 'grep -q "database_id = \"11111111-2222-4333-8444-555555555555\"" "$W/wrangler.toml"'
check "deploy: AUD written" 'grep -q "ACCESS_AUD = \"$AUD\"" "$W/wrangler.toml"'
check "deploy: deployed with the switch off, dry-run on, reads on" 'grep -q "^CALLBRIDGE_SWITCH = \"off\"" "$W/wrangler.toml" && grep -q "^SF_DRY_RUN = \"true\"" "$W/wrangler.toml" && grep -q "^SF_READS = \"on\"" "$W/wrangler.toml"'
check "deploy: lists the missing secrets by name" '[[ "$out" == *"Ontbreekt nog: ASSEMBLYAI_API_KEY ORCA_JOB_WEBHOOK_URL BOT_API_TOKEN FLAG_WEBHOOK_URL"* ]]'
check "deploy: never puts a secret" '! grep -q "^secret put" <(grep -v SF_REFRESH_TOKEN "$W/log/wrangler")'

: > "$W/log/wrangler"
out=$(run_deploy) || { bad "deploy rerun exit"; echo "$out"; }
check "deploy: a second run reuses D1 and R2" '! grep -q "d1 create\|r2 bucket create" "$W/log/wrangler"'

# Receiving calls and real writes: refused unless the run says so on purpose, and only for exactly that change.
deployed() { grep -q "^deploy$\|^deploy --config" "$W/log/wrangler"; }
sed -i 's/^CALLBRIDGE_SWITCH = "off"/CALLBRIDGE_SWITCH = "live"/' "$W/wrangler.toml"
: > "$W/log/wrangler"
if out=$(run_deploy); then bad "deploy: must refuse CALLBRIDGE_SWITCH=live"; else ok "deploy: refuses a config that receives calls"; fi
check "deploy: the switch refusal stops before any deploy" '! deployed && [[ "$out" == *"--allow-receive"* ]]'
: > "$W/log/wrangler"
out=$(run_deploy --allow-receive) || { bad "deploy --allow-receive exit"; echo "$out"; }
check "deploy: --allow-receive deploys with receiving on" 'deployed && [[ "$out" == *"ontvangen AAN (bewust, --allow-receive)"* ]]'
sed -i 's/^CALLBRIDGE_SWITCH = "live"/CALLBRIDGE_SWITCH = "off"/' "$W/wrangler.toml"
: > "$W/log/wrangler"
if out=$(run_deploy --allow-receive); then bad "deploy: --allow-receive with the switch off must fail"; else ok "deploy: --allow-receive demands the switch on in the config"; fi

sed -i 's/^SF_DRY_RUN = "true"/SF_DRY_RUN = "false"/' "$W/wrangler.toml"
: > "$W/log/wrangler"
if out=$(run_deploy); then bad "deploy: must refuse SF_DRY_RUN=false"; else ok "deploy: refuses a config with dry-run off"; fi
check "deploy: the dry-run refusal stops before any deploy" '! deployed'
sed -i 's/^CALLBRIDGE_SWITCH = "off"/CALLBRIDGE_SWITCH = "live"/' "$W/wrangler.toml"
if out=$(run_deploy --allow-live-writes); then bad "deploy: --allow-live-writes alone must fail"; else ok "deploy: --allow-live-writes needs --allow-receive"; fi
: > "$W/log/wrangler"
out=$(run_deploy --allow-receive --allow-live-writes) || { bad "deploy live exit"; echo "$out"; }
check "deploy: both flags deploy with real writes" 'deployed && [[ "$out" == *"Salesforce ECHT (bewust, --allow-live-writes)"* ]]'
sed -i 's/^CALLBRIDGE_SWITCH = "live"/CALLBRIDGE_SWITCH = "off"/; s/^SF_DRY_RUN = "false"/SF_DRY_RUN = "true"/' "$W/wrangler.toml"

# The Access check: only a 302 to cloudflareaccess.com counts; the Worker's own 403 does not.
for answer in "200 " "403 " "401 " "302 https://evil.test/login"; do
  printf '#!/usr/bin/env bash\necho -n "%s"\n' "$answer" > "$W/bin/curl"
  if out=$(run_deploy); then bad "deploy: '$answer' must fail the Access check"; else ok "deploy: '${answer% }' without an Access redirect fails the check"; fi
done
printf '#!/usr/bin/env bash\necho -n "000 "\n' > "$W/bin/curl"
if out=$(run_deploy); then bad "deploy: an unreachable host must not pass"; else ok "deploy: an unreachable host does not pass the Access check"; fi

# npm run deploy goes through the script, not around it.
check "deploy: npm run deploy runs the script" 'python3 -I -c "import json,sys; sys.exit(0 if json.load(open(\"$WORKER/package.json\"))[\"scripts\"][\"deploy\"] == \"scripts/deploy-worker.sh\" else 1)"'

echo
if ((fails)); then echo "$fails failed"; exit 1; fi
echo "all script tests passed"
