"""Tests sf-login-worker.sh / sf_login_worker.py against a fake Salesforce on 127.0.0.1 and a fake wrangler.
Nothing reaches Salesforce or Cloudflare. Run: python3 -I worker/scripts/test_sf_login.py (exit 1 on a failure)."""

import base64
import hashlib
import http.server
import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = "5Aep861FAKE-refresh-token-must-never-show.0123456789"
USER = "kiran@example.test"
fails = 0


def check(name, cond):
    global fails
    print(("ok   " if cond else "FAIL ") + name)
    if not cond:
        fails += 1


class FakeSF(http.server.BaseHTTPRequestHandler):
    state = {}

    def log_message(self, *a):
        pass

    def reply(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        s = FakeSF.state
        form = urllib.parse.parse_qs(self.rfile.read(int(self.headers["content-length"])).decode())
        f = {k: v[0] for k, v in form.items()}
        s["token_form"] = f
        verifier_ok = base64.urlsafe_b64encode(hashlib.sha256(f.get("code_verifier", "").encode()).digest()).rstrip(b"=").decode() == s.get("challenge")
        if (self.path != "/services/oauth2/token" or f.get("grant_type") != "authorization_code" or f.get("client_id") != "PlatformCLI"
                or f.get("redirect_uri") != "http://localhost:1717/OauthRedirect" or f.get("code") != "CODE123" or "client_secret" in f or not verifier_ok):
            return self.reply(400, {"error": "invalid_grant", "error_description": "authentication failure"})
        base = "http://127.0.0.1:%d" % self.server.server_port
        self.reply(200, {"access_token": "AT-login", "refresh_token": TOKEN, "instance_url": base, "id": base + "/id/00D000000000001/005000000000001", "token_type": "Bearer"})

    def do_GET(self):
        if self.path.startswith("/id/") and self.headers.get("authorization") == "Bearer AT-login":
            return self.reply(200, {"username": FakeSF.state.get("username", USER)})
        self.reply(401, {"error": "bad"})


def run(case, tmp, port, wrangler, mangle):
    FakeSF.state = {"username": case.get("username", USER)}
    for f in os.listdir(os.path.join(tmp, "log")):
        os.remove(os.path.join(tmp, "log", f))
    env = dict(os.environ, SF_INSTANCE_URL="http://127.0.0.1:%d" % port, EXPECTED_USER=USER, WRANGLER=wrangler, CLOUDFLARE_API_TOKEN="should-be-ignored")
    p = subprocess.Popen([os.path.join(HERE, "sf-login-worker.sh")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
    out = b""
    url = None
    while url is None:
        line = p.stderr.readline()
        if not line:
            break
        out += line
        if line.startswith(b"http") and b"/services/oauth2/authorize?" in line:
            url = line.decode().strip()
    q = {k: v[0] for k, v in urllib.parse.parse_qs(urllib.parse.urlsplit(url).query).items()} if url else {}
    FakeSF.state["challenge"] = q.get("code_challenge")
    redirect = mangle("http://localhost:1717/OauthRedirect?" + urllib.parse.urlencode({"code": "CODE123", "state": q.get("state", "")}), q)
    o, e = p.communicate((redirect + "\n").encode(), timeout=60)
    return p.returncode, (out + o + e).decode(), q


def main():
    tmp = tempfile.mkdtemp()
    os.makedirs(os.path.join(tmp, "log"))
    wrangler = os.path.join(tmp, "wrangler")
    with open(wrangler, "w") as f:
        f.write("""#!/usr/bin/env bash
[[ -z "${CLOUDFLARE_API_TOKEN:-}" ]] || { echo "API token seen" >&2; exit 42; }
echo "$*" >> "%(log)s/wrangler"
case "$*" in
  "secret put "*) cat > "%(log)s/secret-$3" ;;
  "secret list"*) if [[ -f "%(log)s/secret-SF_REFRESH_TOKEN" ]]; then echo '[{"name":"SF_REFRESH_TOKEN","type":"secret_text"}]'; else echo '[]'; fi ;;
  *) exit 9 ;;
esac
""" % {"log": os.path.join(tmp, "log")})
    os.chmod(wrangler, stat.S_IRWXU)
    srv = http.server.HTTPServer(("127.0.0.1", 0), FakeSF)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_port
    secret = lambda: open(os.path.join(tmp, "log", "secret-SF_REFRESH_TOKEN")).read() if os.path.exists(os.path.join(tmp, "log", "secret-SF_REFRESH_TOKEN")) else None
    put_ran = lambda: os.path.exists(os.path.join(tmp, "log", "wrangler")) and "secret put" in open(os.path.join(tmp, "log", "wrangler")).read()

    code, out, q = run({}, tmp, port, wrangler, lambda u, q: u)
    check("login: exit 0", code == 0)
    check("login: the URL asks PlatformCLI, the CLI redirect and PKCE S256", q.get("client_id") == "PlatformCLI" and q.get("redirect_uri") == "http://localhost:1717/OauthRedirect" and q.get("code_challenge_method") == "S256")
    form = FakeSF.state.get("token_form", {})
    check("login: the exchange sends the PKCE verifier and no client secret", "code_verifier" in form and "client_secret" not in form)
    check("login: SF_REFRESH_TOKEN is exactly the refresh token", secret() == TOKEN)
    check("login: the token is not in the output", TOKEN not in out and "5Aep861" not in out)
    check("login: the token is not in the wrangler arguments", TOKEN not in open(os.path.join(tmp, "log", "wrangler")).read())
    check("login: wrangler ran without CLOUDFLARE_API_TOKEN", put_ran())
    check("login: the output names the user", "ingelogd als " + USER in out)

    for name, case, mangle in [
        ("a copied address from another login (state)", {}, lambda u, q: u.replace(q.get("state", "x"), "wrongstate")),
        ("Salesforce reports an error in the address", {}, lambda u, q: "http://localhost:1717/OauthRedirect?error=access_denied&state=" + q.get("state", "")),
        ("an address that is not the callback", {}, lambda u, q: u.replace("localhost:1717", "evil.test")),
        ("a code Salesforce refuses", {}, lambda u, q: u.replace("CODE123", "CODE999")),
        ("a login as another user", {"username": "someone.else@example.test"}, lambda u, q: u),
    ]:
        code, out, _ = run(case, tmp, port, wrangler, mangle)
        check("refused: " + name + " stops the script", code != 0 and "STOP:" in out)
        check("refused: " + name + " never starts wrangler secret put", not put_ran())
        check("refused: " + name + " shows no token", TOKEN not in out)
    srv.shutdown()
    print()
    if fails:
        print("%d failed" % fails)
        sys.exit(1)
    print("all sf-login tests passed")


if __name__ == "__main__":
    main()
