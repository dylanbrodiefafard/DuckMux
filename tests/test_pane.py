"""What the page hears about the pane, the connection check, and the service worker's file list.

Run: see test_auth.py (needs aiohttp, so run it in the image).
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

ORIGIN = "https://term.example.com"
os.environ.setdefault("DUCKMUX_URL", ORIGIN)
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import remote  # noqa: E402
import server  # noqa: E402
from mux import MUXES, Terminal  # noqa: E402

TMUX, BOX = MUXES["tmux"], remote.Host("box", "192.0.2.1")
SID = "0a1b2c3d-0000-4000-8000-000000000000"

# `stty -a` of a pane, as recorded for: sudo asking for a password, a bash prompt, cat.
STTY = "speed 38400 baud; rows 24; columns 80; line = 0;\nintr = ^C; quit = ^\\; erase = ^?;\nisig {} iexten {} echoe\n"
PASSWORD, PROMPT, PLAIN = STTY.format("icanon", "-echo"), STTY.format("-icanon", "-echo"), STTY.format("icanon", "echo")


def pane(cmd: str, stty: str, claude: str = "") -> str:
    tags = f"{claude}\t100\t{SID}" if claude else "\t\t"
    return f"80 24 on\t{cmd}\t/home/x\t0::0\t00\t3\t%1\t{tags}\t/dev/pts/1\n{stty}"


def parse(out: str, files: str = "") -> dict | None:
    return server.parse_pane(TMUX, {"state": files, "pane": out})


class ParseTest(unittest.TestCase):
    def test_password_only_with_line_input_and_no_echo(self):
        self.assertTrue(parse(pane("sudo", PASSWORD))["secret"])
        self.assertFalse(parse(pane("bash", PROMPT))["secret"])
        self.assertFalse(parse(pane("cat", PLAIN))["secret"])
        self.assertFalse(parse(pane("bash", ""))["secret"])  # stty failed

    def test_fields(self):
        info = parse(pane("claude", PROMPT, "approve"))
        self.assertEqual((info["cmd"], info["path"], info["win"], info["claude"], info["rows"]),
                         ("claude", "/home/x", 3, "approve", 25))
        self.assertEqual(parse(pane("claude", PROMPT, "junk"))["claude"], "")
        self.assertEqual([parse(pane(c, PROMPT, "approve"))["harness"] for c in ("claude", "bash")], ["claude", ""])
        self.assertEqual(parse(pane("bash", PROMPT, "approve"))["session"], "")  # left over from a crash
        self.assertIsNone(parse(""))

    def test_window_is_picked_before_attaching(self):
        command = TMUX.attach_command(False, 4)
        self.assertLess(command.index("select-window -t duckmux:4"), command.index("attach-session"))
        self.assertNotIn("select-window", TMUX.attach_command(False))


def in_sh(command: str, home: str) -> str:
    """As a machine runs it, with this home."""
    return subprocess.run(["sh"], input=remote.script(command), env={"HOME": home, "PATH": os.environ["PATH"]}, capture_output=True, check=True).stdout.decode()


class HistoryTest(unittest.IsolatedAsyncioTestCase):
    def test_each_shell(self):
        self.assertEqual(server.parse_history("bash", "#1766860000\nls -l\n\ngit st\n"), ["ls -l", "git st"])
        self.assertEqual(server.parse_history("zsh", ": 1766860000:0;ls -l\ngit st\n"), ["ls -l", "git st"])
        self.assertEqual(server.parse_history("fish", "- cmd: ls -l\n  when: 1766860000\n- cmd: echo a\\\\b\n  paths:\n    - x\n"), ["ls -l", "echo a\\b"])

    async def test_on_a_machine(self):
        with tempfile.TemporaryDirectory() as home:
            in_sh("cd; mkdir 'my notes'; touch 'my plan.txt' .hidden; echo old > .bash_history; printf ': 1:0;make\n: 2:0;make test\n' > .zsh_history", home)

            async def run(host: remote.Host, command: str, limit: float = 10) -> str:
                return in_sh(command, home)
            with mock.patch.object(remote, "run", run):
                self.assertEqual([c for c, *_ in await server.history_entries(BOX)], ["make test", "make", "old"])
                self.assertEqual(await server.path_completions(BOX, home, "my"), ["my notes/", "my plan.txt"])
                self.assertEqual(await server.path_completions(BOX, "/", "~/my n"), ["~/my notes/"])
                self.assertEqual(await server.path_completions(BOX, home, "nothing*"), [])


class ServiceWorkerTest(unittest.TestCase):
    def test_lists_every_file_the_page_loads(self):
        text = server.service_worker()
        files = json.loads(next(x for x in text.splitlines() if x.startswith("const FILES"))[14:-1])
        self.assertIn("/", files)
        self.assertNotIn("__VERSION__", text)
        self.assertNotIn("__FILES__", text)
        html = (server.STATIC / "index.html").read_text()
        for part in html.split('"'):
            if part.startswith("/static/"):
                self.assertIn(part, files)
        for path in files[1:]:
            self.assertTrue((server.STATIC / path.removeprefix("/static/")).is_file(), path)


class ConnectionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.pane = pane("bash", PROMPT)
        self.output = b""

        async def run(host: remote.Host, command: str, limit: float = 10) -> str:
            return f"\n==state==\n\n==pane==\n{self.pane}" if TMUX.pane_command in command else ""

        # Instead of ssh: print the command it was given, then wait.
        stub = ["sh", "-c", 'echo "$@"; sleep 30', "stub"]
        for owner, name, value in ((remote, "run", run), (remote, "ssh_base", lambda host: stub), (server, "ORIGIN", ORIGIN),
                                   (server, "PANE_POLL", 60), (server, "HOSTS", {"box": BOX})):
            patcher = mock.patch.object(owner, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

        @web.middleware
        async def owner(request: web.Request, handler):
            request["user"] = "owner@example.com"
            return await handler(request)

        app = web.Application(middlewares=[owner])
        app.update(sockets={}, overview={})
        app.router.add_get("/ws", server.terminal)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.addAsyncCleanup(self.client.close)

    async def next(self, ws, kind: str) -> dict:
        while True:
            msg = await ws.receive(timeout=5)
            if msg.type == web.WSMsgType.BINARY:
                self.output += msg.data
            if msg.type == web.WSMsgType.TEXT and (m := json.loads(msg.data))["t"] == kind:
                return m

    async def test_ping_and_poll(self):
        async with self.client.ws_connect("/ws?host=box&win=2", headers={"Origin": ORIGIN}) as ws:
            self.assertFalse((await self.next(ws, "pane"))["secret"])
            await ws.send_json({"t": "ping"})
            await self.next(ws, "pong")
            self.pane = pane("sudo", PASSWORD)
            await ws.send_json({"t": "poll"})
            m = await self.next(ws, "pane")
            self.assertTrue(m["secret"])
            # Asked again, it answers even though nothing changed.
            await ws.send_json({"t": "poll"})
            self.assertEqual(await self.next(ws, "pane"), m)

    async def test_opens_on_the_window_asked_for(self):
        async with self.client.ws_connect("/ws?host=box&win=2", headers={"Origin": ORIGIN}) as ws:
            out = b""
            while b"attach-session" not in out:
                msg = await ws.receive(timeout=5)
                out += msg.data if msg.type == web.WSMsgType.BINARY else b""
            self.assertIn(b"select-window -t duckmux:2", out)

    async def typed(self, ws, until: bytes) -> bytes:
        """What reached the terminal (it echoes)."""
        while until not in self.output:
            msg = await ws.receive(timeout=5)
            self.output += msg.data if msg.type == web.WSMsgType.BINARY else b""
        return self.output

    async def test_a_message_for_the_main_agent(self):
        order, result = [], {"ok": True, "left": "alpha"}

        async def to_main(term: Terminal) -> dict:
            order.append("start")
            await server.asyncio.sleep(0.2)
            order.append("end")
            return result

        self.pane = pane("claude", PROMPT)
        with mock.patch.object(server.HARNESSES["claude"], "to_main", to_main):
            async with self.client.ws_connect("/ws?host=box&win=2", headers={"Origin": ORIGIN}) as ws:
                await self.typed(ws, b"attach-session")
                await ws.send_json({"t": "paste", "d": "first", "enter": True, "main": 1})
                await ws.send_json({"t": "in", "d": "second"})
                self.assertEqual(await self.next(ws, "said"), {"t": "said", "id": 1, **result})
                out = await self.typed(ws, b"second")
                self.assertLess(out.index(b"first"), out.index(b"second"))  # typed later, arrives later
                self.assertEqual(order, ["start", "end"])
                await ws.send_json({"t": "in", "d": "third", "main": 2})
                self.assertEqual(await self.next(ws, "said"), {"t": "said", "id": 2, **result})
                result = {"ok": False, "error": "busy"}
                await ws.send_json({"t": "paste", "d": "never", "enter": True, "main": 3})
                self.assertEqual(await self.next(ws, "said"), {"t": "said", "id": 3, **result})
                await ws.send_json({"t": "in", "d": "fourth"})
                self.assertNotIn(b"never", await self.typed(ws, b"fourth"))


if __name__ == "__main__":
    unittest.main()
