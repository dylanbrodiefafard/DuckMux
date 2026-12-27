"""Claude's prompts on screen, its state, the transcript for the reading view, completion.

The screens are what Claude Code 2.1.356 drew in a 58-column pane. Run: see test_auth.py.
"""

import json
import os
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
import unittest.mock
from pathlib import Path

os.environ.setdefault("DUCKMUX_URL", "https://term.example.com")
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import remote  # noqa: E402
import server  # noqa: E402
from harness import claude  # noqa: E402
from mux import MUXES, Terminal  # noqa: E402
from told import Told  # noqa: E402

RULE = "─" * 58
DASHES = "╌" * 58
PERMISSION = f"""\
❯ Run this: touch a.txt && chmod 600 a.txt

  ⎿  $ touch a.txt && chmod 600 a.txt

{RULE}
 Bash command
 Create a.txt and set mode 600

{DASHES}
 touch a.txt && chmod 600 a.txt
{DASHES}

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for touch a.txt and chmod
      600 a.txt commands in /home/x/proj
   3. No

 tab to amend · esc to cancel
"""
QUESTION = f"""\
{RULE}
  Ask · Colour
  Which colour?

    1. Red (warm)
       A warm colour.
  ❯ 2. Blue (cool)
       A cool colour.
    3. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel
"""
# In auto mode, Claude Code 2.1.358 in 63 columns.
COUNTING = f"""\
{RULE}
 Bash command
 Clear the old builds

{DASHES}
 │ D=$PWD/out; mkdir -p $D && rm -f $D/*.build; for k in a b;
 │  do W=$(mktemp -d); rmdir $W; done; echo ok
{DASHES}

 │ Dangerous rm operation on possibly-empty variable path:
 │ $D/*.build in `rm -f $D/*.build` (rewrite it as
 │ "${{D:?}}"/*.build or use a literal path)

 ⚠ Claude Code will automatically block this request in 1:58,
 to avoid holding up an unattended session

 Do you want to proceed?
 ❯ 1. Yes
   2. No

 tab to amend · esc to cancel
"""
BOX = f"{RULE}\n❯ \n{RULE}\n"
WORKING = f"❯ Run it\n\n· Spelunking… (3s · ↓ 112 tokens)\n\n{BOX}  ⏵⏵ accept edits on · esc to interrupt · ← for agents\n"
INTERRUPTED = f"❯ Run it\n\n  ⎿  $ sleep 25\n  ⎿  Interrupted · What should Claude do instead?\n\n{BOX}  ⏸ manual mode on\n"
RESUMED = INTERRUPTED.replace(BOX, f"❯ Try again\n\n{BOX}")
SID = "0a1b2c3d-0000-4000-8000-000000000000"
TMUX, HOST = MUXES["tmux"], remote.Host("m", "192.0.2.1")


def row(state: str, since: int) -> str:
    """A window in tmux's list, tagged by the older hook."""
    return f"1\tw\t1\t%5\tclaude\t/home/x\t{state}\t{since}\t{SID}\t1\t✳ Topic\tBash: x\n"


def overview_parts(now: int, rows: str, screen: str = "", files: str = "") -> dict[str, str]:
    shown = "".join(f"\t{line}\n" for line in screen.split("\n"))
    return {**dict.fromkeys(server.overview_parts(TMUX), ""), "state": files, "panes": f"{now}\n{rows}", "shown": "1\n", "screens": f"%5\n{shown}"}


def printed(parts: dict[str, str]) -> str:
    """As the command from remote.join prints it."""
    return "".join(f"\n=={name}==\n{text}" for name, text in parts.items())


def long_prompt(width: int, rows: int, first: int = 1) -> str:
    """A command of 90 lines as Claude Code 2.1.356 shows it: wrapped, and only the end if it doesn't fit."""
    script = ["python3 - <<'E'", *(f"x{i} = 'line {i} of a long script that goes on'" for i in range(first, 91)), "open('made.txt','w').write(x1)", "E"]
    lines = ["─" * width, " Bash command", " Write a file", "", "╌" * width]
    lines += [f" │ {s[i:i + width - 4]}" for s in script for i in range(0, len(s), width - 4)]
    lines += ["╌" * width, "", " Do you want to proceed?", " ❯ 1. Yes"]
    again = "2. Yes, and don’t ask again for: python3 *"
    lines += [f"   {again}"] if width > 50 else [f"   {again[:-2]}", "      *"]
    end = ["   4. No", " tab to amend · esc to cancel"]
    lines += ["   3. Yes, and switch to auto mode · auto mode handles these", "      prompts for you"]
    if len(lines) + len(end) > rows:
        room = rows - len(end) - 1
        end.insert(1, f" ↑ {len(lines) - room} more lines")
        lines = lines[-room:]
    return "\n".join([*lines, *end]) + "\n"


class DialogTest(unittest.TestCase):
    def test_permission(self):
        d = claude.parse_dialog(PERMISSION)
        self.assertEqual(d["title"], "Bash command")
        self.assertIn("touch a.txt && chmod 600 a.txt", d["text"])
        self.assertNotIn("╌", d["text"])
        self.assertEqual([(o["key"], o["label"]) for o in d["options"]],
                         [("1", "Yes"), ("2", "Yes, and don't ask again for touch a.txt and chmod"), ("3", "No")])
        self.assertEqual(d["options"][1]["sub"], "600 a.txt commands in /home/x/proj")

    def test_question_without_the_free_text_option(self):
        d = claude.parse_dialog(QUESTION)
        self.assertEqual([(o["label"], o["sub"]) for o in d["options"]],
                         [("Red (warm)", "A warm colour."), ("Blue (cool)", "A cool colour.")])

    def same(self, a: str, b: str) -> bool:
        return claude.same_dialog(claude.parse_dialog(a), claude.parse_dialog(b))

    def test_same_goes_by_the_content_not_the_cursor(self):
        moved = QUESTION.replace("    1. Red", "  ❯ 1. Red").replace("  ❯ 2. Blue", "    2. Blue")
        self.assertTrue(self.same(QUESTION, moved))
        self.assertFalse(self.same(PERMISSION, PERMISSION.replace(" touch a.txt && chmod", " rm -rf a.txt && chmod")))
        self.assertFalse(self.same(PERMISSION, QUESTION))

    def test_a_long_prompt_is_the_same_at_any_size(self):
        tall, short, narrow = long_prompt(63, 51), long_prompt(63, 27), long_prompt(45, 27)
        d = claude.parse_dialog(short)
        self.assertEqual((d["title"], d["cut"], d["options"][-1]), ("", 81, {"key": "4", "label": "No", "sub": ""}))
        self.assertTrue(d["text"].startswith("x76 = 'line 76"), d["text"][:40])
        for a, b in ((tall, short), (short, tall), (tall, narrow), (narrow, short), (long_prompt(63, 200), short)):
            self.assertTrue(self.same(a, b))
        # Another end, other options, or too little to go by: not the same.
        self.assertFalse(self.same(tall, short.replace("line 88", "line 8")))
        self.assertFalse(self.same(tall, short.replace("python3 *", "rm *")))
        self.assertFalse(self.same(tall, long_prompt(63, 10)))
        # A whole prompt isn't the end of a longer one.
        self.assertFalse(self.same(long_prompt(63, 200), long_prompt(63, 200, first=60)))

    def test_a_countdown_is_not_part_of_the_prompt(self):
        d = claude.parse_dialog(COUNTING)
        self.assertEqual(d["left"], 118)
        self.assertNotIn("block this", d["text"])
        self.assertNotIn("unattended", d["text"])
        self.assertIn("or use a literal path)", d["text"])
        self.assertTrue(d["text"].endswith("Do you want to proceed?"))
        later = COUNTING.replace("1:58", "0:09")
        self.assertTrue(self.same(COUNTING, later))
        # Wrapped elsewhere, on a narrower screen.
        self.assertTrue(self.same(COUNTING, later.replace("this request in 0:09,\n to avoid", "this\n request in 0:09, to avoid")))
        self.assertFalse(self.same(COUNTING, later.replace("echo ok", "echo no")))
        self.assertIsNone(claude.parse_dialog(PERMISSION)["left"])
        self.assertEqual([claude.seconds_left(t) for t in ("2:00", "0:07", "58s", "1m 5s", "2m", "soon", "")], [120, 7, 58, 65, 120, None, None])

    def test_not_a_prompt(self):
        listed = f"● Pick one:\n  1. This\n  2. That\n\n❯ 1. This\n  2. That\n{BOX}  ⏸ manual mode on\n"
        checkboxes = QUESTION.replace("1. Red", "1. [ ] Red").replace("2. Blue", "2. [✔] Blue")
        for screen in ("", WORKING, INTERRUPTED, listed, checkboxes):
            self.assertIsNone(claude.parse_dialog(screen))


class StateTest(unittest.TestCase):
    def test_screen_overrules_a_state_left_behind(self):
        for state, screen, real in (
            ("approve", PERMISSION, "approve"), ("question", QUESTION, "question"),
            ("approve", WORKING, "working"), ("working", WORKING, "working"),
            ("approve", INTERRUPTED, "done"), ("working", INTERRUPTED, "done"),
            ("working", RESUMED, "working"), ("working", "", "working"),
        ):
            self.assertEqual(claude.real_state(state, screen), real, (state, screen[-60:]))

    def overview(self, state: str, since: int, screen: str, files: str = "") -> dict:
        return server.parse_overview(TMUX, overview_parts(1000, row(state, since), screen, files))

    def test_names(self):
        home = "/home/x"
        rows = [  # number, name in tmux, active, pane, program, folder, session, automatic, title
            (1, "claude", 1, "%1", "claude", f"{home}/garden", SID, 1, "✳ Watering timer reset bug"),
            (2, "garden", 1, "%2", "bash", f"{home}/garden", "", 1, "attic"),
            (3, "✳repo", 1, "%3", "claude", f"{home}/docker/solver/repo", SID, 1, "⠂ Cache: copy or move"),
            (4, "claude", 1, "%4", "claude", f"{home}/Tide-Pool-Atlas", SID, 1, "✳ Tide-Pool-Atlas New hire onboarding"),
            (5, "my name", 1, "%5", "claude", f"{home}/garden", SID, 0, "✳ Claude Code"),
            (6, "htop", 1, "%6", "htop", home, "", 1, "attic"),
            (7, "~", 1, "%7", "bash", home, "", 1, "attic"),
            (8, "src", 1, "%8", "bash", f"{home}/src", "", 1, "x"),
            (9, "claude", 1, "%9", "claude", f"{home}/garden", SID, 1, "✳ '/clear' keeps #3")]
        lines = "".join(f"{i}\t{n}\t{a}\t{p}\t{c}\t{d}\t\t\t{s}\t{auto}\t{t}\t\n" for i, n, a, p, c, d, s, auto, t in rows)
        windows = server.parse_overview(TMUX, {**overview_parts(1000, ""), "panes": f"1000\n{lines}", "home": home})["windows"]
        self.assertEqual([(w["name"], w["topic"]) for w in windows], [
            ("garden", "Watering timer reset bug"), ("garden", ""), ("solver", "Cache: copy or move"),
            ("Tide-Pool-Atlas", "New hire onboarding"), ("my name", ""), ("htop", ""), ("~", ""), ("src", ""), ("garden", "'/clear' keeps #3")])
        # The number is there only to tell two of a kind apart.
        self.assertEqual([server.window_label(w, windows) for w in windows[:3]], ["1:garden", "garden", "solver"])
        self.assertEqual(server.folder_name("/", home), "/")

    def test_overview(self):
        o = self.overview("approve", 990, PERMISSION)
        self.assertEqual((o["windows"][0]["dialog"]["title"], o["fixes"]), ("Bash command", []))
        o = self.overview("approve", 990, INTERRUPTED)
        self.assertEqual((o["windows"][0]["state"], o["windows"][0]["dialog"], o["windows"][0]["age"]), ("done", None, 0))
        self.assertEqual(o["fixes"], [{"pane": "%5", "old": "approve", "since": 990, "new": "done"}])
        # The prompt may not be drawn yet.
        self.assertEqual(self.overview("approve", 998, WORKING)["windows"][0]["state"], "approve")

    def test_state_files(self):
        def file(state: str, since: int, **more: str) -> str:
            return json.dumps({"mux": "tmux", "pane": "%5", "harness": "claude", "session": SID, "state": state, "since": since, "msg": "Edit: y", **more}) + "\n"
        window = lambda *a: self.overview(*a)["windows"][0]  # noqa: E731
        w = window("", "", WORKING, file("working", 900))
        self.assertEqual((w["state"], w["since"], w["session"], w["msg"], w["harness"]), ("working", 900, SID, "Edit: y", "claude"))
        # With both, the later one counts; the statusline's session stays known.
        self.assertEqual(window("working", 950, WORKING, file("done", 900))["state"], "working")
        self.assertEqual(window("done", 900, WORKING.replace("esc to interrupt · ", ""), file("done", 950, session=""))["session"], SID)
        # Another pane's, another multiplexer's, and half a file.
        for other in (file("done", 999, pane="%6"), file("done", 999, mux="zellij"), file("done", 999)[:40]):
            self.assertEqual(window("working", 900, WORKING, other)["since"], 900)

    def test_a_screen_cannot_pass_for_another_pane(self):
        self.assertEqual(TMUX.parse_screens("%1\n\ta\n\t%2\n\t--\n%3\n\tb"), {"%1": "a\n%2\n--", "%3": "b"})

    def test_fix_command_takes_only_pane_ids(self):
        fix = {"pane": "%5; reboot", "old": "working", "since": "1", "new": "done"}
        self.assertEqual(server.fix_state_command(TMUX, fix), "true")


class AnswerTest(unittest.IsolatedAsyncioTestCase):
    """Against a stand-in for the machine: a screen, and what the keys do to it."""

    def setUp(self):
        self.since, self.keys, self.after, self.broadcasts = 100, [], WORKING, []

        async def run(host: remote.Host, command: str, limit: float = 10) -> str:
            if "list-panes" in command:
                return printed(overview_parts(200, row("approve", self.since), self.screen))
            if command.startswith("tmux send-keys"):
                self.keys.append(command.split("; ")[0])
                self.screen = self.after
            elif "==tags==" in command:
                return printed({"state": "", "tags": f"approve\t{self.since}\t{SID}\n", "screen": self.screen})
            return self.screen

        async def broadcast(app: dict) -> None:
            self.broadcasts.append(server.public_overview(app)["m"]["windows"][0]["dialog"])

        async def call(host: remote.Host, command: str, limit: float = 10) -> tuple[int, str, str]:
            return 0, await run(host, command), ""

        for owner, name, value in ((remote, "run", run), (remote, "call", call), (server, "broadcast_overview", broadcast), (server, "HOSTS", {"m": HOST})):
            patch = unittest.mock.patch.object(owner, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.app = {"poke": server.asyncio.Event(), "overview": {}, "told": {"sig": None}, "locks": {"m": server.asyncio.Lock()}}

    async def show(self, screen: str) -> dict | None:
        self.screen = screen
        await server.read_overview(self.app, "m")
        return self.app["overview"]["m"]["windows"][0]["dialog"]

    async def answer(self, sig: str, key: str = "1", pane: str = "%5") -> dict:
        return await server.answer_dialog(self.app, "m", {"pane": pane, "key": key, "sig": sig})

    async def test_presses_the_key_and_tells_pages_first(self):
        d = await self.show(PERMISSION)
        self.assertEqual(await self.answer(d["sig"]), {"ok": True})
        self.assertEqual(self.keys, ["tmux send-keys -t %5 1"])
        self.assertEqual([bool(x) for x in self.broadcasts], [True, False])
        self.assertNotIn("asks", self.broadcasts[0])
        w = server.public_overview(self.app)["m"]["windows"][0]
        self.assertEqual((w["topic"], w["runs"], w["harness"]), ("Topic", "claude", "claude"))

    async def test_a_prompt_that_counts_down(self):
        d = await self.show(COUNTING)
        self.assertEqual((await self.show(COUNTING.replace("1:58", "1:54")))["sig"], d["sig"])
        self.assertAlmostEqual(server.public_overview(self.app)["m"]["windows"][0]["dialog"]["left"], 114, delta=1)
        self.screen = COUNTING.replace("1:58", "1:51")
        self.assertEqual(await self.answer(d["sig"], "2"), {"ok": True})
        self.assertEqual(self.keys, ["tmux send-keys -t %5 2"])
        # The time going on doesn't mean that Claude took the key.
        d = await self.show(COUNTING)
        self.after = COUNTING.replace("1:58", "1:49")
        self.assertFalse((await self.answer(d["sig"], "2"))["ok"])

    def told(self) -> Told:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        told = Told(Path(folder.name, "waits.json"))
        told.started = 0  # not the first start ever
        return told

    async def test_a_countdown_alerts_at_once(self):
        pushed = []

        async def notify(app: dict, host: str, w: dict, windows: list) -> None:
            pushed.append(w["pane"])

        self.app.update(notified=self.told(), sockets={})
        self.since = 195  # five seconds ago
        with unittest.mock.patch.object(server, "notify", notify), unittest.mock.patch.object(server, "NTFY_URL", "http://unused.invalid/"):
            for screen, want in ((PERMISSION, []), (COUNTING, ["%5"]), (COUNTING.replace("1:58", "1:50"), ["%5"])):
                await self.show(screen)
                await server.check_alerts(self.app)
                self.assertEqual(pushed, want)
            # Not if you're looking at it.
            pushed.clear()
            self.app.update(notified=self.told(), sockets={1: {"host": "m", "visible": True}})
            await self.show(COUNTING)
            await server.check_alerts(self.app)
            self.assertEqual(pushed, [])

    async def test_a_long_prompt_after_a_resize(self):
        sig = (await self.show(long_prompt(63, 51)))["sig"]
        self.screen = long_prompt(63, 27)
        self.assertEqual(await self.answer(sig), {"ok": True})
        # Read again at another size, it keeps its id and the fullest text.
        sig = (await self.show(long_prompt(63, 27)))["sig"]
        d = await self.show(long_prompt(63, 51))
        self.assertEqual((d["sig"], d["text"][:3]), (sig, "x52"))
        self.assertEqual((await self.show(long_prompt(45, 27)))["text"][:3], "x52")

    async def test_nothing_else_gets_the_key(self):
        sig = (await self.show(PERMISSION))["sig"]
        for screen, args in ((QUESTION, {}), (PERMISSION, {"key": "7"}), (PERMISSION, {"key": "1 Enter"}), (PERMISSION, {"pane": "%5' x"}), (PERMISSION, {"pane": "%6"})):
            await self.show(PERMISSION)
            self.screen = screen
            self.assertFalse((await self.answer(**{"sig": self.app["overview"]["m"]["windows"][0]["dialog"]["sig"], **args}))["ok"], (screen[:30], args))
        self.assertFalse((await self.answer("other"))["ok"])
        # The same words, asked again since.
        sig = (await self.show(PERMISSION))["sig"]
        self.since = 150
        self.assertFalse((await self.answer(sig))["ok"])
        self.assertEqual(self.keys, [])

    async def test_a_prompt_that_is_over_leaves_the_page(self):
        sig = (await self.show(PERMISSION))["sig"]
        self.screen = WORKING
        self.assertEqual(await self.answer(sig), {"ok": False, "error": "Claude isn't asking any more"})
        self.assertIsNone(self.broadcasts[-1])

    async def test_says_when_claude_did_not_react(self):
        sig = (await self.show(PERMISSION))["sig"]
        self.after = PERMISSION
        self.assertFalse((await self.answer(sig))["ok"])
        self.assertEqual(self.app["overview"]["m"]["windows"][0]["dialog"]["sig"], sig)

    async def test_the_next_prompt_has_its_own_id(self):
        sig = (await self.show(PERMISSION))["sig"]
        await self.answer(sig)
        self.assertNotEqual((await self.show(PERMISSION))["sig"], sig)


def ask_screen(head: str, question: str, rows: list[str], foot: str) -> str:
    # A question that wraps has a bar in front of it (Claude Code 2.1.358).
    lines = textwrap.wrap(question, 50)
    shown = [f"  │ {line}" for line in lines] if len(lines) > 1 else [f"  {question}"]
    return "\n".join(["● Some reply", "", "─" * 52, f"  {head}", "", *shown, *rows, "", f"  {foot}", ""])


class Asking:
    """A stand-in for Claude's questions in a terminal: draws them and takes the same keys."""

    def __init__(self, questions: list[dict]):
        self.qs, self.at, self.cursor, self.log = questions, 0, 1, []
        self.on = [set() for _ in questions]
        self.own = [""] * len(questions)
        self.done, self.sent, self.lose = False, None, ""

    def screen(self) -> str:
        if self.done:
            return WORKING
        if self.at == len(self.qs):
            rows = [f"  {q['h']}:  " + ", ".join(self.answer(i)) for i, q in enumerate(self.qs)]
            return ask_screen("Ask  Place ✔   Folders ✔   Submit", "Your answers", [*rows, "", "  ❯ 1. Submit answers", "    2. Cancel"], "enter to select · esc to cancel")
        q, n = self.qs[self.at], len(self.qs[self.at]["o"])
        rows = []
        for i, label in enumerate([*(o[0] for o in q["o"]), self.own[self.at] or "Type something else"], 1):
            tick = f"[{'✔' if i in self.on[self.at] else ' '}] " if q["m"] else ""
            rows.append(f"  {'❯' if self.cursor == i else ' '} {i}. {tick}{label}")
        if q["m"]:
            rows.append(f"  {'❯' if self.cursor == n + 2 else ' '}    {'Next' if len(self.qs) > 1 else 'Submit'}")
        typing = self.cursor == n + 1 and (q["m"] or self.own[self.at] or self.field)
        head = "Ask  Place   Folders   Submit" if len(self.qs) > 1 else f"Ask · {q['h']}"
        return ask_screen(head, q["q"], rows, "enter to submit · esc to cancel" if typing else "enter to select · esc to cancel")

    field = False

    def answer(self, i: int) -> list[str]:
        return [o[0] for k, o in enumerate(self.qs[i]["o"], 1) if k in self.on[i]] + ([self.own[i]] if self.own[i] else [])

    def go(self, to: int) -> None:
        self.at, self.cursor, self.field = to, 1, False
        if to == len(self.qs) and len(self.qs) == 1:
            self.finish()

    def finish(self) -> None:
        self.done, self.sent = True, [self.answer(i) for i in range(len(self.qs))]

    def key(self, key: str, text: str | None = None) -> None:
        self.log.append(text if text is not None else key)
        if self.at == len(self.qs):
            if key == "1":
                self.finish()
            elif key == "Left":
                self.go(self.at - 1)
            return
        q, n = self.qs[self.at], len(self.qs[self.at]["o"])
        if text is not None:
            self.own[self.at] += text.replace(self.lose, "") if self.lose else text
            if q["m"]:
                self.on[self.at].add(n + 1)
        elif key == "Left":
            self.go(max(0, self.at - 1))
        elif key in ("Up", "Down"):
            self.cursor = max(1, min(n + (2 if q["m"] else 1), self.cursor + (1 if key == "Down" else -1)))
            self.field = self.cursor == n + 1
        elif key.isdigit() and q["m"]:
            self.on[self.at] ^= {int(key)}
        elif key == str(n + 1):
            self.cursor, self.field = n + 1, True
        elif key.isdigit():
            self.on[self.at] = {int(key)}
            self.go(self.at + 1)
        elif key == "Enter":
            self.go(self.at + 1)


PLACE = {"h": "Place", "q": "Where should it go?", "m": False, "pv": False, "o": [["Second disk (Recommended)", ""], ["Cloud", ""]]}
FOLDERS = {"h": "Folders", "q": "Which folders?", "m": True, "pv": False, "o": [["Originals", ""], ["Edits", ""], ["Thumbnails", ""]]}


class QuestionsTest(unittest.IsolatedAsyncioTestCase):
    def ask(self, *questions: dict) -> Asking:
        self.claude = Asking(list(questions))
        self.items = [{"k": "a", "t": "Hi"}, {"k": "ask", "id": "q1", "qs": list(questions)}]

        async def run(host: remote.Host, command: str, limit: float = 10) -> str:
            if command.startswith("READ"):
                return json.dumps({"items": self.items})
            lexer = server.shlex.shlex(command, posix=True, punctuation_chars=";")
            lexer.whitespace_split = True
            words = list(lexer)
            for i, word in enumerate(words):
                if word == "send-keys" and words[i + 2] == "%5" and words[i + 3] != "-X":
                    if words[i + 3] == "-l":
                        self.claude.key("", words[i + 5])
                    else:
                        self.claude.key(words[i + 3])
            return self.claude.screen()

        async def nothing(*args: object) -> None:
            pass

        for owner, name, value in ((remote, "run", run), (server, "read_overview", nothing), (server, "HOSTS", {"m": HOST}),
                                   (server.asyncio, "sleep", nothing), (claude, "read_command", lambda *a: "READ")):
            patch = unittest.mock.patch.object(owner, name, value)
            patch.start()
            self.addCleanup(patch.stop)
        self.app = {"poke": server.asyncio.Event(), "overview": {"m": {"windows": [{"pane": "%5", "session": SID, "harness": "claude"}]}}, "locks": {"m": server.asyncio.Lock()}}
        return self.claude

    async def answer(self, *answers: dict, **change: object) -> dict:
        return await server.answer_questions(self.app, "m", {"pane": "%5", "s": SID, "ask": "q1", "answers": list(answers), **change})

    async def test_several_questions(self):
        c = self.ask(PLACE, FOLDERS)
        self.assertEqual(await self.answer({"p": [0]}, {"p": [0, 2], "own": "2 albums, too"}), {"ok": True})
        self.assertEqual(c.sent, [["Second disk (Recommended)"], ["Originals", "Thumbnails", "2 albums, too"]])

    async def test_one_question(self):
        for q, a, want in ((PLACE, {"p": [1]}, ["Cloud"]), (PLACE, {"own": "Tape;\n it's  $HOME"}, ["Tape; it's $HOME"]), (FOLDERS, {"p": [1]}, ["Edits"])):
            c = self.ask(q)
            self.assertEqual(await self.answer(a), {"ok": True}, want)
            self.assertEqual(c.sent, [want])

    async def test_a_question_of_several_lines(self):
        long = {**PLACE, "q": "Your local model server (the container \"solver\") was stopped about 3 hours ago, so the model is offline. May I start it?"}
        for qs, answers, want in (((long,), ({"p": [1]},), [["Cloud"]]), ((long, FOLDERS), ({"p": [1]}, {"p": [0]}), [["Cloud"], ["Originals"]])):
            c = self.ask(*qs)
            self.assertIn("  │ Your local", c.screen())
            self.assertEqual(await self.answer(*answers), {"ok": True})
            self.assertEqual(c.sent, want)

    async def test_starts_over_from_where_the_terminal_was(self):
        c = self.ask(PLACE, FOLDERS)
        c.key("2")
        c.key("1")
        self.assertEqual(await self.answer({"p": [0]}, {"p": [1]}), {"ok": True})
        self.assertEqual(c.sent, [["Second disk (Recommended)"], ["Edits"]])

    async def test_words_begun_in_the_terminal_are_left_alone(self):
        c = self.ask(PLACE)
        c.key("3")
        c.key("", "half a")
        self.assertFalse((await self.answer({"p": [0]}))["ok"])
        self.assertIsNone(c.sent)
        self.assertEqual(c.own, ["half a"])

    async def test_nothing_is_sent_unless_it_arrived_whole(self):
        c = self.ask(PLACE, FOLDERS)
        c.lose = "not "
        r = await self.answer({"own": "do not delete"}, {"p": [0]})
        self.assertIn("didn't arrive whole", r["error"])
        self.assertIsNone(c.sent)

    async def test_only_answers_that_fit_the_open_question(self):
        c = self.ask(PLACE, FOLDERS)
        good = ({"p": [0]}, {"p": [0]})
        for answers, change in ((good, {"ask": "q0"}), (good, {"pane": "%6"}), (good, {"pane": "%5' x"}), (good[:1], {}), (({"p": [0, 1]}, {"p": [0]}), {}),
                                (({"p": [0], "own": "x"}, {"p": [0]}), {}), (({"p": [7]}, {"p": [0]}), {}), (({}, {"p": [0]}), {}), (("x", None), {})):
            self.assertFalse((await self.answer(*answers, **change))["ok"], (answers, change))
        self.items.append({"k": "asked"})
        self.assertEqual((await self.answer(*good))["error"], "Claude isn't asking any more")
        self.assertEqual(c.log, [])

    async def test_nothing_else_gets_the_keys(self):
        c = self.ask(PLACE)
        c.screen = lambda: PERMISSION
        self.assertFalse((await self.answer({"p": [0]}))["ok"])
        self.assertEqual(c.log, [])


def agents_screen(opened: str = "main", cursor: str = "", names: tuple = ("main", "alpha", "beta"), foot: str = "⏵⏵ auto mode on (shift+tab to cycle) · esc to inter…") -> str:
    """As Claude Code 2.1.357 draws it with subagents running."""
    rule = "─" * 52 if opened == "main" else "─" * (49 - len(opened)) + f" @{opened} ─"
    rows = [f"{'❯' if n == cursor else ' '} {'●' if n == opened else '◯'} {n}  Run sleep 150   2s · ↓ 23.5k tokens" for n in names]
    return "\n".join(["● started.", "", rule, "❯\u00a0", "─" * 52, f"  {'↑/↓ to select' if cursor else foot}", "", *rows, ""])


SESSIONS = "\n".join(["Claude Code v2.1.357", "New sessions: Opus 5.6 · high effort", "/home/x", "", "─" * 52, "❯ describe a task for a new session", "─" * 52, "  ⏵⏵ auto mode · enter to return · space to reply", ""])


class MainAgentTest(unittest.IsolatedAsyncioTestCase):
    """What the reading view sends reaches the main agent, whatever the terminal has open."""

    async def back(self, opened: str = "main", cursor: str = "", screen: str = "") -> tuple[dict, list[str]]:
        names, keys = ("main", "alpha", "beta"), []
        at = {"opened": opened, "cursor": cursor, "screen": screen}

        async def run(host: remote.Host, command: str, limit: float = 10) -> str:
            shown = at["screen"] or agents_screen(at["opened"], at["cursor"])
            if "send-keys" in command:
                guard, key = command.split("grep -qE ")[1].split(" && ")[0], command.split("send-keys -t duckmux ")[1].split(";")[0]
                self.assertRegex(shown, server.re.compile(server.shlex.split(guard)[0], server.re.MULTILINE))
                keys.append(key)
                row = names.index(at["cursor"]) if at["cursor"] else -1
                if key == "Escape":
                    self.assertEqual(at["screen"], SESSIONS)  # anywhere else it stops an agent
                    at["screen"] = ""
                elif key == "Enter":
                    at.update(opened=at["cursor"], cursor="")
                elif key == "Down":
                    at["cursor"] = names[min(row + 1, 2)]
                elif key == "Up":
                    at["cursor"] = names[row - 1] if row > 0 else ""
            return at["screen"] or agents_screen(at["opened"], at["cursor"])

        async def nothing(*args: object) -> None:
            pass

        with unittest.mock.patch.object(remote, "run", run), unittest.mock.patch.object(server.asyncio, "sleep", nothing):
            return await claude.to_main_agent(Terminal(HOST, TMUX)), keys

    async def test_ways_back(self):
        for args, left, keys in (((), "", []), (("alpha",), "alpha", ["Down", "Enter"]), (("beta", "beta"), "beta", ["Up", "Up", "Enter"]),
                                 (("main", "alpha"), "", ["Up", "Up"]), (("main", "", SESSIONS), "the list of sessions", ["Escape"])):
            self.assertEqual(await self.back(*args), ({"ok": True, "left": left}, keys), args[:2])

    async def test_nothing_goes_into_a_prompt_or_a_menu(self):
        for screen in (PERMISSION, QUESTION, "just some output", f"{'─' * 58}\n  Select model\n  ❯ 1. Opus\n\n  enter to confirm · esc to cancel"):
            r, keys = await self.back(screen=screen)
            self.assertEqual((r["ok"], keys), (False, []), screen[-60:])

    async def test_a_small_screen_without_the_list(self):
        def small(box: str, foot: str = "⏵⏵ auto mode on (shift+tab to cycle)") -> str:
            return "\n".join(["─" * 19 + " Background sleep task 1 ─", f"❯\u00a0{box}", "─" * 45, f"  {foot}"])
        for box, ok in (("", True), ("Message @general-purpose…", False), ("some draft", False)):
            r, keys = await self.back(screen=small(box))
            self.assertEqual((r["ok"], keys), (ok, []), box)
        self.assertTrue((await self.back(screen=small("some draft", "⏵⏵ auto mode on · esc to inter…")))[0]["ok"])
        self.assertTrue((await self.back(screen=small("some draft") + "\n" * 25))[0]["ok"])
        r = claude.parse_box(small("some draft") + "\n  ◯ main")
        self.assertEqual((r["agent"], r["rows"]), ("Background sleep task 1", 1))

    def test_a_subagents_screen_says_nothing_about_the_state(self):
        screen = agents_screen("alpha").replace("● started.", f"  ⎿  {claude.INTERRUPTED}")
        self.assertEqual(claude.real_state("working", screen), "working")
        self.assertEqual(claude.real_state("approve", agents_screen()), "working")  # cut off, with the list below

    def test_a_named_session_is_not_a_subagent(self):
        screen = "\n".join(["● Hi", "─" * 20 + " My session ─", "❯ ", "─" * 34, "  ⏵⏵ auto mode on · ← for agents"])
        self.assertEqual(claude.parse_box(screen), {"ready": True, "agent": "", "cursor": None, "rows": 0, "sessions": False})


class TranscriptTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = tmp.name
        self.file = Path(tmp.name, ".claude/projects/-home-x", f"{SID}.jsonl")
        self.file.parent.mkdir(parents=True)

    def write(self, *lines: dict) -> None:
        with self.file.open("a") as f:
            f.writelines(json.dumps(x) + "\n" for x in lines)

    def run_script(self, command: str) -> str:
        return subprocess.run(["sh", "-c", command], env={**os.environ, "HOME": self.home},
                              capture_output=True, text=True, check=True).stdout

    def read(self, offset: int = -1, back: int = 10**6, mark: int = -1) -> dict:
        return json.loads(self.run_script(claude.read_command(SID, offset, back, mark)))

    def user(self, content, **extra) -> dict:
        return {"type": "user", "message": {"role": "user", "content": content}, "timestamp": "t", **extra}

    def assistant(self, *blocks: dict) -> dict:
        return {"type": "assistant", "message": {"content": list(blocks)}}

    def test_conversation(self):
        self.write(
            self.user("<local-command-caveat>x</local-command-caveat>", isMeta=True),
            self.user("<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>"),
            self.user("<system-reminder>hidden</system-reminder>Fix it", origin={"kind": "human"}),
            self.assistant({"type": "thinking", "thinking": "hidden"}, {"type": "text", "text": "On it."}),
            self.assistant({"type": "tool_use", "id": "toolu_1", "name": "Edit", "input": {"file_path": "/a/b.py", "old_string": "x"}}),
            self.user([{"type": "tool_result", "tool_use_id": "toolu_1", "is_error": True, "content": "no"}]),
            self.user("<task-notification>hidden</task-notification>", origin={"kind": "task-notification"}),
            {"type": "attachment", "attachment": {"type": "queued_command", "commandMode": "prompt", "prompt": "also this", "origin": {"kind": "human"}}},
            {"type": "attachment", "attachment": {"type": "queued_command", "commandMode": "prompt", "prompt": "hidden", "origin": {"kind": "peer"}}},
            self.user([{"type": "tool_result", "tool_use_id": "q", "content": "x"}], toolUseResult={"answers": {"Which?": "Blue"}}),
            self.user([{"type": "text", "text": "[Request interrupted by user]"}]),
        )
        r = self.read()
        self.assertNotIn("hidden", json.dumps(r))
        self.assertEqual([(i["k"], i.get("t") or i.get("s") or i.get("a")) for i in r["items"]], [
            ("cmd", "/clear"), ("u", "Fix it"), ("a", "On it."), ("tool", "b.py"), ("err", None),
            ("u", "also this"), ("asked", None), ("qa", "Blue"), ("note", "Interrupted")])

    def update(self, text: str, display: str = "updates") -> dict:
        return {**self.assistant({"type": "thinking", "thinking": text, "signature": "x"}), "thinkingDisplay": display}

    def test_progress_updates_are_messages(self):
        step = self.assistant({"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"file_path": "/a/b.py"}})
        self.write(self.user("Go"), self.update(""), self.update("Both work. I'm **deploying** next.\n\n"), step,
                   self.update("hidden", "summarized"), {**self.update("hidden"), "isSidechain": True})
        self.assertEqual([(i["k"], i.get("t")) for i in self.read()["items"]],
                         [("u", "Go"), ("a", "Both work. I'm **deploying** next."), ("tool", None)])
        reply = "Both work. I'm deploying next."
        self.assertEqual(self.doing()[SID], {"now": {"n": "Read", "s": "b.py"}, "reply": reply})
        self.write(self.update("Deployed, checking."), self.update(""))
        self.assertEqual(self.doing()[SID], {"now": {"t": "Deployed, checking."}, "reply": "Deployed, checking."})

    def sends(self, *messages: tuple, keep: int = 5, **extra) -> list[dict]:
        """What Claude Code records of a request: its new messages, then the request."""
        return [*({"type": "api-request-blob", "message": {"role": role, "content": content}} for role, content in messages),
                {"type": "api-request", "keep": keep, "timestamp": "2026-12-25T16:17:23Z", **extra}]

    def step(self, n: int, said: str = "") -> list[dict]:
        update = {"type": "thinking", "thinking": said, "signature": "CAQSlAcKEQgkGAI4AUIJbmFycmF0aW9uEgzTUxV4sZW63MviMawaDBwVScs6"}
        return [*([update] if said else []), {"type": "tool_use", "id": f"toolu_{n}", "name": "Read", "input": {"file_path": f"/a/{n}.py"}}]

    def result(self, n: int, **extra) -> list[dict]:
        return [{"type": "tool_result", "tool_use_id": f"toolu_{n}", "content": "x", **extra}]

    def shown(self, offset: int = -1) -> list[tuple]:
        return [(i["k"], i.get("t") or i.get("s") or i.get("id")) for i in self.read(offset)["items"]]

    def test_messages_that_are_only_in_requests(self):
        long = "I read it all. " + "x" * 80
        self.write(self.user("Go"), self.assistant({"type": "text", "text": long}), self.assistant(*self.step(1)), self.user(self.result(1)),
                   *self.sends(("user", self.result(1))), {"type": "system", "subtype": "compact_boundary"},
                   # Everything again, shortened, and one message that has no line.
                   *self.sends(("user", "Go"), ("assistant", long[:70] + " [The middle was cut]"), ("assistant", self.step(1)),
                               ("user", self.result(1)), ("assistant", self.step(2, "Checking.")), ("user", self.result(2)), keep=0))
        before = [("u", "Go"), ("a", long), ("tool", "1.py"), ("note", "Earlier conversation summarized"), ("a", "Checking."), ("tool", "2.py")]
        self.assertEqual(self.shown(), before)
        self.assertEqual(self.read()["items"][-1]["ts"], 1798215443)
        self.assertEqual(self.doing()[SID], {"now": {"n": "Read", "s": "2.py"}, "reply": "Checking."})
        # As it comes in: the same words again, a step that failed, Claude Code's own steps and hidden reasoning.
        at = self.read()["o"]
        own = {"type": "tool_use", "id": "gettask_1", "name": "GetTask", "input": {}}
        hidden = {"type": "thinking", "thinking": "hidden", "signature": "CAQS2gcKEAgkGAI4AUIIdGhpbmtpbmcSDKSShSnTDN85Q61o"}
        self.write(*self.sends(("assistant", [hidden, *self.step(3, "Checking."), own]), ("user", self.result(3, is_error=True))))
        self.assertEqual(self.shown(at), [("a", "Checking."), ("tool", "3.py"), ("err", "toolu_3")])
        # You answer, and Claude's last message comes with it. Only what you typed is yours.
        at = self.read()["o"]
        note = {"type": "text", "text": "<system-reminder>x</system-reminder>"}
        self.write(*self.sends(("assistant", [{"type": "text", "text": "Done."}]), ("user", [note, {"type": "text", "text": "go on " * 60}])),
                   {"type": "last-prompt", "lastPrompt": ("go on " * 60)[:200] + "…"},
                   *self.sends(("assistant", self.step(4)), ("user", [*self.result(4), {"type": "text", "text": "a report"}])),
                   {"type": "last-prompt", "lastPrompt": ("go on " * 60)[:200] + "…"})
        self.assertEqual(self.shown(at), [("a", "Done."), ("u", ("go on " * 60).strip()), ("tool", "4.py")])
        # Written after all: nothing twice, and it goes on as usual.
        at = self.read()["o"]
        self.write(self.update("Checking."), self.assistant(*self.step(3)), self.assistant({"type": "text", "text": "Done."}), self.user("go on " * 60),
                   self.assistant(*self.step(4)), self.assistant({"type": "text", "text": "Done."}))
        self.assertEqual(self.shown(at), [("a", "Done.")])

    def test_a_request_still_being_written(self):
        self.write(self.user("Go"))
        at = self.read()["o"]
        *messages, request = self.sends(("assistant", self.step(1, "Looking.")))
        self.write(*messages)
        r = self.read(at)
        self.assertEqual((r["items"], r["o"]), ([], at))
        self.write(request)
        self.assertEqual(self.shown(at), [("a", "Looking."), ("tool", "1.py")])

    def test_an_open_question(self):
        asked = {"questions": [{"header": "Keep", "question": "How long?", "multiSelect": False,
                                "options": [{"label": "A month", "description": "Small"}, {"label": "A year", "preview": "x"}]}]}
        self.write(self.user("Go"), self.assistant({"type": "tool_use", "id": "toolu_q", "name": "AskUserQuestion", "input": asked}))
        found = claude.open_question(self.read()["items"])
        self.assertEqual((found["id"], found["qs"]), ("toolu_q", [{"h": "Keep", "q": "How long?", "m": False, "o": [["A month", "Small"], ["A year", ""]], "pv": True}]))
        self.write(self.user([{"type": "tool_result", "tool_use_id": "toolu_q", "is_error": True, "content": "no"}]))
        self.assertIsNone(claude.open_question(self.read()["items"]))

    def test_only_what_is_new(self):
        self.write(self.user("one"))
        first = self.read()
        self.assertEqual(self.run_script(claude.read_command(SID, first["o"], 10**6)), "")
        with self.file.open("a") as f:
            f.write('{"type":"user","mess')  # half a line: still being written
        self.assertEqual(self.read(first["o"])["items"], [])
        self.file.write_text(self.file.read_text()[: first["o"]])
        self.write(self.user("two"))
        later = self.read(first["o"])
        self.assertEqual(([i["t"] for i in later["items"]], later["first"]), (["two"], False))

    def test_long_ones_start_at_the_end(self):
        self.write(*(self.user(f"message {n}") for n in range(900)))
        r = self.read(back=1000)
        self.assertTrue(r["more"])
        self.assertEqual(r["items"][-1]["t"], "message 899")
        self.assertLess(len(r["items"]), 900)

    def test_everything_since_you_left(self):
        self.write(*(self.user(f"message {n} {'x' * 1000}") for n in range(2000)))
        lines, seen = self.file.read_bytes().split(b"\n"), 300
        mark = sum(len(x) + 1 for x in lines[:seen])
        plain = self.read(back=300000)
        self.assertLess(len(plain["items"]), 501)
        r = self.read(back=300000, mark=mark)
        new = [i for i in r["items"] if i["p"] >= mark]
        self.assertEqual((len(new), len(r["items"]), r["more"]), (1700, 1740, True))
        self.assertTrue(new[0]["t"].startswith("message 300 "))
        self.assertGreater(r["back"], 1700 * 1000)  # "Show earlier" goes on from there
        # Little that's new, or a mark that can't be right: as without one.
        for m in (r["o"] - 1000, r["o"], 10**9):
            self.assertLess(len(self.read(back=300000, mark=m)["items"]), 501, m)

    def test_show_earlier_gets_more(self):
        self.write(*(self.user(f"message {n}") for n in range(900)))
        for back, shown, more in ((3 * 10**6, 500, True), (12 * 10**6, 900, False)):
            r = self.read(back=back)
            self.assertEqual((len(r["items"]), r["more"]), (shown, more))

    def test_goes_further_back_past_big_images(self):
        self.write(self.user("the question"), self.user([{"type": "tool_result", "tool_use_id": "x", "content": "A" * 50000}]))
        r = self.read(back=1000)
        self.assertEqual(([i["t"] for i in r["items"]], r["more"]), (["the question"], False))

    def test_items_say_where_they_came_from(self):
        self.write(self.user("one"), {"type": "other"}, self.assistant({"type": "text", "text": "é"}, {"type": "text", "text": "b"}), self.user("two"))
        lines = self.file.read_bytes().split(b"\n")
        at = [sum(len(x) + 1 for x in lines[:n]) for n in range(4)]
        self.assertEqual([i["p"] for i in self.read()["items"]], [at[0], at[2], at[2], at[3]])
        self.assertEqual([i["p"] for i in self.read(at[2])["items"]], [at[2], at[2], at[3]])

    def test_items_say_when(self):
        self.write(self.user("one", timestamp="2026-12-23T10:52:17.324Z"), {"type": "other"},
                   {**self.assistant({"type": "text", "text": "a"}, {"type": "tool_use", "id": "t", "name": "Read", "input": {}}),
                    "timestamp": "2026-12-23T10:53:00Z"}, self.user("no time"))
        self.assertEqual([i["ts"] for i in self.read()["items"]], [1798023137, 1798023180, 1798023180, 0])

    def test_steps_say_when_they_ended(self):
        def at(second: int, line: dict) -> dict:
            return {**line, "timestamp": f"2026-12-23T10:53:{second:02}Z"}
        self.write(at(0, self.user("go")), at(1, self.assistant(*self.step(1))), at(4, self.user(self.result(1))),
                   at(5, self.assistant(*self.step(2))), at(6, self.assistant(*self.step(3))))
        r = self.read()
        self.assertEqual([(i["k"], i["ts"] % 60, i.get("e", 0) % 60) for i in r["items"]],
                         [("u", 0, 0), ("tool", 1, 4), ("tool", 5, 0), ("tool", 6, 0)])
        self.assertLess(abs(r["now"] - time.time()), 60)
        self.write(at(8, self.user(self.result(3))), at(9, self.user(self.result(2, is_error=True))))
        self.assertEqual([(i["k"], i["id"], i["ts"] % 60) for i in self.read(r["o"])["items"]], [("end", "toolu_3", 8), ("err", "toolu_2", 9)])

    def doing(self) -> dict:
        missing = "ffffffff-0000-4000-8000-000000000000"
        return json.loads(self.run_script(claude.doing_command([SID, missing])))

    def test_long_messages_come_without_their_wrapping(self):
        self.write(self.user('\n\n<pasted_content id="f26b">\n1. Glass.\n2. See <pasted_content> & <b>\n</pasted_content id="f26b">\n\n'),
                   self.user('Look at\n\n<pasted_content id="0a1b">\nthis\n</pasted_content id="0a1b">\n'))
        self.assertEqual([(i["k"], i["t"]) for i in self.read()["items"]],
                         [("u", "1. Glass.\n2. See <pasted_content> & <b>"), ("u", "Look at\n\nthis")])
        self.assertEqual(self.doing()[SID], {"now": {"you": "Look at"}})

    def test_doing(self):
        self.assertEqual(self.doing(), {})
        self.write(self.user("Fix **it**"))
        self.assertEqual(self.doing()[SID], {"now": {"you": "Fix it"}})
        self.write(self.assistant({"type": "text", "text": "\n## I'll `look` at [this](https://x.y)\n\nMore"}))
        reply = "I'll look at this"
        self.assertEqual(self.doing()[SID], {"now": {"t": reply}, "reply": reply})
        self.write(self.assistant({"type": "tool_use", "id": "toolu_1", "name": "Read", "input": {"file_path": "/a/b.py"}}),
                   self.user([{"type": "tool_result", "tool_use_id": "toolu_1", "content": "A" * 700000}]),
                   self.user("<task-notification>x</task-notification>", origin={"kind": "task-notification"}))
        self.assertEqual(self.doing()[SID], {"now": {"n": "Read", "s": "b.py"}, "reply": reply})

    def test_no_transcript_yet(self):
        self.assertEqual(self.read()["items"], [])

    def test_step(self):
        self.write(
            self.assistant({"type": "tool_use", "id": "toolu_1", "name": "Edit", "input": {"file_path": "/a/b.py", "old_string": "x"}}),
            self.user([{"type": "tool_result", "tool_use_id": "toolu_1", "content": "done"}],
                      toolUseResult={"filePath": "/a/b.py", "structuredPatch": [{"lines": [" a", "-x", "+y"]}]}))
        step = json.loads(self.run_script(claude.step_command(SID, "toolu_1")))
        self.assertEqual(step, {"in": "file_path: /a/b.py", "out": "done", "diff": ["@ /a/b.py", " a", "-x", "+y", "@"]})


class CompletionTest(unittest.TestCase):
    def test_commands_by_use(self):
        found = [i["text"] for i in claude.rank_commands({"deploy": "Mine"}, {"clear": 9, "config": 2}, "c")]
        self.assertEqual(found[:2], ["/clear", "/config"])
        self.assertEqual(claude.rank_commands({"deploy": "Mine"}, {}, "dep"), [{"text": "/deploy", "hint": "Mine"}])

    def test_files_by_name_first(self):
        files = ["docs/server.md", "app/server.py", "server/readme.txt", "sxexrxvxexr"]
        found = [i["text"] for i in server.rank_files(files, "server")]
        self.assertEqual(found, ["@app/server.py", "@docs/server.md", "@server/readme.txt", "@sxexrxvxexr"])


if __name__ == "__main__":
    unittest.main()
