"""Tests for assembly.py and caption_offset.py's pure parts. Run: python3 pipeline/audio/test_assembly.py"""
import json
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import assembly
from caption_offset import caption_words, matched_deltas, summarize


def clip(root, kind, year, name, clip_id, captions="yes", audio=True, date=None):
    d = os.path.join(root, kind, year, name)
    os.makedirs(d)
    json.dump({"kind": kind, "clip_id": str(clip_id), "date": date or f"{year}-03-01", "name": name,
               "listed_duration": "01h 30m", "captions": captions}, open(os.path.join(d, "media.json"), "w"))
    if audio:
        open(os.path.join(d, "audio.mp3"), "w").close()
    if captions == "yes":   # full captions: about 100 words a minute for the 90-minute clip
        open(os.path.join(d, "captions.vtt"), "w").write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "WORD " * 9000 + "\n")
    return d


class Clips(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.r = self.t.name
        clip(self.r, "sessions", "2025", "a-c1", 1, captions="pending")
        clip(self.r, "hearings", "2026", "b-c2", 2, captions="yes")
        clip(self.r, "events", "2024", "c-c3", 3, captions="pending")
        clip(self.r, "sessions", "2025", "d-c4", 4, captions="pending", audio=False)

    def tearDown(self):
        self.t.cleanup()

    def test_missing_only_by_default(self):
        ids = [c["id"] for c in assembly.clips([self.r])]
        self.assertEqual(sorted(ids), ["asm-1", "asm-3"])   # captioned and audio-less clips left out

    def test_all_and_years(self):
        ids = [c["id"] for c in assembly.clips([self.r], {"2025", "2026"}, "all")]
        self.assertEqual(sorted(ids), ["asm-1", "asm-2"])

    def test_fields(self):
        c = assembly.clips([self.r], {"2025"})[0]
        self.assertEqual((c["kind"], c["year"], c["hours"]), (0, "2025", 1.5))
        self.assertTrue(c["audio"].endswith("audio.mp3"))

    def test_two_roots_once(self):
        with tempfile.TemporaryDirectory() as r2:
            clip(r2, "sessions", "2025", "a-copy-c1", 1, captions="pending")
            ids = [c["id"] for c in assembly.clips([self.r, r2], {"2025"})]
            self.assertEqual(ids, ["asm-1"])

    def test_thin_captions_count_as_missing(self):
        d = clip(self.r, "sessions", "2026", "e-c5", 5, captions="yes")
        open(os.path.join(d, "captions.vtt"), "w").write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHELLO THERE\n")
        c = [c for c in assembly.clips([self.r], {"2026"}) if c["id"] == "asm-5"]
        self.assertEqual(c[0]["caption_status"], "thin")

    def test_ids_never_look_like_youtube(self):
        self.assertTrue(assembly.is_assembly("asm-8721"))
        self.assertFalse(assembly.is_assembly("-sx7WRHjqpo"))


class Captions(unittest.TestCase):
    VTT = """WEBVTT

00:00:10.000 --> 00:00:12.000
THE CLERK WILL

00:00:12.000 --> 00:00:11.500
READ.

00:00:13.000 --> 00:00:15.000
MR. SPEAKER, ON THE BILL.
"""

    def test_words_and_times(self):
        w = caption_words(self.VTT)
        self.assertEqual([x for _, x in w], ["the", "clerk", "will", "read", "mr", "speaker", "on", "the", "bill"])
        self.assertAlmostEqual(w[0][0], 10.0)
        self.assertAlmostEqual(w[3][0], 12.0)   # cue that ends before it starts still gets its start time

    def test_offset(self):
        caps = caption_words(self.VTT)
        heard = [(t - 3.0, w) for t, w in caps]   # captions 3 s behind the audio
        s = summarize(matched_deltas(caps, heard))
        self.assertEqual(s["offset_s"], 3.0)
        self.assertEqual(s["spread_s"], 0.0)

    def test_short_matches_ignored(self):
        caps = [(0, "the"), (1, "bill"), (2, "passes")]
        heard = [(50, "the"), (51, "bill"), (60, "fails")]
        self.assertEqual(matched_deltas(caps, heard), [])
        self.assertEqual(summarize([]), {"matched": 0})

    def test_a_media_json_that_is_not_an_object_is_skipped(self):
        # #207: a list there broke the scan, so one bad file stopped the batch and the morning's day check
        with tempfile.TemporaryDirectory() as root:
            for n, text in ((1, "[]"), (2, '{"clip_id": 2, "date": "2027-01-06", "kind": "sessions", "captions": "no"}')):
                d = os.path.join(root, "sessions", "2027", f"2027-01-06-x-c{n}")
                os.makedirs(d)
                for name, data in (("media.json", text), ("audio.mp3", "x")):
                    with open(os.path.join(d, name), "w") as f:
                        f.write(data)
            self.assertEqual([c["id"] for c in assembly.clips([root])], ["asm-2"])


if __name__ == "__main__":
    unittest.main()
