"""Claude Code: its prompts on screen, its transcripts, its commands, its usage.

Functions that read what it draws or wrote, scripts that run on the machine itself (over the
page's SSH connection, with only the standard library), and at the end the plugin that puts
them together.
"""

import asyncio
import json
import re
import shlex
from pathlib import Path

import remote
import state
from harness import Harness, HarnessError, checked_answers
from mux import Terminal

# ---------------------------------------------------------------------------
# The screen. Claude Code draws a permission prompt or a question below the last full-width
# rule, as numbered options with ❯ at the current one (recorded in tests/test_claude.py).
# ---------------------------------------------------------------------------
RULE = re.compile(r"^\s*─{10,}\s*$")
OPTION = re.compile(r"^\s*(❯)?\s*(\d)\. (.+)$")
MORE = re.compile(r"^\s*↑ (\d+) more lines?\s*$")  # a prompt taller than the screen shows its end
# Text that wraps has a bar in front of every line.
GUTTER = re.compile(r"^(\s*)│ ?")
# In auto mode Claude Code refuses a prompt by itself after two minutes, and counts down in it
# (seen in 2.1.358). The time isn't part of what's asked: with it, the prompt would be another
# one every second.
COUNTDOWN = re.compile(r"^[ \t]*⚠?\s*Claude\s+Code\s+will\s+automatically\s+block\s+this\s+request\s+in\s+([^,]{1,20}),"
                       r"\s+to\s+avoid\s+holding\s+up\s+an\s+unattended\s+session[ \t]*\n?", re.MULTILINE)
INTERRUPTED = "Interrupted · What should Claude do instead?"


def _lines(screen: str) -> list[str]:
    lines = [line.rstrip() for line in screen.split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    return lines


def seconds_left(text: str) -> int | None:
    """"1:58", "58s" or "1m 58s" in seconds."""
    if m := re.fullmatch(r"(\d+):(\d\d)", text.strip()):
        return int(m[1]) * 60 + int(m[2])
    m = re.fullmatch(r"(?:(\d+) ?m\w*)? ?(?:(\d+) ?s\w*)?", text.strip())
    return int(m[1] or 0) * 60 + int(m[2] or 0) if m and (m[1] or m[2]) else None


def parse_dialog(screen: str) -> dict | None:
    """The prompt waiting for an answer: title, text, options; `cut` if its start is off screen,
    `left` the seconds until Claude Code refuses it by itself, if it says so.

    None for anything else, and for prompts one key can't answer (several choices at once).
    """
    lines = _lines(screen)
    if not lines or "esc to cancel" not in lines[-1]:
        return None
    start = max((i for i, line in enumerate(lines) if RULE.match(line)), default=-1) + 1
    body = [line for line in lines[start:-1] if not MORE.match(line)]
    more = sum(int(m[1]) for line in lines[start:-1] if (m := MORE.match(line)))
    cut = more or int(start == 0)
    # Options are the last run numbered 1, 2, 3…; a list in the question comes before it.
    first = max((i for i, line in enumerate(body) if (m := OPTION.match(line)) and m[2] == "1"), default=-1)
    if first < 0:
        return None
    options: list[dict] = []
    current = 0
    for line in body[first:]:
        m = OPTION.match(line)
        if m and int(m[2]) == len(options) + 1:
            current += bool(m[1])
            options.append({"key": m[2], "label": m[3].strip(), "sub": ""})
        elif line.strip():
            options[-1]["sub"] = f"{options[-1]['sub']} {line.strip()}".strip()
    if current != 1 or len(options) < 2 or any(re.match(r"[\[(][ x✔✓]?[\])]", o["label"]) for o in options):
        return None
    text = [line.strip() if not line.startswith("  ") else line[1:] for line in body[:first]]
    text = [re.sub(r"^\s?│ ?", "", line) for line in text if not re.fullmatch(r"\s*[╌─]+\s*", line)]
    while text and not text[0].strip():
        text.pop(0)
    title = text.pop(0).strip() if text and not cut else ""
    body_text = "\n".join(text).strip("\n")
    countdown = COUNTDOWN.search(body_text)
    asks = flat(" ".join(f"{o['key']} {o['label']} {o['sub']}" for o in options))
    # Free text needs the terminal's own input.
    shown = [o for o in options if not re.match(r"(type something|chat about)", o["label"], re.IGNORECASE)]
    return {"title": title, "text": COUNTDOWN.sub("", body_text), "options": shown, "asks": asks, "cut": cut,
            "left": seconds_left(countdown[1]) if countdown else None, "ask": bool(ASK_HEAD.match("  " + title)), "many": bool(re.match(r"Ask\s{2,}", title))}


def flat(text: str) -> str:
    return re.sub(r"\s+", "", text)


# Questions Claude asks (AskUserQuestion). What they are comes from the transcript, which has
# them while they're still open; the screen only says where Claude is in them.
ASK_HEAD = re.compile(r"^\s{1,4}Ask(?: · |\s{2,})\S")
TICK = re.compile(r"^\[([ x✔✓])\] ?")


def parse_ask(screen: str) -> dict | None:
    """Where Claude is in its questions: the options on screen, what's ticked, the cursor.

    `review` is the page after the last of several questions, `typing` means that letters go
    into an answer of your own, `cut` that the start is off screen.
    """
    lines = _lines(screen)
    start = max((i for i, line in enumerate(lines) if RULE.match(line)), default=-1) + 1
    body = [GUTTER.sub(r"\1", line) for line in lines[start:]]
    cut = start == 0 or any(MORE.match(line) for line in body)
    if not body or "esc to cancel" not in " ".join(line.strip() for line in body[-2:]):
        return None
    if not cut and not ASK_HEAD.match(body[0]):
        return None
    first = max((i for i, line in enumerate(body) if (m := OPTION.match(line)) and m[2] == "1"), default=-1)
    if first < 0:
        return None
    options: list[dict] = []
    foot = cursor = ""
    for line in body[first:]:
        m = OPTION.match(line)
        if m and int(m[2]) == len(options) + 1:
            tick = TICK.match(m[3])
            options.append({"text": TICK.sub("", m[3]).strip(), "on": bool(tick and tick[1] != " ")})
            cursor = m[2] if m[1] else cursor
        elif end := re.match(r"^\s*(❯)?\s*(Next|Submit)$", line):
            cursor = "end" if end[1] else cursor
        elif foot or re.match(r"^\s*(enter|space|←/→|↑/↓) ", line):
            foot = f"{foot} {line.strip()}".strip()
        elif line.strip():
            options[-1]["text"] += " " + line.strip()
    return {"text": flat(" ".join(body[:first])), "options": options, "cursor": cursor, "cut": cut,
            "typing": foot.startswith(("enter to submit", "enter to confirm")),
            "review": len(options) == 2 and options[0]["text"] == "Submit answers"}


def shows(ask: dict | None, question: dict) -> bool:
    """Whether this question of Claude's is the one on screen."""
    if not ask or ask["review"] or len(ask["options"]) != len(question["o"]) + 1:
        return False
    if not all(flat(o["text"]).startswith(flat(label)) for o, (label, _) in zip(ask["options"], question["o"], strict=False)):
        return False
    return ask["cut"] or flat(question["q"]) in ask["text"]


def same_dialog(a: dict | None, b: dict | None) -> bool:
    """Whether two readings show the same prompt, whatever the size of the screen was.

    Lines wrap differently, and a prompt taller than the screen only shows its end: then
    all of what the shorter reading shows has to be the end of the other.
    """
    if not a or not b or a["asks"] != b["asks"]:
        return False
    short, long = sorted((a, b), key=lambda d: len(flat(d["title"] + d["text"])))
    one, other = flat(short["title"] + short["text"]), flat(long["title"] + long["text"])
    return one == other or (bool(short["cut"]) and len(one) >= 60 and other.endswith(one))


# Subagents: a list under the message box, main first, ● for the one on screen, ❯ while the
# arrow keys are in the list. With a subagent open, the line above the box ends in its name.
AGENT_ROW = re.compile(r"^(❯| ) ([●◯]) (\S+)")
BOX_RULE = re.compile(r"^─{8,}")  # may have the name of the session or agent in it
NAMED_RULE = re.compile(r"^─+ @?(.+?) ─+$")
LIST_ROOM = 20  # rows a terminal needs to have the list on it


def parse_box(screen: str) -> dict:
    """Where a message would go. `ready`: there's a message box. `agent`: the subagent it
    would reach, "" for the main one, None if a small screen doesn't say. `cursor`: the row of the list of agents the arrow keys
    are on. `sessions`: it's the screen with all sessions, where text starts a new one."""
    lines = _lines(screen)
    rules = [i for i, line in enumerate(lines) if BOX_RULE.match(line)]
    if not rules or parse_dialog(screen) or parse_ask(screen) or any("esc to cancel" in line for line in lines[rules[-1]:]):
        return {"ready": False, "agent": "", "cursor": None, "rows": 0, "sessions": False}
    sessions = any(line.startswith("New sessions: ") for line in lines[:4]) or "enter to return" in lines[-1]
    rows = [m for line in lines[rules[-1] + 1:] if (m := AGENT_ROW.match(line))]
    if not rows or rows[0][3] != "main":
        rows = []
    name = NAMED_RULE.match(lines[rules[-2]]) if len(rules) > 1 else None
    box = " ".join(lines[rules[-2] + 1: rules[-1]]) if len(rules) > 1 else ""
    agent: str | None = ""
    if rows:
        if rows[0][2] != "●":
            agent = next((r[3] for r in rows if r[2] == "●"), name[1] if name else "a subagent")
    elif m := re.match(r"^❯\s*Message @(.+?)…$", box):
        agent = m[1]
    elif name and box.strip("❯ \u00a0") and screen.count("\n") < LIST_ROOM and not any("esc to inter" in line for line in lines[rules[-1]:]):
        agent = None  # the name may be the session's or a subagent's
    return {"ready": True, "agent": agent, "cursor": next((i for i, r in enumerate(rows) if r[1] == "❯"), None), "rows": len(rows), "sessions": sessions}


def real_state(state: str, screen: str) -> str:
    """What the hook's state should be, going by the screen.

    No hook runs when you press Esc, or when an approved command starts: the state stays
    at "working" or "approve" long after that's over.
    """
    lines = _lines(screen)
    if not lines or parse_dialog(screen) or "esc to cancel" in lines[-1]:
        return state
    rules = [i for i, line in enumerate(lines) if BOX_RULE.match(line)]
    if parse_box(screen)["agent"] != "":
        return state  # what's on screen is a subagent's
    # Cut off on a narrow screen, and the list of agents comes below it.
    if any("esc to inter" in line for line in lines[rules[-1] + 1 if rules else -2:]):
        return "working" if state in ("approve", "question") else state
    if len(rules) < 2:
        return state
    above = lines[: rules[-2]]  # the message box sits between the last two rules
    last_int = max((i for i, line in enumerate(above) if INTERRUPTED in line), default=-1)
    last_msg = max((i for i, line in enumerate(above) if re.match(r"^❯ \S", line)), default=-1)
    return "done" if last_int > last_msg else state


# ---------------------------------------------------------------------------
# The transcript, for the reading view: ~/.claude/projects/*/<session>.jsonl, one JSON
# object per line, appended to as things happen.
# ---------------------------------------------------------------------------
# What a tool call is about, in a few words, and what Claude said. Shared by the scripts below.
SUMMARY = r"""
import base64, re

def unwrap(t):
    # Claude Code puts long messages, which this page pastes, between tags on their own lines.
    return re.sub(r'^</?pasted_content id="\w+">[ \t]*$\n?', "", t, flags=re.M)

def summary(name, i):
    for key in ("description", "command", "file_path", "pattern", "query", "url", "skill", "prompt"):
        if isinstance(i.get(key), str) and i[key].strip():
            v = i[key].strip().split("\n")[0]
            return (os.path.basename(v) if key == "file_path" else v)[:140]
    return ""

def said(d, b):
    # Many of the messages between steps are progress updates, which Claude Code (seen in
    # 2.1.355) stores as thinking marked "updates". Reasoning is stored empty; any other
    # kind of thinking stays out.
    if b.get("type") == "text":
        return (b.get("text") or "").strip()
    if b.get("type") == "thinking" and (d.get("thinkingDisplay") == "updates" or d.get("type") == REQUEST and narration(b)):
        return (b.get("thinking") or "").strip()
    return ""

# Claude Code also records what it sends to the API: each new message of the conversation as
# an "api-request-blob", then the "api-request". It can hold the usual lines back until
# the turn ends (seen in 2.1.358, from an automatic compaction on), and until then a message
# is only there, from the next request on. These records don't say how thinking is displayed, but its signature does.
REQUEST = "api-request-blob"

def narration(b):
    try:
        return b"narration" in base64.b64decode(str(b.get("signature"))[:64] + "==")
    except ValueError:
        return False

def blocks(d):
    content = (d.get("message") or {}).get("content")
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    # Claude Code adds steps of its own ("gettask_…"), which Claude didn't take.
    return [b for b in content or [] if isinstance(b, dict) and not str(b.get("id") or "").startswith("gettask_")]
"""
READ_SCRIPT = SUMMARY + r"""
import datetime, glob, json, os, re, sys, time
sid, off, back, mark = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
files = glob.glob(os.path.expanduser("~/.claude/projects/*/" + sid + ".jsonl"))
if not files:
    print(json.dumps({"o": 0, "items": [], "more": False, "first": True}))
    sys.exit()
with open(files[0], "rb") as f:
    size = f.seek(0, 2)
    first = off < 0 or off > size
    if first and 0 <= mark <= size:
        # Back to where you left off, with a little of what came before it.
        back = max(back, min(size - mark + 500000, 10**8))
    while True:
        start = max(0, size - back) if first else off
        f.seek(start)
        data = f.read()
        # Images sit in the transcript too, so a few megabytes can be very few messages.
        if not first or not start or data.count(b'"assistant"') + data.count(b'"user"') >= 300:
            break
        back *= 2
more = first and start > 0
if more:
    cut = data.find(b"\n") + 1
    start, data = start + cut, data[cut:]
end = data.rfind(b"\n") + 1
items = []
# What was written before, to tell which messages of a request are news.
with open(files[0], "rb") as f:
    f.seek(max(0, start - 10000000))
    before = f.read(start - f.tell())
if len(before) < start:
    before = before[before.find(b"\n") + 1:]

def clean(t):
    t = unwrap(re.sub(r"<system-reminder>.*?</system-reminder>", "", t, flags=re.S))
    return re.sub(r"\x1b\[[0-9;]*m", "", t).strip()

def user(t):
    t = clean(t)
    m = re.match(r"<command-name>(.*?)</command-name>", t, re.S)
    if m:
        args = re.search(r"<command-args>(.*?)</command-args>", t, re.S)
        items.append({"k": "cmd", "t": (m[1] + " " + (args[1] if args else "")).strip()[:500]})
    elif t.startswith("<bash-input>"):
        items.append({"k": "cmd", "t": "! " + re.sub(r"</?bash-input>", "", t)[:500]})
    elif t.startswith("[Request interrupted"):
        items.append({"k": "note", "t": "Interrupted"})
    elif re.match(r"<[a-z]+(-[a-z]+)+>", t):
        out = re.sub(r"</?[a-z-]+>", "", t).strip()
        if out and "stdout" in t[:30]:
            items.append({"k": "out", "t": out[:4000]})
    elif t:
        items.append({"k": "u", "t": t[:20000]})

def seconds(iso):
    try:
        return int(datetime.datetime.fromisoformat(str(iso).replace("Z", "+00:00")).timestamp())
    except ValueError:
        return 0

def questions(i):
    out = []
    for q in (i.get("questions") if isinstance(i.get("questions"), list) else [])[:4]:
        if not isinstance(q, dict):
            return []
        o = [x for x in q.get("options") or [] if isinstance(x, dict)][:8]
        out.append({"h": str(q.get("header", ""))[:60], "q": str(q.get("question", ""))[:2000], "m": bool(q.get("multiSelect")),
                    "o": [[str(x.get("label", ""))[:300], str(x.get("description", ""))[:1000]] for x in o],
                    "pv": any(x.get("preview") for x in o)})
    return out

known, borrowed = set(), []  # what Claude did so far; what was shown from a request
sent, asked = [], ""  # the request being read; the last thing in it that you may have typed

def key(d, b):
    # Compaction shortens long messages in the middle, so their start has to do.
    return b.get("id") if b.get("type") == "tool_use" else said(d, b)[:60]

def yours(t):
    return "you: " + " ".join(clean(t).split())[:60]

def tool(b):
    items.append({"k": "tool", "id": b.get("id", ""), "n": b.get("name", ""), "s": summary(b.get("name"), b.get("input") or {})})

def ended(tid):
    # When a step was over ("e" on the step, or an item of its own if it came earlier).
    for item in reversed(items):
        if item.get("id") == tid and item["k"] == "tool":
            item.setdefault("e", ts)
            return
    if not first:
        items.append({"k": "end", "id": tid})

def request(whole):
    # Shows the messages of a request that have no line of their own. After a compaction it
    # has the whole conversation again: what's new comes after the last message we know.
    global asked
    asked, last, mine = "", -1, {}
    for n, (_, d) in enumerate(sent):
        if d["message"].get("role") == "assistant":
            keys = [key(d, b) for b in blocks(d) if key(d, b)]
            # Steps have an id of their own; the same words can come twice.
            mine[n] = [b["id"] for b in blocks(d) if b.get("type") == "tool_use" and b.get("id")] or keys
            if any(k in known for k in mine[n]):
                last = n
            known.update(keys)
    if whole and last < 0:
        last = len(sent)
    news = [n for n in mine if n > last and mine[n] != ["No response requested."]]
    for n, (where, d) in enumerate(sent):
        since = len(items)
        for b in blocks(d) if news and n >= news[0] else []:
            if n in mine:
                if n in news and key(d, b):
                    borrowed.append(key(d, b))
                    if b.get("type") == "tool_use":
                        tool(b)
                    else:
                        items.append({"k": "a", "t": said(d, b)[:100000]})
            elif b.get("type") == "tool_result" and b.get("is_error") and b.get("tool_use_id") in borrowed:
                items.append({"k": "err", "id": b["tool_use_id"]})
            elif b.get("type") == "tool_result" and b.get("tool_use_id") in borrowed:
                ended(b["tool_use_id"])
            elif b.get("type") == "text" and clean(b.get("text") or ""):
                asked = b["text"]
        for item in items[since:]:
            item.update({"p": where, "ts": ts})
    sent.clear()

done, pos, ts = 0, start - len(before), 0
for raw in (before + data[:end]).split(b"\n"):
    # Where in the file each item came from ("p"), so the page knows which are new, and
    # when it was written ("ts").
    for item in items[done:]:
        item.setdefault("p", at)
        item.setdefault("ts", ts)
    if pos == start:
        items.clear()
    done, at, pos = len(items), pos, pos + len(raw) + 1
    # Of what came before only the messages count, and your own are never long lines.
    if at < start and (b'"tool_result"' in raw or b'"user"' in raw and b'"assistant"' not in raw and len(raw) > 100000):
        continue
    line = raw.decode(errors="replace")
    if '"api-request' in line[:400] or '"last-prompt"' in line[:400]:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        kind = d.get("type")
        if kind == REQUEST and isinstance(d.get("message"), dict):
            sent.append((at, d))
        elif kind == "api-request":
            ts = seconds(d.get("timestamp", ""))
            request(whole=not d.get("keep"))
        elif kind == "last-prompt" and asked:
            # Requests have more in your name than what you typed; this says what that was.
            if yours(str(d.get("lastPrompt") or "").rstrip("…")) == yours(asked):
                borrowed.append(yours(asked))
                user(asked)
            asked = ""
        if kind in (REQUEST, "api-request", "last-prompt"):
            continue
    if '"user"' not in line and '"assistant"' not in line and "queued_command" not in line and "compact_boundary" not in line:
        continue
    try:
        d = json.loads(line)
    except ValueError:
        continue
    kind, ts = d.get("type"), seconds(d.get("timestamp", ""))
    if d.get("isSidechain") or d.get("isMeta") or d.get("isCompactSummary"):
        continue
    if kind == "system" and d.get("subtype") == "compact_boundary":
        items.append({"k": "note", "t": "Earlier conversation summarized"})
    elif kind == "attachment":
        a = d.get("attachment") or {}
        human = (a.get("origin") or {}).get("kind", "human") == "human"
        if a.get("type") == "queued_command" and a.get("commandMode") == "prompt" and human:
            p = a.get("prompt")
            if isinstance(p, list):
                p = "\n".join(b.get("text", "") for b in p if isinstance(b, dict))
            user(str(p or ""))
    elif kind in ("user", "assistant"):
        content = (d.get("message") or {}).get("content")
        if kind == "user" and (d.get("origin") or {}).get("kind", "human") != "human":
            continue
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        result = d.get("toolUseResult")
        if isinstance(result, dict) and isinstance(result.get("answers"), dict):
            items.append({"k": "asked"})
            for q, a in result["answers"].items():
                items.append({"k": "qa", "q": str(q)[:2000], "a": (", ".join(map(str, a)) if isinstance(a, list) else str(a))[:2000]})
        for b in content or []:
            t = b.get("type")
            k = key(d, b) if kind == "assistant" else yours(b.get("text") or "") if t == "text" else ""
            if k in borrowed:  # written after all, and already shown
                borrowed.remove(k)
                continue
            if k and kind == "assistant":
                known.add(k)
            if t == "text" and kind == "user":
                user(b.get("text", ""))
            elif kind == "assistant" and said(d, b):
                items.append({"k": "a", "t": said(d, b)[:100000]})
            elif t == "image":
                items.append({"k": "u", "t": "[Image]"})
            elif t == "tool_use" and b.get("name") == "ExitPlanMode" and (b.get("input") or {}).get("plan"):
                items.append({"k": "a", "t": str(b["input"]["plan"])[:100000]})
            elif t == "tool_use" and b.get("name") == "AskUserQuestion":
                items.append({"k": "ask", "id": b.get("id", ""), "qs": questions(b.get("input") or {})})
            elif t == "tool_use":
                tool(b)
            elif t == "tool_result" and b.get("is_error"):
                items.append({"k": "err", "id": b.get("tool_use_id", "")})
            elif t == "tool_result":
                ended(b.get("tool_use_id", ""))
for item in items[done:]:
    item.setdefault("p", at)
    item.setdefault("ts", ts)
if sent and sent[0][0] >= start and not any(i["p"] > sent[0][0] for i in items):
    end = sent[0][0] - start  # a request still being written: next time
# "Show earlier" asks for more bytes each time, and gets more messages with them.
most = 500 * max(1, int(sys.argv[3]) // 3000000)
skip = len(items) - most if first else 0
if skip > 0 and 0 <= mark <= size:  # but always all that's new, if it was read
    skip = min(skip, max(0, sum(i["p"] < mark for i in items) - 40))
if skip > 0:
    items, more = items[skip:], True
print(json.dumps({"o": start + end, "items": items, "more": more, "first": first, "back": back, "now": time.time()}))
"""

# One step in full, fetched when it's opened: what went in, what came out, what it changed.
STEP_SCRIPT = r"""
import glob, json, os, sys
sid, tid = sys.argv[1:3]
out = {"in": "", "out": "", "diff": []}
for path in glob.glob(os.path.expanduser("~/.claude/projects/*/" + sid + ".jsonl")):
    for line in open(path, errors="replace"):
        if tid not in line:
            continue
        try:
            d = json.loads(line)
        except ValueError:
            continue
        content = (d.get("message") or {}).get("content")
        for b in content if isinstance(content, list) else []:
            if b.get("type") == "tool_use" and b.get("id") == tid:
                i = b.get("input") or {}
                skip = ("old_string", "new_string", "replace_all", "description")
                if "command" in i:
                    out["in"] = str(i["command"])
                else:
                    out["in"] = "\n".join(k + ": " + (v if isinstance(v, str) else json.dumps(v)) for k, v in i.items() if k not in skip)
            elif b.get("type") == "tool_result" and b.get("tool_use_id") == tid:
                c = b.get("content")
                out["out"] = c if isinstance(c, str) else "\n".join(x.get("text", "[" + str(x.get("type")) + "]") for x in c or [])
                r = d.get("toolUseResult")
                if isinstance(r, dict):
                    parts = [(r.get("filePath"), r.get("structuredPatch"))]
                    parts += [(f.get("filePath"), f.get("hunks")) for f in (r.get("bashEditDiff") or {}).get("files") or []]
                    for name, hunks in parts:
                        if hunks:
                            out["diff"].append("@ " + str(name).replace(os.path.expanduser("~"), "~"))
                            for h in hunks:
                                out["diff"] += h.get("lines") or []
                                out["diff"].append("@")
out["in"], out["out"], out["diff"] = out["in"][:20000], out["out"][:20000], [str(x)[:500] for x in out["diff"][:800]]
print(json.dumps(out))
"""
# What some sessions are at, for the window list: the last thing that happened ("now") and
# the first line of the last reply. Reads each transcript from its end.
DOING_SCRIPT = SUMMARY + r"""
import glob, json, os, re, sys

def first_line(t):
    for line in t.split("\n"):
        line = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", line.strip())
        line = re.sub(r"^(#+|>|[-*+]|\d+\.)\s+|[*`]+", "", line).strip()
        if line and not re.fullmatch(r"[-|:\s]+", line):
            return line[:160]
    return ""

def look(path):
    with open(path, "rb") as f:
        size, back = f.seek(0, 2), 300000
        while True:
            f.seek(max(0, size - back))
            lines = f.read().split(b"\n")
            whole = back >= size
            out = {}
            for raw in reversed(lines if whole else lines[1:]):
                if b'"user"' not in raw and b'"assistant"' not in raw:
                    continue
                try:
                    d = json.loads(raw)
                except ValueError:
                    continue
                kind = d.get("type")
                if kind == REQUEST and (d.get("message") or {}).get("role") == "assistant":
                    kind = "assistant"
                if kind not in ("user", "assistant") or d.get("isSidechain") or d.get("isMeta") or d.get("isCompactSummary"):
                    continue
                if kind == "user" and (d.get("origin") or {}).get("kind", "human") != "human":
                    continue
                content = (d.get("message") or {}).get("content")
                if isinstance(content, str):
                    content = [{"type": "text", "text": content}]
                for b in reversed(content or []):
                    text = said(d, b)
                    if kind == "assistant" and b.get("type") == "tool_use" and b.get("name") != "AskUserQuestion":
                        out.setdefault("now", {"n": b.get("name", ""), "s": summary(b.get("name"), b.get("input") or {})})
                    elif kind == "assistant" and text:
                        out.setdefault("now", {"t": first_line(text)})
                        out["reply"] = first_line(text)
                        return out
                    elif text:
                        text = re.sub(r"<system-reminder>.*?</system-reminder>", "", text, flags=re.S)
                        text = unwrap(text).strip()
                        if text and not text.startswith(("<", "[Request interrupted")):
                            out.setdefault("now", {"you": first_line(text)})
            if whole or back > 2e7:
                return out
            back *= 8

found = {}
for sid in sys.argv[1:]:
    for path in glob.glob(os.path.expanduser("~/.claude/projects/*/" + sid + ".jsonl"))[:1]:
        try:
            found[sid] = look(path)
        except OSError:
            pass
print(json.dumps(found))
"""
TOOL_ID = re.compile(r"[A-Za-z0-9_-]{4,100}")


def read_command(session: str, offset: int, back: int, mark: int = -1) -> str:
    """Prints nothing when the transcript hasn't grown past offset. Without an offset it reads
    the last `back` bytes, or more to have everything after `mark`."""
    same = f'[ "$(wc -c ~/.claude/projects/*/{session}.jsonl 2>/dev/null | {{ read -r n _; echo "$n"; }})" = {offset} ] || ' if offset > 0 else ""
    return f"{same}python3 -c {shlex.quote(READ_SCRIPT)} {session} {offset} {back} {mark}"


def open_question(items: list[dict]) -> dict | None:
    """The question Claude is still waiting on, from the messages of a transcript."""
    found = None
    for i in items:
        if i["k"] == "ask":
            found = i
        elif i["k"] in ("asked", "u", "cmd") or (found and i["k"] == "err" and i["id"] == found["id"]):
            found = None
    return found


def doing_command(sessions: list[str]) -> str:
    return f"python3 -c {shlex.quote(DOING_SCRIPT)} {' '.join(map(shlex.quote, sessions))}"


def step_command(session: str, tool_id: str) -> str:
    return f"python3 -c {shlex.quote(STEP_SCRIPT)} {session} {shlex.quote(tool_id)}"


# ---------------------------------------------------------------------------
# Completion in the message box: /commands.
# ---------------------------------------------------------------------------
# From https://code.claude.com/docs/en/commands (2026-12). The machine's own commands and
# skills are added to these, and what you use most comes first.
COMMANDS = {
    "add-dir": "Add a working directory", "background": "Detach as a background agent",
    "batch": "Large changes in parallel worktrees", "branch": "Branch the conversation",
    "btw": "Side question, not kept in history", "cd": "Move to another directory",
    "clear": "Start a new conversation", "code-review": "Review the diff for bugs",
    "compact": "Summarize to free context", "config": "Settings", "context": "What fills the context",
    "copy": "Copy the last reply", "debug": "Troubleshoot this session", "deep-research": "Research report with sources",
    "diff": "Working tree changes", "doctor": "Diagnose the setup", "effort": "Reasoning effort",
    "exit": "Quit Claude Code", "export": "Conversation as plain text", "fast": "Toggle fast mode",
    "focus": "Only the last prompt and result", "fork": "Copy to a background session",
    "goal": "Work until a condition is met", "help": "Help", "hooks": "Hook configuration",
    "init": "Create CLAUDE.md", "insights": "Report on recent sessions", "login": "Sign in", "loop": "Repeat a prompt",
    "mcp": "MCP servers", "memory": "Memory files", "model": "Switch model", "permissions": "Tool permissions",
    "plan": "Plan before working", "plugin": "Plugins", "recap": "One-line session summary",
    "reload-skills": "Rescan skills", "rename": "Rename the session", "restart": "Restart to update",
    "resume": "Resume a conversation", "rewind": "Go back in the conversation", "run": "Run the app to check a change",
    "schedule": "Scheduled tasks", "security-review": "Security review of the changes",
    "ship": "Commit, push, open a PR", "simplify": "Clean up changed code", "skills": "List skills",
    "status": "Status", "steward": "Watch a PR and push fixes", "subtask": "Background subagent",
    "tasks": "Background work", "theme": "Color theme", "usage": "Plan limits and cost",
    "verify": "Check changes in the running app", "workflows": "Workflow progress",
}

COMMANDS_SCRIPT = r"""
import collections, glob, json, os, re, sys
home, here = os.path.expanduser("~"), sys.argv[1]
custom, used = {}, collections.Counter()
bases = [home]
while here.startswith(home + "/"):
    bases.append(here)
    here = os.path.dirname(here)
for base in bases:
    for path in glob.glob(base + "/.claude/commands/*.md") + glob.glob(base + "/.claude/skills/*/SKILL.md"):
        name = os.path.basename(os.path.dirname(path)) if path.endswith("/SKILL.md") else os.path.basename(path)[:-3]
        head = open(path, errors="replace").read(3000)
        m = re.search(r"^description:\s*[\"']?(.+)", head, re.M)
        custom[name] = m[1].strip(" \"'")[:80] if m else ""
try:
    for line in open(home + "/.claude/history.jsonl", errors="replace"):
        m = re.search(r'"display":\s*"/([a-z][\w:-]*)', line)
        if m:
            used[m[1]] += 1
except OSError:
    pass
print(json.dumps({"custom": custom, "used": used}))
"""


def commands_command(path: str) -> str:
    return f"python3 -c {shlex.quote(COMMANDS_SCRIPT)} {shlex.quote(path)}"


def rank_commands(custom: dict, used: dict, q: str) -> list[dict]:
    known = {**COMMANDS, **{str(k): str(v) for k, v in custom.items()}}
    q = q.lower()
    hits = [n for n in known if q in n.lower()]
    hits.sort(key=lambda n: (not n.lower().startswith(q), -int(used.get(n, 0)), n))
    return [{"text": "/" + n, "hint": known[n]} for n in hits[:12]]


# ---------------------------------------------------------------------------
# Its latest replies, for Copy. Claude Code draws on the alternate screen: the multiplexer has
# no history for it, and long tool calls are cut with "…".
# ---------------------------------------------------------------------------
REPLIES_SCRIPT = """
import json, pathlib, sys
files = list(pathlib.Path.home().glob(".claude/projects/*/" + sys.argv[1] + ".jsonl"))
if not files:
    sys.exit()
with files[0].open("rb") as f:
    size = f.seek(0, 2)
    f.seek(max(0, size - 8_000_000))
    lines = f.read().decode(errors="replace").splitlines()
out, room = [], 300_000
for line in reversed(lines):
    if '"assistant"' not in line:
        continue
    try:
        d = json.loads(line)
    except ValueError:
        continue
    if d.get("type") != "assistant" or d.get("isSidechain"):
        continue
    blocks = (d.get("message") or {}).get("content")
    for b in reversed(blocks if isinstance(blocks, list) else []):
        text = b.get("text", "").strip() if b.get("type") == "text" else ""
        if text:
            out.append(text)
            room -= len(text)
    if len(out) >= 30 or room < 0:
        break
print(json.dumps(out[::-1]))
"""


# ---------------------------------------------------------------------------
# Usage, from what host/duckmux-statusline saved: plan windows, then the sessions touched in the
# last day, one JSON object per line.
# ---------------------------------------------------------------------------
CONTEXT_SCRIPT = (Path(__file__).parent / "claude_context.py").read_text()
USAGE_COMMAND = (
    "cat \"$HOME/.cache/claude-usage/limits.json\" 2>/dev/null; echo; "
    "find \"$HOME/.cache/claude-usage/sessions\" -name '*.json' -mmin -1440 -exec awk 1 {} + 2>/dev/null"
)


def num(v, low: float = 0, high: float = 1e12) -> float | None:
    return float(v) if isinstance(v, int | float) and not isinstance(v, bool) and low <= v <= high else None


def parse_limits(text: str) -> dict | None:
    """limits.json: {"updated", "five_hour": {"used_percentage", "resets_at"}, "seven_day": ...}."""
    try:
        d = json.loads(text.strip() or "null")
    except ValueError:
        return None
    if not isinstance(d, dict) or num(d.get("updated")) is None:
        return None
    out = {"updated": int(d["updated"])}
    for key in ("five_hour", "seven_day"):
        w = d.get(key)
        if isinstance(w, dict) and num(w.get("used_percentage"), 0, 1000) is not None and num(w.get("resets_at")):
            out[key] = {"pct": w["used_percentage"], "resets": int(w["resets_at"])}
    return out


def parse_sessions(text: str) -> dict:
    """Session files from claude-statusline, by id; only the fields the page shows."""
    out = {}
    for line in text.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if not isinstance(d, dict) or not state.SESSION_ID.fullmatch(str(d.get("id", ""))):
            continue
        ctx = d.get("context") if isinstance(d.get("context"), dict) else {}
        lines = d.get("lines") if isinstance(d.get("lines"), list) else []
        out[d["id"]] = {
            "updated": int(num(d.get("updated")) or 0),
            "model": str(d.get("model", ""))[:40],
            "effort": str(d.get("effort", ""))[:20],
            "tokens": int(num(ctx.get("tokens")) or 0),
            "size": int(num(ctx.get("size")) or 0),
            "pct": num(ctx.get("used_pct"), 0, 1000),
            "cost": num(d.get("cost_usd")),
            "lines": [int(num(x) or 0) for x in lines[:2]],
            "cache_expires": int(num(d.get("cache_expires")) or 0),
        }
    return out


# ---------------------------------------------------------------------------
# Typing into it
# ---------------------------------------------------------------------------
IN_TERMINAL = "it was started in the terminal, finish it there"


async def drive_questions(term: Terminal, questions: list[dict], answers: list[dict]) -> None:
    several = len(questions) > 1

    async def look(*keys: str, text: str = "", unscroll: bool = False) -> dict | None:
        out = await term.screen(*keys, text=text, unscroll=unscroll)
        if out is None:
            raise HarnessError("couldn't reach the window")
        return parse_ask(out)

    async def press(key: str, done, why: str = "Claude didn't react, finish it in the terminal", text: str = "") -> dict | None:
        now = await look(*([key] if key else []), text=text)
        for _ in range(12):
            if done(now):
                return now
            await asyncio.sleep(0.2)
            now = await look()
        raise HarnessError(why)

    def at(now: dict | None, q: dict) -> bool:
        # With its start off screen only the options tell, so they have to be this question's alone.
        return shows(now, q) and not (now["cut"] and sum(shows(now, x) for x in questions) > 1)

    # Scrolled back, the multiplexer itself would take the keys.
    now = await look(unscroll=True)
    if not now:
        raise HarnessError("Claude isn't asking any more")
    # To the first question. In a text field ← moves the cursor, so out of that first.
    for _ in range(10):
        if at(now, questions[0]) and not now["typing"]:
            break
        before = now
        key = "Up" if now["typing"] else "Left"
        if key == "Left" and not several:
            raise HarnessError(IN_TERMINAL)
        now = await press(key, lambda n, b=before: n is not None and n != b, IN_TERMINAL)
    else:
        raise HarnessError(IN_TERMINAL)

    async def answer(now: dict | None, q: dict, a: dict, after: dict | None) -> dict | None:
        """Answer the question on screen and go on to the next, or to the page after the last."""
        if not at(now, q):
            raise HarnessError(IN_TERMINAL)
        own_key, last = str(len(q["o"]) + 1), now["options"][-1]
        if not last["text"].startswith("Type something") or last["on"]:
            raise HarnessError(IN_TERMINAL)

        def moved(n: dict | None) -> bool:
            if not several:
                return n is None
            return n is not None and (at(n, after) if after else n["review"])

        async def down_to(where: str, now: dict) -> dict:
            for _ in range(len(q["o"]) + 3):
                if now["cursor"] == where:
                    return now
                now = await press("Down", lambda n, was=now["cursor"]: at(n, q) and n["cursor"] != was)
            raise HarnessError(IN_TERMINAL)

        if q["m"]:
            for k, option in enumerate(now["options"][:-1]):
                if option["on"] != (k in a["p"]):
                    now = await press(str(k + 1), lambda n, k=k: at(n, q) and n["options"][k]["on"] == (k in a["p"]))
        if a["own"]:
            if q["m"]:  # its number would only tick it
                now = await down_to(own_key, now)
            else:
                now = await press(own_key, lambda n: at(n, q) and n["typing"] and n["cursor"] == own_key)
            now = await press("", lambda n: at(n, q) and flat(n["options"][-1]["text"]) == flat(a["own"]),
                              "your own words didn't arrive whole, finish it in the terminal", text=a["own"])
            if q["m"] and not now["options"][-1]["on"]:
                raise HarnessError("your own words weren't ticked, finish it in the terminal")
        if q["m"]:
            now = await down_to("end", now)
        return await press("Enter" if q["m"] or a["own"] else str(a["p"][0] + 1), moved)

    for q, a, after in zip(questions, answers, [*questions[1:], None], strict=True):
        now = await answer(now, q, a, after)

    if several:
        page = now["text"]
        wanted = [w for q, a in zip(questions, answers, strict=True) for w in [*(q["o"][k][0] for k in a["p"]), a["own"]] if w]
        if now["cut"] or not all(flat(re.sub(r" \(Recommended\)$", "", w)) in page for w in wanted):
            raise HarnessError("check your answers in the terminal, then submit them there")
        await press("1", lambda n: n is None)


async def to_main_agent(term: Terminal) -> dict:
    """Make sure that what's typed next on the page's terminal reaches Claude's main agent.

    With a subagent open, Claude Code sends messages to that one. Esc would stop it, so the way
    back is to pick "main" in the list under the box. Each key is only pressed if the screen
    still shows what it's for. `left` is what was open instead.
    """
    async def look(key: str = "", when: str = "") -> dict | None:
        out = await term.screen(*([key] if key else []), when=when, gap=0.12, limit=5)
        return None if out is None else parse_box(out)

    left, misses, box = "", 0, await look()
    for _ in range(30):
        if box is None:
            return {"ok": False, "error": "couldn't reach the window"}
        if not box["ready"]:
            # A prompt that was just answered takes a moment to go.
            misses += 1
            if misses > 6:
                return {"ok": False, "error": "Claude is showing something else, look in the terminal"}
            await asyncio.sleep(0.2)
            box = await look()
        elif box["sessions"]:
            left = "the list of sessions"
            box = await look("Escape", "^New sessions: |enter to return")
        elif box["agent"] is None or (box["agent"] and not box["rows"]):
            return {"ok": False, "error": "the terminal is too small to tell which agent is open, look there"}
        elif box["agent"]:
            left = box["agent"]
            if box["cursor"] is None:
                box = await look("Down", "^  ◯ main")
            else:
                box = await look(*(("Up", "^❯ (●|◯) ") if box["cursor"] else ("Enter", "^❯ ◯ main")))
        elif box["cursor"] is not None:
            # The arrow keys are in the list, where x stops an agent and Enter opens it.
            box = await look("Up", "^❯ (●|◯) ")
        else:
            return {"ok": True, "left": left}
    return {"ok": False, "error": f"couldn't get back from {left or 'the list of agents'}, look in the terminal"}


async def printed_json(host: remote.Host, command: str, limit: float) -> object:
    """What a script on the machine printed; None if it failed."""
    try:
        return json.loads(await remote.run(host, command, limit=limit) or "")
    except ValueError:
        return None


class ClaudeCode(Harness):
    name = "claude"
    label = "Claude"
    programs = ("claude",)
    start = "claude"
    quits = ("C-c", "C-c")  # its "press again to exit"
    usage_command = USAGE_COMMAND

    async def transcript(self, host: remote.Host, session: str, offset: int, back: int, mark: int) -> dict | None:
        out = await remote.run(host, read_command(session, offset, back, mark), limit=20)
        if out is None:
            return None
        try:
            return json.loads(out)
        except ValueError:
            return {}

    async def step(self, host: remote.Host, session: str, step: str) -> dict | None:
        return await printed_json(host, step_command(session, step), 20) if TOOL_ID.fullmatch(step) else None

    async def doing(self, host: remote.Host, sessions: list[str]) -> dict:
        found = await printed_json(host, doing_command(sessions), 6)
        return found if isinstance(found, dict) else {}

    async def replies(self, host: remote.Host, session: str) -> list[str]:
        found = await printed_json(host, f"python3 -c {shlex.quote(REPLIES_SCRIPT)} {shlex.quote(session)}", 10)
        return [str(t) for t in found] if isinstance(found, list) else []

    def topic(self, title: str) -> str:
        # "✳ Low-power sensor"
        text = re.sub(r"^[^\w\s\"'(/~.@#$]+\s+", "", title).strip()
        return "" if text.lower() in ("claude", "claude code") else text

    def real_state(self, state: str, screen: str) -> str:
        return real_state(state, screen)

    def parse_dialog(self, screen: str) -> dict | None:
        return parse_dialog(screen)

    def same_dialog(self, a: dict | None, b: dict | None) -> bool:
        return same_dialog(a, b)

    async def to_main(self, term: Terminal) -> dict:
        return await to_main_agent(term)

    async def answer(self, term: Terminal, session: str, ask: str, answers: object) -> None:
        read = await self.transcript(term.host, session, -1, 300_000, -1) or {}
        found = open_question(read.get("items", []))
        if not found:
            raise HarnessError("Claude isn't asking any more")
        if found["id"] != ask:
            raise HarnessError("it's a different question now")
        await drive_questions(term, found["qs"], checked_answers(answers, found["qs"]))

    async def commands(self, host: remote.Host, path: str) -> object:
        return await printed_json(host, commands_command(path), 8) or {"custom": {}, "used": {}}

    def rank_commands(self, data: object, q: str) -> list[dict]:
        return rank_commands(data["custom"], data["used"], q)

    def parse_usage(self, out: str) -> dict:
        first, _, rest = out.partition("\n")
        return {"limits": parse_limits(first), "sessions": parse_sessions(rest)}

    async def context(self, host: remote.Host, session: str) -> dict:
        out = await remote.run(host, f"python3 -c {shlex.quote(CONTEXT_SCRIPT)} {shlex.quote(session)}", limit=20)
        try:
            return json.loads(out or "")
        except ValueError:
            return {"ok": False, "error": "couldn't read that session"}
