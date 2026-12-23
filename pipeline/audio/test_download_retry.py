"""download_retry_v2.sh: YouTube sign-in only from COOKIES, never a default cookie file."""
import os, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))


class Cookies(unittest.TestCase):
    def run_script(self, **extra):
        t = tempfile.mkdtemp()
        home = os.path.join(t, "home"); os.makedirs(home)
        root = os.path.join(t, "audio"); os.makedirs(os.path.join(root, "2030"))
        open(os.path.join(root, "2030", "urls.txt"), "w").write("https://www.youtube.com/watch?v=abc\n")
        args = os.path.join(t, "args.txt")
        fake = os.path.join(t, "yt-dlp")
        # A fake yt-dlp: records its arguments and marks the video done.
        open(fake, "w").write(f'#!/bin/sh\necho "$@" >> {args}\necho "youtube abc" >> done.txt\n')
        os.chmod(fake, 0o755)
        env = {"HOME": home, "PATH": "/usr/bin:/bin", "YEAR": "2030", "YTDLP": fake,
               "SENATE_AUDIO_ROOT": root, "SENATE_DIARIZE_HOME": os.path.join(t, "pipe"),
               **extra}
        # sleep is stubbed so the 5-10 minute gap takes no time
        stub = os.path.join(t, "bin"); os.makedirs(stub)
        open(os.path.join(stub, "sleep"), "w").write("#!/bin/sh\nexit 0\n"); os.chmod(os.path.join(stub, "sleep"), 0o755)
        env["PATH"] = stub + ":" + env["PATH"]
        r = subprocess.run(["/bin/zsh", os.path.join(HERE, "download_retry_v2.sh")], env=env,
                           capture_output=True, text=True, timeout=60)
        return r, open(args).read(), t

    def test_unset_means_no_sign_in_and_says_so(self):
        r, args, t = self.run_script()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("COOKIES not set: downloading without sign-in", r.stdout)
        self.assertNotIn("--cookies", args)
        self.assertIn("2030 list finished", r.stdout)

    def test_set_uses_that_file(self):
        t = tempfile.mkdtemp(); ck = os.path.join(t, "c.txt"); open(ck, "w").write("#\n")
        r, args, _ = self.run_script(COOKIES=ck)
        self.assertIn(f"--cookies {ck}", args)
        self.assertNotIn("without sign-in", r.stdout)

    def test_no_default_cookie_path_in_script(self):
        # generic shapes, never a literal file name: any cookie-file path, or any default for COOKIES
        import re
        shapes = [re.compile(r"[\w./~-]*cookie[\w.-]*\.(?:txt|json|sqlite)\b", re.I),
                  re.compile(r"\$\{COOKIES:-[^}]"),
                  re.compile(r"""environ\.get\(\s*["']COOKIES["']\s*,\s*["'][^"']""")]
        for f in ("download_retry_v2.sh", "nightly.sh"):
            src = open(os.path.join(HERE, f)).read()
            for rx in shapes:
                self.assertIsNone(rx.search(src), f"{f}: {rx.pattern}")
        for bad in ('COOKIES=${COOKIES:-$HOME/x/c.txt}', 'os.environ.get("COOKIES", "/a/b")', "~/cfg/jar.cookie.json"):
            self.assertTrue(any(rx.search(bad) for rx in shapes), bad)


if __name__ == "__main__":
    unittest.main()
