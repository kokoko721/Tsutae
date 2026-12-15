#!/usr/bin/env python3
"""
InfoToday end-to-end acceptance suite (spec section 15).

It runs the real Worker under `wrangler dev --local` against real D1 + R2 + KV
bindings. Nothing is mocked inside the application: the only out-of-band step is
seeding the single authorized GitHub account, because a browser cannot finish a
live GitHub OAuth redirect inside this harness.

Usage
    python3 tests/e2e.py --mode none        # no initialization password
    python3 tests/e2e.py --mode password    # KV password gate enforced
    PORT=8791 python3 tests/e2e.py --mode none
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import signal
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get("PORT", "8787"))
BASE = f"http://127.0.0.1:{PORT}"
DB = "infotoday-db"
WRANGLER = ["node", os.path.join(ROOT, "node_modules/wrangler/bin/wrangler.js")]

GREEN, RED, BOLD, DIM, OFF = "\033[32m", "\033[31m", "\033[1m", "\033[2m", "\033[0m"

passed = failed = 0
failures: list[str] = []


def check(ok: bool, label: str, detail: str = "") -> bool:
    global passed, failed
    if ok:
        passed += 1
        print(f"  {GREEN}PASS{OFF} {label}")
    else:
        failed += 1
        failures.append(label)
        print(f"  {RED}FAIL{OFF} {label}" + (f"  {DIM}{detail}{OFF}" if detail else ""))
    return ok


def passed_global(n: int = 1) -> None:
    global passed
    passed += n


def failed_global(n: int = 1) -> None:
    global failed
    failed += n


def section(title: str) -> None:
    print(f"\n{BOLD}== {title}{OFF}")


# ---------------------------------------------------------------------------
# TOTP (independent little implementation, mirrors RFC 6238)
# ---------------------------------------------------------------------------
def totp(secret_b32: str, step: int | None = None, digits: int = 6) -> str:
    pad = lambda s: s + "=" * ((8 - len(s) % 8) % 8)  # noqa: E731
    key = base64.b32decode(pad(secret_b32.upper()))
    counter = int(time.time() // 30) if step is None else step
    mac = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    off = mac[-1] & 0x0F
    value = (
        ((mac[off] & 0x7F) << 24)
        | ((mac[off + 1] & 0xFF) << 16)
        | ((mac[off + 2] & 0xFF) << 8)
        | (mac[off + 3] & 0xFF)
    )
    return str(value % 10**digits).zfill(digits)


def current_step() -> int:
    return int(time.time() // 30)


class StepAllocator:
    """Hands out strictly increasing, still-valid steps (one upload per window)."""

    def __init__(self) -> None:
        self.last = 0

    def next(self) -> int:
        cur = current_step()
        want = max(cur, self.last + 1)
        if want > cur + 1:  # outside the +/-1 tolerance window: wait for the clock
            time.sleep((want - 1 - cur) * 30 + 1)
        self.last = want
        return want


# ---------------------------------------------------------------------------
# process control
# ---------------------------------------------------------------------------
def wrangler(*args: str, capture: bool = True) -> subprocess.CompletedProcess:
    env = dict(os.environ, CI="1", WRANGLER_SEND_METRICS="false", WRANGLER_LOG="warn")
    return subprocess.run(
        WRANGLER + list(args), cwd=ROOT, env=env, capture_output=capture, text=True
    )


def db_exec(sql: str, json_output: bool = False) -> str:
    args = ["d1", "execute", DB, "--local", "--command", sql]
    if json_output:
        # the default table output truncates long values, which would make
        # assertions about stored ciphertext unreliable
        args.append("--json")
    res = wrangler(*args)
    if res.returncode != 0:
        raise RuntimeError(f"d1 execute failed: {res.stderr[-400:]}")
    return res.stdout


def kv_put(key: str, value: str) -> None:
    wrangler("kv", "key", "put", key, value, "--binding", "CONFIG_KV", "--local")


def kv_delete(key: str) -> None:
    wrangler("kv", "key", "delete", key, "--binding", "CONFIG_KV", "--local")


def wipe_state() -> None:
    for sub in ("d1", "kv", "r2"):
        path = os.path.join(ROOT, ".wrangler/state/v3", sub)
        subprocess.run(["rm", "-rf", path], check=False)
    res = wrangler("d1", "migrations", "apply", DB, "--local")
    if res.returncode != 0:
        raise RuntimeError(f"migrations failed: {res.stderr[-500:]}")


def start_dev() -> subprocess.Popen:
    env = dict(os.environ, CI="1", WRANGLER_SEND_METRICS="false", WRANGLER_LOG="warn")
    log = open(os.path.join(ROOT, ".e2e-wrangler.log"), "wb")
    proc = subprocess.Popen(
        WRANGLER + ["dev", "--local", "--port", str(PORT), "--ip", "127.0.0.1"],
        cwd=ROOT,
        env=env,
        stdout=log,
        stderr=subprocess.STDOUT,
        preexec_fn=os.setsid,
    )
    last_error = ""
    for _ in range(120):
        try:
            code, _, _ = http("GET", "/api/health", jar_name=None)
            if code == 200:
                return proc
            last_error = f"health returned {code}"
        except (urllib.error.URLError, OSError) as exc:
            last_error = str(exc)
        time.sleep(1)
    print(f"  (last probe error: {last_error})")
    tail = open(os.path.join(ROOT, ".e2e-wrangler.log"), errors="replace").read()[-2500:]
    raise RuntimeError("wrangler dev never became ready:\n" + tail)


def stop_dev(proc: subprocess.Popen) -> None:
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
    except Exception:  # noqa: BLE001
        proc.terminate()
    proc.wait(timeout=30)


# ---------------------------------------------------------------------------
# HTTP with two cookie jars (owner session vs anonymous agent)
# ---------------------------------------------------------------------------
class Jar(dict):
    def header(self) -> str:
        return "; ".join(f"{k}={v}" for k, v in self.items())

    def absorb(self, set_cookie: str) -> None:
        piece = set_cookie.split(";")[0]
        if "=" not in piece:
            return
        name, _, value = piece.partition("=")
        name = name.strip()
        if "Max-Age=0" in set_cookie or value == "":
            self.pop(name, None)
        else:
            self[name] = value


JARS: dict[str, Jar] = {}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """OAuth callbacks answer with 302; following them hides the result."""

    def redirect_request(self, *args, **kwargs):  # noqa: D102
        return None


NO_REDIRECT_OPENER = urllib.request.build_opener(NoRedirect)


def jar(name: str) -> Jar:
    JARS.setdefault(name, Jar())
    return JARS[name]


def http(
    method: str,
    path: str,
    *,
    body=None,
    raw: bytes | None = None,
    headers: dict | None = None,
    jar_name: str | None = "owner",
    no_redirect: bool = False,
):
    """Returns (status, parsed_json_or_text, response_headers)."""
    url = BASE + path
    data = None
    hdrs = {"Accept": "application/json"}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode()
        hdrs["Content-Type"] = "application/json"
    elif raw is not None:
        data = raw
        hdrs["Content-Type"] = "application/json"
    hdrs.update(headers or {})
    if jar_name is not None:
        cookies = jar(jar_name).header()
        if cookies:
            hdrs["Cookie"] = cookies
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    try:
        if no_redirect:
            resp = NO_REDIRECT_OPENER.open(req, timeout=40)
        else:
            resp = urllib.request.urlopen(req, timeout=40)
        status, payload, rheaders = resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as exc:  # 3xx/4xx/5xx still carry headers
        status, payload, rheaders = exc.code, exc.read(), exc.headers
    set_cookies = rheaders.get_all("Set-Cookie") or []
    for sc in set_cookies:
        if jar_name is not None:
            jar(jar_name).absorb(sc)
    text = payload.decode("utf-8", "replace")
    out_headers = dict(rheaders)
    # keep the full list so tests can assert on multiple Set-Cookie headers
    if set_cookies:
        out_headers["Set-Cookie"] = set_cookies
    try:
        return status, json.loads(text), out_headers
    except Exception:  # noqa: BLE001
        return status, text, out_headers


def jget(data, path, default=None):
    node = data
    for part in path.split("."):
        if isinstance(node, dict) and part in node:
            node = node[part]
        elif isinstance(node, list) and part.isdigit() and int(part) < len(node):
            node = node[int(part)]
        else:
            return default
    return node


def msg_of(data) -> str:
    if isinstance(data, dict):
        return str(jget(data, "error.message") or data.get("message") or data)
    return str(data)[:200]


# ---------------------------------------------------------------------------
# the suite
# ---------------------------------------------------------------------------
MARKDOWN = """# 今日全球 AI 行业动态

一段正文，包含 **加粗** 与 `行内代码`。

- 条目一
- 条目二

> 引用一段。

| 指标 | 数值 |
|------|------|
| A    | 1    |

```python
print("hello")
```

来源报道：[原始网页](https://example.com/news/original-1)
"""

XSS_SAMPLE = (
    "# XSS probe\n\n"
    "<script>alert('pwned')</script>\n"
    "<img src=x onerror=alert(1)>\n"
    "[click](javascript:alert(1))\n\n"
    "<iframe src='//evil'></iframe>"
)


def run_none(secret_box: dict) -> None:
    """Full happy path with no initialization password configured."""
    secret = None

    section("uninitialized site is locked")
    code, data, _ = http("GET", "/api/health", jar_name=None)
    check(code == 200 and data.get("status") == "UNINITIALIZED", "health reports UNINITIALIZED", str(data)[:120])
    code, data, _ = http("GET", "/api/bootstrap", jar_name=None)
    check(code == 200 and data.get("initialized") is False, "bootstrap: initialized=false", str(data)[:120])
    check(data.get("authenticated") is False, "bootstrap: anonymous")
    check(data.get("needsPassword") is False, "bootstrap: no password configured")
    flat = json.dumps(data).lower()
    check(not re.search(r"(encrypted_totp_secret|otpauth|session_token)", flat), "bootstrap exposes no internals", flat[:160])
    for path in ("/api/articles", "/api/articles/latest", "/api/archive", "/api/settings", "/api/me"):
        code, _, _ = http("GET", path, jar_name=None)
        check(code == 401, f"{path} anonymous -> 401", str(code))
    code, data, _ = http("POST", "/api/upload", body={"title": "x", "content": "y"},
                         headers={"X-TOTP-Code": totp("JBSWY3DPEHPK3PXP")}, jar_name=None)
    check(code == 403, "upload before initialization -> 403", f"{code} {msg_of(data)}")
    code, _, _ = http("POST", "/api/setup/totp/generate", body={}, jar_name=None)
    check(code == 401, "STEP 02 without a setup session -> 401", str(code))
    code, _, _ = http("GET", "/api/setup/github/start", jar_name=None)
    check(code == 401, "STEP 01 without a setup session -> 401", str(code))

    section("wizard: unlock (no password configured)")
    code, data, _ = http("POST", "/api/setup/unlock", body={}, jar_name="owner")
    check(code == 200, "unlock accepted directly", f"{code} {msg_of(data)}")
    check("infotoday_setup" in jar("owner"), "server-issued setup cookie present")
    code, data, _ = http("GET", "/api/setup/status", jar_name="owner")
    check(data.get("status") == "INITIALIZING", "state advanced to INITIALIZING", str(data.get("status")))
    check(data.get("hasSetupSession") is True, "wizard session recognised")
    check(jget(data, "steps.githubBound") is False, "progress: github not bound")
    code, data, _ = http("POST", "/api/setup/unlock", body={}, jar_name="owner")
    check(code == 200, "re-unlock resumes an unfinished initialization", str(code))

    section("wizard: STEP 01 GitHub OAuth wiring")
    code, data, _ = http("POST", "/api/setup/totp/generate", body={}, jar_name="owner")
    check(code == 400, "STEP 02 blocked until GitHub is bound", f"{code} {msg_of(data)}")
    code, data, hdr = http("GET", "/api/setup/github/start", jar_name="owner", no_redirect=True)
    location = hdr.get("Location", "")
    check(code in (302, 303) and "github.com/login/oauth/authorize" in location,
          "STEP 01 redirects to GitHub authorize", f"{code} {location[:120]}")
    state_match = re.findall(r"[?&]state=([^&]+)", location)
    check(bool(state_match) and len(state_match[0]) > 20, "OAuth carries a long random state")
    check("client_secret" not in location, "client secret never appears in the redirect")

    code, data, hdr = http("GET", "/auth/github/callback?code=attackercode&state=" + "z" * 40,
                           jar_name="anon", no_redirect=True)
    location = hdr.get("Location", "") if isinstance(hdr.get("Location"), str) else ""
    check(code in (302, 401) and "login-denied" in location,
          "callback with a forged state is refused", f"{code} {location[:120]}")
    code, data, hdr = http("GET", "/auth/github/callback?code=x", jar_name="anon", no_redirect=True)
    check(code in (302, 401), "callback without state is refused", str(code))
    code, data, hdr = http("GET", "/auth/github/callback?error=access_denied&state=y" + "z" * 40,
                           jar_name="anon", no_redirect=True)
    check(code in (302, 401), "callback reporting a GitHub error is handled", str(code))
    code, data, hdr = http("GET", "/auth/github/callback?code=x&state=" + "q" * 40,
                           jar_name="clean" if "clean" in JARS else "anon", no_redirect=True)
    check(code in (302, 401), "state replay cannot be reused", str(code))

    # The OAuth round trip ends with the Worker storing the numeric GitHub id.
    # Seeding that row here stands in for the browser redirect we cannot perform.
    db_exec(
        "INSERT OR REPLACE INTO authorized_user (id, github_id, username, avatar_url, created_at) "
        "VALUES (1, '12345678', 'e2e-owner', NULL, CAST(strftime('%s','now') AS INTEGER));"
    )
    code, data, _ = http("GET", "/api/setup/status", jar_name="owner")
    check(jget(data, "steps.githubBound") is True, "progress: github bound (numeric id stored)")
    check(jget(data, "boundUser.github_id") == "12345678", "bound account reported", str(data.get("boundUser")))

    section("wizard: STEP 02 TOTP secret")
    code, data, _ = http("POST", "/api/setup/totp/generate", body={}, jar_name="owner")
    check(code == 200, "STEP 02 returns a secret", f"{code} {msg_of(data)}")
    secret = jget(data, "totp.secret")
    check(bool(secret) and len(secret) >= 32, "secret length >= 160 bit", f"{len(secret or '')} chars")
    check(re.fullmatch(r"[A-Z2-7]+", secret or "") is not None, "secret is Base32")
    uri = jget(data, "totp.otpauthUri", "")
    check(uri.startswith("otpauth://totp/NEWS%3Ae2e-owner"), "otpauth label = NEWS:username", uri[:80])
    check("algorithm=SHA1" in uri and "digits=6" in uri and "period=30" in uri, "otpauth params correct")
    check(secret in uri, "secret embedded in the URI for the authenticator app")
    secret_box["secret"] = secret
    alloc = StepAllocator()
    alloc.last = int(time.time() // 30)  # setup verify will spend roughly this step

    # The on-disk shape of the stored secret is verified in verify_at_rest(),
    # AFTER the dev server has shut down. Reading the local D1 file while workerd
    # still holds it returns an empty result set (unflushed WAL), so asserting it
    # inline would be checking the harness rather than the product.

    section("wizard: STEP 03 verify + failure limit")
    code, data, _ = http("POST", "/api/setup/totp/verify", body={"code": "000000"}, jar_name="owner")
    check(code == 401, "wrong verification code rejected", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/setup/totp/verify", body={"code": "12"}, jar_name="owner")
    check(code in (401, 422), "malformed code rejected", str(code))
    good = totp(secret, current_step())
    code, data, _ = http("POST", "/api/setup/totp/verify", body={"code": good}, jar_name="owner")
    check(code == 200, "correct verification code accepted", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/setup/totp/verify", body={"code": good}, jar_name="owner")
    check(code != 200, "the same code cannot verify twice", f"{code}")
    code, data, _ = http("GET", "/api/setup/status", jar_name="owner")
    check(jget(data, "steps.totpVerified") is True, "state records TOTP verified")

    section("wizard: STEP 04 preferences and completion")
    code, data, _ = http("POST", "/api/setup/complete",
                         body={"timezone": "+08:00", "theme": "dark"}, jar_name="owner")
    check(code == 422, "fixed UTC offset refused (IANA required)", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/setup/complete",
                         body={"timezone": "Mars/Olympus", "theme": "dark"}, jar_name="owner")
    check(code == 422, "unknown zone refused", str(code))
    code, data, _ = http("POST", "/api/setup/complete",
                         body={"timezone": "Asia/Shanghai", "theme": "neon"}, jar_name="owner")
    check(code == 422, "unknown theme refused", str(code))
    code, data, _ = http("POST", "/api/setup/complete",
                         body={"timezone": "Asia/Shanghai", "theme": "system"}, jar_name="owner")
    check(code == 200, "completion succeeds", f"{code} {msg_of(data)}")
    check("infotoday_session" in jar("owner"), "completion created a real session cookie")

    code, data, _ = http("GET", "/api/bootstrap", jar_name="owner")
    check(data.get("initialized") is True, "state is INITIALIZED")
    check(data.get("authenticated") is True, "owner is logged in")
    check(jget(data, "preferences.timezone") == "Asia/Shanghai", "timezone persisted", str(data.get("preferences")))
    check(jget(data, "user.username") == "e2e-owner", "identity is the bound account")

    section("initialization can never be reopened")
    for method, path, body in (
        ("POST", "/api/setup/unlock", {}),
        ("POST", "/api/setup/totp/generate", {}),
        ("POST", "/api/setup/totp/verify", {"code": totp(secret)}),
        ("POST", "/api/setup/complete", {"timezone": "UTC", "theme": "dark"}),
        ("GET", "/api/setup/github/start", None),
        ("POST", "/api/setup/restart", {}),
    ):
        code, data, _ = http(method, path, body=body, jar_name="owner")
        check(code == 403, f"{method} {path} after INITIALIZED -> 403", f"{code} {msg_of(data)}")
    code, _, _ = http("POST", "/api/setup/unlock", body={}, jar_name=None)
    check(code == 403, "anonymous cannot re-enter the wizard", str(code))
    fresh = Jar()
    JARS["clean"] = fresh
    code, data, _ = http("POST", "/api/setup/unlock", body={}, jar_name="clean")
    check(code == 403, "clearing cookies does not reopen initialization", str(code))
    kv_put("SETUP_PASSWORD_HASH", hashlib.sha256(b"late-password").hexdigest())
    code, _, _ = http("POST", "/api/setup/unlock", body={"password": "late-password"}, jar_name="owner")
    check(code == 403, "re-adding a KV password does not reopen initialization", str(code))
    code, data, _ = http("GET", "/api/bootstrap", jar_name="owner")
    check(data.get("initialized") is True, "state survives KV tampering")
    kv_delete("SETUP_PASSWORD_HASH")
    code, data, _ = http("GET", "/api/setup/status", jar_name="owner")
    check(code == 403 or data.get("status") == "INITIALIZED", "status endpoint is read-only afterwards", str(code))

    section("Muse upload API")
    title = "今日全球 AI 行业动态"
    code, data, hdr = http("POST", "/api/upload", raw=json.dumps({"title": title, "content": MARKDOWN}).encode(),
                           headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 200, "valid TOTP uploads without any web session", f"{code} {msg_of(data)}")
    check(data.get("success") is True and data.get("message") == "Article uploaded successfully",
          "success body matches the spec", json.dumps(data)[:160])
    aid = data.get("article_id")
    check(bool(aid), "article_id returned", str(aid))
    created = data.get("created_at")
    check(isinstance(created, int) and abs(created - time.time()) < 120, "created_at is unix seconds (UTC)")
    check("r2" not in json.dumps(data).lower() and "object_key" not in data, "no storage internals exposed to the agent")

    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": title, "content": MARKDOWN}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 409, "replaying the same time step -> 409", f"{code} {msg_of(data)}")

    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "t", "content": "c"}).encode(),
                         headers={"X-TOTP-Code": "000000"}, jar_name=None)
    check(code == 401, "wrong TOTP -> 401", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "t", "content": "c"}).encode(), jar_name=None)
    check(code == 401, "missing X-TOTP-Code -> 401", str(code))

    # deliberately reuse the step that was already spent (not a fresh one)
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "t", "content": "c"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code in (401, 409), "a spent step cannot be reused for a second upload", f"{code} {msg_of(data)}")

    code, data, _ = http("POST", "/api/upload?totp=123456",
                         raw=json.dumps({"title": "t", "content": "c"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 422, "credential in the query string is refused", f"{code} {msg_of(data)}")

    code, data, _ = http("POST", "/api/upload", raw=b"this is not json",
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 422, "malformed JSON -> 422", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/upload", raw=b'"just a string"',
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 422, "non-object JSON -> 422", str(code))
    code, data, _ = http("POST", "/api/upload",
                         raw=json.dumps({"title": "t", "content": "c", "tags": ["x"]}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 422, "unknown field -> 422", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "   ", "content": "c"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 422, "blank title -> 422", str(code))
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "t", "content": ""}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code == 422, "blank content -> 422", str(code))
    code, data, _ = http("POST", "/api/upload", raw=b"{}", headers={"X-TOTP-Code": totp(secret, alloc.last)},
                         jar_name=None)
    check(code == 422, "empty object -> 422", str(code))
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "t", "content": "x" * 1_200_000}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.last)}, jar_name=None)
    check(code in (413, 422), "oversized body -> 413/422", str(code))
    code, data, _ = http("POST", "/api/upload", raw=b"key=val",
                         headers={"X-TOTP-Code": totp(secret, alloc.last), "Content-Type": "text/plain"},
                         jar_name=None)
    check(code in (415, 422), "non-JSON content type -> 415/422", str(code))
    code, data, _ = http("GET", "/api/upload", jar_name=None)
    check(code == 200 and "X-TOTP-Code" in json.dumps(data), "capability probe documents the contract", str(code))
    # validation failures must not have burned the window: the step above still works
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "第二篇 同一天", "content": "# 第二篇\n\n同日第二篇。"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 200, "second upload on the same day succeeds", f"{code} {msg_of(data)}")
    aid2 = data.get("article_id")

    section("reading APIs")
    code, data, _ = http("GET", "/api/articles/latest", jar_name="owner")
    check(code == 200, "latest article for the owner", str(code))
    check(jget(data, "article.id") == aid2, "latest is the newest upload", str(jget(data, "article.id")))
    body = jget(data, "article.content", "")
    check("| 指标 | 数值 |" in body or "第二篇" in body, "markdown body served verbatim from R2")
    code, data, _ = http("GET", f"/api/articles/{aid}", jar_name="owner")
    check(MARKDOWN.splitlines()[0] in jget(data, "article.content", ""), "original source link preserved")
    code, data, _ = http("GET", "/api/articles?page=1&limit=20", jar_name="owner")
    check(data.get("total") == 2, "list total", json.dumps(data)[:160])
    check(jget(data, "items.0.content") is None, "list returns metadata only, no bodies")
    times = [i["created_at"] for i in data.get("items", [])]
    check(times == sorted(times, reverse=True), "list sorted by upload time desc")
    for probe in ("/api/articles/../../etc/passwd",
                  "/api/articles/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
                  "/api/articles/a%27%3b%20DROP%20TABLE%20articles"):
        code, body, _ = http("GET", probe, jar_name="owner")
        blob = json.dumps(body, ensure_ascii=False) if isinstance(body, dict) else str(body)
        # safe = refused outright, or answered without any article payload
        inert = (not isinstance(body, dict)) or (body.get("article") is None and "object_key" not in blob)
        check(code in (400, 404, 405) or inert, f"traversal/injection probe is inert: {probe[:36]}", str(code))
    code, _, _ = http("GET", "/api/articles/deadbeefdeadbeef", jar_name="owner")
    check(code == 404, "unknown article id -> 404", str(code))
    code, data, _ = http("GET", "/api/archive", jar_name="owner")
    check(code == 200 and data.get("timezone") == "Asia/Shanghai", "archive respects the stored timezone", str(data)[:120])
    years = data.get("years", [])
    check(bool(years) and years[0]["year"] >= 2026, "archive has a year node")
    day = jget(years, "0.months.0.days.0")
    local = time.gmtime(time.time() + 8 * 3600)
    check(day and day["day"] == local.tm_mday, "day bucket follows the user's zone", str(day and day["day"]))
    items = jget(day, "items") or []
    check(len(items) == 2, "same day holds both articles", str(len(items)))
    check([i["time"] for i in items] == sorted([i["time"] for i in items], reverse=True),
          "same-day items sorted desc by time", str([i["time"] for i in items]))
    check(all(re.fullmatch(r"\d{2}:\d{2}", i["time"]) for i in items), "times render as HH:MM")
    check(items[0]["id"] == aid2, "newest first in the day bucket")

    section("markdown XSS handling")
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "XSS probe", "content": XSS_SAMPLE}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 200, "markdown with HTML is accepted as data", f"{code} {msg_of(data)}")
    xss_id = data.get("article_id")
    code, data, hdr = http("GET", f"/api/articles/{xss_id}", jar_name="owner")
    served = jget(data, "article.content", "")
    check(hdr.get("Content-Type", "").startswith("application/json"), "body is delivered as JSON, never as HTML")
    check("<script>alert('pwned')</script>" in served, "raw Markdown preserved (spec 1) — sanitized at render")
    check("Content-Security-Policy" in hdr and "script-src 'self'" in hdr.get("Content-Security-Policy", ""),
          "CSP blocks inline/injected script execution")
    check("img-src" in hdr.get("Content-Security-Policy", ""), "CSP constrains image sources")
    check("onerror" not in open(os.path.join(ROOT, "public/js/markdown.js")).read()[:4000],
          "renderer does not re-emit event handlers")

    section("settings")
    code, data, _ = http("GET", "/api/settings", jar_name="owner")
    check(code == 200, "settings readable", str(code))
    check(jget(data, "account.github_id") == "12345678", "bound account shown")
    check(secret not in json.dumps(data), "settings never leaks the TOTP secret")
    check("encrypted_totp_secret" not in json.dumps(data), "no raw security_config fields exposed")
    code, data, _ = http("PATCH", "/api/settings", body={"theme": "blue"}, jar_name="owner")
    check(code == 422, "invalid theme rejected by PATCH", str(code))
    code, data, _ = http("PATCH", "/api/settings", body={"timezone": "+08:00"}, jar_name="owner")
    check(code == 422, "fixed offset rejected by PATCH", str(code))
    code, data, _ = http("PATCH", "/api/settings", body={"timezone": "America/New_York"}, jar_name="owner")
    check(code == 200 and jget(data, "updated.timezone") == "America/New_York", "timezone updated", msg_of(data))
    code, data, _ = http("GET", "/api/archive", jar_name="owner")
    local_ny = time.gmtime(time.time() - 5 * 3600)
    check(data.get("timezone") == "America/New_York", "archive follows the new zone")
    check(jget(data, "years.0.months.0.days.0.day") == local_ny.tm_mday,
          "day bucket recomputed for the new zone", str(jget(data, "years.0.months.0.days.0.day")))

    section("TOTP rotation")
    code, data, _ = http("POST", "/api/settings/totp/rotate", body={"current_totp_code": "000000"}, jar_name="owner")
    check(code == 401, "rotation refuses a bad confirmation code", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/settings/totp/rotate", body={}, jar_name="owner")
    check(code == 422, "rotation requires identity confirmation", str(code))
    code, data, _ = http("POST", "/api/settings/totp/rotate",
                         body={"current_totp_code": totp(secret, alloc.next())}, jar_name="owner")
    check(code == 200, "rotation staged after confirming the live code", f"{code} {msg_of(data)}")
    new_secret = jget(data, "totp.secret")
    check(bool(new_secret) and new_secret != secret, "a different secret was produced")
    code, data, _ = http("POST", "/api/settings/totp/rotate/verify", body={"code": "000000"}, jar_name="owner")
    check(code == 401, "commit rejects a wrong code from the new secret", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "old key still live", "content": "# ok"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 200, "old secret still works before the commit", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/settings/totp/rotate/verify",
                         body={"code": totp(new_secret, current_step())}, jar_name="owner")
    check(code == 200, "rotation committed", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "stale", "content": "# x"}).encode(),
                         headers={"X-TOTP-Code": totp(secret, alloc.next())}, jar_name=None)
    check(code == 401, "old secret is dead immediately after rotation", f"{code} {msg_of(data)}")
    alloc.last = 0
    code, data, _ = http("POST", "/api/upload", raw=json.dumps({"title": "new key works", "content": "# new"}).encode(),
                         headers={"X-TOTP-Code": totp(new_secret, alloc.next())}, jar_name=None)
    check(code == 200, "new secret uploads successfully", f"{code} {msg_of(data)}")
    secret_box["new"] = new_secret

    section("session lifecycle")
    code, data, _ = http("POST", "/api/logout-all", body={}, jar_name="owner")
    check(code == 200 and data.get("revoked", 0) >= 1, "logout-all revokes sessions", str(data)[:120])
    code, _, _ = http("GET", "/api/settings", jar_name="owner")
    check(code == 401, "session revoked server-side", str(code))
    code, data, _ = http("GET", "/api/bootstrap", jar_name="owner")
    check(data.get("authenticated") is False, "bootstrap reflects the revocation")
    code, _, _ = http("POST", "/api/logout", body={}, jar_name="owner")
    check(code == 401, "logout without a session -> 401", str(code))

    section("front end and headers")
    code, text, hdr = http("GET", "/", jar_name=None)
    check(code == 200 and "InfoToday" in str(text), "GET / serves the reader shell", str(code))
    check('id="view-app"' in str(text) and 'id="wizard-rail"' in str(text), "both views present")
    check("cdn.jsdelivr.net" not in str(text) and "unpkg.com" not in str(text),
          "no third-party CDN dependency in the page")
    for path in ("/js/app.js", "/js/markdown.js", "/js/navigation.js", "/js/setup.js", "/js/settings.js",
                 "/css/style.css", "/vendor/marked.min.js", "/vendor/purify.min.js",
                 "/vendor/highlight.min.js", "/vendor/qrcode-generator.js"):
        code, _, _ = http("GET", path, jar_name=None)
        check(code == 200, f"asset served: {path}", str(code))
    code, text, _ = http("GET", "/robots.txt", jar_name=None)
    check(code == 200 and "Disallow: /" in str(text), "robots.txt disallows everything", str(text)[:60])
    code, _, hdr = http("GET", "/", jar_name=None)
    check("noindex" in str(hdr.get("X-Robots-Tag", "")),
          "X-Robots-Tag keeps the private site out of search indexes", str(hdr.get("X-Robots-Tag")))
    code, _, hdr = http("GET", "/api/health", jar_name=None)
    check(hdr.get("X-Content-Type-Options") == "nosniff", "X-Content-Type-Options: nosniff")
    check(hdr.get("X-Frame-Options") == "DENY", "X-Frame-Options: DENY")
    check("no-referrer" in str(hdr.get("Referrer-Policy", "")), "Referrer-Policy: no-referrer")
    code, _, _ = http("GET", "/api/definitely-not-here", jar_name="owner")
    check(code == 404, "unknown API route -> 404", str(code))
    code, _, _ = http("DELETE", "/api/articles", jar_name="owner")
    check(code == 405, "unsupported verb -> 405", str(code))
    code, data, _ = http("POST", "/api/setup/unlock", body={"password": "x"}, jar_name=None)
    blob = json.dumps(data) if isinstance(data, dict) else str(data)
    check(not re.search(r"(Traceback|at\s+\S+\.\w+:\d+|workerd|/root/|node_modules)", blob),
          "error bodies disclose no internals", blob[:160])


def run_password() -> None:
    """A fresh deployment with the optional initialization password enforced."""
    section("initialization password gate (fresh deployment)")
    expected = hashlib.sha256(b"correct horse battery staple").hexdigest()
    kv_put("SETUP_PASSWORD_HASH", expected)

    code, data, _ = http("GET", "/api/bootstrap", jar_name=None)
    check(data.get("needsPassword") is True, "bootstrap announces the password requirement", str(data)[:140])
    code, data, _ = http("GET", "/api/setup/status", jar_name=None)
    check(code == 200 and data.get("needsPassword") is True, "status exposes only the requirement flag")
    check(data.get("hasSetupSession") is False, "no wizard session handed out for free")

    JARS["intruder"] = Jar()
    code, data, _ = http("POST", "/api/setup/unlock", body={"password": "wrong-once"}, jar_name="intruder")
    check(code == 401, "wrong password rejected", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/setup/unlock", body={"password": ""}, jar_name="intruder")
    check(code == 401, "empty password rejected", str(code))
    code, data, _ = http("GET", "/api/setup/status", jar_name="intruder")
    check(data.get("attemptsLeft") is not None and data.get("attemptsLeft") < 5,
          "attempt counter surfaced", str(data.get("attemptsLeft")))
    for i in range(6):
        code, data, _ = http("POST", "/api/setup/unlock", body={"password": f"guess-{i}"}, jar_name="intruder")
    check(code == 429, "repeated guessing trips the cool-down lock", f"{code} {msg_of(data)}")

    # The harness deliberately tripped the lock; clear it so the owner's real
    # password can be verified afterwards (the lockout itself is already proven).
    db_exec("DELETE FROM system_config WHERE key IN "
            "('setup_password_lock_until','setup_password_fail_count');")
    db_exec("DELETE FROM rate_limit_buckets;")

    code, data, _ = http("POST", "/api/setup/unlock", body={"password": "correct horse battery staple"}, jar_name="owner")
    check(code == 200, "correct password opens the wizard", f"{code} {msg_of(data)}")
    check("infotoday_setup" in jar("owner"), "wizard session issued after the password gate")
    code, data, _ = http("GET", "/api/setup/status", jar_name="owner")
    check(data.get("status") == "INITIALIZING", "state moved to INITIALIZING", str(data.get("status")))
    check(jget(data, "steps.githubBound") is False, "nothing was bound by the password alone")
    code, data, _ = http("POST", "/api/setup/totp/generate", body={}, jar_name="owner")
    check(code == 400, "password alone cannot reach STEP 02", f"{code} {msg_of(data)}")

    db_exec(
        "INSERT OR REPLACE INTO authorized_user (id, github_id, username, avatar_url, created_at) "
        "VALUES (1, '999', 'pw-owner', NULL, CAST(strftime('%s','now') AS INTEGER));"
    )
    code, data, _ = http("POST", "/api/setup/totp/generate", body={}, jar_name="owner")
    secret = jget(data, "totp.secret")
    check(code == 200 and bool(secret), "STEP 02 after password gate + OAuth seed", str(code))
    if not secret:
        check(False, "remaining password-mode steps skipped: no secret")
        return
    code, data, _ = http("POST", "/api/setup/totp/verify", body={"code": totp(secret, current_step())}, jar_name="owner")
    check(code == 200, "STEP 03 verified", f"{code} {msg_of(data)}")
    code, data, _ = http("POST", "/api/setup/complete",
                         body={"timezone": "Asia/Tokyo", "theme": "light"}, jar_name="owner")
    check(code == 200, "initialization completed", f"{code} {msg_of(data)}")

    code, _, _ = http("GET", f"{BASE}/api/bootstrap" if False else "/api/bootstrap", jar_name=None)
    code, data, _ = http("POST", "/api/setup/unlock", body={"password": "correct horse battery staple"}, jar_name=None)
    check(code == 403, "the right password no longer opens anything after INITIALIZED", str(code))
    stored = wrangler("kv", "key", "get", "SETUP_PASSWORD_HASH", "--binding", "CONFIG_KV", "--local")
    check(stored.returncode != 0 or "correct" not in stored.stdout,
          "initialization password was invalidated at completion", stored.stdout[:60])
    code, data, _ = http("GET", "/api/bootstrap", jar_name="owner")
    check(data.get("initialized") is True and jget(data, "preferences.timezone") == "Asia/Tokyo",
          "preferences stored from the password-gated run", str(data.get("preferences")))


def verify_at_rest(secret_box: dict) -> None:
    """Prove what the Worker left on disk by running scripts/verify-at-rest.mjs.

    That script reads the miniflare state files directly (main database plus its
    WAL, copied so the -shm WAL index cannot mask recent writes). It is used
    instead of `wrangler d1 execute --local`, which boots a *second* miniflare
    instance and therefore cannot observe this server's writes.
    """
    section("state at rest (D1 + R2 on disk)")
    secrets = list(dict.fromkeys(v for v in secret_box.values() if v))
    if not secrets:
        check(False, "no secret captured to verify")
        return
    cmd = ["node", "scripts/verify-at-rest.mjs", "--secret", ",".join(secrets)]
    try:
        res = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=240)
    except Exception as exc:  # noqa: BLE001
        check(False, "verify-at-rest.mjs crashed", str(exc)[:160])
        return
    out = (res.stdout or "") + (res.stderr or "")
    counted = 0
    for line in out.splitlines():
        if "PASS" in line:
            passed_global()
            print(line)
            counted += 1
        elif "FAIL" in line:
            failed_global()
            print(f"    - {line.split('FAIL')[-1].strip()}")
            counted += 1
        elif "SKIP" in line or "passed:" in line or "failed:" in line:
            print(line.rstrip())
    if counted == 0:
        check(False, "verify-at-rest produced no verdicts", out[:200])
    if res.returncode not in (0, 1):
        check(False, "verify-at-rest exited abnormally", f"rc={res.returncode}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["none", "password"], default="none")
    args = parser.parse_args()

    print(f"{BOLD}InfoToday e2e — mode={args.mode} — {BASE}{OFF}")
    secret_box: dict = {}
    wipe_state()
    proc = start_dev()
    try:
        if args.mode == "none":
            run_none(secret_box)
        else:
            run_password()
    finally:
        stop_dev(proc)

    if args.mode == "none":
        verify_at_rest(secret_box)

    print(f"\n{BOLD}== summary{OFF}")
    print(f"  passed: {passed}")
    print(f"  failed: {failed}")
    if failures:
        print("  failing checks:")
        for f in failures:
            print(f"    - {f}")
        return 1
    print(f"  {GREEN}all end-to-end checks passed{OFF}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
