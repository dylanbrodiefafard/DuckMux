"""Which waits you've been told about or have seen, so that each one gets a single notification.

One entry per terminal pane: the last wait there. It stays when the machine can't be reached or
the agent is out of sight for a moment, and in the data folder when the server restarts.
"""

import contextlib
import json
import logging
import os
import time
from pathlib import Path

log = logging.getLogger("duckmux")
KEEP = 60 * 86400  # seconds; a wait older than that is long gone


class Told:
    def __init__(self, path: Path):
        self.path, self.waits, self.started = path, {}, time.time()
        try:
            waits = json.loads(path.read_text())
            if not isinstance(waits, dict):
                raise ValueError("not a list of waits")
            self.waits, self.started = {k: v for k, v in waits.items() if v[1] > time.time() - KEEP}, 0
        except FileNotFoundError:
            pass
        except (OSError, ValueError, TypeError, LookupError) as e:
            log.warning("can't read %s, starting over: %s", path, e)

    def knows(self, host: str, w: dict) -> bool:
        if self.waits.get(f"{host} {w['pane']}") == [w["state"], w["since"]]:
            return True
        if w["since"] < self.started:
            # Nothing on record yet: what was waiting before the first start isn't news.
            self.add(host, w)
            return True
        return False

    def add(self, host: str, w: dict) -> None:
        self.waits[f"{host} {w['pane']}"] = [w["state"], w["since"]]
        tmp = self.path.with_suffix(".new")
        try:
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
                json.dump(self.waits, f, indent=1)
            tmp.replace(self.path)
        except OSError as e:
            with contextlib.suppress(OSError):
                tmp.unlink()
            log.warning("a restart will repeat notifications: %s", e)
