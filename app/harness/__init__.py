"""Harnesses: the coding agents that the reading view knows. One module each, with a subclass
of Harness; add it to HARNESSES below. PLUGINS.md says how to write one.

Only `name`, `label`, `programs` and `transcript` are needed. Everything else has a default
that leaves that feature out for this harness.
"""

import re

from mux import Terminal
from remote import Host


class HarnessError(Exception):
    """Why something couldn't be done, in words for the page."""


class Harness:
    name = ""  # on the page: static/harness-<name>.js, if it has one
    label = ""  # "Claude": what people call it
    programs: tuple[str, ...] = ()  # what the multiplexer says a pane runs
    start = ""  # typed in a new window to start it; "" = the page doesn't offer that
    quits: tuple[str, ...] = ()  # keys that let it save and quit before its window is closed

    # ---- the conversation
    async def transcript(self, host: Host, session: str, offset: int, back: int, mark: int) -> dict | None:
        """What was said since `offset`: {o, items, first, more, back, now}. {} if nothing's new,
        None if it couldn't be read. PLUGINS.md lists the kinds of items."""
        raise NotImplementedError

    async def step(self, host: Host, session: str, step: str) -> dict | None:
        """One step in full, {in, out, diff}, when it's opened."""
        return None

    async def doing(self, host: Host, sessions: list[str]) -> dict:
        """{session: {now, reply}} for the window list."""
        return {}

    async def replies(self, host: Host, session: str) -> list[str]:
        """The latest replies as markdown, oldest first, for Copy."""
        return []

    # ---- what's on its screen
    def topic(self, title: str) -> str:
        """What the session is about, from the terminal's title."""
        return ""

    def real_state(self, state: str, screen: str) -> str:
        """What the hook's state should be, going by the screen."""
        return state

    def parse_dialog(self, screen: str) -> dict | None:
        """A prompt that one key answers: {title, text, options: [{key, label, sub}], cut, left, ask, many}."""
        return None

    def same_dialog(self, a: dict | None, b: dict | None) -> bool:
        return a == b

    # ---- talking to it
    async def to_main(self, term: Terminal) -> dict:
        """Make sure what's typed next reaches the main agent: {ok, left} or {ok, error}."""
        return {"ok": True, "left": ""}

    async def answer(self, term: Terminal, session: str, ask: str, answers: object) -> None:
        """Type answers to the questions in the transcript's "ask" item; HarnessError if it can't."""
        raise HarnessError("answer that in the terminal")

    async def commands(self, host: Host, path: str) -> object:
        """What rank_commands needs for a folder; kept for two minutes."""
        return None

    def rank_commands(self, data: object, q: str) -> list[dict]:
        """/commands for what's typed so far: [{text, hint}]."""
        return []

    # ---- usage
    usage_command = ""  # printed with every overview

    def parse_usage(self, out: str) -> dict:
        """{limits, sessions}: plan windows, and per session its model, context and cost."""
        return {"limits": None, "sessions": {}}

    async def context(self, host: Host, session: str) -> dict:
        """What fills a session's context."""
        return {"ok": False, "error": f"not available for {self.label}"}


def checked_answers(given: object, questions: list[dict]) -> list[dict]:
    """The page's answers, `p` the options picked and `own` your own words, if they fit the questions."""
    if not isinstance(given, list) or len(given) != len(questions) or not questions:
        raise HarnessError("the answers don't fit the questions")
    out = []
    for raw, q in zip(given, questions, strict=True):
        a = raw if isinstance(raw, dict) else {}
        picked = sorted({int(k) for k in a.get("p") or [] if isinstance(k, int) and 0 <= k < len(q["o"])})
        # One line: Enter would send it early.
        own = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", str(a.get("own") or "")).split())[:2000]
        if q["pv"] or not (picked or own) or (not q["m"] and len(picked) + bool(own) > 1):
            raise HarnessError("the answers don't fit the questions")
        out.append({"p": picked, "own": own})
    return out


from harness.claude import ClaudeCode  # noqa: E402

HARNESSES: dict[str, Harness] = {h.name: h for h in (ClaudeCode(),)}
PROGRAMS = {p: h for h in HARNESSES.values() for p in h.programs}  # program in a pane -> its harness
