"""morning.py against fixture run records in a scratch folder, on a frozen New York clock.
Run: python3 -m unittest discover -s pipeline/status -p 'test_*.py'

Uses the audio pipeline's test kit (pipeline/audio/testkit.py): a scratch home, no inherited
credentials, no network, and the real reporter run inside the macOS sandbox."""
import datetime as dt
import fcntl
import json
import os
import re
import shutil
import subprocess
import sys
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "audio"))
sys.path.insert(0, HERE)
from testkit import Scratch, SANDBOXED  # noqa: E402
import morning  # noqa: E402

NIGHT = "2027-01-06"          # the first session day of the 2027-2028 Legislature
MORNING = "2027-01-07T05:00:00-05:00"


def utc(iso_ny):
    """A New York time written the way the Assembly archive writes it (UTC)."""
    return dt.datetime.fromisoformat(iso_ny).astimezone(dt.timezone.utc).isoformat(timespec="seconds")


class Base(unittest.TestCase):
    now = MORNING

    def setUp(self):
        self.s = Scratch(now=self.now)
        self.addCleanup(self.s.close)
        self.archive_root = os.path.join(self.s.root, "archive")
        self.archive_state = os.path.join(self.s.root, "archive-state")
        os.makedirs(self.archive_root)
        os.makedirs(self.archive_state)
        self.log_path = os.path.join(self.s.root, "morning-status.log")
        self.good_night()

    # --- fixtures --------------------------------------------------------------------------------
    def write(self, path, text, mtime=None):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write(text)
        if mtime:
            t = dt.datetime.fromisoformat(mtime).timestamp()
            os.utime(path, (t, t))
        return path

    def read_log(self):
        with open(os.path.join(self.s.diar, "nightly.log")) as f:
            return f.read().splitlines()

    def load_config(self):
        with open(self.config()) as f:
            return json.load(f)

    def nightly_log(self, lines):
        return self.write(os.path.join(self.s.diar, "nightly.log"), "".join(f"{l}\n" for l in lines))

    def good_night(self):
        self.nightly_log([
            "2027-01-05 21:00:01 nightly start",
            "2027-01-05 21:00:30 discovery: ok, listed 61 videos in 1 page(s); new: none; undated: 0",
            "2027-01-05 21:00:31 nightly: steps started",
            "2027-01-05 21:20:00 download: finished",
            "2027-01-05 23:10:00 batch: finished (see the unresolved line in run_all.log)",
            f"{NIGHT} 21:00:01 nightly start",
            f"{NIGHT} 21:00:40 discovery: ok, listed 62 videos in 2 page(s); new: 2027: 2, 2026: 1; undated: 0",
            f"{NIGHT} 21:00:40 assembly copy: ok, 288 clips from 2025 on; small files new or changed: 4; sound copied: 0 (0.0 h);"
            " left for later: 0; no sound yet: 0; too short: 0",
            f"{NIGHT} 21:00:41 nightly: steps started",
            f"{NIGHT} 22:40:00 download: some videos still pending or unresolved",
            "2027-01-07 02:10:00 batch: finished (see the unresolved line in run_all.log)",
        ])
        y = self.s.year_dir(2027)
        self.write(os.path.join(y, "urls.txt"), "".join(
            f"https://www.youtube.com/watch?v={v}\n" for v in ("aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc")))
        self.write(os.path.join(y, "done.txt"), "youtube aaaaaaaaaaa\nyoutube bbbbbbbbbbb\n")
        self.s.add_video(2027, "aaaaaaaaaaa", "Senate Session 01/06/27", downloaded=False)
        self.write(os.path.join(y, "aaaaaaaaaaa.m4a"), "x", mtime="2027-01-06T21:30:00-05:00")
        self.write(os.path.join(y, "bbbbbbbbbbb.m4a"), "x", mtime="2027-01-06T22:30:00-05:00")
        self.write(os.path.join(y, "old0000000a.m4a"), "x", mtime="2027-01-02T22:30:00-05:00")
        out = os.path.join(self.s.diar, "out")
        self.write(os.path.join(out, "runs.jsonl"), "".join(json.dumps(r) + "\n" for r in [
            {"at": "2027-01-05T23:00:00", "id": "old0000000a", "chamber": "senate", "kind": 0,
             "date": "2027-01-05", "hours": 1, "minutes": 6, "result": "ok"},
            {"at": "2027-01-06T23:00:00", "id": "aaaaaaaaaaa", "chamber": "senate", "kind": 0,
             "date": NIGHT, "hours": 3, "minutes": 18, "result": "ok"},
            {"at": "2027-01-07T00:30:00", "id": "asm-9701", "chamber": "assembly", "kind": 1,
             "date": NIGHT, "hours": 9, "minutes": 0, "result": "toobig"},
            {"at": "2027-01-07T01:00:00", "id": "bbbbbbbbbbb", "chamber": "senate", "kind": 1,
             "date": NIGHT, "hours": 1, "minutes": 7, "result": "failed", "step": "asr", "reason": "exit 1"},
        ]))
        self.write(os.path.join(out, "aaaaaaaaaaa.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "senate", "kind": "floor", "event_date": NIGHT,
             "date_source": "title"}))
        self.write(os.path.join(out, "unresolved.json"), json.dumps(
            {"at": "2027-01-07T02:09:59", "failed": [], "over_max_hours": [],
             "too_big": ["asm-9701"], "unsent": [], "no_audio": []}))
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2027-01-07T02:10:00-05:00")
        self.archive_record("done", {"6": (3, 1, 2, 0), "8": (1, 0, 1, 0), "7": (2, 0, 2, 0)},
                            finished=utc("2027-01-06T21:40:00-05:00"))
        self.session_days = self.write(os.path.join(self.s.root, "senate-session-days.txt"),
                                       "# 2027 Senate session days\n2027-01-06\n2027-01-07\n2027-01-11\n")
        self.assembly_days = self.write(os.path.join(self.s.root, "assembly-session-days.txt"),
                                        "# 2027 Assembly session days\n2027-01-06\n2027-01-07\n2027-01-11\n")
        self.ack = os.path.join(self.s.root, "session-days-acknowledged.txt")

    def with_ids(self, lines, run):
        """As nightly.sh writes them: its own lines end with the run's id, those of the programs it starts do not."""
        return [x if x[20:].startswith(("discovery:", "assembly copy:")) else f"{x} [run {run}]" for x in lines]

    def archive_record(self, result, views, finished, failed_clips=()):
        self.write(os.path.join(self.archive_state, "last-run.json"), json.dumps({
            "finished": finished, "result": result, "failed_clips": list(failed_clips),
            "views": {v: dict(zip(("listed", "saved", "skipped", "failed"), c)) for v, c in views.items()}}))

    def config(self, **over):
        cfg = {
            "log": self.log_path,
            "jobs": [
                {"name": "Senate nightly", "type": "senate-nightly",
                 "path": os.path.join(self.s.diar, "nightly.log"), "audio_root": self.s.audio,
                 "download_log": os.path.join(self.s.audio, "download.log"),
                 "batch_log": os.path.join(self.s.diar, "run_all.log"),
                 "schedule": "daily 21:00", "stall_hours": 3},
                {"name": "Transcription", "type": "audio-batch",
                 "path": os.path.join(self.s.diar, "out"),
                 "batch_log": os.path.join(self.s.diar, "run_all.log"),
                 "schedule": "daily 21:00", "stall_hours": 3},
                {"name": "Assembly archive", "type": "granicus-archive",
                 "path": os.path.join(self.archive_state, "last-run.json"), "schedule": "daily 21:00"},
            ],
            "disks": [{"name": "Senate audio", "path": self.s.audio, "min_free_gb": 0}],
            "session_days": {"acknowledged": self.ack,
                             "senate": {"days": self.session_days, "audio_root": self.s.audio,
                                        "out": os.path.join(self.s.diar, "out")},
                             "assembly": {"days": self.assembly_days, "archive_root": self.archive_root,
                                          "out": os.path.join(self.s.diar, "out")}},
        }
        cfg.update(over)
        path = os.path.join(self.s.root, "morning.json")
        with open(path, "w") as f:
            json.dump(cfg, f)
        return path

    def job(self, name, **changes):
        cfg = self.load_config()
        for j in cfg["jobs"]:
            if j["name"] == name:
                j.update(changes)
        return cfg

    def report(self, cfg=None, now=None):
        """Run the reporter in this process, inside the guard. Returns (code, lines)."""
        if cfg is None:
            cfg = self.load_config()
        if isinstance(cfg, dict):
            path = os.path.join(self.s.root, "morning.json")
            with open(path, "w") as f:
                json.dump(cfg, f)
            cfg = path
        lines = []
        with self.s.guard():
            if now:
                os.environ["PIPELINE_FAKE_NOW"] = now
            code = morning.main(["--config", cfg], out=lines.append)
        return code, lines

    def line(self, lines, start):
        hits = [l for l in lines if start in l]
        self.assertTrue(hits, f"no line with {start!r} in:\n" + "\n".join(lines))
        return hits[0]


class GoodNight(Base):
    def test_one_line_per_job_and_summary(self):
        code, lines = self.report()
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertTrue(lines[0].startswith("NYS capture 2027-01-07 05:00"), lines[0])
        self.assertIn("0 failing", lines[0])
        nightly = self.line(lines, "Senate nightly")
        self.assertTrue(nightly.startswith("OK"), nightly)
        self.assertIn("found 3", nightly)
        self.assertIn("downloaded 2", nightly)       # two audio files since last night's start
        self.assertIn("still waiting 1", nightly)    # ccccccccccc is on urls.txt, not done.txt
        batch = self.line(lines, "Transcription")
        self.assertIn("transcribed 1", batch)
        self.assertIn("senate floor 1", batch)
        self.assertIn("failed 1", batch)
        self.assertIn("capped 1", batch)
        self.assertIn("unsent 0", batch)
        arch = self.line(lines, "Assembly archive")
        self.assertTrue(arch.startswith("OK"), arch)
        self.assertIn("found 6", arch)
        self.assertIn("downloaded 1", arch)
        self.assertIn("floor 1", arch)

    def test_a_second_look_the_same_night(self):
        """second_look.sh starts the job again when the evening's run is over. Both count, and neither hides the other."""
        log = self.read_log()
        first, copy = log[5:], log[7][20:]
        first[-1] = f"{NIGHT} 22:50:00 " + first[-1][20:]
        second = ["23:00:01 nightly start", "23:00:20 discovery: ok, listed 60 videos in 1 page(s); new: 2027: 1; undated: 0",
                  f"23:00:21 {copy}", "23:00:22 nightly: steps started", "23:05:00 download: finished",
                  "23:20:00 batch: finished (see the unresolved line in run_all.log)"]
        second = [f"{NIGHT} {l}" for l in second]

        def said(one, two):
            self.nightly_log(log[:5] + self.with_ids(one, "a1") + self.with_ids(two, "b2"))
            return self.line(self.report()[1], "Senate nightly")
        both = said(first, second)
        self.assertTrue(both.startswith("OK"), both)
        self.assertIn("found 4, downloaded 2", both)                    # both files came before 23:00
        bad = said(first[:-1] + [first[-1][:20] + "batch: FAILED (exit 1)"], second)
        self.assertTrue(bad.startswith("FAIL"), bad)
        self.assertIn("the 21:00 run: batch: FAILED (exit 1)", bad)
        cut = said([first[0], first[1][:60]] + first[2:], second)       # found is unknown, never "found 1"
        self.assertTrue(cut.startswith("FAIL"), cut)
        self.assertNotIn("found 1", cut)
        # The first batch was killed; the second holds the lock now, which proves nothing of the first.
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.nightly_log(log[:5] + self.with_ids(first[:-1], "a1") + self.with_ids(second[:-1], "b2"))
            killed = self.line(self.report(self.job("Senate nightly", batch_lock=lock))[1], "Senate nightly")
            third = [f"{NIGHT} 23:40:00 nightly start", second[1].replace("23:00:20", "23:40:05"),
                     second[2].replace("23:00:21", "23:40:06"), f"{NIGHT} 23:40:07 nightly: steps started",
                     f"{NIGHT} 23:40:08 batch: already running; not started", f"{NIGHT} 23:40:09 download: finished"]
            self.nightly_log(log[:5] + self.with_ids(first[:-1], "a1") + self.with_ids(second[:-1], "b2") + self.with_ids(third, "c3"))
            by_hand = self.line(self.report(self.job("Senate nightly", batch_lock=lock))[1], "Senate nightly")
            # The first batch runs on; the second run died before it could look at the lock.
            self.nightly_log(log[:5] + self.with_ids(first[:-1], "a1") + self.with_ids(second[:1], "b2"))
            alive = self.line(self.report(self.job("Senate nightly", batch_lock=lock))[1], "Senate nightly")
        for line in (killed, by_hand):                                  # a third run finding the second's lock changes nothing
            self.assertTrue(line.startswith("FAIL"), line)
            self.assertIn("the 21:00 run: batch logged no end line", line)
        self.assertNotIn("killed?", alive)
        # A STOP file that ended one batch is told of that run only.
        stop, done = "stopped (STOP file)", "all done"
        for one, two, which in ((stop, done, "the 21:00 run: batch: stopped early"), (done, stop, "; batch: stopped early")):
            self.write(os.path.join(self.s.diar, "run_all.log"), f"{NIGHT} 22:49:59 {one}\n{NIGHT} 23:19:59 {two}\n", mtime="2027-01-06T23:20:00-05:00")
            line = said(first, second)
            self.assertTrue(line.startswith("WARN"), line)
            self.assertIn(which, line)
            self.assertEqual(line.count("stopped early"), 1, line)
        died = said(first, second[:1])
        self.assertTrue(died.startswith("FAIL"), died)
        self.assertNotIn("the 21:00 run", died)

    def test_writes_the_log_and_posts_nothing(self):
        self.report()
        self.report()
        with open(self.log_path) as f:
            text = f.read()
        self.assertEqual(text.count("NYS capture 2027-01-07 05:00"), 2)   # appended, never replaced
        self.assertEqual(self.s.calls(), [])        # no curl, no notification, no chat tool

    def test_no_paths_in_the_report(self):
        os.remove(os.path.join(self.archive_state, "last-run.json"))
        _, lines = self.report()
        for l in lines:
            self.assertNotIn(self.s.root, l)

    def test_disk_headroom_line(self):
        _, lines = self.report()
        disk = self.line(lines, "Disk Senate audio")
        self.assertTrue(disk.startswith("OK"), disk)
        self.assertRegex(disk, r"\d+ GB free \(floor 0 GB\)")


class MissingRun(Base):
    def test_job_that_did_not_run_is_a_failure(self):
        log = self.read_log()
        self.nightly_log(log[:5])                     # only Jan 5's run
        code, lines = self.report()
        self.assertEqual(code, 1)
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertTrue(l.startswith("FAIL Senate nightly: did not run"), l)   # the alarm first
        self.assertIn("2027-01-06 21:00", l)
        self.assertIn("last run's counts: found 0", l)                       # old counts, labeled
        self.assertIn("1 failing", lines[0])

    def test_start_line_only_is_a_failure(self):
        """A run that logged its start and nothing else (hung or killed) is not an OK night."""
        log = self.read_log()
        self.nightly_log(log[:6])                     # Jan 6: "nightly start" and nothing after
        code, lines = self.report()
        self.assertEqual(code, 1, "\n".join(lines))
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("hung or killed", l)

    def test_steps_started_without_a_discovery_result_is_a_failure(self):
        log = self.read_log()
        self.nightly_log(log[:6] + log[7:])           # no discovery line: found 0 would be a guess
        code, lines = self.report()
        self.assertEqual(code, 1, "\n".join(lines))
        self.assertIn("no discovery result", self.line(lines, "Senate nightly"))

    def test_missing_record_is_a_failure(self):
        os.remove(os.path.join(self.archive_state, "last-run.json"))
        code, lines = self.report()
        self.assertEqual(code, 1)
        l = self.line(lines, "Assembly archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("no run record", l)

    def test_archive_record_too_old(self):
        self.archive_record("done", {"6": (3, 0, 3, 0)}, finished=utc("2027-01-05T21:40:00-05:00"))
        code, lines = self.report()
        self.assertEqual(code, 1)
        self.assertIn("did not run", self.line(lines, "Assembly archive"))

    def test_batch_did_not_finish_and_is_not_running(self):
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"),
                   json.dumps({"at": "2027-01-05T23:10:00", "failed": []}))
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2027-01-05T23:10:00-05:00")
        os.utime(os.path.join(self.s.diar, "out", "runs.jsonl"),
                 (time.time() - 86400 * 3, dt.datetime.fromisoformat("2027-01-05T23:10:00-05:00").timestamp()))
        code, lines = self.report()
        self.assertEqual(code, 1)
        self.assertIn("did not run", self.line(lines, "Transcription"))

    def test_every_30_minutes(self):
        self.archive_record("done", {"6": (3, 0, 3, 0)}, finished=utc("2027-01-07T04:10:00-05:00"))
        cfg = self.job("Assembly archive", schedule="every 30m", grace_minutes=15)   # due by 04:15
        code, lines = self.report(cfg)
        self.assertIn("did not run", self.line(lines, "Assembly archive"))
        self.archive_record("done", {"6": (3, 0, 3, 0)}, finished=utc("2027-01-07T04:40:00-05:00"))
        code, lines = self.report(cfg)
        self.assertTrue(self.line(lines, "Assembly archive").startswith("OK"))

    def test_duplicate_start_uses_the_real_run(self):
        log = self.read_log()
        self.nightly_log(log + [
            "2027-01-07 01:00:00 nightly start",
            "2027-01-07 01:00:01 nightly: another nightly run is in discovery; this one stops (nothing started)",
        ])
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("found 3", l)


class Failures(Base):
    def test_archive_failed_clips(self):
        self.archive_record("2 clips failed", {"6": (3, 1, 0, 2)},
                            finished=utc("2027-01-06T21:40:00-05:00"), failed_clips=["9701", "9702"])
        code, lines = self.report()
        self.assertEqual(code, 1)
        l = self.line(lines, "Assembly archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("failed 2", l)
        self.assertIn("2 clips failed", l)

    def test_nightly_step_failures(self):
        for bad, words in (("discovery: FAIL timeout; listed 0 videos", "discovery"),
                           ("download: FAILED: low disk", "download"),
                           ("batch: FAILED (exit 2)", "batch"),
                           ("dictionary: FAILED: gh not signed in", "dictionary")):
            log = self.read_log()
            self.nightly_log(log[:7] + [f"{NIGHT} 22:00:00 {bad}"] + log[7:])
            code, lines = self.report()
            self.assertEqual(code, 1, bad)
            l = self.line(lines, "Senate nightly")
            self.assertTrue(l.startswith("FAIL"), l)
            self.assertIn(words, l)
            self.good_night()

    def test_an_old_list_of_senators_is_a_warning(self):
        log = self.read_log()
        self.nightly_log(log[:7] + [f"{NIGHT} 22:00:00 senators: 62 for session 2027"] + log[7:])
        self.assertTrue(self.line(self.report()[1], "Senate nightly").startswith("OK"))
        self.nightly_log(log[:7] + [f"{NIGHT} 22:00:00 senators: FAILED: download failed (curl exit 6); the list in place has 62 for session 2027"] + log[7:])
        l = self.line(self.report()[1], "Senate nightly")
        self.assertTrue(l.startswith("WARN"), l)
        self.assertIn("list of senators not renewed", l)

    def test_bot_check_is_a_warning(self):
        log = self.read_log()
        log[6] = f"{NIGHT} 21:00:40 discovery: YouTube bot check while listing; listed 0 videos in 1 page(s); new: none; undated: 0"
        log[7:] = [f"{NIGHT} 21:00:41 nightly: steps started",
                   "2027-01-07 02:10:00 batch: finished (see the unresolved line in run_all.log)"]
        self.nightly_log(log)
        code, lines = self.report()
        self.assertEqual(code, 0)
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("WARN"), l)
        self.assertIn("bot check", l)

    def test_unresolved_downloads_are_listed(self):
        self.write(os.path.join(self.s.year_dir(2027), "unresolved.txt"), "ccccccccccc\t5 tries\t\terr\n")
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertIn("needs a person 1", l)
        self.assertTrue(l.startswith("WARN"), l)

    def test_unsent_and_failed_for_good(self):
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"), json.dumps(
            {"at": "2027-01-07T02:09:59", "failed": [{"id": "x"}], "over_max_hours": [{"id": "y"}],
             "too_big": ["asm-9701"], "unsent": ["z1", "z2"], "no_audio": [], "unreadable_roots": ["assembly"]}))
        code, lines = self.report()
        self.assertEqual(code, 1)
        l = self.line(lines, "Transcription")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("unsent 2", l)
        self.assertIn("capped 2", l)            # one over MAX_HOURS, one too big
        self.assertIn("unreadable", l)

    def test_a_batch_that_left_videos_unfinished_is_a_warning(self):
        # #247 item 14: run_all.py exits 7, not 0; the videos and steps are in its unresolved.json
        log = open(os.path.join(self.s.diar, "nightly.log")).read().splitlines()
        self.nightly_log(log[:-1] + ["2027-01-07 02:10:00 batch: ended with some videos not finished"
                                     " (see the unresolved line in run_all.log)"])
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"), json.dumps(
            {"at": "2027-01-07T02:09:59", "failed": [], "no_info": ["i1"], "sound_replaced": ["r1"], "steps_failed": [{"id": "s1"}, {"id": "s2"}]}))
        code, lines = self.report()
        self.assertTrue(self.line(lines, "Senate nightly").startswith("WARN"), lines)
        l = self.line(lines, "Transcription")
        self.assertIn("1 with no .info.json", l)
        self.assertIn("1 finished with a sound file that was replaced since: needs a person", l)
        self.assertIn("2 guest-name or dictionary step(s) failed", l)

    def test_a_failure_from_an_earlier_night_is_a_warning(self):
        # review round 1: the nightly line warned while Transcription said OK
        path = os.path.join(self.s.diar, "out", "unresolved.json")
        def unresolved(retrying):
            self.write(path, json.dumps({"at": "2027-01-07T02:09:59", "failed": [], "retrying": retrying}))
            return self.line(self.report()[1], "Transcription")
        l = unresolved([{"id": "bbbbbbbbbbb"}, {"id": "e1"}])          # the first failed tonight (setUp)
        self.assertTrue(l.startswith("WARN"), l)
        self.assertIn("1 failed, will retry", l)
        self.assertIn("1 failed on an earlier night, will retry", l)
        self.assertNotIn("earlier night", unresolved([{"id": "bbbbbbbbbbb"}]))
        self.write(os.path.join(self.s.diar, "out", "runs.jsonl"), "")
        self.assertTrue(unresolved([{"id": "e1"}]).startswith("WARN"))
        self.assertTrue(unresolved("e1").startswith("FAIL"))

    def test_every_batch_line_nightly_sh_writes_is_understood(self):
        src = open(os.path.join(HERE, "..", "audio", "nightly.sh")).read()
        ends = [m.replace("$c", "3") for m in re.findall(r'log "(batch: [^"]+)"', src)]
        self.assertEqual(len(ends), 4, ends)
        for line in ends:
            self.assertTrue(line == morning.BATCH_SHARED or morning.classify(line[7:], morning.BATCH), line)

    def test_a_run_record_with_the_data_key(self):
        # the kind is a word now; an older row has the queue's number (setUp)
        with open(os.path.join(self.s.diar, "out", "runs.jsonl"), "a") as f:
            f.write(json.dumps({"at": "2027-01-07T01:30:00", "id": "ddddddddddd", "chamber": "joint", "kind": "hearing",
                                "result": "ok"}) + "\n")
        self.assertIn("joint hearing 1", self.line(self.report()[1], "Transcription"))

    # #207 -----------------------------------------------------------------------------------------
    def test_last_nights_step_ending_late_is_not_tonights(self):
        log = self.read_log()
        lock = self.write(os.path.join(self.s.root, "free.lock"), "")
        cfg = self.job("Senate nightly", download_lock=lock, batch_lock=lock)
        for step, end in (("download", log[9]), ("batch", log[10])):
            late = f"{NIGHT} 21:00:20 {end[20:]}"             # while tonight's discovery runs
            self.nightly_log(log[:6] + [late] + [x for x in log[6:] if x != end])
            l = self.line(self.report(cfg)[1], "Senate nightly")
            self.assertTrue(l.startswith("FAIL"), (step, l))
            self.assertIn(f"{step} not running", l)
        # the batch starts only after the Assembly copy, which can take most of an hour
        self.nightly_log(log[:7] + [f"{NIGHT} 21:20:00 {log[10][20:]}"] + log[7:10])
        self.assertIn("batch not running", self.line(self.report(cfg)[1], "Senate nightly"))
        # and one that went wrong is still told, next to tonight's good one
        self.nightly_log(log[:7] + [f"{NIGHT} 21:20:00 batch: FAILED (exit 1)"] + log[7:])
        l = self.line(self.report(cfg)[1], "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("an earlier run's batch: FAILED (exit 1)", l)
        self.assertNotIn("not running", l)

    def test_one_long_video_is_not_a_stalled_batch(self):
        log = self.read_log()
        self.nightly_log(log[:10])                            # the download ended, the batch has not
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        cfg = self.job("Senate nightly", batch_lock=lock)
        for job in cfg["jobs"]:
            if job["name"] == "Transcription":
                job["batch_lock"] = lock
        run_log = os.path.join(self.s.diar, "run_all.log")
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"),
                   json.dumps({"at": "2027-01-06T21:30:00", "failed": []}))
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.write(run_log, "x\n", mtime="2027-01-07T00:30:00-05:00")      # 4.5 h ago, stall_hours 3
            _, lines = self.report(cfg)
            for name in ("Senate nightly", "Transcription"):
                self.assertTrue(self.line(lines, name).startswith("WARN"), lines)
                self.assertIn("on one video since 2027-01-07 00:30", self.line(lines, name))
            self.nightly_log(log[:9])                         # a download that is quiet too is not excused
            self.write(lock, json.dumps({"job": "senate-download"}))
            cfg["jobs"][0]["download_lock"] = lock
            self.assertIn("stalled", self.line(self.report(cfg)[1], "Senate nightly"))

    def nights(self, batch_lines, mornings, daytime=False):
        """The Senate nightly and Transcription lines on each of these mornings in January 2027, with one batch
        that began on Jan 6 (daytime: before that night's start) and still holds its lock. Each later night's start finds it running, as run_all.py
        and nightly.sh really log it."""
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        cfg = self.job("Senate nightly", batch_lock=lock)
        for job in cfg["jobs"]:
            if job["name"] == "Transcription":
                job["batch_lock"] = lock
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"), json.dumps({"at": "2027-01-06T14:00:00", "failed": []}))
        self.write(os.path.join(self.s.diar, "out", "runs.jsonl"), "")
        tonight = [x[20:] for x in self.read_log()[6:9]] + ["download: finished"]     # after discovery, copy, steps
        out, log = [], []
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            for day in mornings:
                eve = f"2027-01-{day - 1:02d}"
                log += [f"{eve} 21:00:01 nightly start"] + [f"{eve} 21:0{n}:00 {x}" for n, x in enumerate(tonight, 1)]
                busy = []
                if day > 7 or daytime:
                    log.append(f"{eve} 21:05:00 batch: already running; not started")
                    busy = [f"2027-01-{d - 1:02d} 21:05:00 another batch is already running on this machine (run_all.lock); exiting"
                            for d in range(7 if daytime else 8, day + 1)]
                self.nightly_log(log)
                self.write(os.path.join(self.s.diar, "run_all.log"),
                           "".join(f"{x}\n" for x in sorted(batch_lines(day) + busy)),
                           mtime=f"2027-01-{day:02d}T04:50:00-05:00" if not busy else f"{eve}T21:05:00-05:00")
                _, lines = self.report(cfg, now=f"2027-01-{day:02d}T05:00:00-05:00")
                out.append([self.line(lines, n) for n in ("Senate nightly", "Transcription")])
        return out

    def test_a_hung_batch_is_a_failure_by_the_second_morning(self):
        # review round 1: each night's second start wrote to the batch's log, so it looked alive for ever
        for began in ("2027-01-06 21:06:00", "2027-01-06 15:00:00"):      # tonight's batch, or a daytime one
            with self.subTest(began=began):
                first, *later = self.nights(lambda day: [f"{began} run_all start (years: all)", f"{began} start v1 [x]"], (7, 8, 9),
                                            daytime="15:00" in began)
                for l in first:
                    self.assertTrue(l.startswith("WARN"), l)
                    self.assertIn(f"on one video since {began[:16]}", l)
                for morning_lines in later:
                    for l in morning_lines:
                        self.assertTrue(l.startswith("FAIL"), l)
                        self.assertIn(f"batch stalled: nothing written since {began[:16]}", l)
                self.good_night()

    def test_a_batch_that_works_for_days_is_fine(self):
        def busy(day):
            return [f"2027-01-{d:02d} {h:02d}:30:00 ok v{d}{h} 50 min" for d in range(7, day + 1) for h in range(24) if d < day or h < 5]
        for morning_lines in self.nights(busy, (7, 8, 9)):
            for l in morning_lines:
                self.assertTrue(l.startswith("OK"), l)
                self.assertIn("still running", l)

    def test_a_bad_end_after_a_good_one_counts(self):
        # review round 1: last night's download ends just after tonight's discovery; tonight's then fails
        log = self.read_log()
        for step, good in (("download", log[9]), ("batch", log[10])):
            rest = [x for x in log[6:] if x != good]
            for first in (good[20:], {"download": "download: another job holds the lock; not started",
                                      "batch": "batch: already running; not started"}[step]):
                self.nightly_log(log[:6] + rest + [f"{NIGHT} 23:00:00 {first}", f"{NIGHT} 23:10:00 {step}: FAILED (exit 5)"])
                l = self.line(self.report()[1], "Senate nightly")
                self.assertTrue(l.startswith("FAIL"), (first, l))
                self.assertIn(f"{step}: FAILED (exit 5)", l)

    def test_the_run_id_says_whose_end_line_it_is(self):
        # review round 2: last night's download ends just after tonight's discovery; tonight's dies, no end line
        log = self.read_log()
        old, new = self.with_ids(log[:5], "r1"), self.with_ids(log[5:], "r2")
        self.nightly_log(old + new)
        self.assertTrue(self.line(self.report()[1], "Senate nightly").startswith("OK"))
        lock = self.write(os.path.join(self.s.root, "free.lock"), "")
        cfg = self.job("Senate nightly", download_lock=lock, batch_lock=lock)
        for n, step in ((4, "download"), (5, "batch")):       # its place in tonight's lines
            for end, words in (("finished" if n == 4 else log[10][27:], ()), ("FAILED (exit 5)", (f"an earlier run's {step}: FAILED (exit 5)",))):
                late = f"{NIGHT} 21:00:41 {step}: {end} [run r1]"
                self.nightly_log(old[:3] + new[:3] + [late] + [x for k, x in enumerate(new) if k >= 3 and k != n])
                l = self.line(self.report(cfg)[1], "Senate nightly")
                for want in ("FAIL", f"{step} not running", *words):
                    self.assertIn(want, l)

    def hung_download(self, owner, last):
        """The second morning of an earlier night's download that still holds the lock."""
        self.good_night()
        log = self.read_log()
        self.nightly_log(log[:9] + [f"{NIGHT} 21:00:42 download: another job holds the lock; not started", log[10]])
        lock = self.write(os.path.join(self.s.root, "youtube.lock"), json.dumps(
            {"job": owner, "pid": 1, "started": int(dt.datetime.fromisoformat("2027-01-05T21:00:00-05:00").timestamp())}) + "\n")
        dl = self.write(os.path.join(self.s.audio, "download.log"), (f"{last} get v1 (2027)\n" if last else "") +
                        f"{NIGHT} 21:00:42 not starting: another YouTube job holds the lock: {{}}\n", mtime="2027-01-06T21:00:42-05:00")
        cfg = self.job("Senate nightly", download_lock=lock, download_log=dl)
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return self.line(self.report(cfg)[1], "Senate nightly")

    def test_a_download_hung_since_an_earlier_night_is_a_failure(self):
        # review round 2: a failure the first morning, then only "another job holds the lock", for ever
        l = self.hung_download("senate-download", "2027-01-05 22:00:00")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("download stalled: nothing written since 2027-01-05 22:00", l)
        for owner, last in (("senate-download", "2027-01-07 04:30:00"), ("channel-archive", "2027-01-05 22:00:00")):
            l = self.hung_download(owner, last)               # still working; not ours to judge
            self.assertTrue(l.startswith("WARN"), l)

    # last review round ---------------------------------------------------------------------------
    def test_another_jobs_lock_does_not_show_our_download_is_alive(self):
        log = self.read_log()
        self.nightly_log(log[:9] + log[10:])                  # tonight's download has no end line
        for owner, status in (("senate-download", "OK"), ("channel-archive", "FAIL")):
            lock = self.write(os.path.join(self.s.root, "youtube.lock"), json.dumps({"job": owner, "pid": 1, "started": 1}))
            dl = self.write(os.path.join(self.s.audio, "download.log"), "2027-01-07 04:30:00 get v1 (2027)\n",
                            mtime="2027-01-07T04:30:00-05:00")
            with open(lock) as f:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                l = self.line(self.report(self.job("Senate nightly", download_lock=lock, download_log=dl))[1], "Senate nightly")
            self.assertTrue(l.startswith(status), (owner, l))
            self.assertEqual("download not running (another job holds its lock)" in l, status == "FAIL")

    def test_a_hung_download_that_logged_nothing_is_judged_by_its_start(self):
        l = self.hung_download("senate-download", None)
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("download stalled: nothing written since 2027-01-05 21:00", l)

    def test_only_the_downloaders_permanent_skips_are_off_the_list(self):
        y, log = self.s.year_dir(2027), self.read_log()
        for vid in ("aaaaaaaaaaa", "bbbbbbbbbbb"):
            self.write(os.path.join(y, f"{vid}.m4a"), "x", mtime="2027-01-05T21:30:00-05:00")
        for reason, waiting in (("Video unavailable. This content isn't available, try again later.", 1),
                                ("Private video. Sign in if you've been granted access to this video", 0)):
            self.write(os.path.join(y, "skip.txt"), f"ccccccccccc\tERROR: [youtube] ccccccccccc: {reason}\n")
            l = self.line(self.report()[1], "Senate nightly")
            self.assertIn(f"still waiting {waiting}", l)
            self.assertEqual("no download worked tonight" in l, bool(waiting))
        # installed on its own, with only the files its README names: every skipped video counts as waiting
        d = os.path.join(self.s.root, "alone")
        os.makedirs(d)
        for f in ("status/morning.py", "audio/datakey.py", "audio/titles.py", "audio/assembly.py", "common/session_clock.py"):
            shutil.copy(os.path.join(HERE, "..", f), d)
        r = subprocess.run([sys.executable, "-B", "-c", "import morning; print(morning.skipped_for_good('x'), morning.__file__)"],
                           cwd=d, capture_output=True, text=True)
        self.assertEqual((r.returncode, r.stdout.split()[0]), (0, "set()"), r.stderr)

    def test_the_launch_that_won_discovery_is_the_run(self):
        # A logs its start first, B wins discovery, and A says that it stops after B's start
        log = self.read_log()
        a = self.with_ids([f"{NIGHT} 21:00:00 nightly start", f"{NIGHT} 21:00:03 nightly: another nightly run is in discovery;"
                           " this one stops (nothing started)"], "a")
        b = self.with_ids(log[5:], "b")
        other = f"{NIGHT} 21:00:02 discovery: another discovery is running on this folder; not started"
        self.nightly_log(log[:5] + [a[0], b[0], other, a[1]] + b[1:])
        l = self.line(self.report()[1], "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("found 3", l)
        # and the other way round
        self.nightly_log(log[:5] + [b[0], a[0], other, a[1]] + b[1:])
        self.assertTrue(self.line(self.report()[1], "Senate nightly").startswith("OK"))

    def test_every_sound_file_the_downloader_saves_counts(self):
        sys.path.insert(0, os.path.join(HERE, "..", "audio"))
        import download
        self.assertEqual({f".{e}" for e in download.AUDIO_EXTS} - set(morning.AUDIO_EXT), set())

    def test_a_future_line_is_counted_once(self):
        log = self.read_log()
        self.nightly_log(log[:-1])
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        run_log = self.write(os.path.join(self.s.diar, "run_all.log"), "2027-01-07 04:00:00 start v1 [x]\n2027-01-07 09:00:00 ok v1\n",
                             mtime="2027-01-07T04:59:00-05:00")
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            l = self.line(self.report(self.job("Senate nightly", batch_lock=lock, batch_log=run_log))[1], "Senate nightly")
        self.assertIn("batch log: 1 line(s) dated in the future", l)

    def test_a_video_out_of_tries_is_not_said_to_be_retried(self):
        path = os.path.join(self.s.diar, "out", "unresolved.json")          # it failed its last try tonight (setUp)
        self.write(path, json.dumps({"at": "2027-01-07T02:09:59", "failed": [{"id": "bbbbbbbbbbb"}], "retrying": []}))
        l = self.line(self.report()[1], "Transcription")
        self.assertIn("1 failed every try", l)
        self.assertNotIn("will retry", l)

    def test_no_download_worked_reads_only_tonight_and_what_can_be_retried(self):
        y, log = self.s.year_dir(2027), self.read_log()
        for vid in ("aaaaaaaaaaa", "bbbbbbbbbbb"):
            self.write(os.path.join(y, f"{vid}.m4a"), "x", mtime="2027-01-05T21:30:00-05:00")
        pending, finished = log[9], f"{NIGHT} 22:41:00 download: finished"
        self.nightly_log(self.with_ids(log[:5], "r1") + self.with_ids(log[5:9], "r2") + [f"{pending} [run r1]", f"{finished} [run r2]"]
                         + self.with_ids(log[10:], "r2"))
        self.assertNotIn("no download worked", self.line(self.report()[1], "Senate nightly"))      # last night's line
        self.nightly_log(log)
        self.assertIn("no download worked", self.line(self.report()[1], "Senate nightly"))
        self.write(os.path.join(y, "unresolved.txt"), "ccccccccccc\t5 tries\t\terr\n")            # the one that waits
        l = self.line(self.report()[1], "Senate nightly")
        self.assertNotIn("no download worked", l)
        self.assertIn("needs a person 1", l)

    def test_no_download_worked_tonight_is_a_warning(self):
        y = self.s.year_dir(2027)
        for vid, when in (("aaaaaaaaaaa", "2027-01-06T21:30:00-05:00"), ("bbbbbbbbbbb", "2027-01-05T22:30:00-05:00")):
            self.write(os.path.join(y, f"{vid}.m4a"), "x", mtime=when)
        self.assertTrue(self.line(self.report()[1], "Senate nightly").startswith("OK"))      # one of two worked
        self.write(os.path.join(y, "aaaaaaaaaaa.m4a"), "x", mtime="2027-01-05T21:30:00-05:00")
        l = self.line(self.report()[1], "Senate nightly")
        self.assertTrue(l.startswith("WARN"), l)
        self.assertIn("no download worked tonight", l)

    def test_a_second_launch_leaves_no_warning(self):
        log = self.read_log()
        self.nightly_log(log[:6] + [f"{NIGHT} 21:00:05 nightly start",
                                    f"{NIGHT} 21:00:06 discovery: another discovery is running on this folder; not started",
                                    f"{NIGHT} 21:00:06 nightly: another nightly run is in discovery; this one stops (nothing started)"]
                         + log[6:])
        l = self.line(self.report()[1], "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)

    def test_a_bad_test_clock_is_a_config_error(self):
        real = os.environ.get("PIPELINE_FAKE_NOW")
        os.environ["PIPELINE_FAKE_NOW"] = "tomorrow"
        said = []
        try:
            self.assertEqual(morning.main(["--config", self.config()], out=said.append), 2)
        finally:
            os.environ.pop("PIPELINE_FAKE_NOW")
            if real is not None:
                os.environ["PIPELINE_FAKE_NOW"] = real
        self.assertIn("PIPELINE_FAKE_NOW", said[0])

    def test_low_disk_and_missing_destination(self):
        cfg = self.load_config()
        cfg["disks"] = [{"name": "NAS", "path": self.s.audio, "min_free_gb": 10 ** 9},
                        {"name": "gone", "path": os.path.join(self.s.root, "not-mounted"), "min_free_gb": 1}]
        code, lines = self.report(cfg)
        self.assertEqual(code, 1)
        self.assertTrue(self.line(lines, "Disk NAS").startswith("FAIL"))
        gone = self.line(lines, "Disk gone")
        self.assertTrue(gone.startswith("FAIL"), gone)
        self.assertIn("not reachable", gone)

    def test_audio_folder_not_mounted_is_a_failure(self):
        """Not 'OK downloaded 0, still waiting 0': a missing or empty audio folder proves nothing."""
        gone = os.path.join(self.s.root, "not-mounted")
        for path in (gone, self.write(os.path.join(self.s.root, "empty", "x.txt"), "x")[:-6]):
            cfg = self.job("Senate nightly", audio_root=path)
            for j in cfg["jobs"]:
                if j["name"] == "Transcription":
                    j["audio_root"] = path
            code, lines = self.report(cfg)
            self.assertEqual(code, 1, "\n".join(lines))
            for name in ("Senate nightly", "Transcription"):
                l = self.line(lines, name)
                self.assertTrue(l.startswith("FAIL"), l)
                self.assertIn("audio folder not mounted or not readable", l)
                self.assertNotIn("still waiting 0", l)

    def test_disk_mount_point_not_mounted_is_a_failure(self):
        """An empty mount-point folder must not report the boot disk's free space."""
        mnt = os.path.join(self.s.root, "share")
        os.makedirs(os.path.join(mnt, "archive"))
        cfg = self.load_config()
        cfg["disks"] = [{"name": "Archive", "path": os.path.join(mnt, "archive"), "mount_point": mnt,
                         "min_free_gb": 0}]
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "\n".join(lines))
        l = self.line(lines, "Disk Archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("not mounted", l)
        self.assertNotIn("GB free", l)
        real = morning.is_mount
        morning.is_mount = lambda p: os.path.abspath(p) == os.path.abspath(mnt)
        self.addCleanup(setattr, morning, "is_mount", real)
        code, lines = self.report(cfg)
        self.assertTrue(self.line(lines, "Disk Archive").startswith("OK"), lines)

    def test_future_dated_record_is_a_failure(self):
        self.archive_record("done", {"6": (3, 1, 2, 0)}, finished="2099-01-06T21:40:00+00:00")
        rec = self.write(os.path.join(self.s.root, "refresh.json"), json.dumps(
            {"finished": "2099-01-07T04:41:00-05:00", "result": "ok", "exit": 0}))
        cfg = self.load_config()
        cfg["jobs"].append({"name": "MCP refresh", "type": "record", "path": rec, "schedule": "daily 04:30"})
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "\n".join(lines))
        for name in ("Assembly archive", "MCP refresh"):
            l = self.line(lines, name)
            self.assertTrue(l.startswith("FAIL"), l)
            self.assertIn("in the future", l)

    def test_null_view_is_a_status_line(self):
        self.write(os.path.join(self.archive_state, "last-run.json"), json.dumps(
            {"finished": utc("2027-01-06T21:40:00-05:00"), "result": "done",
             "views": {"6": None, "8": {"listed": "many"}}}))
        code, lines = self.report()
        self.assertEqual(code, 1, "\n".join(lines))
        l = self.line(lines, "Assembly archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("unreadable", l)

    def test_bad_log_date_is_a_status_line(self):
        log = self.read_log()
        self.nightly_log(log + ["2027-13-45 21:00:01 nightly start", "2027-01-07 99:00:00 batch: finished"])
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertIn("unreadable time", l)
        self.assertFalse(l.startswith("OK"), l)

    def test_a_crashing_check_is_a_failure_line(self):
        def boom(*a):
            raise KeyError("x")
        real = dict(morning.ADAPTERS)
        self.addCleanup(morning.ADAPTERS.update, real)
        morning.ADAPTERS["granicus-archive"] = boom
        code, lines = self.report()
        self.assertEqual(code, 1, "\n".join(lines))
        l = self.line(lines, "Assembly archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("could not be checked", l)

    def test_a_hung_share_is_a_failure_line(self):
        def hang(*a):
            time.sleep(3)
        real = dict(morning.ADAPTERS)
        self.addCleanup(morning.ADAPTERS.update, real)
        morning.ADAPTERS["granicus-archive"] = hang
        real_ft = morning.floor_transcripts
        self.addCleanup(setattr, morning, "floor_transcripts", real_ft)
        morning.floor_transcripts = hang
        cfg = self.load_config()
        cfg["read_timeout_seconds"] = 0.3
        t0 = time.time()
        code, lines = self.report(cfg, now="2027-01-08T05:00:00-05:00")
        self.assertLess(time.time() - t0, 2.5)
        self.assertEqual(code, 1)
        self.assertIn("did not answer within", self.line(lines, "Assembly archive"))
        self.assertIn("did not answer within", self.line(lines, "Session days"))

    def test_generic_record_with_imported(self):
        rec = self.write(os.path.join(self.s.root, "refresh.json"), json.dumps(
            {"finished": "2027-01-07T04:41:00-05:00", "result": "ok", "exit": 0,
             "counts": {"imported": 4, "failed": 0}}))
        cfg = self.load_config()
        cfg["jobs"].append({"name": "MCP refresh", "type": "record", "path": rec, "schedule": "daily 04:30"})
        code, lines = self.report(cfg)
        self.assertEqual(code, 0, "\n".join(lines))
        l = self.line(lines, "MCP refresh")
        self.assertIn("imported 4", l)
        self.write(rec, json.dumps({"finished": "2027-01-07T04:41:00-05:00", "result": "failed", "exit": 3,
                                    "counts": {"imported": 0}}))
        code, lines = self.report(cfg)
        self.assertEqual(code, 1)
        self.assertIn("exit 3", self.line(lines, "MCP refresh"))
        self.write(rec, json.dumps({"finished": "2027-01-07T04:41:00-05:00", "result": "ok", "exit": 1,
                                    "counts": {"imported": 4}}))
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "an ok result with a nonzero exit is not evidence of success")
        self.assertIn("exit 1", self.line(lines, "MCP refresh"))

    def test_bad_config_exits_2(self):
        cfg = self.load_config()
        cfg["jobs"][0]["type"] = "nope"
        code, lines = self.report(cfg)
        self.assertEqual(code, 2)
        cfg["jobs"][0].update(type="record", schedule="sometimes")
        code, lines = self.report(cfg)
        self.assertEqual(code, 2)


class ArchiveLongRun(Base):
    """A backlog run lasts days and writes last-run.json only at its end. The report is at 05:00 on Jan 7,
    the window opened at 20:00 on Jan 6, and the last finished run is from 18:39 that evening."""

    START = "2027-01-06 18:40:00 start views=6,8,7 media=mp3,mp4 root=/archive"

    def archive(self, *log, finished="2027-01-06T18:39:55-05:00", run_log=True, **job):
        self.write(os.path.join(self.archive_state, "last-run.json"), json.dumps(
            {"finished": finished, "result": "done", "failed_clips": [],
             "views": {"8": {"listed": 958, "saved": 0, "skipped": 958, "failed": 0}}}))
        path = os.path.join(self.archive_state, "archive.log")
        self.write(path, "\n".join(log) + "\n")
        cfg = self.job("Assembly archive", **({"run_log": path if run_log is True else run_log} if run_log else {}), **job)
        return self.line(self.report(cfg)[1], "Assembly archive")

    @staticmethod
    def ok(at, clip=1):
        return f"2027-01-{at} ok c{clip} hearings 2016-05-23 A hearing [mp3,mp4; captions yes; 0 index pts]"

    def test_a_long_run_still_saving_is_ok(self):
        l = self.archive(self.START, self.ok("06 18:50:00"), self.ok("07 02:00:00", 2), self.ok("07 04:55:00", 3))
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("downloaded 2 (hearings 2)", l)          # the one before the window is not tonight's
        self.assertIn("still running since 2027-01-06 18:40", l)

    def test_a_line_written_while_the_report_runs_is_not_a_failure(self):
        l = self.archive(self.START, self.ok("07 04:55:00"), self.ok("07 05:00:02", 2))
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("downloaded 1 ", l)

    def test_without_run_log_nothing_changes(self):
        l = self.archive(self.START, self.ok("07 04:55:00"), run_log=False)
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("did not run", l)

    def test_a_run_gone_quiet_is_a_failure(self):
        l = self.archive(self.START, self.ok("07 03:30:00"))
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("nothing written for 60 min", l)

    def test_a_run_that_ended_without_a_record_is_a_failure(self):
        for end in ("SHARE NOT RESPONDING: /archive did not answer within 300 s. Stopping.",
                    "STALLED: nothing happened for 900 s", "BLOCKED: 403 on 3 files in a row. Stopping; try again later.",
                    "runner: stopped by the STOP file (exit 0)"):
            with self.subTest(end=end):
                l = self.archive(self.START, self.ok("07 04:50:00"), "2027-01-07 04:55:00 " + end)
                self.assertTrue(l.startswith("FAIL"), l)
                self.assertIn("did not run", l)

    def test_restarting_all_night_without_saving_is_a_failure(self):
        l = self.archive(self.START, self.ok("06 18:50:00"), "2027-01-07 04:20:00 SHARE NOT RESPONDING: /archive",
                         "2027-01-07 04:50:00 start views=6,8,7 media=mp3,mp4 root=/archive",
                         "2027-01-07 04:51:00 view 6: 1702 clips listed")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("saved nothing in the window", l)

    def test_failed_clips_warn_then_fail(self):
        bad = "2027-01-07 04:5{}:00 FAIL c{} A hearing: [Errno 60] Operation timed out"
        l = self.archive(self.START, self.ok("07 04:40:00"), bad.format(0, 7))
        self.assertTrue(l.startswith("WARN"), l)
        l = self.archive(self.START, self.ok("07 04:40:00"), bad.format(0, 7), bad.format(1, 8))
        self.assertTrue(l.startswith("FAIL"), l)

    def test_a_record_from_tonight_is_still_the_judge(self):
        l = self.archive(self.START, self.ok("07 04:55:00"), finished="2027-01-07T03:00:00-05:00")
        self.assertTrue(l.startswith("OK"), l)
        self.assertNotIn("still running", l)

    def test_an_unreadable_log_is_a_failure(self):
        l = self.archive(self.START, run_log=os.path.join(self.archive_state, "gone.log"))
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("run_log could not be read", l)


class AssemblyCopy(Base):
    """nightly.log's "assembly copy:" line (assembly_fetch.py, #242)."""
    OK = ("assembly copy: ok, 288 clips from 2025 on; small files new or changed: 4; sound copied: 2 (3.0 h);"
          " left for later: {}; no sound yet: 1; too short: 0")

    def night(self, line, required=True):
        log = [l for l in self.read_log() if "assembly copy:" not in l]
        i = max(n for n, l in enumerate(log) if l.endswith("nightly: steps started"))
        if line:
            log.insert(i, f"{NIGHT} 21:00:40 {line}")
        self.nightly_log(log)
        _, lines = self.report(self.job("Senate nightly", assembly_copy=required))
        return self.line(lines, "Senate nightly")

    def test_a_good_copy_is_ok(self):
        l = self.night(self.OK.format(0))
        self.assertTrue(l.startswith("OK"), l)
        self.assertNotIn("later night", l)
        self.assertIn("waiting for a later night 7", self.night(self.OK.format(7)))

    def test_trouble_is_not(self):
        for line, status, words in (
                ("assembly copy: FAILED: the archive could not be read (exit 255): /a b/c", "FAIL", "could not be read"),
                ("assembly copy: another copy is running; not started", "WARN", "another copy"),
                (self.OK.format(0)[:60], "FAIL", "not understood"), (None, "FAIL", "no Assembly copy result")):
            l = self.night(line)
            self.assertTrue(l.startswith(status), l)
            self.assertIn(words, l)
            self.assertNotIn("/a b", l)

    def test_not_asked_for(self):
        self.assertTrue(self.night(None, required=False).startswith("OK"))


class DataReleases(Base):
    """media-publish: scripts/publish-media-data.js's status.json (#192). The report is at 05:00 on Jan 7."""

    def status(self, mt=None, cap=None, day=7, started=None, finished=None, mtime=None, **job):
        at = f"2027-01-{day:02d}T03:07:00-05:00"
        good = {"result": "unchanged", "at": at, "tag": "mt-2027-01-05-abcdef0", "note": "nothing new", "last_ok": at}
        path = self.write(os.path.join(self.s.root, "publish-status.json"), json.dumps(
            {"format": 1, "started": started or f"2027-01-{day:02d}T03:05:00-05:00", "finished": finished or at, "exit": 0,
             "kinds": {"mt": {**good, **(mt or {})}, "cap": {**good, "tag": "cap-2027-01-05-abcdef0", **(cap or {})}}}), mtime=mtime)
        cfg = self.load_config()
        cfg["jobs"].append({"name": "Data releases", "type": "media-publish", "path": path, "schedule": "daily 03:05",
                            "red_after_missed": 2, **job})
        code, lines = self.report(cfg)
        return self.line(lines, "Data releases")

    def test_a_good_night(self):
        l = self.status(mt={"result": "published", "tag": "mt-2027-01-07-abcdef0"})
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("machine transcripts mt-2027-01-07-abcdef0", l)
        self.assertIn("Assembly captions nothing new since cap-2027-01-05-abcdef0", l)

    def test_one_missed_run_is_a_warning_and_two_are_red(self):
        for day, want in ((6, "WARN"), (5, "FAIL"), (2, "FAIL")):
            l = self.status(day=day)
            self.assertTrue(l.startswith(want), l)
            self.assertIn("did not run", l)
        self.assertTrue(self.status(day=6, red_after_missed=None).startswith("FAIL"), "without the setting, one is enough")

    def test_one_kind_failing_two_nights_is_red_while_the_other_is_fine(self):
        bad = {"result": "github", "note": "could not upload the files: /some/where; HTTP 502", "last_ok": "2027-01-06T03:07:00-05:00"}
        l = self.status(cap=bad)
        self.assertTrue(l.startswith("WARN"), l)
        self.assertIn("Assembly captions GitHub trouble: could not upload the files", l)
        self.assertNotIn("/some", l)
        l = self.status(cap={**bad, "last_ok": "2027-01-05T03:07:00-05:00"})
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("Assembly captions: last good night 2027-01-05 03:07", l)
        self.assertTrue(self.status(cap={**bad, "last_ok": None}).startswith("FAIL"))

    def test_a_refusal_needs_a_person_at_once(self):
        l = self.status(mt={"result": "refused", "note": "it would remove 9 of the 21 recordings", "last_ok": "2027-01-06T03:07:00-05:00"})
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("would remove 9", l)

    def test_a_run_that_never_ended_and_records_that_prove_nothing(self):
        half = {"started": "2027-01-07T03:05:00-05:00", "finished": "2027-01-06T03:07:00-05:00"}
        l = self.status(**half, mtime="2027-01-07T04:40:00-05:00")
        self.assertIn("still running", l)
        l = self.status(**half, mtime="2027-01-07T03:05:00-05:00")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("no end line", l)
        for bad in ({"result": "great"}, {"last_ok": "soon"}, {"last_ok": "2027-01-08T03:00:00-05:00"}):
            l = self.status(mt=bad)
            self.assertTrue(l.startswith("FAIL"), l)
        self.assertTrue(self.status(finished="2027-01-07T09:00:00-05:00").startswith("FAIL"))
        cfg = self.load_config()
        for body in (None, "{", '{"kinds": 5}', '{"kinds": {"mt": 1}}', '{"started": "2027-01-07T03:05:00-05:00", "kinds": {}}'):
            path = os.path.join(self.s.root, "odd.json")
            if body is not None:
                self.write(path, body)
            cfg["jobs"] = [{"name": "Data releases", "type": "media-publish", "path": path, "schedule": "daily 03:05"}]
            self.assertTrue(self.line(self.report(cfg)[1], "Data releases").startswith("FAIL"), body)

    def test_red_after_missed_must_be_a_whole_number(self):
        cfg = self.load_config()
        for v in (0, 1.5, "2"):
            cfg["jobs"][0]["red_after_missed"] = v
            self.assertEqual(self.report(cfg)[0], 2, v)


class Stalled(Base):
    def running(self, batch_log_at):
        log = self.read_log()
        self.nightly_log(log[:-1])                    # no "batch:" end line: still running
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"),
                   json.dumps({"at": "2027-01-05T23:10:00", "failed": []}))
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime=batch_log_at)

    def test_running_and_recent_is_ok(self):
        self.running("2027-01-07T04:30:00-05:00")
        code, lines = self.report()
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertIn("still running", self.line(lines, "Senate nightly"))
        self.assertIn("still running", self.line(lines, "Transcription"))

    def with_lock(self):
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        cfg = self.job("Senate nightly", batch_lock=lock)
        for j in cfg["jobs"]:
            if j["name"] == "Transcription":
                j["batch_lock"] = lock
        return cfg, lock

    def test_batch_died_is_a_failure_before_the_stall_time(self):
        """Died at 04:00, checked at 05:00: the lock is free, so it is not 'still running'."""
        self.running("2027-01-07T04:00:00-05:00")
        cfg, _ = self.with_lock()
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "\n".join(lines))
        for name in ("Senate nightly", "Transcription"):
            l = self.line(lines, name)
            self.assertTrue(l.startswith("FAIL"), l)
            self.assertIn("not running", l)

    def test_batch_holding_its_lock_is_still_running(self):
        import fcntl
        self.running("2027-01-07T04:00:00-05:00")
        cfg, lock = self.with_lock()
        with open(lock, "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            code, lines = self.report(cfg)
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertIn("still running", self.line(lines, "Transcription"))

    def test_generic_record_started_with_its_lock_free_is_a_failure(self):
        rec = self.write(os.path.join(self.s.root, "refresh.json"), json.dumps(
            {"started": "2027-01-07T04:30:00-05:00", "finished": "2027-01-06T04:41:00-05:00"}))
        cfg = self.load_config()
        cfg["jobs"].append({"name": "MCP refresh", "type": "record", "path": rec, "schedule": "daily 04:30",
                            "lock": os.path.join(self.s.root, "refresh.lock")})
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "\n".join(lines))
        self.assertIn("not running", self.line(lines, "MCP refresh"))

    def test_running_with_no_progress_is_stalled(self):
        self.running("2027-01-07T00:30:00-05:00")     # 4.5 h quiet, stall_hours 3
        code, lines = self.report()
        self.assertEqual(code, 1)
        self.assertIn("stalled", self.line(lines, "Senate nightly"))
        self.assertIn("stalled", self.line(lines, "Transcription"))


class SessionDays(Base):
    """A session day missed by a chamber is a FAILURE until a transcript exists or a person
    acknowledges it in the acknowledged file. It never ages out."""
    LATER = "2027-01-08T05:00:00-05:00"

    def day_lines(self, lines):
        return [l for l in lines if "Session day" in l]

    def asm_clip(self):
        os.makedirs(os.path.join(self.archive_root, "sessions", "2027", f"{NIGHT}-session-c9701"))

    def asm_transcript(self, day=NIGHT, chamber="assembly"):
        self.write(os.path.join(self.s.diar, "out", "asm-9701.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": chamber, "kind": "floor", "event_date": day}))

    def test_not_due_the_next_morning(self):
        code, lines = self.report()
        self.assertFalse(self.day_lines(lines), lines)

    def test_missed_day_is_a_failure(self):
        code, lines = self.report(now=self.LATER)
        days = self.day_lines(lines)
        self.assertEqual(len(days), 1, lines)
        self.assertTrue(days[0].startswith("FAIL"), days[0])
        self.assertIn("2027-01-06", days[0])
        self.assertIn("assembly", days[0])
        self.assertNotIn("senate", days[0])          # the Senate floor video was transcribed
        self.assertEqual(code, 1)

    def test_missed_day_never_ages_out(self):
        code, lines = self.report(now="2027-03-01T05:00:00-05:00")
        days = [l for l in self.day_lines(lines) if "2027-01-06" in l]
        self.assertTrue(days and days[0].startswith("FAIL"), lines)

    def test_video_without_transcript_still_fails(self):
        self.asm_clip()
        code, lines = self.report(now=self.LATER)
        l = self.line(lines, "Session day 2027-01-06")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("no transcript", l)
        self.asm_transcript()
        code, lines = self.report(now=self.LATER)
        self.assertFalse(self.day_lines(lines), lines)

    def test_joint_session_transcript_counts_for_both(self):
        self.asm_transcript(chamber="joint")
        code, lines = self.report(now=self.LATER)
        self.assertFalse(self.day_lines(lines), lines)

    def test_acknowledged_day_is_quiet(self):
        self.write(self.ack, "# day chamber reason\n2027-01-06 assembly no session video posted (clerk)\n")
        code, lines = self.report(now=self.LATER)
        self.assertFalse(self.day_lines(lines), lines)
        self.write(self.ack, "2027-01-06 senate wrong chamber\n")
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06").startswith("FAIL"))

    def test_bad_acknowledgment_line_is_a_failure(self):
        self.write(self.ack, "2027-01-06 assmbly typo\n")
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "acknowledged").startswith("FAIL"), lines)

    def test_senate_from_metadata_only(self):
        y = self.s.year_dir(2027)
        os.remove(os.path.join(y, "aaaaaaaaaaa.info.json"))
        self.asm_transcript()
        code, lines = self.report(now=self.LATER)
        self.assertFalse(self.day_lines(lines), lines)    # meta.json says senate floor
        os.remove(os.path.join(self.s.diar, "out", "aaaaaaaaaaa.meta.json"))
        code, lines = self.report(now=self.LATER)
        self.assertIn("senate", self.line(lines, "Session day 2027-01-06"))

    def test_each_chamber_has_its_own_days(self):
        """The Senate sat Jan 6, the Assembly only Jan 7: no Assembly line for Jan 6."""
        self.write(self.session_days, "2027-01-06\n")
        self.write(self.assembly_days, "2027-01-07\n")
        code, lines = self.report(now="2027-01-09T05:00:00-05:00")
        days = self.day_lines(lines)
        self.assertEqual(len(days), 1, lines)
        self.assertIn("2027-01-07", days[0])
        self.assertIn("assembly", days[0])

    def test_one_shared_list_or_lookback_is_a_config_error(self):
        cfg = self.load_config()
        cfg["session_days"]["path"] = self.session_days
        self.assertEqual(self.report(cfg)[0], 2)
        cfg = self.load_config()
        cfg["session_days"]["lookback_days"] = 14
        self.assertEqual(self.report(cfg)[0], 2)
        cfg = self.load_config()
        del cfg["session_days"]["assembly"]["days"]
        self.assertEqual(self.report(cfg)[0], 2)

    def test_missing_session_days_file_is_a_failure(self):
        os.remove(self.session_days)
        code, lines = self.report()
        self.assertEqual(code, 1)
        self.assertTrue(self.line(lines, "Session days").startswith("FAIL"))


class Example(Base):
    def test_example_config_is_valid(self):
        """morning.example.json, its placeholders pointed at the scratch fixtures, runs (no exit 2)."""
        with open(os.path.join(HERE, "morning.example.json")) as f:
            text = f.read()
        text = (text.replace("PIPELINE_HOME", self.s.diar).replace("AUDIO_ROOT", self.s.audio)
                .replace("ARCHIVE_STATE_DIR", self.archive_state).replace("ARCHIVE_MOUNT", self.archive_root)
                .replace("ARCHIVE_ROOT", self.archive_root).replace("PUBLISH_STATE", self.s.root))
        good = {"result": "unchanged", "tag": "mt-2027-01-05-abcdef0", "last_ok": "2027-01-07T03:07:00-05:00"}
        self.write(os.path.join(self.s.root, "status.json"), json.dumps(
            {"started": "2027-01-07T03:05:00-05:00", "finished": "2027-01-07T03:08:00-05:00", "kinds": {"mt": good, "cap": good}}))
        self.write(os.path.join(self.s.diar, "second-look.json"), json.dumps(      # as second_look.sh writes it
            {"started": "2027-01-06T23:00:00-05:00", "finished": "2027-01-06T23:20:00-05:00", "result": "ok", "exit": 0, "note": "started the nightly job again"}))
        real = morning.is_mount
        morning.is_mount = lambda p: os.path.abspath(p) == os.path.abspath(self.archive_root)
        self.addCleanup(setattr, morning, "is_mount", real)
        cfg = json.loads(text)
        cfg["session_days"]["senate"]["days"] = self.session_days
        cfg["session_days"]["assembly"]["days"] = self.assembly_days
        cfg["session_days"]["acknowledged"] = self.ack
        for d in cfg["disks"]:
            d["min_free_gb"] = 0
        code, lines = self.report(cfg)
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertEqual(len(lines), 1 + 5 + 2)


class ReviewRound2(Base):
    """Fixes from the second adversarial review (#177)."""
    LATER = "2027-01-08T05:00:00-05:00"

    def day_lines(self, lines):
        return [l for l in lines if "Session day" in l]

    # session days -------------------------------------------------------------------------------
    def test_captioned_assembly_floor_session_covers_the_day(self):
        """The default batch skips clips with usable captions: their captions are the record."""
        d = self.s.add_clip(self.archive_root, "sessions", NIGHT, 9701, hours=1.0, captions="yes")
        self.write(os.path.join(d, "captions.vtt"), "WEBVTT\n\n1\n00:00:00.000 --> 00:59:59.000\n"
                   + " ".join(["word"] * 2400) + "\n")
        code, lines = self.report(now=self.LATER)
        self.assertFalse(self.day_lines(lines), lines)

    def test_thin_or_hearing_captions_do_not_cover_the_day(self):
        d = self.s.add_clip(self.archive_root, "sessions", NIGHT, 9701, hours=1.0, captions="yes")
        self.write(os.path.join(d, "captions.vtt"), "WEBVTT\n\nonly a few words\n")
        h = self.s.add_clip(self.archive_root, "hearings", NIGHT, 9702, hours=1.0, captions="yes")
        self.write(os.path.join(h, "captions.vtt"), "WEBVTT\n\n" + " ".join(["word"] * 2400) + "\n")
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 assembly").startswith("FAIL"), lines)

    def test_upload_date_guess_does_not_clear_a_day(self):
        self.write(os.path.join(self.s.diar, "out", "aaaaaaaaaaa.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "senate", "kind": "floor", "event_date": NIGHT,
             "date_source": "upload"}))
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 senate").startswith("FAIL"), lines)

    def test_empty_session_day_list_is_a_failure(self):
        for text in ("", "# nothing yet\n", "[]", "[{}]"):
            self.write(self.session_days, text)
            code, lines = self.report(now=self.LATER)
            self.assertNotEqual(code, 0, text)
            hit = [l for l in lines if "senate list" in l]
            self.assertTrue(hit and hit[0].startswith("FAIL"), (text, lines))

    # records ------------------------------------------------------------------------------------
    def test_truncated_runs_row_is_a_failure_and_good_rows_count(self):
        p = os.path.join(self.s.diar, "out", "runs.jsonl")
        with open(p) as f:
            text = f.read()
        self.write(p, text + '{"at": "2027-01-07T01:30:00", "id": "dd')
        code, lines = self.report()
        l = self.line(lines, "Transcription")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("transcribed 1", l)
        self.assertIn("1 unreadable runs.jsonl row", l)

    def test_done_record_without_stats_is_a_failure(self):
        for views in (None, {}, {"6": {}}, {"6": {"listed": 3}}):
            self.write(os.path.join(self.archive_state, "last-run.json"), json.dumps(
                {"finished": utc("2027-01-06T21:40:00-05:00"), "result": "done", "views": views}))
            code, lines = self.report()
            l = self.line(lines, "Assembly archive")
            self.assertTrue(l.startswith("FAIL"), (views, l))

    # running without a lock ---------------------------------------------------------------------
    def test_no_lock_and_quiet_log_is_not_still_running(self):
        """Batch died at 01:00, checked at 05:00, no lock: not 'still running' for 6 hours."""
        log = self.read_log()
        self.nightly_log(log[:-1])
        self.write(os.path.join(self.s.diar, "out", "unresolved.json"),
                   json.dumps({"at": "2027-01-05T23:10:00", "failed": []}))
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2027-01-07T01:00:00-05:00")
        cfg = self.load_config()
        for j in cfg["jobs"]:
            j["stall_hours"] = 6
        code, lines = self.report(cfg)
        self.assertEqual(code, 1, "\n".join(lines))
        for name in ("Senate nightly", "Transcription"):
            l = self.line(lines, name)
            self.assertTrue(l.startswith("FAIL"), l)
            self.assertNotIn("still running", l)

    # nightly log timestamps ---------------------------------------------------------------------
    def test_future_step_line_is_a_failure(self):
        log = self.read_log()
        log[-1] = "2099-01-07 02:10:00 batch: finished (see the unresolved line in run_all.log)"
        self.nightly_log(log)
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("future", l)

    def test_duplicate_launch_during_discovery_keeps_the_run_whole(self):
        log = self.read_log()
        self.nightly_log(log[:6] + [
            f"{NIGHT} 21:00:20 nightly start",
            f"{NIGHT} 21:00:21 nightly: another nightly run is in discovery; this one stops (nothing started)",
        ] + log[6:])
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("found 3", l)

    def test_old_bad_time_is_ignored_and_new_malformed_start_fails(self):
        log = self.read_log()
        self.nightly_log(["2026-13-45 21:00:01 nightly start"] + log)
        code, lines = self.report()
        self.assertTrue(self.line(lines, "Senate nightly").startswith("OK"), lines)
        self.nightly_log(log + ["2027-1-07 03:00:00 nightly start"])
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("unreadable time", l)

    def test_log_fail_line_does_not_copy_the_folder_path(self):
        log = self.read_log()
        self.nightly_log(log + [f"2027-01-07 04:00:00 nightly start",
                                f"2027-01-07 04:00:00 FAIL audio folder {self.s.audio} is missing (not mounted?); nothing run"])
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("audio folder", l)
        for x in lines:
            self.assertNotIn(self.s.root, x)
            self.assertNotIn(self.s.audio, x)

    # audio root, clock zone ---------------------------------------------------------------------
    def test_empty_year_folder_is_not_evidence(self):
        empty = os.path.join(self.s.root, "unmounted")
        os.makedirs(os.path.join(empty, "2027"))
        cfg = self.job("Senate nightly", audio_root=empty)
        code, lines = self.report(cfg)
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("not mounted", l)

    def test_unknown_clock_zone_is_a_config_error(self):
        for zone in ("Mars/Olympus", "../etc"):
            code, lines = self.report(self.load_config() | {"clock_zone": zone})
            self.assertEqual(code, 2, (zone, lines))
            self.assertTrue(lines[0].startswith("FAIL Config"), lines)


class HealthyNight(Base):
    """A night with nothing wrong: every line OK, no warning, session days covered."""

    def test_healthy_night_is_all_ok(self):
        out = os.path.join(self.s.diar, "out")
        p = os.path.join(out, "runs.jsonl")
        with open(p) as f:
            rows = [l for l in f if '"failed"' not in l]
        self.write(p, "".join(rows))
        self.write(os.path.join(out, "old0000000a.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "senate", "kind": "floor", "event_date": "2027-01-05",
             "date_source": "title", "title": "Senate Session 01/05/27"}))
        self.write(os.path.join(out, "asm-9600.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "assembly", "kind": "floor", "event_date": "2027-01-05"}))
        self.write(self.session_days, "2027-01-05\n2027-01-06\n")
        self.write(self.assembly_days, "2027-01-05\n2027-01-06\n")
        code, lines = self.report()
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertIn("0 failing, 0 warning, 4 ok", lines[0])
        for l in lines[1:]:
            self.assertTrue(l.startswith("OK"), "\n".join(lines))


class ReviewRound3(Base):
    """Third review (#177): evidence counts by content inside the window, never by shape."""
    LATER = "2027-01-08T05:00:00-05:00"

    def runs(self, *rows):
        p = os.path.join(self.s.diar, "out", "runs.jsonl")
        with open(p) as f:
            text = f.read()
        self.write(p, text + "".join(json.dumps(r) + "\n" for r in rows))

    # :454 runs.jsonl rows ---------------------------------------------------------------------
    def test_runs_row_with_a_bad_time_or_unknown_result_is_a_failure(self):
        self.runs({"at": "2027-01-07T99:00:00", "id": "ddddddddddd", "chamber": "senate", "kind": 0,
                   "result": "ok"})
        code, lines = self.report()
        l = self.line(lines, "Transcription")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("unreadable time", l)
        self.good_night()
        self.runs({"at": "2027-01-07T01:30:00", "id": "ddddddddddd", "chamber": "senate", "kind": 0,
                   "result": "maybe"})
        code, lines = self.report()
        l = self.line(lines, "Transcription")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("unknown result", l)

    # :364 truncated step lines ----------------------------------------------------------------
    def test_truncated_step_lines_do_not_count_as_done(self):
        for n, cut in ((6, f"{NIGHT} 21:00:40 discovery:"), (8, f"{NIGHT} 22:40:00 download:"),
                       (9, "2027-01-07 02:10:00 batch:"),
                       (6, f"{NIGHT} 21:00:40 discovery: ok, listed 62 videos in 2 page(s); new: 2027: 2, 20")):
            log = self.read_log()
            log[n] = cut
            self.nightly_log(log)
            code, lines = self.report()
            l = self.line(lines, "Senate nightly")
            self.assertTrue(l.startswith("FAIL"), (cut, l))
            self.good_night()

    def test_skipped_batch_is_not_ok(self):
        log = self.read_log()
        log[9] = "2027-01-07 02:10:00 batch: already running; not started"
        self.nightly_log(log)
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("batch", l)

    # An earlier batch held the lock (a daytime run still going at the nightly's start) ----------
    SKIP = "2027-01-06 21:05:00 batch: already running; not started"

    def shared_night(self, *after):
        log = self.read_log()
        self.assertIn(" batch: ", log[-1])
        self.nightly_log(log[:-1] + [self.SKIP] + list(after))

    def test_earlier_batch_that_took_the_videos_and_finished_is_ok(self):
        self.shared_night("2027-01-07 04:54:47 batch: finished (see the unresolved line in run_all.log)")
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("an earlier batch was still running at the start", l)

    def test_earlier_batch_that_failed_or_is_cut_short_is_a_failure(self):
        for end in ("2027-01-07 04:54:47 batch: FAILED (exit 1)", "2027-01-07 04:54:47 batch: fini"):
            self.shared_night(end)
            code, lines = self.report()
            l = self.line(lines, "Senate nightly")
            self.assertTrue(l.startswith("FAIL"), (end, l))
            self.good_night()

    def test_earlier_batch_with_no_end_line_needs_its_lock(self):
        self.shared_night()
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        cfg = self.job("Senate nightly", batch_lock=lock)
        code, lines = self.report(cfg)
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("its lock is free", l)
        with open(lock) as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            code, lines = self.report(cfg)
            l = self.line(lines, "Senate nightly")
            self.assertFalse(l.startswith("FAIL"), l)
            self.assertIn("batch still running", l)

    def test_two_launches_that_both_find_the_batch_running_are_ok(self):
        self.shared_night("2027-01-06 21:06:00 batch: already running; not started",
                          "2027-01-07 04:54:47 batch: finished (see the unresolved line in run_all.log)")
        code, lines = self.report()
        self.assertTrue(self.line(lines, "Senate nightly").startswith("OK"), lines)

    def test_batch_ended_by_a_stop_file_is_a_warning(self):
        end = "2027-01-07 04:54:47 batch: finished (see the unresolved line in run_all.log)"
        stop, done = "stopped (STOP file)", "all done"
        for log_lines, status in (((stop,), "WARN"), ((stop, done), "OK"), ((done,), "OK")):
            self.shared_night(end)
            log = self.write(os.path.join(self.s.diar, "run_all.log"), "2027-01-05 23:00:00 stopped (STOP file)\n"
                             + "".join(f"2027-01-07 04:{50 + n}:00 {m}\n" for n, m in enumerate(log_lines)),
                             mtime="2027-01-07T04:54:47-05:00")
            code, lines = self.report(self.job("Senate nightly", batch_log=log))
            l = self.line(lines, "Senate nightly")
            self.assertTrue(l.startswith(status), (log_lines, l))
            self.good_night()

    def test_batch_end_before_the_skip_line_does_not_count(self):
        log = self.read_log()
        self.nightly_log(log[:-1] + ["2027-01-06 21:04:00 batch: finished (see the unresolved line in run_all.log)",
                                     self.SKIP])
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        code, lines = self.report(self.job("Senate nightly", batch_lock=lock))
        self.assertTrue(self.line(lines, "Senate nightly").startswith("FAIL"), lines)

    # :380 tonight's start is required ---------------------------------------------------------
    def test_yesterdays_unfinished_run_and_a_busy_batch_log_is_did_not_run(self):
        log = self.read_log()
        self.nightly_log(log[:4])                     # Jan 5: no batch end; Jan 6: nothing
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2027-01-07T04:30:00-05:00")
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL Senate nightly: did not run"), l)

    # :73 future evidence ----------------------------------------------------------------------
    def test_a_record_two_minutes_ahead_is_not_evidence(self):
        self.archive_record("done", {"6": (3, 1, 2, 0)}, finished=utc("2027-01-07T05:02:00-05:00"))
        code, lines = self.report()
        l = self.line(lines, "Assembly archive")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertIn("future", l)

    def test_a_future_batch_log_is_not_a_sign_of_life(self):
        log = self.read_log()
        self.nightly_log(log[:-1])                    # no batch end line
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2099-01-07T04:30:00-05:00")
        code, lines = self.report()
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("FAIL"), l)
        self.assertNotIn("still running", l)
        self.assertIn("future", l)

    # :271 file names alone ---------------------------------------------------------------------
    def test_file_names_alone_do_not_prove_the_audio_folder(self):
        for shape in ("empty", "dir"):
            root = os.path.join(self.s.root, f"fake-{shape}")
            y = os.path.join(root, "2027")
            if shape == "empty":
                self.write(os.path.join(y, "urls.txt"), "")
            else:
                os.makedirs(os.path.join(y, "urls.txt"))
            cfg = self.job("Senate nightly", audio_root=root)
            code, lines = self.report(cfg)
            l = self.line(lines, "Senate nightly")
            self.assertTrue(l.startswith("FAIL"), (shape, l))
            self.assertIn("not mounted", l)

    def test_a_mounted_audio_folder_is_evidence(self):
        root = os.path.join(self.s.root, "share")
        os.makedirs(os.path.join(root, "2027"))
        real = morning.is_mount
        morning.is_mount = lambda p: os.path.abspath(p) == os.path.abspath(root)
        self.addCleanup(setattr, morning, "is_mount", real)
        cfg = self.job("Senate nightly", audio_root=root, mount_point=root)
        code, lines = self.report(cfg)
        l = self.line(lines, "Senate nightly")
        self.assertTrue(l.startswith("OK"), l)
        self.assertIn("still waiting 0", l)

    # :683 provenance in the record wins ---------------------------------------------------------
    def test_assembly_named_file_with_a_senate_upload_date_does_not_clear(self):
        out = os.path.join(self.s.diar, "out")
        os.remove(os.path.join(out, "aaaaaaaaaaa.meta.json"))
        self.write(os.path.join(out, "asm-9701.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "senate", "kind": "floor", "event_date": NIGHT,
             "date_source": "upload"}))
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 senate").startswith("FAIL"), lines)

    def test_legacy_meta_with_a_title_date_clears_the_day(self):
        out = os.path.join(self.s.diar, "out")
        meta = {"meta_version": 1, "chamber": "senate", "kind": "floor", "event_date": NIGHT,
                "title": "Senate Session 01/06/27"}
        self.write(os.path.join(out, "aaaaaaaaaaa.meta.json"), json.dumps(meta))
        code, lines = self.report(now=self.LATER)
        self.assertFalse([l for l in lines if "Session day 2027-01-06 senate" in l], lines)
        self.write(os.path.join(out, "aaaaaaaaaaa.meta.json"),
                   json.dumps(meta | {"title": "Senate Session"}))       # no date in the title
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 senate").startswith("FAIL"), lines)

    def test_joint_transcript_in_the_senate_out_counts_for_the_assembly(self):
        self.write(os.path.join(self.s.diar, "out", "jjjjjjjjjjj.meta.json"), json.dumps(
            {"meta_version": 2, "chamber": "joint", "kind": "floor", "event_date": NIGHT,
             "date_source": "title", "title": "Joint Session 01/06/27"}))
        asm_out = os.path.join(self.s.root, "asm-out")
        os.makedirs(asm_out)
        cfg = self.load_config()
        cfg["session_days"]["assembly"]["out"] = asm_out
        code, lines = self.report(cfg, now=self.LATER)
        self.assertFalse([l for l in lines if "Session day" in l], lines)

    # :717 short captioned clip --------------------------------------------------------------------
    def test_short_captioned_clip_needs_a_usable_caption_file(self):
        d = self.s.add_clip(self.archive_root, "sessions", NIGHT, 9701, hours=0.05, captions="yes")
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 assembly").startswith("FAIL"), lines)
        self.write(os.path.join(d, "captions.vtt"), "")
        code, lines = self.report(now=self.LATER)
        self.assertTrue(self.line(lines, "Session day 2027-01-06 assembly").startswith("FAIL"), lines)
        self.write(os.path.join(d, "captions.vtt"), "WEBVTT\n\n1\n00:00:00.000 --> 00:02:00.000\n"
                   + " ".join(["word"] * 200) + "\n")
        code, lines = self.report(now=self.LATER)
        self.assertFalse([l for l in lines if "Session day" in l], lines)

    # :852 FIFOs never block -----------------------------------------------------------------------
    def test_a_fifo_config_or_log_does_not_hang(self):
        fifo = os.path.join(self.s.root, "cfg.fifo")
        os.mkfifo(fifo)
        t0 = time.time()
        code, lines = self.report(fifo)
        self.assertEqual(code, 2, lines)
        self.assertTrue(lines[0].startswith("FAIL Config"), lines)
        log = os.path.join(self.s.root, "log.fifo")
        os.mkfifo(log)
        code, lines = self.report(self.load_config() | {"log": log})
        self.assertLess(time.time() - t0, 5)
        self.assertIn("FAIL Log", "\n".join(lines))

    # :571 no paths, even with spaces ---------------------------------------------------------------
    def test_record_failure_text_never_prints_a_path(self):
        rec = self.write(os.path.join(self.s.root, "refresh.json"), json.dumps(
            {"finished": "2027-01-07T04:41:00-05:00", "exit": 4,
             "result": f"failed reading {self.s.root}/My Share/data.db",
             "note": f"copy to {self.s.root}/My Share/x failed; retry tomorrow"}))
        cfg = self.load_config()
        cfg["jobs"].append({"name": "MCP refresh", "type": "record", "path": rec, "schedule": "daily 04:30"})
        self.archive_record(f"broken at /Volumes/Big Disk/x", {"6": (3, 1, 2, 0)},
                            finished=utc("2027-01-06T21:40:00-05:00"))
        code, lines = self.report(cfg)
        self.assertEqual(code, 1)
        text = "\n".join(lines)
        for bad in (self.s.root, "Share", "data.db", "Big Disk", "/Volumes"):
            self.assertNotIn(bad, text)
        self.assertIn("exit 4", self.line(lines, "MCP refresh"))

    # MED :425 fall DST ------------------------------------------------------------------------------
    def test_second_one_twenty_on_the_fall_night_is_not_a_dead_batch(self):
        out = os.path.join(self.s.diar, "out")
        finish = "2027-11-07T01:20:00-05:00"           # the second 01:20 (EST)
        self.write(os.path.join(out, "unresolved.json"), json.dumps(
            {"at": "2027-11-07T01:20:00", "failed": [], "over_max_hours": [], "too_big": [],
             "unsent": [], "no_audio": []}), mtime=finish)
        self.write(os.path.join(self.s.diar, "run_all.log"), "x\n", mtime="2027-11-07T01:20:30-05:00")
        lock = self.write(os.path.join(self.s.diar, "run_all.lock"), "")
        cfg = self.job("Transcription", batch_lock=lock)
        cfg["jobs"] = [j for j in cfg["jobs"] if j["name"] == "Transcription"]
        cfg.pop("session_days")
        code, lines = self.report(cfg, now="2027-11-07T05:00:00-05:00")
        self.assertEqual(code, 0, "\n".join(lines))
        self.assertTrue(self.line(lines, "Transcription").startswith("OK"), lines)

    # MED :834 malformed config ------------------------------------------------------------------------
    def test_malformed_config_exits_2(self):
        def bad(**change):
            cfg = self.load_config()
            for k, v in change.items():
                if "." in k:
                    a, b = k.split(".")
                    cfg[a][b] = v
                else:
                    cfg[k] = v
            return cfg
        cases = [bad(disks=1), bad(disks=[{"name": "x", "path": self.s.audio, "min_free_gb": "lots"}]),
                 bad(log=["x"]), bad(**{"session_days.assembly": {}}), bad(session_days=[]),
                 bad(read_timeout_seconds=-1), bad(read_timeout_seconds="soon")]
        j = self.load_config()
        j["jobs"][0]["grace_minutes"] = "x"
        cases.append(j)
        j = self.load_config()
        j["jobs"][0]["path"] = ["a"]
        cases.append(j)
        for cfg in cases:
            code, lines = self.report(cfg)
            self.assertEqual(code, 2, (cfg, lines))
            self.assertTrue(lines[0].startswith("FAIL Config"), lines)


class PublicHygiene(unittest.TestCase):
    """This folder ships in a public repo: no absolute or home-relative paths, no real launchd
    label (only org.example.*)."""
    SHAPES = (r"/Users/[^/\s]+/", r"/home/[^/\s]+/", r"/Volumes/", r"~/",
              r"\b(?:nyc|com|net|io|edu|gov)\.[a-z0-9-]+\.[a-z]", r"\borg\.(?!example\.)[a-z0-9-]+\.[a-z]")

    def files(self):
        for d, _, names in os.walk(HERE):
            if "__pycache__" in d:
                continue
            for n in names:
                if n != "test_morning.py" and not n.endswith(".pyc"):
                    yield os.path.join(d, n)

    def test_no_private_paths_or_labels(self):
        import re
        hits = []
        for f in self.files():
            with open(f) as fh:
                for i, line in enumerate(fh, 1):
                    for s in self.SHAPES:
                        if re.search(s, line):
                            hits.append(f"{os.path.relpath(f, HERE)}:{i}: {line.strip()}")
        self.assertEqual(hits, [])

    def test_launchd_label_is_a_placeholder(self):
        with open(os.path.join(HERE, "launchd", "morning-status.plist.example")) as f:
            self.assertIn("<key>Label</key><string>org.example.", f.read())


class Clock(Base):
    def test_dst_start_night(self):
        # Mar 13 -> Mar 14, 2027: clocks go forward at 02:00; 21:00 to 05:00 is 7 hours
        self.nightly_log(["2027-03-13 21:00:02 nightly start",
                          "2027-03-13 21:00:40 discovery: ok, listed 60 videos in 1 page(s); new: none; undated: 0",
                          "2027-03-13 21:00:41 nightly: steps started",
                          "2027-03-13 21:30:00 download: finished",
                          "2027-03-14 03:30:00 batch: finished (see the unresolved line in run_all.log)"])
        cfg = self.job("Senate nightly")
        cfg["jobs"] = [j for j in cfg["jobs"] if j["name"] == "Senate nightly"]
        cfg.pop("session_days")
        code, lines = self.report(cfg, now="2027-03-14T05:00:00-04:00")
        self.assertEqual(code, 0, "\n".join(lines))

    def test_archive_utc_against_new_york_schedule(self):
        cfg = self.job("Assembly archive", schedule="daily 21:30", early_minutes=0)
        code, lines = self.report(cfg)
        self.assertTrue(self.line(lines, "Assembly archive").startswith("OK"))   # 21:40 New York
        cfg = self.job("Assembly archive", schedule="daily 21:50", early_minutes=0)
        code, lines = self.report(cfg)
        self.assertTrue(self.line(lines, "Assembly archive").startswith("FAIL"))

    @unittest.skipUnless(SANDBOXED, "needs the macOS sandbox")
    def test_utc_host_runs_the_real_script(self):
        """The real script, sandboxed, on a host set to UTC: log times are still New York."""
        cfg = self.config()
        env = self.s.env(TZ="UTC")
        r = subprocess.run(self.s.sandboxed([sys.executable, "-B", os.path.join(HERE, "morning.py"),
                                             "--config", cfg]), env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(r.stdout.startswith("NYS capture 2027-01-07 05:00"), r.stdout)
        self.assertIn("OK   Senate nightly", r.stdout)
        self.assertEqual(self.s.calls(), [])


if __name__ == "__main__":
    unittest.main()
