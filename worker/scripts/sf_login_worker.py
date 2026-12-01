"""Gives the CallBridge-Worker its own Salesforce login and puts the refresh token in Cloudflare, never showing it.

Why not `sf org login web`: its callback listens on localhost:1717 of the machine where sf runs, and Kiran's browser is not
on this server. Why not the device flow: measured on 2026-12-01, Salesforce answers "device flow is not enabled for the
app" for client PlatformCLI. So this script does the same OAuth web-server flow as the sf CLI itself (client PlatformCLI,
redirect http://localhost:1717/OauthRedirect, PKCE S256, no client secret), but lets Kiran finish it anywhere:

  1. It prints a login URL. Kiran opens it on any device and logs in (password, MFA).
  2. Salesforce sends the browser to http://localhost:1717/OauthRedirect?code=...&state=... That page does not load
     (nothing listens there), which is expected. Kiran copies the address from the tab; an agent feeds it to this
     script's stdin (for example through a fifo). The code is single use, valid for minutes, and worthless without the
     PKCE verifier that only this process holds.
  3. The script checks the state, exchanges the code for tokens, checks that the login is the expected user, and only
     then starts `wrangler secret put SF_REFRESH_TOKEN` with the refresh token on its stdin.

The refresh token never reaches stdout, stderr, a file, an argument or the environment. Every login creates its own
grant, so Kiran's own sf CLI login is untouched and this one can be revoked on its own.

Environment: SF_INSTANCE_URL (default https://welisa.my.salesforce.com; https *.salesforce.com, or http://127.0.0.1:<port>
for tests only), EXPECTED_USER (default: ALLOWED_EMAIL from wrangler.toml), WRANGLER (command, default
"npx --no-install wrangler").
"""

import base64
import hashlib
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

CLIENT_ID = "PlatformCLI"
REDIRECT_URI = "http://localhost:1717/OauthRedirect"


def say(msg):
    sys.stderr.write(msg + "\n")
    sys.stderr.flush()


def stop(msg, code=1):
    say("STOP: " + msg + " Er is niets naar Cloudflare gestuurd.")
    sys.exit(code)


def instance_url():
    url = os.environ.get("SF_INSTANCE_URL", "https://welisa.my.salesforce.com").rstrip("/")
    if re.fullmatch(r"https://[a-z0-9.-]+\.salesforce\.com", url) or re.fullmatch(r"http://127\.0\.0\.1:\d+", url):
        return url
    stop("SF_INSTANCE_URL moet https://<naam>.salesforce.com zijn.")


def expected_user():
    if os.environ.get("EXPECTED_USER"):
        return os.environ["EXPECTED_USER"].strip().lower()
    try:
        with open("wrangler.toml", encoding="utf-8") as f:
            m = re.search(r'^ALLOWED_EMAIL = "([^"]+)"', f.read(), re.M)
            if m:
                return m.group(1).strip().lower()
    except OSError:
        pass
    stop("Onbekend welke gebruiker moet inloggen (EXPECTED_USER of ALLOWED_EMAIL in wrangler.toml).")


def post_form(url, fields):
    data = urllib.parse.urlencode(fields).encode()
    req = urllib.request.Request(url, data=data, headers={"content-type": "application/x-www-form-urlencoded", "accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except ValueError:
            return e.code, {}
    except (urllib.error.URLError, OSError):
        stop("Salesforce is niet bereikbaar.")


def get_json(url, token):
    req = urllib.request.Request(url, headers={"authorization": "Bearer " + token, "accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read() or b"{}")
    except (urllib.error.URLError, OSError, ValueError):
        stop("De identiteit van de login is niet op te halen.")


def main():
    base = instance_url()
    want = expected_user()
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(24)
    login = base + "/services/oauth2/authorize?" + urllib.parse.urlencode({
        "response_type": "code",
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT_URI,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "state": state,
        "prompt": "login",
    })
    say("== Salesforce-login voor de CallBridge-Worker")
    say("1. Open deze link op elk apparaat en log in als " + want + ":")
    say("")
    say(login)
    say("")
    say("2. Daarna toont de browser een pagina die niet laadt (localhost:1717). Dat hoort zo.")
    say("   Kopieer het hele adres uit de adresbalk en geef het aan dit script (één regel).")

    line = sys.stdin.readline().strip()
    if not line:
        stop("Geen adres ontvangen.")
    parts = urllib.parse.urlsplit(line)
    if (parts.scheme, parts.netloc, parts.path) != ("http", "localhost:1717", "/OauthRedirect"):
        stop("Dit is niet het adres van de login (verwacht http://localhost:1717/OauthRedirect?...).")
    q = urllib.parse.parse_qs(parts.query)
    if "error" in q:
        stop("Salesforce meldt: %s." % q.get("error", ["?"])[0][:60])
    if q.get("state", [""])[0] != state:
        stop("Het adres hoort niet bij deze login (state klopt niet). Start het script opnieuw.")
    code = q.get("code", [""])[0]
    if not code:
        stop("Het adres bevat geen code.")

    status, tok = post_form(base + "/services/oauth2/token", {
        "grant_type": "authorization_code",
        "code": code,
        "client_id": CLIENT_ID,
        "redirect_uri": REDIRECT_URI,
        "code_verifier": verifier,
    })
    if status != 200 or not tok.get("access_token"):
        stop("Salesforce weigert de code (%s). De code werkt maar een keer en een paar minuten; start opnieuw." % str(tok.get("error", status))[:60])
    refresh = tok.get("refresh_token") or ""
    if len(refresh) < 20:
        stop("Salesforce gaf geen refresh token mee.")
    ident_url = tok.get("id") or ""
    if not (re.match(r"https://[a-z0-9.-]+\.salesforce\.com/id/", ident_url) or ident_url.startswith(base + "/id/")):
        stop("Onverwacht identiteitsadres in het antwoord.")
    ident = get_json(ident_url, tok["access_token"])
    user = str(ident.get("username") or "").strip().lower()
    if user != want:
        stop("Ingelogd als een andere gebruiker dan " + want + ". Log in met dat account.")
    say("ingelogd als " + user)

    cmd = shlex.split(os.environ.get("WRANGLER", "npx --no-install wrangler")) + ["secret", "put", "SF_REFRESH_TOKEN"]
    env = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY", "CLOUDFLARE_EMAIL")}
    r = subprocess.run(cmd, input=refresh.encode(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=env)
    if r.returncode != 0:
        say("STOP: wrangler secret put mislukte (exit %d); is wrangler ingelogd? Het token is niet opgeslagen." % r.returncode)
        sys.exit(6)
    say("SF_REFRESH_TOKEN gezet in Cloudflare")


if __name__ == "__main__":
    main()
