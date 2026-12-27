# Adding a multiplexer or a coding agent

The server knows neither tmux nor Claude Code. Both are plugins: a Python class in this repo,
in a list. To add one, write the module, add it to the list, and send a pull request.

| to add | subclass | in | list |
|---|---|---|---|
| a terminal multiplexer | `Mux` | `app/mux/<name>.py` | `MUXES` in `app/mux/__init__.py` |
| a coding agent (a "harness") | `Harness` | `app/harness/<name>.py` | `HARNESSES` in `app/harness/__init__.py` |

Nothing is installed on the machines for a plugin: commands run over SSH with a POSIX shell and
`python3` (standard library only). The base classes describe each method.

## A coding agent

Only four things are needed, and they give you the reading view:

```python
class Codex(Harness):
    name = "codex"
    label = "Codex"
    programs = ("codex",)  # what the multiplexer says the pane runs

    async def transcript(self, host, session, offset, back, mark):
        out = await remote.run(host, f"python3 -c {shlex.quote(READ_SCRIPT)} {session} {offset} {back} {mark}", limit=20)
        return None if out is None else json.loads(out or "{}")
```

`transcript` returns `{}` when nothing is new, else:

- `o`: how far it has read. The page sends it back as `offset` (-1 the first time).
- `first`: true if this starts the view over. Then `back` is how many bytes to read from the
  end; read further if needed to have everything after `mark` (-1: no mark).
- `more`: true if there is something earlier. `now`: the machine's clock.
- `items`, oldest first. Each has `k`, and if known `ts` (Unix time) and `p` (its position in
  the file, for "New since you left"):

| `k` | what | fields |
|---|---|---|
| `u` | you wrote | `t` |
| `a` | the agent wrote, as markdown | `t` |
| `tool`, `end`, `err` | a step started, ended, failed | `id`; for `tool` also `n` its name, `s` a few words on it |
| `cmd`, `out` | a /command or `!` command, and what it printed | `t` |
| `ask`, `asked` | it has questions for you; they're over | `id`, `qs`: `[{h, q, m, pv, o: [[label, description]]}]` |
| `qa` | a question and your answer | `q`, `a` |
| `note` | a line between messages | `t` |

Each of these adds a feature, and is left out until you write it: `doing` (what each session is at,
in the window list), `step` (a step in full), `parse_dialog` (approvals as cards), `answer`
(questions as cards), `replies` (Copy), `commands` (/completion), `usage_command` and
`parse_usage` (plan limits, context, cost), `context`, `real_state`, `topic`, `to_main`, `start`.

What only the page needs, such as the key that stops it or how to read its progress line, goes in
`app/static/harness-<name>.js`; see `harness-claude.js`, and load it in `index.html`.

### Sessions and state

The page finds an agent's session, its state and "needs you" alerts through the agent's own hooks.
They run `host/duckmux-hook <name> <state>` with JSON on stdin (`session_id`, and `message` or
`tool_name` and `tool_input` for what it asks). States: `start`, `working`, `approve`, `question`,
`done`, `end`. The script writes a small file for the pane; `app/state.py` reads them. Without
hooks there is no session, so no reading view.

## A multiplexer

`Mux` builds shell commands and reads what they print; the server runs them, several at once.
Things to know:

- The page needs a view of its own: switching windows on the phone mustn't switch them on the PC.
- Panes need an id that commands take and that the hook can report: add its environment
  variable to `panes()` in `host/duckmux-hook`, and check it in `valid_pane`. It ends up in commands.
- `overview_commands` runs on every machine every four seconds. Its last part must be the
  `screens`, with a tab before every line, so nothing on a screen can pass for something else.
- `screen_command` presses keys only if the screen still matches `when`. Prompts rely on that.

Machines say which one they use in `DUCKMUX_HOSTS`: `name=address/tmux`. Without it, it's tmux.

### Zellij, for whoever writes it

Tried with zellij 0.46.2, from a script, before there was a plugin. This works, also with nobody
attached, in about 15 ms a command:

| for | command |
|---|---|
| a session in the background | `zellij attach -b NAME` |
| `overview_commands` | `zellij --session NAME action list-panes --json`: `pane_command`, `pane_cwd`, `tab_id`, `tab_position`, `tab_name`, `title`, `is_focused` |
| `screen_command` | `action dump-screen -p ID`, `action write-chars -p ID TEXT`, `action send-keys -p ID Enter`, `action paste -p ID TEXT` |

An approval prompt of Claude Code, replayed in a pane, came out of `dump-screen` in a form that
`parse_dialog` reads. Two clients can show different tabs, each at its own size.

What to watch for:

- Pane numbers are only unique within a session. The hook reports `<session>:terminal_<number>`
  (from `ZELLIJ_SESSION_NAME` and `ZELLIJ_PANE_ID`), so use that as the pane's id. Session names can
  have spaces and slashes: check and quote them.
- `action go-to-tab N` moves the client that **typed last**, which may be the PC. For the page's own
  view, sending the keys that switch tabs through its terminal is the way to try first.
- A tab made while nobody was attached was gone afterwards. Make it once the page is attached, or
  look into why.
- The first start shows a welcome window that blocks tab actions until it's closed.
- There is no terminal device in `list-panes`, so `stty` can't tell when a program reads a password.
  Leave `stty` empty: the page still recognises most prompts by their text.

Not tried: Claude Code itself in zellij, scrolling back, and `capture_command`.

## Tests

`tests/test_state.py` checks every plugin in the lists. Add your own with screens and transcripts
recorded from the real program, and its version: they are what breaks when it's updated.
