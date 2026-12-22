"""The Python session clock against the shared fixture (#197). Run from the repo root:
python3 -m unittest pipeline.common.test_session_clock
"""

import datetime as dt
import json
import unittest
from pathlib import Path
from unittest import mock

from pipeline.common import session_clock as sc

FIXTURE = json.loads((Path(__file__).resolve().parents[2] / "test" / "fixtures" / "session-clock.json").read_text())


def instant(text: str) -> dt.datetime:
    return dt.datetime.fromisoformat(text.replace("Z", "+00:00"))


class SharedFixture(unittest.TestCase):
    def test_instants(self):
        for c in FIXTURE["instants"]:
            t = instant(c["instant"])
            with self.subTest(c["instant"]):
                self.assertEqual(sc.ny_date(t), c["ny_date"])
                self.assertEqual(sc.ny_calendar_year(t), c["calendar_year"])
                self.assertEqual(sc.current_session_year(t), c["session_year"])

    def test_event_dates(self):
        for c in FIXTURE["event_dates"]:
            with self.subTest(c["event_date"]):
                self.assertEqual(sc.session_year_for_date(c["event_date"]), c["session_year"])
                self.assertEqual(sc.calendar_year_of(c["event_date"]), c["calendar_year"])
                self.assertEqual(sc.term_year(c["session_year"], c["event_date"]), c["term_year"])

    def test_ids(self):
        for c in FIXTURE["ids"]:
            with self.subTest(c):
                self.assertEqual(sc.session_year_of(c["calendar_year"]), c["session_year"])
                self.assertEqual(sc.same_term(c["calendar_year"], c["bill_session_year"]), c["same_term"])

    def test_years_through(self):
        for c in FIXTURE["years_through"]:
            t = instant(c["now"])
            with self.subTest(c):
                self.assertEqual(sc.session_years_through(c["start_year"], t), c["session_years"])
                self.assertEqual(sc.calendar_years_through(c["start_year"], t), c["calendar_years"])

    def test_first_session_days(self):
        for c in FIXTURE["first_session_days"]:
            with self.subTest(c["calendar_year"]):
                self.assertEqual(sc.first_session_day(c["calendar_year"]), c["first_session_day"])

    def test_session_phases(self):
        for c in FIXTURE["session_phases"]:
            with self.subTest(c["instant"]):
                self.assertEqual(sc.session_phase(instant(c["instant"])), c["expect"])
        for c in FIXTURE["session_phase_dates"]:
            with self.subTest(c["event_date"]):
                self.assertEqual(sc.session_phase_for_date(c["event_date"]), c["expect"])

    def test_data_keys(self):
        for c in FIXTURE["data_keys"]:
            with self.subTest(c["about"]):
                self.assertEqual(sc.data_key(c["input"]), c["expect"])

    def test_invalid_data_keys(self):
        for c in FIXTURE["invalid_data_keys"]:
            with self.subTest(c["about"]):
                with self.assertRaises(ValueError):
                    sc.data_key(c["input"])


class Defaults(unittest.TestCase):
    def test_naive_instant_refused(self):
        with self.assertRaises(ValueError):
            sc.ny_date(dt.datetime(2026, 12, 31, 22, 0))

    def test_default_now_uses_new_york_not_host(self):
        # UTC_host: 03:00 UTC on Jan 1, 2027 is 10 p.m. Dec 31 in New York.
        frozen = instant("2027-01-01T03:00:00Z")
        with mock.patch.object(sc, "_now", return_value=frozen):
            self.assertEqual(sc.current_session_year(), 2025)
            self.assertEqual(sc.ny_date(), "2026-12-31")


if __name__ == "__main__":
    unittest.main()
