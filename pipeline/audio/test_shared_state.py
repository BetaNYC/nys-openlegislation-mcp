"""Tests for shared_state.py, with the shared folder as a local path. Run: python3 pipeline/audio/test_shared_state.py"""
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shared_state import CLAIM_HOURS, Shared
from testkit import Scratch


class SharedList(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        r = self.t.name
        self.shared = os.path.join(r, "nas")
        self.a = Shared(self.shared, os.path.join(r, "a-done"), log=lambda m: None, me="alpha")
        self.b = Shared(self.shared, os.path.join(r, "b-done"), log=lambda m: None, me="beta")
        self.a.sync()

    def tearDown(self):
        self.t.cleanup()

    def test_done_travels_between_machines(self):
        self.a.mark_done("-sx7WRHjqpo")   # ids can start with "-"
        self.a.sync()
        self.assertFalse(self.b.is_done("-sx7WRHjqpo"))
        self.b.sync()
        self.assertTrue(self.b.is_done("-sx7WRHjqpo"))

    def test_only_one_machine_gets_a_claim(self):
        self.assertTrue(self.a.claim("asm-9500"))
        self.assertFalse(self.b.claim("asm-9500"))

    def test_a_restarted_machine_keeps_its_own_claim(self):
        self.assertTrue(self.a.claim("-abc"))
        self.assertTrue(self.a.claim("-abc"))
        self.assertFalse(self.b.claim("-abc"))

    def test_old_claim_can_be_taken_over(self):
        self.assertTrue(self.a.claim("asm-1"))
        self.age("asm-1")
        self.assertTrue(self.b.claim("asm-1"))
        # #247 item 7: the old owner's file stayed, so it took the video back up as its own
        self.assertFalse(self.a.claim("asm-1"))
        self.assertTrue(self.b.claim("asm-1"))

    def age(self, vid):
        old, d = time.time() - (CLAIM_HOURS + 1) * 3600, os.path.join(self.shared, "claims", vid)
        for p in [*(os.path.join(d, f) for f in os.listdir(d)), d]:
            os.utime(p, (old, old))

    def test_picking_a_claim_back_up_renews_it(self):
        self.assertTrue(self.a.claim("-old"))
        self.age("-old")
        self.assertTrue(self.a.claim("-old"))
        self.assertFalse(self.b.claim("-old"))

    def test_one_old_claim_and_many_takers(self):
        # an empty folder is what a machine stopped between mkdir and its file leaves
        for n in range(20):
            vid = f"race{n}"
            if n % 2:
                self.assertTrue(self.a.claim(vid))
            else:
                os.mkdir(os.path.join(self.shared, "claims", vid))
            self.age(vid)
            got = []
            crowd = [Shared(self.shared, os.path.join(self.t.name, f"d{i}"), log=lambda m: None, me=f"m{i}") for i in range(6)]
            ts = [threading.Thread(target=lambda s=s: got.append(s.claim(vid))) for s in [*crowd, self.a]]
            for t in ts:
                t.start()
            for t in ts:
                t.join()
            self.assertEqual(got.count(True), 1, got)

    def folder(self, vid, *files, old=True):
        """A claim folder as something left it: files are (name, text)."""
        d = os.path.join(self.shared, "claims", vid)
        os.makedirs(d)
        for name, text in files:
            with open(os.path.join(d, name), "w") as f:
                f.write(text)
        if old:
            self.age(vid)

    def test_what_an_older_version_left(self):
        self.folder("one", ("alpha", ""), old=False)
        self.assertEqual((self.b.claim("one"), self.a.claim("one")), (False, True))      # its own, picked back up
        self.folder("two", ("alpha", ""), ("beta", ""), old=False)
        self.assertEqual((self.a.claim("two"), self.b.claim("two")), (False, False))     # nobody can tell whose
        self.age("two")
        self.assertEqual((self.b.claim("two"), self.a.claim("two")), (True, False))

    def test_a_taker_paused_anywhere_never_makes_two_owners(self):
        """One taker is stopped after each outside command of its script in turn (and again before its last
        step), the other runs to its end, and the first goes on. Review round 2: with two old owner files of
        the same age, both got the claim."""
        bin_ = os.path.join(self.t.name, "bin")
        os.makedirs(bin_)
        for tool in ("ls", "sed", "sort", "tail", "cat", "find", "mkdir", "mv", "date", "grep", "head", "touch"):
            with open(os.path.join(bin_, tool), "w") as f:       # run the real one, take a number, pause at $PAUSE
                f.write(f"""#!/bin/sh
PATH=/usr/bin:/bin; {tool} "$@"; code=$?
n=1; until mkdir "$COUNT.$n" 2>/dev/null; do n=$((n + 1)); done     # commands in one pipe end together
if [ "$n" -eq "$PAUSE" ]; then : > "$COUNT.paused"; while [ ! -e "$COUNT.go" ]; do sleep 0.01; done; fi
exit $code
""")
            os.chmod(os.path.join(bin_, tool), 0o755)

        class Paused(Shared):
            def _sh(self, script, stdin=""):
                r = subprocess.run(["sh", "-c", script], capture_output=True, text=True, env=self.env, timeout=30)
                return None if r.returncode else r.stdout
        states = {"nothing": None, "empty": [], "empty, fresh": [], "one old": [("own.1", "gone\n")],
                  "cut short": [("own.1", "")], "zed's, old": [("own.1", "zed\n")],
                  "older version": [("gone", "")], "older version, zed's": [("zed", "")],
                  "older version, two of one age": [("gone", ""), ("other", "")],
                  "older version, two, one zed's": [("zed", ""), ("gone", "")],
                  "older version, two, both takers'": [("beta", ""), ("zed", "")],
                  # the one that gave two owners: the first renamed "another", the second then found its own
                  "older version, two, one the second's": [("another", ""), ("beta", "")]}
        n = 0
        for state, files in states.items():
            step, paused = 0, True
            while paused:
                step, n = step + 1, n + 1
                vid, count = f"v{n}", os.path.join(self.t.name, f"count{n}")
                if files is not None:
                    self.folder(vid, *files, old="fresh" not in state)
                first = Paused(self.shared, os.path.join(self.t.name, "p-done"), log=lambda m: None, me="zed")
                first.env = {**os.environ, "PATH": f"{bin_}:/usr/bin:/bin", "COUNT": count, "PAUSE": str(step)}
                got = []
                t = threading.Thread(target=lambda: got.append(first.claim(vid)))
                t.start()
                while t.is_alive() and not os.path.exists(count + ".paused"):
                    time.sleep(0.005)
                paused = os.path.exists(count + ".paused")
                second = self.b.claim(vid)
                open(count + ".go", "w").close()
                t.join()
                self.assertEqual([*got, second].count(True), 1, f"{state}, first taker paused after command {step}")
            self.assertGreater(step, 2, state)            # it really was paused, more than once

    def test_a_folder_nothing_can_be_written_in_is_no_ones_claim(self):
        # not "busy": then no machine would ever work, and the night would look clean
        self.folder("ro", old=False)
        d = os.path.join(self.shared, "claims", "ro")
        os.chmod(d, 0o555)
        try:
            self.assertTrue(self.a.claim("ro"))
            self.assertFalse(self.a.reachable)
        finally:
            os.chmod(d, 0o755)

    def test_repair_is_claimed_once_though_marked_done(self):
        self.a.mark_done("asm-3")
        self.a.sync()
        self.assertFalse(self.a.claim("asm-3"))
        self.assertTrue(self.a.claim("asm-3", repair=True))
        self.assertFalse(self.b.claim("asm-3", repair=True))

    def test_claim_on_a_done_video_is_refused_and_remembered(self):
        self.a.mark_done("asm-2")
        self.a.sync()
        self.assertFalse(self.b.claim("asm-2"))
        self.assertTrue(self.b.is_done("asm-2"))

    def test_unreachable_share_lets_work_go_on(self):
        with Scratch() as scratch, scratch.guard():        # ssh is the stub: a test never runs the real one
            d = os.path.join(scratch.root, "done")
            msgs = []
            s = Shared("no-such-host.invalid:/x", d, log=msgs.append, me="alpha")
            s.mark_done("v1")
            s.sync()
            self.assertTrue(s.claim("v2"))
            self.assertTrue(s.is_done("v1"))
            self.assertFalse(s.reachable)
            self.assertEqual(len(msgs), 1)   # said once, not on every call
            self.assertEqual(len(scratch.calls("ssh")), 2)

    def test_no_share_means_local_only(self):
        with tempfile.TemporaryDirectory() as d:
            s = Shared("", d, log=lambda m: None)
            s.sync()
            self.assertTrue(s.claim("v1"))


if __name__ == "__main__":
    unittest.main()
