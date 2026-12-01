#!/usr/bin/env bash
# Gives the CallBridge-Worker its own Salesforce login and puts the refresh token in Cloudflare, without ever showing it.
# The work is in sf_login_worker.py (see there for why this is not `sf org login web` or the device flow).
#
#   scripts/sf-login-worker.sh < <fifo>        from worker/, run by an agent
#
# Flow: the script prints a login URL (stderr). Kiran opens it on any device and logs in. The browser then shows a page
# that does not load (http://localhost:1717/OauthRedirect?code=...); Kiran copies that address, the agent writes it as
# one line to the script's stdin. The script checks the login and pipes the refresh token into
# `wrangler secret put SF_REFRESH_TOKEN`. Wrangler uses its OAuth login; CLOUDFLARE_API_TOKEN is ignored on purpose.
#
# Overrides for tests: WRANGLER (command), SF_INSTANCE_URL, EXPECTED_USER.
set -euo pipefail
set +x
cd "$(dirname "$0")/.."
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL
export WRANGLER=${WRANGLER:-"npx --no-install wrangler"}

python3 -I scripts/sf_login_worker.py

printf '\n== Controle (alleen namen)\n' >&2
$WRANGLER secret list --format json | python3 -I -c 'import json,sys; names=[s.get("name") for s in json.load(sys.stdin)]; ok="SF_REFRESH_TOKEN" in names; print("SF_REFRESH_TOKEN staat in Cloudflare" if ok else "SF_REFRESH_TOKEN ontbreekt"); sys.exit(0 if ok else 1)'
