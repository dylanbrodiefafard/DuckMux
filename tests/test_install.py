"""host/install.py: what it does to Claude Code's settings, and the status line it puts there."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HOST = Path(__file__).resolve().parent.parent / "host"
SID = "0a1b2c3d-0000-4000-8000-000000000000"
MINE = {"model": "opus", "statusLine": {"type": "command", "command": "read -r x; echo \"mine: ${#x}\"", "padding": 0},
        "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "say done — ready"}]}], "Setup": []}}


class InstallTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.settings, self.ours = self.home / ".claude/settings.json", self.home / ".local/share/duckmux"

    def install(self, what: str = "install", code: int = 0) -> str:
        p = subprocess.run([sys.executable, HOST / "install.py", what], env={"HOME": str(self.home), "PATH": "/usr/bin:/bin"}, capture_output=True, text=True, check=False)
        self.assertEqual((p.returncode, p.stderr), (code, ""), p.stdout)
        return p.stdout

    def write(self, settings: object) -> None:
        self.settings.parent.mkdir(exist_ok=True)
        self.settings.write_text(settings if isinstance(settings, str) else json.dumps(settings))

    def now(self) -> dict:
        return json.loads(self.settings.read_text())

    def status_line(self, given: dict) -> str:
        return subprocess.run(["sh", "-c", self.now()["statusLine"]["command"]], input=json.dumps(given), env={"HOME": str(self.home), "PATH": os.environ["PATH"]},
                              capture_output=True, text=True, check=True).stdout

    def test_on_a_new_machine(self):
        self.assertIn("this would change", self.install("show", 10))
        self.assertFalse(self.settings.exists() or self.ours.exists())
        self.install()
        self.assertTrue(self.install("show").endswith("already set up\n"))
        self.assertEqual(self.status_line({"session_id": SID}), "")
        self.install("remove")
        self.assertEqual((self.now(), self.ours.exists()), ({}, False))

    def test_yours_stays_and_comes_back(self):
        self.write(MINE)
        self.settings.chmod(0o640)
        said = self.install("show", 10)
        self.assertIn("which shows yours", said)
        self.install()
        got = self.now()
        self.assertEqual((got["model"], got["hooks"]["Stop"][0], got["statusLine"]["padding"], oct(self.settings.stat().st_mode)[-3:]), ("opus", MINE["hooks"]["Stop"][0], 0, "640"))
        self.assertIn("—", self.settings.read_text())
        self.install()  # again, as with a new version
        self.assertEqual((self.now(), len(list(self.settings.parent.glob("settings.json.*")))), (got, 1))
        given = {"session_id": SID, "model": {"display_name": "Opus 5.6"}, "context_window": {"context_window_size": 200000}}
        self.assertEqual(self.status_line(given), f"mine: {len(json.dumps(given))}\n")
        saved = json.loads((self.home / f".cache/claude-usage/sessions/{SID}.json").read_text())
        self.assertEqual((saved["model"], saved["context"]["size"]), ("Opus 5.6", 200000))
        self.install("remove")
        self.assertEqual(self.now(), MINE)

    def test_the_hooks_report(self):
        self.install()
        for event, state in (("UserPromptSubmit", "working"), ("Stop", "done")):
            [entry] = self.now()["hooks"][event]
            subprocess.run(["sh", "-c", entry["hooks"][0]["command"]], input=json.dumps({"session_id": SID}), text=True, check=True,
                           env={"HOME": str(self.home), "PATH": os.environ["PATH"], "TMUX_PANE": "%1"})
            [report] = (self.home / ".local/state/duckmux/panes").iterdir()
            self.assertEqual((json.loads(report.read_text())["state"]), state)

    def test_a_link_stays_a_link(self):
        real = self.home / "dotfiles.json"
        real.write_text("{}")
        self.settings.parent.mkdir()
        self.settings.symlink_to(real)
        self.install()
        self.assertTrue(self.settings.is_symlink())
        self.assertIn("duckmux-hook", real.read_text())

    def test_settings_it_cannot_read(self):
        for text in ("{ // mine\n}", "[]", '{"hooks": []}'):
            self.write(text)
            self.assertIn("nothing was changed", self.install(code=1))
            self.assertEqual((self.settings.read_text(), self.ours.exists()), (text, False))


if __name__ == "__main__":
    unittest.main()
