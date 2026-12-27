"""Who may open the page. It's a shell on every machine, so there's no default: DUCKMUX_LOGIN
picks one of these.

password       a password of the page's own
oauth2-proxy   asks an oauth2-proxy about every request's login cookie
header         a reverse proxy logs you in and says who you are in a header
none           anyone who can reach the port
"""

import asyncio
import hashlib
import hmac
import html
import ipaddress
import logging
import os
import time
from collections import deque
from pathlib import Path

import aiohttp
from aiohttp import web

import config

log = logging.getLogger("duckmux")


class Unavailable(Exception):
    """The login couldn't be checked."""


class Login:
    async def user(self, request: web.Request) -> str:
        """Who sent the request, or "" if that's nobody who may."""
        raise NotImplementedError

    def refuse(self, request: web.Request) -> web.StreamResponse:
        """What someone without a login gets."""
        raise web.HTTPForbidden(text="login required")

    def renew(self, request: web.Request, response: web.StreamResponse) -> None:
        """Called with the first answer of every visit."""

    def add_routes(self, app: web.Application) -> None:
        pass


class NoLogin(Login):
    def __init__(self):
        log.warning("DUCKMUX_LOGIN=none: anyone who can reach this port gets a shell on every machine")

    async def user(self, request: web.Request) -> str:
        return "anyone"


def users() -> frozenset[str]:
    found = frozenset(u.lower() for u in config.words("USERS"))
    if not found:
        config.problems.append("DUCKMUX_USERS is empty: name who may log in (email addresses or user names, comma-separated)")
    return found


class OAuth2Proxy(Login):
    """The same check a reverse proxy makes: oauth2-proxy answers 202 and the email for a valid
    cookie. Asking it here too means that other containers can't get past the proxy.

    Only the signed cookie counts. X-Auth-Request-Email on the request itself proves nothing.
    """

    def __init__(self):
        self.users, self.url = users(), config.get("OAUTH2_PROXY_URL")
        if not self.url.startswith(("http://", "https://")):
            config.problems.append("DUCKMUX_OAUTH2_PROXY_URL has to be where oauth2-proxy checks a login, such as http://oauth2-proxy:4180/oauth2/auth")

    async def user(self, request: web.Request) -> str:
        cookie = request.headers.get("Cookie")
        if not cookie:
            return ""
        try:
            async with request.app["http"].get(self.url, headers={"Cookie": cookie}, allow_redirects=False,
                                               timeout=aiohttp.ClientTimeout(total=5)) as resp:
                email = resp.headers.get("X-Auth-Request-Email", "").strip().lower() if resp.status == 202 else ""
        except (aiohttp.ClientError, TimeoutError) as e:
            raise Unavailable(repr(e)) from e
        return email if email in self.users else ""


class ProxyHeader(Login):
    """Authelia, Authentik, Tailscale Serve, … put the user in a header. Anyone else could too, so
    only requests from the proxy's own address count."""

    def __init__(self):
        self.users, self.header = users(), config.get("LOGIN_HEADER")
        if not self.header:
            config.problems.append("DUCKMUX_LOGIN_HEADER is empty: the header with the user's name, such as Remote-User")
        self.proxies = []
        for word in config.words("PROXY"):
            try:
                self.proxies.append(ipaddress.ip_network(word, strict=False))
            except ValueError:
                config.problems.append(f"DUCKMUX_PROXY: {word!r} is no address or network")
        if not self.proxies:
            config.problems.append("DUCKMUX_PROXY is empty: the address the reverse proxy connects from, such as 172.20.0.2")

    async def user(self, request: web.Request) -> str:
        try:
            sender = ipaddress.ip_address(request.remote or "")
        except ValueError:
            return ""
        if not any(sender in p for p in self.proxies):
            return ""
        name = request.headers.get(self.header, "").strip().lower()
        return name if name in self.users else ""


class Password(Login):
    """One password. The browser keeps a signed cookie; another password ends every login."""

    DAYS = 90
    TRIES, WINDOW = 10, 300  # wrong ones, in seconds, for everyone together: behind a proxy all look alike

    def __init__(self):
        self.password = config.secret("PASSWORD")
        if len(self.password) < 12:
            config.problems.append("DUCKMUX_PASSWORD (or DUCKMUX_PASSWORD_FILE) needs at least 12 characters: it guards a shell on every machine")
        self.key = hashlib.sha256(self._secret(config.DATA / "login-key") + self.password.encode()).digest()
        self.secure = config.URL.startswith("https://")
        self.cookie = "__Host-duckmux" if self.secure else "duckmux"
        self.wrong: deque[float] = deque()
        self.lock = asyncio.Lock()

    def _secret(self, path: Path) -> bytes:
        try:
            return path.read_bytes()
        except OSError:
            made = os.urandom(32)
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as f:
                f.write(made)
        except OSError as e:
            log.warning("logins end when the server restarts: %s", e)
        return made

    def _token(self, until: int) -> str:
        return f"{until}.{hmac.new(self.key, str(until).encode(), 'sha256').hexdigest()}"

    def _until(self, request: web.Request) -> int:
        """When the request's login ends; 0 without a valid one."""
        token = request.cookies.get(self.cookie, "")
        until = token.partition(".")[0]
        if not (until.isascii() and until.isdigit() and len(until) < 12) or not hmac.compare_digest(token.encode(), self._token(int(until)).encode()):
            return 0
        return int(until) if int(until) > time.time() else 0

    async def user(self, request: web.Request) -> str:
        return "owner" if self._until(request) else ""

    def _set(self, response: web.StreamResponse) -> None:
        age = self.DAYS * 86400
        response.set_cookie(self.cookie, self._token(int(time.time()) + age), max_age=age, path="/", secure=self.secure, httponly=True, samesite="Lax")

    def renew(self, request: web.Request, response: web.StreamResponse) -> None:
        if self._until(request) < time.time() + (self.DAYS - 1) * 86400:
            self._set(response)

    def page(self, problem: str = "", status: int = 401) -> web.Response:
        # Not 200, or the service worker would keep it as the app. "same-origin", or the
        # form's Origin is "null".
        text = PAGE.replace("<!--problem-->", f"<p role=alert>{html.escape(problem)}</p>" if problem else "")
        return web.Response(text=text, status=status, content_type="text/html", headers={"Referrer-Policy": "same-origin", "Cache-Control": "no-store"})

    def refuse(self, request: web.Request) -> web.StreamResponse:
        if request.method == "GET" and request.path == "/":
            return self.page()
        raise web.HTTPUnauthorized(text="login required")

    async def log_in(self, request: web.Request) -> web.StreamResponse:
        if request.headers.get("Origin") != config.URL:
            log.warning("refused a login from origin %r (DUCKMUX_URL is %s)", request.headers.get("Origin"), config.URL)
            return self.page("This page's address isn't the one in DUCKMUX_URL.", 403)
        if request.content_length is None or request.content_length > 4096:  # anyone can send this
            raise web.HTTPBadRequest(text="not a login")
        given = str((await request.post()).get("password", ""))
        async with self.lock:  # one at a time, so trying many at once doesn't help
            now = time.monotonic()
            while self.wrong and now - self.wrong[0] > self.WINDOW:
                self.wrong.popleft()
            if len(self.wrong) >= self.TRIES:
                return self.page(f"Too many wrong ones. Wait {self.WINDOW // 60} minutes.", 429)
            if not hmac.compare_digest(given.encode(), self.password.encode()):
                self.wrong.append(now)
                log.warning("wrong password from %s", request.remote)
                await asyncio.sleep(1)
                return self.page("That's not it.")
        response = web.HTTPSeeOther("/")
        self._set(response)
        log.info("login from %s", request.remote)
        return response

    async def log_out(self, request: web.Request) -> web.StreamResponse:
        if request.headers.get("Origin") != config.URL:
            raise web.HTTPForbidden(text="bad origin")
        response = web.Response(text="ok")
        response.del_cookie(self.cookie, path="/", secure=self.secure, httponly=True, samesite="Lax")
        return response

    def add_routes(self, app: web.Application) -> None:
        app.router.add_post("/login", self.log_in)
        app.router.add_post("/logout", self.log_out)


PAGE = """<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Log in</title>
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="theme-color" content="#11111b">
<style>
body { margin: 0; min-height: 100dvh; display: grid; place-items: center; background: #11111b; color: #cdd6f4; font: 17px system-ui, sans-serif; }
form { display: grid; gap: 14px; width: min(300px, 84vw); }
h1 { font-size: 22px; margin: 0; } p { margin: 0; color: #f38ba8; }
input, button { font: inherit; padding: 13px 14px; border-radius: 12px; border: 1px solid #45475a; background: #1e1e2e; color: inherit; }
input:focus { outline: 2px solid #89b4fa; } button { background: #89b4fa; color: #11111b; border: 0; font-weight: 600; }
</style></head><body><form method="post" action="/login"><h1>DuckMux</h1>
<input type="text" name="username" value="duckmux" autocomplete="username" hidden>
<input type="password" name="password" aria-label="Password" placeholder="Password" autocomplete="current-password" required autofocus>
<!--problem--><button>Log in</button></form></body></html>
"""

KINDS = {"password": Password, "oauth2-proxy": OAuth2Proxy, "header": ProxyHeader, "none": NoLogin}


def from_config() -> Login | None:
    kind = config.get("LOGIN")
    if kind in KINDS:
        return KINDS[kind]()
    config.problems.append(f"DUCKMUX_LOGIN has to be one of {', '.join(KINDS)}: how you log in to the page" + (f", not {kind!r}" if kind else ""))
    return None


@web.middleware
async def required(request: web.Request, handler) -> web.StreamResponse:
    """Refuse everything but the health check without a login."""
    login: Login = request.app["login"]
    if request.path == "/health" or (request.method, request.path) == ("POST", "/login"):
        return await handler(request)
    try:
        user = await login.user(request)
    except Unavailable as e:
        log.error("login check failed, refusing %s: %s", request.path, e)
        raise web.HTTPServiceUnavailable(text="login check unavailable") from None
    if not user:
        log.warning("refused %s from %s: not logged in", request.path, request.remote)
        return login.refuse(request)
    request["user"] = user
    response = await handler(request)
    if request.path == "/api/hosts":  # the page asks for it at every start
        login.renew(request, response)
    return response
