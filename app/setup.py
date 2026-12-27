"""Gets the machines ready: `docker exec -it duckmux setup [--remove] [machine …]`.

For each one: pins its host key after you've compared it, shows the line that lets the server in,
and sets up Claude Code there (host/install.py), asking before it changes anything.
"""

import asyncio
import base64
import json
import shlex
import subprocess
import sys
from pathlib import Path

import config
import remote
from mux import MUXES
from remote import Host

SCRIPTS = Path(__file__).parent.parent / "host"
if not SCRIPTS.is_dir():
    SCRIPTS = Path("/host")


def ask(question: str) -> bool:
    try:
        return input(f"{question} [y/N] ").strip().lower() in ("y", "yes")
    except EOFError:
        return False


def pinned(host: Host) -> bool:
    return subprocess.run(["ssh-keygen", "-F", host.known_as, "-f", remote.KNOWN_HOSTS], capture_output=True, check=False).returncode == 0


def pin(host: Host) -> bool:
    """Keep the machine's own key, so nothing else can pass for it."""
    if pinned(host):
        return True
    found = subprocess.run(["ssh-keyscan", "-T", "8", "-t", "ed25519", "-p", str(host.port), host.addr], capture_output=True, text=True, check=False).stdout
    keys = "".join(line + "\n" for line in found.splitlines() if line and not line.startswith("#"))
    if not keys:
        print(f"  no SSH server with an ed25519 key answers at {host.known_as}")
        return False
    shown = subprocess.run(["ssh-keygen", "-l", "-f", "-"], input=keys, capture_output=True, text=True, check=False).stdout.split()
    print(f"  its key is {shown[1] if len(shown) > 1 else '?'}\n  compare it with this, on the machine itself:\n    ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub")
    if not ask("  is it the same?"):
        return False
    try:
        with open(remote.KNOWN_HOSTS, "a") as f:
            f.write(keys)
    except OSError as e:
        print(f"  can't write {remote.KNOWN_HOSTS} ({e.strerror}). Add this line to your file:\n{keys}")
        return False
    return True


def let_in(host: Host) -> bool:
    """Whether the machine accepts the server's key, after saying what to do if not."""
    while True:
        code, _, err = asyncio.run(remote.call(host, "true", limit=15))
        if code == 0:
            return True
        print(f"  can't log in as {host.user}: {(err.strip().splitlines() or ['no answer'])[-1]}")
        public = subprocess.run(["ssh-keygen", "-y", "-f", remote.KEY_FILE], capture_output=True, text=True, check=False).stdout.split()
        print(f"  add this line to ~/.ssh/authorized_keys there:\n    restrict,pty {' '.join(public[:2])} duckmux")
        if not ask("  done? Try again?"):
            return False


def agent(host: Host, remove: bool) -> None:
    given = base64.b64encode(json.dumps({n: (SCRIPTS / n).read_text() for n in ("duckmux-hook", "duckmux-statusline")}).encode()).decode()
    program = shlex.quote((SCRIPTS / "install.py").read_text())

    def run(what: str) -> int:
        code, out, err = asyncio.run(remote.call(host, f"python3 -c {program} {what} {given}", limit=60))
        print("".join(f"  {line}\n" for line in (out + (err if code not in (0, 10) else "")).splitlines()), end="")
        return code

    if remove:
        if ask(f"  remove DuckMux from {host.name}?"):
            run("remove")
        return
    if run("show") == 10:
        run("install") if ask("  go ahead?") else print("  left as it is: no reading view or notifications for this machine")


def main(args: list[str]) -> int:
    remove = "--remove" in args
    names = [a for a in args if a != "--remove"]
    hosts = remote.parse_hosts(config.get("HOSTS"), frozenset(MUXES))
    unknown = [n for n in names if n not in hosts]
    problems = [p for p in config.problems if "HOSTS" in p] + [f"{n} isn't in DUCKMUX_HOSTS" for n in unknown]
    if problems or (args and args[0] in ("-h", "--help")):
        print("\n".join(problems) or __doc__)
        return 1
    remote.make_key()
    remote.KEY_FILE = remote.private_key_copy(remote.KEY_FILE)
    ready = True
    for host in hosts.values():
        if names and host.name not in names:
            continue
        print(f"\n{host.name} ({host.user}@{host.known_as})")
        if pin(host) and let_in(host):
            agent(host, remove)
        else:
            ready = False
            print("  not ready yet: run setup again")
    Path(remote.KEY_FILE).unlink(missing_ok=True)
    return 0 if ready else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
