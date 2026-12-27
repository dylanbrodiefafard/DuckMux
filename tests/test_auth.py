"""Logging in, each way there is, against stand-ins (no SSH, no real login), and the settings.

Needs what's in requirements.txt. In the image, from the repo's folder:
  docker run --rm --network none -v "$PWD:/src:ro" duckmux python -m unittest discover -s /src/tests
"""

import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

ORIGIN = "https://term.example.com"
OWNER = "owner@example.com"
os.environ.setdefault("DUCKMUX_URL", ORIGIN)
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
APP = Path(__file__).resolve().parent.parent / "app"
sys.path.insert(0, str(APP))
import config  # noqa: E402
import login  # noqa: E402
import server  # noqa: E402

PASSWORD = "correct horse battery"  # noqa: S105 (made up)


async def fake_oauth2_proxy(request: web.Request) -> web.Response:
    cookies = {"session=owner": OWNER, "session=guest": "guest@example.com", "session=noemail": ""}
    cookie = request.headers.get("Cookie", "")
    if cookie not in cookies:
        raise web.HTTPFound("https://accounts.example.com/")
    return web.Response(status=202, headers={"X-Auth-Request-Email": cookies[cookie]})


class Base(unittest.IsolatedAsyncioTestCase):
    async def start(self, **settings: str) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.enterContext(mock.patch.object(config, "problems", []))
        self.enterContext(mock.patch.object(config, "DATA", Path(folder.name)))
        self.enterContext(mock.patch.dict(os.environ, {f"DUCKMUX_{k}": v for k, v in settings.items()}))
        self.reached = []

        async def terminal(request: web.Request) -> web.StreamResponse:
            self.reached.append(request["user"])
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.close()
            return ws

        app = web.Application(middlewares=[server.security_headers, login.required])
        app["login"] = login.from_config()
        self.assertEqual(config.problems, [])
        app["http"] = aiohttp.ClientSession()
        self.addAsyncCleanup(app["http"].close)
        app.router.add_get("/", server.index)
        app.router.add_get("/health", server.health)
        app.router.add_get("/api/hosts", server.hosts)
        app.router.add_post("/api/upload", server.upload)
        app.router.add_get("/ws", terminal)
        app["login"].add_routes(app)
        self.client = TestClient(TestServer(app), cookie_jar=aiohttp.DummyCookieJar())
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def status(self, path: str, method: str = "GET", **headers: str) -> int:
        async with self.client.request(method, path, headers=headers, allow_redirects=False) as resp:
            return resp.status

    async def refused(self, code: int, **headers: str) -> None:
        """Nothing but the health check is open to a request like this."""
        self.assertEqual(await self.status("/health"), 200)
        self.assertEqual(await self.status("/api/hosts", **headers), code)
        self.assertEqual(await self.status("/api/upload?host=box", "POST", Origin=ORIGIN, **headers), code)
        with self.assertRaises(aiohttp.WSServerHandshakeError) as caught:
            await self.client.ws_connect("/ws", headers={"Origin": ORIGIN, **headers})
        self.assertEqual((caught.exception.status, self.reached), (code, []))


class OAuth2ProxyTest(Base):
    async def asyncSetUp(self):
        auth = web.Application()
        auth.router.add_get("/", fake_oauth2_proxy)
        self.auth = TestServer(auth)
        await self.auth.start_server()
        self.addAsyncCleanup(self.auth.close)
        await self.start(LOGIN="oauth2-proxy", OAUTH2_PROXY_URL=str(self.auth.make_url("/")), USERS=f"Owner@example.com, second{OWNER}")

    async def test_owner_gets_in(self):
        self.assertEqual(await self.status("/api/hosts", Cookie="session=owner"), 200)
        async with self.client.ws_connect("/ws", headers={"Cookie": "session=owner", "Origin": ORIGIN}):
            pass
        self.assertEqual(self.reached, [OWNER])

    async def test_others_are_refused(self):
        await self.refused(403)
        await self.refused(403, **{"X-Auth-Request-Email": OWNER, "X-Forwarded-Email": OWNER})
        for cookie in ("session=guest", "session=noemail", "session=made-up"):
            await self.refused(403, Cookie=cookie)
        self.assertEqual(await self.status("/login", "POST"), 404)

    async def test_refuses_when_oauth2_proxy_is_down(self):
        await self.auth.close()
        await self.refused(503, Cookie="session=owner")


class HeaderTest(Base):
    async def test_only_from_the_proxy(self):
        await self.start(LOGIN="header", LOGIN_HEADER="Remote-User", PROXY="127.0.0.1,2001:db8::/32", USERS="Me")
        self.assertEqual(await self.status("/api/hosts", **{"Remote-User": "me"}), 200)
        await self.refused(403)
        await self.refused(403, **{"Remote-User": "guest"})

    async def test_not_from_anywhere_else(self):
        await self.start(LOGIN="header", LOGIN_HEADER="Remote-User", PROXY="192.0.2.0/24", USERS="me")
        await self.refused(403, **{"Remote-User": "me", "X-Forwarded-For": "192.0.2.5"})


class NoneTest(Base):
    async def test_open(self):
        await self.start(LOGIN="none")
        self.assertEqual(await self.status("/api/hosts"), 200)


class PasswordTest(Base):
    async def log_in(self, password: str = PASSWORD, origin: str = ORIGIN) -> tuple[int, str]:
        async with self.client.post("/login", data={"password": password}, headers={"Origin": origin}, allow_redirects=False) as r:
            cookie = r.headers.get("Set-Cookie", "")
            self.text = await r.text()
            return r.status, cookie

    async def test_in_and_out(self):
        await self.start(LOGIN="password", PASSWORD=PASSWORD)
        await self.refused(401)
        async with self.client.get("/") as r:
            self.assertEqual((r.status, "action=\"/login\"" in await r.text(), r.headers["Referrer-Policy"]), (401, True, "same-origin"))
        status, cookie = await self.log_in()
        self.assertEqual(status, 303)
        for part in ("__Host-duckmux=", "HttpOnly", "Secure", "SameSite=Lax", "Path=/"):
            self.assertIn(part, cookie)
        cookie = cookie.split(";")[0]
        self.assertEqual([await self.status(p, Cookie=cookie) for p in ("/", "/api/hosts")], [200, 200])
        until, _, mark = cookie.partition("=")[2].partition(".")
        for forged in (f"{int(until) + 9}.{mark}", f"{until}.{'0' * 64}", until, "x", f"²{until}.{mark}"):
            await self.refused(401, Cookie=f"__Host-duckmux={forged}")
        self.assertEqual(await self.status("/logout", "POST", Cookie=cookie), 403)  # from another site
        self.assertEqual(await self.status("/logout", "POST", Cookie=cookie, Origin=ORIGIN), 200)

    async def test_wrong_ones(self):
        await self.start(LOGIN="password", PASSWORD=PASSWORD)
        self.assertEqual((await self.log_in(origin="https://evil.example"))[0], 403)
        self.assertEqual((await self.log_in("x" * 5000))[0], 400)

        async def nothing(*args: object) -> None:
            pass
        with mock.patch.object(login.asyncio, "sleep", nothing):
            for given in ("", PASSWORD[:-1], PASSWORD + "é", *["x"] * 7):
                self.assertEqual(await self.log_in(given), (401, ""))
            # Then not even the right one, for a while.
            self.assertEqual((await self.log_in())[0], 429)
            later = time.monotonic() + 301
            with mock.patch.object(login.time, "monotonic", lambda: later):
                self.assertEqual((await self.log_in())[0], 303)

    async def test_how_long_it_lasts(self):
        await self.start(LOGIN="password", PASSWORD=PASSWORD)
        who = login.from_config()
        old = f"__Host-duckmux={who._token(int(time.time()) + 10 * 86400)}"
        async with self.client.get("/api/hosts", headers={"Cookie": old}) as r:
            self.assertIn("__Host-duckmux=", r.headers["Set-Cookie"])  # used, it goes on
        await self.refused(401, Cookie=f"__Host-duckmux={who._token(int(time.time()) - 1)}")
        self.assertEqual(login.from_config().key, who.key)  # a restart keeps it
        with mock.patch.dict(os.environ, {"DUCKMUX_PASSWORD": "another password"}):
            self.assertNotEqual(login.from_config().key, who.key)
        self.assertEqual(oct((config.DATA / "login-key").stat().st_mode)[-3:], "600")


class SettingsTest(unittest.TestCase):
    def test_every_problem_at_once(self):
        """The server says all that's wrong and doesn't start."""
        def start(**settings: str) -> str:
            env = {"PATH": os.environ["PATH"], **{f"DUCKMUX_{k}": v for k, v in settings.items()}}
            p = subprocess.run([sys.executable, APP / "server.py"], env=env, capture_output=True, text=True, timeout=20, check=False)
            self.assertEqual(p.returncode, 1, p.stderr)
            return p.stderr
        said = start(NOTIFY_AFTER="soon")
        for name in ("DUCKMUX_URL", "DUCKMUX_HOSTS", "DUCKMUX_LOGIN", "DUCKMUX_NOTIFY_AFTER"):
            self.assertIn(f"  - {name}", said)
        good = {"URL": ORIGIN, "HOSTS": "a=me@192.0.2.1"}
        for settings, names in (({"LOGIN": "password", "PASSWORD": "short"}, ["PASSWORD"]), ({"LOGIN": "password", "PASSWORD_FILE": "/nowhere"}, ["PASSWORD_FILE"]),
                                ({"LOGIN": "oauth2-proxy"}, ["USERS", "OAUTH2_PROXY_URL"]), ({"LOGIN": "header", "PROXY": "traefik"}, ["USERS", "LOGIN_HEADER", "PROXY"]), ({"LOGIN": "no"}, ["LOGIN"])):
            said = start(**good, **settings)
            for name in names:
                self.assertIn(f"  - DUCKMUX_{name}", said)
            self.assertNotIn("DUCKMUX_URL", said)


if __name__ == "__main__":
    unittest.main()
