"""Which host's plan-limit reading the page gets.

Run: see test_auth.py (needs aiohttp, so run it in the image).
"""

import os
import sys
import time
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault("DUCKMUX_URL", "https://term.example.com")
os.environ.setdefault("DUCKMUX_HOSTS", "box=me@192.0.2.1")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import server  # noqa: E402

NOW = int(time.time())
WEEK, HOURS = NOW + 200_000, NOW + 7200


def limits(age: int, week: int, hours: int = 40, hours_reset: int = HOURS) -> dict:
    return {"updated": NOW - age, "five_hour": {"pct": hours, "resets": hours_reset},
            "seven_day": {"pct": week, "resets": WEEK}}


def usage(**hosts: dict | None) -> dict | None:
    app = {"overview": {name: {"limits": lim} for name, lim in hosts.items()}}
    with mock.patch.object(server, "HOSTS", dict.fromkeys(hosts, "192.0.2.1")):
        return server.public_usage(app)


class Usage(unittest.TestCase):
    def test_usage_reset_lowers_the_week_with_the_same_end(self):
        for hosts in ({"a": limits(600, 98), "b": limits(5, 46)}, {"b": limits(5, 46), "a": limits(600, 98)}):
            got = usage(**hosts)
            self.assertEqual((got["seven_day"]["pct"], got["host"], got["updated"]), (46, "b", NOW - 5))

    def test_past_window_is_dropped_or_taken_from_another_host(self):
        got = usage(a=limits(5, 46, 90, NOW - 1), b=limits(60, 45, 3))
        self.assertEqual((got["five_hour"]["pct"], got["seven_day"]["pct"]), (3, 46))
        self.assertNotIn("five_hour", usage(a=limits(5, 46, 90, NOW - 1)))

    def test_hosts_without_a_reading(self):
        self.assertIsNone(usage(a=None))
        self.assertEqual(usage(a=None, b=limits(5, 46))["host"], "b")


if __name__ == "__main__":
    unittest.main()
