"""Notifications to the page: encryption, signing, the devices, and when ntfy takes over.

Run: see test_auth.py (needs aiohttp and cryptography, so run it in the image).
"""

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ORIGIN = "https://term.example.com"
os.environ.setdefault("DUCKMUX_URL", ORIGIN)
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import push  # noqa: E402
import server  # noqa: E402
from push import b64, unb64  # noqa: E402

WAIT = {"index": 3, "name": "proj", "topic": "", "cmd": "claude", "path": "/home/x/proj", "harness": "claude", "state": "approve",
        "since": 1, "age": 90, "msg": "Bash: ls", "pane": "%3", "session": "", "dialog": None}


class Browser:
    """The other end: what a browser keeps, and how it reads a message."""

    def __init__(self, endpoint: str):
        self.key, self.auth, self.endpoint = ec.generate_private_key(ec.SECP256R1()), os.urandom(16), endpoint

    def subscription(self) -> dict:
        return {"endpoint": self.endpoint, "expirationTime": None, "keys": {"p256dh": b64(push.raw(self.key.public_key())), "auth": b64(self.auth)}}

    def read(self, body: bytes) -> dict:
        salt, sender = body[:16], body[21:21 + body[20]]
        theirs = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), sender)
        secret = push.derive(self.key.exchange(ec.ECDH(), theirs), self.auth, b"WebPush: info\0" + push.raw(self.key.public_key()) + sender, 32)
        key, nonce = push.derive(secret, salt, b"Content-Encoding: aes128gcm\0", 16), push.derive(secret, salt, b"Content-Encoding: nonce\0", 12)
        return json.loads(AESGCM(key).decrypt(nonce, body[21 + body[20]:], None).rstrip(b"\x02"))


class CryptoTest(unittest.TestCase):
    def test_the_example_in_rfc_8291(self):
        key = ec.derive_private_key(int.from_bytes(unb64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big"), ec.SECP256R1())
        out = push.encrypt(b"When I grow up, I want to be a watermelon",
                           unb64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
                           unb64("BTBZMqHH6r4Tts7J_aSIgg"), key, unb64("DGv6ra1nlYgDCS1FRnbzlw"))
        self.assertEqual(b64(out), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")

    def test_signature(self):
        key = ec.generate_private_key(ec.SECP256R1())
        value = push.authorization(key, "https://push.example.net/a/b?c", 1000)
        token, public = value.removeprefix("vapid t=").split(", k=")
        head, claims, signature = token.split(".")
        sig = unb64(signature)
        key.public_key().verify(encode_dss_signature(int.from_bytes(sig[:32], "big"), int.from_bytes(sig[32:], "big")), f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))
        self.assertEqual(json.loads(unb64(claims)), {"aud": "https://push.example.net", "exp": 1000 + 12 * 3600, "sub": "mailto:nobody@example.com"})
        self.assertEqual(unb64(public), push.raw(key.public_key()))

    def test_only_subscriptions(self):
        good = Browser("https://push.example.net/x").subscription()
        self.assertEqual(push.checked(good)["endpoint"], good["endpoint"])
        for bad in (None, [], {}, {**good, "endpoint": "http://push.example.net/x"}, {**good, "endpoint": "https://"}, {**good, "keys": {}},
                    {**good, "keys": {**good["keys"], "p256dh": "AAAA"}}, {**good, "keys": {**good["keys"], "auth": "AAAA"}}):
            with self.assertRaises(ValueError):
                push.checked(bad)


class PushTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder, self.got, self.status, self.ntfy = Path(folder.name, "new"), [], 201, []

        async def service(request: web.Request) -> web.Response:
            self.got.append((request.path, request.headers, await request.read()))
            return web.Response(status=self.status)

        async def ntfy(request: web.Request) -> web.Response:
            self.ntfy.append(await request.json())
            return web.Response()

        outside = web.Application()
        outside.router.add_post("/push/{id}", service)
        outside.router.add_post("/ntfy", ntfy)
        self.outside = TestServer(outside)
        await self.outside.start_server()
        self.addAsyncCleanup(self.outside.close)
        # The checks want https; the stand-in has none.
        self.enterContext(mock.patch.object(push, "checked", lambda s, check=push.checked: {**check({**s, "endpoint": "https://x.example/"}), "endpoint": s["endpoint"]}))

        app = web.Application()
        app.update(push=push.Push(self.folder), http=None, ntfy_token="")
        app.router.add_get("/api/push", server.push_settings)
        app.router.add_post("/api/push", server.push_device)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)
        self.app = {"push": app["push"], "http": self.client.session, "ntfy_token": "", "overview": {"m": {"home": "/home/x"}}}
        app._state["http"] = self.client.session
        self.enterContext(mock.patch.object(server, "ORIGIN", ORIGIN))
        self.enterContext(mock.patch.object(server, "NTFY_URL", str(self.outside.make_url("/ntfy"))))

    def browser(self, name: str) -> Browser:
        return Browser(str(self.outside.make_url(f"/push/{name}")))

    async def post(self, body: object, origin: str = ORIGIN) -> tuple[int, str]:
        async with self.client.post("/api/push", json=body, headers={"Origin": origin}) as r:
            return r.status, await r.text()

    async def test_on_a_test_and_off(self):
        b = self.browser("one")
        async with self.client.get("/api/push") as r:
            key = (await r.json())["key"]
        self.assertEqual(len(unb64(key)), 65)
        self.assertEqual((await self.post({"sub": b.subscription()}, "https://evil.example"))[0], 403)
        self.assertEqual((await self.post({"sub": {"endpoint": "x"}}))[0], 400)
        self.assertEqual((await self.post([]))[0], 400)
        self.assertEqual(await self.post({"sub": b.subscription(), "test": True}), (200, '{"ok": true}'))
        self.assertEqual(b.read(self.got[0][2])["title"], "Notifications are on")
        await self.post({"sub": b.subscription()})  # again, at every start of the page
        self.assertEqual(len(self.app["push"].devices), 1)
        again = push.Push(self.folder)  # the server restarted
        self.assertEqual((again.public_key, again.devices), (key, self.app["push"].devices))
        self.assertEqual({oct(f.stat().st_mode)[-3:] for f in self.folder.iterdir()}, {"600"})
        await self.post({"off": b.endpoint})
        self.assertEqual((self.app["push"].devices, push.Push(self.folder).devices), ([], []))

    async def test_a_browser_that_cannot(self):
        with self.assertLogs("duckmux", "WARNING") as logs:
            await self.post({"problem": "AbortError: push service error\nx"})
        self.assertIn("push service error\\nx", logs.output[0])
        self.assertEqual(self.app["push"].devices, [])

    async def test_a_wait_goes_to_every_device(self):
        two = [self.browser("a"), self.browser("b")]
        for b in two:
            self.app["push"].add(b.subscription())
        await server.notify(self.app, "barn-linux", {**WAIT, "msg": "é" * 5000}, [WAIT])
        self.assertEqual((sorted(p for p, *_ in self.got), self.ntfy), (["/push/a", "/push/b"], []))
        by = {p: (h, body) for p, h, body in self.got}
        headers, body = by["/push/a"]
        m = two[0].read(body)
        self.assertEqual((m["title"], m["host"], m["win"], len(m["body"])), ("barn · proj — Claude needs approval", "barn-linux", 3, 1000))
        self.assertLess(len(body), 4096)
        self.assertEqual((headers["TTL"], headers["Urgency"], len(headers["Topic"])), ("43200", "high", 32))
        # A prompt that's over in two minutes isn't worth delivering after that.
        await server.notify(self.app, "m", {**WAIT, "dialog": {"until": time.time() + 100}}, [WAIT])
        self.assertAlmostEqual(int(self.got[-1][1]["TTL"]), 100, delta=2)

    async def test_ntfy_only_when_nothing_else_got_it(self):
        await server.notify(self.app, "m", WAIT, [WAIT])
        self.assertEqual((len(self.ntfy), self.ntfy[0]["click"]), (1, f"{ORIGIN}/?host=m&win=3"))
        await server.notify(self.app, "m", {**WAIT, "msg": ""}, [WAIT])
        self.assertEqual(self.ntfy.pop()["message"], "~/proj")
        self.app["push"].add(self.browser("a").subscription())
        self.status = 500
        await server.notify(self.app, "m", WAIT, [WAIT])
        self.assertEqual((len(self.ntfy), len(self.app["push"].devices)), (2, 1))
        self.status = 410  # turned off in the browser
        await server.notify(self.app, "m", WAIT, [WAIT])
        self.assertEqual((len(self.ntfy), self.app["push"].devices), (3, []))
        with mock.patch.object(server, "NTFY_URL", ""):
            await server.notify(self.app, "m", WAIT, [WAIT])  # nowhere to send it: fine

    async def test_without_a_folder(self):
        p = push.Push(Path("/proc/nowhere"))
        self.assertEqual((p.public_key, p.devices, bool(p.error)), ("", [], True))
        with self.assertRaises(ValueError):
            p.add(self.browser("a").subscription())
        self.assertEqual(await p.send(self.app["http"], {"title": "x"}), 0)


if __name__ == "__main__":
    unittest.main()
