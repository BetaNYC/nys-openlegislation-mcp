"""Senate discovery (discover.py), offline with an injected lister and a frozen New York clock.
Run: python3 pipeline/audio/test_discovery.py
Pinning tests ported from the 2026-12-22 review: discovery_oldID, discovery_shortID,
discovery_newID (control), listing_error, listing_paging."""
import json
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from testkit import Scratch, ny
import discover

THREE = [("oldID", "Senate Session 12/31/2026"), ("shortID", "Senate Session 01/06/27"),
         ("newID", "Senate Session 01/06/2027")]


class Lister:
    """A fake channel: rows newest first. fail = None | 'timeout' | 'bot' | ('partial', n)."""

    def __init__(self, rows, fail=None):
        self.rows, self.fail, self.calls = rows, fail, []

    def __call__(self, start, end):
        self.calls.append((start, end))
        page = self.rows[start - 1:end]
        if self.fail == "timeout":
            return [], False, "ERROR: Unable to download API page: timed out"
        if self.fail == "bot":
            return [], False, "ERROR: Sign in to confirm you're not a bot"
        if isinstance(self.fail, tuple):
            return page[: self.fail[1]], False, "ERROR: Read timed out"
        return page, True, ""


class Discovery(unittest.TestCase):
    def setUp(self):
        self.s = Scratch()
        self.logs = []

    def tearDown(self):
        self.s.close()

    def go(self, lister, now="2027-01-01T00:30:00", **kw):
        with self.s.guard():
            return discover.run(self.s.audio, lister, now=lambda: ny(now), log=self.logs.append, **kw)

    def urls(self, year):
        try:
            return open(os.path.join(self.s.audio, str(year), "urls.txt")).read()
        except FileNotFoundError:
            return ""

    def test_discovery_oldID(self):
        # a Dec 31 video first listed on Jan 1 is kept, filed under its own date's calendar year.
        # Review round 2: a first run (nothing known) never certifies the channel, so it exits 1.
        self.assertEqual(self.go(Lister(THREE)), discover.FAILED)
        self.assertIn("oldID", self.urls(2026))

    def test_discovery_shortID(self):
        self.go(Lister(THREE))
        self.assertIn("shortID", self.urls(2027))

    def test_discovery_newID(self):
        self.go(Lister(THREE))
        self.assertIn("newID", self.urls(2027))

    def test_listing_error(self):
        code = self.go(Lister(THREE, fail="timeout"))
        self.assertNotEqual(code, 0)
        self.assertTrue(any("FAIL" in m for m in self.logs), self.logs)
        state = json.load(open(os.path.join(self.s.audio, "discovery.json")))
        self.assertIsNone(state.get("last_ok"))

    def test_partial_listing_files_what_came_and_fails(self):
        code = self.go(Lister(THREE, fail=("partial", 1)))
        self.assertNotEqual(code, 0)
        self.assertIn("oldID", self.urls(2026))

    def test_bot_check_while_listing(self):
        self.assertEqual(self.go(Lister(THREE, fail="bot")), discover.BOT)

    def test_listing_paging(self):
        rows = [(f"v{i:03d}", f"Senate Session 01/{1 + i % 28:02d}/2027") for i in range(150)]
        os.makedirs(os.path.join(self.s.audio, "2027"))
        open(os.path.join(self.s.audio, "2027", "urls.txt"), "w").write(
            "https://www.youtube.com/watch?v=v130\n")   # the last video we already know
        lister = Lister(rows)
        self.assertEqual(self.go(lister, page_size=60, overlap=5), 0)
        self.assertEqual(lister.calls, [(1, 60), (61, 120), (121, 180)])
        got = self.urls(2027)
        for i in range(130):
            self.assertIn(f"v{i:03d}", got)

    def test_bounded_overlap_stops_early(self):
        rows = [(f"n{i}", "Senate Session 01/06/2027") for i in range(3)] + \
               [(f"k{i}", "Senate Session 12/01/2026") for i in range(100)]
        os.makedirs(os.path.join(self.s.audio, "2026"))
        open(os.path.join(self.s.audio, "2026", "done.txt"), "w").write("youtube k0\n")
        lister = Lister(rows)
        self.assertEqual(self.go(lister, page_size=10, overlap=4), 0)
        self.assertEqual(lister.calls, [(1, 10)])

    def test_never_reaching_a_known_video_is_an_error(self):
        os.makedirs(os.path.join(self.s.audio, "2026"))
        open(os.path.join(self.s.audio, "2026", "urls.txt"), "w").write("https://www.youtube.com/watch?v=gone\n")
        rows = [(f"v{i}", "Senate Session 01/06/2027") for i in range(30)]
        code = self.go(Lister(rows), page_size=10, max_pages=2)
        self.assertNotEqual(code, 0)
        self.assertIn("v19", self.urls(2027))     # what was listed is still filed

    def test_short_page_before_a_known_video_is_not_the_end(self):
        # #177 review (Lane A HIGH): 80 new videos, page 2 comes back empty with exit 0. Nothing
        # proves the channel ended there: fail, keep the new ones unconfirmed, never log "ok".
        os.makedirs(os.path.join(self.s.audio, "2026"))
        open(os.path.join(self.s.audio, "2026", "done.txt"), "w").write("youtube known\n")
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(80)] + \
               [("known", "Senate Session 12/01/2026")] + [(f"o{i}", "Senate Session 11/01/2026") for i in range(20)]

        class EmptyPage2(Lister):
            def __call__(self, start, end):
                if start > 1:
                    self.calls.append((start, end))
                    return [], True, ""
                return super().__call__(start, end)
        code = self.go(EmptyPage2(rows), page_size=60, overlap=5)
        self.assertEqual(code, discover.FAILED)
        self.assertFalse(any(m.startswith("discovery: ok") for m in self.logs), self.logs)
        self.assertTrue(any("FAIL" in m for m in self.logs), self.logs)
        state = json.load(open(os.path.join(self.s.audio, "discovery.json")))
        self.assertIn("n000", state["unconfirmed"])
        self.assertIsNone(state.get("last_ok"))
        self.assertIn("n059", self.urls(2027))     # what was listed is still filed

    def test_empty_listing_is_never_ok(self):
        # #177 review (Lane A HIGH): an empty listing with exit 0 logged "ok"
        for known in (False, True):
            with self.subTest(known=known):
                self.logs.clear()
                if known:
                    os.makedirs(os.path.join(self.s.audio, "2026"), exist_ok=True)
                    open(os.path.join(self.s.audio, "2026", "done.txt"), "w").write("youtube k1\n")
                self.assertEqual(self.go(Lister([])), discover.FAILED)
                self.assertFalse(any(m.startswith("discovery: ok") for m in self.logs), self.logs)

    def test_lock_error_is_not_busy(self):
        # #177 review (Lane A LOW): only EWOULDBLOCK/EAGAIN means another discovery holds the lock
        import errno
        real = discover.fcntl.flock

        def broken(fd, op):
            if op & discover.fcntl.LOCK_NB:
                raise OSError(errno.ENOLCK, "No locks available")
            return real(fd, op)
        discover.fcntl.flock = broken
        try:
            code = self.go(Lister(THREE))
        finally:
            discover.fcntl.flock = real
        self.assertEqual(code, discover.FAILED)
        self.assertFalse(any("another discovery" in m for m in self.logs), self.logs)
        self.assertTrue(any("FAIL" in m for m in self.logs), self.logs)

    def test_lock_held_is_busy(self):
        import fcntl
        with open(os.path.join(self.s.audio, ".discovery.lock"), "a") as other:
            fcntl.flock(other, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.go(Lister(THREE)), discover.BUSY)
            fcntl.flock(other, fcntl.LOCK_UN)

    def test_undated_video_is_kept(self):
        self.go(Lister([("undID", "Senate Rules Committee")]))
        self.assertIn("undID", self.urls(2027))
        self.assertIn("undID", open(os.path.join(self.s.audio, "undated.txt")).read())

    def test_undated_uses_new_york_date_not_utc(self):
        # 03:30 UTC on Jan 1 is still Dec 31 in New York
        self.go(Lister([("undID", "Senate press event")]), now="2027-01-01T03:30:00+00:00")
        self.assertIn("undID", self.urls(2026))

    def test_missing_root_is_an_error_and_not_created(self):
        root = os.path.join(self.s.root, "not-mounted")
        with self.s.guard():
            code = discover.run(root, Lister(THREE), now=lambda: ny("2027-01-01T00:30:00"), log=self.logs.append)
        self.assertEqual(code, discover.MISSING)
        self.assertFalse(os.path.exists(root))

    def test_second_run_adds_no_duplicates(self):
        self.go(Lister(THREE))
        self.go(Lister(THREE))
        allurls = self.urls(2026) + self.urls(2027)
        for vid, _ in THREE:
            self.assertEqual(allurls.count(f"={vid}\n"), 1, vid)

    def test_late_upload_of_an_older_video(self):
        self.go(Lister(THREE))
        late = [("lateID", "Finance Committee Meeting 12/15/2026")] + THREE
        self.assertEqual(self.go(Lister(late), now="2027-01-02T21:00:00"), 0)
        self.assertIn("lateID", self.urls(2026))

    def test_partial_listing_then_retry_files_everything(self):
        # review round 1, H1: 130 new videos before the known one; page 2 times out, then a retry
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(130)] + [("known", "Senate Session 12/01/2026")]
        os.makedirs(os.path.join(self.s.audio, "2026"))
        open(os.path.join(self.s.audio, "2026", "done.txt"), "w").write("youtube known\n")

        class FailPage2(Lister):
            def __call__(self, start, end):
                if start > 1 and self.fail_once:
                    self.fail_once = False
                    self.calls.append((start, end))
                    return [], False, "ERROR: Read timed out"
                return super().__call__(start, end)
        lister = FailPage2(rows)
        lister.fail_once = True
        self.assertNotEqual(self.go(lister, page_size=60, overlap=2), 0)
        self.assertEqual(self.go(Lister(rows), page_size=60, overlap=2), 0)
        got = self.urls(2027)
        self.assertEqual(sum(f"=n{i:03d}\n" in got for i in range(130)), 130)

    def test_skip_lines_with_reasons_count_as_known(self):
        os.makedirs(os.path.join(self.s.audio, "2026"))
        open(os.path.join(self.s.audio, "2026", "skip.txt"), "w").write("gone1\tPrivate video\n")
        self.go(Lister([("gone1", "Senate Session 12/01/2026")] + THREE))
        self.assertNotIn("gone1", self.urls(2026))

    def test_ytdlp_lister_uses_paging_flags(self):
        self.s.scenario(listing=[list(r) for r in THREE])
        with self.s.guard():
            lister = discover.ytdlp_lister("yt-dlp", "https://example.invalid/channel")
            rows, ok, err = lister(2, 3)
        self.assertTrue(ok, err)
        self.assertEqual([r[0] for r in rows], ["shortID", "newID"])
        argv = self.s.calls("yt-dlp")[0]["argv"]
        self.assertIn("--playlist-start", argv)
        self.assertIn("--playlist-end", argv)
        self.s.check_calls()


    # --- review round 2: a first run never certifies the channel from a short or empty page ---------
    def test_first_run_short_listing_is_not_the_end(self):
        # 9 videos; the first run sees 3, then an empty page (exit 0). Not proof of the end: the next,
        # complete listing must walk past those 3 and file the other 6.
        rows = [(f"v{i}", f"Senate Session 01/0{1 + i}/2027") for i in range(9)]

        class EmptyAfter3(Lister):
            def __call__(self, start, end):
                if start > 3:
                    self.calls.append((start, end))
                    return [], True, ""
                return super().__call__(start, end)
        self.assertEqual(self.go(EmptyAfter3(rows), page_size=3, overlap=0), discover.FAILED)
        self.assertFalse(any(m.startswith("discovery: ok") for m in self.logs), self.logs)
        state = json.load(open(os.path.join(self.s.audio, "discovery.json")))
        self.assertEqual(state["first_listing"]["state"], "incomplete")
        self.assertIsNone(state.get("last_ok"))
        self.assertEqual(self.go(Lister(rows), page_size=3, overlap=0), 0)
        got = self.urls(2027)
        self.assertEqual(sum(f"=v{i}\n" in got for i in range(9)), 9)
        state = json.load(open(os.path.join(self.s.audio, "discovery.json")))
        self.assertNotIn("first_listing", state)

    def test_first_run_never_ok_second_run_confirms(self):
        # a small channel that really ends: the first run files it and stays incomplete; a second run
        # that reaches the same end certifies it
        self.assertEqual(self.go(Lister(THREE)), discover.FAILED)
        self.assertTrue(any("first listing" in m for m in self.logs), self.logs)
        self.assertEqual(self.go(Lister(THREE)), 0)

    def test_second_run_short_before_previous_end_stays_incomplete(self):
        rows = [(f"v{i}", "Senate Session 01/06/2027") for i in range(9)]
        self.go(Lister(rows), page_size=3, overlap=0)                 # first run: reach 12
        self.assertEqual(self.go(Lister(rows[:4]), page_size=3, overlap=0), discover.FAILED)
        state = json.load(open(os.path.join(self.s.audio, "discovery.json")))
        self.assertEqual(state["first_listing"]["state"], "incomplete")


if __name__ == "__main__":
    unittest.main()
