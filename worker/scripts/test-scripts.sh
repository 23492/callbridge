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
printf '#!/usr/bin/env bash\necho -n 302\n' > "$W/bin/curl"
chmod +x "$W/bin/"*

# ---------- sf-login-worker.sh ----------
out=$(CLOUDFLARE_API_TOKEN=should-be-ignored SF="$W/bin/sf" WRANGLER="$W/bin/wrangler" "$HERE/sf-login-worker.sh" 2>&1) || { bad "sf-login-worker.sh exit $?"; echo "$out"; }
check "sf-login: secret SF_REFRESH_TOKEN is exactly the refresh token" '[[ "$(cat "$W/log/secret-SF_REFRESH_TOKEN" 2>/dev/null)" == "$TOKEN" ]]'
check "sf-login: the token is not in the output" '[[ "$out" != *"$TOKEN"* && "$out" != *"5Aep861"* ]]'
check "sf-login: sf ran with a temporary HOME, not the real one" '! grep -qx "$HOME" "$W/log/sf-home" && [[ $(sort -u "$W/log/sf-home" | wc -l) -eq 1 ]]'
check "sf-login: the temporary HOME is removed" '[[ ! -e "$(head -1 "$W/log/sf-home")" ]]'
check "sf-login: wrangler ignored CLOUDFLARE_API_TOKEN (fake wrangler refuses it)" 'grep -q "^secret put SF_REFRESH_TOKEN" "$W/log/wrangler"'
check "sf-login: the token is not in the wrangler arguments" '! grep -q "$TOKEN" "$W/log/wrangler"'

# A login that does not belong to PlatformCLI must not reach Cloudflare.
sed -i 's/force:\/\/PlatformCLI::/force:\/\/OtherApp::/' "$W/bin/sf"
rm -f "$W/log/secret-SF_REFRESH_TOKEN" "$W/log/sf-home"
if out2=$(SF="$W/bin/sf" WRANGLER="$W/bin/wrangler" "$HERE/sf-login-worker.sh" 2>&1); then bad "sf-login: other client must fail"; else ok "sf-login: a non-PlatformCLI login stops the script"; fi
check "sf-login: wrangler secret put never ran for a wrong client" '[[ ! -e "$W/log/secret-SF_REFRESH_TOKEN" ]]'
check "sf-login: temporary HOME removed after a failure too" '[[ ! -e "$(head -1 "$W/log/sf-home")" ]]'
check "sf-login: the message names no token" '[[ "$out2" == *"PlatformCLI"* && "$out2" != *"$TOKEN"* ]]'
sed -i 's/force:\/\/OtherApp::/force:\/\/PlatformCLI::/' "$W/bin/sf"

# ---------- deploy-worker.sh ----------
cp "$WORKER/wrangler.toml" "$W/wrangler.toml"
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
check "deploy: lists the missing secrets by name" '[[ "$out" == *"Ontbreekt nog: ASSEMBLYAI_API_KEY GEMINI_API_KEY FLAG_WEBHOOK_URL"* ]]'
check "deploy: never puts a secret" '! grep -q "^secret put" <(grep -v SF_REFRESH_TOKEN "$W/log/wrangler")'

: > "$W/log/wrangler"
out=$(run_deploy) || { bad "deploy rerun exit"; echo "$out"; }
check "deploy: a second run reuses D1 and R2" '! grep -q "d1 create\|r2 bucket create" "$W/log/wrangler"'

sed -i 's/^SF_DRY_RUN = "true"/SF_DRY_RUN = "false"/' "$W/wrangler.toml"
if out=$(run_deploy); then bad "deploy: must refuse SF_DRY_RUN=false"; else ok "deploy: refuses a config with dry-run off"; fi

printf '#!/usr/bin/env bash\necho -n 200\n' > "$W/bin/curl"
sed -i 's/^SF_DRY_RUN = "false"/SF_DRY_RUN = "true"/' "$W/wrangler.toml"
if out=$(run_deploy); then bad "deploy: an open host (200 without login) must fail"; else ok "deploy: fails when the host answers 200 without Access"; fi

echo
if ((fails)); then echo "$fails failed"; exit 1; fi
echo "all script tests passed"
