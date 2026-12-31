"""The paced downloader (download.py and its old name download_retry_v2.sh), run as real processes
against the scratch stubs. Run: python3 pipeline/audio/test_download.py
Pinning tests ported from the 2026-12-22 review: transient_retry, missing_directory, prior_queue."""
import json
import os
import signal
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch
import download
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
        open(os.path.join(d, "webm1.info.json"), "w").write('{"id": "webm1"}')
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

    # --- #247: a night that is not finished never says so --------------------------------------------
    def in_process(self, during=None, **kw):
        """download_all here, with a downloader that always works and calls during(id) while it "runs"."""
        def runner(cmd, cwd, **_):
            vid = download.vid_of(cmd[-1])
            for name, text in ((f"{vid}.m4a", "x"), (f"{vid}.info.json", '{"id": "x"}')):
                with open(os.path.join(cwd, name), "w") as f:
                    f.write(text)
            with open(os.path.join(cwd, "done.txt"), "a") as f:
                f.write(f"youtube {vid}\n")
            if during:
                during(vid)
            return subprocess.CompletedProcess(cmd, 0, "", "")
        with self.s.guard():
            return download.download_all(self.s.audio, [], pace=0, min_free_gb=0, runner=runner, **kw)

    def test_a_list_lost_while_downloading_is_not_finished(self):
        # the last look read a list gone missing, empty or unreadable as an empty queue: exit 0, "list
        # finished", and the old unresolved report wiped
        d = self.queue(2027, "a1")
        urls = os.path.join(d, "urls.txt")

        def missing(_):
            os.rename(urls, urls + ".gone")

        def empty(_):
            open(urls, "w").close()

        def unreadable(_):
            with open(urls, "wb") as f:
                f.write(b"\xff\xfe\x00")
        for lose in (missing, empty, unreadable):
            with self.subTest(lose.__name__):
                with open(urls, "w") as f:
                    f.write("https://www.youtube.com/watch?v=a1\n")
                open(os.path.join(d, "done.txt"), "w").close()
                with open(os.path.join(d, "unresolved.txt"), "w") as f:
                    f.write("old1\t5 tries\n")
                self.assertEqual(self.in_process(lose), download.FAILED)
                self.assertEqual(open(os.path.join(d, "unresolved.txt")).read(), "old1\t5 tries\n")
                self.assertFalse(os.path.exists(os.path.join(d, "retry.log")))

    def test_a_past_list_lost_while_downloading_is_not_an_archive_year(self):
        # review round 1: with done.txt there, the past year then looked like one that never had a list
        d = self.queue(2026, "p1")
        urls = os.path.join(d, "urls.txt")
        self.assertEqual(self.in_process(lambda _: os.rename(urls, urls + ".gone")), download.FAILED)
        self.assertFalse(os.path.exists(os.path.join(d, "retry.log")))

    def test_a_year_folder_lost_while_downloading_is_a_failure(self):
        # review round 2: the last look listed the folders again, so the lost year was in no report
        self.queue(2027, "a1")
        old = self.queue(2026, "b1")
        self.assertEqual(self.in_process(lambda vid: vid == "a1" and os.rename(old, os.path.join(self.s.root, "gone"))),
                         download.FAILED)

    def test_a_video_added_while_downloading_is_pending(self):
        # item 13: to this year's list, to an older one, and to a year that did not exist at the start
        for n, year in enumerate((2027, 2026, 2028)):
            with self.subTest(year=year):
                self.queue(2027, f"a{n}")
                self.assertEqual(self.in_process(lambda _: self.queue(year, f"late{n}")), download.PENDING)
                self.assertEqual(self.in_process(), download.OK)

    def test_an_unreadable_past_list_is_not_an_archive_year(self):
        # item 11: only a list that is not there makes a past year an archive
        d = self.s.year_dir(2025)
        open(os.path.join(d, "done.txt"), "w").write("youtube a1\n")
        os.mkdir(os.path.join(d, "urls.txt"))              # there, and no one can read it as a list
        r = self.dl()
        self.assertEqual(r.returncode, download.FAILED, r.stdout + r.stderr)
        self.assertNotIn("archive year", r.stdout)

    def test_a_stop_still_reports_the_stuck_video(self):
        # item 12: the video before the bot check (or the full disk) ran out of tries, and nothing said so
        d = self.queue(2027, "stuck1", "next1")
        old = self.queue(2026, "old1")
        open(os.path.join(old, "done.txt"), "w").write("youtube old1\n")      # and no audio
        self.s.scenario(download={"stuck1": "timeout", "next1": "bot"})
        self.assertEqual(self.dl(MAX_ATTEMPTS="1").returncode, download.BOT)
        self.assertIn("stuck1\t1 tries", open(os.path.join(d, "unresolved.txt")).read())
        self.assertIn("old1\t", open(os.path.join(old, "unresolved.txt")).read())
        os.replace(os.path.join(d, "unresolved.txt"), os.path.join(self.s.root, "moved.txt"))
        r = self.dl(MIN_FREE_GB="1000000000", MAX_ATTEMPTS="1", YOUTUBE_COOLDOWN=os.path.join(self.s.root, "cd2"))
        self.assertEqual(r.returncode, download.LOW_DISK)
        self.assertIn("stuck1\t1 tries", open(os.path.join(d, "unresolved.txt")).read())

    def test_archived_without_info_json_is_unresolved(self):
        # the batch finds videos by their .info.json: without one it never saw this video, and both
        # programs exited 0
        d = self.queue(2027, "a1")
        self.assertEqual(self.in_process(), download.OK)
        for content in (None, "", '{"id": ', "[1]", "{}"):
            with self.subTest(content=content):
                info = os.path.join(d, "a1.info.json")
                os.replace(info, info + ".moved") if content is None else open(info, "w").write(content)
                self.assertEqual(self.in_process(), download.PENDING)
                self.assertIn("a1\ton done.txt but no .info.json", open(os.path.join(d, "unresolved.txt")).read())

    def test_a_crash_is_not_called_pending(self):
        d = self.queue(2027, "a1")
        os.mkdir(os.path.join(d, "done.txt"))              # reading it raises
        r = self.dl()
        self.assertEqual(r.returncode, download.FAILED, r.stdout + r.stderr)
        self.assertIn("Traceback", r.stderr)

    # item 6: the lock and the download live and die together
    def slow_download(self):
        """download.py on a download that never ends (and starts a helper of its own). Returns it, and
        the two process ids under it, once both run."""
        self.queue(2027, "slow1")
        pids, slow = os.path.join(self.s.root, "pids"), os.path.join(self.s.bin, "slow-dl")
        with open(slow, "w") as f:
            f.write(f'#!/bin/sh\nsleep 60 &\necho $$ $! > "{pids}.tmp"\nmv "{pids}.tmp" "{pids}"\nwait\n')
        os.chmod(slow, 0o755)
        p = subprocess.Popen(self.s.sandboxed([sys.executable, "-B", os.path.join(HERE, "download.py")]),
                             env=self.s.env(YTDLP=slow), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.assertTrue(self.until(lambda: os.path.exists(pids)))
        kids = [int(x) for x in open(pids).read().split()]
        self.addCleanup(lambda: [self.kill(k) for k in kids])
        return p, kids, self.s.env()["YOUTUBE_LOCK"]

    @staticmethod
    def kill(pid, sig=signal.SIGKILL):
        """True if the process was there to signal."""
        try:
            os.kill(pid, sig)
            return True
        except ProcessLookupError:
            return False

    @staticmethod
    def until(cond, seconds=20):
        end = time.time() + seconds
        while not cond() and time.time() < end:
            time.sleep(0.05)
        return cond()

    def test_killed_outright_the_lock_stays_with_the_download(self):
        p, kids, lock = self.slow_download()
        p.kill()
        p.wait()
        self.assertTrue(self.kill(kids[0], 0), "the download should still run in this test")
        self.assertTrue(youtube_lock.is_held(lock), "a second downloader could start next to it")
        for k in kids:
            self.kill(k)
        self.assertTrue(self.until(lambda: not youtube_lock.is_held(lock)))

    def test_stopped_the_whole_download_stops(self):
        p, kids, lock = self.slow_download()
        p.terminate()
        self.assertEqual(p.wait(20), 130)
        self.assertTrue(self.until(lambda: not any(self.kill(k, 0) for k in kids)), "a download went on")
        self.assertTrue(self.until(lambda: not youtube_lock.is_held(lock)))


if __name__ == "__main__":
    unittest.main()
