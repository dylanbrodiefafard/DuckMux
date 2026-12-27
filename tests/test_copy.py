"""The script that reads Claude's replies out of a session transcript.

Run: see test_auth.py (needs aiohttp, so run it in the image).
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault("DUCKMUX_URL", "https://term.example.com")
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import server  # noqa: E402
from harness import claude  # noqa: E402

SID = "0a1b2c3d-0000-4000-8000-000000000000"


def assistant(*blocks: dict, **extra) -> str:
    return json.dumps({"type": "assistant", "message": {"content": list(blocks)}, **extra})


class RepliesTest(unittest.TestCase):
    def replies(self, lines: list[str], sid: str = SID) -> str:
        with tempfile.TemporaryDirectory() as home:
            project = Path(home, ".claude/projects/-home-x")
            project.mkdir(parents=True)
            Path(project, f"{SID}.jsonl").write_text("\n".join(lines) + "\n")
            return subprocess.run(
                [sys.executable, "-c", claude.REPLIES_SCRIPT, sid],
                env={"HOME": home}, capture_output=True, text=True, check=True,
            ).stdout

    def test_only_reply_text_in_order(self):
        out = self.replies([
            json.dumps({"type": "user", "message": {"content": "an \"assistant\" question"}}),
            assistant({"type": "thinking", "thinking": "hidden"}),
            assistant({"type": "text", "text": "first\n\n```json\n{}\n```"}),
            assistant({"type": "tool_use", "name": "Bash", "input": {"command": "ls"}}),
            assistant({"type": "text", "text": "from a subagent"}, isSidechain=True),
            "{ broken \"assistant\"",
            assistant({"type": "text", "text": "second"}, {"type": "text", "text": "third"}),
        ])
        self.assertEqual(json.loads(out), ["first\n\n```json\n{}\n```", "second", "third"])

    def test_keeps_the_latest_30(self):
        out = self.replies([assistant({"type": "text", "text": str(i)}) for i in range(50)])
        self.assertEqual(json.loads(out), [str(i) for i in range(20, 50)])

    def test_unknown_session(self):
        self.assertEqual(self.replies([], "ffffffff-0000-4000-8000-000000000000"), "")


class SessionIdTest(unittest.TestCase):
    def test_bad_session_never_reaches_a_shell(self):
        for sid in ("", "x; rm -rf ~", "../../etc", "$(id)"):
            self.assertEqual(server.state.report("done", "1", sid, "")["session"], "")


if __name__ == "__main__":
    unittest.main()
