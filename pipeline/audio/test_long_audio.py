"""Tests for long videos in pieces (pieces.py, asr.py, embed_sentences.py, the run_all.py queue).
Models are stubbed: a fake mlx_whisper reads the test audio, in which every sample of second k holds
the number k, and "hears" one word per second, the word being k. So a joined machine transcript is
right only if every second's word comes back once, in order, at its absolute time.
Run: python3 pipeline/audio/test_long_audio.py"""
import importlib.util
import json
import math
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import wave

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import pieces

FAKE_WHISPER = r'''
import json, os, struct, wave
def transcribe(path, **kw):
    log = os.environ["FAKE_LOG"]
    calls = len(open(log).read().splitlines()) if os.path.exists(log) else 0
    with open(log, "a") as f:
        f.write(path + "\n")
    if os.environ.get("FAKE_FAIL_AT") and calls + 1 == int(os.environ["FAKE_FAIL_AT"]):
        raise RuntimeError("fixture failure")
    words = []
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        j = 0
        while True:
            block = w.readframes(sr)
            if len(block) < 2 * sr:
                break
            k = struct.unpack("<h", block[:2])[0]
            words.append({"start": j + 0.2, "end": j + 0.8, "word": " " + str(k), "probability": 0.9})
            j += 1
    return {"segments": [{"words": words}]}
'''


FAKE_MLX = r'''
import os
def _log(m):
    with open(os.environ["MLX_LOG"], "a") as f:
        f.write(m + "\n")
def set_cache_limit(n):
    _log(f"set_cache_limit {n}")
    return 0
def clear_cache():
    _log("clear_cache")
'''


def numbered_wav(path, seconds, sr=16000):
    """Mono 16-bit audio; every sample in second k is k."""
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        for k in range(seconds):
            w.writeframes(struct.pack("<h", k) * sr)


def queue_fn(env):
    """run_all.py's queue() on a scratch machine (the long_session pinning test, with fixtures in
    place of a machine's settings): a 10-minute session "a" and a five-hour session "b"."""
    from testkit import Scratch
    import run_all
    import shared_state
    with Scratch() as s:
        s.add_video(2027, "a", "Senate Session 01/06/2027", hours=600 / 3600)
        s.add_video(2027, "b", "Senate Session 01/07/2027", hours=5)
        with s.guard():
            os.environ.update(env)              # pieces.enabled() reads LONG_AUDIO from the environment
            run_all.configure(s.env(**env))
            run_all.log = lambda m: None
            run_all.ASM.clear()
            run_all.SH = shared_state.Shared("", os.path.join(s.diar, "out", "done"), run_all.log, me="test")
            ids = [x[3] for x in run_all.queue()]
            over = set(run_all.OVER_CAP)
        return ids, over


class LongSession(unittest.TestCase):
    def test_long_session(self):
        """A five-hour video on a machine with MAX_HOURS=4 is queued once long audio is cut into pieces."""
        ids, over = queue_fn({"MAX_HOURS": "4", "LONG_AUDIO": "pieces"})
        self.assertIn("b", ids)
        self.assertEqual(over, set())                 # nothing reported over the cap

    def test_cap_stays_default(self):
        """Until the cut path passes end to end on a real long video, MAX_HOURS still skips by default."""
        q, over = queue_fn({"MAX_HOURS": "4", "LONG_AUDIO": "off"})
        self.assertIn("a", q)
        self.assertNotIn("b", q)
        self.assertEqual(over, {"b"})                 # and listed for a machine that can take it

    def test_no_cap_no_change(self):
        self.assertIn("b", queue_fn({"MAX_HOURS": "0", "LONG_AUDIO": "off"})[0])


class Plan(unittest.TestCase):
    def test_covers_everything_once(self):
        total = 10 * 3600
        pp = pieces.plan(total, 1800, 30)
        self.assertEqual(len(pp), 20)
        self.assertEqual(pp[0]["keep_from"], 0)
        self.assertEqual(pp[-1]["keep_to"], total)
        for a, b in zip(pp, pp[1:]):
            self.assertEqual(a["keep_to"], b["keep_from"])            # own stretches touch, never overlap
            self.assertAlmostEqual(a["end"] - b["start"], 30)         # audio overlaps by OVERLAP_SECONDS
        self.assertTrue(all(p["end"] - p["start"] <= 1830 for p in pp))

    def test_short_tail_joins_previous(self):
        pp = pieces.plan(3600 + 20, 1800, 30)
        self.assertEqual(len(pp), 2)
        self.assertEqual(pp[-1]["keep_to"], 3620)

    def test_bad_settings(self):
        with self.assertRaises(ValueError):
            pieces.plan(100, 30, 30)

    def test_need_pieces_only_when_enabled(self):
        os.environ["LONG_AUDIO"] = "off"
        self.assertFalse(pieces.need_pieces(10 * 3600, 1800, 30))
        os.environ["LONG_AUDIO"] = "pieces"
        self.assertTrue(pieces.need_pieces(10 * 3600, 1800, 30))
        self.assertFalse(pieces.need_pieces(1800, 1800, 30))
        os.environ.pop("LONG_AUDIO")


class Merge(unittest.TestCase):
    def test_same_word_both_sides_of_cut_kept_once(self):
        pp = pieces.plan(200, 100, 20)
        # the cut is at 100 s. Piece 0 hears "budget" ending just before; piece 1 hears it just after.
        a = [{"s": 98.0, "e": 99.0, "w": "the"}, {"s": 99.5, "e": 100.3, "w": "budget"}]
        b = [{"s": 100.0 - 90, "e": 100.8 - 90, "w": "budget,"}, {"s": 101.0 - 90, "e": 101.5 - 90, "w": "is"}]
        words = pieces.merge(pp, [a, b])
        self.assertEqual([w["w"] for w in words], ["the", "budget", "is"])
        self.assertEqual(words[-1]["s"], 101.0)


    def test_real_repeats_at_a_cut_are_kept(self):
        # #177 review (Lane E LOW): "Aye. Aye. Aye." across a cut lost a real "Aye" (within 1 s)
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 98.6, "e": 99.0, "w": "Aye."}, {"s": 99.3, "e": 99.7, "w": "Aye."}]
        b = [{"s": 98.6 - o, "e": 99.0 - o, "w": "Aye."}, {"s": 99.3 - o, "e": 99.7 - o, "w": "Aye."},
             {"s": 100.1 - o, "e": 100.5 - o, "w": "Aye."}]
        words = pieces.merge(pp, [a, b])
        self.assertEqual([(w["w"], w["s"]) for w in words], [("Aye.", 98.6), ("Aye.", 99.3), ("Aye.", 100.1)])

    def test_word_shifted_across_the_cut_is_kept_once(self):
        # #177 review (Lane E LOW): each piece timed the word on the other side of the cut, so the
        # midpoint rule dropped it from both
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 99.0, "e": 99.5, "w": "the"}, {"s": 99.8, "e": 100.4, "w": "budget"}]     # mid 100.1: piece 1's
        b = [{"s": 99.0 - o, "e": 99.5 - o, "w": "the"}, {"s": 99.6 - o, "e": 100.2 - o, "w": "budget"},  # mid 99.9: piece 0's
             {"s": 100.6 - o, "e": 101.0 - o, "w": "is"}]
        words = pieces.merge(pp, [a, b])
        self.assertEqual([w["w"] for w in words], ["the", "budget", "is"])
        self.assertEqual(words, sorted(words, key=lambda w: w["s"]))

    def test_word_only_one_piece_heard_past_its_stretch_stays_out(self):
        # piece 0 hears something past the cut that piece 1 did not: piece 1's stretch decides
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 100.2, "e": 100.6, "w": "uh"}]
        b = [{"s": 100.7 - o, "e": 101.0 - o, "w": "so"}]
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], ["so"])

    def test_touching_copies_of_a_shifted_word_are_kept_once(self):
        # review round 2: piece 0 timed it 100.0-100.2, piece 1 99.8-100.0: they touch, not overlap
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 99.0, "e": 99.5, "w": "the"}, {"s": 100.0, "e": 100.2, "w": "budget"}]
        b = [{"s": 99.0 - o, "e": 99.5 - o, "w": "the"}, {"s": 99.8 - o, "e": 100.0 - o, "w": "budget"},
             {"s": 100.6 - o, "e": 101.0 - o, "w": "is"}]
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], ["the", "budget", "is"])

    def test_real_repeats_that_slightly_overlap_are_kept(self):
        # review round 2: two real "Aye"s 0.02 s apart in time overlap; the second was kept by piece 1
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 99.30, "e": 99.72, "w": "Aye."}]
        b = [{"s": 99.31 - o, "e": 99.71 - o, "w": "Aye."}, {"s": 99.70 - o, "e": 100.40 - o, "w": "Aye."}]
        words = pieces.merge(pp, [a, b])
        self.assertEqual([(w["w"], w["s"]) for w in words], [("Aye.", 99.3), ("Aye.", 99.7)])


class GarbledPieceStart(unittest.TestCase):
    """#221: Whisper garbled the start of a piece (no words for 28 s, then words at p ~ 0). The earlier
    piece had heard that stretch well, so its confident words must win the shared audio."""

    def setUp(self):
        self.pp = pieces.plan(200, 100, 30)          # cut at 100 s; shared audio 85-115 s
        self.o = self.pp[1]["start"]

    def a_words(self, until=115.0):
        # piece 0: one confident word every 0.5 s, up to its end
        out, t, k = [], 85.0, 0
        while t + 0.4 <= until:
            out.append({"s": round(t, 2), "e": round(t + 0.4, 2), "w": f"a{k}", "p": 0.98})
            t, k = t + 0.5, k + 1
        return out

    def test_garbled_start_keeps_earlier_piece_words(self):
        # the real cut 9/10 (16,200 s) scaled down: piece 1 hears nothing until 113 s, then garbage
        # at p 0.000-0.002 up to 115 s, then real words
        a = self.a_words()
        garbage = ["Senator", "Lynn", "sait", "audio", "care", "equity", "coverage", "costs", "after", "Senator"]
        b = [{"s": 113.0 + 0.2 * k - self.o, "e": 113.18 + 0.2 * k - self.o, "w": g, "p": 0.001}
             for k, g in enumerate(garbage)]
        b += [{"s": 115.0 - self.o, "e": 115.4 - self.o, "w": "the", "p": 0.69},
              {"s": 115.5 - self.o, "e": 115.9 - self.o, "w": "HICAP", "p": 0.73},
              {"s": 116.0 - self.o, "e": 116.4 - self.o, "w": "program", "p": 0.94}]
        got = [w["w"] for w in pieces.merge(self.pp, [a, b])]
        self.assertEqual(got, [w["w"] for w in a] + ["the", "HICAP", "program"])
        self.assertFalse(set(garbage) & set(got))

    def test_doubtful_words_lose_to_confident_ones_in_the_shared_audio(self):
        # piece 1 starts on time, but its first words past the cut are p ~ 0 where piece 0 is sure
        a = self.a_words()
        b = [{"s": 85.0 + 0.5 * k - self.o, "e": 85.4 + 0.5 * k - self.o, "w": f"a{k}", "p": 0.97}
             for k in range(30)]                                       # pairs with piece 0, up to 100 s
        b += [{"s": 100.0 + 0.5 * k - self.o, "e": 100.4 + 0.5 * k - self.o, "w": f"junk{k}", "p": 0.003}
              for k in range(10)]                                      # 100-105 s: garbled
        b += [{"s": 105.0 + 0.5 * k - self.o, "e": 105.4 + 0.5 * k - self.o, "w": f"a{40 + k}", "p": 0.97}
              for k in range(30)]                                      # back on track
        got = [w["w"] for w in pieces.merge(self.pp, [a, b])]
        self.assertFalse([w for w in got if w.startswith("junk")])
        self.assertEqual(got[:60], [f"a{k}" for k in range(60)])

    def test_short_pause_in_the_later_piece_keeps_the_midpoint_rule(self):
        # a normal 1-s pause in piece 1 is not a gap: piece 0's lone word past the cut stays out
        a = [{"s": 99.0, "e": 99.4, "w": "the", "p": 0.99}, {"s": 100.3, "e": 100.6, "w": "uh", "p": 0.9}]
        b = [{"s": 99.0 - self.o, "e": 99.4 - self.o, "w": "the", "p": 0.99},
             {"s": 101.2 - self.o, "e": 101.6 - self.o, "w": "so", "p": 0.95}]
        self.assertEqual([w["w"] for w in pieces.merge(self.pp, [a, b])], ["the", "so"])

    def test_one_doubtful_word_among_confident_ones_is_not_dropped(self):
        # review round 1 HIGH: "I do not agree" (piece 0, past its stretch) vs "I don't agree" with a
        # doubtful "don't" (piece 1) must not become "I agree"
        a = [{"s": 100.2, "e": 100.4, "w": "I", "p": 0.99}, {"s": 100.5, "e": 100.7, "w": "do", "p": 0.99},
             {"s": 100.8, "e": 101.0, "w": "not", "p": 0.99}, {"s": 101.1, "e": 101.5, "w": "agree", "p": 0.99}]
        b = [{"s": 100.2 - self.o, "e": 100.4 - self.o, "w": "I", "p": 0.99},
             {"s": 100.5 - self.o, "e": 101.0 - self.o, "w": "don't", "p": 0.02},
             {"s": 101.1 - self.o, "e": 101.5 - self.o, "w": "agree", "p": 0.99}]
        # #246: one whole reading, the clearer one ("do not"); a mix or "I agree" must never come out
        self.assertEqual([w["w"] for w in pieces.merge(self.pp, [a, b])], ["I", "do", "not", "agree"])

    def test_copy_just_past_the_shared_audio_is_kept_once(self):
        # review round 1 MED: piece 0 timed a word 114.6-115.0, piece 1 115.0-115.4; the shared audio
        # ends at 115 and piece 1 heard nothing sure before it: the word must not appear twice
        a = self.a_words(114.0) + [{"s": 114.6, "e": 115.0, "w": "budget", "p": 0.99}]
        b = [{"s": 115.0 - self.o, "e": 115.4 - self.o, "w": "budget", "p": 0.99},
             {"s": 115.5 - self.o, "e": 115.9 - self.o, "w": "is", "p": 0.99}]
        got = [w["w"] for w in pieces.merge(self.pp, [a, b])]
        self.assertEqual(got.count("budget"), 1)
        self.assertEqual(got[-2:], ["budget", "is"])

    def test_paired_copy_prefers_the_confident_one_and_order_holds(self):
        # review round 1 MED: piece 1's late, doubtful copy of "can" must not be kept over piece 0's
        # confident one while piece 0's neighbors fill piece 1's gap ("we go can now")
        a = [{"s": 100.2, "e": 100.4, "w": "we", "p": 0.99}, {"s": 100.5, "e": 100.7, "w": "can", "p": 0.99},
             {"s": 100.8, "e": 101.0, "w": "go", "p": 0.99}]
        b = [{"s": 101.0 - self.o, "e": 101.3 - self.o, "w": "can", "p": 0.01},
             {"s": 104.0 - self.o, "e": 104.3 - self.o, "w": "now", "p": 0.99}]
        got = pieces.merge(self.pp, [a, b])
        self.assertEqual([w["w"] for w in got], ["we", "can", "go", "now"])

    def test_gap_of_exactly_two_seconds_counts(self):
        # review round 1 LOW: 126.04 - 124.04 is 1.99999... in floating point
        self.assertEqual(pieces._gaps([{"s": 124.04, "e": 124.04, "w": "x", "p": 0.9},
                                       {"s": 126.04, "e": 126.5, "w": "y", "p": 0.9}], 124.0, 126.5),
                         [(124.04, 126.04)])

    def test_doubtful_word_in_a_gap_needs_a_kept_replacement(self):
        # review round 2 HIGH: piece 1 has a gap after "I", but piece 0's "do not" falls before it, so
        # "don't" may only go if "do not" stays, whole ("I agree" must never come out)
        A = lambda s, e, w: {"s": s, "e": e, "w": w, "p": 0.99}
        a = [A(100.0, 100.2, "I"), A(100.2, 100.4, "do"), A(100.4, 100.6, "not"), A(102.8, 103.0, "agree")]
        b = [dict(A(100.0, 100.6, "I")), {"s": 100.6, "e": 101.0, "w": "don't", "p": 0.02}, A(102.8, 103.0, "agree")]
        for w in b:
            w["s"], w["e"] = w["s"] - self.o, w["e"] - self.o
        got = [w["w"] for w in pieces.merge(self.pp, [a, b])]
        self.assertEqual(got, ["I", "do", "not", "agree"])

    def test_doubtful_copy_outside_a_gap_keeps_word_order(self):
        # review round 2 MED: both heard "we can go"; only piece 1's "can" is doubtful, and piece 1 has
        # no gap there: the midpoint rule decides, and the order stays "we can go"
        a = [{"s": t, "e": t + 0.25, "w": w, "p": 0.99} for t, w in ((100.6, "we"), (100.9, "can"), (101.2, "go"))]
        b = [{"s": t - self.o, "e": t + 0.25 - self.o, "w": w, "p": p}
             for t, w, p in ((100.2, "we", 0.99), (100.5, "can", 0.02), (100.8, "go", 0.99))]
        got = pieces.merge(self.pp, [a, b])
        self.assertEqual([w["w"] for w in got], ["we", "can", "go"])

    def test_no_overlap_keeps_distinct_repeats(self):
        # review round 2 MED: with OVERLAP_SECONDS=0 two real "Aye" votes on each side of the cut stay two
        pp = pieces.plan(200, 100, 0)
        a = [{"s": 99.6, "e": 99.9, "w": "Aye.", "p": 0.99}]
        b = [{"s": 0.1, "e": 0.4, "w": "Aye.", "p": 0.99}]
        self.assertEqual([w["s"] for w in pieces.merge(pp, [a, b])], [99.6, 100.1])

    def test_gaps_stop_at_the_edge_of_the_shared_audio(self):
        # review round 2 LOW: 1.5 s of silence before the overlap ends is not a gap
        ws = [{"s": 113.0, "e": 113.5, "w": "x", "p": 0.9}, {"s": 115.6, "e": 116.0, "w": "y", "p": 0.9}]
        self.assertEqual(pieces._gaps(ws, 112.0, 115.0), [])

    def test_words_without_probability_keep_the_old_rule(self):
        # saved pieces from before word probabilities: no confidence rule at all
        a = [{"s": 100.2, "e": 100.6, "w": "uh"}]
        b = [{"s": 108.0 - self.o, "e": 108.4 - self.o, "w": "so"}]
        self.assertEqual([w["w"] for w in pieces.merge(self.pp, [a, b])], ["so"])


def W(s, e, w, p=0.95):
    return {"s": round(s, 3), "e": round(e, 3), "w": w, "p": p}


def loop(start, word="roof", n=60, rate=12.0, p=0.99):
    """A Whisper repetition loop: n copies of word, rate copies a second, high probability."""
    return [W(start + k / rate, start + (k + 0.8) / rate, word, p) for k in range(n)]


def speech(start, end, tag, step=0.5):
    """Ordinary speech: one distinct word every step seconds."""
    out, t, k = [], start, 0
    while t + 0.4 <= end + 1e-9:
        out.append(W(t, t + 0.4, f"{tag}{k}"))
        t, k = t + step, k + 1
    return out


class LoopDetector(unittest.TestCase):
    """The rule (pieces.find_loops): one word or a phrase of up to four words repeated back to back at
    least 10 times at 4 or more words a second, or one token that is not a number and has more than
    30 letters and digits or one letter 8 or more times in a row."""

    def assert_junk(self, ws, ranges):
        self.assertEqual(pieces.find_loops(ws), ranges)

    def test_word_loop(self):
        ws = speech(0, 5, "a") + loop(5.2, n=203, rate=17.7) + speech(17, 20, "b")
        self.assert_junk(ws, [(10, 213)])

    def test_phrase_loop(self):
        ph = []
        for k in range(12):
            t = 2.2 + k * 0.3
            ph += [W(t, t + 0.12, "the"), W(t + 0.15, t + 0.27, "budget,")]
        self.assert_junk(speech(0, 2, "a") + ph, [(4, 28)])

    def test_long_phrase_and_bare_dots(self):
        # real loops from saved pieces: a six-word phrase 22 times in 14 s, and 209 dots in 24 s
        phrase = "The Clerk will record the vote.".split()
        self.assert_junk([W(k * 0.106, k * 0.106 + 0.1, phrase[k % 6]) for k in range(132)], [(0, 132)])
        self.assert_junk([W(k * 0.115, k * 0.115 + 0.1, ".") for k in range(209)], [(0, 209)])
        # said ten times at a speaking pace, it is speech
        self.assert_junk([W(k * 0.4, k * 0.4 + 0.3, phrase[k % 6]) for k in range(60)], [])

    def test_absurd_tokens(self):
        ws = [W(0, 0.3, "And"), W(0.3, 1.7, "And\u032fS" + "I" * 220), W(1.7, 1.9, "of"),
              W(2, 3, "\uacf1ottakashashlappurlappurlappurlappurlapp"), W(3, 3.2, "failures")]
        self.assert_junk(ws, [(1, 2), (3, 4)])

    def test_real_speech_is_not_junk(self):
        cases = {
            "roll call, names between": [w for k in range(40) for w in
                                         (W(k * 3, k * 3 + 0.5, "Senator"), W(k * 3 + 0.5, k * 3 + 1, f"Name{k}"),
                                          W(k * 3 + 1.5, k * 3 + 1.8, "Aye."))],
            "twelve ayes, a second each": [W(k, k + 0.4, "Aye.") for k in range(12)],
            "forty ayes, a second each": [W(k, k + 0.4, "Aye.") for k in range(40)],
            "no, no, no": [W(k * 0.3, k * 0.3 + 0.25, "no,") for k in range(3)],
            "thank you x6, fast": [w for k in range(6) for w in
                                   (W(k * 0.55, k * 0.55 + 0.25, "Thank"), W(k * 0.55 + 0.25, k * 0.55 + 0.5, "you."))],
            "Senator x5": [W(k * 0.4, k * 0.4 + 0.35, "Senator") for k in range(5)],
            "nine fast copies": [W(k * 0.1, k * 0.1 + 0.08, "roof") for k in range(9)],
            "long number": [W(0, 2, "$1,234,567,890,123,456,789,012,345,678")],
            "drawn-out word": [W(0, 1, "Sooooo,"), W(1, 1.3, "Stewart-Cousins")],
        }
        for name, ws in cases.items():
            self.assertEqual(pieces.find_loops(ws), [], name)


class LoopDetectorReview(unittest.TestCase):
    """Review round 1 (loops) cases for the detector."""

    def test_a_fast_prefix_qualifies_even_if_a_slow_copy_follows(self):
        ws = [W(k * 0.098, k * 0.098 + 0.08, "roof") for k in range(10)] + [W(2.8, 3.2, "roof")]
        self.assertEqual(pieces.find_loops(ws), [(0, 10)])

    def test_separate_bursts_stay_separate(self):
        ws = loop(50, n=12) + loop(100, n=12)
        self.assertEqual(pieces.find_loops(ws), [(0, 12), (12, 24)])

    def test_urls_and_number_words_are_not_junk(self):
        ws = [W(0, 2, "https://www.nysenate.gov/legislation/bills/2025/S123"),
              W(2, 4, "one-hundred-forty-seven-thousand-nine"), W(4, 5, "www.ny.gov/programs/heap-home-energy")]
        self.assertEqual(pieces.find_loops(ws), [])

    def test_repeated_non_latin_letters_are_junk(self):
        self.assertEqual(pieces.find_loops([W(0, 1, "ok"), W(1, 2, "\u3042" * 12)]), [(1, 2)])


class LoopsAtCuts(unittest.TestCase):
    """Loops at a join: the other piece's words win the whole shared audio; a loop past it, which no
    piece can replace, becomes one visible gap marker, never kept and never dropped silently."""

    def setUp(self):
        self.pp = pieces.plan(200, 100, 30)          # cut at 100 s; shared audio 85-115 s
        self.o = self.pp[1]["start"]

    def rel(self, ws, o):
        return [dict(w, s=round(w["s"] - o, 3), e=round(w["e"] - o, 3)) for w in ws]

    def test_loop_at_the_start_of_the_later_piece(self):
        a = speech(70, 115, "a")
        b = speech(85, 88, "x") + loop(88.2, n=150, rate=17.7) + speech(97, 130, "b")
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        words = [w["w"] for w in got]
        self.assertNotIn("roof", words)
        self.assertEqual([w["w"] for w in got if w["s"] < 115], [w["w"] for w in a])
        self.assertEqual([w["w"] for w in got if w["s"] >= 115], [w["w"] for w in b if w["s"] >= 115])
        self.assertFalse(any(w.get("gap") for w in got))

    def test_loop_at_the_end_of_the_earlier_piece(self):
        a = speech(70, 92, "a") + loop(92.2, n=150, rate=17.7)          # 92-100.7 s, all in the shared audio
        b = speech(85, 130, "b")
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        self.assertNotIn("roof", [w["w"] for w in got])
        self.assertEqual([w["w"] for w in got if w["s"] >= 85], [w["w"] for w in b])
        self.assertEqual([w["w"] for w in got if w["s"] < 85], [w["w"] for w in a if w["s"] < 85])

    def test_long_token_at_the_start_of_the_later_piece(self):
        a = speech(70, 115, "a")
        b = speech(85, 101, "x") + [W(101.2, 102.6, "And\u032fS" + "I" * 220)] + speech(102.7, 130, "b")
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        self.assertEqual([w["w"] for w in got if w["s"] < 115], [w["w"] for w in a])
        self.assertFalse([w for w in got if len(w["w"]) > 30])

    def test_loop_past_the_shared_audio_leaves_a_visible_gap(self):
        a = speech(70, 115, "a")
        b = loop(86, n=480, rate=12.0) + speech(127, 130, "b")           # 86-126 s: runs 11 s past the end of piece 0
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        words = [w["w"] for w in got]
        self.assertNotIn("roof", words)
        self.assertEqual(words[:len(a)], [w["w"] for w in a])
        gaps = [w for w in got if w.get("gap")]
        self.assertEqual(len(gaps), 1)
        g = gaps[0]
        self.assertEqual(g["w"], pieces.GAP_WORD)
        self.assertGreaterEqual(g["s"], 114.5)
        self.assertAlmostEqual(g["e"], 126.0, delta=0.1)
        self.assertEqual(words[len(a)], pieces.GAP_WORD)
        self.assertEqual(words[len(a) + 1:], [w["w"] for w in b if w["w"] != "roof"])

    def test_loser_keeps_words_past_the_winner_s_last_word(self):
        # review HIGH: piece 0's audio ends inside "don't"; piece 1 loops early but hears the end
        a = speech(70, 114.5, "a") + [W(114.6, 114.8, "I")]
        b = loop(88, n=100) + [W(114.6 - 0.02, 114.78, "I"), W(114.82, 115.1, "don't"), W(115.2, 115.6, "agree.")]
        got = [w["w"] for w in pieces.merge(self.pp, [a, self.rel(b, self.o)])]
        self.assertEqual(got[-3:], ["I", "don't", "agree."])
        self.assertNotIn(pieces.GAP_WORD, got)

    def test_loop_over_the_winner_s_silence_is_still_marked(self):
        # review HIGH: piece 0 heard nothing at 95-110 s; piece 1 looped there: a gap, not nothing
        a = speech(70, 95, "a") + speech(110, 115, "c")
        b = loop(96, n=150, rate=12.0) + speech(115, 130, "b")          # 96-108.5 s
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        gaps = [w for w in got if w.get("gap")]
        self.assertEqual(len(gaps), 1)
        self.assertAlmostEqual(gaps[0]["s"], 96.0, delta=0.6)
        self.assertNotIn("roof", [w["w"] for w in got])

    def test_long_token_past_the_shared_audio_keeps_its_uncovered_time(self):
        # review MED: one junk token 111-118 s; piece 0 covers to 115 s: 115-118 s is a visible gap
        a = speech(70, 115, "a")
        b = [W(111, 118, "And\u032fS" + "I" * 220)] + speech(118.2, 130, "b")
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        gaps = [w for w in got if w.get("gap")]
        self.assertEqual(len(gaps), 1)
        self.assertGreaterEqual(gaps[0]["s"], 114.8)
        self.assertAlmostEqual(gaps[0]["e"], 118.0, delta=0.01)
        words = [w["w"] for w in got]
        self.assertEqual(words[:len(a)], [w["w"] for w in a])

    def test_the_ragged_ends_of_a_loop_go_with_it(self):
        # a real loop: "the of the speed of the speed of ..." with uneven ends
        words = "the of the of the".split() + "the speed of".split() * 20 + "the speed the speed".split()
        b = [W(86 + k * 0.1, 86.08 + k * 0.1, w) for k, w in enumerate(words)] + speech(97, 130, "b")
        got = [w["w"] for w in pieces.merge(self.pp, [[], self.rel(b, self.o)])]
        self.assertEqual(got[0], pieces.GAP_WORD)
        self.assertFalse({"the", "speed", "of"} & set(got))

    def test_both_pieces_looping_make_one_gap(self):
        a = speech(70, 98, "a") + loop(98.2, n=40, rate=12.0)            # 98.2-101.5
        b = loop(99, n=30, rate=12.0) + speech(103, 130, "b")            # 99-101.5
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        self.assertEqual(sum(1 for w in got if w.get("gap")), 1)
        self.assertEqual(got, sorted(got, key=lambda w: w["s"]))

    def test_words_heard_inside_a_loop_split_the_gap(self):
        pp = pieces.plan(80, 100, 30)
        ws = speech(0, 20, "a") + loop(20, n=60, rate=12.0) + [W(25.2, 25.6, "hello")] + loop(25.8, n=50, rate=12.0) \
            + speech(31, 40, "b")
        got = pieces.merge(pp, [ws])
        g = [w for w in got if w.get("gap")]
        self.assertEqual(len(g), 2)
        self.assertLessEqual(g[0]["e"], 25.2)
        self.assertGreaterEqual(g[1]["s"], 25.6)

    def test_loop_mid_piece_becomes_a_gap(self):
        pp = pieces.plan(80, 100, 30)                                   # one piece
        ws = speech(0, 20, "a") + loop(20.2, n=120, rate=12.0) + speech(31, 40, "b")
        got = pieces.merge(pp, [ws])
        self.assertEqual([w["w"] for w in got].count(pieces.GAP_WORD), 1)
        self.assertNotIn("roof", [w["w"] for w in got])
        self.assertEqual(len(got), len(speech(0, 20, "a")) + 1 + len(speech(31, 40, "b")))

    def test_loops_in_old_saved_pieces_without_probability(self):
        a = [{k: v for k, v in w.items() if k != "p"} for w in speech(70, 115, "a")]
        b = [{k: v for k, v in w.items() if k != "p"} for w in loop(86, n=100, rate=12.0) + speech(95, 130, "b")]
        got = pieces.merge(self.pp, [a, self.rel(b, self.o)])
        self.assertNotIn("roof", [w["w"] for w in got])
        self.assertEqual([w["w"] for w in got if w["s"] < 115], [w["w"] for w in a])


class LoopRetry(unittest.TestCase):
    """transcribe_in_pieces re-transcribes a loop from an earlier start; still a loop: a gap marker."""

    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.wav = os.path.join(self.t.name, "a.wav")
        numbered_wav(self.wav, 150)
        self.calls = []

    def tearDown(self):
        self.t.cleanup()

    def fake(self, loop_secs, always=False):
        """Hears one word per second (its number). Seconds in loop_secs come out as a loop when the clip
        starts at most 3 s before them (Whisper's unstable first window); with always, at most 20 s
        before them, so the retries (7 and 15 s earlier) loop too."""
        def transcribe(path):
            out = []
            with wave.open(path, "rb") as w:
                sr = w.getframerate()
                j, k0 = 0, None
                while True:
                    block = w.readframes(sr)
                    if len(block) < 2 * sr:
                        break
                    k = struct.unpack("<h", block[:2])[0]
                    k0 = k if k0 is None else k0
                    if k in loop_secs and min(loop_secs) - k0 <= (20 if always else 3):
                        out += [{"s": j + q / 12, "e": j + (q + 0.8) / 12, "w": "roof", "p": 0.99} for q in range(12)]
                    else:
                        out.append({"s": j + 0.2, "e": j + 0.8, "w": str(k), "p": 0.9})
                    j += 1
            self.calls.append(path)
            return out
        return transcribe

    def go(self, fake):
        return pieces.transcribe_in_pieces(self.wav, os.path.join(self.t.name, "work"), fake, log=lambda m: None,
                                           piece=60, overlap=10)

    def test_retry_from_an_earlier_start_fixes_the_loop(self):
        # piece 2 reads 55-125 s; the loop covers 57-72 s, past the shared audio (55-65 s)
        words, info = self.go(self.fake(set(range(57, 72))))
        self.assertEqual([w["w"] for w in words], [str(k) for k in range(150)])
        self.assertEqual(info["loops"], {"found": 1, "fixed": 1, "gaps": 0})

    def test_a_retry_whose_loop_starts_earlier_is_rejected(self):
        # review HIGH: every retry has a 14-copy loop from 56.6 s; only 9 copies fall inside the old
        # span (57 s on). The retry must be rejected, not spliced in as nine "roof"s.
        def fake(path):
            with wave.open(path, "rb") as w:
                k0 = struct.unpack("<h", w.readframes(1))[0]
                n = w.getnframes() // w.getframerate()
            first = k0 == 55                                   # the piece itself, not a retry
            out = []
            for j in range(n):
                k = k0 + j
                if first and 57 <= k < 72:
                    out += [{"s": j + q / 12, "e": j + (q + 0.8) / 12, "w": "roof", "p": 0.99} for q in range(12)]
                elif not first and k in (56, 57):
                    continue
                else:
                    out.append({"s": j + 0.2, "e": j + 0.8, "w": str(k), "p": 0.9})
            if not first:
                t0 = 56.6 - k0
                out += [{"s": t0 + q / 12, "e": t0 + (q + 0.8) / 12, "w": "roof", "p": 0.99} for q in range(14)]
            return sorted(out, key=lambda w: w["s"])
        words, info = pieces.transcribe_in_pieces(self.wav, os.path.join(self.t.name, "w2"), fake, log=lambda m: None,
                                                  piece=60, overlap=10)
        self.assertNotIn("roof", [w["w"] for w in words])
        self.assertEqual(info["loops"]["fixed"], 0)

    def test_splice_keeps_neighbors_once(self):
        # review HIGH: retry times drift 0.35 s: the words around the loop must not come out twice,
        # and a zero-length word at the loop's end stays
        p = {"i": 1, "start": 55.0, "end": 125.0, "keep_from": 60.0, "keep_to": 120.0}
        words = [W(0.0, 0.4, "Senator"), W(0.5, 0.9, "Smith")] + loop(1.0, n=24, rate=12.0) \
            + [W(3.0, 3.0, "no"), W(3.2, 3.6, "votes")]
        def fake(path):
            # the retry clip starts 7 s before the loop (1 s into the piece): piece time t is clip time
            # t + 6, plus 0.35 s of drift, which puts "Smith" inside the loop's span
            return [W(t + 6.35, t + 6.75, w) for t, w in ((0.0, "Senator"), (0.5, "Smith"), (1.2, "the"),
                                                        (1.8, "chair"), (3.2, "votes"))]
        got, record = pieces._retry_loops(self.wav, 150.0, p, words, fake, os.path.join(self.t.name, "r.wav"),
                                          lambda m: None)
        self.assertEqual([w["w"] for w in got], ["Senator", "Smith", "the", "chair", "no", "votes"])
        self.assertEqual(record[0]["fixed"], 7.0)

    def retry(self, heard):
        """One loop at 1-3 s of a piece, between "Smith" and "votes"; heard: the retry's words (piece times)."""
        p = {"i": 1, "start": 55.0, "end": 125.0, "keep_from": 60.0, "keep_to": 120.0}
        words = [W(0.5, 0.9, "Smith")] + loop(1.0, n=24, rate=12.0) + [W(3.2, 3.6, "votes")]
        fake = lambda path: [W(s + 6.0, e + 6.0, w) for s, e, w in heard]
        got, rec = pieces._retry_loops(self.wav, 150.0, p, words, fake, os.path.join(self.t.name, "r.wav"),
                                       lambda m: None)
        return got, rec[0]["fixed"]

    def test_a_retry_with_only_a_neighbor_s_copy_is_no_fix(self):
        # #246 HIGH: the retry hears only "Smith" again, late: the loop must not vanish as "fixed"
        got, fixed = self.retry([(1.0, 1.3, "Smith")])
        self.assertIsNone(fixed)
        self.assertEqual(sum(w["w"] == "roof" for w in got), 24)       # merge() turns it into a marker

    def test_two_copies_of_a_neighbor_are_no_replacement(self):
        # review 3 MED: "do do vote", counted as fixed
        got, fixed = self.retry([(1.0, 1.2, "Smith"), (1.2, 1.4, "Smith")])
        self.assertIsNone(fixed)
        self.assertEqual([w["w"] for w in got].count("Smith"), 1)

    def test_loop_retry_stays_inside_the_piece(self):
        p = {"i": 0, "start": 0.0, "end": 65.0, "keep_from": 0.0, "keep_to": 60.0}
        got, _ = pieces._retry_loops(self.wav, 150.0, p, loop(64.0, n=12), lambda path: [W(7.7, 8.2, "yes")],
                                     os.path.join(self.t.name, "r.wav"), lambda m: None)
        self.assertLessEqual(max(w["e"] for w in got), 65.0)

    def test_another_form_of_a_neighbor_is_no_replacement(self):
        p = {"i": 1, "start": 55.0, "end": 125.0, "keep_from": 60.0, "keep_to": 120.0}
        words = [W(0.5, 0.9, "program")] + loop(1.0, n=24, rate=12.0) + [W(3.2, 3.6, "votes")]
        got, rec = pieces._retry_loops(self.wav, 150.0, p, words, lambda path: [W(7.0, 7.3, "programs")],
                                       os.path.join(self.t.name, "r.wav"), lambda m: None)
        self.assertIsNone(rec[0]["fixed"])
        self.assertNotIn("programs", [w["w"] for w in got])

    def test_a_retry_that_fills_part_of_a_loop_marks_the_rest(self):
        words = loop(20.0, n=240, rate=12.0)                           # 20-40 s
        p = {"i": 0, "start": 0.0, "end": 60.0, "keep_from": 0.0, "keep_to": 60.0}
        fake = lambda path: [W(8.0, 8.4, "yes")]                       # one word at 21 s
        got, rec = pieces._retry_loops(self.wav, 150.0, p, words, fake, os.path.join(self.t.name, "r.wav"),
                                       lambda m: None)
        self.assertEqual(rec[0]["fixed"], 7.0)
        out = pieces.merge(pieces.plan(60, 100, 10), [got])
        self.assertEqual([w["w"] for w in out], [pieces.GAP_WORD, "yes", pieces.GAP_WORD])
        self.assertAlmostEqual(out[-1]["e"], 40.0, delta=0.2)

    def test_short_holes_around_one_replacement_word_are_marked(self):
        # review MED: 3.6 of 3.8 s of loop were still missing, and nothing said so
        p = {"i": 0, "start": 0.0, "end": 60.0, "keep_from": 0.0, "keep_to": 60.0}
        words = [W(0.7, 0.9, "Smith")] + [W(1 + k * 0.1, 1.1 + k * 0.1, "roof") for k in range(38)] + [W(4.9, 5.1, "votes")]
        fake = lambda path: [W(2.8, 3.0, "yes")]                       # the clip starts at 0 (1 - 7 s is before it)
        got, _ = pieces._retry_loops(self.wav, 150.0, p, words, fake, os.path.join(self.t.name, "r.wav"),
                                     lambda m: None)
        out = [w["w"] for w in pieces.merge(pieces.plan(60, 100, 10), [got])]
        self.assertEqual(out, ["Smith", pieces.GAP_WORD, "yes", pieces.GAP_WORD, "votes"])

    def test_a_loop_that_stays_a_loop_is_a_visible_gap(self):
        words, info = self.go(self.fake(set(range(57, 72)), always=True))
        got = [w["w"] for w in words]
        self.assertNotIn("roof", got)
        self.assertEqual(got.count(pieces.GAP_WORD), 1)
        g = [w for w in words if w.get("gap")][0]
        self.assertLessEqual(g["s"], 65.5)
        self.assertGreaterEqual(g["e"], 71.5)
        self.assertEqual(got[:got.index(pieces.GAP_WORD)], [str(k) for k in range(65)])
        self.assertEqual(got[got.index(pieces.GAP_WORD) + 1:], [str(k) for k in range(72, 150)])
        self.assertEqual(info["loops"]["gaps"], 1)


class AsrInPieces(unittest.TestCase):
    """asr.py end to end, with a fake Whisper."""

    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        r = self.t.name
        self.dd = os.path.join(r, "diarize")
        os.makedirs(os.path.join(self.dd, "work"))
        os.makedirs(os.path.join(self.dd, "out"))
        self.audio = os.path.join(r, "audio")
        os.makedirs(self.audio)
        for d, role in ((self.dd, "pipeline"), (self.audio, "audio")):   # what the install step writes
            open(os.path.join(d, ".pipeline-folder"), "w").write(role + "\n")
        self.fake = os.path.join(r, "fake")
        os.makedirs(self.fake)
        open(os.path.join(self.fake, "mlx_whisper.py"), "w").write(FAKE_WHISPER)
        os.makedirs(os.path.join(self.fake, "mlx"))
        open(os.path.join(self.fake, "mlx", "__init__.py"), "w").write("")
        open(os.path.join(self.fake, "mlx", "core.py"), "w").write(FAKE_MLX)
        self.log = os.path.join(r, "calls.txt")
        self.seconds = 450
        self.source(0)

    def tearDown(self):
        self.t.cleanup()

    def asr(self, *more, **env):
        e = dict(os.environ, PATH=f"{self.fake}:{os.environ['PATH']}", SENATE_DIARIZE_HOME=self.dd, SENATE_AUDIO_ROOT=self.audio, PYTHONPATH=self.fake, FAKE_LOG=self.log,
                 MLX_LOG=self.log + ".mlx",
                 LONG_AUDIO="pieces", PIECE_MINUTES="1", OVERLAP_SECONDS="10")
        e.update(env)
        return subprocess.run([sys.executable, os.path.join(HERE, "asr.py"), "vid1", "2027", *more],
                              env=e, capture_output=True, text=True)

    def calls(self):
        return open(self.log).read().splitlines() if os.path.exists(self.log) else []

    def result(self):
        return json.load(open(os.path.join(self.dd, "out", "vid1.asr.json")))

    def assert_every_second_once(self, words):
        self.assertEqual([w["w"] for w in words], [str(k) for k in range(self.seconds)])
        for k, w in enumerate(words):
            self.assertAlmostEqual(w["s"], k + 0.2, places=2)
            self.assertAlmostEqual(w["e"], k + 0.8, places=2)

    def test_absolute_times_no_lost_or_doubled_words(self):
        r = self.asr()
        self.assertEqual(r.returncode, 0, r.stderr)
        out = self.result()
        self.assertEqual(len(self.calls()), 7)              # 450 s in 60 s pieces, 30 s tail joins the 7th
        self.assertEqual(out["pieces"]["count"], 7)
        self.assert_every_second_once(out["words"])

    def test_failed_piece_resumes_without_redoing_done_pieces(self):
        r = self.asr(FAKE_FAIL_AT="4")
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(os.path.exists(os.path.join(self.dd, "out", "vid1.asr.json")))
        self.assertEqual(len(self.calls()), 4)               # 3 saved, the 4th failed
        r = self.asr()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(self.calls()), 4 + 4)           # only pieces 4-7 again
        self.assertEqual(self.result()["pieces"]["reused"], 3)
        self.assert_every_second_once(self.result()["words"])

    def test_off_is_one_pass(self):
        r = self.asr(LONG_AUDIO="off")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.calls(), [os.path.join(self.dd, "work", "vid1.wav")])
        self.assertNotIn("pieces", self.result())
        self.assert_every_second_once(self.result()["words"])

    def test_short_audio_is_one_pass_even_when_enabled(self):
        r = self.asr(PIECE_MINUTES="30")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(self.calls()), 1)
        self.assertNotIn("pieces", self.result())


    # --- #246: another sound file under the same id ----------------------------------------------------
    def source(self, first):
        """The video's sound file: 450 s whose second k is numbered first + k. The fake ffmpeg only copies."""
        os.makedirs(os.path.join(self.audio, "2027"), exist_ok=True)
        src = os.path.join(self.audio, "2027", "vid1.m4a")
        with wave.open(src, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
            for k in range(self.seconds):
                w.writeframes(struct.pack("<h", first + k) * 16000)
        ff = os.path.join(self.fake, "ffmpeg")
        with open(ff, "w") as f:
            f.write('#!/bin/sh\necho x >> "$FAKE_LOG.ffmpeg"\nwhile [ "$1" != -i ]; do shift; done; src=$2\n'
                    'for dst; do :; done; cp "$src" "$dst"\n')
        os.chmod(ff, 0o755)
        return src

    def converted(self):
        return len(open(self.log + ".ffmpeg").read().split())

    def test_a_replaced_sound_file_is_transcribed_anew(self):
        numbered_wav(os.path.join(self.dd, "work", "vid1.wav"), 9)
        self.assertEqual(self.asr().returncode, 0)
        self.assertEqual(self.converted(), 1)                # that WAV did not say what it was made from
        self.assert_every_second_once(self.result()["words"])
        done = len(self.calls())
        self.assertEqual(self.asr().returncode, 0)
        self.assertEqual((self.converted(), len(self.calls())), (1, done))      # the same file: nothing again
        src = self.source(1000)                              # as long and as big, other content
        r = self.asr()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([w["w"] for w in self.result()["words"]][:3], ["1000", "1001", "1002"])
        self.assertEqual(self.result()["source_sha256"], pieces.file_sha256(src))

    def test_no_sound_file_or_one_still_growing_stops_the_step(self):
        # review: the old WAV was used with no record, or half a file was taken for the whole one
        self.assertEqual(self.asr().returncode, 0)
        src, done = os.path.join(self.audio, "2027", "vid1.m4a"), self.result()
        with open(os.path.join(self.fake, "ffmpeg"), "a") as f:
            f.write('echo more >> "$src"\n')
        with open(src, "ab") as f:
            f.write(b"new")
        wav = open(os.path.join(self.dd, "work", "vid1.wav"), "rb").read()
        r = self.asr()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("changed while it was converted", r.stderr)
        os.replace(src, src + ".gone")
        r = self.asr("--src", src)                           # as the batch calls it: its disk is not there
        self.assertIn("no sound in", r.stderr)
        open(src, "w").close()
        self.assertIn("no sound in", self.asr("--src", src).stderr)
        os.replace(src, src + ".empty")
        self.assertEqual(open(os.path.join(self.dd, "work", "vid1.wav"), "rb").read(), wav)
        self.assertEqual(self.result(), done)
        self.assertEqual(self.asr().returncode, 0)           # by hand, with no --src: the WAV that is there
        self.assertNotIn("source_sha256", self.result())


class GpuMemory(AsrInPieces):
    """#222: MLX keeps freed GPU buffers in a cache; an 8.4-hour hearing peaked at 12.4 GB while RSS
    showed 0.85 GB. asr.py caps that cache, and the run_all.py memory cap reads the footprint."""

    def mlx_calls(self):
        p = self.log + ".mlx"
        return open(p).read().splitlines() if os.path.exists(p) else []

    def test_cache_limit_zero_and_cleared_after_every_piece(self):
        r = self.asr()
        self.assertEqual(r.returncode, 0, r.stderr)
        calls = self.mlx_calls()
        self.assertEqual(calls[0], "set_cache_limit 0")
        self.assertEqual(calls.count("clear_cache"), len(self.calls()))

    def test_cache_limit_setting(self):
        r = self.asr(MLX_CACHE_GB="1.5")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.mlx_calls()[0], f"set_cache_limit {int(1.5 * (1 << 30))}")

    def test_one_pass_also_capped(self):
        r = self.asr(LONG_AUDIO="off")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(self.mlx_calls()[0], "set_cache_limit 0")


class MemoryCap(unittest.TestCase):
    """#222: MAX_RSS_GB must see GPU memory, which RSS does not show; it reads each process's footprint."""

    def setUp(self):
        import run_all
        self.run_all = run_all
        self.t = tempfile.TemporaryDirectory()
        h = os.path.join(self.t.name, "diarize")
        os.makedirs(os.path.join(h, "out"))
        run_all.configure({"SENATE_DIARIZE_HOME": h, "SENATE_AUDIO_ROOT": self.t.name, "MAX_RSS_GB": "7"},
                          read_files=False)
        self.h = h
        self.saved = run_all.pid_footprint_bytes

    def tearDown(self):
        self.run_all.pid_footprint_bytes = self.saved
        self.run_all.configure(read_files=False)
        self.t.cleanup()

    @unittest.skipUnless(sys.platform == "darwin", "footprint is read through macOS libproc")
    def test_footprint_of_a_live_process(self):
        self.assertGreater(self.run_all.pid_footprint_bytes(os.getpid()), 1 << 20)

    def test_step_over_the_cap_in_footprint_only_is_stopped(self):
        # RSS of "sleep" is tiny; its footprint (as GPU memory would show) is 8 GB
        self.run_all.pid_footprint_bytes = lambda pid: 8 << 30
        ok = self.run_all.run(["sleep", "30"], "vid1", "asr")
        self.assertFalse(ok)
        with open(os.path.join(self.h, "out", "vid1.toobig")) as f:
            self.assertIn("asr", f.read())

    def test_unreadable_footprint_falls_back_to_rss(self):
        # review round 1 LOW: exact sums. Two processes; the first's footprint reads, the second's not
        import types
        self.run_all.pid_footprint_bytes = lambda pid: (3 << 30) if pid == 101 else None
        saved = self.run_all.subprocess.run
        self.run_all.subprocess.run = lambda *a, **k: types.SimpleNamespace(stdout="  101  2048\n  102  1048576\n")
        try:
            self.assertAlmostEqual(self.run_all.group_memory_gb(1), 3 + 1.0)
        finally:
            self.run_all.subprocess.run = saved


class MergeAtCuts(unittest.TestCase):
    """review round 3: the cut pairs the two pieces' words as a sequence, not word by word."""

    @staticmethod
    def fuzz_case(rng, vocab=("Aye.", "Aye.", "Aye.", "no", "the", "budget", "Stewart")):
        """Dense quick words near a cut at 100 s; each piece hears the ones inside its audio, timed with
        its own shift of up to 0.3 s (plus a little per-word noise that keeps its order)."""
        pp = pieces.plan(200, 100, 20)
        truth, t, k = [], 85.0, 0
        while t < 115:
            step = rng.uniform(0.2, 0.6)
            truth.append({"id": k, "w": rng.choice(vocab), "s": t, "e": t + min(rng.uniform(0.15, 0.4), step - 0.03)})
            t += step
            k += 1
        heard = []
        for p in pp:
            off = rng.uniform(-0.3, 0.3)
            ws = []
            for w in truth:
                if w["s"] >= p["start"] + 0.35 and w["e"] <= p["end"] - 0.35:
                    n = rng.uniform(-0.02, 0.02)
                    ws.append(dict(w, s=round(w["s"] + off + n - p["start"], 3), e=round(w["e"] + off + n - p["start"], 3)))
            heard.append(ws)
        expect = sorted({w["id"] for ws in heard for w in ws})
        return pp, heard, expect

    def test_dense_repeats_at_a_cut_fuzz(self):
        # review round 2 MED: quick repeats at a cut lost or doubled a word (71 of 3000 cases)
        import random
        rng = random.Random(20261222)
        bad = []
        for case in range(3000):
            pp, heard, expect = self.fuzz_case(rng)
            got = sorted(w["id"] for w in pieces.merge(pp, heard))
            if got != expect:
                bad.append(case)
        self.assertEqual(bad, [], f"{len(bad)} of 3000 cases lost or doubled a word")

    def test_word_order_holds_fuzz(self):
        # #246: the join sorted by time, so two clocks a little apart swapped words (190 of 3000 cases)
        import random
        rng = random.Random(20261230)
        bad = []
        for case in range(3000):
            pp, heard, expect = self.fuzz_case(rng)
            got = pieces.merge(pp, heard)
            if [w["id"] for w in got] != expect or any(y["s"] < x["s"] for x, y in zip(got, got[1:])):
                bad.append(case)
        self.assertEqual(bad, [], f"{len(bad)} of 3000 cases changed the word order")

    def test_order_across_two_close_cuts(self):
        import random
        rng = random.Random(7)
        for case in range(300):
            pp = pieces.plan(130, 40, 30)
            truth, t = [], 0.5
            while t < 129:
                truth.append({"w": f"w{len(truth)}", "s": t, "e": t + 0.25, "p": 0.9})
                t += rng.uniform(0.3, 0.6)
            heard = []
            for p in pp:
                off = rng.uniform(-0.3, 0.3)
                heard.append([dict(w, s=w["s"] + off - p["start"], e=w["e"] + off - p["start"]) for w in truth
                              if w["s"] >= p["start"] and w["e"] <= p["end"]])
            self.assertEqual([w["w"] for w in pieces.merge(pp, heard)], [w["w"] for w in truth], case)

    def two(self, a, b, p=0.95, q=0.95):
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        mk = lambda ws, off, pr: [{"s": s - off, "e": e - off, "w": w, "p": pr} for s, e, w in ws]
        return [w["w"] for w in pieces.merge(pp, [mk(a, 0, p), mk(b, o, q)])]

    def test_one_reading_of_cannot(self):
        # #246 HIGH: "cannot" in one piece, "can not" in the other: never "I vote", never both forms
        one = [(0.0, 0.2, "I"), (0.3, 0.8, "cannot"), (0.9, 1.3, "vote")]
        two = [(0.0, 0.2, "I"), (0.3, 0.5, "can"), (0.55, 0.8, "not"), (0.9, 1.3, "vote")]
        texts = {("I", "cannot", "vote"), ("I", "can", "not", "vote")}
        for step in range(-20, 21):                     # slide the phrase over the cut at 100 s
            for drift in (-0.3, 0.0, 0.3):
                at = lambda ws, d: [(100 + s + d + step * 0.1, 100 + e + d + step * 0.1, w) for s, e, w in ws]
                for x, y in ((one, two), (two, one)):
                    self.assertIn(tuple(self.two(at(x, 0), at(y, drift))), texts, (step, drift))

    def test_would_not_against_wouldn_t(self):
        # review HIGH: "would" paired with "wouldn't" and the "not" was lost: "I would vote"
        a = [(99, 99.2, "I"), (99.6, 99.8, "would"), (100, 100.2, "not"), (100.4, 100.6, "vote")]
        b = [(99, 99.2, "I"), (99.6, 100.2, "wouldn't"), (100.4, 100.6, "vote")]
        for x, y in ((a, b), (b, a)):
            for step in range(-20, 21):
                mv = lambda ws: [(s + step * 0.1, e + step * 0.1, w) for s, e, w in ws]
                self.assertIn(self.two(mv(x), mv(y)), (["I", "would", "not", "vote"], ["I", "wouldn't", "vote"]))

    def test_a_loop_or_marker_elsewhere_does_not_drop_a_not(self):
        # review 2 HIGH: a loop at 104 s handed the whole shared audio to the piece that missed "not"
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        said = [W(98, 98.2, "I"), W(98.3, 98.5, "do"), W(98.6, 98.8, "not"), W(99, 99.3, "agree")]
        b = [W(w["s"] - o, w["e"] - o, w["w"]) for w in said if w["w"] != "not"]
        for tail in ([pieces._gap_word(104, 106)], loop(104, n=12)):
            got = [w["w"] for w in pieces.merge(pp, [said + tail, b])]
            self.assertEqual(got, ["I", "do", "not", "agree", pieces.GAP_WORD])

    def test_one_reading_beside_a_loop_or_marker(self):
        # review 2 MED: "program programs"
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        for tail in ([pieces._gap_word(104, 106)], loop(104, n=12)):
            got = [w["w"] for w in pieces.merge(pp, [[W(99.5, 99.7, "program")] + tail, [W(99.8 - o, 100.2 - o, "programs")]])]
            self.assertEqual(len(got), 2, got)
            got = [w["w"] for w in pieces.merge(pp, [[W(99.4, 99.7, "every"), W(99.7, 99.9, "one")] + tail,
                                                     [W(100 - o, 100.3 - o, "everyone")]])]
            self.assertIn(got[:-1], (["every", "one"], ["everyone"]))

    def test_a_marker_never_beats_a_word(self):
        # review 2 MED: a whole-piece marker hid a word at p 0.10
        pp = pieces.plan(200, 100, 20)
        got = pieces.merge(pp, [[pieces._gap_word(0, 110)], [W(1, 1.5, "yes", 0.10)]])
        self.assertEqual([w["w"] for w in got], [pieces.GAP_WORD, "yes", pieces.GAP_WORD])

    def test_crossed_clocks_keep_real_durations(self):
        # review 2 MED: both words came out 0 s long
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [W(99.8, 100.2, "yes"), W(100.2, 100.4, "sir")]
        b = [W(99.3 - o, 99.5 - o, "yes"), W(99.6 - o, 99.8 - o, "sir")]
        got = pieces.merge(pp, [a, b])
        self.assertEqual([w["w"] for w in got], ["yes", "sir"])
        self.assertTrue(all(w["e"] - w["s"] > 0.1 for w in got), got)
        self.assertLessEqual(got[0]["e"], got[1]["s"])

    def test_words_each_piece_missed_add_up(self):
        # review 3 HIGH: "will" from one piece and "not" from the other: "I will not vote"
        a = [(99, 99.2, "I"), (99.6, 99.8, "will"), (100.5, 100.8, "vote")]
        b = [(99, 99.2, "I"), (100, 100.2, "not"), (100.5, 100.8, "vote")]
        self.assertEqual(self.two(a, b), ["I", "will", "not", "vote"])

    def test_a_not_only_one_piece_heard_is_kept_on_both_sides_of_the_cut(self):
        full = [(98, 98.3, "I"), (98.4, 98.7, "will"), (98.8, 99.1, "not"), (99.2, 99.6, "vote")]
        less = [w for w in full if w[2] != "not"]
        for step in range(0, 30):
            mv = lambda ws: [(s + step * 0.1, e + step * 0.1, w) for s, e, w in ws]
            for x, y in ((full, less), (less, full)):
                self.assertEqual(self.two(mv(x), mv(y)), ["I", "will", "not", "vote"], step)

    def test_a_short_marker_is_filled_or_stays(self):
        # review 3 HIGH: a 0.6 s marker over a "not" went away without the "not"
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        for at in (98, 101):                            # before and after the cut
            said = [W(at, at + .3, "I"), W(at + .7, at + 1, "will"), W(at + 1.1, at + 1.7, "not"), W(at + 1.8, at + 2.2, "vote")]
            hole = said[:2] + [pieces._gap_word(at + 1.1, at + 1.7)] + said[3:]
            rel = lambda ws: [dict(w, s=w["s"] - o, e=w["e"] - o) for w in ws]
            for x, y in ((hole, said), (said, hole)):
                self.assertEqual([w["w"] for w in pieces.merge(pp, [x, rel(y)])], ["I", "will", "not", "vote"])
            self.assertIn(pieces.GAP_WORD, [w["w"] for w in pieces.merge(pp, [hole, rel(hole)])])

    def test_a_run_over_the_edge_of_the_shared_audio_is_said_once(self):
        # review 3 HIGH: "I cannot can not vote"; and a real cut said "But I would like to do some" twice
        pp = pieces.plan(200, 100, 20)                  # shared audio from 90 s
        o = pp[1]["start"]
        a = [W(89.4, 89.6, "I"), W(89.7, 90.1, "cannot", 0.5), W(90.8, 91, "vote")]
        b = [W(0, 0.2, "can"), W(0.2, 0.4, "not"), W(90.8 - o, 91 - o, "vote")]
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], ["I", "cannot", "vote"])
        text = "But I would like to do some highlights if you don't mind".split()
        late = 8                                        # the real cut: said before 90 s, heard again 3.7 s late
        a = [W(87.1 + k * 0.2, 87.28 + k * 0.2, w) for k, w in enumerate(text[:late])] \
            + [W(92.8 + k * 0.3, 93.0 + k * 0.3, w) for k, w in enumerate(text[late:])]
        b = [W(0.8 + k * 0.2, 0.98 + k * 0.2, w) for k, w in enumerate(text[:late])] \
            + [W(2.8 + k * 0.3, 3.0 + k * 0.3, w) for k, w in enumerate(text[late:])]
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], text)
        a[late - 1]["e"] = 92.6                         # as in the real cut: the last word drawn out past 90 s
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], text)
        text = text[:late]
        a = [W(87.1 + k * 0.7, 87.6 + k * 0.7, w, 0.7) for k, w in enumerate(text)]
        b = [W(0.78 + k * 0.2, 0.95 + k * 0.2, w) for k, w in enumerate(text)]
        self.assertEqual([w["w"] for w in pieces.merge(pp, [a, b])], text)

    def test_ends_never_go_backward(self):
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [W(99.7, 100.3, "yes"), W(100.3, 100.5, "sir")]
        b = [W(99.45 - o, 99.65 - o, "yes"), W(99.75 - o, 99.95 - o, "sir")]
        got = pieces.merge(pp, [a, b])
        self.assertEqual([w["w"] for w in got], ["yes", "sir"])
        self.assertLessEqual(got[0]["e"], got[1]["e"])
        self.assertTrue(all(w["s"] <= w["e"] for w in got))

    def test_i_do_not_agree_keeps_its_order(self):
        a = [(99.4, 99.5, "I"), (99.6, 99.8, "do"), (99.9, 100.1, "not"), (100.2, 100.5, "agree")]
        for drift in (-0.35, -0.2, 0.2, 0.35):
            b = [(s + drift, e + drift, w) for s, e, w in a]
            self.assertEqual(self.two(a, b), ["I", "do", "not", "agree"])

    def test_a_garbled_reading_does_not_replace_a_clear_one(self):
        # a real cut: piece 1 opened with made-up text over speech piece 0 heard well
        a = [(90 + k * 0.5, 90.4 + k * 0.5, f"a{k}") for k in range(39)]
        b = [(90 + k * 0.5, 90.4 + k * 0.5, f"x{k}") for k in range(39)]
        self.assertEqual(self.two(a, b, 0.95, 0.4), [f"a{k}" for k in range(39)])
        self.assertEqual(self.two(a, b, 0.4, 0.95), [f"x{k}" for k in range(39)])

    def test_near_equal_spellings_in_one_slot_are_one_word(self):
        # L1: "Stewart" in one piece, "Stuart" in the other, same moment: one word, not two
        pp = pieces.plan(200, 100, 20)
        o = pp[1]["start"]
        a = [{"s": 99.0, "e": 99.4, "w": "Senator"}, {"s": 99.6, "e": 100.2, "w": "Stewart"}]
        b = [{"s": 99.0 - o, "e": 99.4 - o, "w": "Senator"}, {"s": 99.75 - o, "e": 100.3 - o, "w": "Stuart"},
             {"s": 100.6 - o, "e": 101.0 - o, "w": "Cousins"}]
        self.assertEqual(len(pieces.merge(pp, [a, b])), 3)


class JoinLeftovers(unittest.TestCase):
    """#206: a repeated word lost at a cut, and two near-spelled words made one."""
    PP = pieces.plan(200, 100, 30)                     # the cut at 100 s, shared audio 85-115 s

    def join(self, a, b):
        """a, b: (start, end, word) as each piece heard it, in the video's time."""
        words = lambda xs, p: [{"s": s - p["start"], "e": e - p["start"], "w": w, "p": 0.9} for s, e, w in xs]   # noqa: E731
        return [w["w"] for w in pieces.merge(self.PP, [words(a, self.PP[0]), words(b, self.PP[1])])]

    def test_one_word_all_through_the_overlap_keeps_every_copy(self):
        for step in (0.6, 0.7, 0.8, 0.95):
            for drift in (-0.25, 0, 0.25):             # how far apart the two clocks are
                for first in (70.0, 70.3, 70.55):
                    said = [first + k * step for k in range(int(60 / step))]
                    a = [(t + drift / 2, t + drift / 2 + 0.3, "Aye.") for t in said if t + 0.15 < 115]
                    b = [(t - drift / 2, t - drift / 2 + 0.3, "Aye.") for t in said if t + 0.15 >= 85]
                    self.assertEqual(len(self.join(a, b)), len(said), (step, drift, first))

    def test_two_near_spelled_words_are_both_kept(self):
        around = [(96, 96.3, "about"), (97, 97.3, "the")], [(103, 103.5, "dollars")]
        for gap in (0.0, 0.05, 0.4):
            for cut_side in (98.0, 100.5):             # both words on one side of the cut, or the other
                a = [*around[0], (cut_side, cut_side + 0.4, "seventy"), *around[1]]
                b = [*around[0], (cut_side + 0.4 + gap, cut_side + 0.9 + gap, "seventeen"), *around[1]]
                self.assertEqual(self.join(a, b), ["about", "the", "seventy", "seventeen", "dollars"], (gap, cut_side))
        # fast speech, and 50 ms words whose length is 0.0499... in floats
        a, b = [*around[0], (98, 98.05, "seventy"), *around[1]], [*around[0], (98.4, 98.45, "seventeen"), *around[1]]
        self.assertEqual(self.join(a, b), ["about", "the", "seventy", "seventeen", "dollars"])
        # said at the same moment: two readings of one word
        a = [*around[0], (98, 98.5, "seventy"), *around[1]]
        b = [*around[0], (98.1, 98.6, "seventeen"), *around[1]]
        self.assertEqual(len(self.join(a, b)), 4)


    def test_one_name_heard_twice_a_moment_apart_is_one_word(self):
        # review: the times only just miss each other, but the clocks can be off by more than that
        around = [(99.3, 99.7, "Senator")], [(100.5, 100.9, "voted.")]
        for later in (0.0, 0.1, 0.2, 0.24, 0.3):
            a = [*around[0], (99.78, 99.98, "Stewart"), *around[1]]
            b = [*around[0], (99.78 + later, 99.98 + later, "Stuart"), *around[1]]
            self.assertEqual(len(self.join(a, b)), 3, later)
            self.assertEqual(len(self.join(b, a)), 3, later)

    def test_two_repeats_at_the_edge_are_not_swapped(self):
        # review: one shifted pair, half inside the edge, beat two exact pairs at it: "two one two one"
        ab = [(114.20, 114.35, "one"), (114.70, 114.78, "two"), (114.81, 114.88, "one")]
        a = [(110, 110.3, "start"), *ab, (114.90, 114.98, "end")]
        b = [(110, 110.3, "start"), *ab[1:], (114.90, 114.98, "end")]
        self.assertEqual(self.join(a, b), ["start", "one", "two", "one", "end"])
        flip = lambda ws: [(200 - e, 200 - s, w) for s, e, w in reversed(ws)]        # noqa: E731  (the other edge)
        self.assertEqual(self.join(flip(b), flip(a)), ["end", "one", "two", "one", "start"])

    def test_words_with_no_probability_are_not_clear(self):
        # saved by an older version: unsure, so one word, as before
        words = lambda xs, p: [{"s": s - p["start"], "e": e - p["start"], "w": w} for s, e, w in xs]        # noqa: E731
        around = [(96, 96.3, "about"), (97, 97.3, "the")], [(103, 103.5, "dollars")]
        got = pieces.merge(self.PP, [words([*around[0], (98, 98.4, "seventy"), *around[1]], self.PP[0]),
                                     words([*around[0], (98.6, 99.1, "seventeen"), *around[1]], self.PP[1])])
        self.assertEqual(len(got), 4)

    def test_two_near_spelled_words_with_the_clocks_apart(self):
        for drift in (-0.3, -0.15, 0.15, 0.3):         # the matched words show it
            a = [(96, 96.3, "about"), (97, 97.3, "the"), (98, 98.4, "seventy"), (103, 103.5, "dollars")]
            b = [(s + drift, e + drift, w) for s, e, w in
                 [(96, 96.3, "about"), (97, 97.3, "the"), (98.45, 98.95, "seventeen"), (103, 103.5, "dollars")]]
            self.assertEqual(self.join(a, b), ["about", "the", "seventy", "seventeen", "dollars"], drift)


class EmptyPiece(unittest.TestCase):
    """#246: a piece with sound but no words was merged as if nobody spoke: up to 30 minutes gone."""

    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.wav = os.path.join(self.t.name, "a.wav")

    def tearDown(self):
        self.t.cleanup()

    def tone(self, silent_from=None, silent_to=None, seconds=180, sr=1000):
        with wave.open(self.wav, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
            for k in range(seconds):
                v = 0 if silent_from is not None and silent_from <= k < silent_to else 3000
                w.writeframes(struct.pack("<hh", v, -v) * (sr // 2))

    def go(self, deaf):
        """deaf(start second, seconds) -> True if that clip comes out with no words."""
        self.calls = 0
        real = pieces.cut

        def cut(src, a, b, dst, **kw):
            self.clip = (a - kw.get("pad", 0), b)
            return real(src, a, b, dst, **kw)

        def fake(path):
            self.calls += 1
            a, b = self.clip
            return [] if deaf(a, b) else [W(k - a + 0.1, k - a + 0.6, f"w{k}") for k in range(max(0, math.ceil(a)), int(b))]
        pieces.cut = cut
        try:
            return pieces.transcribe_in_pieces(self.wav, os.path.join(self.t.name, "w"), fake, log=lambda m: None,
                                               piece=60, overlap=10)
        finally:
            pieces.cut = real

    def test_a_retry_recovers_it(self):
        self.tone()
        words, info = self.go(lambda a, b: a == 55)
        self.assertEqual([w["w"] for w in words], [f"w{k}" for k in range(180)])
        self.assertEqual((info["empty"], info["silent"]), (0, 0))

    def test_no_words_from_any_try_is_a_marker(self):
        self.tone()
        deaf = lambda a, b: b == 125
        words, info = self.go(deaf)
        self.assertEqual(info["empty"], 1)
        g = [w for w in words if w.get("gap")]
        self.assertEqual(len(g), 1)
        self.assertAlmostEqual(g[0]["s"], 65, delta=1.5)
        self.assertAlmostEqual(g[0]["e"], 115, delta=1.5)
        self.assertEqual([w["w"] for w in words if not w.get("gap")],
                         [f"w{k}" for k in list(range(65)) + list(range(115, 180))])
        self.go(deaf)
        self.assertEqual(self.calls, 0)                                # recorded: not heard again on resume

    def test_a_silent_piece_is_no_hole_and_is_done(self):
        self.tone(50, 130)
        deaf = lambda a, b: a == 55
        words, info = self.go(deaf)
        self.assertEqual((info["silent"], info["empty"], self.calls), (1, 0, 3))
        self.assertFalse([w for w in words if w.get("gap")])
        self.go(deaf)
        self.assertEqual(self.calls, 0)

    def test_empty_first_piece(self):
        self.tone()
        words, info = self.go(lambda a, b: a == 0)
        # review HIGH: the retry must not skip the opening
        self.assertEqual(info["empty"], 0)
        self.assertEqual([w["w"] for w in words], [f"w{k}" for k in range(180)])

    def test_retry_words_stay_inside_the_piece(self):
        # review 2 MED: a word in the added silence came out at -0.2 s
        self.tone(seconds=20)
        answers = [[], [W(6.8, 7.3, "opening")]]
        words, _ = pieces.transcribe_in_pieces(self.wav, os.path.join(self.t.name, "w"), lambda path: answers.pop(0),
                                               log=lambda m: None, piece=60, overlap=10)
        self.assertEqual([(w["s"], w["w"]) for w in words], [(0.0, "opening")])

    def test_soft_sound_is_not_silence(self):
        # review HIGH: speech at RMS 31 was saved as silent for good
        for level, silent in ((0, True), (2, True), (31, False)):
            with wave.open(self.wav, "wb") as w:
                w.setnchannels(1); w.setsampwidth(2); w.setframerate(1000)
                w.writeframes(struct.pack("<hh", level, -level) * 1500)
            self.assertEqual(pieces.quiet(self.wav), silent, level)

    def test_cut_with_silence_first(self):
        self.tone(seconds=10)
        dst = os.path.join(self.t.name, "c.wav")
        pieces.cut(self.wav, 0, 4, dst, pad=2)
        with wave.open(dst, "rb") as w:
            self.assertEqual(w.getnframes(), 6000)
            self.assertEqual(w.readframes(2000), bytes(4000))
            self.assertNotEqual(w.readframes(1), bytes(2))


class Settings(unittest.TestCase):
    def test_settings_must_be_finite(self):
        # #246: PIECE_MINUTES=nan sent ten hours through one pass, past MAX_HOURS
        for name, fn in (("PIECE_MINUTES", pieces.piece_seconds), ("OVERLAP_SECONDS", pieces.overlap_seconds)):
            for bad in ("nan", "inf", "-inf", "half") + (("1e307",) if name == "PIECE_MINUTES" else ()):
                old = os.environ.get(name)
                os.environ[name] = bad
                try:
                    with self.assertRaises(ValueError):
                        fn()
                finally:
                    os.environ.pop(name) if old is None else os.environ.__setitem__(name, old)


class SavedPieces(unittest.TestCase):
    """review round 2: saved pieces are reused only for the same settings and the same audio."""

    def setUp(self):
        self.t = tempfile.TemporaryDirectory()
        self.work = os.path.join(self.t.name, "vid.pieces")
        self.calls = []

    def tearDown(self):
        self.t.cleanup()

    def go(self, wav, piece, overlap):
        fake = lambda path: (self.calls.append(path), [{"s": 1.0, "e": 1.5, "w": "word"}])[1]
        return pieces.transcribe_in_pieces(wav, self.work, fake, log=lambda m: None, piece=piece, overlap=overlap)[1]

    def test_fractional_settings_are_not_truncated(self):
        wav = os.path.join(self.t.name, "a.wav")
        numbered_wav(wav, 250, sr=200)
        self.assertEqual(self.go(wav, 100, 20)["reused"], 0)
        self.assertEqual(self.go(wav, 100.9, 20.9)["reused"], 0)          # 100.9/20.9 is not 100/20
        self.assertEqual(self.go(wav, 100.9, 20.9)["reused"], len(pieces.plan(250, 100.9, 20.9)))

    def test_empty_or_wordless_saved_piece_is_redone(self):
        # L9: an empty saved file crashed every retry; a zero-word one was reused as done
        wav = os.path.join(self.t.name, "a.wav")
        numbered_wav(wav, 250, sr=200)
        n = len(pieces.plan(250, 100, 20))
        self.go(wav, 100, 20)
        folder = [d for d in os.listdir(self.work)][0]
        open(os.path.join(self.work, folder, "000.json"), "w").close()                  # empty file
        json.dump({"piece": {}, "words": []}, open(os.path.join(self.work, folder, "001.json"), "w"))
        self.calls.clear()
        info = self.go(wav, 100, 20)
        self.assertEqual((info["reused"], len(self.calls)), (n - 2, 2))
        self.assertEqual(self.go(wav, 100, 20)["reused"], n)                            # now saved properly

    def test_replacement_audio_of_the_same_length_is_not_reused(self):
        wav = os.path.join(self.t.name, "a.wav")
        numbered_wav(wav, 250, sr=200)
        self.go(wav, 100, 20)
        with wave.open(wav, "wb") as w:                                    # same length, other sound
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(200)
            for k in range(250):
                w.writeframes(struct.pack("<h", 1000 + k) * 200)
        self.assertEqual(self.go(wav, 100, 20)["reused"], 0)


try:
    import numpy   # noqa: F401
    import soundfile   # noqa: F401
    HAVE_NP = True
except ImportError:
    HAVE_NP = False

FAKE_SHERPA = r'''
import numpy as np
class SpeakerEmbeddingExtractorConfig:
    def __init__(self, **kw): pass
class _Stream:
    def accept_waveform(self, sr, x): self.x = np.asarray(x)
    def input_finished(self): pass
class SpeakerEmbeddingExtractor:
    dim = 3
    def __init__(self, cfg): pass
    def create_stream(self): return _Stream()
    def compute(self, st):   # a fake voiceprint: the second number the slice starts at, its length, 1
        return [float(st.x[0]) * 32768.0, float(len(st.x)), 1.0]
'''


@unittest.skipUnless(HAVE_NP, "needs numpy and soundfile (the pipeline's own venv)")
class EmbedBounded(unittest.TestCase):
    """embed_sentences.py reads only each sentence's slice of the audio, and the voiceprints match."""

    def embed(self, words, seconds=120):
        """Run the step on these words. Returns (its folder, the segment record, the voiceprints)."""
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        dd, fake = os.path.join(t.name, "diarize"), os.path.join(t.name, "fake")
        for d in (*(os.path.join(dd, x) for x in ("work", "out", "models")), fake):
            os.makedirs(d)
        for p, text in ((os.path.join(dd, ".pipeline-folder"), "pipeline\n"), (os.path.join(fake, "sherpa_onnx.py"), FAKE_SHERPA),
                        (os.path.join(dd, "models", "nemo_en_titanet_large.onnx"), "a model"),
                        (os.path.join(dd, "out", "v.asr.json"), json.dumps({"words": words}))):
            with open(p, "w") as f:
                f.write(text)
        numbered_wav(os.path.join(dd, "work", "v.wav"), seconds)
        p = subprocess.run([sys.executable, os.path.join(HERE, "embed_sentences.py"), "v", "titanet"],
                           env=dict(os.environ, SENATE_DIARIZE_HOME=dd, PYTHONPATH=fake), capture_output=True, text=True)
        self.assertEqual(p.returncode, 0, p.stderr)
        import numpy as np
        with open(os.path.join(dd, "out", "v.titanetsent.seg.json")) as f:
            return dd, json.load(f), np.load(os.path.join(dd, "out", "v.titanetsent.emb.npy"))

    def test_a_marker_gets_no_voiceprint(self):
        say = lambda s, w: {"s": s, "e": s + 0.5, "w": w, "p": 0.9}       # noqa: E731
        hole = {"s": 20.0, "e": 60.0, "w": pieces.GAP_WORD, "p": 0.0, "gap": True}
        _, seg, V = self.embed([say(10, "Good"), say(10.6, "morning."), hole, say(70, "Thank"), say(70.6, "you.")])
        self.assertEqual([w[:2] for w in seg["windows"]], [[10, 11.1], [70, 71.1]])
        self.assertEqual(len(V), 2)
        _, seg, V = self.embed([hole])                       # nothing but a marker: no voices, and a whole file
        self.assertEqual((seg["windows"], V.shape), ([], (0, 3)))

    def test_the_two_files_say_what_they_belong_to(self):
        import run_all
        dd, seg, _ = self.embed([{"s": 1, "e": 2, "w": "Yes.", "p": 0.9}])
        o = lambda x: os.path.join(dd, "out", "v" + x)       # noqa: E731
        self.assertEqual(seg["npy_sha256"], pieces.file_sha256(o(".titanetsent.emb.npy")))
        self.assertEqual(seg["asr_sha256"], pieces.file_sha256(o(".asr.json")))
        self.assertEqual(seg["model_sha256"], pieces.file_sha256(os.path.join(dd, "models", "nemo_en_titanet_large.onnx")))
        run_all.configure({"SENATE_DIARIZE_HOME": dd, "SENATE_AUDIO_ROOT": dd})
        self.assertTrue(run_all.emb_ok("v"))

    def test_slices_match_absolute_times(self):
        with tempfile.TemporaryDirectory() as r:
            dd = os.path.join(r, "diarize")
            for d in ("work", "out", "models"):
                os.makedirs(os.path.join(dd, d))
            open(os.path.join(dd, ".pipeline-folder"), "w").write("pipeline\n")   # what the install step writes
            open(os.path.join(dd, "models", "nemo_en_titanet_large.onnx"), "w").close()
            fake = os.path.join(r, "fake")
            os.makedirs(fake)
            open(os.path.join(fake, "sherpa_onnx.py"), "w").write(FAKE_SHERPA)
            numbered_wav(os.path.join(dd, "work", "v.wav"), 120)
            words = [{"s": k + 0.2, "e": k + 0.8, "w": f"w{k}" + ("." if k % 5 == 4 else ""), "p": 0.9} for k in range(120)]
            json.dump({"words": words}, open(os.path.join(dd, "out", "v.asr.json"), "w"))
            e = dict(os.environ, SENATE_DIARIZE_HOME=dd, PYTHONPATH=fake)
            p = subprocess.run([sys.executable, os.path.join(HERE, "embed_sentences.py"), "v", "titanet"],
                               env=e, capture_output=True, text=True)
            self.assertEqual(p.returncode, 0, p.stderr)
            seg = json.load(open(os.path.join(dd, "out", "v.titanetsent.seg.json")))
            import numpy as np
            V = np.load(os.path.join(dd, "out", "v.titanetsent.emb.npy"))
            self.assertEqual(len(seg["windows"]), 24)
            self.assertEqual(seg["audio_min"], 2.0)
            for (a, b, _), v in zip(seg["windows"], V):
                raw = v / v[2]   # undo the normalizing: back to (start second, samples, 1)
                self.assertEqual(round(raw[0]), int(a))
                self.assertEqual(round(raw[1]), int(b * 16000) - int(a * 16000))


@unittest.skipUnless(HAVE_NP and importlib.util.find_spec("scipy"), "needs numpy, soundfile and scipy (the pipeline's own venv)")
class Voices(unittest.TestCase):
    """name.py on made-up voiceprints: which library it may use, and what a marker is."""
    WORDS = [{"s": k * 1.0, "e": k + 0.9, "w": f"word{k}.", "p": 0.9} for k in range(12)]

    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dd = t.name
        for d in ("work", "out"):
            os.makedirs(os.path.join(self.dd, d))
        self.put(".pipeline-folder", "pipeline\n")
        self.put("audio.txt", "")
        os.makedirs(os.path.join(self.dd, "audio"))
        self.put("audio/.pipeline-folder", "audio\n")
        self.put("work/members.json", json.dumps([{"short": "KRUEGER", "last": "Krueger", "first": "Liz"}]))

    def put(self, name, text):
        with open(os.path.join(self.dd, name), "w") as f:
            f.write(text)

    def name(self, words, model=None, lib_model=None, args=("--use-lib", "out/lib.npz"), people=2):
        """One voice, the library's KRUEGER, on every word. Returns (exit code, the named file, stderr)."""
        import numpy as np
        me, other = np.array([1, 0, 0], dtype=np.float32), np.array([0, 1, 0], dtype=np.float32)
        said = [w for w in words if not w.get("gap")]
        self.put("out/v.asr.json", json.dumps({"asr_seconds": 1, "words": words}))
        self.put("out/v.titanetsent.seg.json", json.dumps({"audio_min": 1, "total_seconds": 1, "sherpa_speakers": None,
                 "windows": [[w["s"], w["e"], 0] for w in said]} | ({"model_sha256": model} if model else {})))
        np.save(os.path.join(self.dd, "out", "v.titanetsent.emb.npy"), np.stack([me] * len(said)) if said else np.zeros((0, 3), np.float32))
        lib = {"KRUEGER": np.array([me, 9], dtype=object), "OTHER": np.array([other, 9], dtype=object)}
        lib = dict(list(lib.items())[:people])
        np.savez(os.path.join(self.dd, "out", "lib.npz"), **lib, **({"_model": np.array(lib_model)} if lib_model else {}))
        p = subprocess.run([sys.executable, "-B", os.path.join(HERE, "name.py"), "--emb", "titanetsent", "--thr", "0.6", "--quiet",
                            *args, "--", "v"], cwd=self.dd, capture_output=True, text=True,
                           env=dict(os.environ, SENATE_DIARIZE_HOME=self.dd, SENATE_AUDIO_ROOT=os.path.join(self.dd, "audio")))
        try:
            with open(os.path.join(self.dd, "out", "v.named.thr0.6.json")) as f:
                return p.returncode, json.load(f), p.stderr
        except FileNotFoundError:
            return p.returncode, None, p.stderr

    def test_only_voiceprints_of_one_model_are_compared(self):
        old = "d51abcf31717ef28162f26acb9d44dd4127c3d44c9b8624f699f3425daca8e77"      # what a file with no record means
        for model, lib_model, used in ((None, None, True), (old, None, True), (None, old, True), ("new", "new", True),
                                       ("new", None, False), (None, "new", False), ("new", "other", False)):
            with self.subTest(model=model, lib_model=lib_model):
                code, d, err = self.name(self.WORDS, model, lib_model)
                self.assertEqual(code, 0, err)
                self.assertEqual({t["name"] for t in d["turns"]}, {"KRUEGER" if used else None})
                self.assertEqual("voice_library" in d["result"], not used)

    def test_a_voiceprint_file_that_is_not_the_records_pair_is_refused(self):
        code, d, err = self.name(self.WORDS, "new", "new")
        self.assertEqual(code, 0, err)
        p = os.path.join(self.dd, "out", "v.titanetsent.seg.json")
        with open(p) as f:
            seg = json.load(f)
        self.put("out/v.titanetsent.seg.json", json.dumps(seg | {"npy_sha256": "0" * 64}))
        r = subprocess.run([sys.executable, "-B", os.path.join(HERE, "name.py"), "--emb", "titanetsent", "--quiet", "--", "v"],
                           cwd=self.dd, capture_output=True, text=True,
                           env=dict(os.environ, SENATE_DIARIZE_HOME=self.dd, SENATE_AUDIO_ROOT=os.path.join(self.dd, "audio")))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("make both again", r.stderr)

    def test_every_voiceprint_writer_names_its_model(self):
        for f in ("embed_sentences.py", "diarize.py"):
            with open(os.path.join(HERE, f)) as fh:
                src = fh.read()
            for key in ('"model_sha256": pieces.file_sha256(f"{H}/models/{EMB}")', '"npy_sha256":'):
                self.assertIn(key, src, f)

    def test_a_library_of_none_or_one(self):
        for people, model, name in ((0, None, None), (0, "new", None), (1, None, "KRUEGER"), (1, "new", None)):
            with self.subTest(people=people, model=model):
                code, d, err = self.name(self.WORDS, model, people=people)
                self.assertEqual(code, 0, err)
                self.assertEqual({t["name"] for t in d["turns"]}, {name})

    def test_a_short_marker_between_two_pauses_has_no_name(self):
        hole = {"s": 16, "e": 17, "w": pieces.GAP_WORD, "p": 0.0, "gap": True}
        _, d, err = self.name([*self.WORDS, hole, *(dict(w, s=w["s"] + 21, e=w["e"] + 21) for w in self.WORDS)])
        self.assertEqual([(t["voice"], t["name"]) for t in d["turns"]], [(0, "KRUEGER"), (None, None), (0, "KRUEGER")], err)

    def test_a_library_never_mixes_models(self):
        code, _, err = self.name(self.WORDS, "new", None, args=("--save-lib", "out/lib.npz"))
        self.assertNotEqual(code, 0)
        self.assertIn("another voice model", err)

    def test_a_marker_is_nobodys_speech(self):
        hole = lambda s, e: {"s": s, "e": e, "w": pieces.GAP_WORD, "p": 0.0, "gap": True}      # noqa: E731
        later = [dict(w, s=w["s"] + 40, e=w["e"] + 40) for w in self.WORDS]
        _, d, err = self.name([*self.WORDS, hole(12, 13), *(dict(w, s=w["s"] + 13, e=w["e"] + 13) for w in self.WORDS), hole(25, 39.5), *later])
        self.assertTrue(d, err)
        self.assertEqual([(t["voice"], t["name"]) for t in d["turns"]], [(0, "KRUEGER"), (None, None), (0, "KRUEGER")])
        self.assertIn(pieces.GAP_WORD, d["turns"][0]["text"])          # one second, inside one voice's speech
        self.assertEqual(d["turns"][1]["text"], pieces.GAP_WORD)       # 14 seconds: a turn with no voice
        _, d, err = self.name([hole(0, 60)])
        self.assertEqual([(t["voice"], t["text"]) for t in d["turns"]], [(None, pieces.GAP_WORD)], err)


class OneFolderName(unittest.TestCase):
    def test_working_folder_is_senate_diarize_home(self):
        # #177 review (Lane E MED): one name for the working folder, read through folders.py
        for f in ("asr.py", "embed_sentences.py", "run_all.py"):
            src = open(os.path.join(HERE, f)).read()
            self.assertNotIn("DIARIZE_DIR", src.replace("SENATE_DIARIZE_HOME", ""), f)
            self.assertIn("folders", src, f)

    def test_over_cap_report_uses_pieces(self):
        # A's over-cap check and report must go through pieces.over_cap
        src = open(os.path.join(HERE, "run_all.py")).read()
        self.assertNotIn("MAX_HOURS and", src)
        self.assertEqual(src.count("pieces.over_cap("), 2)


if __name__ == "__main__":
    unittest.main()
