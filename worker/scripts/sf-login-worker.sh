#!/usr/bin/env bash
# Gives the CallBridge-Worker its own Salesforce login and puts the refresh token in Cloudflare, without ever showing it.
#
#   scripts/sf-login-worker.sh        (from worker/, on a machine with a browser for the Salesforce login)
#
# What happens:
#   1. A temporary, empty HOME, so the login gets its own grant (alias callbridge-worker) and Kiran's normal sf CLI login
#      (alias welisa) is not touched: the CLI keeps logins per user name under ~/.sfdx, not per alias.
#   2. `sf org login web` in that HOME: Kiran logs in in the browser (password, MFA). Client PlatformCLI, no secret.
#   3. The refresh token goes from `sf org auth show-sfdx-auth-url` through a pipe straight into
#      `wrangler secret put SF_REFRESH_TOKEN`. It is never printed, never in a file, never in an argument or variable
#      of this shell.
#   4. The temporary HOME is removed, also on an error or Ctrl-C.
# Wrangler runs with the real HOME and its OAuth login; CLOUDFLARE_API_TOKEN is ignored on purpose.
#
# Measured on 2026-12-01 (reports/2026-12-01-callbridge-sf-auth.md): the refresh_token grant with client PlatformCLI
# and no secret returns an access token and no new refresh token. Revoking this grant only stops the Worker.
#
# Overrides for tests: SF, WRANGLER (commands), SF_INSTANCE_URL.
set -euo pipefail
set +x

cd "$(dirname "$0")/.."
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CLOUDFLARE_EMAIL
SF=${SF:-sf}
WRANGLER=${WRANGLER:-"npx --no-install wrangler"}
INSTANCE=${SF_INSTANCE_URL:-https://welisa.my.salesforce.com}
ALIAS=callbridge-worker

printf '== Geheugen (sf is op deze server eerder gestopt door de bewaking)\n'
free -m 2>/dev/null | sed -n 1,2p || true

umask 077
T=$(mktemp -d)
cleanup() { rm -rf "$T"; }
trap cleanup EXIT INT TERM HUP

# Only sf sees the temporary HOME; the CLI's own key file lands there too (no OS keychain), so cleanup removes all.
sfx() { HOME="$T" SF_USE_GENERIC_UNIX_KEYCHAIN=true SF_DISABLE_TELEMETRY=true SF_AUTOUPDATE_DISABLE=true $SF "$@"; }

printf '\n== 1. Salesforce-login voor de Worker (%s, alias %s)\n' "$INSTANCE" "$ALIAS"
echo "Log in de browser in als Kiran. De bestaande sf-login op deze machine blijft onaangeroerd."
sfx org login web --instance-url "$INSTANCE" --alias "$ALIAS" >/dev/null
echo "ingelogd"

printf '\n== 2. Refresh token naar Cloudflare (stdin, niet zichtbaar)\n'
# Python reads the sf answer, checks it and only then starts `wrangler secret put` with the token on its stdin. So a bad
# or empty answer never overwrites a good secret, and the token never passes through this shell.
sfx org auth show-sfdx-auth-url --target-org "$ALIAS" --json 2>/dev/null \
  | WRANGLER_CMD="$WRANGLER" python3 -I -c '
import json, os, re, shlex, subprocess, sys
try:
    url = json.load(sys.stdin)["result"]["sfdxAuthUrl"]
except Exception:
    sys.stderr.write("Geen sfdxAuthUrl van de sf CLI ontvangen; er is niets naar Cloudflare gestuurd.\n"); sys.exit(2)
m = re.match(r"force://([^:]*):([^:]*):([^@]+)@", url)
if not m:
    sys.stderr.write("De sfdxAuthUrl heeft een onbekende vorm; er is niets naar Cloudflare gestuurd.\n"); sys.exit(3)
if m.group(1) != "PlatformCLI":
    sys.stderr.write("De login hoort niet bij client PlatformCLI; er is niets naar Cloudflare gestuurd.\n"); sys.exit(4)
token = m.group(3)
if len(token) < 20:
    sys.stderr.write("Het refresh token is te kort; er is niets naar Cloudflare gestuurd.\n"); sys.exit(5)
cmd = shlex.split(os.environ["WRANGLER_CMD"]) + ["secret", "put", "SF_REFRESH_TOKEN"]
r = subprocess.run(cmd, input=token.encode(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
if r.returncode != 0:
    sys.stderr.write("wrangler secret put mislukte (exit %d); is wrangler ingelogd?\n" % r.returncode); sys.exit(6)
'
echo "SF_REFRESH_TOKEN gezet"

printf '\n== 3. Controle (alleen namen)\n'
$WRANGLER secret list --format json | python3 -I -c 'import json,sys; names=[s.get("name") for s in json.load(sys.stdin)]; print("SF_REFRESH_TOKEN staat in Cloudflare" if "SF_REFRESH_TOKEN" in names else "SF_REFRESH_TOKEN ontbreekt"); sys.exit(0 if "SF_REFRESH_TOKEN" in names else 1)'

printf '\n== 4. Opruimen\n'
cleanup
trap - EXIT INT TERM HUP
echo "tijdelijke sf-opslag verwijderd; het token staat alleen nog in Cloudflare (en als grant in Salesforce)"
