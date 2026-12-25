"""Unit tests for the shared UTC timestamp helpers.

Policy under test: time is stored in UTC and emitted with an explicit offset, so the
browser can localise it. SQLite has no timezone support, so values read back from it are
naive -- and those naive values ARE UTC (that is what CURRENT_TIMESTAMP wrote), which is
why they are normalised rather than assumed local. Emitting a naive string instead makes
the frontend parse it as local time and silently display it hours off.
"""

import datetime as dt
import unittest
from datetime import timezone

from app.utils.time import as_utc, iso_utc


class IsoUtcTests(unittest.TestCase):
    def test_naive_is_interpreted_as_utc(self):
        self.assertEqual(iso_utc(dt.datetime(2026, 10, 4, 15, 56, 54)),
                         "2026-10-04T15:56:54+00:00")

    def test_aware_is_normalised_to_utc(self):
        beijing = dt.timezone(dt.timedelta(hours=8))
        self.assertEqual(iso_utc(dt.datetime(2026, 10, 4, 23, 56, 54, tzinfo=beijing)),
                         "2026-10-04T15:56:54+00:00")

    def test_output_always_carries_an_offset(self):
        """The offset is the whole point: without it the browser parses it as local time."""
        self.assertTrue(iso_utc(dt.datetime(2026, 1, 1)).endswith("+00:00"))

    def test_none_and_invalid_yield_empty_string(self):
        self.assertEqual(iso_utc(None), "")
        self.assertEqual(iso_utc("not a datetime"), "")

    def test_as_utc_returns_aware_or_none(self):
        self.assertEqual(as_utc(None), None)
        self.assertEqual(as_utc("x"), None)
        self.assertEqual(as_utc(dt.datetime(2026, 10, 4, 15, 0, 0)).tzinfo, timezone.utc)

    def test_date_does_not_roll_for_naive_utc(self):
        """A naive value is UTC already, so formatting the date must not shift the day."""
        self.assertEqual(as_utc(dt.datetime(2026, 10, 4, 23, 30, 0)).strftime("%Y-%m-%d"),
                         "2026-10-04")


if __name__ == "__main__":
    unittest.main()
