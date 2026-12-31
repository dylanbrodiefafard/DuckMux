"""The hook that runs on the machines, the files it keeps, and what every plugin must have.

Run: see test_auth.py (needs aiohttp, so run it in the image).
"""

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app"))
import config  # noqa: E402
import remote  # noqa: E402
import state  # noqa: E402
from harness import HARNESSES, PROGRAMS, Harness, HarnessError, checked_answers  # noqa: E402
from mux import MUXES  # noqa: E402

SID = "0a1b2c3d-0000-4000-8000-000000000000"


class HookTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.env = {"HOME": folder.name, "PATH": os.environ["PATH"], "TMUX_PANE": "%5"}

    def hook(self, name: str, given: object = None, env: dict | None = None) -> None:
        text = given if isinstance(given, str) else json.dumps({"session_id": SID, **(given or {})})
        p = subprocess.run([sys.executable, ROOT / "host/duckmux-hook", "claude", name], input=text, text=True, env=env or self.env, capture_output=True, check=True)
        self.assertEqual((p.stdout, p.stderr), ("", ""))

    def reports(self) -> dict:
        return state.parse(subprocess.run(["sh", "-c", state.READ_COMMAND], env=self.env, capture_output=True, text=True, check=True).stdout)

    def one(self) -> dict:
        return self.reports()["tmux", "%5"]

    def age(self, by: int) -> int:
        """Make the report older, to see whether a hook starts the time again."""
        [path] = Path(self.env["HOME"], ".local/state/duckmux/panes").iterdir()
        d = json.loads(path.read_text())
        d["since"] -= by
        path.write_text(json.dumps(d) + "\n")
        return d["since"]

    def test_a_session(self):
        self.assertEqual(self.reports(), {})
        self.hook("start")
        self.assertEqual((self.one()["state"], self.one()["session"], self.one()["harness"]), ("", SID, "claude"))
        self.hook("working")
        since = self.age(50)
        self.hook("working")  # every step says so
        self.assertEqual((self.one()["state"], self.one()["since"]), ("working", since))
        self.hook("approve", {"tool_name": "Bash", "tool_input": {"command": "ls\n -l"}})
        self.assertEqual((self.one()["state"], self.one()["msg"]), ("approve", "Bash: ls -l"))
        since = self.age(50)
        self.hook("approve", {"message": "Claude needs your permission", "notification_type": "permission_prompt"})
        self.assertEqual((self.one()["since"], self.one()["msg"]), (since, "Bash: ls -l"))
        self.hook("approve", {"tool_name": "Edit", "tool_input": {"file_path": "/x"}})  # the next prompt
        self.assertGreater(self.one()["since"], since)
        self.hook("question", {"tool_name": "AskUserQuestion", "tool_input": {"questions": [{"question": "Where?"}]}})
        self.assertEqual((self.one()["state"], self.one()["msg"]), ("question", "Where?"))
        self.hook("end")
        self.assertEqual(self.reports(), {})

    def test_idle_with_nothing_said(self):
        idle = {"message": "Claude is waiting for your input", "notification_type": "idle_prompt"}
        self.hook("done", idle)
        self.assertEqual(self.reports(), {})
        self.hook("working")
        self.hook("done")
        self.hook("end")  # /clear: the old session ends, a new one starts
        self.hook("start")
        self.hook("done", idle)
        self.assertEqual(self.one()["state"], "")
        self.hook("working")
        self.hook("done", idle)  # stopped with Esc: no other hook says so
        self.assertEqual(self.one()["state"], "done")

    def test_never_in_the_way(self):
        self.hook("working", "not json")
        self.assertEqual(self.one()["state"], "working")
        self.hook("done", "[1]")
        self.assertEqual(self.one()["state"], "done")
        self.hook("working", {"tool_input": "odd"}, {**self.env, "HOME": "/proc/nowhere"})
        self.hook("working", env={k: v for k, v in self.env.items() if k != "TMUX_PANE"})  # not in a multiplexer
        self.assertEqual(self.one()["state"], "done")

    def test_zellij_panes_go_by_their_session_too(self):
        env = {k: v for k, v in self.env.items() if k != "TMUX_PANE"}
        for name in ("one", "a/b c"):
            self.hook("working", env={**env, "ZELLIJ_PANE_ID": "3", "ZELLIJ_SESSION_NAME": name})
        self.assertEqual(set(self.reports()), {("zellij", "one:terminal_3"), ("zellij", "a/b c:terminal_3")})

    def test_correcting_a_report(self):
        def fix(*args: object) -> None:
            subprocess.run(["sh", "-c", state.fix_command(*args)], env=self.env, check=True)
        fix("tmux", "%5", "working", 1, "done")  # no files yet
        self.hook("working")
        since = self.age(50)
        for args in (("tmux", "%5", "working", since - 1, "done"), ("tmux", "%6", "working", since, "done"), ("tmux", "%5", "approve", since, "done"), ("tmux", "%5", "working", since, "x; id")):
            fix(*args)
            self.assertEqual(self.one()["state"], "working", args)
        fix("tmux", "%5", "working", since, "done")
        self.assertEqual((self.one()["state"], self.one()["session"]), ("done", SID))
        self.assertGreater(self.one()["since"], since)


class RemoteTest(unittest.TestCase):
    def test_parts_come_back_apart(self):
        parts = {"a": "printf 'no newline'", "b": "false", "c": "echo; echo x", "screen": "printf '%s\\n' '==a==' one '==b==' two"}
        out = subprocess.run(["sh", "-c", remote.join(parts)], capture_output=True, text=True, check=True).stdout
        self.assertEqual(remote.split(out, list(parts)), {"a": "no newline", "b": "", "c": "\nx\n", "screen": "==a==\none\n==b==\ntwo\n"})
        self.assertEqual(remote.split("", ["a", "b"]), {"a": "", "b": ""})

    def test_hosts(self):
        with mock.patch.object(remote, "SSH_USER", "me"), mock.patch.object(config, "problems", []):
            self.assertEqual(remote.parse_hosts("a=192.0.2.1, b=you@box.lan:2222/tmux,c=[2001:db8::1]"), {
                "a": remote.Host("a", "192.0.2.1", "tmux", "me", 22), "b": remote.Host("b", "box.lan", "tmux", "you", 2222),
                "c": remote.Host("c", "2001:db8::1", "tmux", "me", 22)})
            self.assertEqual((config.problems, remote.Host("b", "box.lan", port=2222).known_as), ([], "[box.lan]:2222"))
        for bad in ("", "a=", "a=x y", "me@192.0.2.1", "a=me@192.0.2.1/screen", "a=-oProxyCommand=id", "a=-x@b", "a=192.0.2.1"):
            with mock.patch.object(config, "problems", []):
                self.assertEqual((remote.parse_hosts(bad), len(config.problems)), ({}, 1), bad)

    def test_commands_run_the_same_whatever_the_login_shell(self):
        command = "printf '%s\\n' \"a\\\\b\" \"it's\"; cat; read -r x; echo \"[$x]\"; exit 3"
        for args, given in ((["sh"], remote.script(command)), (["bash", "-c", remote.posix(command)], b"")):
            p = subprocess.run(args, input=given, capture_output=True, check=False)
            self.assertEqual((p.stdout.decode(), p.returncode), ("a\\b\nit's\n[]\n", 3))


class PluginTest(unittest.TestCase):
    def test_multiplexers(self):
        for name, mux in MUXES.items():
            self.assertEqual(name, mux.name)
            self.assertEqual(list(mux.overview_commands(["x"]))[-1], "screens")
            for bad in ("", "x; id", "$(id)", "%1\n"):
                self.assertFalse(mux.valid_pane(bad), bad)

    def test_harnesses(self):
        self.assertEqual(set(PROGRAMS), {p for h in HARNESSES.values() for p in h.programs})
        for name, h in HARNESSES.items():
            self.assertTrue(name == h.name and h.label and h.programs)
            self.assertIsNone(h.parse_dialog("$ ls\n"))
            self.assertEqual(h.real_state("working", ""), "working")
            if h.usage_command:
                self.assertEqual(h.parse_usage(""), {"limits": None, "sessions": {}})

    def test_only_a_transcript_is_needed(self):
        class Small(Harness):
            name, label, programs = "small", "Small", ("small",)

        async def main() -> None:
            h, host = Small(), remote.Host("m", "192.0.2.1")
            self.assertEqual(await h.doing(host, [SID]), {})
            self.assertEqual((await h.replies(host, SID), await h.step(host, SID, "x"), h.rank_commands(await h.commands(host, "/"), "a")), ([], None, []))
            self.assertEqual(await h.to_main(None), {"ok": True, "left": ""})
            self.assertFalse((await h.context(host, SID))["ok"])
            with self.assertRaises(HarnessError):
                await h.answer(None, SID, "q1", [])
        asyncio.run(main())

    def test_answers_that_fit(self):
        q = {"m": False, "pv": False, "o": [["a", ""], ["b", ""]]}
        self.assertEqual(checked_answers([{"p": [1]}], [q]), [{"p": [1], "own": ""}])
        self.assertEqual(checked_answers([{"own": "one\ntwo"}], [q])[0]["own"], "one two")
        for bad in (None, [], [{}], [{"p": [0, 1]}], [{"p": [5]}], [{"p": [0]}, {"p": [0]}]):
            with self.assertRaises(HarnessError):
                checked_answers(bad, [q])


if __name__ == "__main__":
    unittest.main()
