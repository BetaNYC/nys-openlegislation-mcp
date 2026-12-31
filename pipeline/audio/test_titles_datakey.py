"""Shared title parser and data key. Run: python3 pipeline/audio/test_titles_datakey.py
Pinning tests ported from the 2026-12-22 review: hearing_kind, short_date (M6)."""
import datetime as dt
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import testkit  # noqa: F401  (no bytecode writes)
from datakey import record_key, session_year, source_id
from titles import QUEUE_ORDER, chamber_of, title_date, title_kind, upload_date

D = dt.date


class Titles(unittest.TestCase):
    def test_hearing_kind(self):
        t = "Joint Legislative Budget Hearing – 2027 Session 01/06/27"
        self.assertEqual(title_kind(t), "hearing")          # "hearing" wins over "session"
        self.assertNotEqual(QUEUE_ORDER[title_kind(t)], 0)  # never queued as a floor session

    def test_short_date(self):
        self.assertEqual(title_date("Joint Legislative Budget Hearing – 2027 Session 01/06/27"), D(2027, 1, 6))

    def test_four_digit_and_last_date_wins(self):
        self.assertEqual(title_date("Senate Session 12/31/2026"), D(2026, 12, 31))
        self.assertEqual(title_date("Hearing on 2025 events 1/2/2025 - 03/04/2026"), D(2026, 3, 4))

    def test_month_name_dates(self):
        self.assertEqual(title_date("Public Hearing, January 6, 2027"), D(2027, 1, 6))

    def test_no_date_and_bad_date(self):
        self.assertIsNone(title_date("Senate Rules Committee"))
        self.assertIsNone(title_date("Session 13/45/2027"))

    def test_kinds(self):
        self.assertEqual(title_kind("Senate Session 01/06/2027"), "floor")
        self.assertEqual(title_kind("Finance Committee Meeting 01/27/2027"), "committee")
        self.assertEqual(title_kind("Senator press conference"), "event")

    def test_joint(self):
        self.assertEqual(chamber_of("Joint Legislative Budget Hearing – 2027 Session 01/06/27", "senate"), "joint")
        self.assertEqual(chamber_of("Senate Session 01/06/2027", "senate"), "senate")

    def test_a_joint_meeting_of_one_houses_committees_is_that_houses(self):
        for t in ("Joint Standing Committee on Finance and Cultural Affairs, Tourism, Parks and Recreation - 06/02/26",
                  "Joint Senate Standing Committee on Finance, Transportation and Corporations - 06/03/2026",
                  "Joint Senate Standing Committee Meeting - 06/11/2025 - 12:00PM"):
            self.assertEqual(chamber_of(t, "senate"), "senate", t)
        # both houses, or a listing that may be: the 2019 MTA hearing (the outside comment on #241)
        for t in ("Joint Legislative Hearing on 2026 Exec. Budget Proposal: Housing - 02/25/2026",
                  "Joint Public Hearing: Metropolitan Transportation Authority - 11/12/2019",
                  "Joint \u2013 Senate Standing Committee on Transportation - 11/12/2019",
                  "Joint Senate Standing Committee on Transportation, public hearing with Assembly committees - 11/12/2019",
                  "Joint Standing Committee on Housing with the Assembly - 01/06/2027"):
            self.assertEqual(chamber_of(t, "senate"), "joint", t)
        self.assertEqual(chamber_of("Joint Senate Standing Committee on Finance - 01/06/2027", "assembly"), "joint")

    def test_upload_date(self):
        self.assertEqual(upload_date({"upload_date": "20270106"}), D(2027, 1, 6))
        self.assertIsNone(upload_date({}))


class DataKey(unittest.TestCase):
    def test_new_york_rollover_dates(self):
        # the same four dates the shared session-clock helper must pass
        self.assertEqual(session_year(D(2026, 12, 31)), 2025)
        self.assertEqual(session_year(D(2027, 1, 1)), 2027)
        self.assertEqual(session_year(D(2027, 1, 6)), 2027)
        self.assertEqual(session_year(D(2028, 12, 31)), 2027)

    def test_record_key(self):
        k = record_key(chamber="senate", kind="floor", event_date=D(2028, 1, 5), vid="-abc")
        self.assertEqual(k, {"chamber": "senate", "kind": "floor", "source_id": "yt:-abc",
                             "event_date": "2028-01-05", "calendar_year": 2028, "session_year": 2027,
                             "term_year": 2})

    def test_unknown_date_is_null_not_a_guess(self):
        k = record_key(chamber="assembly", kind="event", event_date=None, vid="asm-9500")
        self.assertEqual(k["source_id"], "granicus:9500")
        self.assertIsNone(k["session_year"])
        self.assertIsNone(k["calendar_year"])

    def test_source_id(self):
        self.assertEqual(source_id("asm-12"), "granicus:12")
        self.assertEqual(source_id("dQw4w9WgXcQ"), "yt:dQw4w9WgXcQ")


if __name__ == "__main__":
    unittest.main()
