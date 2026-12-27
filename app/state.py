"""What the agents are doing, as their hooks report it.

`host/duckmux-hook`, run by the agent's own hooks on the machine, keeps one small file per
terminal pane in ~/.local/state/duckmux/panes: which harness and session run there, the
state, since when, and a line about it. That works in any multiplexer.
"""

import json
import re
import shlex

# In order of how much they need you.
URGENCY = {"approve": 4, "question": 3, "done": 2, "working": 1}
SESSION_ID = re.compile(r"[A-Za-z0-9_-]{8,64}")
FOLDER = "$HOME/.local/state/duckmux/panes"
READ_COMMAND = f"cat \"{FOLDER}\"/*.json 2>/dev/null; true"

FIX_SCRIPT = r"""
import json, os, sys, time
mux, pane, old, since, new = sys.argv[1:]
folder = os.path.expanduser("~/.local/state/duckmux/panes")
for name in os.listdir(folder) if os.path.isdir(folder) else []:
    path = os.path.join(folder, name)
    try:
        d = json.load(open(path))
    except (OSError, ValueError):
        continue
    if [d.get("mux"), d.get("pane"), d.get("state"), str(d.get("since"))] == [mux, pane, old, since]:
        d.update(state=new, since=int(time.time()), msg="")
        with open(path + ".fix", "w") as f:
            f.write(json.dumps(d) + "\n")
        os.replace(path + ".fix", path)
"""


def report(state: object, since: object, session: object, msg: object, harness: object = "") -> dict:
    """A report with only values that make sense in it."""
    since = str(since)
    return {"state": state if state in URGENCY else "", "since": int(since) if since.isdigit() else 0,
            "session": session if isinstance(session, str) and SESSION_ID.fullmatch(session) else "",
            "msg": str(msg or "").strip()[:200], "harness": str(harness or "")}


def parse(text: str) -> dict[tuple[str, str], dict]:
    """{(multiplexer, pane): report} from READ_COMMAND."""
    out = {}
    for line in text.splitlines():
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            out[str(d.get("mux")), str(d.get("pane"))] = report(d.get("state"), d.get("since"), d.get("session"), d.get("msg"), d.get("harness"))
    return out


def newest(file: dict | None, tags: dict | None) -> dict:
    """The file's report, or the multiplexer's own tags where an older hook still sets those."""
    found = [r for r in (file, tags) if r]
    if not found:
        return report("", 0, "", "")
    best = max(found, key=lambda r: r["since"])
    return {**best, "session": best["session"] or next((r["session"] for r in found if r["session"]), "")}


def fix_command(mux: str, pane: str, old: str, since: int, new: str) -> str:
    """Correct a report, unless the hook has changed it since."""
    if new not in URGENCY:
        return "true"
    return f"python3 -c {shlex.quote(FIX_SCRIPT)} " + " ".join(shlex.quote(str(x)) for x in (mux, pane, old, since, new))
