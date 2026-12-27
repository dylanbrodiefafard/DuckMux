# DuckMux

Your terminal sessions and coding agents, on your phone.

DuckMux is a web page for the [tmux](https://github.com/tmux/tmux) sessions on your own machines, made
for a phone's screen and keyboard. For [Claude Code](https://code.claude.com) it has more than a
terminal:

- **Reading view**: the conversation as text you can read, with the steps folded away.
- **Approvals and questions** as cards you tap.
- **Notifications** when Claude needs you, also when the page is closed.
- **Usage**: plan limits, and for each session its context, prompt cache and cost.
- **Every session on every machine** in one list, the ones that need you first.
- A duck that acts out what Claude is doing. You can switch it off.

It's a small server in Docker that reaches your machines over SSH. Nothing runs on the machines except
two short scripts that Claude Code calls.

This is a hobby project. It's used every day, but by few people, and it reads Claude Code's screen, so an
update of Claude Code can break approvals until someone fixes them here. Last checked with Claude Code
2.1.358.

## Before you start: this page is a shell on all your machines

Whoever gets in can do anything you can do. So:

- **Don't expose it to the internet.** Keep it on your home network and use a VPN (WireGuard, Tailscale)
  from outside.
- **Put it behind a reverse proxy with https**, preferably one that asks for a login of its own (OAuth).
  Without https there are no notifications, no microphone and no app on the Home Screen.
- Don't publish its port to your network next to the proxy. The example only opens it to the machine it
  runs on.

## What you need

- Docker, on a machine that can reach the others.
- On each machine: an SSH server, tmux, and `python3`. Linux is what it's used on. macOS should work
  but nobody has tried it. Your shell can be bash, zsh or fish.
- For the reading view, notifications and usage: Claude Code on that machine.

Other terminal multiplexers and agents can be added as plugins: see [PLUGINS.md](PLUGINS.md).

## Setting it up

1. Get the files ready:

   ```bash
   git clone https://github.com/dylanbrodiefafard/DuckMux.git && cd DuckMux
   cp docker-compose.example.yml docker-compose.yml
   cp .env.example .env      # then fill it in: the address, your machines, the login
   docker compose up -d --build
   docker compose logs       # says what's wrong if it doesn't start
   ```

2. Let it into your machines, and set up Claude Code there:

   ```bash
   docker compose exec duckmux setup
   ```

   For each machine it shows the machine's key for you to compare, gives you a line for
   `~/.ssh/authorized_keys`, lists what it would change for Claude Code, and asks before it does. Your
   own hooks and status line stay. Run it again after an update, or with names to do only those
   machines.

3. Point your reverse proxy at `127.0.0.1:8000`. It has to pass WebSockets on. With Caddy that's all:

   ```
   term.example.com {
       reverse_proxy 127.0.0.1:8000
   }
   ```

4. Open the page, add it to your Home Screen, and turn on notifications in Settings. On an iPhone they
   only work from the Home Screen.

Claude sessions that were already running show up once you restart them.

To undo what setup did on a machine: `docker compose exec duckmux setup --remove <name>`, then take its
line out of `authorized_keys`.

## Logging in

`DUCKMUX_LOGIN` has no default: DuckMux doesn't start until you choose.

| `DUCKMUX_LOGIN` | who gets in | also set |
|---|---|---|
| `password` | whoever knows the password. A device stays logged in until it hasn't been used for 90 days. After 10 wrong tries nobody can log in for 5 minutes. A new password logs everyone out. | `DUCKMUX_PASSWORD` or `DUCKMUX_PASSWORD_FILE` |
| `oauth2-proxy` | the people you name. DuckMux asks your [oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) about every request itself, so going round the reverse proxy doesn't help. It needs `--set-xauthrequest`, and the address ends in `/oauth2/auth`: `http://oauth2-proxy:4180/oauth2/auth`. | `DUCKMUX_OAUTH2_PROXY_URL`, `DUCKMUX_USERS` |
| `header` | the people you name, by a header your reverse proxy sets after its login (Authelia, Authentik, Tailscale Serve). Only believed from the proxy's address. The proxy has to remove that header from what browsers send. | `DUCKMUX_LOGIN_HEADER`, `DUCKMUX_PROXY`, `DUCKMUX_USERS` |
| `none` | anyone who can reach the port. Only if something else already keeps everyone out. | |

## Settings

All are environment variables. A name with `_FILE` reads the value from a file, for Docker secrets.

| | |
|---|---|
| `DUCKMUX_URL` | The page's address, as you open it. Requests from other addresses are refused. |
| `DUCKMUX_HOSTS` | Your machines: `name=user@address`, with commas between. `:port` and `/multiplexer` can follow the address. The machine that Docker runs on needs its network address too, not `localhost`. |
| `DUCKMUX_SSH_USER` | The user for machines that don't name one. |
| `DUCKMUX_SSH_KEY` | A private key of yours, without a passphrase. By default it makes its own in `/data`. |
| `DUCKMUX_KNOWN_HOSTS` | Your machines' host keys. Default: `/data/known_hosts`, which `setup` fills. |
| `DUCKMUX_LOGIN`, `_PASSWORD`(`_FILE`), `_USERS`, `_OAUTH2_PROXY_URL`, `_LOGIN_HEADER`, `_PROXY` | See above. `_USERS` and `_PROXY` (addresses or networks) take several, with commas. |
| `DUCKMUX_TMUX_SESSION` | The tmux session it shows, made if it isn't there. Default: `main`. |
| `DUCKMUX_NOTIFY_AFTER` | How many seconds Claude waits before you get a notification. Default: 60. |
| `DUCKMUX_COLOURS` | A colour per machine: `desktop=green,server=#89b4fa/#135bea`. One of blue, green, peach, magenta, yellow and cyan, or your own for the dark and the light theme. |
| `DUCKMUX_STT_URL`, `DUCKMUX_STT_MODEL` | A speech service with OpenAI's `/v1/audio/transcriptions`, for a microphone button. Your phone's own dictation works without. |
| `DUCKMUX_NTFY_URL`, `DUCKMUX_NTFY_TOPIC`, `DUCKMUX_NTFY_TOKEN`(`_FILE`) | An [ntfy](https://ntfy.sh) server, used when no device has notifications on or none could be reached. |
| `DUCKMUX_PUSH_CONTACT` | A `mailto:` or web address that push services get to see, in case your server causes trouble. |
| `DUCKMUX_THEME_COMMAND`, `DUCKMUX_THEME_FILE` | A command to run on every machine when you switch theme, given `mocha` or `latte`, and a file there that holds the current one. |
| `DUCKMUX_DATA`, `DUCKMUX_PORT` | Default: `/data` and `8000`. |

Back up `/data`. Without it you have to run `setup` again, and open the page once on every device.

## What it stores, and who sees what

- On the server, in `/data`: its SSH key, your machines' host keys, the keys for notifications and
  logins, and when each agent last waited for you. No conversations.
- On your machines: what Claude is doing, in `~/.local/state/duckmux`, usage numbers in
  `~/.cache/claude-usage`, and files you attach, for a week, in `~/.cache/duckmux`.
- Notifications go through your browser maker's service (Google, Mozilla, Apple), encrypted for your
  device. They see that there was one and how long it is.
- The page loads nothing from other sites.

## If something doesn't work

- **It doesn't start**: `docker compose logs` lists every setting that's wrong.
- **A machine is unreachable**: the log says why. Usually `setup` hasn't been run for it.
- **No reading view for a Claude session**: run `setup` for that machine, then restart that session.
- **Approvals don't show up as cards**: probably a Claude Code update. The terminal view still works.
  Please open an issue with the version and what the screen shows, without anything private.
- **"bad origin"**: `DUCKMUX_URL` isn't the address you opened.

## Working on it

[CONTRIBUTING.md](CONTRIBUTING.md) explains how the code fits together, [PLUGINS.md](PLUGINS.md) how to add
a multiplexer or an agent, and [docs/DESIGN.md](docs/DESIGN.md) how everything behaves and why.

MIT licence, see [LICENSE](LICENSE). It includes [xterm.js](https://xtermjs.org), [marked](https://marked.js.org),
JetBrains Mono and Atkinson Hyperlegible Next, whose licences are in `app/static/vendor/`, and the
[Catppuccin](https://catppuccin.com) colours. DuckMux isn't made or endorsed by Anthropic.
