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
    """A fake channel: rows newest first. fail = None | 'timeout' | 'bot' | ('partial', n).
    end=None is a full listing. count is what yt-dlp would report as the entry count: the number of
    videos when the walk reached the channel's end, else None (yt-dlp prints NA); `count` overrides."""

    def __init__(self, rows, fail=None, count="auto"):
        self.rows, self.fail, self.calls, self.count = rows, fail, [], count

    def __call__(self, start, end):
        self.calls.append((start, end))
        page = self.rows[start - 1:end]
        reached_end = end is None or end >= len(self.rows)
        count = (len(self.rows) if reached_end else None) if self.count == "auto" else self.count
        if self.fail == "timeout":
            return [], False, "ERROR: Unable to download API page: timed out", None
        if self.fail == "bot":
            return [], False, "ERROR: Sign in to confirm you're not a bot", None
        if isinstance(self.fail, tuple):
            return page[: self.fail[1]], False, "ERROR: Read timed out", None
        return page, True, "", count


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
        # Review round 3: a first run certifies only on yt-dlp's own count of the whole channel.
        self.assertEqual(self.go(Lister(THREE)), discover.OK)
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

    def known(self, vid, year=2026):
        os.makedirs(os.path.join(self.s.audio, str(year)), exist_ok=True)
        with open(os.path.join(self.s.audio, str(year), "urls.txt"), "a") as f:
            f.write(f"https://www.youtube.com/watch?v={vid}\n")

    def test_never_reaching_a_known_video_is_an_error(self):
        self.known("gone")
        rows = [(f"v{i}", "Senate Session 01/06/2027") for i in range(30)]
        code = self.go(Lister(rows, count=None), page_size=10, max_pages=2)   # no proof of the end
        self.assertNotEqual(code, 0)
        self.assertIn("v19", self.urls(2027))     # what was listed is still filed

    def test_a_gap_longer_than_the_page_budget_is_closed(self):
        # #247 item 10: 700 new videos; the same ten pages were read every night, forever
        self.known("known")
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(700)] + \
               [("known", "Senate Session 12/01/2026")]
        lister = Lister(rows)
        self.assertEqual(self.go(lister, page_size=60, max_pages=10), discover.OK)
        self.assertEqual(lister.calls[-1], (1, None))
        self.assertEqual(self.urls(2027).count("watch?v="), 700)

    def test_a_full_listing_that_fails_after_the_budget_keeps_the_pages(self):
        self.known("known")
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(700)] + \
               [("known", "Senate Session 12/01/2026")]

        class NoFull(Lister):
            def __call__(self, start, end):
                return super().__call__(start, end) if end else ([], False, "ERROR: Read timed out", None)
        self.assertEqual(self.go(NoFull(rows), page_size=60, max_pages=10), discover.FAILED)
        self.assertEqual(self.urls(2027).count("watch?v="), 600)
        lister = Lister(rows)                     # the next night goes straight to the full listing
        self.assertEqual(self.go(lister, page_size=60, max_pages=10), discover.OK)
        self.assertEqual(lister.calls, [(1, None)])
        self.assertEqual(self.urls(2027).count("watch?v="), 700)

    def test_killed_after_filing_leaves_no_false_boundary(self):
        # #247 item 1: 150 new videos, page 2 fails, and the run dies after filing page 1 and before
        # its last write; the next night took page 1 for the old boundary and stopped there
        self.known("known")
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(150)] + \
               [("known", "Senate Session 12/01/2026")]
        real = discover._write_json

        def dies(path, data):
            if self.urls(2027):                   # the videos are on the list: this is the last write
                raise KeyboardInterrupt
            real(path, data)
        discover._write_json = dies
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.go(Lister(rows[:60]), page_size=60, overlap=5)
        finally:
            discover._write_json = real
        self.assertEqual(self.urls(2027).count("watch?v="), 60)
        self.assertEqual(self.go(Lister(rows), page_size=60, overlap=5), discover.OK)
        self.assertEqual(self.urls(2027).count("watch?v="), 150)

    def test_unreadable_state_trusts_no_boundary(self):
        # the unconfirmed list was in the file: with it lost, page 1's new videos look like the boundary
        for vid in ("known", "n000"):
            self.known(vid)
        with open(os.path.join(self.s.audio, "discovery.json"), "w") as f:
            f.write('{"unconfirmed": ["n0')
        rows = [(f"n{i:03d}", "Senate Session 01/06/2027") for i in range(150)] + \
               [("known", "Senate Session 12/01/2026")]
        self.assertEqual(self.go(Lister(rows), page_size=60, overlap=5), discover.OK)
        self.assertEqual(self.urls(2027).count("watch?v="), 149)      # n000 was listed already

    def test_a_listing_that_repeats_an_id_can_be_complete(self):
        # #205: yt-dlp counts the entries it walked, a repeated id twice; the first listing never passed
        self.assertEqual(self.go(Lister(THREE + THREE[:1])), discover.OK)
        self.assertEqual(self.urls(2026).count("oldID"), 1)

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
                    return [], True, "", None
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
                    return [], False, "ERROR: Read timed out", None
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
            rows, ok, err, count = lister(2, 3)
        self.assertTrue(ok, err)
        self.assertEqual([r[0] for r in rows], ["shortID", "newID"])
        argv = self.s.calls("yt-dlp")[0]["argv"]
        self.assertIn("--playlist-start", argv)
        self.assertIn("--playlist-end", argv)
        self.s.check_calls()


    # --- review round 3: a first listing certifies only on positive evidence of the channel's end ------
    # One full listing (no paging) per first run; it certifies when yt-dlp reports the entry count
    # and the walk listed that many. A short page, or the same short listing twice, is not evidence.
    def state(self):
        return json.load(open(os.path.join(self.s.audio, "discovery.json")))

    def test_first_listing_is_one_full_walk_certified_by_the_count(self):
        # L3: a 6000-video channel is listed in one call on the first night, not over 11 nights
        rows = [(f"v{i:04d}", "Senate Session 01/06/2027") for i in range(6000)]
        lister = Lister(rows)
        self.assertEqual(self.go(lister, page_size=60, max_pages=10), discover.OK)
        self.assertEqual(lister.calls, [(1, None)])
        self.assertEqual(self.urls(2027).count("watch?v="), 6000)
        self.assertNotIn("first_listing", self.state())
        self.assertIsNotNone(self.state()["last_ok"])

    def test_same_short_listing_twice_never_certifies(self):
        # review round 2 MED: two listings cut short at the same spot (190 of 500) certified
        rows = [(f"v{i:03d}", "Senate Session 01/06/2027") for i in range(500)]
        for _ in range(2):
            self.assertEqual(self.go(Lister(rows[:190], count=None)), discover.FAILED)
            self.assertEqual(self.state()["first_listing"]["state"], "incomplete")
            self.assertIsNone(self.state()["last_ok"])
        self.assertFalse(any(m.startswith("discovery: ok") for m in self.logs), self.logs)
        self.assertEqual(self.go(Lister(rows[:190], count=500)), discover.FAILED)   # reported 500, listed 190
        self.assertIn("190 of the 500", self.logs[-1])
        self.assertEqual(self.go(Lister(rows)), discover.OK)
        self.assertEqual(self.urls(2027).count("watch?v="), 500)

    def test_short_first_listing_then_full_listing_files_everything(self):
        rows = [(f"v{i}", f"Senate Session 01/0{1 + i}/2027") for i in range(9)]
        self.assertEqual(self.go(Lister(rows[:3], count=None)), discover.FAILED)
        self.assertEqual(self.go(Lister(rows)), discover.OK)
        got = self.urls(2027)
        self.assertEqual(sum(f"=v{i}\n" in got for i in range(9)), 9)
        self.assertNotIn("first_listing", self.state())

    def test_oldest_video_deleted_does_not_block_certification(self):
        # L4: the previous run's oldest video was deleted; the old walk waited for it forever
        rows = [(f"v{i}", "Senate Session 01/06/2027") for i in range(10)]
        self.assertEqual(self.go(Lister(rows, count=None)), discover.FAILED)
        self.assertEqual(self.go(Lister(rows[:9])), discover.OK)

    def test_ytdlp_lister_full_listing_reads_the_count(self):
        self.s.scenario(listing=[list(r) for r in THREE])
        with self.s.guard():
            lister = discover.ytdlp_lister("yt-dlp", "https://example.invalid/channel")
            rows, ok, err, count = lister(1, None)
            self.assertEqual((len(rows), ok, count), (3, True, 3))
            rows, ok, err, count = lister(1, 2)                    # stopped before the end: NA
            self.assertEqual((len(rows), count), (2, None))
        argv = self.s.calls("yt-dlp")[0]["argv"]
        self.assertNotIn("--playlist-end", argv)
        self.assertIn("playlist_count", " ".join(argv))
        self.s.check_calls()

    def test_incomplete_data_warning_is_not_a_finished_walk(self):
        # review round 3 HIGH: yt-dlp stops a walk on one bad page with only a warning and exit 0,
        # and then counts what it got, so count == listed. The warning (or the raised error with
        # raise_incomplete_data) means the walk did not reach the channel's end.
        import tempfile
        d = tempfile.mkdtemp()
        fake = os.path.join(d, "fake-ytdlp")
        with open(fake, "w") as f:
            f.write("#!/bin/sh\n"
                    "printf '%s\\n' \"$*\" > \"$(dirname \"$0\")/argv.txt\"\n"
                    "printf '2\\tv1\\tSenate Session 01/06/2027\\n2\\tv2\\tSenate Session 01/07/2027\\n'\n"
                    "echo 'WARNING: [youtube] UUxyz: Incomplete data received. Retrying (1/3)...' >&2\n"
                    "echo 'WARNING: [youtube] Incomplete data received. Giving up after 3 retries' >&2\n"
                    "exit 0\n")
        os.chmod(fake, 0o755)
        rows, ok, err, count = discover.ytdlp_lister(fake, "https://example.invalid/channel")(1, None)
        self.assertEqual((len(rows), count), (2, 2))
        self.assertFalse(ok, "a walk that hit incomplete data must not count as finished")
        self.assertIn("Incomplete data", err)
        self.assertIn("youtube:raise_incomplete_data", open(os.path.join(d, "argv.txt")).read())


if __name__ == "__main__":
    unittest.main()
