"""datakey.py reads the one shared session clock (pipeline/common/session_clock.py, #197), and
keeps its own public names. Run: python3 -m unittest discover -s pipeline/audio -p 'test_*.py'"""
import datetime as dt
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import testkit  # noqa: F401,E402  (no bytecode writes)
import datakey  # noqa: E402

FIXTURE = os.path.join(HERE, "..", "..", "test", "fixtures", "session-clock.json")


class SharedClock(unittest.TestCase):
    def test_uses_the_shared_module(self):
        sc = datakey.session_clock
        self.assertEqual(os.path.basename(sc.__file__), "session_clock.py")
        with mock.patch.object(sc, "session_year_for_date", return_value=1999) as m:
            self.assertEqual(datakey.session_year(dt.date(2027, 1, 6)), 1999)   # no copy of its own
            m.assert_called_with("2027-01-06")

    def test_parity_with_the_shared_fixture(self):
        with open(FIXTURE) as f:
            cases = json.load(f)["event_dates"]
        self.assertTrue(cases)
        for c in cases:
            day = dt.date.fromisoformat(c["event_date"])
            self.assertEqual(datakey.session_year(day), c["session_year"], c)
            key = datakey.record_key(chamber="senate", kind="floor", event_date=day, vid="aaaaaaaaaaa")
            self.assertEqual((key["session_year"], key["calendar_year"], key["term_year"]),
                             (c["session_year"], c["calendar_year"], c["term_year"]), c)

    def test_parity_every_day_2025_to_2029(self):
        sc = datakey.session_clock
        d = dt.date(2025, 1, 1)
        while d <= dt.date(2029, 12, 31):
            key = datakey.record_key(chamber="assembly", kind="floor", event_date=d, vid="asm-9701")
            self.assertEqual(key["session_year"], sc.session_year_for_date(d.isoformat()))
            self.assertEqual(key["term_year"], sc.term_year(key["session_year"], d.isoformat()))
            d += dt.timedelta(days=1)

    def test_public_names_and_shapes_kept(self):
        self.assertEqual(datakey.source_id("aaaaaaaaaaa"), "yt:aaaaaaaaaaa")
        self.assertEqual(datakey.source_id("asm-9701"), "granicus:9701")
        self.assertEqual(datakey.record_key(chamber="senate", kind="floor", event_date=None, vid="aaaaaaaaaaa"),
                         {"chamber": "senate", "kind": "floor", "source_id": "yt:aaaaaaaaaaa", "event_date": None,
                          "calendar_year": None, "session_year": None, "term_year": None})
        self.assertEqual(str(datakey.NY), "America/New_York")
        self.assertTrue(callable(datakey.now_ny))


if __name__ == "__main__":
    unittest.main()
