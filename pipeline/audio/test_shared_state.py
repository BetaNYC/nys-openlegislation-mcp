"""Tests for shared_state.py, with the shared folder as a local path. Run: python3 pipeline/audio/test_shared_state.py"""
import os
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
        old = time.time() - (CLAIM_HOURS + 1) * 3600
        os.utime(os.path.join(self.shared, "claims", vid), (old, old))

    def test_picking_a_claim_back_up_renews_it(self):
        self.assertTrue(self.a.claim("-old"))
        self.age("-old")
        self.assertTrue(self.a.claim("-old"))
        self.assertFalse(self.b.claim("-old"))

    def test_one_old_claim_and_many_takers(self):
        # an empty folder is what a machine stopped between mkdir and its file leaves (review round 1)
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

    def test_claims_of_an_older_version(self):
        # its file has no time in the name; two files are what its takeover left (the newer one owns it)
        d = os.path.join(self.shared, "claims", "v1")
        os.makedirs(d)
        for name, ago in (("alpha", 60), ("beta", 5)):
            open(os.path.join(d, name), "w").close()
            os.utime(os.path.join(d, name), (time.time() - ago,) * 2)
        self.assertFalse(self.a.claim("v1"))
        self.assertTrue(self.b.claim("v1"))
        # review round 1: a machine that still runs the older version goes on if its own bare file is there
        self.assertFalse(os.path.exists(os.path.join(d, "alpha")))

    def test_a_mkdir_that_says_yes_twice(self):
        # review round 1, seen on the Linux test machine: of seven machines two got the claim
        bin_ = os.path.join(self.t.name, "bin")
        os.makedirs(bin_)
        with open(os.path.join(bin_, "mkdir"), "w") as f:
            f.write('#!/bin/sh\n/bin/mkdir "$@" 2>/dev/null\nexit 0\n')
        os.chmod(os.path.join(bin_, "mkdir"), 0o755)
        path = os.environ["PATH"]
        os.environ["PATH"] = f"{bin_}:{path}"
        try:
            for vid in ("fresh", "empty"):
                if vid == "empty":
                    os.mkdir(os.path.join(self.shared, "claims", vid))
                    self.age(vid)
                self.assertEqual((self.a.claim(vid), self.b.claim(vid)), (True, False), vid)
        finally:
            os.environ["PATH"] = path

    def test_an_empty_claim_taken_over_and_dropped_again(self):
        # the taker stopped at the same spot: the folder can still be taken, once, a day later
        d = os.path.join(self.shared, "claims", "v2")
        os.makedirs(d)
        open(os.path.join(d, ".start0"), "w").close()
        self.assertFalse(self.a.claim("v2"))
        self.age("v2")
        self.assertTrue(self.a.claim("v2"))
        self.assertFalse(self.b.claim("v2"))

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
