"""The machines, and running commands on them over SSH."""

import asyncio
import contextlib
import itertools
import os
import re
import shlex
import subprocess
from pathlib import Path
from typing import NamedTuple

import config

SSH_USER = config.get("SSH_USER")
# Yours, or one the server makes in its data folder; the same for the machines' own keys.
OWN_KEY = config.DATA / "ssh_key"
KEY_FILE = config.get("SSH_KEY", str(OWN_KEY))
KNOWN_HOSTS = config.get("KNOWN_HOSTS", str(config.DATA / "known_hosts"))


class Host(NamedTuple):
    name: str
    addr: str
    mux: str = "tmux"  # its terminal multiplexer, a name in mux.MUXES
    user: str = ""
    port: int = 22

    @property
    def known_as(self) -> str:
        """Its name in a known_hosts file."""
        return self.addr if self.port == 22 else f"[{self.addr}]:{self.port}"


HOST = re.compile(r"(?P<name>[A-Za-z0-9._-]+)=(?:(?P<user>[a-z_][a-z0-9_.-]*)@)?"
                  r"(?P<addr>[A-Za-z0-9][A-Za-z0-9.-]*|\[[0-9A-Fa-f:.]+\])(?::(?P<port>\d{1,5}))?(?:/(?P<mux>[a-z0-9-]+))?", re.ASCII)


def parse_hosts(spec: str, known: frozenset[str] = frozenset({"tmux"})) -> dict[str, Host]:
    """'attic=192.0.2.1,nas=me@nas.lan:2222/tmux' -> ordered {name: Host}."""
    hosts = {}
    for raw in spec.split(","):
        item = raw.strip()
        if not item:
            continue
        m = HOST.fullmatch(item)
        if not m:
            config.problems.append(f"DUCKMUX_HOSTS: {item!r} isn't name=address or name=user@address:port/multiplexer")
        elif (m["mux"] or "tmux") not in known:
            config.problems.append(f"DUCKMUX_HOSTS: {item!r}: no multiplexer {m['mux']!r}, there's {', '.join(sorted(known))}")
        elif not (m["user"] or SSH_USER):
            config.problems.append(f"DUCKMUX_HOSTS: {item!r} has no user: write {m['name']}=user@{m['addr']}, or set DUCKMUX_SSH_USER")
        else:
            hosts[m["name"]] = Host(m["name"], m["addr"].strip("[]"), m["mux"] or "tmux", m["user"] or SSH_USER, int(m["port"] or 22))
    if not hosts and not spec.strip():
        config.problems.append("DUCKMUX_HOSTS is empty: the machines, as name=address,…")
    return hosts


def make_key() -> bool:
    """Make the server's own SSH key if there's none and you didn't set one. True if it's new."""
    if config.get("SSH_KEY") or OWN_KEY.exists():
        return False
    OWN_KEY.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "duckmux", "-f", str(OWN_KEY)], check=True)
    return True


def private_key_copy(src: str) -> str:
    """Copy the SSH key to the private tmpfs with mode 0600 and return its path.

    ssh ignores a key that looks group-readable, and a mounted file's mode or ACL can make it so.
    """
    dest = f"/tmp/ssh_key.{os.getpid()}"  # noqa: S108 (tmpfs owned by this user, mode 0700)
    data = Path(src).read_bytes()
    with contextlib.suppress(FileNotFoundError):
        os.unlink(dest)
    fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(data)
    return dest


def ssh_base(host: Host) -> list[str]:
    return [
        "ssh",
        "-i", KEY_FILE,
        "-o", "IdentitiesOnly=yes",
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", f"UserKnownHostsFile={KNOWN_HOSTS}",
        "-o", "ConnectTimeout=8",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=3",
        # Share one SSH connection per host between the terminal and size polling.
        "-o", "ControlMaster=auto",
        "-o", "ControlPath=/tmp/cm-%C",
        "-o", "ControlPersist=120",
        "-o", "LogLevel=ERROR",
        "-p", str(host.port),
        "-l", host.user,
        host.addr,
    ]


# SSH hands a command to your login shell, which may be fish. So that only starts sh, and sh
# reads the command from its input. The PATH is also short there: add where tmux may be.
PREAMBLE = 'PATH="$PATH:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin"; [ -n "$LC_ALL$LC_CTYPE$LANG" ] || export LC_CTYPE=C.UTF-8; '


def script(command: str) -> bytes:
    # Read to the end before any of it runs, so nothing in it can eat the rest.
    return f"{{ {PREAMBLE}{command}\n}} </dev/null\n".encode()


def posix(command: str) -> str:
    """A command whose input is needed for something else, for any login shell."""
    return f"sh -c {shlex.quote(PREAMBLE + command)}"


async def call(host: Host, command: str, limit: float = 10) -> tuple[int, str, str]:
    """Run a short command on a host over the shared SSH connection: (exit code, output, errors).
    255 if the host can't be reached, 124 if it took too long."""
    proc = await asyncio.create_subprocess_exec(
        *ssh_base(host), "sh", stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(script(command)), limit)
    except TimeoutError:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
        return 124, "", "timed out"
    return proc.returncode or 0, out.decode(errors="replace"), err.decode(errors="replace")


async def run(host: Host, command: str, limit: float = 10) -> str | None:
    """What a command printed, or None if it failed."""
    code, out, _ = await call(host, command, limit)
    return out if code == 0 else None


def join(parts: dict[str, str]) -> str:
    """One command that prints what each part prints, for `split`. One round trip."""
    return "; ".join(f"printf '\\n=={name}==\\n'; {command}" for name, command in parts.items())


def split(out: str, names: list[str]) -> dict[str, str]:
    """What each part of a `join` printed, by name, in the same order. Put a part that shows a
    screen last: anything can be on it, and after the last name nothing counts as a heading."""
    found, rest = {}, out.partition(f"\n=={names[0]}==\n")[2]
    for name, after in itertools.pairwise(names):
        found[name], _, rest = rest.partition(f"\n=={after}==\n")
    return {**found, names[-1]: rest}
