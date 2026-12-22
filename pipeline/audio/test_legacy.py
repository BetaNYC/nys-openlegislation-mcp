"""Old helpers that hard-coded a year (L1). Run: python3 pipeline/audio/test_legacy.py
Pinning tests ported from the 2026-12-22 review: legacy_glob, manual_year."""
import os
import re
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch
import asr


class Legacy(unittest.TestCase):
    def test_legacy_glob(self):
        src = open(os.path.join(HERE, "transcribe.sh")).read()
        self.assertIsNone(re.search(r"\b20\d\d/\*\.m4a", src), "transcribe.sh names fixed years")

    def test_manual_year(self):
        self.assertNotIn('else "2026"', open(os.path.join(HERE, "asr.py")).read())
        with Scratch() as s:
            s.add_video(2027, "vid27", "Senate Session 01/06/2027")
            with s.guard():
                self.assertEqual(asr.audio_path("vid27", None, s.audio), os.path.join(s.audio, "2027", "vid27.m4a"))
                with self.assertRaises(SystemExit):
                    asr.audio_path("nowhere", None, s.audio)
                self.assertEqual(asr.audio_path("x", "2028", s.audio), os.path.join(s.audio, "2028", "x.m4a"))

    def test_get_2025_needs_an_explicit_year_to_change(self):
        src = open(os.path.join(HERE, "get_2025.sh")).read()
        # every place the year appears goes through one setting
        self.assertNotIn("senate-audio/2025/", src)
        with Scratch() as s:
            r = subprocess.run(s.sandboxed(["/bin/zsh", "-f", os.path.join(HERE, "get_2025.sh")]), env=s.env(),
                               capture_output=True, text=True, timeout=20)
            self.assertNotEqual(r.returncode, 0)          # refuses to run without its settings
            self.assertEqual(s.calls("yt-dlp"), [])


if __name__ == "__main__":
    unittest.main()
