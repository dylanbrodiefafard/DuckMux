#!/usr/bin/env python3
"""Sets up Claude Code on a machine for DuckMux, or takes it away again.

    python3 install.py [show|install|remove]

`docker exec -it duckmux setup` runs this on your machines, and asks first. What it does:

  ~/.local/share/duckmux/   duckmux-hook and duckmux-statusline go here
  ~/.claude/settings.json   the hooks that say what Claude is doing are added next to yours; the
                            status line goes through duckmux-statusline, which shows yours

It saves settings.json first, next to it. Taking it away puts your status line back.
"""

import base64
import copy
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HOME = Path.home()
FOLDER = HOME / ".local/share/duckmux"
SETTINGS = HOME / ".claude/settings.json"
YOURS = FOLDER / "statusline.json"
SCRIPTS = ("duckmux-hook", "duckmux-statusline")
HOOK, STATUSLINE = ('"$HOME/.local/share/duckmux/' + name + '"' for name in SCRIPTS)
MARK = ".local/share/duckmux/"
EVENTS = [  # event, matcher, state
    ("SessionStart", None, "start"),
    ("UserPromptSubmit", None, "working"),
    ("PreToolUse", "AskUserQuestion", "question"),
    ("PermissionRequest", "*", "approve"),
    ("PostToolUse", "*", "working"),
    ("Notification", "permission_prompt", "approve"),
    ("Notification", "elicitation_dialog", "question"),
    ("Notification", "idle_prompt", "done"),
    ("Stop", None, "done"),
    ("SessionEnd", None, "end"),
]


def ours(entry: object) -> bool:
    return isinstance(entry, dict) and any(MARK in str(h.get("command", "")) for h in entry.get("hooks", []) if isinstance(h, dict))


def without(settings: dict, yours: dict | None) -> dict:
    """The settings as they'd be without DuckMux."""
    s = copy.deepcopy(settings)
    if "hooks" in s:
        s["hooks"] = {k: left for k, v in s["hooks"].items() if (left := [e for e in v if not ours(e)]) or not v}
        if not s["hooks"] and settings["hooks"]:
            del s["hooks"]
    if MARK in str((s.get("statusLine") or {}).get("command", "")):
        if yours:
            s["statusLine"] = yours
        else:
            del s["statusLine"]
    return s


def with_us(settings: dict) -> dict:
    """Settings without DuckMux, with it added."""
    s = copy.deepcopy(settings)
    hooks = s.setdefault("hooks", {})
    for event, matcher, state in EVENTS:
        entry = {"matcher": matcher} if matcher else {}
        hooks.setdefault(event, []).append({**entry, "hooks": [{"type": "command", "command": f"{HOOK} claude {state}", "timeout": 5}]})
    s["statusLine"] = {**(s.get("statusLine") or {}), "type": "command", "command": STATUSLINE}
    return s


def write(path: Path, text: str, mode: int) -> None:
    tmp = path.with_name(f"{path.name}.{os.getpid()}")
    tmp.write_text(text)
    tmp.chmod(mode)
    tmp.replace(path)


def read(path: Path) -> object:
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return None


def version(program: str, *args: str) -> str:
    try:
        return subprocess.run([program, *args], capture_output=True, text=True, timeout=20, check=True).stdout.strip().split("\n")[0]
    except (OSError, subprocess.SubprocessError):
        return ""


def main(what: str, scripts: dict[str, str]) -> int:
    # A link (dotfiles in a repo) stays one: the file it leads to changes.
    target = SETTINGS.resolve()
    try:
        settings = read(target)
        settings = {} if settings is None else settings
        yours = read(YOURS)
    except ValueError as e:
        print(f"{target} isn't valid JSON, so nothing was changed: {e}")
        return 1
    if not isinstance(settings, dict) or not isinstance(settings.get("hooks", {}), dict):
        print(f"{target} doesn't look like Claude Code's settings, so nothing was changed")
        return 1
    clean = without(settings, yours)
    line = clean.get("statusLine") if isinstance(clean.get("statusLine"), dict) else None
    if what == "remove":
        if clean != settings:
            save(target, clean)
        if FOLDER.is_dir():
            shutil.rmtree(FOLDER)
            print(f"removed {FOLDER}")
        shutil.rmtree(HOME / ".local/state/duckmux", ignore_errors=True)
        print("DuckMux is off this machine, but for its key in ~/.ssh/authorized_keys and the last usage numbers in ~/.cache/claude-usage.")
        return 0

    wanted = with_us(clean)
    stale = [n for n, text in scripts.items() if not (FOLDER / n).is_file() or (FOLDER / n).read_text() != text]
    if what == "show":
        for name, found in (("Claude Code", version("claude", "--version")), ("tmux", version("tmux", "-V")), ("zellij", version("zellij", "--version"))):
            if found:
                print(f"found {name}: {found}")
        if wanted == settings and not stale:
            print("already set up")
            return 0
        print("this would change:")
        for name in stale:
            print(f"  {FOLDER / name}: {'a new version' if (FOLDER / name).exists() else 'added'}")
        if wanted.get("hooks") != settings.get("hooks"):
            print(f"  {target}: hooks added for {', '.join(dict.fromkeys(e for e, *_ in EVENTS))}" + (" (yours stay)" if clean.get("hooks") else ""))
        if wanted["statusLine"] != settings.get("statusLine"):
            print(f"  {target}: status line goes through DuckMux" + (f", which shows yours: {line.get('command')}" if line else " (which shows nothing)"))
        return 10
    FOLDER.mkdir(parents=True, exist_ok=True)
    for name, text in scripts.items():
        write(FOLDER / name, text, 0o755)
    if line:
        write(YOURS, json.dumps(line, indent=2, ensure_ascii=False) + "\n", 0o644)
    else:
        YOURS.unlink(missing_ok=True)
    if wanted != settings:
        save(target, wanted)
    print("done. Claude sessions that are already running show up after you restart them.")
    return 0


def save(target: Path, new: dict) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    mode = 0o600
    if target.exists():
        mode = target.stat().st_mode & 0o777
        backup = target.with_name(f"{target.name}.{time.strftime('%Y%m%d-%H%M%S')}")
        shutil.copy2(target, backup)
        print(f"saved the old settings as {backup}")
    write(target, json.dumps(new, indent=2, ensure_ascii=False) + "\n", mode)
    print(f"changed {target}")


if __name__ == "__main__":
    action = sys.argv[1] if len(sys.argv) > 1 else "show"
    if action not in ("show", "install", "remove"):
        sys.exit(__doc__)
    if len(sys.argv) > 2:  # from setup, with the scripts along
        given = json.loads(base64.b64decode(sys.argv[2]))
    else:
        given = {name: Path(__file__).with_name(name).read_text() for name in SCRIPTS}
    sys.exit(main(action, given))
