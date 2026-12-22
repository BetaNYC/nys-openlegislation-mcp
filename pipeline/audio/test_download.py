"""The paced downloader (download.py and its old name download_retry_v2.sh), run as real processes
against the scratch stubs. Run: python3 pipeline/audio/test_download.py
Pinning tests ported from the 2026-12-22 review: transient_retry, missing_directory, prior_queue."""
import json
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch
import youtube_lock


class Downloader(unittest.TestCase):
    def setUp(self):
        self.s = Scratch()

    def tearDown(self):
        self.s.close()

    def queue(self, year, *ids):
        d = self.s.year_dir(year)
        with open(os.path.join(d, "urls.txt"), "a") as f:
            for i in ids:
                f.write(f"https://www.youtube.com/watch?v={i}\n")
        return d

    def dl(self, *args, **env):
        r = subprocess.run(self.s.sandboxed([sys.executable, "-B", os.path.join(HERE, "download.py"), *args]),
                           env=self.s.env(**env), capture_output=True, text=True, timeout=60,
                           cwd=self.s.root)
        self.s.check_calls()
        return r

    def retry_sh(self, **env):
        return subprocess.run(self.s.sandboxed(["/bin/zsh", "-f", os.path.join(HERE, "download_retry_v2.sh")]),
                              env=self.s.env(PIPELINE_PYTHON=sys.executable, **env),
                              capture_output=True, text=True, timeout=60, cwd=self.s.root)

    def done(self, year):
        try:
            return open(os.path.join(self.s.audio, str(year), "done.txt")).read()
        except FileNotFoundError:
            return ""

    def test_transient_retry(self):
        d = self.queue(2027, "retryID")
        self.s.scenario(download={"retryID": "timeout"})
        r = self.retry_sh(YEAR="2027")
        self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(os.path.join(d, "skip.txt")))
        self.assertEqual(json.load(open(os.path.join(d, "attempts.json")))["retryID"]["n"], 1)
        self.s.scenario(download={})                      # the network is back
        self.assertEqual(self.dl("--year", "2027").returncode, 0)
        self.assertIn("youtube retryID", self.done(2027))

    def test_bounded_retries_then_listed(self):
        d = self.queue(2027, "flaky")
        self.s.scenario(download={"flaky": "timeout"})
        for _ in range(2):
            self.assertEqual(self.dl(MAX_ATTEMPTS="2").returncode, 1)
        n = len(self.s.calls("yt-dlp"))
        r = self.dl(MAX_ATTEMPTS="2")
        self.assertEqual(r.returncode, 1)                 # still unresolved, still loud
        self.assertEqual(len(self.s.calls("yt-dlp")), n)  # but not tried again
        self.assertIn("flaky", open(os.path.join(d, "unresolved.txt")).read())

    def test_permanent_error_is_skipped_with_reason(self):
        d = self.queue(2027, "privID", "okID")
        self.s.scenario(download={"privID": "private"})
        r = self.dl()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("privID", open(os.path.join(d, "skip.txt")).read())
        self.assertIn("youtube okID", self.done(2027))

    def test_missing_directory(self):
        self.assertEqual(self.dl("--year", "2028").returncode, 2)
        self.assertEqual(self.retry_sh(YEAR="2028").returncode, 2)
        self.assertFalse(os.path.exists(os.path.join(self.s.audio, "2028")))

    def test_missing_root(self):
        r = self.dl(SENATE_AUDIO_ROOT=os.path.join(self.s.root, "not-mounted"))
        self.assertEqual(r.returncode, 2)

    def test_prior_queue(self):
        # on a January night the December queue is still drained
        self.queue(2026, "decID")
        self.queue(2027, "janID")
        self.assertEqual(self.dl().returncode, 0)
        self.assertIn("youtube decID", self.done(2026))
        self.assertIn("youtube janID", self.done(2027))

    def test_bot_check_sets_cooldown_and_next_run_waits(self):
        self.queue(2027, "a1", "a2")
        self.s.scenario(download={"a1": "bot"})
        self.assertEqual(self.dl().returncode, 3)
        self.assertNotIn("a2", self.done(2027))           # never pushes on into a block
        n = len(self.s.calls("yt-dlp"))
        self.assertEqual(self.dl().returncode, youtube_lock.COOLING)
        self.assertEqual(len(self.s.calls("yt-dlp")), n)

    def test_two_starts_at_once(self):
        self.queue(2027, "b1")
        env = self.s.env()
        with youtube_lock.hold(env["YOUTUBE_LOCK"], env["YOUTUBE_COOLDOWN"], job="other"):
            r = self.dl()
        self.assertEqual(r.returncode, youtube_lock.BUSY)
        self.assertEqual(self.s.calls("yt-dlp"), [])

    def test_low_disk_stops_before_downloading(self):
        self.queue(2027, "c1")
        r = self.dl(MIN_FREE_GB="1000000000")
        self.assertEqual(r.returncode, 4)
        self.assertEqual(self.s.calls("yt-dlp"), [])

    def test_cookies_only_when_set(self):
        self.queue(2027, "d1")
        self.dl()
        self.assertNotIn("--cookies", self.s.calls("yt-dlp")[0]["argv"])
        jar = os.path.join(self.s.root, "jar.txt")
        open(jar, "w").write("# fixture\n")
        self.queue(2027, "d2")
        self.dl(COOKIES=jar, YOUTUBE_COOLDOWN=os.path.join(self.s.root, "cd2"))
        self.assertIn("--cookies", self.s.calls("yt-dlp")[-1]["argv"])

    def test_old_bare_skip_lines_get_retried(self):
        # review round 1, M13: the old downloader skipped timeouts for good, with no reason written
        d = self.queue(2026, "oldskip")
        open(os.path.join(d, "skip.txt"), "w").write("oldskip\n")
        self.assertEqual(self.dl().returncode, 0)
        self.assertIn("youtube oldskip", self.done(2026))

    def test_archived_without_audio_is_unresolved(self):
        # review round 1, H6: an archive line with no usable audio file is not "finished"
        d = self.queue(2027, "webm1")
        open(os.path.join(d, "done.txt"), "w").write("youtube webm1\n")
        open(os.path.join(d, "webm1.webm"), "wb").write(b"x")
        r = self.dl()
        self.assertEqual(r.returncode, 0, r.stdout)        # a .webm is usable audio
        os.rename(os.path.join(d, "webm1.webm"), os.path.join(self.s.root, "moved.webm"))
        r = self.dl()
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("webm1", open(os.path.join(d, "unresolved.txt")).read())

    def test_cooldown_set_while_waiting_for_the_lock_is_seen(self):
        # review round 1, M14: the cooldown is checked again once the lock is held
        env = self.s.env()
        with youtube_lock.hold(env["YOUTUBE_LOCK"], env["YOUTUBE_COOLDOWN"], job="other", gap=0):
            youtube_lock.block(env["YOUTUBE_COOLDOWN"], "fixture")
        self.queue(2027, "f1")
        self.assertEqual(self.dl().returncode, youtube_lock.COOLING)

    def test_is_held_creates_nothing(self):
        lock = os.path.join(self.s.root, "no-such-dir", "x.lock")
        self.assertFalse(youtube_lock.is_held(lock))
        self.assertFalse(os.path.exists(os.path.dirname(lock)))

    def test_every_stuck_video_is_listed(self):
        # #177 review (Lane A HIGH): only the last stuck video reached unresolved.txt
        d = self.queue(2027, "stuck1", "stuck2")
        self.s.scenario(download={"stuck1": "timeout", "stuck2": "timeout"})
        self.dl(MAX_ATTEMPTS="1")
        r = self.dl(MAX_ATTEMPTS="1")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        rows = open(os.path.join(d, "unresolved.txt")).read().splitlines()
        self.assertEqual(sorted(l.split("\t")[0] for l in rows), ["stuck1", "stuck2"])

    def test_old_unresolved_file_and_nothing_stuck(self):
        # #177 review (Lane A HIGH): the file exists, the stuck list is empty -> no traceback,
        # the file is emptied, and the year still finishes
        d = self.queue(2027, "fine1")
        open(os.path.join(d, "unresolved.txt"), "w").write("gone\t5 tries\t\told\n")
        r = self.dl()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("Traceback", r.stderr)
        self.assertEqual(open(os.path.join(d, "unresolved.txt")).read(), "")
        self.assertIn("2027 list finished", r.stdout)

    def test_try_again_later_is_retried_not_skipped(self):
        # #177 review (Lane A HIGH): YouTube's "Video unavailable ... try again later" is a rate
        # limit, and a bare "Video unavailable" proves nothing: both are retried, never skip.txt
        d = self.queue(2027, "later1", "bare1")
        self.s.scenario(download={"later1": "later", "bare1": "unavailable"})
        r = self.dl()
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(os.path.join(d, "skip.txt")))
        att = json.load(open(os.path.join(d, "attempts.json")))
        self.assertEqual((att["later1"]["n"], att["bare1"]["n"]), (1, 1))

    def test_removed_video_is_skipped_for_good(self):
        d = self.queue(2027, "gone1")
        self.s.scenario(download={"gone1": "removed"})
        self.assertEqual(self.dl().returncode, 0)
        self.assertIn("gone1\t", open(os.path.join(d, "skip.txt")).read())

    def test_year_finished_line_for_helpers(self):
        d = self.queue(2027, "e1")
        self.dl()
        self.assertIn("2027 list finished", open(os.path.join(d, "retry.log")).read())


    # --- review round 2 ---------------------------------------------------------------------------
    def test_stored_skip_reasons_are_reclassified(self):
        # an older version wrote "try again later" (and a bare "Video unavailable") to skip.txt with a
        # reason; read now, the current classifier sends them back to retry
        d = self.queue(2026, "later1", "bare1", "gone1")
        open(os.path.join(d, "skip.txt"), "w").write(
            "later1\tERROR: [youtube] later1: Video unavailable. This content isn't available, try again later.\n"
            "bare1\tERROR: [youtube] bare1: Video unavailable\n"
            "gone1\tERROR: [youtube] gone1: Private video. Sign in if you've been granted access to this video\n")
        self.assertEqual(self.dl().returncode, 0)
        done = self.done(2026)
        self.assertIn("youtube later1", done)
        self.assertIn("youtube bare1", done)
        self.assertNotIn("gone1", done)                    # still a real permanent skip

    def test_permanent_phrases_are_youtubes_exact_errors(self):
        import download
        yes = ["ERROR: [youtube] a1: Private video. Sign in if you've been granted access to this video",
               "ERROR: [youtube] a1: Video unavailable. This video has been removed by the uploader",
               "ERROR: [youtube] a1: Video unavailable. This video is no longer available due to a copyright claim by X",
               "ERROR: [youtube] a1: Video unavailable. This video is no longer available because the YouTube"
               " account associated with this video has been terminated.",
               "ERROR: [youtube] a1: Join this channel to get access to members-only content like this video"]
        no = ["ERROR: unable to write data: [Errno 28] No space left: 'Copyright hearing.m4a'",
              "ERROR: [youtube] a1: Video unavailable",
              "ERROR: [youtube] a1: Video unavailable. This content isn't available, try again later.",
              "ERROR: Postprocessing: file 'Senate Copyright hearing no longer available.m4a' not found",
              "ERROR: [youtube] a1: Unable to download webpage: copyright notice page timed out"]
        for e in yes:
            self.assertTrue(download.is_permanent(e), e)
        for e in no:
            self.assertFalse(download.is_permanent(e), e)

    def test_missing_or_empty_list_is_not_finished(self):
        for content in (None, "", "\n"):
            with self.subTest(content=content):
                d = self.s.year_dir(2031 if content is None else 2032 + len(content))
                y = os.path.basename(d)
                if content is not None:
                    open(os.path.join(d, "urls.txt"), "w").write(content)
                r = self.dl("--year", y)
                self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
                self.assertNotIn("list finished", r.stdout)
                self.assertIn("FAIL", r.stdout)
                log = os.path.join(d, "retry.log")
                self.assertFalse(os.path.exists(log) and "list finished" in open(log).read())

    def test_zero_byte_audio_is_not_done(self):
        d = self.queue(2027, "zero1")
        open(os.path.join(d, "done.txt"), "w").write("youtube zero1\n")
        open(os.path.join(d, "zero1.m4a"), "wb").close()
        r = self.dl()
        self.assertEqual(r.returncode, 1, r.stdout)
        self.assertIn("zero1", open(os.path.join(d, "unresolved.txt")).read())
        self.assertNotIn("list finished", r.stdout)


    # --- review round 3 ---------------------------------------------------------------------------
    def test_long_permanent_reason_stays_skipped(self):
        # L2: the reason was cut to 200 characters, so the re-check no longer saw the whole phrase and
        # the video went back to retries every night
        d = self.queue(2027, "blk1")
        holder = "A Very Long Rights Holder Name " * 5   # under the pattern's 200, but the line is over 200
        self.s.scenario(download={"blk1": f"say:Video unavailable. This video contains content from {holder.strip()},"
                                          " who has blocked it in your country on copyright grounds"})
        self.assertEqual(self.dl().returncode, 0)
        self.assertIn("blk1\t", open(os.path.join(d, "skip.txt")).read())
        n = len(self.s.calls("yt-dlp"))
        self.assertEqual(self.dl(YOUTUBE_COOLDOWN=os.path.join(self.s.root, "cd2")).returncode, 0)
        self.assertEqual(len(self.s.calls("yt-dlp")), n)       # stays skipped: not tried again

    def test_archive_year_without_list_is_skipped(self):
        # a past year with audio and done.txt but no urls.txt (what get_2025.sh leaves) is an archive
        # year: one line, not a nightly failure. The current year, or a year asked for, still fails.
        d = self.s.year_dir(2025)
        open(os.path.join(d, "done.txt"), "w").write("youtube a1\n")
        open(os.path.join(d, "a1.m4a"), "wb").write(b"x")
        self.queue(2027, "j1")
        r = self.dl()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("2025: archive year", r.stdout)
        self.assertEqual(r.stdout.count("2025"), 1, r.stdout)
        self.assertNotEqual(self.dl("--year", "2025", YOUTUBE_COOLDOWN=os.path.join(self.s.root, "cd2")).returncode, 0)
        cur = self.s.year_dir(2027)
        os.rename(os.path.join(cur, "urls.txt"), os.path.join(self.s.root, "urls-2027.txt"))
        r = self.dl(YOUTUBE_COOLDOWN=os.path.join(self.s.root, "cd3"))
        self.assertNotEqual(r.returncode, 0, r.stdout)          # this year's list is never optional
        self.assertIn("FAIL 2027", r.stdout)

    def test_files_get_the_download_time(self):
        # lane F: without --no-mtime yt-dlp gives the file YouTube's date, and the morning status
        # (which counts tonight's downloads by file time) runs low
        self.queue(2027, "m1")
        self.dl()
        self.assertIn("--no-mtime", self.s.calls("yt-dlp")[0]["argv"])


if __name__ == "__main__":
    unittest.main()
