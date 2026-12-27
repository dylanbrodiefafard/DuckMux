# How it behaves, and why

Notes for whoever changes something: what each part does and the reason it does it that way.
`CONTRIBUTING.md` says where the parts are.

## The page

- Each page connection runs `ssh -tt` from the container into the chosen host and
  attaches that machine's `duckmux` tmux session. It is created next to `main`
  (`DUCKMUX_TMUX_SESSION`) in the same session group, so it sees the same windows and keeps
  its own current window. The machine Docker runs on is reached the same way, by its address.
- Commands on the machines are sent to `sh` on its input (`script` in `remote.py`), because SSH
  gives them to the login shell, which may be fish.
- **phone** mode is a normal tmux client sized to the phone, exactly like Termius: with
  `window-size smallest` the window you're looking at shrinks on the PC while the page is
  open. **desktop** mode attaches with `-f ignore-size`, so windows keep the PC's size;
  the page polls the window size and you scroll or shrink the text to read it.
- Reconnecting: phones drop sockets while asleep without telling the page. Coming back to
  it sends a `ping`; without an answer in 1 s it reconnects (while the page is open, a
  silent connection is checked every 10 s). The last screen stays, dimmed, until tmux
  draws again, and what you type meanwhile waits and is sent then. If the connection
  fails, a message goes back in the box and keys are dropped. Hidden pages don't retry.
- `app/sw.js`, a service worker, keeps the page's files on the phone, so opening the app
  only asks the server for `/api/hosts` and the terminal. Its version is a hash of the
  files, so every build is picked up: it's fetched in the background and used once you
  leave the app. `/?login=1` skips it, which is how an expired login gets to the login page.
- Keyboard: Android's hide-keyboard gesture leaves the box focused, and a focused box opens
  the keyboard when you come back to the app. So the page lets go of the box when the keyboard
  closes, unless that's because you left (`watchKeyboard` in `app.js`).
- Compose box: Send pastes the text and presses Enter. Multi-line text goes in as one
  bracketed paste, so Claude Code and the shell don't run it line by line. An empty Send
  is just Enter. Ctrl+Enter sends from a desktop keyboard. Unsent text is kept as a draft.
- **AI / shell input.** The server polls the pane's `#{pane_current_command}` and path.
  For AI tools (`claude`, `codex`, `opencode`, …, `AI_COMMANDS` in `app.js`) the box is
  prose: autocorrect, capitals, Enter = new line. For anything else it is a command line:
  no autocorrect, monospace, Enter runs it, and a strip of suggestions from the machine's
  bash, zsh or fish history (ranked by recency and use) and file names from the pane's directory. Tap a suggestion to fill the box, hold it to run it. ⇥ types the line
  into the shell and presses Tab. The AI/Shell chip overrides the guess until the pane's
  program changes; a ring means you chose it. Each mode has its own draft, so a half-written
  message never lands at a prompt. Pasted lines stay in the box until Send. After ⇥ or ↑ the
  text is on the shell's own line: the box adds to it, and Backspace in the empty box (or
  the ⌫ key) deletes there. History is as current as the shell
  writes it: fish does at once, bash only with `history -a` in its prompt, zsh with `INC_APPEND_HISTORY`.
- Passwords: when a program reads one, a masked box takes the message box's place. The
  server sees it in the pane's terminal settings (`stty`: line input without echo), checked
  with every pane poll and as soon as output stops. Prompts it can't see, in ssh inside the
  pane or in a container, are recognised by text ("…password:" at the cursor). The masked box
  is never saved, never used for suggestions, and not kept when a connection fails.
- 🎤 records in the browser (raw 16 kHz PCM, AudioWorklet) and `/api/stt` passes the WAV
  to `DUCKMUX_STT_URL`, if there is one; the text lands in
  the compose box for you to check and send. While it records, a panel with the level, the
  time, Cancel and Done takes the box's place (5 min cap).
- Sessions: the host button opens a list of every tmux window on every machine, by what it
  needs: Needs you, Working, Quiet, Shells, then the machines themselves. Claude's windows
  show their last line, context and prompt cache. Polled every 4 s by one server-side
  watcher. Tap a window to go there; a tap within 0.45 s of the order changing is ignored. The badge on the host
  button counts windows waiting for you elsewhere. Claude's state comes from a
  hook. The server reads the files that `host/duckmux-hook` keeps on the machine, and the tmux pane
  options `@claude_state`, `@claude_msg` and `@claude_since` of an older hook; the later counts.
- The hook misses two things: Esc, and an approved command starting. The watcher also reads
  the screens of busy or asking Claudes (`harness/claude.py`, `real_state`) and corrects
  the state where the hook put it, 5 s after the hook last set it.
- **Reading view** (`reader.js`): in a Claude window, the conversation as formatted text
  over the terminal, which stays connected underneath. The lines button in the dock
  switches; the choice is kept per device (on for phones). It reads the session's
  transcript from an offset every 1.2 s while Claude works (3 s otherwise). Tool calls
  between two pieces of text fold into one line ("12 steps"): a tap lists them, another
  shows one step's input, output and diff, fetched only then. Claude's progress updates
  between steps are messages too: Claude Code stores many of them as `thinking` with
  `thinkingDisplay: "updates"` (`said` in `claude.py`). Claude Code can also hold a turn's
  messages back until it ends (seen in 2.1.358 after an automatic compaction); until then they
  come from its records of what it sends to the API (`request` in `claude.py`), one step late.
  Progress and permission mode come from the terminal's own last lines. Things only the terminal can show (`/model`,
  `/resume`, ^O, Esc Esc, …) switch to it. Its colours are the terminal palette of the
  chosen theme (`--ansi-*`, from `themes.js`), your messages have the machine's; code is
  coloured by `highlight.js`, written for shell commands first. `tests/page.mjs` checks
  every text for 4.5:1 contrast in both themes. Markdown is split by marked and built as DOM
  nodes, never as HTML.
- **Glass**: in the reading view the top bar and the dock float over the text (`body.glass`).
  Your own scrolling puts the bar and the dock's row of buttons away; scrolling back or
  reaching the end brings them back (`setFold`). Nothing else moves them, and neither the
  text nor the terminal behind it changes size. Light round the message box moves while Claude
  works and is yellow when it asks (only transforms are animated, none with reduced motion).
  The text is Atkinson Hyperlegible Next (`vendor/fonts/`, OFL).
- The row of buttons there has no raw keys: Yes and No when the last reply ends with a
  question, and the shortcuts that insert text. They only fill the box. Stop (Esc) is next to
  Claude's current step, the permission mode opens a sheet to change it, and the terminal
  button brings all keys back.
- **Main agent only**: with a subagent open in the terminal, Claude Code sends messages to that
  one. So before anything from the reading view goes out (messages, Stop, the permission mode),
  `to_main_agent` reads the screen and goes back to the main agent through the list under the
  box; Esc would stop the subagent. It sends nothing into a prompt or a menu. The page says if
  it had to switch, and puts a message that didn't go out back in the box. The terminal view
  sends to whatever it shows. Subagents can't ask questions; their permission prompts come up
  in the main agent's screen.
- **Text size**: pinching the reading view changes its text (10–32 px, kept per device) and
  keeps the line between your fingers in place; Settings has buttons for it and for the
  terminal's own size. The browser's page zoom is off everywhere (`touch-action` on `body`),
  because the page sizes itself to the visible area and zooming broke the layout.
- **Top of the reading view** (`usage.js`, `renderTop`): the window, how full its context is
  and, from 75%, the plan's limits. The line under it is the context up to the auto-compact point, in the
  colours of the context view, which is one tap away. Its length comes with every overview;
  its parts are asked for when the size has changed, at most every 15 s.
- **Prompt cache**: next to the context, how long it stays warm ("warm 47 m", yellow for the last
  10 minutes) or "cold" with what the next message costs to write the conversation again. The
  context view compares both. The expiry is Claude Code's own (`prompt_cache.expires_at` in
  its status line data); the prices are a small table in `usage.js` (`CACHE_PRICE`) to keep up
  with the price list. On a plan they're a measure of usage, not a bill.
- **Times**: under your messages, next to Share, and behind the steps in between; a date line
  where the day changes. In the phone's own time zone.
- **New since you left**: the page remembers per session how far into the transcript you
  were when you were last at its end (`tw.seen`, on the device). Coming back to the app or
  the window puts a line there and opens at it. A message typed on another device moves it.
  When the app was closed meanwhile it loads everything since then (up to 100 MB of
  transcript, about a day of non-stop work), not only the usual last part.
- **Share** under a finished reply opens the phone's share menu with that reply as plain text
  (copies it where there is no share menu).
- **Run in… and back** (`errand.js`): the shell window a command was sent to gets a "Back to
  Claude with the output" button. It captures the pane, cuts out everything from the first
  command sent (by its text after a prompt) and puts it in Claude's message box. Nothing is
  sent until you press Send. Long output keeps its first 20 and last 130 lines.
- The **window list** shows each Claude's current step, or the start of its last reply, read
  from the ends of the transcripts while the menu is open (`doing`).
- **Claude's prompts**: the server parses a permission prompt or question from the screen
  (`parse_dialog`) and the page shows it with its options, at the end of the reading view or,
  for another window or machine, as a card. Each prompt gets an id for as long as it's on
  screen, at any size: one taller than the screen shows only its end, and the card says so.
  An answer carries that id; the server reads the screen again, presses the number only if
  it's still the same prompt, checks that Claude took it, and sends the new state before it
  replies. An answer given while the connection is being checked waits for it.
  Taps in the first 0.6 s are ignored. In auto mode Claude Code refuses a prompt by itself
  after two minutes and counts down inside it: that time is left out when prompts are
  compared (`COUNTDOWN` in `claude.py`), and the page shows its own. Answers that aren't
  taken are in the log with the reason ("a prompt wasn't answered", "questions not answered").
- **Claude's questions** (AskUserQuestion, `questions.js`) come from the transcript, which has
  them in full while they're open; the screen only shows where Claude is in them. The card
  goes through them one at a time: tap a choice, tick several, or write or dictate your own
  answer in the message box, which then doesn't go to Claude as a message. Several questions
  end on a page with your answers; nothing is sent before that. The server
  (`answer_questions`) then types them into the terminal key by key and reads the screen after
  each one. It stops at anything unexpected (an answer begun in the terminal, words that
  didn't arrive whole) and submits several only if Claude's own summary has them all.
  Questions with previews, and any the transcript doesn't have, point to the terminal.
- **Completion**: `/` at the start of a message to Claude lists commands (built-in list in
  `claude.py`, plus the machine's own commands and skills, by how often you used them), `@`
  lists the project's files. **Sent** in the host menu keeps your last 20 messages on the
  device. The host button always opens the menu; its badge only counts.
- **+** in the dock of a Claude window opens another window with a new Claude in the same
  project folder (the one Claude was started in) and goes there.
- Window actions: "+ New window" under each machine (a shell, a shell in the current
  folder, or Claude in a folder: folders other windows use, or type one with directory
  suggestions). Hold a window for Rename, Move left/right and Close (always confirmed;
  Claude gets Ctrl-C twice first). The page sends named actions (`new`, `rename`, `move`,
  `close`) and the server builds each tmux command itself, targeting `main:<index>`.
- Alerts: when Claude has waited `DUCKMUX_NOTIFY_AFTER` (60) seconds for approval, an
  answer or a new prompt, the page's own notifications tell you, also when it's closed. A prompt
  that counts down to refusing itself is sent at once. Not while a visible page shows that
  window or a terminal on it was used in the last minute. Each wait alerts once: the last one of
  every pane that you were told about or saw is kept in `/data/waits.json` (`told.py`), so neither a
  restart nor a machine that was away for a moment repeats it. Tapping one goes to the window, and one
  you've dealt with elsewhere disappears when you open the app. Turn them on per device in
  Settings, which sends a test. This is Web Push (`push.py`): it needs https, and on an iPhone or
  iPad the page has to be on the Home Screen. The server sends each one, encrypted for that
  browser, to its maker's push service (Google, Mozilla, Apple), which sees when and how long, not
  what. Its key and the devices are in `/data`; lose
  the key and every device has to open the page again. `DUCKMUX_PUSH_CONTACT` is what push
  services are told about who runs this (`mailto:…` or a URL; a placeholder by default).
- ntfy (`DUCKMUX_NTFY_URL`, optional) gets an alert only if no device has notifications on or
  none could be reached.
- Attach (paperclip, or paste a file): uploads to `~/.cache/duckmux/uploads/` on the
  host (mode 700, pruned after 7 days; 40 MB max) and puts the path in the message.
  Photos over 1.5 MB are scaled to 2048 px JPEG first.
- Theme: Settings → Theme picks Catppuccin Mocha (dark) or Latte (light). The page
  repaints at once. With `DUCKMUX_THEME_COMMAND` the server runs that on every machine, so your
  terminal and tmux can switch too, and the overview poll reads `DUCKMUX_THEME_FILE`, so a switch
  made on a PC reaches the page within a few seconds. Page and terminal colours live in
  `app/static/themes.js`.
- Claude usage: the pill, in the host menu and from 75% also in the dock, shows the 5-hour and weekly plan windows as two
  thin bars, blue, then yellow from 75%, then red from 90%. Tap it for the sheet: both
  windows with reset countdowns and clock times, how old the reading is, and every
  Claude session on every machine (state, model, effort, estimated cost, lines changed,
  context against the auto-compact point). Tap a session for its context: the
  composition bar (system and tools, prompts, replies, tool calls, tool output, other),
  context over the session with the auto-compact line, tool output by tool, and the
  biggest single items. The data comes from `host/duckmux-statusline` (read by
  the overview poll) and `harness/claude_context.py` (run per request, `{t: "context"}`). The
  chart colours aren't Catppuccin's, whose hues are hard to tell apart for colour-blind people. Per-model
  limits (Fable) aren't available, so the sheet links to claude.ai for them.
- Rendering: xterm.js's WebGL renderer (`vendor/addon-webgl.js`), with the DOM
  renderer as fallback when WebGL is missing or the GPU drops the context. Text is
  bundled JetBrains Mono (`vendor/fonts/`, OFL), so every device shows the same
  face; the page re-measures the cell size once the font has loaded. Ligatures are
  not possible here: `@xterm/addon-ligatures` needs Node to read font files.
- Layout: the terminal fills the screen; all controls sit in one dock at the bottom. The
  host button (status dot + name) opens a sheet with the machines, Copy and Settings.
  In the terminal, shell mode shows suggestions in place of the keys while typing; writing a message to an
  AI tool hides the key row so more terminal stays visible above the keyboard.
- Shortcut keys are configurable in Settings, per device (`label = keys` in one scrolling
  row; the syntax is in the defaults' comments). In Claude Code the row starts with the
  section for its state, `[ask]`, `[working]` or `[idle]`, followed by the other two and
  `[ai]`, because the state can lag (Esc reports none). Taps within 0.45 s of the row
  changing are ignored, so Esc can't turn into 1 (approve). `[shell]` and `[all]` as named. `ctrl` / `alt` buttons
  are sticky: they apply to the next button or the next letter typed in the compose box.
  `insert:text` types into the compose box instead of the terminal.
- Drag up/down on the terminal to scroll; a flick keeps gliding (touch to stop it). In a
  shell the page drives tmux copy mode line by line over SSH (`scroll` messages), with a
  "↓ Latest" pill while scrolled back; typing or sending jumps back to the bottom first.
  Full-screen or mouse-aware apps (Claude Code, vim, less) get one wheel event per 3 lines
  dragged and scroll themselves. Desktop mode scrolls the page instead.
  Swipe left/right to go to the next/previous tmux window.
- Copy (or a long press on the terminal) opens the pane's text and 3000 lines of history
  as plain text. Tap a paragraph to copy it, long-press to select part of it natively, or
  Copy all. A long press opens it at the pressed line. `capture-pane -J` joins lines the
  terminal wrapped; "Join wrapped lines" also joins lines a program like Claude Code broke
  itself (the next word wouldn't have fitted and the indentation continues). Untick it for code.
- In a window running Claude Code, Copy opens on **Claude**: its last 30 replies as markdown,
  read from the session's transcript (`~/.claude/projects/*/<session>.jsonl`, found through
  the pane's `@claude_session`). Claude Code has no tmux history and shortens tool calls with
  `…`, so the pane's own text is incomplete. A code block copies with one tap, without the
  fences; **Run in…** under it puts the command in the box of a shell window you pick, on any
  machine, and runs nothing until Send. **Screen** switches to the pane's text; a long press on a line that isn't in a
  reply goes there by itself.
- Touching the terminal closes the compose keyboard and never opens one (its input is
  read-only on touch screens); taps go to tmux as mouse clicks (mouse mode on). The terminal keeps no scrollback of its own (tmux has it), so
  there's no scrollbar gutter.
- "Add to Home screen" installs it as an app (`manifest.webmanifest`).

## Names

A window is called after its folder, and a Claude window also shows what the session is about:
the title Claude Code gives it, without the folder's name in front. A folder like `solver/repo`
is called `solver` (`PLAIN_FOLDERS`). A name you gave a window yourself stays. The number only
shows when two windows would look the same. The full folder is in the sheet you get by holding
a window.

## The duck

In the reading view a rubber duck floats at the end of the conversation and acts out what
Claude is doing (`duck.js`, `duck.css`). `renderStatus` in `reader.js` tells it, from the
state, the progress line and the step that's running:

| Duck | When |
|---|---|
| thought bubble | working, no step yet |
| magnifying glass | reading or searching files |
| hard hat and hammer | commands, and any tool it doesn't know |
| laptop | editing or writing files |
| surfboard | the web |
| ducklings (up to 3) | starting agents: one for each in a row |
| question mark | Claude asks you something |
| wince | a step just failed |
| squeezed flat | compacting the conversation |
| hops, then floats | done; not if you stopped it |
| head turned to the box | you're writing |
| nightcap | nothing for 3 minutes |

It takes no reading space: it floats in the gap that was always between the last line and the
dock, with the dock's edge as its waterline, and scrolls away with the conversation. The tests
measure the row with and without it, and check that no pose covers any text.

Next to it is the trail (`trail.js`): what Claude did since your last message. Each step is a
bar, coloured by kind (reading, commands, edits, web, agents; square and red if it failed) and
longer the longer it took, under the time so far. Half of all steps take a few seconds or less,
so only one that takes 5 s or more says what it is. When the work is done the trail stays as a
summary, and a tap on it lists the steps with their times. The reader script sends when each
step ended (`e`, or an `end` item) and the machine's clock (`now`), as the phone's may differ.
The permission mode is in the top bar.

Footprints mark the steps and its head signs older replies. Tapping it squeezes it and sends
nothing. Settings switches it off (kept per device), and the trail then has the row to itself. New tools
go in `duckJob`; a pose is a group in the drawing plus its `data-act` rules.

## Updating xterm.js or marked

Download the `@xterm/xterm`, `@xterm/addon-fit` and `@xterm/addon-web-links` tarballs from
the npm registry, check each against the registry's `dist.integrity`, copy `lib/*.js` (and
`css/xterm.css`) into `app/static/vendor/`, and update `vendor/VERSIONS`. The same goes for
`marked` (`lib/marked.umd.js`, without its last `sourceMappingURL` line).
