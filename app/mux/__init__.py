"""Terminal multiplexers. One module each, with a subclass of Mux; add it to MUXES below.

A plugin only builds shell commands and reads what they print. The server runs them, over
SSH, as few round trips as it can. PLUGINS.md says how to write one.

Windows are what the page switches between (a tmux window, a zellij tab), known by a number.
Panes have an id that commands take and that hooks report (`state.py`).
"""

import remote

MAX_SCROLL = 2000


class Mux:
    name = ""

    # ---- the terminal on the page
    def attach_command(self, desktop: bool, window: int = -1) -> str:
        """Attach the page's own view of the session, making both if needed. `desktop`: without
        shrinking windows to the page's size. `window`: the one to show, picked first."""
        raise NotImplementedError

    def select_command(self, window: int) -> str:
        """Show another window in the page's view, and only there."""
        raise NotImplementedError

    # What the pane on screen runs. parse_pane gives {cols, rows, cmd, path, app_scroll, win,
    # pane, tags, stty, scrolled, pos, history}, or None; `tags` is a state.report or None.
    pane_command = ""

    def parse_pane(self, out: str) -> dict | None:
        raise NotImplementedError

    def scroll_command(self, lines: int | None) -> str:
        """lines > 0: back into history, < 0: towards the present, None: back to the bottom."""
        raise NotImplementedError

    def parse_scroll(self, out: str) -> dict:
        """{scrolled, pos, history} from scroll_command."""
        raise NotImplementedError

    def capture_command(self, lines: int) -> str:
        """The pane on screen as text, with its history, wrapped lines joined."""
        raise NotImplementedError

    def parse_capture(self, out: str) -> dict:
        """{width, cmd, pane, text} from capture_command."""
        raise NotImplementedError

    # ---- all windows, every few seconds
    def overview_commands(self, programs: list[str]) -> dict[str, str]:
        """Commands by name. The last one is "screens": the screens of panes running `programs`."""
        raise NotImplementedError

    def parse_overview(self, parts: dict[str, str]) -> dict:
        """{now, panes, clients, web_window, prefix, screens} from what each of them printed.

        panes: {win, name, named (by you), active, pane, cmd, path, title, tags}.
        clients: {session, activity, window, focused}; the page's own has the session "duckmux".
        prefix: the character of the key that starts its commands, "" if there's none.
        """
        raise NotImplementedError

    # ---- one pane, for prompts
    def valid_pane(self, pane: str) -> bool:
        raise NotImplementedError

    def screen_command(self, pane: str, keys: tuple[str, ...] = (), text: str = "", when: str = "", gap: float = 0.1) -> str:
        """Type `text`, then press `keys`, then print the screen. pane "" is the one on the page.

        `when`: press only if a line of the screen matches this regular expression (grep -E).
        Keys are named Enter, Escape, Up, Down, Left, Right, or are a character.
        """
        raise NotImplementedError

    def unscroll_command(self, pane: str) -> str:
        """Back to the bottom, so that the program gets the keys."""
        return "true"

    def tags_command(self, pane: str) -> str:
        """Prints the pane's tags for parse_tags; only for multiplexers that have them."""
        return "true"

    def parse_tags(self, out: str) -> dict | None:
        return None

    def fix_tags_command(self, pane: str, old: str, since: int, new: str) -> str:
        return "true"

    # ---- window actions
    def new_command(self, folder: str, program: str = "") -> str:
        """New window in `folder` (already quoted), running `program`; shows it and prints its number."""
        raise NotImplementedError

    def rename_command(self, window: int, name: str) -> str:
        raise NotImplementedError

    def move_command(self, window: int, to: int) -> str:
        raise NotImplementedError

    def close_command(self, window: int, quits: dict[str, tuple[str, ...]]) -> str:
        """Close it; first press the keys that let the program in it quit cleanly."""
        raise NotImplementedError


class Terminal:
    """One pane on one machine: its screen, and keys for it."""

    def __init__(self, host: remote.Host, mux: Mux, pane: str = ""):
        self.host, self.mux, self.pane = host, mux, pane

    async def screen(self, *keys: str, text: str = "", when: str = "", gap: float = 0.1, unscroll: bool = False, limit: float = 8) -> str | None:
        """The screen, after pressing these. None if the machine can't be reached."""
        first = self.mux.unscroll_command(self.pane) + "; " if unscroll else ""
        return await remote.run(self.host, first + self.mux.screen_command(self.pane, keys, text, when, gap), limit=limit)


from mux.tmux import Tmux  # noqa: E402

MUXES: dict[str, Mux] = {m.name: m for m in (Tmux(),)}
