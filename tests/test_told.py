"""One notification for each wait, whatever happens to the server or the machine meanwhile."""

import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DUCKMUX_URL", "https://term.example.com")
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import server  # noqa: E402
from told import Told  # noqa: E402

NOW = int(time.time())


def wait(pane: str = "%1", ago: int = 600, state: str = "done") -> dict:
    return {"state": state, "pane": pane, "since": NOW - ago, "age": ago, "index": 1, "dialog": None, "harness": "claude"}


class ToldTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file, self.sent = Path(folder.name, "waits.json"), []
        self.file.write_text("{}")
        self.start()

        async def notify(app: dict, host: str, w: dict, windows: list) -> None:
            self.sent.append((w["pane"], NOW - w["since"]))
        self.enterContext(mock.patch.object(server, "notify", notify))

    def start(self) -> None:
        self.app = {"overview": {}, "notified": Told(self.file), "sockets": {}}

    async def poll(self, *windows: dict, ok: bool = True) -> list:
        """What was sent after a poll that finds these waiting."""
        self.app["overview"]["m"] = {"ok": ok, "windows": list(windows), "clients": [], "now": NOW}
        self.sent.clear()
        await server.check_alerts(self.app)
        return list(self.sent)

    async def test_once(self):
        self.assertEqual(await self.poll(wait(), wait("%2", 20)), [("%1", 600)])
        self.assertEqual(await self.poll(wait(), wait("%2", 70)), [("%2", 70)])
        self.assertEqual(await self.poll(wait(), wait("%2", 70)), [])

    async def test_not_again_after_a_restart(self):
        await self.poll(wait())
        self.start()
        self.assertEqual(await self.poll(wait()), [])
        # What began while it was down is news, and so is the next wait.
        self.assertEqual(await self.poll(wait(), wait("%2", 300)), [("%2", 300)])
        self.assertEqual(await self.poll(wait(ago=100)), [("%1", 100)])
        self.assertEqual(await self.poll(wait(ago=100, state="approve")), [("%1", 100)])

    async def test_not_again_when_a_machine_comes_back(self):
        await self.poll(wait())
        await self.poll(ok=False)
        self.assertEqual(await self.poll(wait()), [])
        await self.poll()  # reachable, but the agent isn't to be seen
        self.assertEqual(await self.poll(wait()), [])

    async def test_seen_on_a_page(self):
        self.app["sockets"] = {1: {"host": "m", "visible": True}}
        self.app["overview"]["m"] = {"web_window": 1}
        with mock.patch.object(server, "page_is_showing", return_value=True):
            await self.poll(wait())
        self.start()
        self.assertEqual(await self.poll(wait()), [])

    async def test_the_first_start(self):
        """No record yet, as after this was added: what was waiting already isn't news."""
        self.file.unlink()
        self.start()
        self.assertEqual(await self.poll(wait()), [])
        self.app["notified"].started = NOW - 90
        self.assertEqual(await self.poll(wait(), wait("%2", 80)), [("%2", 80)])
        self.assertEqual(oct(self.file.stat().st_mode)[-3:], "600")

    async def test_a_broken_record(self):
        for text in ("", "[]", "{\"m %1\": 3}"):
            self.file.write_text(text)
            with self.assertLogs("duckmux", "WARNING"):
                self.start()
            self.assertEqual(await self.poll(wait()), [])
        self.app["notified"].path, self.app["notified"].started = Path("/proc/nowhere/waits.json"), NOW
        with self.assertLogs("duckmux", "WARNING"):
            self.assertEqual(await self.poll(wait(ago=0), wait("%2", -1)), [])
            self.assertEqual(await self.poll({**wait("%3", 0), "age": 61, "since": NOW + 5}), [("%3", -5)])
        self.assertEqual(await self.poll({**wait("%3", 0), "age": 61, "since": NOW + 5}), [])


if __name__ == "__main__":
    unittest.main()
