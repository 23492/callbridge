#!/usr/bin/env bash
# Writes the env file of the Orca bot that summarizes CallBridge calls, without any secret passing through an agent.
#
#   scripts/bot-env-setup.sh [<env file>]       default: ~/.config/callbridge-bot/callbridge-bot.env
#
# Kiran makes the Access service token "CallBridge bot" himself in the Cloudflare Zero Trust dashboard (the client secret
# is shown there only once) and pastes the client id and the client secret when this script asks; an agent only starts
# the script in a terminal Kiran sees. The input is hidden when there is a terminal; without one it reads one line per
# question from stdin. The bot token comes from BOT_TOKEN_FILE (default ~/.config/callbridge-bot/bot-token, made in the
# previous step). The file is written with mode 600 through a temp file, so a failed run never leaves half a file. No
# value reaches the screen, an argument, the shell history or a log; only the client id (not a secret) is printed,
# because it goes into wrangler.toml as BOT_ACCESS_CLIENT_ID.
set -euo pipefail
set +x
umask 077
DIR="${HOME}/.config/callbridge-bot"
OUT=${1:-"$DIR/callbridge-bot.env"}
TOKEN_FILE=${BOT_TOKEN_FILE:-"$DIR/bot-token"}
URL=${CALLBRIDGE_URL:-https://callbridge.knoppsmart.com}

ask() {
  printf 'Plak %s en druk op Enter: ' "$1" >&2
  local v
  if [[ -t 0 ]]; then IFS= read -rs v; printf '\n' >&2; else IFS= read -r v || true; fi
  printf '%s' "${v%$'\r'}"
}

[[ -r "$TOKEN_FILE" ]] || { echo "STOP: $TOKEN_FILE ontbreekt; maak eerst het bot-token (zie docs/orca-automation-samenvatten.md)." >&2; exit 2; }
token=$(<"$TOKEN_FILE")
((${#token} >= 32)) || { unset token; echo "STOP: het bot-token in $TOKEN_FILE is korter dan 32 tekens." >&2; exit 2; }

id=$(ask CF_ACCESS_CLIENT_ID)
[[ "$id" =~ ^[0-9a-f]{32}\.access$ ]] || { unset token id; echo "STOP: dat is geen client-id van een service token (32 hex-tekens plus .access); er is niets geschreven." >&2; exit 3; }
secret=$(ask CF_ACCESS_CLIENT_SECRET)
if ((${#secret} < 32)) || [[ "$secret" =~ [[:space:]] ]]; then unset token secret; echo "STOP: het client secret is te kort of bevat spaties; er is niets geschreven." >&2; exit 3; fi

mkdir -p "$(dirname "$OUT")"
tmp=$(mktemp "$(dirname "$OUT")/.callbridge-bot.env.XXXXXX")
trap 'rm -f "$tmp"' EXIT
printf 'CALLBRIDGE_URL=%s\nCALLBRIDGE_BOT_TOKEN=%s\nCF_ACCESS_CLIENT_ID=%s\nCF_ACCESS_CLIENT_SECRET=%s\n' "$URL" "$token" "$id" "$secret" > "$tmp"
unset token secret
chmod 600 "$tmp"
mv "$tmp" "$OUT"
trap - EXIT
echo "Geschreven: $OUT (modus 600). Zet in worker/wrangler.toml: BOT_ACCESS_CLIENT_ID = \"$id\""
