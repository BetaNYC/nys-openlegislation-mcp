"""The test kit's own guards. Run: python3 pipeline/audio/test_testkit.py"""
import os
import socket
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from testkit import NetworkBlocked, PathEscape, Scratch, tiny_audio


class Guards(unittest.TestCase):
    def setUp(self):
        self.s = Scratch()
        self.outside = tempfile.mkdtemp(prefix="audio-testkit-outside-")

    def tearDown(self):
        self.s.close()
        os.rmdir(self.outside)

    def test_write_outside_scratch_fails(self):
        with self.s.guard():
            with self.assertRaises(PathEscape):
                open(os.path.join(self.outside, "x"), "w")
            with self.assertRaises(PathEscape):
                os.mkdir(os.path.join(self.outside, "d"))
            open(os.path.join(self.s.root, "fine"), "w").close()      # inside is fine
        self.assertEqual(os.listdir(self.outside), [])

    def test_rename_out_of_scratch_fails(self):
        p = os.path.join(self.s.root, "a")
        open(p, "w").close()
        with self.s.guard():
            with self.assertRaises(PathEscape):
                os.replace(p, os.path.join(self.outside, "a"))

    def test_symlink_escape_is_resolved(self):
        link = os.path.join(self.s.root, "link")
        os.symlink(self.outside, link)
        with self.s.guard():
            with self.assertRaises(PathEscape):
                open(os.path.join(link, "x"), "w")

    def test_no_network(self):
        with self.s.guard():
            with self.assertRaises(NetworkBlocked):
                socket.create_connection(("127.0.0.1", 9))

    def test_real_network_tool_is_refused(self):
        with self.s.guard():
            with self.assertRaises(PathEscape):
                subprocess.run(["/usr/bin/ssh", "-V"], capture_output=True)
            r = subprocess.run(["ssh", "host", "true"], capture_output=True, text=True)   # the stub
        self.assertEqual(r.returncode, 255)
        self.assertEqual(self.s.calls("ssh")[0]["argv"], ["host", "true"])

    def test_env_has_no_credentials_and_a_frozen_clock(self):
        os.environ["FIXTURE_API_KEY"] = "x"
        try:
            e = self.s.env()
        finally:
            del os.environ["FIXTURE_API_KEY"]
        self.assertNotIn("FIXTURE_API_KEY", e)
        self.assertEqual(e["HOME"], self.s.home)
        self.assertTrue(e["PATH"].startswith(self.s.bin))
        self.assertIn("PIPELINE_FAKE_NOW", e)

    def test_check_calls_catches_outside_paths(self):
        with self.s.guard():
            subprocess.run(["rsync", "-a", "/etc/hosts", "dest:x/"], capture_output=True)
        with self.assertRaises(PathEscape):
            self.s.check_calls()

    def test_tiny_audio_is_a_wav(self):
        self.assertEqual(tiny_audio()[:4], b"RIFF")


if __name__ == "__main__":
    unittest.main()
