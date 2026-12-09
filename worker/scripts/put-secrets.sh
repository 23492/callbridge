#!/usr/bin/env bash
# Puts the plain secrets of the Worker in Cloudflare, one at a time, with the value pasted and never shown.
#
#   scripts/put-secrets.sh [NAME ...]      from worker/; default: the ones `wrangler secret list` does not have yet
#
# For each name it asks "Plak <NAME> en druk op Enter". The input is hidden (no echo) when there is a terminal; without
# one it reads one line per name from stdin (an agent can feed a fifo). Kiran only pastes; he never types a secret
# command, and the value never reaches the screen, a file, an argument or the shell history. An empty value is refused,
# so a good secret is never overwritten with nothing. Wrangler uses its OAuth login; CLOUDFLARE_API_TOKEN is ignored.
#
# Allowed names: ASSEMBLYAI_API_KEY, ORCA_JOB_WEBHOOK_URL (the Orca webhook that starts the summary chat), BOT_API_TOKEN
# (the bearer of the bot-API, at least 32 characters; the same value goes in the bot's env file) and FLAG_WEBHOOK_URL.
# SF_REFRESH_TOKEN goes only through scripts/sf-login-worker.sh. A generated BOT_API_TOKEN can come from a file on stdin:
#   scripts/put-secrets.sh BOT_API_TOKEN < <file with the token>
set -euo pipefail
set +x
cd "$(dirname "$0")/.."
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL
WRANGLER=${WRANGLER:-"npx --no-install wrangler"}
ALLOWED=(ASSEMBLYAI_API_KEY ORCA_JOB_WEBHOOK_URL BOT_API_TOKEN FLAG_WEBHOOK_URL)

names=("$@")
if ((${#names[@]} == 0)); then
  have=$($WRANGLER secret list --format json 2>/dev/null | python3 -I -c 'import json,sys; print(" ".join(s.get("name","") for s in json.load(sys.stdin)))' || true)
  for n in "${ALLOWED[@]}"; do [[ " $have " == *" $n "* ]] || names+=("$n"); done
  ((${#names[@]})) || { echo "Alle secrets staan al." >&2; exit 0; }
fi

for n in "${names[@]}"; do
  [[ " ${ALLOWED[*]} " == *" $n "* ]] || { echo "STOP: $n hoort niet bij dit script." >&2; exit 2; }
done

for n in "${names[@]}"; do
  printf 'Plak %s en druk op Enter: ' "$n" >&2
  if [[ -t 0 ]]; then IFS= read -rs value; printf '\n' >&2; else IFS= read -r value || true; fi
  value=${value%$'\r'}
  if [[ -z "${value//[[:space:]]/}" ]]; then
    unset value
    echo "STOP: lege waarde voor $n; er is niets gezet." >&2
    exit 3
  fi
  case "$n" in
    FLAG_WEBHOOK_URL | ORCA_JOB_WEBHOOK_URL) [[ "$value" == https://* ]] || { unset value; echo "STOP: $n moet met https:// beginnen; er is niets gezet." >&2; exit 4; } ;;
    BOT_API_TOKEN) ((${#value} >= 32)) || { unset value; echo "STOP: BOT_API_TOKEN moet minstens 32 tekens zijn; er is niets gezet." >&2; exit 4; } ;;
  esac
  printf '%s' "$value" | $WRANGLER secret put "$n" >/dev/null 2>&1 || { unset value; echo "STOP: wrangler secret put $n mislukte; is wrangler ingelogd?" >&2; exit 5; }
  unset value
  echo "$n gezet" >&2
done
