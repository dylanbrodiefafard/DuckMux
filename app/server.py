"""DuckMux: a phone-friendly view of the terminal sessions on your machines.

Each browser connection is one `ssh -tt` into a host that attaches the page's own view of
that host's sessions. The browser draws the terminal with xterm.js and sends keys, text
from a compose box, and its size.

What depends on the terminal multiplexer is in `mux/`, what depends on the coding agent in
`harness/`. Nothing here should know either.

This is shell access to every configured host: keep it behind the owner-only
login and off the internet (see README.md). login.py checks every request.
"""

import asyncio
import contextlib
import fcntl
import hashlib
import json
import logging
import os
import pty
import re
import secrets
import shlex
import signal
import struct
import subprocess
import termios
import time
from pathlib import Path

import aiohttp
from aiohttp import WSMsgType, web

import config
import login
import remote
import state
from harness import HARNESSES, PROGRAMS, Harness, HarnessError
from mux import MAX_SCROLL, MUXES, Mux, Terminal
from push import Push
from remote import Host

log = logging.getLogger("duckmux")

STATIC = Path(__file__).parent / "static"
ORIGIN = config.URL
PORT = config.number("PORT", 8000)

# Bracketed paste: multi-line text arrives as one paste, so Claude Code and the
# shell don't run each line as it comes in.
PASTE_START, PASTE_END = b"\x1b[200~", b"\x1b[201~"
# Pause between the pasted text and Enter. Without it, Claude Code can count the
# Enter as part of the paste and leave the message unsent.
ENTER_DELAY = 0.08
PANE_POLL = 1.5
MAX_INPUT = 256 * 1024
CAPTURE_LINES = 3000
STT_URL = config.get("STT_URL").rstrip("/")  # speech to text, OpenAI's API; without it there's no microphone button
STT_MODEL = config.get("STT_MODEL")
MAX_AUDIO = 12 * 1024 * 1024  # ~6 min of 16 kHz mono 16-bit
MAX_UPLOAD = 40 * 1024 * 1024
UPLOAD_DIR = "$HOME/.cache/duckmux/uploads"  # on the host; files older than 7 days are pruned
OVERVIEW_POLL = 4
NTFY_URL = config.get("NTFY_URL")  # e.g. http://ntfy:80; for when no device has notifications on
NTFY_TOPIC = config.get("NTFY_TOPIC", "duckmux")
NOTIFY_AFTER = config.number("NOTIFY_AFTER", 60)  # seconds an agent waits before a notification
# Something of yours that follows the page's theme: a command that gets its name (mocha, latte),
# and a file that holds the name, for a switch made elsewhere. Both on every machine.
THEME_COMMAND, THEME_FILE = config.get("THEME_COMMAND"), config.get("THEME_FILE")
COLOURS = dict(w.partition("=")[::2] for w in config.words("COLOURS"))  # machine -> colour, for the page


HOSTS = remote.parse_hosts(config.get("HOSTS"), frozenset(MUXES))


def mux_of(host: Host) -> Mux:
    return MUXES[host.mux]


def set_winsize(fd: int, rows: int, cols: int) -> None:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def _make_controlling_tty() -> None:
    # Runs in the child after setsid(): the pty becomes ssh's terminal, so it
    # gets SIGWINCH on resize and SIGHUP when the page goes away.
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def clamp(value, low: int, high: int, default: int) -> int:
    try:
        return max(low, min(high, int(value)))
    except (TypeError, ValueError):
        return default


def reads_secret(stty: str) -> bool:
    """`stty -a` of a terminal where a program waits for a password: whole lines, no echo.

    Shells, editors and Claude Code turn echo off too, but read key by key (-icanon).
    """
    flags = stty.replace(";", " ").split()
    return "icanon" in flags and "-echo" in flags


async def pane_state(host: Host) -> dict | None:
    """Window size, what the pane on the page runs and where, and what its agent is doing."""
    mux = mux_of(host)
    parts = {"state": state.READ_COMMAND, "pane": mux.pane_command}
    return parse_pane(mux, remote.split(await remote.run(host, remote.join(parts)) or "", list(parts)))


def parse_pane(mux: Mux, parts: dict[str, str]) -> dict | None:
    info = mux.parse_pane(parts["pane"])
    if not info:
        return None
    pane, tags, stty = info.pop("pane"), info.pop("tags"), info.pop("stty")
    harness = PROGRAMS.get(info["cmd"])
    # Reports stay behind when the agent quits.
    report = state.newest(state.parse(parts["state"]).get((mux.name, pane)), tags) if harness else {}
    return {**info, "harness": harness.name if harness else "", "claude": report.get("state", ""),
            "session": report.get("session", ""), "secret": reads_secret(stty)}


# ---------------------------------------------------------------------------
# Shell suggestions: the host's shell history (bash, zsh, fish) plus file names from the pane's
# directory. Only as current as the shell writes it: zsh and bash by default when they exit.
# ---------------------------------------------------------------------------
HISTORY_TTL = 4.0
HISTORY_LINES = 30000
MAX_SUGGESTIONS = 10
_history: dict[str, tuple[float, list[tuple[str, int, int]]]] = {}
_history_locks: dict[str, asyncio.Lock] = {}


HISTORY_FILES = {"bash": "~/.bash_history", "zsh": '"${ZDOTDIR:-$HOME}/.zsh_history"', "fish": "~/.local/share/fish/fish_history"}


def parse_history(shell: str, text: str) -> list[str]:
    """The commands in a shell's history file, oldest first."""
    if shell == "fish":  # "- cmd: ls", then "  when: …"
        return [line[7:].replace("\\n", " ").replace("\\\\", "\\") for line in text.split("\n") if line.startswith("- cmd: ")]
    if shell == "zsh":  # ": 1766860000:0;ls", or just the command
        lines = [re.sub(r"^: \d+:\d+;", "", line) for line in text.split("\n")]
    else:  # with HISTTIMEFORMAT, a line with the time comes first
        lines = [line for line in text.split("\n") if not re.fullmatch(r"#\d+", line)]
    return [line for line in lines if line.strip()]


async def history_entries(host: Host) -> list[tuple[str, int, int]]:
    """Unique commands as (command, last position, count), most recent first."""
    lock = _history_locks.setdefault(host.name, asyncio.Lock())
    async with lock:
        cached = _history.get(host.name)
        if cached and time.monotonic() - cached[0] < HISTORY_TTL:
            return cached[1]
        parts = {name: f"tail -n {HISTORY_LINES} {path} 2>/dev/null" for name, path in HISTORY_FILES.items()}
        found = remote.split(await remote.run(host, remote.join(parts) + "; true") or "", list(parts))
        seen: dict[str, list[int]] = {}
        # The shell you use most comes last, so its commands count as the most recent.
        for pos, command in enumerate(c for out in sorted((parse_history(name, text) for name, text in found.items()), key=len) for c in out):
            entry = seen.setdefault(command, [0, 0])
            entry[0] = pos + 1
            entry[1] += 1
        entries = sorted(((c, p, n) for c, (p, n) in seen.items()), key=lambda e: -e[1])
        _history[host.name] = (time.monotonic(), entries)
        return entries


def rank_history(entries: list[tuple[str, int, int]], q: str) -> list[str]:
    if not entries:
        return []
    newest = entries[0][1]

    def score(e: tuple[str, int, int]) -> float:
        _, last, count = e
        recency = 1.0 - (newest - last) / max(newest, 1)
        return recency + 0.3 * min(count, 30) / 30

    if not q.strip():
        return [c for c, _, _ in entries[:MAX_SUGGESTIONS]]
    prefix = sorted((e for e in entries if e[0].startswith(q) and e[0] != q), key=score, reverse=True)
    low = q.lower()
    contains = sorted(
        (e for e in entries if low in e[0].lower() and not e[0].startswith(q)), key=score, reverse=True
    )
    return [c for c, _, _ in prefix[:MAX_SUGGESTIONS]] + [c for c, _, _ in contains[:MAX_SUGGESTIONS]]


async def path_completions(host: Host, path: str, token: str) -> list[str]:
    """Files and directories (with a trailing /) starting with token, from path."""
    script = (
        f"cd -- {shlex.quote(path)} 2>/dev/null || exit 0; "
        f"T={shlex.quote(token)}; "
        'case "$T" in "~/"*) T="$HOME/${T#\\~/}";; esac; '
        'n=0; for f in "$T"*; do [ -e "$f" ] || continue; [ -d "$f" ] && f="$f/"; '
        'case "$f" in "$HOME"/*) f="~${f#"$HOME"}";; esac; '
        'printf "%s\\n" "$f"; n=$((n + 1)); [ $n -lt 30 ] || break; done'
    )
    out = await remote.run(host, script) or ""
    return sorted({line for line in out.split("\n") if line})


async def suggestions(host: Host, q: str, path: str) -> list[dict]:
    token = q.rsplit(" ", 1)[1] if " " in q else ""
    want_paths = bool(path and token and not token.startswith("-"))
    hist, paths = await asyncio.gather(
        history_entries(host),
        path_completions(host, path, token) if want_paths else asyncio.sleep(0, result=[]),
    )
    ranked = rank_history(hist, q)
    items: list[dict] = [{"text": c, "kind": "history"} for c in ranked[:5]]
    base = q[: len(q) - len(token)]
    items += [{"text": base + p, "kind": "path"} for p in paths if base + p != q][:5]
    items += [{"text": c, "kind": "history"} for c in ranked[5:]]
    seen, unique = set(), []
    for it in items:
        if it["text"] not in seen:
            seen.add(it["text"])
            unique.append(it)
    return unique[:MAX_SUGGESTIONS]


async def capture(host: Host) -> dict | None:
    """The pane as text for Copy, and the agent's latest replies if one runs there."""
    mux = mux_of(host)
    parts = {"state": state.READ_COMMAND, "tags": mux.tags_command(""), "pane": mux.capture_command(CAPTURE_LINES)}
    out = await remote.run(host, remote.join(parts), limit=15)
    if out is None:
        return None
    found = remote.split(out, list(parts))
    shown = mux.parse_capture(found["pane"])
    lines = [line.rstrip() for line in shown["text"].split("\n")]
    while lines and not lines[-1]:
        lines.pop()
    harness, replies = PROGRAMS.get(shown["cmd"]), []
    if harness:
        session = state.newest(state.parse(found["state"]).get((mux.name, shown["pane"])), mux.parse_tags(found["tags"]))["session"]
        replies = await harness.replies(host, session) if session else []
    return {"t": "capture", "width": clamp(shown["width"], 1, 10000, 80), "text": "\n".join(lines), "replies": replies}


async def index(request: web.Request) -> web.StreamResponse:
    return web.FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-cache"})


def service_worker() -> str:
    """app/sw.js with the list of the page's files and a version that changes when any does."""
    template = (Path(__file__).parent / "sw.js").read_text()
    files = sorted(p for p in STATIC.rglob("*") if p.is_file() and p.suffix and not p.name.startswith("LICENSE"))
    digest = hashlib.sha256(template.encode())
    for p in files:
        digest.update(p.relative_to(STATIC).as_posix().encode() + b"\0" + p.read_bytes())
    urls = ["/"] + [f"/static/{p.relative_to(STATIC).as_posix()}" for p in files if p.name != "index.html"]
    return template.replace("__VERSION__", digest.hexdigest()[:16]).replace("__FILES__", json.dumps(urls))


async def service_worker_js(request: web.Request) -> web.Response:
    return web.Response(text=request.app["sw"], content_type="text/javascript", headers={"Cache-Control": "no-cache"})


async def hosts(request: web.Request) -> web.Response:
    return web.json_response({
        "hosts": list(HOSTS),
        "harnesses": [{"name": h.name, "label": h.label, "start": bool(h.start)} for h in HARNESSES.values()],
        "settings": {"mic": bool(STT_URL), "themes": bool(THEME_COMMAND), "colours": COLOURS, "logout": isinstance(request.app["login"], login.Password)},
    })


async def speech_to_text(request: web.Request) -> web.Response:
    """Forward a WAV recording from the page's microphone button to the speech service."""
    if not STT_URL:
        raise web.HTTPNotFound(text="no speech service")
    if request.headers.get("Origin") != ORIGIN:
        raise web.HTTPForbidden(text="bad origin")
    audio = await request.read()
    if not audio:
        raise web.HTTPBadRequest(text="no audio")
    form = aiohttp.FormData()
    form.add_field("file", audio, filename="speech.wav", content_type="audio/wav")
    form.add_field("response_format", "json")
    if STT_MODEL:
        form.add_field("model", STT_MODEL)
    try:
        async with request.app["http"].post(f"{STT_URL}/v1/audio/transcriptions", data=form) as resp:
            body = await resp.text()
            if resp.status != 200:
                log.warning("stt answered %s: %s", resp.status, body[:200])
                raise web.HTTPBadGateway(text="speech service error")
            return web.Response(text=body, content_type="application/json")
    except aiohttp.ClientError as e:
        log.warning("stt unreachable: %s", e)
        raise web.HTTPBadGateway(text="speech service unreachable") from e


# ---------------------------------------------------------------------------
# Overview: every window on every host, with what its agent is doing. One watcher polls all
# hosts, whether or not a page is open, and notifies you when one waits for you.
# ---------------------------------------------------------------------------


def home_path(path: str) -> str:
    """A path from the settings as shell text; ~/ is your home there."""
    return f'"$HOME"/{shlex.quote(path[2:])}' if path.startswith("~/") else shlex.quote(path)


def overview_parts(mux: Mux) -> dict[str, str]:
    own = mux.overview_commands(sorted(PROGRAMS))
    return {
        "state": state.READ_COMMAND,
        "home": 'printf %s "$HOME"',
        "theme": f"cat {home_path(THEME_FILE)} 2>/dev/null" if THEME_FILE else "true",
        **{f"usage-{h.name}": h.usage_command for h in HARNESSES.values() if h.usage_command},
        **own,  # ends with the screens
    }


SHELLS = {"bash", "zsh", "sh", "fish", "dash", "ssh", "tmux", "zellij"}
NOTIFY_STATES = {"approve", "question", "done"}
STATE_SETTLE = 5  # seconds
STATE_TEXT = {"approve": "needs approval", "question": "has a question", "done": "is waiting for you"}


PLAIN_FOLDERS = {"repo", "src", "app", "code", "main"}


def folder_name(path: str, home: str) -> str:
    """What to call a window in that folder."""
    path = path.rstrip("/")
    if path == home:
        return "~"
    parent, _, last = path.rpartition("/")
    return parent.rpartition("/")[2] or last if last in PLAIN_FOLDERS and parent != home else last or "/"


def topic(harness: Harness, title: str, name: str) -> str:
    """What a session is about, without the folder's name: that's already next to it."""
    text = harness.topic(title)
    if text.lower().startswith(name.lower() + " "):
        text = text[len(name) + 1 :].lstrip(" :-–—")
        text = text[:1].upper() + text[1:]
    return text[:100]


def window_label(w: dict, windows: list[dict]) -> str:
    """Its name, with its number only if there's another one like it."""
    twins = [x for x in windows if x["name"] == w["name"] and (x["cmd"] in PROGRAMS) == (w["cmd"] in PROGRAMS)]
    return f"{w['index']}:{w['name']}" if len(twins) > 1 else w["name"]


def parse_overview(mux: Mux, parts: dict[str, str]) -> dict:
    o = mux.parse_overview(parts)
    now, reports, fixes, home = o["now"], state.parse(parts["state"]), [], parts["home"].strip()
    windows: dict[int, dict] = {}
    for p in o["panes"]:
        w = windows.setdefault(p["win"], {"index": p["win"], "name": p["name"], "cmd": "", "path": "", "runs": "", "harness": "", "state": "",
                                          "since": 0, "msg": "", "pane": "", "session": "", "topic": ""})
        harness = PROGRAMS.get(p["cmd"])
        if p["active"]:
            w["cmd"], w["path"], w["runs"] = p["cmd"], p["path"], harness.name if harness else ""
            # Yours if you renamed it.
            if not p["named"] and p["path"] and (harness or p["cmd"] in SHELLS - {"ssh", "tmux", "zellij"}):
                w["name"] = folder_name(p["path"], home)
        # A report on a pane that's back at a shell is left over from a crash.
        if not harness:
            continue
        report = state.newest(reports.get((mux.name, p["pane"])), p["tags"])
        # The session running in this window. The active pane wins.
        if p["active"] or not w["harness"]:
            w["harness"] = harness.name
        if report["session"] and (p["active"] or not w["session"]):
            w["session"], w["title"] = report["session"], p["title"]
        doing, since, msg, screen = report["state"], report["since"] or now, report["msg"], o["screens"].get(p["pane"])
        # Give a prompt time to be drawn before the screen overrules the hook.
        if doing and screen is not None and now - since >= STATE_SETTLE:
            real = harness.real_state(doing, screen)
            if real != doing:
                fixes.append({"pane": p["pane"], "old": doing, "since": report["since"], "new": real})
                doing, since, msg = real, now, ""
        if doing and state.URGENCY[doing] > state.URGENCY.get(w["state"], 0):
            w["state"], w["msg"], w["pane"], w["since"] = doing, msg, p["pane"], since
            w["harness"] = harness.name
            w["dialog"] = harness.parse_dialog(screen or "") if doing in ("approve", "question") else None
    for w in windows.values():
        title = w.pop("title", "")
        w["topic"] = topic(HARNESSES[w["harness"]], title, w["name"]) if title else ""
        w["age"] = max(0, now - w["since"]) if w["state"] else 0
    usage = {h.name: h.parse_usage(parts[f"usage-{h.name}"]) for h in HARNESSES.values() if h.usage_command}
    theme = parts["theme"].strip()
    return {
        "ok": True,
        "now": now,
        "windows": sorted(windows.values(), key=lambda w: w["index"]),
        "clients": o["clients"],
        "web_window": o["web_window"],
        "prefix": o["prefix"],
        "home": home,
        "theme": theme if THEME_NAME.fullmatch(theme) else None,
        # The page shows one harness's plan limits: the first that has them.
        "limits": next((u["limits"] for u in usage.values() if u["limits"]), None),
        "sessions": {k: v for u in usage.values() for k, v in u["sessions"].items()},
        "fixes": fixes,
    }


def public_dialog(d: dict | None) -> dict | None:
    if not d:
        return None
    left = max(0, round(d["until"] - time.time())) if d.get("until") else None
    return {**{k: v for k, v in d.items() if k not in ("asks", "until")}, "left": left}


def name_dialogs(old: dict, new: dict) -> None:
    """Give every prompt an id (`sig`) that it keeps for as long as it's on screen.

    Opening the page or its keyboard resizes the window, which redraws the prompt: that's
    still the same one. The fullest reading of it stays.
    """
    before = {w["pane"]: w for w in old.get("windows", []) if w.get("dialog")}
    for w in new.get("windows", []):
        d, was = w.get("dialog"), before.get(w["pane"])
        if not d:
            continue
        d["until"] = time.time() + d["left"] if d["left"] is not None else None
        if was and was["since"] == w["since"] and HARNESSES[w["harness"]].same_dialog(was["dialog"], d):
            w["dialog"] = {**max(d, was["dialog"], key=lambda x: len(x["text"])), "sig": was["dialog"]["sig"], "until": d["until"]}
        else:
            d["sig"] = secrets.token_hex(8)


def public_overview(app: web.Application) -> dict:
    """What pages get: windows per host (no client details)."""
    out = {}
    for name in HOSTS:
        o = app["overview"].get(name)
        if not o:
            out[name] = {"ok": False, "windows": []}
            continue
        sessions = o.get("sessions") or {}
        out[name] = {"ok": o["ok"], "web_window": o.get("web_window"), "prefix": o.get("prefix", ""), "home": o.get("home", ""), "theme": o.get("theme"),
                     "windows": [{**{k: w[k] for k in ("index", "name", "topic", "cmd", "path", "runs", "harness", "state", "age", "msg")},
                                  "session": w.get("session") or None,
                                  "pane": w["pane"], "since": w["since"], "dialog": public_dialog(w.get("dialog")),
                                  "claude": sessions.get(w.get("session"))}
                                 for w in o.get("windows", [])]}
    return out


def public_usage(app: web.Application) -> dict | None:
    """The newest plan-limit reading from any host (they share one account).

    `updated` is when the reading's session last made a request (claude-statusline), so the
    latest one wins. Don't compare the numbers: a usage reset lowers the percentage and can
    leave the window's reset time as it was. Past windows are dropped.
    """
    now = time.time()
    found = [(lim, name) for name in HOSTS if (lim := (app["overview"].get(name) or {}).get("limits"))]
    if not found:
        return None
    found.sort(key=lambda f: f[0]["updated"], reverse=True)
    best = {"updated": found[0][0]["updated"], "host": found[0][1]}
    for key in ("five_hour", "seven_day"):
        w = next((lim[key] for lim, _ in found if key in lim and lim[key]["resets"] > now), None)
        if w:
            best[key] = w
    return best


def overview_signature(app: web.Application) -> str:
    # Ages tick every poll; leave them out so pages only hear about real changes.
    sig = {h: (o.get("ok"), o.get("web_window"), o.get("theme"), o.get("limits"), o.get("sessions"),
               [(w["index"], w["name"], w["topic"], w["cmd"], w["path"], w["runs"], w["harness"], w["state"], w["msg"], w["since"], w.get("session"),
                 (w.get("dialog") or {}).get("sig"))
                for w in o.get("windows", [])])
           for h, o in app["overview"].items()}
    return json.dumps(sig, sort_keys=True)


async def broadcast_overview(app: web.Application) -> None:
    msg = json.dumps({"t": "overview", "hosts": public_overview(app), "usage": public_usage(app)})
    for ws in list(app["sockets"]):
        if not ws.closed:
            with contextlib.suppress(ConnectionResetError, RuntimeError):
                await ws.send_str(msg)


def page_is_showing(app: web.Application, host: str, window: int) -> bool:
    o = app["overview"].get(host) or {}
    if o.get("web_window") != window:
        return False
    return any(info["host"] == host and info["visible"] for info in app["sockets"].values())


def someone_at_it(o: dict, window: int) -> bool:
    """A terminal (PC, Termius) is on that window and focused, or was typed in within NOTIFY_AFTER."""
    return any(c["window"] == window and c["session"] != "duckmux"
               and (c.get("focused") or o["now"] - c["activity"] < NOTIFY_AFTER)
               for c in o["clients"])


async def notify(app: web.Application, host: str, w: dict, windows: list[dict]) -> None:
    short = host.removesuffix("-linux")
    label = HARNESSES[w["harness"]].label
    title = f"{short} · {window_label(w, windows)} — {label} {STATE_TEXT[w['state']]}"
    home = (app["overview"].get(host) or {}).get("home")
    folder = "~" + w["path"][len(home):] if home and (w["path"] + "/").startswith(home + "/") else w["path"]
    body = w["msg"] or w["topic"] or folder or label
    # A new wait in a window takes the place of the last one's notification.
    tag = f"{host} {w['pane']}"
    left = (w.get("dialog") or {}).get("until", 0) - time.time()
    sent = await app["push"].send(app["http"], {"title": title, "body": body, "tag": tag, "host": host, "win": w["index"]},
                                  ttl=max(1, int(left)) if left > 0 else 12 * 3600)
    if sent:
        log.info("notified %d device(s): %s", sent, title)
    elif NTFY_URL:
        await notify_ntfy(app, title, body, w["state"], f"{ORIGIN}/?host={host}&win={w['index']}")


async def notify_ntfy(app: web.Application, title: str, body: str, state_: str, link: str) -> None:
    """The way for when no device has notifications on, or none could be reached."""
    payload = {
        "topic": NTFY_TOPIC,
        "title": title,
        "message": body,
        "priority": 4 if state_ in ("approve", "question") else 3,
        "tags": [{"approve": "warning", "question": "question", "done": "white_check_mark"}[state_]],
        "click": link,
    }
    headers = {"Authorization": f"Bearer {app['ntfy_token']}"} if app["ntfy_token"] else {}
    try:
        async with app["http"].post(NTFY_URL, json=payload, headers=headers,
                                    timeout=aiohttp.ClientTimeout(total=10)) as resp:
            if resp.status >= 300:
                log.warning("ntfy: %s %s", resp.status, (await resp.text())[:200])
            else:
                log.info("pushed: %s", title)
    except (aiohttp.ClientError, TimeoutError) as e:
        log.warning("ntfy unreachable: %s", e)


async def check_alerts(app: web.Application) -> None:
    live = set()
    for host, o in app["overview"].items():
        if not o.get("ok"):
            continue
        for w in o["windows"]:
            if w["state"] not in NOTIFY_STATES:
                continue
            key = (host, w["pane"], w["since"], w["state"])
            live.add(key)
            if key in app["notified"]:
                continue  # already pushed, or already seen
            if page_is_showing(app, host, w["index"]) or someone_at_it(o, w["index"]):
                # On screen now: you've seen this wait, so it never pushes, even after you
                # look away. A new wait (another prompt, a new turn) starts fresh.
                app["notified"].add(key)
                continue
            # A prompt that Claude Code soon refuses by itself can't wait.
            if w["age"] < NOTIFY_AFTER and not (w.get("dialog") or {}).get("until"):
                continue
            app["notified"].add(key)
            await notify(app, host, w, o["windows"])
    app["notified"].intersection_update(live)


def fix_state_command(mux: Mux, fix: dict) -> str:
    """Correct the hook's state on a pane, unless the hook has changed it since."""
    if not mux.valid_pane(fix["pane"]):
        return "true"
    args = fix["pane"], fix["old"], fix["since"], fix["new"]
    return f"{state.fix_command(mux.name, *args)}; {mux.fix_tags_command(*args)}"


async def read_overview(app: web.Application, name: str) -> None:
    """One host's part of the overview. Pages hear of a change at once: a machine that's
    asleep mustn't hold up the others. Call with the host's lock held."""
    host = HOSTS[name]
    mux = mux_of(host)
    parts = overview_parts(mux)
    code, out, err = await remote.call(host, remote.join(parts) + "; true", limit=8)
    o = parse_overview(mux, remote.split(out, list(parts))) if code == 0 else {"ok": False, "windows": [], "clients": []}
    was_ok = (app["overview"].get(name) or {}).get("ok")
    name_dialogs(app["overview"].get(name) or {}, o)
    app["overview"][name] = o
    sig = overview_signature(app)
    if was_ok is not o["ok"] and not o["ok"]:
        log.warning("can't read %s: %s", name, (err.strip().splitlines() or [f"exit code {code}"])[-1][:300])
    if sig != app["told"]["sig"]:
        app["told"]["sig"] = sig
        await broadcast_overview(app)
    for fix in o.get("fixes", []):
        await remote.run(host, fix_state_command(mux, fix), limit=5)


async def watch_overview(app: web.Application) -> None:
    while True:
        async def poll(name: str) -> None:
            async with app["locks"][name]:
                await read_overview(app, name)

        try:
            await asyncio.gather(*(poll(n) for n in HOSTS))
            await check_alerts(app)
        except Exception:
            log.exception("overview poll failed")
        # Sleep, or wake early when an action changed something.
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(app["poke"].wait(), OVERVIEW_POLL)
        app["poke"].clear()


# ---------------------------------------------------------------------------
# Window actions from the page's session list. Only these named operations, each
# turned into a command here (by the multiplexer's plugin) with checked arguments; the
# page never sends a command line.
# ---------------------------------------------------------------------------
def dir_arg(path: str) -> str | None:
    """A directory for new-window, as shell text: ~ / ~/x go through $HOME, others must be absolute."""
    if not isinstance(path, str) or len(path) > 512 or any(c in path for c in "\n\r\0"):
        return None
    path = path.rstrip("/") or "/"
    if path == "~":
        return '"$HOME"'
    if path.startswith("~/"):
        return '"$HOME"/' + shlex.quote(path[2:])
    if path.startswith("/"):
        return shlex.quote(path)
    return None


def action_command(mux: Mux, m: dict) -> tuple[str | None, str]:
    """(shell command, error) for a window action message."""
    op = m.get("op")
    index = clamp(m.get("i"), 0, 9999, -1)
    if op == "new":
        d = dir_arg(m.get("path") or "~")
        if d is None:
            return None, "bad folder"
        harness = HARNESSES.get(str(m.get("kind")))
        return f"[ -d {d} ] || {{ echo 'no such folder' >&2; exit 3; }}; {mux.new_command(d, harness.start if harness else '')}", ""
    if index < 0:
        return None, "bad window"
    if op == "rename":
        name = " ".join(str(m.get("name", "")).split())[:50]
        if not name:
            return None, "empty name"
        return mux.rename_command(index, name), ""
    if op == "move":
        other = clamp(m.get("to"), 0, 9999, -1)
        if other < 0 or other == index:
            return None, "bad window"
        return mux.move_command(index, other), ""
    if op == "close":
        return mux.close_command(index, {p: h.quits for p, h in PROGRAMS.items()}), ""
    return None, "unknown action"


async def window_action(app: web.Application, m: dict) -> dict:
    name = m.get("host")
    reply = {"t": "action", "op": m.get("op"), "host": name, "id": m.get("id")}
    if name not in HOSTS:
        return {**reply, "ok": False, "error": "unknown host"}
    if m.get("op") == "answer":
        return {**reply, **await answer_dialog(app, name, m)}
    if m.get("op") == "answers":
        return {**reply, **await answer_questions(app, name, m)}
    command, error = action_command(mux_of(HOSTS[name]), m)
    if command is None:
        return {**reply, "ok": False, "error": error}
    code, out, err = await remote.call(HOSTS[name], command, limit=15)
    app["poke"].set()  # refresh the session list now
    if code:
        return {**reply, "ok": False, "error": (err.strip().splitlines() or ["failed"])[-1][:200]}
    log.info("action %s on %s", m.get("op"), name)
    text = out.strip()
    return {**reply, "ok": True, "index": int(text) if text.isdigit() else None}


def asking(app: web.Application, name: str, pane: str) -> dict | None:
    """The window with this pane, as pages last heard about it."""
    return next((w for w in (app["overview"].get(name) or {}).get("windows", []) if w["pane"] == pane), None)


async def answer_dialog(app: web.Application, name: str, m: dict) -> dict:
    """Press an option's key in an agent's prompt, if it is still the one the page showed.

    The page hears how things stand now before it hears how the answer went, so a prompt
    that's over never stays on it.
    """
    pane, key = str(m.get("pane", "")), str(m.get("key", ""))
    if not mux_of(HOSTS[name]).valid_pane(pane):
        return {"ok": False, "error": "bad pane"}
    async with app["locks"][name]:
        result = await press_option(app, name, pane, key, m.get("sig"))
        if not result["ok"]:
            log.warning("a prompt wasn't answered: %s", result["error"])
        await read_overview(app, name)
    # The agent may still be drawing what comes next.
    asyncio.get_running_loop().call_later(0.7, app["poke"].set)
    return result


async def press_option(app: web.Application, name: str, pane: str, key: str, sig: object) -> dict:
    host = HOSTS[name]
    mux, window = mux_of(host), asking(app, name, pane)
    if not window or not window["harness"]:
        return {"ok": False, "error": "it isn't there any more"}
    harness, shown = HARNESSES[window["harness"]], window.get("dialog")
    # Scrolled back, the multiplexer itself would take the key.
    parts = {"state": state.READ_COMMAND, "tags": f"{mux.unscroll_command(pane)}; {mux.tags_command(pane)}", "screen": mux.screen_command(pane)}
    out = await remote.run(host, remote.join(parts), limit=5)
    if out is None:
        return {"ok": False, "error": "couldn't reach the window"}
    found = remote.split(out, list(parts))
    since = state.newest(state.parse(found["state"]).get((mux.name, pane)), mux.parse_tags(found["tags"]))["since"]
    dialog = harness.parse_dialog(found["screen"])
    if not dialog:
        return {"ok": False, "error": f"{harness.label} isn't asking any more"}
    if not shown or shown["sig"] != sig or (since and since != window["since"]) or not harness.same_dialog(shown, dialog):
        return {"ok": False, "error": "it's a different question now"}
    if key not in [o["key"] for o in dialog["options"]]:
        return {"ok": False, "error": "no such option"}
    term = Terminal(host, mux, pane)
    now = await term.screen(key, gap=0.2, limit=5)
    if now is None:
        return {"ok": False, "error": "couldn't reach the window"}
    for _ in range(8):
        if now is not None and not harness.same_dialog(dialog, harness.parse_dialog(now)):
            log.info("answered a prompt with option %s", key)
            window["dialog"] = None  # the next one gets its own id, even if it looks the same
            return {"ok": True}
        await asyncio.sleep(0.25)
        now = await term.screen(limit=5)
    return {"ok": False, "error": f"{harness.label} didn't react, try again or use the terminal"}


async def answer_questions(app: web.Application, name: str, m: dict) -> dict:
    """Answer all of an agent's open questions, the way you would in the terminal."""
    pane, session, host = str(m.get("pane", "")), str(m.get("s", "")), HOSTS[name]
    if not mux_of(host).valid_pane(pane) or not state.SESSION_ID.fullmatch(session):
        return {"ok": False, "error": "bad pane"}
    async with app["locks"][name]:
        window = asking(app, name, pane)
        try:
            if not window or window.get("session") != session:
                raise HarnessError("that session isn't there any more")
            await HARNESSES[window["harness"]].answer(Terminal(host, mux_of(host), pane), session, str(m.get("ask", "")), m.get("answers"))
            result = {"ok": True}
            log.info("answered the questions")
        except HarnessError as e:
            log.warning("questions not answered: %s", e)
            result = {"ok": False, "error": str(e)}
        await read_overview(app, name)
    asyncio.get_running_loop().call_later(0.7, app["poke"].set)
    return result


def harness_for(m: dict) -> Harness:
    """The harness a page's message is about."""
    return HARNESSES.get(str(m.get("h"))) or next(iter(HARNESSES.values()))


async def read_transcript(host: Host, m: dict) -> dict | None:
    """New messages of a session for the reading view."""
    session = str(m.get("s", ""))
    if not state.SESSION_ID.fullmatch(session):
        return None
    offset, back = clamp(m.get("o"), -1, 10**12, -1), clamp(m.get("b"), 10**5, 10**8, 3 * 10**6)
    found = await harness_for(m).transcript(host, session, offset, back, clamp(m.get("m"), -1, 10**12, -1))
    return {"t": "read", "s": session, **(found or {"same": found is not None, "error": found is None})}


async def agents_doing(app: web.Application) -> dict:
    """What every running agent is at, by session, for the window list."""
    async def one(host: Host, harness: Harness) -> dict:
        windows = (app["overview"].get(host.name) or {}).get("windows", [])
        sessions = sorted({w["session"] for w in windows if w["harness"] == harness.name and w["session"]})[:20]
        return await harness.doing(host, sessions) if sessions else {}

    found = await asyncio.gather(*(one(host, h) for host in HOSTS.values() for h in HARNESSES.values()))
    return {"t": "doing", "sessions": {k: v for part in found for k, v in part.items()}}


async def read_step(host: Host, m: dict) -> dict:
    session, reply = str(m.get("s", "")), {"t": "step", "id": m.get("id")}
    found = await harness_for(m).step(host, session, str(m.get("tool", ""))) if state.SESSION_ID.fullmatch(session) else None
    return {**reply, **(found if isinstance(found, dict) else {"error": True})}


def files_command(path: str) -> str:
    return (
        f"cd -- {shlex.quote(path)} 2>/dev/null || exit 0; "
        "{ git ls-files -co --exclude-standard 2>/dev/null || "
        "find . -maxdepth 4 -type f -not -path '*/.*' 2>/dev/null | cut -c3-; } | head -n 20000"
    )


def rank_files(files: list[str], q: str) -> list[dict]:
    low = q.lower()

    def score(path: str) -> int | None:
        p = path.lower()
        base = p.rsplit("/", 1)[-1]
        if base.startswith(low):
            return 0
        if low in base:
            return 1
        if low in p:
            return 2
        rest = iter(p)
        return 3 if all(c in rest for c in low) else None

    hits = sorted((s, path.count("/"), len(path), path) for path in files if (s := score(path)) is not None)
    return [{"text": "@" + path, "hint": ""} for *_, path in hits[:12]]


# /commands and @files for the message box, kept briefly: every letter typed asks again.
COMPLETE_TTL = {"cmd": 120.0, "file": 15.0}
_complete: dict[tuple[str, str, str], tuple[float, object]] = {}


async def completions(host: Host, harness: Harness | None, path: str, kind: str, q: str) -> list[dict]:
    if kind == "file" and q.startswith(("~", "/")):
        return [{"text": "@" + p, "hint": ""} for p in await path_completions(host, "/", q)][:12]
    if kind == "cmd" and not harness:
        return []
    key = (host.name, path, harness.name if kind == "cmd" else kind)
    cached = _complete.get(key)
    if not cached or time.monotonic() - cached[0] > COMPLETE_TTL[kind]:
        if kind == "cmd":
            data = await harness.commands(host, path)
        else:
            data = (await remote.run(host, files_command(path), limit=8) or "").splitlines()
        if len(_complete) > 50:
            _complete.clear()
        cached = _complete[key] = (time.monotonic(), data)
    data = cached[1]
    return harness.rank_commands(data, q) if kind == "cmd" else rank_files(data, q)


async def session_context(m: dict) -> dict:
    """What fills one session's context."""
    name, sid = str(m.get("host", "")), str(m.get("session", ""))
    reply = {"t": "context", "id": m.get("id"), "host": name, "session": sid}
    if name not in HOSTS or not state.SESSION_ID.fullmatch(sid):
        return {**reply, "data": {"ok": False, "error": "bad request"}}
    return {**reply, "data": await harness_for(m).context(HOSTS[name], sid)}


# Theme: runs THEME_COMMAND with the theme's name on every host. What it recorded in THEME_FILE
# comes back with the overview.
THEME_NAME = re.compile(r"[a-z][a-z0-9-]{0,31}")


async def set_theme(app: web.Application, m: dict) -> dict:
    name = str(m.get("name", ""))
    reply = {"t": "theme", "id": m.get("id"), "name": name}
    if not THEME_COMMAND or not THEME_NAME.fullmatch(name):
        return {**reply, "results": [{"host": h, "ok": False, "error": "bad theme"} for h in HOSTS]}

    async def one(name_: str, host: Host) -> dict:
        code, _, err = await remote.call(host, f"{THEME_COMMAND} {name}", limit=15)
        if code:
            return {"host": name_, "ok": False, "error": (err.strip().splitlines() or ["failed"])[-1][:200]}
        return {"host": name_, "ok": True}

    results = await asyncio.gather(*(one(h, a) for h, a in HOSTS.items()))
    app["poke"].set()  # pages hear the new theme on the next overview
    log.info("theme %s: %s", name, ", ".join(f"{r['host']}={'ok' if r['ok'] else r['error']}" for r in results))
    return {**reply, "results": list(results)}


async def folder_suggestions(name: str, q: str) -> list[str]:
    if name not in HOSTS:
        return []
    token = q if q.startswith(("~", "/")) else "~/" + q
    found = await path_completions(HOSTS[name], "/", token)
    return [f for f in found if f.endswith("/")][:12]


# ---------------------------------------------------------------------------
# Uploads: a file from the phone lands in the host's ~/.cache/duckmux/uploads,
# and the page puts its path in the message (Claude Code reads images by path).
# ---------------------------------------------------------------------------
async def upload(request: web.Request) -> web.Response:
    if request.headers.get("Origin") != ORIGIN:
        raise web.HTTPForbidden(text="bad origin")
    name = request.query.get("host", "")
    if name not in HOSTS:
        raise web.HTTPNotFound(text="unknown host")
    raw = request.headers.get("X-Filename", "upload")
    stem = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip(".-")[-60:] or "upload"
    fname = f"{time.strftime('%Y%m%d-%H%M%S')}-{stem}"
    data = await request.read()
    if not data:
        raise web.HTTPBadRequest(text="empty file")
    target = f'{UPLOAD_DIR}/{shlex.quote(fname)}'
    command = (
        f'umask 077; d="{UPLOAD_DIR}"; mkdir -p "$d" && '
        'find "$d" -type f -mtime +7 -delete 2>/dev/null; '
        f'cat > {target} && printf %s {target}'
    )
    proc = await asyncio.create_subprocess_exec(
        *remote.ssh_base(HOSTS[name]), remote.posix(command),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(data), 120)
    except TimeoutError:
        proc.kill()
        raise web.HTTPGatewayTimeout(text="upload timed out") from None
    if proc.returncode != 0 or not out:
        log.warning("upload to %s failed: %s", name, err.decode(errors="replace")[:200])
        raise web.HTTPBadGateway(text="upload failed")
    path = out.decode().strip()
    log.info("uploaded %d bytes to %s:%s", len(data), name, path)
    return web.json_response({"path": path, "size": len(data)})


async def push_settings(request: web.Request) -> web.Response:
    """The key a browser needs to turn notifications on."""
    push = request.app["push"]
    return web.json_response({"key": push.public_key, "error": push.error})


async def push_device(request: web.Request) -> web.Response:
    """Turn notifications on or off for a browser. `test` sends it one."""
    if request.headers.get("Origin") != ORIGIN:
        raise web.HTTPForbidden(text="bad origin")
    push = request.app["push"]
    try:
        m = await request.json()
        if m.get("problem"):
            log.warning("a device can't turn on notifications: %.200r (%.200r)", str(m["problem"]), request.headers.get("User-Agent", ""))
            return web.json_response({"ok": True})
        if m.get("off"):
            push.remove(str(m["off"]))
            return web.json_response({"ok": True})
        device = push.add(m.get("sub"))
    except (ValueError, AttributeError) as e:
        raise web.HTTPBadRequest(text=str(e)) from None
    ok = True
    if m.get("test"):
        ok = bool(await push.send(request.app["http"], {"title": "Notifications are on", "body": "This is what it looks like when an agent needs you.", "tag": "test"}, ttl=60, devices=[device]))
    return web.json_response({"ok": ok})


async def health(request: web.Request) -> web.Response:
    return web.Response(text="ok")


async def terminal(request: web.Request) -> web.StreamResponse:
    # The login cookie rides along on cross-site WebSocket requests too, so only
    # accept connections the page itself opened.
    if request.headers.get("Origin") != ORIGIN:
        log.warning("rejected websocket from origin %r", request.headers.get("Origin"))
        raise web.HTTPForbidden(text="bad origin")
    name = request.query.get("host", "")
    if name not in HOSTS:
        raise web.HTTPNotFound(text="unknown host")
    host = HOSTS[name]
    mux = mux_of(host)
    desktop = request.query.get("mode") == "desktop"
    cols = clamp(request.query.get("cols"), 20, 500, 80)
    rows = clamp(request.query.get("rows"), 5, 300, 24)
    window = clamp(request.query.get("win"), 0, 9999, -1)

    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=MAX_INPUT * 2)
    await ws.prepare(request)
    app = request.app
    app["sockets"][ws] = {"host": name, "visible": True}
    await ws.send_str(json.dumps({"t": "overview", "hosts": public_overview(app), "usage": public_usage(app)}))
    user = request["user"]
    log.info("open %s (%s) for %s", name, "desktop" if desktop else "phone", user)

    loop = asyncio.get_running_loop()
    master, slave = pty.openpty()
    set_winsize(slave, rows, cols)
    # HOME is the container's private tmpfs (ssh keeps its control sockets there).
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "HOME": "/tmp",  # noqa: S108
        "TERM": "xterm-256color",
        "LANG": "C.UTF-8",
    }
    proc = await asyncio.create_subprocess_exec(
        *remote.ssh_base(host), "-tt", remote.posix(mux.attach_command(desktop, window)),
        stdin=slave, stdout=slave, stderr=slave,
        start_new_session=True, preexec_fn=_make_controlling_tty, env=env,
    )
    os.close(slave)
    os.set_blocking(master, False)

    out_q: asyncio.Queue[bytes | None] = asyncio.Queue()

    def on_readable() -> None:
        try:
            data = os.read(master, 65536)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            loop.remove_reader(master)
            out_q.put_nowait(None)
            return
        out_q.put_nowait(data)

    loop.add_reader(master, on_readable)

    def write_all(data: bytes) -> None:
        view = memoryview(data)
        while view:
            try:
                n = os.write(master, view)
            except BlockingIOError:
                # Short, rare stall (ssh not draining); input is small.
                time.sleep(0.01)
                continue
            view = view[n:]

    def resize(r: int, c: int) -> None:
        set_winsize(master, r, c)
        with contextlib.suppress(ProcessLookupError):
            os.kill(proc.pid, signal.SIGWINCH)

    async def pump_output() -> None:
        while True:
            chunk = await out_q.get()
            if chunk is None:
                break
            parts, done = [chunk], False
            while not out_q.empty():
                more = out_q.get_nowait()
                if more is None:
                    done = True
                    break
                parts.append(more)
            if ws.closed:
                return
            await ws.send_bytes(b"".join(parts))
            if done:
                break
        if not ws.closed:
            await ws.send_str(json.dumps({"t": "exit"}))
            await ws.close()

    shown: dict = {}  # what the pane last reported

    pane_lock = asyncio.Lock()

    async def report_pane(force: bool = False) -> None:
        # Desktop mode follows the window's size; both modes report what the pane runs, so
        # the page can switch between AI, shell and password input and pick its keys.
        async with pane_lock:
            if force:
                shown["asked"] = False
            info = await pane_state(host)
            if not info or ws.closed:
                return
            if desktop and (info["cols"], info["rows"]) != (shown.get("cols"), shown.get("rows")):
                resize(info["rows"], info["cols"])
                await ws.send_str(json.dumps({"t": "size", "cols": info["cols"], "rows": info["rows"]}))
            pane_keys = ("cmd", "path", "app_scroll", "win", "harness", "claude", "session", "secret")
            if force or any(info[k] != shown.get(k) for k in pane_keys):
                await ws.send_str(json.dumps({"t": "pane", **{k: info[k] for k in pane_keys}}))
            if info["claude"] != shown.get("claude", info["claude"]):
                app["poke"].set()  # the session list and the prompt cards shouldn't lag behind
            if (info["scrolled"], info["pos"]) != (shown.get("scrolled"), shown.get("pos")):
                await ws.send_str(json.dumps({"t": "scrolled", **parse_scroll_info(info)}))
            shown.update(info)

    async def poll_pane() -> None:
        while True:
            await report_pane()
            await asyncio.sleep(PANE_POLL)

    def parse_scroll_info(info: dict) -> dict:
        return {k: info[k] for k in ("scrolled", "pos", "history")}

    async def scroll(lines: int | None) -> None:
        out = await remote.run(host, mux.scroll_command(lines), limit=5)
        if out is None:
            return
        info = mux.parse_scroll(out)
        shown.update(info)
        if not ws.closed:
            await ws.send_str(json.dumps({"t": "scrolled", **info}))

    async def send_suggestions(req_id, q: str) -> None:
        if not shown.get("path"):
            shown.update(await pane_state(host) or {})
        items = await suggestions(host, q, shown.get("path", ""))
        if not ws.closed:
            await ws.send_str(json.dumps({"t": "suggest", "id": req_id, "items": items}))

    async def send_reply(work) -> None:
        result = await work
        if result is not None and not ws.closed:
            await ws.send_str(json.dumps(result))

    async def send_completions(req_id, q_kind: str, q: str) -> None:
        if not shown.get("path"):
            shown.update(await pane_state(host) or {})
        items = await completions(host, HARNESSES.get(shown.get("harness")), shown.get("path", ""), q_kind, q)
        if not ws.closed:
            await ws.send_str(json.dumps({"t": "complete", "id": req_id, "items": items}))

    async def send_capture(req_id) -> None:
        result = await capture(host) or {"t": "capture", "error": "capture failed"}
        if not ws.closed:
            await ws.send_str(json.dumps({**result, "id": req_id}))

    async def paste(m: dict) -> None:
        text = str(m.get("d", ""))[:MAX_INPUT].replace("\r\n", "\n")
        if text:
            if "\n" in text:
                write_all(PASTE_START + text.encode() + PASTE_END)
            else:
                write_all(text.encode())
        if m.get("enter"):
            if text:
                await asyncio.sleep(ENTER_DELAY)
            write_all(b"\r")

    async def say(m: dict) -> None:
        # From the reading view, which shows the main agent only. In a task, so pings are
        # answered meanwhile. The page hears whether it went out.
        harness = HARNESSES.get(shown.get("harness"))
        result = await harness.to_main(Terminal(host, mux)) if harness else {"ok": True, "left": ""}
        if result["ok"]:
            if m["t"] == "paste":
                await paste(m)
            else:
                write_all(str(m.get("d", ""))[:MAX_INPUT].encode())
        if not ws.closed:
            await ws.send_str(json.dumps({"t": "said", "id": m["main"], **result}))

    saying: asyncio.Task | None = None
    tasks = [asyncio.create_task(pump_output()), asyncio.create_task(poll_pane())]

    try:
        async for msg in ws:
            if msg.type != WSMsgType.TEXT:
                continue
            try:
                m = json.loads(msg.data)
            except ValueError:
                continue
            kind = m.get("t")
            # What comes after a message for the main agent waits until that has gone.
            if saying and not saying.done() and kind in ("in", "bin", "paste", "window", "scroll"):
                await asyncio.wait({saying})
            if kind in ("in", "paste") and m.get("main"):
                saying = asyncio.create_task(say(m))
                tasks = [t for t in tasks if not t.done()]
                tasks.append(saying)
            elif kind == "in":
                data = str(m.get("d", ""))[:MAX_INPUT]
                write_all(data.encode())
            elif kind == "bin":
                # xterm.js binary data (some mouse reports): one char per byte.
                data = str(m.get("d", ""))[:MAX_INPUT]
                write_all(data.encode("latin-1", errors="replace"))
            elif kind == "paste":
                await paste(m)
            elif kind == "ping":
                # The page asks after being in the background: is this connection still alive?
                await ws.send_str('{"t": "pong"}')
            elif kind == "poll":
                # The page saw something change (output stopped, a window swipe): look now
                # instead of at the next poll. One that hasn't started answers for this one too.
                if not shown.get("asked"):
                    shown["asked"] = True
                    tasks = [t for t in tasks if not t.done()]
                    tasks.append(asyncio.create_task(report_pane(force=True)))
            elif kind == "suggest":
                tasks = [t for t in tasks if not t.done()]
                tasks.append(asyncio.create_task(send_suggestions(m.get("id"), str(m.get("q", ""))[:2000])))
            elif kind in ("read", "step"):
                tasks = [t for t in tasks if not t.done()]
                work = read_transcript(host, m) if kind == "read" else read_step(host, m)
                tasks.append(asyncio.create_task(send_reply(work)))
            elif kind == "doing":
                tasks = [t for t in tasks if not t.done()]
                tasks.append(asyncio.create_task(send_reply(agents_doing(app))))
            elif kind == "complete" and m.get("k") in COMPLETE_TTL:
                tasks = [t for t in tasks if not t.done()]
                tasks.append(asyncio.create_task(send_completions(m.get("id"), m["k"], str(m.get("q", ""))[:300])))
            elif kind == "capture":
                # In the background, so typing isn't held up while it runs.
                tasks.append(asyncio.create_task(send_capture(m.get("id"))))
            elif kind == "scroll":
                # Inline, not a task: a "bottom" sent before a paste must finish first.
                to = m.get("n")
                if to == "bottom":
                    await scroll(None)
                elif lines := clamp(to, -MAX_SCROLL, MAX_SCROLL, 0):
                    await scroll(lines)
            elif kind == "visible":
                app["sockets"][ws]["visible"] = bool(m.get("v"))
            elif kind == "window":
                index = clamp(m.get("i"), 0, 9999, -1)
                if index >= 0:
                    await remote.run(host, mux.select_command(index), limit=5)
                    tasks.append(asyncio.create_task(report_pane(force=True)))
            elif kind == "action":
                async def act(msg=m) -> None:
                    result = await window_action(app, msg)
                    if not ws.closed:
                        await ws.send_str(json.dumps(result))
                tasks.append(asyncio.create_task(act()))
            elif kind == "context":
                async def context(msg=m) -> None:
                    result = await session_context(msg)
                    if not ws.closed:
                        await ws.send_str(json.dumps(result))
                tasks.append(asyncio.create_task(context()))
            elif kind == "theme":
                async def theme(msg=m) -> None:
                    result = await set_theme(app, msg)
                    if not ws.closed:
                        await ws.send_str(json.dumps(result))
                tasks.append(asyncio.create_task(theme()))
            elif kind == "dirs":
                async def dirs(msg=m) -> None:
                    items = await folder_suggestions(str(msg.get("host", "")), str(msg.get("q", ""))[:300])
                    if not ws.closed:
                        await ws.send_str(json.dumps({"t": "dirs", "id": msg.get("id"), "items": items}))
                tasks.append(asyncio.create_task(dirs()))
            elif kind == "resize" and not desktop:
                resize(clamp(m.get("rows"), 5, 300, rows), clamp(m.get("cols"), 20, 500, cols))
    finally:
        app["sockets"].pop(ws, None)
        for task in tasks:
            task.cancel()
        loop.remove_reader(master)
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGHUP)
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except TimeoutError:
                proc.kill()
                await proc.wait()
        os.close(master)
        log.info("closed %s for %s", name, user)
    return ws


@web.middleware
async def security_headers(request: web.Request, handler):
    resp = await handler(request)
    resp.headers.setdefault(
        "Content-Security-Policy",
        "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
        f"connect-src 'self' {ORIGIN.replace('http', 'ws', 1)}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    if request.path.startswith("/static/"):
        # Revalidate (cheap 304s) so a new version reaches the phone on the next load.
        resp.headers["Cache-Control"] = "no-cache"
    resp.headers.setdefault("Referrer-Policy", "no-referrer")
    return resp


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    who = login.from_config()
    if not config.problems:
        try:
            if remote.make_key():
                log.info("made an SSH key; `setup` shows how to let it in on your machines")
            remote.KEY_FILE = remote.private_key_copy(remote.KEY_FILE)
        except (OSError, subprocess.CalledProcessError) as e:
            config.problems.append(f"no SSH key: {e}. Set DUCKMUX_SSH_KEY, or give {config.DATA} to the user this runs as (uid {os.getuid()})")
    ntfy_token = config.secret("NTFY_TOKEN")
    if config.problems:
        raise SystemExit("DuckMux can't start:\n" + "\n".join(f"  - {p}" for p in config.problems) + "\nSee \"Settings\" in README.md.")
    app = web.Application(middlewares=[security_headers, login.required], client_max_size=max(MAX_AUDIO, MAX_UPLOAD))
    app["login"], app["ntfy_token"] = who, ntfy_token
    app["sockets"] = {}  # open page -> {"host", "visible"}
    app["overview"] = {}
    app["told"] = {"sig": None}  # what pages last heard
    app["locks"] = {name: asyncio.Lock() for name in HOSTS}  # reading a host's overview, or answering there
    app["notified"] = set()
    app["push"] = Push(config.DATA)
    app["poke"] = asyncio.Event()
    app["sw"] = service_worker()

    async def http_client(app: web.Application):
        app["http"] = aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=120))
        yield
        await app["http"].close()

    app.cleanup_ctx.append(http_client)

    async def watcher(app: web.Application):
        task = asyncio.create_task(watch_overview(app))
        yield
        task.cancel()

    app.cleanup_ctx.append(watcher)
    app.router.add_get("/", index)
    app.router.add_get("/sw.js", service_worker_js)
    app.router.add_get("/api/hosts", hosts)
    app.router.add_get("/api/push", push_settings)
    app.router.add_post("/api/push", push_device)
    app.router.add_get("/health", health)
    app.router.add_get("/ws", terminal)
    app.router.add_post("/api/stt", speech_to_text)
    app.router.add_post("/api/upload", upload)
    app.router.add_static("/static/", STATIC)
    who.add_routes(app)
    log.info("hosts: %s", ", ".join(f"{h.name}={h.user}@{h.known_as}/{h.mux}" for h in HOSTS.values()))
    web.run_app(app, host="0.0.0.0", port=PORT, access_log=None)


if __name__ == "__main__":
    main()
