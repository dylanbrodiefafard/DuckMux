"""tmux. One session has your windows (DUCKMUX_TMUX_SESSION, "main"); it's made if it isn't there.
The page attaches `duckmux`, grouped with it, so it sees the same windows and keeps its own
current one."""

import re
import shlex
import time

import config
import state
from mux import Mux

PANE_ID = re.compile(r"%\d{1,9}")
MAIN = config.get("TMUX_SESSION", "main")
if not re.fullmatch(r"[A-Za-z0-9_-]+", MAIN) or MAIN == "duckmux":
    config.problems.append(f"DUCKMUX_TMUX_SESSION: {MAIN!r} can't be used as the session's name")
ENSURE = (f'tmux has-session -t ={MAIN} 2>/dev/null || tmux new-session -d -s {MAIN} -c "$HOME"; '
          f"tmux set-option -t {MAIN} destroy-unattached off >/dev/null; ")
SCROLL_REPORT = "display-message -p -t duckmux '#{pane_in_mode}:#{scroll_position}:#{history_size}'"
TAGS = "#{@claude_state}\t#{@claude_since}\t#{@claude_session}"


def tags(fields: list[str], msg: str = "") -> dict | None:
    """Tags set by an older hook, from before there were state files."""
    return state.report(*fields, msg, "claude") if any(fields) else None


class Tmux(Mux):
    name = "tmux"

    def attach_command(self, desktop: bool, window: int = -1) -> str:
        # Kept on detach, so the page returns to the window it was showing.
        # desktop: ignore-size keeps the windows at the PC's size instead of
        # shrinking them to the phone.
        # window: picked before attaching so nothing typed can reach another.
        flags = " -f ignore-size" if desktop else ""
        select = f"tmux select-window -t duckmux:{window} 2>/dev/null; " if window >= 0 else ""
        return (
            f"{ENSURE}"
            f"tmux has-session -t =duckmux 2>/dev/null || tmux new-session -d -t {MAIN} -s duckmux; "
            "tmux set-option -t duckmux destroy-unattached off >/dev/null; "
            f"{select}exec tmux attach-session -t duckmux{flags}"
        )

    def select_command(self, window: int) -> str:
        return f"tmux select-window -t duckmux:{window}"

    # Window size (desktop mode) and what the active pane runs, where (for the page's
    # AI / shell modes and path suggestions). Fields are tab-separated. The second line on is
    # the pane's terminal settings, which tell when a program is reading a password.
    pane_command = (
        "p=$(tmux display-message -p -t duckmux "
        "'#{window_width} #{window_height} #{status}\t#{pane_current_command}\t#{pane_current_path}"
        "\t#{pane_in_mode}:#{scroll_position}:#{history_size}\t#{alternate_on}#{mouse_any_flag}"
        f"\t#{{window_index}}\t#{{pane_id}}\t{TAGS}\t#{{pane_tty}}') || exit 1; "
        "printf '%s\\n' \"$p\"; stty -a -F \"/dev/${p##*/dev/}\" 2>/dev/null; true"
    )

    def parse_pane(self, out: str) -> dict | None:
        line, _, stty = out.partition("\n")
        fields = line.split("\t")
        parts = fields[0].split()
        if len(parts) < 2:
            return None
        cols, rows = int(parts[0]), int(parts[1])
        status = parts[2] if len(parts) > 2 else "on"
        if status == "on":
            rows += 1
        elif status.isdigit():
            rows += int(status)
        fields += [""] * (11 - len(fields))
        return {
            "cols": cols, "rows": rows, "cmd": fields[1], "path": fields[2],
            # Full-screen apps (vim, less, htop) and mouse-aware ones get wheel events instead.
            "app_scroll": "1" in fields[4],
            "win": int(fields[5]) if fields[5].isdigit() else None,
            "pane": fields[6], "tags": tags(fields[7:10]), "stty": stty,
            **self.parse_scroll(fields[3]),
        }

    # Touch scrolling, line by line: tmux copy mode on the pane `web` shows. -e makes
    # scrolling back down to the bottom leave copy mode by itself.
    def scroll_command(self, lines: int | None) -> str:
        if lines is None:
            step = "if-shell -F -t duckmux '#{pane_in_mode}' 'send-keys -t duckmux -X cancel'"
        elif lines > 0:
            step = f"copy-mode -e -t duckmux \\; send-keys -t duckmux -X -N {lines} scroll-up"
        else:
            step = f"if-shell -F -t duckmux '#{{pane_in_mode}}' 'send-keys -t duckmux -X -N {-lines} scroll-down'"
        return f"tmux {step} \\; {SCROLL_REPORT}"

    def parse_scroll(self, out: str) -> dict:
        """'in_mode:position:history': how far back the pane is scrolled."""
        parts = out.strip().split(":")
        in_mode = parts[0] == "1"
        pos = int(parts[1]) if in_mode and len(parts) > 1 and parts[1].isdigit() else 0
        size = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else 0
        return {"scrolled": in_mode, "pos": pos, "history": size}

    def capture_command(self, lines: int) -> str:
        # -J joins the lines that tmux wrapped back up.
        return ("tmux display-message -p -t duckmux '#{pane_width}\t#{pane_current_command}\t#{pane_id}' && "
                f"tmux capture-pane -p -J -S -{lines} -t duckmux")

    def parse_capture(self, out: str) -> dict:
        first, _, text = out.partition("\n")
        width, cmd, pane = [*first.split("\t"), "", ""][:3]
        return {"width": int(width) if width.isdigit() else 80, "cmd": cmd, "pane": pane, "text": text}

    def overview_commands(self, programs: list[str]) -> dict[str, str]:
        return {
            "panes": f"date +%s; tmux list-panes -s -t {MAIN} -F '#{{window_index}}\t#{{window_name}}\t#{{pane_active}}\t#{{pane_id}}\t"
                     f"#{{pane_current_command}}\t#{{pane_current_path}}\t{TAGS}\t"
                     "#{automatic-rename}\t#{pane_title}\t#{@claude_msg}' 2>/dev/null",
            "clients": "tmux list-clients -F '#{client_session}\t#{client_activity}\t#{window_index}\t#{client_flags}' 2>/dev/null",
            "shown": "tmux display-message -p -t duckmux '#{window_index}' 2>/dev/null",
            "prefix": "tmux show-options -gv prefix 2>/dev/null",
            # A tab before every line, so nothing on a screen can pass for a pane.
            "screens": f"tmux list-panes -s -t {MAIN} -F '#{{pane_id}} #{{pane_current_command}}' 2>/dev/null | "
                       f"while read -r p c; do case \"$c\" in {'|'.join(map(shlex.quote, programs))}) "
                       "echo \"$p\"; tmux capture-pane -p -t \"$p\" | sed 's/^/\t/';; esac; done",
        }

    def parse_overview(self, parts: dict[str, str]) -> dict:
        lines = parts["panes"].splitlines()
        now = int(lines[0]) if lines and lines[0].isdigit() else int(time.time())
        panes = []
        for line in lines[1:]:
            f = line.split("\t", 11)
            if len(f) == 12 and f[0].isdigit():
                panes.append({"win": int(f[0]), "name": f[1], "named": f[9] != "1", "active": f[2] == "1", "pane": f[3],
                              "cmd": f[4], "path": f[5], "title": f[10], "tags": tags(f[6:9], f[11])})
        clients = []
        for line in parts["clients"].splitlines():
            f = line.split("\t")
            if len(f) >= 3 and f[1].isdigit() and f[2].isdigit():
                focused = len(f) > 3 and "focused" in f[3].split(",")
                clients.append({"session": f[0], "activity": int(f[1]), "window": int(f[2]), "focused": focused})
        shown = parts["shown"].strip()
        return {"now": now, "panes": panes, "clients": clients, "web_window": int(shown) if shown.isdigit() else None,
                "prefix": self.parse_prefix(parts["prefix"]), "screens": self.parse_screens(parts["screens"])}

    def parse_prefix(self, text: str) -> str:
        """'C-b' as the character that it types."""
        key = text.strip()
        return chr(ord(key[2].upper()) & 31) if re.fullmatch(r"C-[A-Za-z@\[\]^_\\]", key) else ""

    def parse_screens(self, text: str) -> dict[str, str]:
        screens: dict[str, list[str]] = {}
        lines: list[str] = []
        for line in text.split("\n"):
            if line.startswith("\t"):
                lines.append(line[1:])
            elif line:
                lines = screens.setdefault(line, [])
        return {pane: "\n".join(x) for pane, x in screens.items()}

    def valid_pane(self, pane: str) -> bool:
        return bool(PANE_ID.fullmatch(pane))

    def screen_command(self, pane: str, keys: tuple[str, ...] = (), text: str = "", when: str = "", gap: float = 0.1) -> str:
        target = shlex.quote(pane) if pane else "duckmux"
        capture = f"tmux capture-pane -p -t {target}"
        # Text goes in pieces: a long one at once would count as a paste and show as a placeholder.
        presses = [f"-l -- {shlex.quote(text[n:n + 40])}" for n in range(0, len(text), 40)] + [shlex.quote(k) for k in keys]
        guard = f"{capture} | grep -qE {shlex.quote(when)} && " if when else ""
        return "".join(f"{guard}tmux send-keys -t {target} {p}; sleep {gap}; " for p in presses) + capture

    def unscroll_command(self, pane: str) -> str:
        target = pane or "duckmux"
        return f"tmux if-shell -F -t '{target}' '#{{pane_in_mode}}' \"send-keys -t '{target}' -X cancel\""

    def tags_command(self, pane: str) -> str:
        return f"tmux display-message -p -t {shlex.quote(pane or 'duckmux')} '{TAGS}'"

    def parse_tags(self, out: str) -> dict | None:
        fields = out.strip("\n").split("\t")
        return tags(fields) if len(fields) == 3 else None

    def fix_tags_command(self, pane: str, old: str, since: int, new: str) -> str:
        if not self.valid_pane(pane) or new not in state.URGENCY or old not in state.URGENCY:
            return "true"
        return (
            f"[ \"$(tmux display-message -p -t '{pane}' '#{{@claude_state}} #{{@claude_since}}')\" = '{old} {int(since)}' ] && "
            f"tmux set -p -t '{pane}' @claude_state {new} \\; set -p -t '{pane}' @claude_msg '' \\; "
            f"set -p -t '{pane}' @claude_since \"$(date +%s)\"; true"
        )

    def new_command(self, folder: str, program: str = "") -> str:
        start = f"tmux send-keys -t {MAIN}:$i {shlex.quote(program)} Enter; " if program else ""
        return (
            f"{ENSURE}"
            f"i=$(tmux new-window -d -P -F '#{{window_index}}' -t {MAIN}: -c {folder}) || exit 1; "
            f"{start}"
            "tmux has-session -t duckmux 2>/dev/null && tmux select-window -t duckmux:$i; echo $i"
        )

    def rename_command(self, window: int, name: str) -> str:
        return f"tmux rename-window -t {MAIN}:{window} {shlex.quote(name)}"

    def move_command(self, window: int, to: int) -> str:
        return f"tmux swap-window -d -s {MAIN}:{window} -t {MAIN}:{to}"

    def close_command(self, window: int, quits: dict[str, tuple[str, ...]]) -> str:
        cases = "".join(
            f"{shlex.quote(program)}) {' sleep 0.4; '.join(f'tmux send-keys -t {MAIN}:{window} {shlex.quote(k)};' for k in keys)} sleep 1.5;; "
            for program, keys in quits.items() if keys)
        return (
            f"tmux has-session -t {MAIN}:{window} 2>/dev/null || exit 0; "
            f"case \"$(tmux display-message -p -t {MAIN}:{window} '#{{pane_current_command}}')\" in {cases}esac; "
            f"tmux kill-window -t {MAIN}:{window}"
        )
