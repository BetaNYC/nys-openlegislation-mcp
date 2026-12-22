"""YouTube sign-in only from COOKIES, never a default cookie file (download_retry_v2.sh runs
download.py). Unset: no sign-in, and the log says so."""
import os, subprocess, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch


class Cookies(unittest.TestCase):
    def setUp(self):
        self.s = Scratch()
        with open(os.path.join(self.s.year_dir(2027), "urls.txt"), "w") as f:
            f.write("https://www.youtube.com/watch?v=abc\n")

    def tearDown(self):
        self.s.close()

    def run_sh(self, **env):
        r = subprocess.run(self.s.sandboxed(["/bin/zsh", "-f", os.path.join(HERE, "download_retry_v2.sh")]),
                           env=self.s.env(PIPELINE_PYTHON=sys.executable, YEAR="2027", **env),
                           capture_output=True, text=True, timeout=60, cwd=self.s.root)
        self.s.check_calls()
        return r

    def test_unset_means_no_sign_in_and_says_so(self):
        r = self.run_sh()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("COOKIES not set: downloading without sign-in", r.stdout)
        self.assertTrue(all("--cookies" not in c["argv"] for c in self.s.calls("yt-dlp")))

    def test_set_uses_that_file(self):
        ck = os.path.join(self.s.root, "c.txt")
        open(ck, "w").write("#\n")
        r = self.run_sh(COOKIES=ck)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertNotIn("without sign-in", r.stdout)
        self.assertIn(ck, self.s.calls("yt-dlp")[0]["argv"])

    def test_no_default_cookie_path_in_scripts(self):
        # generic shapes, never a literal file name: any cookie-file path, or any default for COOKIES
        import re
        shapes = [re.compile(r"[\w./~-]*cookie[\w.-]*\.(?:txt|json|sqlite)\b", re.I),
                  re.compile(r"\$\{COOKIES:-[^}]"),
                  re.compile(r"""environ\.get\(\s*["']COOKIES["']\s*,\s*["'][^"']""")]
        for f in ("download_retry_v2.sh", "download.py", "nightly.sh"):
            src = open(os.path.join(HERE, f)).read()
            for rx in shapes:
                self.assertIsNone(rx.search(src), f"{f}: {rx.pattern}")
        # the guard itself catches the shapes it is meant to
        for bad in ('COOKIES=${COOKIES:-$HOME/x/c.txt}', 'os.environ.get("COOKIES", "/a/b")', "~/cfg/jar.cookie.json"):
            self.assertTrue(any(rx.search(bad) for rx in shapes), bad)


if __name__ == "__main__":
    unittest.main()
