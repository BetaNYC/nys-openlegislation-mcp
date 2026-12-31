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

    def test_term_year_at_each_clock(self):
        # first or second year of the term, at the instant itself (Jan 1, 2028 is the second year)
        self.assertEqual([c.term_year for c in rr.CLOCKS], [2, 1, 1, 1, 1, 2, 2, 1])
        self.assertIn("term_year", rr.PROBE)

    def test_a_night_that_only_ends_is_not_finished(self):
        good = "download: finished\nbatch: finished\n"
        self.assertTrue(rr.finished(good))
        self.assertTrue(rr.finished(good * 2, 2))
        for bad in ("download: finished\nbatch: some videos still pending or unresolved\n", "download: finished\nbatch: FAILED (exit 9)\n",
                    "download: bot check; cooling down\nbatch: finished\n", good + "discovery: FAILED (exit 1)\n", ""):
            self.assertFalse(rr.finished(bad), bad)
        self.assertFalse(rr.finished(good, 2))

    def test_first_session_days(self):
        # NY Constitution art. III s. 4: the first Wednesday after the first Monday in January
        self.assertEqual([(t.session_year, t.term_year, t.first_day) for t in rr.TERMS],
                         [(2027, 1, "2027-01-06"), (2027, 2, "2028-01-05"), (2029, 1, "2029-01-03")])

    def test_zones(self):
        self.assertEqual(rr.ZONES, ("UTC", "America/New_York"))


class ChildCounts(unittest.TestCase):
    """#177 review, round 2: a child rehearsal passes only with the expected number of PASS lines,
    no FAIL line, its summary and exit 0. Exit 0 with no checks (or fewer) is a failure."""

    def test_exit_0_with_no_checks_fails(self):
        ok, _ = rr.child_verdict("", "", 0, 43, "43 passed, 0 failed")
        self.assertFalse(ok)

    def test_fewer_checks_than_expected_fails(self):
        out = "PASS a\nPASS b\n2 passed, 0 failed\n"
        ok, detail = rr.child_verdict(out, "", 0, 43, "2 passed, 0 failed")
        self.assertFalse(ok)
        self.assertIn("43", detail)

    def test_a_fail_line_or_nonzero_exit_fails(self):
        out = "PASS a\n" * 42 + "FAIL b\n42 passed, 1 failed\n"
        self.assertFalse(rr.child_verdict(out, "", 1, 43, "")[0])
        out = "PASS a\n" * 43 + "43 passed, 0 failed\n"
        self.assertFalse(rr.child_verdict(out, "", 1, 43, "43 passed, 0 failed")[0])

    def test_the_expected_count_and_summary_pass(self):
        out = "PASS a\n" * 43 + "43 passed, 0 failed\n"
        self.assertTrue(rr.child_verdict(out, "", 0, 43, "43 passed, 0 failed")[0])
        self.assertFalse(rr.child_verdict(out, "", 0, 43, "all checks passed")[0])   # summary missing

    def test_a_count_mismatch_says_where_to_update_the_number(self):
        out = "PASS a\n" * 44 + "44 passed, 0 failed\n"
        ok, detail = rr.child_verdict(out, "", 0, 43, "44 passed, 0 failed")
        self.assertFalse(ok)
        self.assertIn("EXPECTED_CHECKS", detail)
        self.assertIn("pipeline/audio/rehearse_rollover.py", detail)

    def test_expected_counts_are_stated(self):
        self.assertEqual(set(rr.EXPECTED_CHECKS), {"rehearse.py", "rehearse-local-mcp.js"})
        self.assertTrue(all(isinstance(n, int) and n > 0 for n in rr.EXPECTED_CHECKS.values()))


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

    def test_the_preflight_check_is_listed(self):
        # preflight.py runs on the main machine against the jobs' settings: it is installed too
        with open(os.path.join(rr.HERE, "installed-files.txt")) as f:
            self.assertIn("pipeline/audio/preflight.py", [l.strip() for l in f])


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


@unittest.skipUnless(rr.SANDBOXED, rr.NO_SANDBOX)
class Rehearsal(unittest.TestCase):
    def test_every_rollover_check_passes(self):
        self.assertEqual(rr.main(["--python-only"]), 0)


if __name__ == "__main__":
    unittest.main()
