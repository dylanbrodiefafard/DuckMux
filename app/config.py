"""Settings, all from DUCKMUX_… environment variables. README.md lists them.

A wrong one doesn't stop the import: it's added to `problems`, and the server prints them all
and refuses to start.
"""

import os
import re
from pathlib import Path

problems: list[str] = []


def get(name: str, default: str = "") -> str:
    return os.environ.get(f"DUCKMUX_{name}", "").strip() or default


def number(name: str, default: int) -> int:
    value = get(name, str(default))
    if not value.isdigit():
        problems.append(f"DUCKMUX_{name} has to be a number, not {value!r}")
        return default
    return int(value)


def secret(name: str) -> str:
    """From DUCKMUX_<name>, or from the file that DUCKMUX_<name>_FILE names."""
    if path := get(f"{name}_FILE"):
        try:
            return Path(path).read_text().strip()
        except OSError as e:
            problems.append(f"DUCKMUX_{name}_FILE: {e.strerror}: {path}")
            return ""
    return get(name)


def words(name: str) -> list[str]:
    return [w.strip() for w in get(name).split(",") if w.strip()]


URL = get("URL").rstrip("/")  # where the page is, as a browser sees it
if not re.fullmatch(r"https?://[^/\s]+", URL):
    problems.append("DUCKMUX_URL has to be the page's address, such as https://term.example.com")
DATA = Path(get("DATA", "/data"))  # what has to outlive the container
