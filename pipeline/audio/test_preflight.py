"""preflight.py against fixture job files in a scratch folder (never a real machine's settings).
Run: python3 pipeline/audio/test_preflight.py
Ported setting checks from the 2026-12-22 review: batch_years, long_session (setting half),
nightly_installed, mirror_year, hearing_view."""
import contextlib
import io
import json
import os
import plistlib
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from testkit import Scratch
import preflight


class Preflight(unittest.TestCase):
    def setUp(self):
        self.s = Scratch(now="2027-01-07T09:00:00-05:00")
        self.jobs = os.path.join(self.s.root, "jobs")
        os.makedirs(self.jobs)
        self.mirror = os.path.join(self.s.root, "mirror")
        self.senators = os.path.join(self.s.diar, "work", "senators.json")
        with open(self.senators, "w") as f:
            json.dump([{"session": 2027, "id": k, "short": f"NAME{k}", "full": f"First Name{k}"} for k in range(60)], f)
        os.makedirs(os.path.join(self.mirror, "sessions", "2027"))
        self.s.year_dir(2026)
        self.s.year_dir(2027)
        nightly = os.path.join(self.s.diar, "nightly.sh")
        open(nightly, "w").write("#!/bin/zsh\n")
        self.folders = {"SENATE_AUDIO_ROOT": self.s.audio, "SENATE_DIARIZE_HOME": self.s.diar}
        self.job("transcribe", {"ASSEMBLY": self.mirror, **self.folders})
        self.job("archive", {})
        self.nightly = nightly
        self.job("nightly", {"ASSEMBLY": self.mirror, **self.folders}, args=["/bin/zsh", nightly], schedule=True)

    def tearDown(self):
        self.s.close()

    def job(self, name, env, args=None, schedule=False, abandon=True):
        d = {"Label": f"test.{name}", "ProgramArguments": args or ["python3", f"{name}.py"],
             "EnvironmentVariables": env}
        if schedule:
            d["StartCalendarInterval"] = {"Hour": 21, "Minute": 0}
            d["AbandonProcessGroup"] = abandon
        with open(os.path.join(self.jobs, f"{name}.plist"), "wb") as f:
            plistlib.dump(d, f)

    def go(self, *extra):
        buf = io.StringIO()
        with self.s.guard(), contextlib.redirect_stdout(buf):
            code = preflight.main(["--transcribe-job", os.path.join(self.jobs, "transcribe.plist"),
                                   "--jobs-dir", self.jobs, "--archive-job", os.path.join(self.jobs, "archive.plist"),
                                   "--audio-root", self.s.audio, *extra])
        lines = {l.split()[1].rstrip(":"): l.split()[0] for l in buf.getvalue().splitlines() if l[:4] in ("PASS", "FAIL")}
        return code, lines, buf.getvalue()

    def test_all_pass(self):
        code, lines, text = self.go()
        self.assertEqual(code, 0, text)
        self.assertEqual(set(lines), {"batch_years", "long_session", "nightly_installed", "mirror_year",
                                      "hearing_view", "fake_clock", "folders", "senators"})

    def test_folders(self):
        # review round 2: an old-style job that does not set the two folders (there is no default since
        # 2026-12-22), or sets one to a missing or empty folder, fails preflight clearly
        empty = os.path.join(self.s.root, "empty")
        os.makedirs(empty)
        cases = {"unset": {}, "missing": {**self.folders, "SENATE_AUDIO_ROOT": os.path.join(self.s.root, "nope")},
                 "empty": {**self.folders, "SENATE_DIARIZE_HOME": empty}}
        for why, env in cases.items():
            with self.subTest(why=why):
                self.job("nightly", {"ASSEMBLY": self.mirror, **env}, args=["/bin/zsh", self.nightly], schedule=True)
                code, lines, text = self.go()
                self.assertEqual((code, lines["folders"]), (1, "FAIL"), text)
                self.assertIn({"unset": "not set", "missing": "missing", "empty": ".pipeline-folder"}[why], text)
        # maintainer decision, 2026-12-22: a new, empty folder with its marker passes; a swapped one fails
        new_audio = os.path.join(self.s.root, "new-audio")
        os.makedirs(new_audio)
        open(os.path.join(new_audio, ".pipeline-folder"), "w").write("audio\n")
        self.job("nightly", {"ASSEMBLY": self.mirror, **self.folders, "SENATE_AUDIO_ROOT": new_audio},
                 args=["/bin/zsh", self.nightly], schedule=True)
        self.assertEqual(self.go()[1]["folders"], "PASS", self.go()[2])
        self.job("nightly", {"ASSEMBLY": self.mirror, "SENATE_AUDIO_ROOT": self.s.diar, "SENATE_DIARIZE_HOME": self.s.audio},
                 args=["/bin/zsh", self.nightly], schedule=True)
        code, lines, text = self.go()
        self.assertEqual(lines["folders"], "FAIL")
        self.assertIn("not 'audio'", text)
        self.job("nightly", {"ASSEMBLY": self.mirror, **self.folders}, args=["/bin/zsh", self.nightly], schedule=True)
        self.job("transcribe", {"ASSEMBLY": self.mirror})                  # the separate batch job too
        self.assertEqual(self.go()[1]["folders"], "FAIL")

    def test_batch_years(self):
        self.job("transcribe", {"YEARS": "2025", "ASSEMBLY": self.mirror})
        code, lines, _ = self.go()
        self.assertEqual((code, lines["batch_years"]), (1, "FAIL"))
        self.job("transcribe", {"SEND_TO": "host:out/", "ASSEMBLY": self.mirror})
        self.assertEqual(self.go()[1]["batch_years"], "FAIL")
        self.assertEqual(self.go("--role", "helper")[1]["batch_years"], "PASS")

    def test_a_helper_can_pass(self):
        # a helper has no nightly job (it never downloads from YouTube) and no archive job
        os.rename(os.path.join(self.jobs, "nightly.plist"), os.path.join(self.s.root, "nightly.plist.off"))
        self.job("transcribe", {**self.folders, "SEND_TO": "main:out/", "SHARED": self.s.root})
        code, lines, text = self.go("--role", "helper", "--archive-job", "")
        self.assertEqual(code, 0, text)
        self.assertEqual(self.go("--archive-job", "")[1]["nightly_installed"], "FAIL")       # the main machine
        self.assertEqual(self.go("--role", "helper", "--transcribe-job", "/no/such.plist")[1]["nightly_installed"], "FAIL")
        for gone in ("", os.path.join(self.s.root, "no-jobs")):       # nobody looked: no proof of "no nightly job"
            self.assertEqual(self.go("--role", "helper", "--jobs-dir", gone)[1]["nightly_installed"], "FAIL")
        os.rename(os.path.join(self.s.root, "nightly.plist.off"), os.path.join(self.jobs, "nightly.plist"))
        code, lines, text = self.go("--role", "helper")
        self.assertEqual((code, lines["nightly_installed"]), (1, "FAIL"), text)
        self.assertIn("never downloads from YouTube", text)

    def test_long_session(self):
        self.job("transcribe", {"MAX_HOURS": "4", "ASSEMBLY": self.mirror})
        self.assertEqual(self.go()[1]["long_session"], "FAIL")
        self.job("transcribe", {"MAX_HOURS": "4", "LONG_BACKLOG": "/shared/long.txt", "ASSEMBLY": self.mirror})
        self.assertEqual(self.go()[1]["long_session"], "PASS")
        # #246: a piece setting that is not a plain number sends a long video through one pass
        for bad in ({"PIECE_MINUTES": "nan"}, {"PIECE_MINUTES": "1e307"}, {"OVERLAP_SECONDS": "3600"}):
            self.job("transcribe", {"LONG_AUDIO": "pieces", "ASSEMBLY": self.mirror} | bad)
            self.assertEqual(self.go()[1]["long_session"], "FAIL", bad)
        # L7: with LONG_AUDIO=pieces the batch cuts long videos into pieces, so MAX_HOURS hides nothing
        self.job("transcribe", {"MAX_HOURS": "4", "LONG_AUDIO": "pieces", "ASSEMBLY": self.mirror})
        code, lines, text = self.go()
        self.assertEqual(lines["long_session"], "PASS", text)
        self.assertIn("pieces", text)
        self.job("transcribe", {"MAX_HOURS": "4", "LONG_AUDIO": "off", "ASSEMBLY": self.mirror})
        self.assertEqual(self.go()[1]["long_session"], "FAIL")

    def test_nightly_installed(self):
        os.rename(os.path.join(self.jobs, "nightly.plist"), os.path.join(self.s.root, "nightly.plist.off"))
        self.assertEqual(self.go()[1]["nightly_installed"], "FAIL")
        self.job("nightly", {}, args=["/bin/zsh", "/no/such/nightly.sh"], schedule=True)
        self.assertEqual(self.go()[1]["nightly_installed"], "FAIL")
        self.job("nightly", {"ASSEMBLY": self.mirror}, args=["/bin/zsh", self.nightly], schedule=True, abandon=False)
        self.assertEqual(self.go()[1]["nightly_installed"], "FAIL")   # launchd would stop the children

    def test_every_nightly_job_is_checked(self):
        # #247 item 19: only the first match was looked at
        env = {"ASSEMBLY": self.mirror, **self.folders}
        self.job("other", {**env, "YEARS": "2025"}, args=["/bin/zsh", self.nightly], schedule=True)
        code, lines, text = self.go()
        self.assertEqual((code, lines["nightly_installed"], lines["batch_years"]), (1, "FAIL", "FAIL"), text)
        self.assertIn("2 jobs run nightly.sh (nightly.plist, other.plist)", text)

    def test_another_programs_nightly_does_not_count(self):
        theirs = os.path.join(self.s.root, "other-program")
        os.makedirs(theirs)
        for name in ("nightly.sh", "their-nightly.sh"):
            open(os.path.join(theirs, name), "w").close()
            self.job("another", {"YEARS": "2025"}, args=["/bin/bash", os.path.join(theirs, name)])
            code, _, text = self.go()
            self.assertEqual(code, 0, text)
        # next to our own job that is gone, it does not stand in for it either
        self.job("another", {}, args=["/bin/bash", os.path.join(theirs, "nightly.sh")], schedule=True)
        os.rename(os.path.join(self.jobs, "nightly.plist"), os.path.join(self.s.root, "nightly.plist.off"))
        self.assertEqual(self.go()[1]["nightly_installed"], "FAIL")

    def test_mirror_year(self):
        os.rename(os.path.join(self.mirror, "sessions", "2027"), os.path.join(self.mirror, "sessions", "2025"))
        self.assertEqual(self.go()[1]["mirror_year"], "FAIL")
        os.rename(os.path.join(self.mirror, "sessions", "2025"), os.path.join(self.mirror, "sessions", "2026"))
        self.assertEqual(self.go()[1]["mirror_year"], "FAIL")       # Jan 7, 2027 needs sessions/2027
        open(os.path.join(self.mirror, "sessions", "2027"), "w").close()
        self.assertEqual(self.go()[1]["mirror_year"], "FAIL")       # a file is not the folder
        self.assertEqual(self.go("--assembly-mirror", os.path.join(self.s.root, "gone"))[1]["mirror_year"], "FAIL")

    def test_hearing_view(self):
        self.job("archive", {"VIEWS": "6"})
        self.assertEqual(self.go()[1]["hearing_view"], "FAIL")
        self.job("archive", {"VIEWS": "6,8,7"})
        self.assertEqual(self.go()[1]["hearing_view"], "PASS")

    def test_settings_the_nightly_job_really_uses(self):
        # review round 1, H8: nightly.sh starts the batch with the nightly job's own environment
        self.job("nightly", {"ASSEMBLY": self.mirror, "YEARS": "2025", "SEND_TO": "h:o/", "MAX_HOURS": "4",
                             "PIPELINE_FAKE_NOW": "2027-01-01T00:00:00"},
                 args=["/bin/zsh", self.nightly], schedule=True)
        lines = self.go()[1]
        for name in ("batch_years", "long_session", "fake_clock"):
            self.assertEqual(lines[name], "FAIL", name)

    def test_fake_clock(self):
        self.job("archive", {"PIPELINE_FAKE_NOW": "2027-01-01T00:00:00"})
        self.assertEqual(self.go()[1]["fake_clock"], "FAIL")

    def test_senators_of_this_session(self):
        with open(self.senators) as f:
            whole = f.read()
        for text in (whole.replace("2027", "2025"), json.dumps(json.loads(whole)[:1]), "[{"):
            with open(self.senators, "w") as f:
                f.write(text)
            self.assertEqual(self.go()[1]["senators"], "FAIL")
        os.remove(self.senators)
        self.assertEqual(self.go()[1]["senators"], "FAIL")

    def test_missing_inputs_fail_not_pass(self):
        buf = io.StringIO()
        with self.s.guard(), contextlib.redirect_stdout(buf):
            code = preflight.main(["--audio-root", self.s.audio])
        self.assertEqual(code, 1)
        self.assertNotIn("PASS batch_years", buf.getvalue())

    def test_no_machine_paths_built_in(self):
        src = open(preflight.__file__).read()
        for bad in ("/Users/", "/home/", "/Volumes/", "~/", "LaunchAgents/"):
            self.assertNotIn(bad, src)


if __name__ == "__main__":
    unittest.main()
