"""Tests for shared_state.py, with the shared folder as a local path. Run: python3 pipeline/audio/test_shared_state.py"""
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from shared_state import CLAIM_HOURS, Shared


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
        old = time.time() - (CLAIM_HOURS + 1) * 3600
        os.utime(os.path.join(self.shared, "claims", "asm-1"), (old, old))
        self.assertTrue(self.b.claim("asm-1"))

    def test_claim_on_a_done_video_is_refused_and_remembered(self):
        self.a.mark_done("asm-2")
        self.a.sync()
        self.assertFalse(self.b.claim("asm-2"))
        self.assertTrue(self.b.is_done("asm-2"))

    def test_unreachable_share_lets_work_go_on(self):
        with tempfile.TemporaryDirectory() as d:
            msgs = []
            s = Shared("no-such-host.invalid:/x", d, log=msgs.append, me="alpha")
            s.mark_done("v1")
            s.sync()
            self.assertTrue(s.claim("v2"))
            self.assertTrue(s.is_done("v1"))
            self.assertFalse(s.reachable)
            self.assertEqual(len(msgs), 1)   # said once, not on every call

    def test_no_share_means_local_only(self):
        with tempfile.TemporaryDirectory() as d:
            s = Shared("", d, log=lambda m: None)
            s.sync()
            self.assertTrue(s.claim("v1"))


if __name__ == "__main__":
    unittest.main()
