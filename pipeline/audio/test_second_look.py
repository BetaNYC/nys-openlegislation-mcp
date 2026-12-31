"""second_look.sh: waits for the evening's run to end, then starts the nightly job again. launchctl is
a stand-in that writes down what it was asked."""
import fcntl, json, os, subprocess, sys, tempfile, time, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
LABEL = "org.example.audio-nightly"


class SecondLook(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.t = os.path.realpath(t.name)
        self.home, self.calls = os.path.join(self.t, "pipe"), os.path.join(self.t, "calls")
        os.makedirs(self.home)
        self.write("pipe/.pipeline-folder", "pipeline\n")
        self.log = self.write("pipe/nightly.log", "2027-01-06 18:30:00 nightly start [run a]\n")
        self.stub(f'echo "2027-01-06 23:00:00 nightly start [run b]" >> "{self.log}"')

    def write(self, name, text):
        p = os.path.join(self.t, name)
        with open(p, "w") as f:
            f.write(text)
        return p

    def stub(self, then):
        os.chmod(self.write("launchctl", f'#!/bin/sh\necho "$@" >> "{self.calls}"\n{then}\n'), 0o755)

    def evening(self, seconds):
        """A nightly.sh whose background step goes on after it exits, as its batch does."""
        self.write("pipe/nightly.sh", f"( sleep {seconds}; : ) &!\n")
        subprocess.run(["/bin/zsh", os.path.join(self.home, "nightly.sh")], check=True)

    def look(self, **env):
        r = subprocess.run(["/bin/zsh", os.path.join(HERE, "second_look.sh"), LABEL], capture_output=True, text=True, timeout=30,
                           env={"PATH": self.t + ":" + os.environ["PATH"], "HOME": self.t, "SENATE_DIARIZE_HOME": self.home,
                                "POLL_SECONDS": "0.1", "GAP_SECONDS": "0", "START_TRIES": "2",
                                "PIPELINE_PYTHON": sys.executable, "HOURS": " ".join(f"{h:02}" for h in range(24)), **env})
        try:
            with open(os.path.join(self.home, "second-look.json")) as f:
                rec = json.load(f)
        except FileNotFoundError:
            rec = None
        started = open(self.calls).read().splitlines() if os.path.exists(self.calls) else []
        return r.returncode, rec, started

    def test_nothing_running_starts_the_job_at_once(self):
        code, rec, started = self.look(GAP_SECONDS="60")          # no wait, so no gap either
        self.assertEqual((code, rec["result"], started), (0, "ok", [f"kickstart gui/{os.getuid()}/{LABEL}"]))

    def test_it_waits_for_the_batch_that_outlives_nightly_sh(self):
        self.evening(2)
        began = time.monotonic()
        code, rec, started = self.look()
        self.assertGreater(time.monotonic() - began, 1)
        self.assertEqual((code, rec["result"], len(started)), (0, "ok", 1))

    def test_it_gives_up_and_says_so(self):
        self.evening(3)
        code, rec, started = self.look(MAX_WAIT_MINUTES="0")
        self.assertEqual((code, rec["result"], started), (0, "warn", []))

    def test_a_job_that_cannot_start_is_a_failure(self):
        self.stub("exit 113")
        code, rec, _ = self.look()
        self.assertEqual((code, rec["result"], rec["exit"]), (1, "failed", 1))

    def test_a_start_with_no_new_run_in_the_log_is_a_failure(self):
        self.stub("exit 0")                                       # nightly.sh stopped before its first line
        code, rec, started = self.look()
        self.assertEqual((code, rec["result"], len(started)), (1, "failed", 1))
        self.assertIn("no new run", rec["note"])

    def test_a_batch_started_some_other_way_is_waited_for(self):
        with open(os.path.join(self.home, "run_all.lock"), "a") as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            self.assertEqual(self.look(MAX_WAIT_MINUTES="0")[1]["result"], "warn")

    def test_a_person_who_stopped_the_batch_is_not_overruled(self):
        batch = lambda last: self.write("pipe/run_all.log", f"2027-01-05 23:00:00 stopped (STOP file)\n2027-01-06 21:00:00 {last}\n2027-01-06 21:00:01 unresolved: 0\n")
        batch("all done")
        self.assertEqual(self.look()[1]["result"], "ok")
        batch("stopped (STOP file)")
        self.assertEqual((self.look()[1]["result"], len(self.look()[2])), ("warn", 1))
        batch("queue empty; 1 failed or unsent, to be tried again at the next run")      # an older STOP is over
        self.assertEqual(self.look()[1]["result"], "ok")
        batch("all done")
        self.write("pipe/STOP", "")
        self.assertEqual(self.look()[1]["result"], "warn")

    def test_a_late_wake_up_does_not_start_it(self):
        _, rec, started = self.look(HOURS="none")
        self.assertEqual((rec["result"], started), ("warn", []))
        self.assertRegex(rec["finished"], r"[+-]\d\d:\d\d$")          # with its zone: the fall night has two 01:30s

    def test_a_trailing_slash(self):
        self.evening(3)
        self.assertEqual(self.look(MAX_WAIT_MINUTES="0", SENATE_DIARIZE_HOME=self.home + "/")[1]["result"], "warn")

    def test_no_log_yet_is_not_a_new_run(self):
        os.remove(self.log)
        self.stub(f'echo "2027-01-06 23:00:00 nightly: FAIL a folder is missing; nothing run" >> "{self.log}"')
        self.assertEqual(self.look()[1]["result"], "failed")

    def test_a_folder_name_with_signs_in_it(self):
        home = os.path.join(self.t, "pipe (main)+audio")
        os.rename(self.home, home)
        self.home, self.log = home, os.path.join(home, "nightly.log")
        subprocess.run(["/bin/zsh", "-c", 'print -r -- "( sleep 3; : ) &!" > "$0/nightly.sh"', home], check=True)
        subprocess.run(["/bin/zsh", os.path.join(home, "nightly.sh")], check=True)
        self.assertEqual(self.look(MAX_WAIT_MINUTES="0")[1]["result"], "warn")

    def test_no_folder_no_run(self):
        code, rec, started = self.look(SENATE_DIARIZE_HOME=os.path.join(self.t, "nope"))
        self.assertEqual((code, rec, started), (2, None, []))


if __name__ == "__main__":
    unittest.main()
