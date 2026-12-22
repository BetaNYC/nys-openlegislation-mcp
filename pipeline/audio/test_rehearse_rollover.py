"""The rollover rehearsal (rehearse_rollover.py, #198) as part of the test suite: the real nightly
wrapper on frozen clocks around Jan 1, 2027, 2028 and 2029 and each term's first session day, under
TZ=UTC and TZ=America/New_York. Run: python3 pipeline/audio/test_rehearse_rollover.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import rehearse_rollover as rr  # noqa: E402


class Expectations(unittest.TestCase):
    """The rules the rehearsal checks against, stated once (framework: session year = odd start year)."""

    def test_clock_table(self):
        want = {
            "2026-12-31T23:30:00-05:00": (2026, 2025),
            "2027-01-01T00:30:00-05:00": (2027, 2027),
            "2027-01-06T21:00:00-05:00": (2027, 2027),
            "2027-01-07T05:00:00-05:00": (2027, 2027),
            "2027-12-31T23:30:00-05:00": (2027, 2027),
            "2028-01-01T00:30:00-05:00": (2028, 2027),
            "2028-12-31T23:30:00-05:00": (2028, 2027),
            "2029-01-01T00:30:00-05:00": (2029, 2029),
        }
        self.assertEqual({c.at: (c.calendar_year, c.session_year) for c in rr.CLOCKS}, want)

    def test_first_session_days(self):
        # NY Constitution art. III s. 4: the first Wednesday after the first Monday in January
        self.assertEqual([(t.session_year, t.term_year, t.first_day) for t in rr.TERMS],
                         [(2027, 1, "2027-01-06"), (2027, 2, "2028-01-05"), (2029, 1, "2029-01-03")])

    def test_zones(self):
        self.assertEqual(rr.ZONES, ("UTC", "America/New_York"))


class InstalledFiles(unittest.TestCase):
    """installed-files.txt, the revision check's list for the audio jobs."""

    def test_every_listed_file_exists_once_and_covers_what_the_rehearsal_installs(self):
        import rehearse
        root = os.path.dirname(os.path.dirname(rr.HERE))
        with open(os.path.join(rr.HERE, "installed-files.txt")) as f:
            paths = [l.strip() for l in f if l.strip() and not l.startswith("#")]
        names = [os.path.basename(p) for p in paths]
        self.assertEqual(len(names), len(set(names)), "two files would install under one name")
        for p in paths:
            self.assertTrue(os.path.isfile(os.path.join(root, p)), p)
        self.assertLessEqual(set(rehearse.REAL) | set(rehearse.COMMON), set(names))


class EarlyVideo(unittest.TestCase):
    """#177 review: a 2027-dated video seen on Dec 31, 2026 is filed under 2027 and not published early."""

    def test_the_dec_31_clock_checks_a_2027_dated_video(self):
        from rehearse import Report
        r = Report()
        rr.clocks(r, "UTC", only=("2026-12-31T23:30:00-05:00",))
        early = [(n, ok) for s, n, ok, d in r.rows if "01/06/2027" in n]
        self.assertEqual(len(early), 2, early)
        self.assertTrue(all(ok for _, ok in early), r.failed)


class MissingNode(unittest.TestCase):
    """#177 review: without node, better-sqlite3 or dist/ the import and MCP checks fail, never skip."""

    def test_first_day_fails_without_node(self):
        from rehearse import Report
        real = rr.node_ready
        rr.node_ready = lambda: None
        try:
            r = Report()
            rr.first_day(r, "UTC", rr.TERMS[0])
        finally:
            rr.node_ready = real
        failed = [n for s, n, ok, d in r.rows if not ok]
        self.assertTrue(any("better-sqlite3" in n for n in failed), r.rows)


class Rehearsal(unittest.TestCase):
    def test_every_rollover_check_passes(self):
        self.assertEqual(rr.main(["--python-only"]), 0)


if __name__ == "__main__":
    unittest.main()
