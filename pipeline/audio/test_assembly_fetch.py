"""Tests for assembly_fetch.py. A fake ssh runs the archive's side here. Run: python3 pipeline/audio/test_assembly_fetch.py"""
import contextlib
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import assembly
import assembly_fetch as af
from testkit import sandbox

SOUND = b"sound" * 100
FULL = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "WORD " * 9000 + "\n"


class Fetch(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.arc, self.copy, self.home, bin_ = (os.path.join(t.name, n) for n in ("nas it's", "copy", "home", "bin"))
        for k in ("sessions", "hearings", "events"):
            os.makedirs(os.path.join(self.arc, k))
        for d, role in ((self.copy, "assembly"), (self.home, "pipeline")):
            os.makedirs(d)
            self.put(os.path.join(d, ".pipeline-folder"), role + "\n")
        os.makedirs(os.path.join(self.home, "out"))
        self.calls = os.path.join(t.name, "ssh.log")
        self.put(os.path.join(bin_, "ssh"), f'#!/bin/sh\nfor a; do last=$a; done\necho "$last" >> "{self.calls}"\nexec /bin/sh -c "$last"\n')
        os.chmod(os.path.join(bin_, "ssh"), 0o755)
        p = mock.patch.dict(os.environ, {"PATH": bin_ + ":" + os.environ["PATH"]})
        p.start()
        self.addCleanup(p.stop)
        self.env = {"ASSEMBLY_ARCHIVE": f"nas:{self.arc}", "ASSEMBLY": self.copy, "SENATE_DIARIZE_HOME": self.home,
                    "ASSEMBLY_MIN_FREE_GB": "0.000001"}

    def put(self, path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(text if isinstance(text, bytes) else text.encode())
        return path

    def clip(self, cid, date="2027-01-06", kind="sessions", captions="pending", vtt=None, sound=SOUND, hours=1.5, **mp3):
        d = os.path.join(self.arc, kind, date[:4], f"{date}-x-c{cid}")
        m = {"kind": kind, "clip_id": str(cid), "date": date, "name": "x", "listed_duration": "01h 30m", "captions": captions,
             "files": {"mp3": {"bytes": len(SOUND), "sha256": hashlib.sha256(SOUND).hexdigest(), "seconds": hours * 3600, **mp3}}}
        self.put(os.path.join(d, "media.json"), json.dumps(m))
        if vtt or captions == "yes":
            self.put(os.path.join(d, "captions.vtt"), vtt or FULL)
        if sound is not None:
            self.put(os.path.join(d, "audio.mp3"), sound)
        return d

    def go(self, *args, **env):
        o = io.StringIO()
        with contextlib.redirect_stdout(o), contextlib.redirect_stderr(io.StringIO()):
            code = af.main(list(args), {**self.env, **env})
        return code, o.getvalue()

    def here(self):
        return sorted("asm-" + d.rsplit("-c", 1)[1] for d, _, fs in os.walk(self.copy) if "audio.mp3" in fs)

    def test_copies_sound_only_where_captions_are_missing_or_thin(self):
        self.clip(1)
        self.clip(2, captions="yes")
        self.clip(3, captions="yes", vtt="WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHELLO\n", kind="hearings")
        self.clip(4, date="2024-05-01")                       # before the first year
        code, out = self.go()
        self.assertEqual((code, self.here()), (0, ["asm-1", "asm-3"]), out)
        self.assertIn("assembly copy: ok, 3 clips from 2025 on; small files new or changed: 5; sound copied: 2 (3.0 h); left for later: 0", out)
        # and the batch sees exactly those two
        self.assertEqual(sorted(c["id"] for c in assembly.clips([self.copy])), ["asm-1", "asm-3"])

    def test_second_run_copies_nothing(self):
        self.clip(1)
        self.go()
        os.remove(self.calls)
        code, out = self.go()
        self.assertEqual(code, 0)
        self.assertIn("small files new or changed: 0; sound copied: 0", out)
        with open(self.calls) as f:
            self.assertEqual(len(f.readlines()), 1)                         # the listing only

    def test_year_folder_appears_with_the_archives(self):
        # preflight.py mirror_year: a captioned first session day is enough
        self.clip(1, captions="yes")
        self.go()
        self.assertTrue(os.path.isdir(os.path.join(self.copy, "sessions", "2027")))

    def test_captions_that_arrive_later_take_the_clip_off_the_queue(self):
        self.clip(1)
        self.go()
        self.clip(1, captions="yes")
        self.go()
        self.assertEqual(assembly.clips([self.copy]), [])

    def test_finished_clips_are_not_copied(self):
        for n in (1, 2, 3, 4, 5):
            self.clip(n)
        out = os.path.join(self.home, "out")
        self.put(os.path.join(out, "done", "asm-1"), "")
        self.put(os.path.join(out, "asm-2.meta.json"), "{}")
        self.put(os.path.join(out, "asm-3.failed"), '{"attempts": 3}')
        self.put(os.path.join(out, "asm-4.failed"), '{"attempts": 1}')     # gets another try
        self.assertEqual(self.go()[0], 0)
        self.assertEqual(self.here(), ["asm-4", "asm-5"])

    def test_newest_first_up_to_the_cap_counting_what_waits(self):
        for n, day in ((1, "2025-01-08"), (2, "2027-01-06"), (3, "2026-03-01"), (4, "2025-06-01")):
            self.clip(n, date=day, hours=2)
        code, out = self.go(ASSEMBLY_FETCH_HOURS="4")
        self.assertEqual(self.here(), ["asm-2", "asm-3"])
        self.assertIn("left for later: 2", out)
        self.go(ASSEMBLY_FETCH_HOURS="4")
        self.assertEqual(self.here(), ["asm-2", "asm-3"])                  # both still wait
        self.put(os.path.join(self.home, "out", "asm-2.meta.json"), "{}")
        self.go(ASSEMBLY_FETCH_HOURS="4")
        self.assertEqual(self.here(), ["asm-2", "asm-3", "asm-4"])

    def test_one_clip_longer_than_the_cap_still_comes(self):
        self.clip(1, hours=9)
        self.go(ASSEMBLY_FETCH_HOURS="4")
        self.assertEqual(self.here(), ["asm-1"])

    def test_sound_still_being_saved_waits(self):
        self.clip(1, sound=SOUND[:50])
        self.clip(2, sound=None)
        code, out = self.go()
        self.assertEqual((code, self.here()), (0, []))
        self.assertIn("no sound yet: 2", out)

    def test_a_few_seconds_of_sound_are_left_out(self):
        self.clip(1, hours=0.001)
        code, out = self.go()
        self.assertEqual((code, self.here()), (0, []))
        self.assertIn("too short: 1", out)

    def test_bad_checksum_fails_and_leaves_no_file(self):
        self.clip(1, sha256="0" * 64)
        self.clip(2, date="2026-01-06")
        code, out = self.go()
        self.assertEqual((code, self.here()), (1, ["asm-2"]))              # the good one still came
        self.assertIn("assembly copy: FAILED: 1 sound file(s) not copied, first asm-1", out)

    def test_low_disk_stops_before_the_sound(self):
        self.clip(1)
        code, out = self.go(ASSEMBLY_MIN_FREE_GB="100000000")
        self.assertEqual((code, self.here()), (1, []))
        self.assertIn("FAILED: low disk", out)

    def test_archive_trouble_is_never_no_clips(self):
        for where in ("nas:/no/such/folder", f"nas:{self.arc}"):           # missing, then empty
            code, out = self.go(ASSEMBLY_ARCHIVE=where)
            self.assertEqual(code, 1, out)
            self.assertIn("assembly copy: FAILED: ", out)
        os.rmdir(os.path.join(self.arc, "events"))                         # a kind that is gone
        self.clip(1)
        self.assertEqual(self.go()[0], 1)
        self.assertEqual(self.here(), [])

    def test_no_recorded_size_means_not_whole(self):
        # review: the archive drops a bad file's record before it fetches it again
        d = self.clip(1, sound=SOUND[:50])
        p = os.path.join(d, "media.json")
        with open(p) as f:
            m = json.load(f)
        del m["files"]["mp3"]
        self.put(p, json.dumps(m))
        code, out = self.go()
        self.assertEqual((code, self.here()), (0, []))
        self.assertIn("no sound yet: 1", out)

    def test_a_copy_that_is_not_the_archives_file_is_replaced(self):
        self.clip(1)
        self.go()
        to = os.path.join(self.copy, "sessions", "2027", "2027-01-06-x-c1", "audio.mp3")
        self.put(to, SOUND[:50])
        self.go()
        self.assertEqual(os.path.getsize(to), len(SOUND))

    def test_a_renamed_folder_does_not_hide_the_clip(self):
        d = self.clip(1, sound=None)
        self.go()
        os.rename(d, d.replace("-x-c1", "-y-c1"))                          # sorts after the old name
        self.put(os.path.join(d.replace("-x-c1", "-y-c1"), "audio.mp3"), SOUND)
        self.assertEqual(self.go()[0], 0)
        self.assertEqual(self.here(), ["asm-1"])
        self.assertEqual([c["id"] for c in assembly.clips([self.copy])], ["asm-1"])

    def test_a_renamed_folder_with_sound_leaves_the_queue(self):
        d = self.clip(1)
        self.clip(2)
        self.put(os.path.join(self.copy, "sessions/2025/2025-01-08-x-c9/media.json"), "{}")   # gone from the archive: stays
        self.go()
        os.rename(d, d.replace("-x-c1", "-y-c1"))
        self.clip(1, captions="yes")                                       # makes the old name again
        os.rename(d, d + ".old")
        for f in ("media.json", "captions.vtt"):
            shutil.copy(os.path.join(d + ".old", f), d.replace("-x-c1", "-y-c1"))
        shutil.rmtree(d + ".old")
        self.assertEqual(self.go()[0], 0)
        self.assertEqual([c["id"] for c in assembly.clips([self.copy])], ["asm-2"])      # captioned now
        self.assertEqual(len(os.listdir(os.path.join(self.copy, ".renamed"))), 1)
        self.assertTrue(os.path.exists(os.path.join(self.copy, "sessions/2025/2025-01-08-x-c9")))

    def test_clips_this_machine_never_takes_use_no_room(self):
        self.clip(1, hours=9)
        self.clip(2, date="2026-01-06")
        self.put(os.path.join(self.arc, "sessions/2027/2027-01-06-x-c1/media.json"), json.dumps({
            "kind": "sessions", "clip_id": "1", "date": "2027-01-06", "name": "x", "listed_duration": "09h 00m",
            "captions": "pending", "files": {"mp3": {"bytes": len(SOUND), "seconds": 32400}}}))
        self.go(MAX_HOURS="8", ASSEMBLY_FETCH_HOURS="8")
        self.assertEqual(self.here(), ["asm-2"])

    def test_same_rules_as_the_batch_for_what_is_finished(self):
        for n in (1, 2, 3):
            self.clip(n)
        out = os.path.join(self.home, "out")
        self.put(os.path.join(out, "asm-1.meta.json"), '{"cut sh')
        self.put(os.path.join(out, "asm-2.failed"), '{"attempts": 3}')
        self.put(os.path.join(out, "done", "asm-3"), "")
        self.put(os.path.join(out, "asm-3.asr.json"), "{}")                # done mark, no metadata
        self.go(MAX_ATTEMPTS="5")
        self.assertEqual(self.here(), ["asm-1", "asm-2", "asm-3"])

    def test_time_limit_leaves_the_rest_for_the_next_night(self):
        for n in (1, 2, 3):
            self.clip(n)
        real = af.Archive.audio

        def slow(a, path, to):
            real(a, path, to)
            a.ends = 0                                                     # the limit passes during this one
        with mock.patch.object(af.Archive, "audio", slow):
            code, out = self.go()
        self.assertEqual((code, len(self.here())), (0, 1))
        self.assertIn("left for later: 2", out)

    def test_an_archive_that_hangs_is_cut_off(self):
        self.clip(1)
        with mock.patch.object(af, "LISTER", "import time; time.sleep(30)"):
            t = time.monotonic()
            code, out = self.go(ASSEMBLY_FETCH_MINUTES="0.01")
        self.assertEqual(code, 1)
        self.assertLess(time.monotonic() - t, 10)
        self.assertIn("took longer", out)

    def test_settings_and_marker(self):
        for env in ({"ASSEMBLY_ARCHIVE": ""}, {"ASSEMBLY": ""}, {"SENATE_DIARIZE_HOME": ""}, {"ASSEMBLY": self.home}):
            code, out = self.go(**env)
            self.assertEqual(code, 2, env)
            self.assertIn("assembly copy: FAILED: ", out)

    def test_two_copies_do_not_run_at_once(self):
        self.clip(1)
        with open(os.path.join(self.copy, ".fetch.lock"), "a") as f:
            af.fcntl.flock(f, af.fcntl.LOCK_EX)
            self.assertEqual(self.go()[0], af.BUSY)

    def test_dry_run_copies_no_sound(self):
        self.clip(1)
        code, out = self.go("--dry-run")
        self.assertEqual((code, self.here()), (0, []))
        self.assertIn("sound copied: 1 (1.5 h)", out)
        self.assertIn("(dry run)", out)


@unittest.skipUnless(os.path.exists("/bin/zsh"), "needs /bin/zsh")
class Nightly(unittest.TestCase):
    """nightly.sh with stub steps: when the copy runs, and that the batch runs whatever it says."""
    def night(self, fetch_exit=0, **env):
        t = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(t.cleanup)
        diar, audio = os.path.join(t.name, "diar"), os.path.join(t.name, "audio")
        for d, role in ((diar, "pipeline"), (audio, "audio")):
            os.makedirs(d)
            with open(os.path.join(d, ".pipeline-folder"), "w") as f:
                f.write(role + "\n")
        for f in ("nightly.sh", "folders.sh"):
            shutil.copy(os.path.join(HERE, f), diar)
        order = os.path.join(t.name, "order")
        for f in ("discover.py", "download.py", "youtube_lock.py", "run_all.py", "assembly_fetch.py", "senators.py"):
            code = fetch_exit if f == "assembly_fetch.py" else 0
            with open(os.path.join(diar, f), "w") as fh:
                fh.write(f"import sys\nopen({order!r}, 'a').write({f!r} + chr(10))\nsys.exit({code})\n")
        with open(os.path.join(diar, "dictionary_pr.sh"), "w") as f:
            f.write("#!/bin/sh\necho 'dictionary: no new candidates'\n")
        os.chmod(os.path.join(diar, "dictionary_pr.sh"), 0o755)
        r = subprocess.run(sandbox(["/bin/zsh", "-f", os.path.join(diar, "nightly.sh")], t.name), capture_output=True, text=True, timeout=60,
                           env={"PATH": "/usr/bin:/bin", "HOME": t.name, "SENATE_DIARIZE_HOME": diar,
                                "SENATE_AUDIO_ROOT": audio, "PIPELINE_PYTHON": sys.executable, **env})
        for _ in range(100):                       # the batch runs in the background
            with open(os.path.join(diar, "nightly.log")) as f:
                text = f.read()
            if "batch: finished" in text:
                break
            time.sleep(0.1)
        with open(order) as f:
            return r.returncode, f.read().split(), text

    def test_copy_runs_before_the_batch(self):
        code, ran, _ = self.night(ASSEMBLY_ARCHIVE="nas:/x")
        self.assertEqual(code, 0)
        self.assertLess(ran.index("assembly_fetch.py"), ran.index("run_all.py"))
        self.assertLess(ran.index("senators.py"), ran.index("run_all.py"))

    def test_one_run_id_on_the_start_and_every_end_line(self):
        # the morning status matches end lines to their run by it; the text before it is as it was
        texts = [self.night(ASSEMBLY_ARCHIVE="nas:/x")[2], self.night(ASSEMBLY_ARCHIVE="nas:/x")[2]]
        ids = []
        for text in texts:
            found = {}
            for what in ("nightly start", "nightly: steps started", "download: finished",
                         "batch: finished (see the unresolved line in run_all.log)"):
                m = re.search(rf"^\S+ \S+ {re.escape(what)} \[run (\S+)\]$", text, re.M)
                self.assertTrue(m, (what, text))
                found[m[1]] = what
            self.assertEqual(len(found), 1, text)
            ids += found
        self.assertNotEqual(*ids)

    def test_not_set_up_means_no_copy(self):
        code, ran, _ = self.night()
        self.assertEqual(code, 0)
        self.assertNotIn("assembly_fetch.py", ran)

    def test_a_failed_copy_does_not_stop_the_batch(self):
        for exit_, want in ((1, 6), (2, 6), (10, 0), (137, 6)):
            code, ran, text = self.night(exit_, ASSEMBLY_ARCHIVE="nas:/x")
            self.assertEqual(code, want, exit_)
            self.assertIn("run_all.py", ran)
        self.assertIn("assembly copy: FAILED: exit 137", text)


if __name__ == "__main__":
    unittest.main()
