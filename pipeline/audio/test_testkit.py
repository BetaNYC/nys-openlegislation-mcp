"""The test kit's own guards. Run: python3 pipeline/audio/test_testkit.py"""
import os
import socket
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import testkit
from testkit import NO_SANDBOX, SANDBOXED, NetworkBlocked, PathEscape, Scratch, tiny_audio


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

    def test_links_are_checked_at_both_ends(self):
        # #247 item 17: a link out of scratch was checked only where it came from
        a = os.path.join(self.s.root, "a")
        open(a, "w").close()
        out = os.path.join(self.outside, "x")
        with self.s.guard():
            for call in (lambda: os.symlink(a, out), lambda: os.link(a, out), lambda: os.symlink(self.outside, a + "2")):
                with self.assertRaises(PathEscape):
                    call()
            os.symlink("a", os.path.join(self.s.root, "fine"))
        self.assertEqual(os.listdir(self.outside), [])

    def test_a_path_relative_to_an_open_folder(self):
        os.mkdir(os.path.join(self.s.root, "d"))
        open(os.path.join(self.s.root, "a"), "w").close()
        outside, inside = os.open(self.outside, os.O_RDONLY), os.open(self.s.root, os.O_RDONLY)
        try:
            with self.s.guard():
                for call in (lambda: os.mkdir("x", dir_fd=outside), lambda: os.symlink("a", "x", dir_fd=outside),
                             lambda: os.link("a", "x", src_dir_fd=inside, dst_dir_fd=outside),
                             lambda: os.rename("a", "x", src_dir_fd=inside, dst_dir_fd=outside)):
                    with self.assertRaises(PathEscape):
                        call()
                os.rename("a", "b", src_dir_fd=inside, dst_dir_fd=inside)
        finally:
            os.close(outside)
            os.close(inside)
        self.assertEqual(os.listdir(self.outside), [])

    def test_no_sandbox_means_skipped_never_run_open(self):
        # #247 item 9
        real, testkit.SANDBOXED = testkit.SANDBOXED, False
        try:
            with self.assertRaises(unittest.SkipTest) as e:
                self.s.sandboxed(["/bin/sh", "-c", "true"])
        finally:
            testkit.SANDBOXED = real
        self.assertIn("macOS", str(e.exception))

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

    @unittest.skipUnless(SANDBOXED, NO_SANDBOX)
    def test_sandboxed_child_cannot_escape(self):
        # review round 1, H7: the guard must hold for the real wrappers' child processes too
        target = os.path.join(self.outside, "escaped")
        r = subprocess.run(self.s.sandboxed(["/bin/zsh", "-f", "-c", f"echo x > {target}"]), env=self.s.env(),
                           capture_output=True, text=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(target))
        r = subprocess.run(self.s.sandboxed([sys.executable, "-B", "-c",
                                             "import socket; socket.create_connection(('127.0.0.1', 9), timeout=2)"]),
                           env=self.s.env(), capture_output=True, text=True)
        self.assertIn("PermissionError", r.stderr)

    @unittest.skipUnless(SANDBOXED, NO_SANDBOX)
    def test_real_wrapper_pointed_outside_cannot_write_there(self):
        # nightly.sh configured (wrongly) with a folder outside scratch writes nothing there
        here = os.path.dirname(os.path.abspath(__file__))
        env = self.s.env(SENATE_DIARIZE_HOME=self.outside, SENATE_AUDIO_ROOT=self.s.audio)
        subprocess.run(self.s.sandboxed(["/bin/zsh", "-f", os.path.join(here, "nightly.sh")]), env=env,
                       capture_output=True, text=True, timeout=60)
        self.assertEqual(os.listdir(self.outside), [])

    def test_tiny_audio_is_a_wav(self):
        self.assertEqual(tiny_audio()[:4], b"RIFF")



class StubImport(unittest.TestCase):
    def test_importing_the_stub_without_env_does_nothing(self):
        """Plain `python3 -m unittest discover` imports every module; the stub must not run then."""
        env = {k: v for k, v in os.environ.items() if k not in ("STUB_CALLS", "STUB_SCENARIO")}
        r = subprocess.run([sys.executable, "-c", "import testkit_stub"], cwd=os.path.dirname(os.path.abspath(__file__)),
                           env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

if __name__ == "__main__":
    unittest.main()
