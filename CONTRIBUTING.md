# Working on this

A web page that shows the terminal sessions on your machines, with a reading view for coding
agents. `README.md` says what it does and how to run it, `PLUGINS.md` how to add a multiplexer or
an agent. `docs/DESIGN.md` says how
each part behaves and why. This file is about changing the code.

## The parts

```
phone ── page (app/static, sw.js) ── WebSocket ── server (app/server.py) ── SSH ── your machines
                                                    ├ mux/      the terminal multiplexer
                                                    └ harness/  the coding agent
```

- **The server** (Python, aiohttp) runs commands on the machines over SSH: one long `ssh -tt` for
  the terminal on each open page, and short ones for everything else. It keeps nothing itself but
  keys and the devices with notifications on (`/data`).
- **The machines** need SSH, a shell, `python3`, the multiplexer, and the agent's hooks. No service
  runs there. Scripts that need more than the shell are sent along with the command, and use the
  standard library only.
- **The page** is plain JavaScript, without a build step or a framework. The files are loaded in
  order by `index.html` and share globals; each says at the top which ones it uses.

| what happens | where to start |
|---|---|
| The list of windows, every 4 s | `read_overview` and `parse_overview` in `server.py`; `onOverview` in `app.js` |
| What the pane on screen runs | `pane_state` in `server.py`; `onPane`, `setPane` in `app.js` |
| New messages in the reading view | `read_transcript` in `server.py`, `transcript` in the harness; `onRead` in `reader.js` |
| Answering an approval | `renderPrompts` in `reader.js`; `press_option` in `server.py`, `parse_dialog` in the harness |
| Answering questions | `questions.js`; `answer` in the harness |
| What an agent is doing | `host/duckmux-hook` writes it, `state.py` reads it, `real_state` corrects it from the screen |
| Settings | `config.py`; `/api/hosts` tells the page what it needs (`applySettings` in `app.js`) |
| Logging in | `login.py` |
| Setting up a machine | `setup.py`, which runs `host/install.py` there |
| Notifications | `check_alerts` in `server.py`, `told.py` (one for each wait), `push.py`, `sw.js`, `notify.js` |

## Messages between page and server

JSON over `/ws`, with `t` as the kind. The terminal's output comes as binary. To add one: a branch in
`terminal()` in `server.py`, and one where `app.js` handles `m.t`. A request that needs an answer
carries an `id`, which the answer repeats. A page can be older than the server for a while, because
the service worker swaps it only once you leave the app: don't break what the last version sends.

## Running it

In Docker as in `README.md`, or without, which is quicker while you change things (it needs `ssh`):

```bash
DUCKMUX_URL=http://localhost:8000 DUCKMUX_LOGIN=none DUCKMUX_DATA=$PWD/data \
DUCKMUX_HOSTS=here=$USER@localhost .venv/bin/python app/server.py
```

`none` lets everyone in who reaches the port, so stop it when you're done, or use a password. With the
same variables, `.venv/bin/python app/setup.py` sets up the machine. Restart the server after a change to Python;
for the page, reload twice, because the service worker shows the old one first.

## Tests

```bash
python3 -m venv .venv && .venv/bin/pip install --require-hashes -r requirements.txt
.venv/bin/python -m unittest discover -s tests   # the server and plugins, seconds
node tests/page.mjs                              # the page, in a headless Chromium, a minute
```

Neither needs a machine, a login or an agent. For the page, `VERBOSE=1` names every check and
`SHOTS=<folder>` saves screenshots, which is the quickest way to look at a change. `CHROME` picks
the browser. If nothing is printed for 20 s, Chromium
hangs on loading pages: set `CHROME` to a script that adds `--no-proxy-server
--disable-background-networking --password-store=basic`.

Prompts, transcripts and screens in the tests are recorded from real programs. When an update of an
agent breaks something, record the new screen, add it next to the old one, and fix the parser so that
both pass. Take personal things out of a recording first.

## Rules that keep it safe

The page is shell access to every machine, so:

- The page sends named actions, never command lines. The server checks each value and builds the
  command. Quote with `shlex.quote`, also what "can't" contain anything odd.
- Anything on a screen, in a file name or in a transcript can be hostile text. On the page, make
  elements with `el()`; `innerHTML` is only for our own drawings (`duck.js`). In overview output, screens come last and indented.
- Before a key is pressed for you, the server checks that the screen still shows what you saw.
- Every request passes `login.required`, and every POST and the WebSocket check `Origin`.
- Nothing in the page's files comes from another site (see the Content-Security-Policy).

## Style

`ruff check .` has to pass. Comments say why, or what a reader couldn't guess. Words on the page are
short and plain. A new dependency needs a good reason; pin it with its hashes
(`pip-compile --generate-hashes`), and copy JavaScript libraries into `app/static/vendor/`.
