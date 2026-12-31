"""The machine-transcript exporter (#199): finished, delivered videos -> export format 1 + manifest.
Run: python3 pipeline/audio/test_export_transcripts.py (or the whole folder with unittest discover).

The source data here is pipeline-shaped (out/<id>.meta.json, .asr.json, .named.thr0.6.json,
.manifest.json, out/done/<id>, the Senate info.json and the Assembly clip's media.json) and made to
reproduce lane G's fixtures in test/fixtures/machine-transcripts/, so the Python export can be
compared with them and imported by the Node importer (cross-language test: missing node or
better-sqlite3 FAILS; ALLOW_MISSING_TOOLS=1 makes it a skip on a laptop without npm ci)."""
import glob
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
import testkit  # noqa: E402,F401  (no bytecode writes)
from testkit import Scratch, npy  # noqa: E402
import export_transcripts as ex  # noqa: E402

FIXTURES = os.path.join(ROOT, "test", "fixtures", "machine-transcripts")
COMMIT = "0123456789abcdef0123456789abcdef01234567"
NOW = "2027-01-28T04:15:00-05:00"
# after every fixture date (the joint hearing is Jan 27): a video is never published before its day
import datetime as _dt  # noqa: E402


def epoch(iso):
    return int(_dt.datetime.fromisoformat(iso).timestamp())


ASR_TIME = epoch("2027-01-07T02:15:00-05:00")  # the fixtures' made_at


def fixture(name):
    with open(os.path.join(FIXTURES, name)) as f:
        return json.load(f)


def slurp(path, mode="r"):
    with open(path, mode) as f:
        return f.read()


def load(path):
    with open(path) as f:
        return json.load(f)


def write(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(data, f) if not isinstance(data, (bytes, str)) else f.write(data)


class Source:
    """A scratch main machine holding finished videos, as run_all.py leaves them."""

    def __init__(self):
        self.s = Scratch(now=NOW)
        self.out = os.path.join(self.s.diar, "out")
        os.makedirs(os.path.join(self.out, "done"), exist_ok=True)
        self.archive = os.path.join(self.s.root, "archive")
        os.makedirs(self.archive, exist_ok=True)   # a named Assembly root that is missing is exit 2
        # the install step marks each folder (.pipeline-folder); an unmarked root is exit 2
        write(os.path.join(self.s.audio, ".pipeline-folder"), "audio\n")
        write(os.path.join(self.archive, ".pipeline-folder"), "assembly\n")
        self.export_dir = os.path.join(self.s.root, "exports")

    def close(self):
        self.s.close()

    def finish(self, vid, meta, words, turns=None, guests=None, done=True, asr_extra=None):
        """The outputs run_all.py certifies, then its manifest, then the done marker."""
        o = lambda ext: os.path.join(self.out, vid + ext)  # noqa: E731
        write(o(".asr.json"), {"id": vid, "model": "whisper-large-v3-turbo (mlx)", **(asr_extra or {}), "words": words})
        os.utime(o(".asr.json"), (ASR_TIME, ASR_TIME))
        with open(o(".titanetsent.emb.npy"), "wb") as f:
            f.write(npy())
        write(o(".titanetsent.seg.json"), [])
        if turns is not None:
            write(o(".named.thr0.6.json"), {"result": {}, "turns": turns})
        if guests is not None:
            write(o(".guests.json"), guests)
        write(o(".meta.json"), meta)
        files = sorted(f for f in os.listdir(self.out) if f.startswith(vid + ".") and not f.endswith(".manifest.json"))
        write(o(".manifest.json"), {"id": vid, "files": [{"name": f, "bytes": os.path.getsize(os.path.join(self.out, f))} for f in files]})
        if done:
            open(os.path.join(self.out, "done", vid), "a").close()

    def senate(self, vid, title, date, kind, chamber, duration, turns, published="auto", guests=None, year=None,
               date_source="title", asr_extra=None, session_year=None):
        """published: the upload time (epoch); "auto" = 6 pm on the event date; None = no upload evidence."""
        if published == "auto":
            published = epoch(f"{date}T18:00:00-05:00") if date else None
        info = {"id": vid, "title": title, "duration": duration}
        if published is not None:
            info["timestamp"] = published
        write(os.path.join(self.s.year_dir(year or int(date[:4])), f"{vid}.info.json"), info)
        meta = {"meta_version": 2, "id": vid, "title": title, "hours": round(duration / 3600, 2), "date_source": date_source,
                "chamber": chamber, "kind": kind, "source_id": f"yt:{vid}", "event_date": date,
                "calendar_year": int(date[:4]) if date else None, "session_year": session_year, "term_year": None}
        if date_source is None:
            del meta["date_source"]
        words = [{"s": t["s"], "e": t["e"], "w": "x", "p": 1} for t in turns]
        self.finish(vid, meta, words, turns=turns, guests=guests, asr_extra=asr_extra)

    def rewrite_meta(self, vid, **changes):
        """run_all.py writes new metadata for a video (and its manifest again)."""
        p = os.path.join(self.out, vid + ".meta.json")
        m = load(p)
        m.update(changes)
        write(p, m)
        files = sorted(f for f in os.listdir(self.out) if f.startswith(vid + ".") and not f.endswith(".manifest.json"))
        write(os.path.join(self.out, vid + ".manifest.json"),
              {"id": vid, "files": [{"name": f, "bytes": os.path.getsize(os.path.join(self.out, f))} for f in files]})

    def assembly(self, clip, title, date, kind_dir, view, seconds, words, sha=None, chamber="assembly", hours=1.0):
        d = self.s.add_clip(self.archive, kind_dir, date, clip, hours=hours)
        with open(os.path.join(d, "media.json")) as f:
            m = json.load(f)
        m.update({"name": title, "view_id": str(view), "files": {"mp3": {"file": "audio.mp3", "bytes": 1, "sha256": sha, "seconds": seconds}}})
        write(os.path.join(d, "media.json"), m)
        vid = f"asm-{clip}"
        meta = {"meta_version": 2, "id": vid, "title": title, "hours": hours, "caption_status": "no",
                "clip_dir": os.path.relpath(d, self.archive), "chamber": chamber,
                "kind": {"sessions": "floor", "hearings": "hearing", "events": "event"}[kind_dir],
                "source_id": f"granicus:{clip}", "event_date": date, "calendar_year": int(date[:4]),
                "session_year": None, "term_year": None}
        self.finish(vid, meta, words)

    def change_turn(self, vid, text):
        """A re-run of the naming step: new turns, and run_all.py writes the manifest again."""
        p = os.path.join(self.out, vid + ".named.thr0.6.json")
        with open(p) as f:
            d = json.load(f)
        d["turns"][0]["text"] = text
        write(p, d)
        files = sorted(f for f in os.listdir(self.out) if f.startswith(vid + ".") and not f.endswith(".manifest.json"))
        write(os.path.join(self.out, vid + ".manifest.json"),
              {"id": vid, "files": [{"name": f, "bytes": os.path.getsize(os.path.join(self.out, f))} for f in files]})

    def run(self, **kw):
        kw.setdefault("now", NOW)
        kw.setdefault("pipeline_commit", COMMIT)
        return ex.run(self.export_dir, home=self.s.diar, audio=self.s.audio, assembly=[self.archive], **kw)

    def latest(self):
        with open(os.path.join(self.export_dir, "LATEST")) as f:
            return os.path.join(self.export_dir, f.read().strip())

    def exported(self, source_id):
        with open(os.path.join(self.latest(), source_id.replace(":", "_") + ".machine-transcript.json")) as f:
            return json.load(f)


def turns_from(fix):
    """Named turns (name.py's shape) that reproduce a fixture's segments."""
    out = []
    for s in fix["segments"]:
        sp = s["speaker"]
        t = {"s": s["start_s"], "e": s["end_s"], "voice": int(sp["label"].split("_")[1]), "name": sp["name_guess"],
             "name_source": sp["name_source"], "text": s["text"]}
        if sp["confidence"] is not None:
            t["confidence"] = sp["confidence"]
        out.append(t)
    return out


def fixture_day(src):
    """The four fixture recordings: a Senate floor day, an Assembly clip, a joint hearing filmed twice."""
    sen = fixture("yt_fixtureSen1.machine-transcript.json")
    src.senate("fixtureSen1", sen["media"]["title"], "2027-01-06", "floor", "senate", 600, turns_from(sen),
               published=epoch("2027-01-06T18:30:00-05:00"))
    jnt = fixture("yt_fixtureJnt1.machine-transcript.json")
    src.senate("fixtureJnt1", jnt["media"]["title"], "2027-01-27", "hearing", "joint", 7200, turns_from(jnt),
               published=epoch("2027-01-27T16:00:00-05:00"))
    src.assembly(970001, "Assembly Session 01/06/2027 (rehearsal fixture)", "2027-01-06", "sessions", 7, 900,
                 [{"s": 2, "e": 4, "w": "The", "p": 1}, {"s": 4, "e": 9.5, "w": "House.", "p": 1},
                  {"s": 9.5, "e": 25.25, "w": "Assembly Bill 22.", "p": 1}])
    src.assembly(970002, jnt["media"]["title"], "2027-01-27", "hearings", 8, 7300,
                 [{"s": 65, "e": 80, "w": "Good morning.", "p": 1}, {"s": 3721, "e": 3750, "w": "Thank you.", "p": 1}],
                 chamber="joint")


class Export(unittest.TestCase):
    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    # --- the fixtures, rebuilt from pipeline outputs ------------------------------------------
    def test_senate_exports_match_lane_g_fixtures(self):
        fixture_day(self.src)
        r = self.src.run()
        self.assertEqual(sorted(r["exported"]), ["granicus:970001", "granicus:970002", "yt:fixtureJnt1", "yt:fixtureSen1"])
        for name in ("yt_fixtureSen1.machine-transcript.json", "yt_fixtureJnt1.machine-transcript.json"):
            want = fixture(name)
            got = self.src.exported(want["source_id"])
            with self.subTest(name):
                self.assertEqual(got, want)

    def test_assembly_export(self):
        fixture_day(self.src)
        self.src.run()
        got = self.src.exported("granicus:970001")
        self.assertEqual(got["media"]["url"], "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001")
        self.assertEqual(got["media"]["duration_s"], 900)
        self.assertEqual(got["sitting_id"], "assembly:2027-01-06:floor:regular:1")
        self.assertEqual(got["data_key"]["source_id"], "granicus:970001")
        self.assertTrue(all(s["speaker"]["name_guess"] is None and s["speaker"]["name_source"] is None for s in got["segments"]))
        self.assertEqual([s["text"] for s in got["segments"]], ["The House.", "Assembly Bill 22."])

    def test_joint_hearing_recordings_share_one_sitting(self):
        fixture_day(self.src)
        self.src.run()
        a, b = self.src.exported("yt:fixtureJnt1"), self.src.exported("granicus:970002")
        self.assertEqual(a["sitting_id"], "joint:2027-01-27:hearing:regular:1")
        self.assertEqual(a["sitting_id"], b["sitting_id"])
        self.assertEqual(a["data_key"]["fiscal_year"], "2027-28")
        self.assertEqual(b["data_key"]["chambers"], ["senate", "assembly"])

    def test_manifest_and_generation(self):
        fixture_day(self.src)
        r = self.src.run()
        gen = self.src.latest()
        self.assertRegex(os.path.basename(gen), r"^mt-2027-01-28-0123456$")
        m = load(os.path.join(gen, "manifest.json"))
        self.assertEqual(set(m), {"format", "kind", "generation", "created_at", "files", "counts"})
        self.assertEqual((m["format"], m["kind"], m["generation"]), (1, "machine-transcript-export", os.path.basename(gen)))
        self.assertEqual(m["created_at"], NOW)
        names = sorted(f for f in os.listdir(gen) if f.endswith(".machine-transcript.json"))
        self.assertEqual([f["name"] for f in m["files"]], names)
        for f in m["files"]:
            body = slurp(os.path.join(gen, f["name"]), "rb")
            self.assertEqual(f["bytes"], len(body))
            self.assertEqual(f["sha256"], ex.sha256_hex(body))
            self.assertEqual(f["segments"], json.loads(body)["checks"]["segments"])
        self.assertEqual(m["counts"], {"files": 4, "segments": sum(f["segments"] for f in m["files"])})
        self.assertEqual(r["generation"], os.path.basename(gen))
        self.assertEqual([x for x in os.listdir(self.src.export_dir) if x.startswith(".")], [])  # no staging left

    # --- done means delivered ------------------------------------------------------------------
    def test_half_finished_videos_are_never_exported(self):
        sen = fixture("yt_fixtureSen1.machine-transcript.json")
        t = turns_from(sen)
        self.src.senate("notDone0001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, t)
        os.remove(os.path.join(self.src.out, "done", "notDone0001"))          # not marked done
        self.src.senate("shortFile01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, t)
        with open(os.path.join(self.src.out, "shortFile01.named.thr0.6.json"), "a") as f:
            f.write(" ")                                                       # size differs from manifest
        self.src.senate("halfAsr0001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, t)
        with open(os.path.join(self.src.out, "halfAsr0001.asr.json"), "w") as f:
            f.write('{"words": [')                                             # cut short
        self.src.senate("noManifest1", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, t)
        os.remove(os.path.join(self.src.out, "noManifest1.manifest.json"))
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual(sorted(p["id"] for p in r["pending"]), ["halfAsr0001", "noManifest1", "notDone0001", "shortFile01"])
        self.assertTrue(all(p["reason"] for p in r["pending"]))
        self.assertIsNone(r["generation"])
        self.assertFalse(os.path.exists(os.path.join(self.src.export_dir, "LATEST")))

    def test_no_event_date_is_listed_unexportable(self):
        sen = fixture("yt_fixtureSen1.machine-transcript.json")
        self.src.senate("undated0001", "Senator remarks", None, "event", "senate", 600, turns_from(sen), year=2027)
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual(r["unexportable"], [{"id": "undated0001", "reason": "no event date"}])
        rep = load(os.path.join(self.src.export_dir, "unexportable.json"))
        self.assertEqual(rep["unexportable"], r["unexportable"])

    def test_invalid_youtube_id_is_unexportable(self):
        sen = fixture("yt_fixtureSen1.machine-transcript.json")
        self.src.senate("janFloor", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, turns_from(sen))
        r = self.src.run()
        self.assertEqual([u["id"] for u in r["unexportable"]], ["janFloor"])
        self.assertIn("source id", r["unexportable"][0]["reason"])

    # --- exported once, unless it changed ----------------------------------------------------
    def test_repeat_run_writes_nothing_and_change_exports_only_that_file(self):
        fixture_day(self.src)
        first = self.src.run()
        gen1 = self.src.latest()
        again = self.src.run()
        self.assertIsNone(again["generation"])
        self.assertEqual(again["exported"], [])
        self.assertEqual(len(again["unchanged"]), 4)
        self.assertEqual(self.src.latest(), gen1)
        # one recording's words change: only that file is exported again; the rest are linked
        self.src.change_turn("fixtureSen1", "Good morning. The Senate will come to order, again.")
        third = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(third["exported"], ["yt:fixtureSen1"])
        gen3 = self.src.latest()
        self.assertNotEqual(gen3, gen1)
        self.assertTrue(os.path.isdir(gen1))                                   # older generations kept
        same = "granicus_970001.machine-transcript.json"
        self.assertEqual(slurp(os.path.join(gen1, same), "rb"), slurp(os.path.join(gen3, same), "rb"))
        self.assertEqual(os.stat(os.path.join(gen1, same)).st_ino, os.stat(os.path.join(gen3, same)).st_ino)
        self.assertEqual(first["generation"], os.path.basename(gen1))

    def test_same_day_second_generation_gets_its_own_id(self):
        fixture_day(self.src)
        self.src.run()
        self.src.change_turn("fixtureSen1", "Changed.")
        r = self.src.run()
        self.assertEqual(r["generation"], "mt-2027-01-28-0123456-2")

    def test_a_recording_gone_from_out_drops_out_and_is_listed_retracted(self):
        fixture_day(self.src)
        self.src.run()
        shutil.move(os.path.join(self.src.out, "asm-970001.meta.json"), os.path.join(self.src.s.root, "moved.json"))
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertIsNotNone(r["generation"])          # a retraction alone makes a new generation
        self.assertEqual(r["exported"], [])
        self.assertFalse(os.path.exists(os.path.join(self.src.latest(), "granicus_970001.machine-transcript.json")))
        self.assertEqual([x["source_id"] for x in r["retracted"]], ["granicus:970001"])
        self.assertNotIn("carried", r)

    # --- the field mapping ----------------------------------------------------------------------
    def test_segments_whole_milliseconds_ordered_inside_the_recording(self):
        turns = [{"s": 0.12345, "e": 2.0006, "voice": 0, "name": None, "name_source": None, "text": " one "},
                 {"s": 1.9, "e": 4.0, "voice": 1, "name": None, "name_source": None, "text": "two"},       # overlaps
                 {"s": 4.0, "e": 4.0, "voice": 1, "name": None, "name_source": None, "text": "three"},     # zero length
                 {"s": 5.0, "e": 5.5, "voice": 2, "name": None, "name_source": None, "text": "  "},        # no words
                 {"s": 9.0, "e": 12.5, "voice": 3, "name": None, "name_source": None, "text": "four"}]     # past the end
        self.src.senate("timesTest01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 10, turns)
        self.src.run()
        segs = self.src.exported("yt:timesTest01")["segments"]
        self.assertEqual([(s["i"], s["start_s"], s["end_s"], s["text"]) for s in segs],
                         [(0, 0.123, 2.001, "one"), (1, 2.001, 4.0, "two three"), (2, 9.0, 12.5, "four")])

    def test_long_turns_are_split_under_the_text_limit(self):
        text = " ".join(["word"] * 9000)  # 44,999 characters
        turns = [{"s": 0, "e": 900, "voice": 0, "name": None, "name_source": None, "text": text}]
        self.src.senate("longTurn001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 1000, turns)
        self.src.run()
        segs = self.src.exported("yt:longTurn001")["segments"]
        self.assertGreater(len(segs), 2)
        self.assertTrue(all(len(s["text"]) <= 20000 for s in segs))
        self.assertEqual(" ".join(s["text"] for s in segs), text)
        self.assertEqual((segs[0]["start_s"], segs[-1]["end_s"]), (0, 900))
        self.assertTrue(all(a["end_s"] == b["start_s"] for a, b in zip(segs, segs[1:])))

    def long_turn(self, words, corrected=None):
        ws = [{"s": s, "e": e, "w": w} for s, e, w in words]
        text = corrected or " ".join(w for _, _, w in words)
        named = {"turns": [{"s": words[0][0], "e": words[-1][1], "voice": 3, "name": "GONZALEZ", "name_source": "cue", "text": text}]}
        return ex.senate_segments(named, {}, 5000, ws)

    def test_a_long_turn_is_cut_at_the_engines_word_times(self):
        """4.1.0 test: S10642 was said 352 s into a 365 s segment, so its link opened minutes early."""
        words, t = [], 0.0
        for k in range(12):
            for w in f"Senator Smith moves to discharge Assembly bill number 11 ,5{k:02d} a substitute for Senate bill 10 ,6{k:02d} third reading.".split():
                words.append((t, t + 0.5, w))
                t += 0.5
        segs = self.long_turn(words)
        self.assertGreater(len(segs), 3)
        self.assertTrue(all(s["end_s"] - s["start_s"] <= 30 for s in segs))
        self.assertTrue(all(s["speaker"]["name_guess"] == "GONZALEZ" for s in segs))
        self.assertEqual(" ".join(s["text"] for s in segs), ex.join_pieces(" ".join(w for _, _, w in words)))
        hit = next(s for s in segs if "10,611" in s["text"])
        said = next(a for a, _, w in words if w == ",611")
        self.assertTrue(hit["start_s"] <= said <= hit["end_s"] and said - hit["start_s"] < 30)

    def test_a_cut_never_falls_inside_a_bill_number(self):
        for before, after in [("10", ",642"), ("Print", "10642"), ("number", "eleven"), ("thousand", "six"), ("S", "-1242A"),
                              ("S.", "1234"), ("No.", "12"), ("Senate", "bill"), ("long", "-term"), ("1086", "D"), ("hundred", "and"), ("642", "A.")]:
            self.assertFalse(ex.can_cut(before, after), (before, after))
        for before, after in [("reading.", "Senator"), ("yes", "Thank"), ("agenda", "The")]:
            self.assertTrue(ex.can_cut(before, after), (before, after))
        # no pause at all, and numbers everywhere: words are kept, whatever the length
        words = [(k * 1.0, k + 1.0, "10642") for k in range(80)]
        self.assertEqual(len(self.long_turn(words)), 1)

    def test_a_corrected_turn_is_cut_only_where_its_words_match(self):
        words = [(k * 1.0, k * 1.0 + 0.8, f"word{k}" + ("." if k % 12 == 11 else "")) for k in range(60)]
        fixed = " ".join("O'Mara" if k == 12 else w for k, (_, _, w) in enumerate(words))
        segs = self.long_turn(words, corrected=fixed)
        self.assertEqual(" ".join(s["text"] for s in segs), fixed)
        self.assertGreater(len(segs), 1)
        for s in segs[1:]:
            self.assertEqual(s["start_s"], float(re.match(r"word(\d+)", s["text"]).group(1)))

    def test_a_short_turn_is_not_cut(self):
        words = [(k * 1.0, k + 0.9, "yes.") for k in range(29)]
        self.assertEqual(len(self.long_turn(words)), 1)

    def test_speaker_names(self):
        base = {"voice": 0, "name_source": "cue"}
        turns = [dict(base, s=0, e=1, name="Gianaris", text="a"),
                 dict(base, s=1, e=2, name="PRESIDING", text="b"),
                 dict(base, s=2, e=3, name="GUEST Surika Kapoor", text="c"),
                 dict(base, s=3, e=4, name="GUEST Somebody Else", text="d"),
                 dict(base, s=4, e=5, name=None, name_source=None, text="e"),
                 dict(base, s=5, e=6, name="Krueger", name_source="voiceprint", text="f", confidence=0.71234),
                 dict(base, s=6, e=7, name="Somebody", name_source="guess", text="g")]
        guests = {"guests": [{"label": "GUEST Surika Kapoor", "verified": True, "official": "Sarika Kapoor"},
                             {"label": "GUEST Somebody Else", "verified": False}]}
        self.src.senate("namesTest01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 10, turns, guests=guests)
        self.src.run()
        sp = [s["speaker"] for s in self.src.exported("yt:namesTest01")["segments"]]
        self.assertEqual([(x["name_guess"], x["name_source"]) for x in sp],
                         [("Gianaris", "cue"), (None, None), ("Sarika Kapoor", "cue"), (None, None), (None, None),
                          ("Krueger", "voiceprint"), (None, None)])
        self.assertEqual(sp[5]["confidence"], 0.712)
        self.assertTrue(all(x["label"] == "SPEAKER_00" for x in sp))

    def test_nothing_private_is_exported(self):
        fixture_day(self.src)
        self.src.run()
        gen = self.src.latest()
        for f in os.listdir(gen):
            text = slurp(os.path.join(gen, f))
            with self.subTest(f):
                for bad in ("clip_dir", "caption_status", "date_source", "meta_version", '"id"', '"hours"',
                            self.src.s.root, self.src.archive, "/Users/", "/Volumes/"):
                    self.assertNotIn(bad, text)
        rec = self.src.exported("yt:fixtureSen1")
        self.assertEqual(set(rec), {"format", "kind_of_text", "label", "source_id", "sitting_id", "data_key", "media", "asr", "segments", "checks"})

    def test_a_private_string_in_metadata_makes_it_unexportable(self):
        sen = fixture("yt_fixtureSen1.machine-transcript.json")
        self.src.senate("privTitle01", "Senate Session 01/06/2027 /Users/someone/x", "2027-01-06", "floor", "senate", 600, turns_from(sen))
        r = self.src.run()
        self.assertEqual([u["id"] for u in r["unexportable"]], ["privTitle01"])
        self.assertIn("file path", r["unexportable"][0]["reason"])

    def test_checks_follow_the_documented_python_snippet(self):
        segs = fixture("yt_fixtureSen1.machine-transcript.json")["segments"]
        self.assertEqual(ex.content_sha256(segs), fixture("yt_fixtureSen1.machine-transcript.json")["checks"]["content_sha256"])
        emoji = [{"i": 0, "start_s": 0, "end_s": 1, "text": "café \U0001F600", "speaker": {"label": None, "name_guess": None, "name_source": None, "confidence": None}}]
        self.assertEqual(ex.checks(emoji)["chars"], 6)

    def test_pipeline_commit_and_made_at(self):
        fixture_day(self.src)
        self.src.run(pipeline_commit=None)
        a = self.src.exported("yt:fixtureSen1")["asr"]
        self.assertIsNone(a["pipeline_commit"])
        self.assertEqual(a["made_at"], "2027-01-07T02:15:00-05:00")
        self.assertEqual((a["engine"], a["language"], a["chunked"]), ("whisper-large-v3-turbo (mlx)", "en", False))

    def test_cli(self):
        fixture_day(self.src)
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT)
        r = subprocess.run(self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out", self.src.export_dir]),
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("exported 4", r.stdout)
        self.assertTrue(os.path.basename(self.src.latest()).startswith("mt-2027-01-28-0123456"))


def one_turn(voice=0, s=0, e=5, text="Good morning."):
    return {"s": s, "e": e, "voice": voice, "name": None, "name_source": None, "text": text}


class KnownDates(unittest.TestCase):
    """Only a known date (from the title, or an official list) is published; a guess waits (#177 review)."""

    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    def test_upload_date_guess_is_held_back_as_pending_with_a_reason(self):
        # uploaded Dec 31 2026 at 10 pm New York: Jan 1 in UTC. A guess, never published.
        self.src.senate("uploadGuess", "Senator remarks", "2027-01-01", "event", "senate", 600, [one_turn()],
                        published=epoch("2026-12-31T22:00:00-05:00"), date_source="upload", year=2026)
        r = self.src.run(now="2027-01-02T04:15:00-05:00")
        self.assertEqual(r["exported"], [])
        self.assertIsNone(r["generation"])
        self.assertEqual([p["id"] for p in r["pending"]], ["uploadGuess"])
        self.assertIn("upload", r["pending"][0]["reason"])
        rep = load(os.path.join(self.src.export_dir, "unexportable.json"))
        self.assertEqual(rep["pending"], r["pending"])

    def test_no_stated_date_source_is_held_back(self):
        self.src.senate("noDateSrc01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        date_source=None)
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual([p["id"] for p in r["pending"]], ["noDateSrc01"])

    def test_title_date_dec_31_evening_stays_in_the_2025_session(self):
        self.src.senate("decEveFloor", "Senate Session 12/31/2026", "2026-12-31", "floor", "senate", 600, [one_turn()],
                        published=epoch("2026-12-31T22:30:00-05:00"), year=2026)
        r = self.src.run(now="2027-01-01T04:15:00-05:00")
        self.assertEqual(r["exported"], ["yt:decEveFloor"])
        rec = self.src.exported("yt:decEveFloor")
        self.assertEqual((rec["data_key"]["session_year"], rec["data_key"]["calendar_year"]), (2025, 2026))
        self.assertEqual(rec["media"]["published_at"], "2026-12-31T22:30:00-05:00")
        self.assertTrue(rec["sitting_id"].startswith("senate:2026-12-31:"))

    def test_a_2027_dated_video_seen_before_its_day_is_not_published_early(self):
        self.src.senate("earlyFloor1", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        r = self.src.run(now="2026-12-31T23:00:00-05:00")
        self.assertEqual(r["exported"], [])
        self.assertEqual([p["id"] for p in r["pending"]], ["earlyFloor1"])
        self.assertIn("after today", r["pending"][0]["reason"])
        r = self.src.run(now="2027-01-07T04:15:00-05:00")
        self.assertEqual(r["exported"], ["yt:earlyFloor1"])
        self.assertEqual(self.src.exported("yt:earlyFloor1")["data_key"]["session_year"], 2027)

    def test_metadata_session_year_that_disagrees_with_the_clock_is_unexportable(self):
        self.src.senate("wrongYear01", "Senate Session 12/30/2026", "2026-12-30", "floor", "senate", 600, [one_turn()],
                        session_year=2027, year=2026)
        r = self.src.run(now="2027-01-01T04:15:00-05:00")
        self.assertEqual([u["id"] for u in r["unexportable"]], ["wrongYear01"])
        self.assertIn("session clock", r["unexportable"][0]["reason"])


class Retraction(unittest.TestCase):
    """A record this run cannot vouch for drops out of the next generation and is listed (#177 review)."""

    def setUp(self):
        self.src = Source()
        fixture_day(self.src)
        self.src.run()

    def tearDown(self):
        self.src.close()

    def test_a_record_whose_date_becomes_a_guess_is_retracted(self):
        self.src.rewrite_meta("fixtureSen1", date_source="upload")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        gen = self.src.latest()
        self.assertFalse(os.path.exists(os.path.join(gen, "yt_fixtureSen1.machine-transcript.json")))
        self.assertEqual(len([f for f in os.listdir(gen) if f.endswith(".machine-transcript.json")]), 3)
        self.assertEqual([x["source_id"] for x in r["retracted"]], ["yt:fixtureSen1"])
        self.assertIn("upload", r["retracted"][0]["reason"])
        rep = load(os.path.join(self.src.export_dir, "unexportable.json"))
        self.assertEqual(rep["retracted"], r["retracted"])

    def test_a_record_that_becomes_unexportable_is_retracted(self):
        self.src.rewrite_meta("fixtureSen1", title="Senate Session 01/06/2027 /Users/someone/x")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertFalse(os.path.exists(os.path.join(self.src.latest(), "yt_fixtureSen1.machine-transcript.json")))
        self.assertEqual([x["source_id"] for x in r["retracted"]], ["yt:fixtureSen1"])

    def test_nothing_retracted_when_nothing_changed(self):
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(r["retracted"], [])
        self.assertIsNone(r["generation"])


class SittingKey(unittest.TestCase):
    """Recordings are one sitting only when their title topics are the same (#177 review)."""

    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    def test_education_and_higher_education_are_two_sittings(self):
        self.src.senate("eduHearing1", "Joint Legislative Budget Hearing on Education", "2027-02-03", "hearing", "joint",
                        600, [one_turn()])
        self.src.senate("higherEdHr1", "Joint Legislative Budget Hearing on Higher Education", "2027-02-03", "hearing",
                        "joint", 600, [one_turn()])
        r = self.src.run(now="2027-02-04T04:15:00-05:00")
        self.assertEqual(r["unexportable"], [])
        a, b = self.src.exported("yt:eduHearing1"), self.src.exported("yt:higherEdHr1")
        self.assertNotEqual(a["sitting_id"], b["sitting_id"])

    def test_a_title_with_no_topic_does_not_join_a_sitting_that_has_one(self):
        self.src.senate("financeCmte", "Senate Standing Committee on Finance", "2027-01-13", "committee", "senate",
                        600, [one_turn()])
        self.src.senate("bareCmte001", "Senate Committee Meeting", "2027-01-13", "committee", "senate", 600, [one_turn()])
        r = self.src.run(now="2027-01-14T04:15:00-05:00")
        self.assertEqual(r["exported"], ["yt:financeCmte"])
        self.assertEqual([u["id"] for u in r["unexportable"]], ["bareCmte001"])

    # #241: old metadata says "joint"; the record says senate, stays public and apart from the others
    def test_a_joint_meeting_of_senate_committees_is_a_senate_sitting_of_its_own(self):
        for vid, t in (("financeOnly", "Senate Standing Committee on Finance - 01/13/2027"),
                       ("transpOnly1", "Senate Standing Committee on Transportation - 01/13/2027"),
                       ("jointNamed1", "Joint Senate Standing Committee on Finance, Transportation and Corporations - 01/13/2027"),
                       ("jointBare01", "Joint Senate Standing Committee Meeting - 01/13/2027")):
            self.src.senate(vid, t, "2027-01-13", "committee", "joint" if vid.startswith("joint") else "senate", 600, [one_turn()])
        r = self.src.run(now="2027-01-14T04:15:00-05:00")
        self.assertEqual(r["unexportable"], [])
        recs = [self.src.exported(f"yt:{v}") for v in ("financeOnly", "transpOnly1", "jointNamed1", "jointBare01")]
        self.assertEqual({x["data_key"]["chamber"] for x in recs}, {"senate"})
        self.assertEqual({tuple(x["data_key"]["chambers"]) for x in recs}, {("senate",)})
        self.assertEqual(len({x["sitting_id"] for x in recs}), 4)

    def test_a_two_house_meeting_filmed_twice_stays_one_sitting(self):
        self.src.senate("housingSen1", "Joint Standing Committee on Housing, Assembly - 01/13/2027", "2027-01-13", "committee", "joint", 600, [one_turn()])
        self.src.senate("housingSen2", "Joint Committee on Housing - 01/13/2027", "2027-01-13", "committee", "joint", 600, [one_turn()])
        self.src.run(now="2027-01-14T04:15:00-05:00")
        a, b = (self.src.exported(f"yt:{v}") for v in ("housingSen1", "housingSen2"))
        self.assertEqual((a["data_key"]["chamber"], a["sitting_id"]), ("joint", b["sitting_id"]))

    def test_moving_the_joint_meetings_takes_nothing_back(self):
        """The day as it was published before #241 (joint records apart, in the generation and in
        sittings.json), then the first export with this code."""
        plain, joint, named = ("plainCmte01", "jointBare02", "financeCmt2")
        self.src.senate(plain, "Senate Standing Committee Meeting - 01/13/2027", "2027-01-13", "committee", "senate", 600, [one_turn()])
        self.src.senate(joint, "Joint Senate Standing Committee Meeting - 01/13/2027", "2027-01-13", "committee", "joint", 600, [one_turn()])
        self.src.senate("floorDay001", "Senate Session 01/13/2027", "2027-01-13", "floor", "senate", 600, [one_turn()])
        real, ex.titles.joint_committees = ex.titles.joint_committees, lambda *a: False      # the rule before #241
        try:
            first = self.src.run(now="2027-01-14T04:15:00-05:00")
        finally:
            ex.titles.joint_committees = real
        self.assertEqual(self.src.exported(f"yt:{joint}")["sitting_id"], "joint:2027-01-13:committee:regular:1")
        self.src.senate(named, "Senate Standing Committee on Finance - 01/13/2027", "2027-01-13", "committee", "senate", 600, [one_turn()])
        r = self.src.run(now="2027-01-15T04:15:00-05:00")
        self.assertEqual((len(first["exported"]), r["retracted"], r["unexportable"]), (3, [], []))
        self.assertEqual({v: self.src.exported(f"yt:{v}")["sitting_id"][-1] for v in (plain, joint, named)}, {plain: "1", joint: "2", named: "3"})
        self.assertEqual(self.src.exported(f"yt:{joint}")["data_key"]["chamber"], "senate")

    def test_two_parts_of_one_floor_session_are_one_sitting(self):
        self.src.senate("floorPart01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        self.src.senate("floorPart02", "Senate Session 01/06/2027 Part 2", "2027-01-06", "floor", "senate", 600, [one_turn()])
        self.src.run()
        self.assertEqual(self.src.exported("yt:floorPart01")["sitting_id"], self.src.exported("yt:floorPart02")["sitting_id"])


class SmallFixes(unittest.TestCase):
    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    def test_text_past_the_listed_duration_keeps_its_own_speaker(self):
        turns = [one_turn(0, 0, 5, "first"), one_turn(1, 12, 14, "second")]
        self.src.senate("pastTheEnd1", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 10, turns)
        self.src.run()
        rec = self.src.exported("yt:pastTheEnd1")
        self.assertEqual([(s["text"], s["speaker"]["label"]) for s in rec["segments"]],
                         [("first", "SPEAKER_00"), ("second", "SPEAKER_01")])
        self.assertEqual(rec["media"]["duration_s"], 14)

    def test_asr_pieces_mark_the_record_chunked(self):
        self.src.senate("piecesAsr01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        asr_extra={"pieces": {"count": 3, "piece_seconds": 1800, "overlap_seconds": 20}})
        self.src.senate("chunkedOld1", "Senate Session 01/07/2027", "2027-01-07", "floor", "senate", 600, [one_turn()],
                        asr_extra={"chunked": True})
        self.src.senate("wholeAsr001", "Senate Session 01/08/2027", "2027-01-08", "floor", "senate", 600, [one_turn()])
        self.src.run(now="2027-01-09T04:15:00-05:00")
        self.assertEqual([self.src.exported(f"yt:{v}")["asr"]["chunked"] for v in ("piecesAsr01", "chunkedOld1", "wholeAsr001")],
                         [True, True, False])


class StraySpaces(unittest.TestCase):
    """The speech engine's word pieces, joined with spaces, read as words again."""

    def test_pieces_are_joined(self):
        for heard, want in (
                ("Assembly number 11 ,560 by", "Assembly number 11,560 by"),
                ("S -1242A and A -S -1", "S-1242A and A-S-1"),
                ("a long -term, three -quarters share", "a long-term, three-quarters share"),
                ("a 7 .8 % increase", "a 7.8% increase"),
                ("$1 ,234 ,567", "$1,234,567"), ("I .S. 57", "I.S. 57"),
                ("Senator O 'Mara, ma 'am, five o 'clock", "Senator O'Mara, ma'am, five o'clock")):
            self.assertEqual(ex.join_pieces(heard), want)

    def test_real_spaces_stay(self):
        for same in ("So I think - Like that", "April 8, 2025", "PS 37, 251, 156", "he said 'yes' twice", "Good morning, everyone."):
            self.assertEqual(ex.join_pieces(same), same)


class Round2(unittest.TestCase):
    """Fable review, round 2 (#177 review): empty is not done, transient states keep the last
    published version, the manifest is the published set, sittings and ordinals hold still."""

    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    def files_in(self, gen):
        return sorted(f for f in os.listdir(gen) if f.endswith(".machine-transcript.json"))

    def many(self, n, day="2027-01-06"):
        for k in range(n):
            self.src.senate(f"manyVid{k:04d}", f"Senate Standing Committee on Topic{chr(97 + k)}", day, "committee",
                            "senate", 600, [one_turn()])

    # HIGH: an empty or unreadable out/ never retracts everything
    def test_an_empty_out_folder_is_exit_2_and_writes_nothing(self):
        fixture_day(self.src)
        self.src.run()
        before = self.src.latest()
        for f in os.listdir(self.src.out):
            if f.endswith(".meta.json"):
                shutil.move(os.path.join(self.src.out, f), os.path.join(self.src.s.root, f))
        with self.assertRaises(ex.InputMissing):
            self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(self.src.latest(), before)

    def test_cli_empty_out_and_missing_audio_are_exit_2(self):
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT)
        cmd = [sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out", self.src.export_dir]
        r = subprocess.run(self.src.s.sandboxed(cmd), env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("empty", r.stderr)
        fixture_day(self.src)
        r = subprocess.run(self.src.s.sandboxed(cmd + ["--audio", os.path.join(self.src.s.root, "nonexistent")]),
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(os.path.join(self.src.export_dir, "LATEST")))

    def test_a_mass_drop_is_refused_without_the_flag(self):
        self.many(8)
        self.src.run()
        before = self.src.latest()
        for k in range(6):
            shutil.move(os.path.join(self.src.out, f"manyVid{k:04d}.meta.json"), os.path.join(self.src.s.root, f"m{k}.json"))
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertIsNone(r["generation"])
        self.assertTrue(r["refused"])
        self.assertEqual(self.src.latest(), before)
        rep = load(os.path.join(self.src.export_dir, "unexportable.json"))
        self.assertIn("refused", rep)
        r = self.src.run(now="2027-01-29T04:20:00-05:00", allow_mass_retract=True)
        self.assertIsNotNone(r["generation"])
        self.assertEqual(len(self.files_in(self.src.latest())), 2)
        self.assertIs(load(os.path.join(self.src.latest(), "manifest.json"))["allow_mass_retract"], True)

    def test_dropping_every_record_is_a_mass_drop(self):
        self.many(1)
        self.src.senate("otherVid001", "Senate Session 01/07/2027", "2027-01-07", "floor", "senate", 600, [one_turn()])
        self.src.run()
        for v in ("manyVid0000", "otherVid001"):
            self.src.rewrite_meta(v, date_source="upload")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertTrue(r["refused"])
        self.assertIsNone(r["generation"])

    def test_one_definite_drop_needs_no_flag_and_only_the_retracted_list_is_new(self):
        self.many(8)
        self.src.run()
        shutil.move(os.path.join(self.src.out, "manyVid0000.meta.json"), os.path.join(self.src.s.root, "m.json"))
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertFalse(r["refused"])
        man = load(os.path.join(self.src.latest(), "manifest.json"))
        self.assertEqual(set(man), {"format", "kind", "generation", "created_at", "files", "counts", "retracted", "retracted_from"})
        self.assertEqual(len(man["files"]), 7)
        self.assertEqual(man["retracted_from"], 8)                # what the generation before held

    # MED: a transient state keeps the last published version
    def test_a_transient_pending_keeps_the_published_record(self):
        fixture_day(self.src)
        self.src.run()
        old = slurp(os.path.join(self.src.latest(), "yt_fixtureSen1.machine-transcript.json"))
        with open(os.path.join(self.src.out, "fixtureSen1.asr.json"), "a") as f:
            f.write(" ")                                  # still growing: not the size the manifest lists
        self.src.change_turn("fixtureJnt1", "Changed.")   # something else changes, so a generation is written
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(r["retracted"], [])
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:fixtureSen1"])
        self.assertEqual(slurp(os.path.join(self.src.latest(), "yt_fixtureSen1.machine-transcript.json")), old)
        man = load(os.path.join(self.src.latest(), "manifest.json"))
        self.assertEqual(len(man["files"]), 4)
        self.assertEqual(load(os.path.join(self.src.export_dir, "unexportable.json"))["kept"], r["kept"])

    def test_words_from_another_sound_are_not_published_with_its_details(self):
        # review: the old transcript went out with the new sound's hash and length
        fixture_day(self.src)
        sen, asm = "fixtureSen1", "asm-970001"
        sound = os.path.join(self.src.s.year_dir(2027), sen + ".m4a")
        media = glob.glob(os.path.join(self.src.archive, "sessions", "2027", "*c970001", "media.json"))[0]
        info = os.path.join(self.src.s.year_dir(2027), sen + ".info.json")
        write(sound, "the sound")
        m = load(media)
        m["files"]["mp3"]["sha256"] = "a" * 64
        write(media, m)

        def made_from(vid, sha, **more):
            p = os.path.join(self.src.out, vid + ".asr.json")
            write(p, load(p) | {"source_sha256": sha, "source_bytes": 9, "source_mtime_ns": 1, **more})
            os.utime(p, (ASR_TIME, ASR_TIME))
            self.src.rewrite_meta(vid)

        def replace_sound():
            with open(sound, "w") as f:
                f.write("new sound")

        def other_kind_beside_it():                          # the old file stays, as a kind the batch looks at later
            os.replace(sound, sound[:-3] + "webm")
            replace_sound()

        def replace_clip():
            d = load(media)
            d["files"]["mp3"].update(sha256="b" * 64, seconds=999)
            write(media, d)
        kept = [slurp(p, "rb") for p in (sound, media, info)]
        n = 0
        for recorded in (True, False):
            if recorded:
                made_from(sen, ex.sha256_hex(b"the sound"), source_seconds=600)
                made_from(asm, "a" * 64)
            else:                                            # words from before this was recorded: as always
                for vid in (sen, asm):
                    p = os.path.join(self.src.out, vid + ".asr.json")
                    write(p, {k: v for k, v in load(p).items() if not k.startswith("source_")})
                    os.utime(p, (ASR_TIME, ASR_TIME))
                    self.src.rewrite_meta(vid)
            for sid, change in (("yt:" + sen, replace_sound), ("yt:" + sen, other_kind_beside_it), ("yt:" + sen, lambda: write(info, load(info) | {"duration": 1200})),
                                ("granicus:970001", replace_clip)):
                with self.subTest(recorded=recorded, sid=sid):
                    self.src.run()
                    old = self.src.exported(sid)
                    self.assertEqual(self.src.run()["kept"], [])
                    change()
                    n += 1
                    self.src.change_turn("fixtureJnt1", f"Changed {n}.")
                    r = self.src.run()
                    self.assertEqual((r["retracted"], [k["source_id"] for k in r["kept"]]), ([], [sid] if recorded else []))
                    self.assertEqual(self.src.exported(sid) == old, recorded or change in (replace_sound, other_kind_beside_it))
                if os.path.exists(sound[:-3] + "webm"):
                    os.rename(sound[:-3] + "webm", os.path.join(self.src.s.root, "aside.webm"))
                for p, data in zip((sound, media, info), kept):
                    with open(p, "wb") as f:
                        f.write(data)

    def test_replaced_sound_is_seen_with_its_info_json_in_another_folder(self):
        # review: the folder with the info.json had no sound, so the sound was not looked at
        self.src.senate("a", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        here, there = self.src.s.year_dir(2027), self.src.s.year_dir(2028)
        words = os.path.join(self.src.out, "a.asr.json")
        write(words, load(words) | {"source_sha256": ex.sha256_hex(b"old"), "source_bytes": 3, "source_mtime_ns": 1})
        write(os.path.join(here, "a.m4a"), "old")
        os.replace(os.path.join(here, "a.info.json"), os.path.join(there, "a.info.json"))
        audio = os.path.dirname(here)
        self.assertIsNone(ex.other_sound("a", self.src.out, audio, [], {}))
        write(os.path.join(here, "a.m4a"), "new")
        self.assertIn("not the one", ex.other_sound("a", self.src.out, audio, [], {}))
        info = os.path.join(there, "a.info.json")
        os.replace(info, os.path.join(self.src.s.root, "a.info.json"))              # none anywhere
        self.assertIn("not the one", ex.other_sound("a", self.src.out, audio, [], {}))

    def test_sound_and_details_come_from_one_year_folder(self):
        self.src.senate("a", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        words = os.path.join(self.src.out, "a.asr.json")
        write(words, load(words) | {"source_sha256": ex.sha256_hex(b"old"), "source_bytes": 3, "source_mtime_ns": 1})
        info = load(os.path.join(self.src.s.year_dir(2027), "a.info.json"))
        for y, sound in ((2027, "old"), (2028, "new")):
            write(os.path.join(self.src.s.year_dir(y), "a.m4a"), sound)
            write(os.path.join(self.src.s.year_dir(y), "a.info.json"), info | {"upload_date": f"{y}0201"})
        audio, listed = os.path.dirname(self.src.s.year_dir(2027)), os.path.join(self.src.s.year_dir(2028), "done.txt")
        self.assertEqual(ex.senate_info(audio, "a")["upload_date"], "20280201")
        self.assertIn("not the one", ex.other_sound("a", self.src.out, audio, [], {}))
        write(os.path.join(self.src.s.year_dir(2027), "done.txt"), "youtube a\n")       # 2028 is still downloading
        write(listed, "")
        self.assertEqual(ex.senate_info(audio, "a")["upload_date"], "20270201")
        self.assertIsNone(ex.other_sound("a", self.src.out, audio, [], {}))

    def test_a_clip_under_two_roots_is_read_where_its_sound_is(self):
        roots = [os.path.join(self.src.s.root, r) for r in ("one", "two")]
        for n, r in enumerate(roots):
            os.makedirs(os.path.join(r, "c"))
            write(os.path.join(r, "c", "media.json"), {"n": n})
        self.assertEqual(ex.clip_media(roots, "c"), {"n": 0})
        write(os.path.join(roots[1], "c", "audio.mp3"), "sound")
        self.assertEqual(ex.clip_media(roots, "c"), {"n": 1})

    def test_not_marked_done_any_more_is_transient(self):
        fixture_day(self.src)
        self.src.run()
        os.rename(os.path.join(self.src.out, "done", "fixtureSen1"), os.path.join(self.src.s.root, "done-moved"))
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(r["retracted"], [])
        self.assertIsNone(r["generation"])               # nothing changed in the published set

    # MED: continuation suffixes and joint hearing topic lists
    def test_continued_and_pt_2_are_one_sitting(self):
        self.src.senate("floorCont01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        self.src.senate("floorCont02", "Senate Session 01/06/2027 - Continued", "2027-01-06", "floor", "senate", 600, [one_turn()])
        self.src.senate("floorCont03", "Senate Session 01/06/2027 Pt. 2", "2027-01-06", "floor", "senate", 600, [one_turn()])
        r = self.src.run()
        self.assertEqual(r["unexportable"], [])
        ids = {self.src.exported(f"yt:floorCont0{k}")["sitting_id"] for k in (1, 2, 3)}
        self.assertEqual(len(ids), 1)

    def test_joint_topic_list_and_single_topic_are_one_sitting(self):
        self.src.senate("jointHlth01", "Joint Legislative Budget Hearing Topic Health/Medicaid", "2027-02-03", "hearing",
                        "joint", 600, [one_turn()])
        self.src.assembly(970101, "Joint Legislative Budget Hearing - Health", "2027-02-03", "hearings", 8, 600,
                          [{"s": 1, "e": 2, "w": "Hello.", "p": 1}], chamber="joint")
        self.src.senate("jointEdu001", "Joint Legislative Budget Hearing on Education", "2027-02-03", "hearing", "joint",
                        600, [one_turn()])
        self.src.senate("jointHiEd01", "Joint Legislative Budget Hearing on Higher Education", "2027-02-03", "hearing",
                        "joint", 600, [one_turn()])
        r = self.src.run(now="2027-02-04T04:15:00-05:00")
        self.assertEqual(r["unexportable"], [])
        e = self.src.exported
        self.assertEqual(e("yt:jointHlth01")["sitting_id"], e("granicus:970101")["sitting_id"])
        self.assertEqual(len({e(f"yt:{v}")["sitting_id"] for v in ("jointHlth01", "jointEdu001", "jointHiEd01")}), 3)

    # LOW: ordinals hold still
    def test_ordinals_are_stable_when_a_later_sitting_sorts_first(self):
        self.src.senate("zebraHear01", "Senate Standing Committee on Transportation", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        self.src.run(now="2027-02-04T04:15:00-05:00")
        first = self.src.exported("yt:zebraHear01")["sitting_id"]
        self.src.senate("alphaHear01", "Senate Standing Committee on Aging", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        self.src.run(now="2027-02-05T04:15:00-05:00")
        self.assertEqual(self.src.exported("yt:zebraHear01")["sitting_id"], first)
        self.assertNotEqual(self.src.exported("yt:alphaHear01")["sitting_id"], first)

    # LOW: only allowed source/kind pairs
    def test_a_youtube_video_with_a_granicus_date_source_is_held(self):
        self.src.senate("ytGranicus1", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        date_source="granicus")
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual([p["id"] for p in r["pending"]], ["ytGranicus1"])

    # LOW: a title date far before the upload needs review
    def test_a_title_date_a_year_before_the_upload_needs_review(self):
        self.src.senate("oldTitle001", "Senate Session 01/06/2026", "2026-01-06", "floor", "senate", 600, [one_turn()],
                        published=epoch("2027-01-06T18:00:00-05:00"), year=2027)
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual([p["id"] for p in r["pending"]], ["oldTitle001"])
        self.assertIn("review", r["pending"][0]["reason"])

    def test_an_official_date_is_not_held_for_review(self):
        self.src.senate("oldTitle002", "Senate Session 01/06/2026", "2026-01-06", "floor", "senate", 600, [one_turn()],
                        published=epoch("2027-01-06T18:00:00-05:00"), year=2027, date_source="official")
        r = self.src.run()
        self.assertEqual(r["exported"], ["yt:oldTitle002"])

    # LOW: one bad turn end does not set the duration
    def test_a_turn_far_past_the_known_duration_is_unexportable(self):
        turns = [one_turn(0, 0, 5, "first"), one_turn(1, 12, 80000, "second")]
        self.src.senate("badTurnEnd1", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, turns)
        r = self.src.run()
        self.assertEqual([u["id"] for u in r["unexportable"]], ["badTurnEnd1"])
        self.assertIn("past", r["unexportable"][0]["reason"])

    # LOW: one piece is not chunked
    def test_one_piece_is_not_chunked(self):
        self.src.senate("onePiece001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        asr_extra={"pieces": {"count": 1, "piece_seconds": 1800, "overlap_seconds": 20}})
        self.src.run()
        self.assertIs(self.src.exported("yt:onePiece001")["asr"]["chunked"], False)

    # LOW: retraction and all-pending are not quiet
    def test_cli_exit_codes_for_retraction_and_all_pending(self):
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT)
        cmd = self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out", self.src.export_dir])
        self.src.senate("allPend001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        date_source="upload")
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("WARN", r.stdout)
        fixture_day(self.src)
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        shutil.move(os.path.join(self.src.out, "asm-970001.meta.json"), os.path.join(self.src.s.root, "moved.json"))
        r = subprocess.run(cmd, env=dict(env, PIPELINE_FAKE_NOW="2027-01-29T04:15:00-05:00"), capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("WARN", r.stdout)


class Round3(unittest.TestCase):
    """Fable review, round 3 (#177 review): an unknown baseline is refused, a person's date decision
    lives in its own file, missing evidence holds, sittings never renumber."""

    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    def files_in(self, gen):
        return sorted(f for f in os.listdir(gen) if f.endswith(".machine-transcript.json"))

    def gens(self):
        return sorted(f for f in os.listdir(self.src.export_dir) if f.startswith("mt-"))

    def many(self, n, day="2027-01-06"):
        for k in range(n):
            self.src.senate(f"manyVid{k:04d}", f"Senate Standing Committee on Topic{chr(97 + k)}", day, "committee",
                            "senate", 600, [one_turn()])

    def move_meta(self, vid):
        shutil.move(os.path.join(self.src.out, vid + ".meta.json"), os.path.join(self.src.s.root, vid + ".moved"))

    def lose_latest(self):
        os.rename(os.path.join(self.src.export_dir, "LATEST"), os.path.join(self.src.s.root, "LATEST.lost"))

    def review(self, vid, **data):
        body = {"event_date": "2027-01-06", "decided_by_role": "maintainer", "note": "checked against the Senate calendar"}
        body.update(data)
        write(os.path.join(self.src.out, vid + ".date-review.json"), {k: v for k, v in body.items() if v is not None})

    # HIGH 1: a lost LATEST or an unreadable last manifest never makes an empty baseline
    def test_a_normal_baseline_is_not_in_the_report(self):
        # a quiet second run changes no file: the report names the baseline only when LATEST is lost or unknown
        self.many(2)
        self.src.run()
        self.assertNotIn("baseline", load(os.path.join(self.src.export_dir, "unexportable.json")))
        self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertNotIn("baseline", load(os.path.join(self.src.export_dir, "unexportable.json")))

    def test_lost_latest_and_a_mass_drop_is_still_refused(self):
        self.many(10)
        self.src.run()
        self.lose_latest()
        for k in range(1, 10):
            self.move_meta(f"manyVid{k:04d}")
        before = self.gens()
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertTrue(r["refused"])
        self.assertIsNone(r["generation"])
        self.assertEqual(len(r["retracted"]), 9)
        self.assertEqual(self.gens(), before)
        self.assertIn("LATEST", r["baseline"])

    def test_lost_latest_uses_the_newest_readable_generation(self):
        self.many(3)
        self.src.run()
        self.src.change_turn("manyVid0000", "Changed once.")
        second = self.src.run(now="2027-01-29T04:15:00-05:00")["generation"]
        self.lose_latest()
        self.src.change_turn("manyVid0001", "Changed too.")
        r = self.src.run(now="2027-01-30T04:15:00-05:00")
        self.assertFalse(r["refused"])
        self.assertEqual(r["exported"], ["yt:manyVid0001"])
        self.assertEqual(sorted(r["unchanged"]), ["yt:manyVid0000", "yt:manyVid0002"])
        self.assertIn(second, r["baseline"])
        rep = load(os.path.join(self.src.export_dir, "unexportable.json"))
        self.assertIn(second, rep["baseline"])

    def test_an_unreadable_last_manifest_is_refused_unless_allowed(self):
        self.many(3)
        self.src.run()
        write(os.path.join(self.src.latest(), "manifest.json"), '{"files": [')
        self.src.change_turn("manyVid0000", "Changed.")
        before = self.gens()
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertTrue(r["refused"])
        self.assertIn("baseline", load(os.path.join(self.src.export_dir, "unexportable.json"))["refused"])
        self.assertEqual(self.gens(), before)
        r = self.src.run(now="2027-01-29T04:20:00-05:00", allow_mass_retract=True)
        self.assertIsNotNone(r["generation"])
        self.assertIs(load(os.path.join(self.src.latest(), "manifest.json"))["allow_mass_retract"], True)

    def test_cli_unknown_baseline_is_exit_4_with_the_reason(self):
        self.many(3)
        self.src.run()
        write(os.path.join(self.src.latest(), "manifest.json"), "not json")
        self.src.change_turn("manyVid0000", "Changed.")
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT, PIPELINE_FAKE_NOW="2027-01-29T04:15:00-05:00")
        r = subprocess.run(self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out",
                                                 self.src.export_dir]), env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("WARN", r.stdout)
        self.assertIn("baseline", r.stdout)

    # HIGH 2: a person's date decision is its own file, which run_all.py never writes
    def test_a_date_review_file_clears_an_upload_guess(self):
        self.src.senate("guessed0001", "Senator remarks", "2027-01-05", "event", "senate", 600, [one_turn()],
                        date_source="upload")
        self.assertEqual(self.src.run()["exported"], [])
        self.review("guessed0001", event_date="2027-01-06")
        r = self.src.run(now="2027-01-28T05:00:00-05:00")
        self.assertEqual(r["exported"], ["yt:guessed0001"])
        self.assertEqual(self.src.exported("yt:guessed0001")["data_key"]["event_date"], "2027-01-06")

    def test_a_date_review_file_dates_an_undated_video(self):
        self.src.senate("undated0002", "Senator remarks", None, "event", "senate", 600, [one_turn()], year=2027)
        self.review("undated0002", event_date="2027-01-12")
        r = self.src.run()
        self.assertEqual(r["exported"], ["yt:undated0002"])
        self.assertEqual(self.src.exported("yt:undated0002")["data_key"]["event_date"], "2027-01-12")

    def test_a_date_review_file_clears_a_needs_review_hold(self):
        self.src.senate("oldTitle003", "Senate Session 01/06/2026", "2026-01-06", "floor", "senate", 600, [one_turn()],
                        published=epoch("2027-01-06T18:00:00-05:00"), year=2027, session_year=2025)
        self.review("oldTitle003", event_date="2027-01-06")
        r = self.src.run()
        self.assertEqual(r["exported"], ["yt:oldTitle003"])
        self.assertEqual(self.src.exported("yt:oldTitle003")["data_key"]["session_year"], 2027)

    def test_a_bad_date_review_file_holds_the_video(self):
        for vid, data in (("badReview01", {"event_date": "Jan 6"}), ("badReview02", {"decided_by_role": "script"}),
                          ("badReview03", {"note": " "})):
            self.src.senate(vid, "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
            self.review(vid, **data)
        write(os.path.join(self.src.out, "badReview04.date-review.json"), "{not json")
        self.src.senate("badReview04", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual(sorted(p["id"] for p in r["pending"]), ["badReview01", "badReview02", "badReview03", "badReview04"])
        self.assertTrue(all("date-review" in p["reason"] for p in r["pending"]))

    def test_a_reviewed_date_after_today_still_waits(self):
        self.src.senate("future00001", "Senator remarks", "2027-01-05", "event", "senate", 600, [one_turn()],
                        date_source="upload")
        self.review("future00001", event_date="2027-02-10")
        r = self.src.run()
        self.assertEqual([p["id"] for p in r["pending"]], ["future00001"])
        self.assertIn("after today", r["pending"][0]["reason"])

    # round 3 review MED: a reviewed date after today is a typo until proven otherwise; a published
    # video keeps its last version instead of being retracted
    def test_a_future_reviewed_date_keeps_a_published_video(self):
        self.src.senate("pubReview01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        self.assertEqual(self.src.run()["exported"], ["yt:pubReview01"])
        self.review("pubReview01", event_date="2072-01-08")
        r = self.src.run()
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:pubReview01"])
        self.assertFalse(r.get("retracted"), r.get("retracted"))
        self.assertIn("after today", r["pending"][0]["reason"])

    # MED 3: no upload evidence = held, never OK
    def test_no_upload_evidence_holds_a_title_date(self):
        self.src.senate("noUpload001", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        published=None)
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertEqual([p["id"] for p in r["pending"]], ["noUpload001"])
        self.assertIn("upload", r["pending"][0]["reason"])

    def test_lost_info_json_keeps_the_published_record(self):
        fixture_day(self.src)
        self.src.run()
        old = slurp(os.path.join(self.src.latest(), "yt_fixtureSen1.machine-transcript.json"))
        shutil.move(os.path.join(self.src.s.year_dir(2027), "fixtureSen1.info.json"), os.path.join(self.src.s.root, "info.moved"))
        self.src.change_turn("fixtureJnt1", "Changed.")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual(r["retracted"], [])
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:fixtureSen1"])
        self.assertEqual(slurp(os.path.join(self.src.latest(), "yt_fixtureSen1.machine-transcript.json")), old)

    # MED 4: a root is valid only with its marker; a missing source never nulls a published field
    def test_an_unmarked_audio_root_is_exit_2(self):
        fixture_day(self.src)
        os.rename(os.path.join(self.src.s.audio, ".pipeline-folder"), os.path.join(self.src.s.root, "marker.moved"))
        with self.assertRaises(ex.InputMissing) as cm:
            self.src.run()
        self.assertIn(".pipeline-folder", str(cm.exception))
        self.assertFalse(os.path.exists(os.path.join(self.src.export_dir, "LATEST")))

    def test_an_empty_unmarked_assembly_root_is_exit_2(self):
        fixture_day(self.src)
        empty = os.path.join(self.src.s.root, "empty-mount")
        os.makedirs(empty)
        with self.assertRaises(ex.InputMissing) as cm:
            ex.run(self.src.export_dir, home=self.src.s.diar, audio=self.src.s.audio, assembly=[empty], now=NOW,
                   pipeline_commit=COMMIT)
        self.assertIn(".pipeline-folder", str(cm.exception))

    def test_a_wrongly_marked_root_is_exit_2(self):
        fixture_day(self.src)
        write(os.path.join(self.src.archive, ".pipeline-folder"), "audio\n")
        with self.assertRaises(ex.InputMissing):
            self.src.run()

    def test_a_lost_media_json_never_nulls_the_published_hash(self):
        fixture_day(self.src)
        clip = os.path.join(self.src.out, "asm-970001.meta.json")
        media = os.path.join(self.src.archive, load(clip)["clip_dir"], "media.json")
        m = load(media)
        m["files"]["mp3"]["sha256"] = "a" * 64
        write(media, m)
        self.src.run()
        old = slurp(os.path.join(self.src.latest(), "granicus_970001.machine-transcript.json"))
        self.assertEqual(json.loads(old)["media"]["sha256_audio"], "a" * 64)
        shutil.move(media, os.path.join(self.src.s.root, "media.moved"))
        self.src.change_turn("fixtureJnt1", "Changed.")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual([k["source_id"] for k in r["kept"]], ["granicus:970001"])
        self.assertEqual(slurp(os.path.join(self.src.latest(), "granicus_970001.machine-transcript.json")), old)

    def test_a_lost_info_json_never_nulls_published_at_of_an_official_date(self):
        self.src.senate("officialD01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        date_source="official")
        self.src.senate("otherVid002", "Senate Session 01/07/2027", "2027-01-07", "floor", "senate", 600, [one_turn()])
        self.src.run()
        old = slurp(os.path.join(self.src.latest(), "yt_officialD01.machine-transcript.json"))
        shutil.move(os.path.join(self.src.s.year_dir(2027), "officialD01.info.json"), os.path.join(self.src.s.root, "i.moved"))
        self.src.change_turn("otherVid002", "Changed.")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:officialD01"])
        self.assertEqual(slurp(os.path.join(self.src.latest(), "yt_officialD01.machine-transcript.json")), old)

    # MED 5: a title date after the upload is held (beyond one day for time zones)
    def test_a_title_date_after_the_upload_is_held(self):
        self.src.senate("futureTtl01", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()],
                        published=epoch("2027-01-03T12:00:00-05:00"))
        self.src.senate("tzSlack0001", "Senate Session 01/07/2027", "2027-01-07", "floor", "senate", 600, [one_turn()],
                        published=epoch("2027-01-06T23:30:00-05:00"))
        r = self.src.run()
        self.assertEqual(r["exported"], ["yt:tzSlack0001"])
        self.assertEqual([p["id"] for p in r["pending"]], ["futureTtl01"])
        self.assertIn("after the upload", r["pending"][0]["reason"])

    # MED 6: sittings.json problems stop the run; rebuild only on request
    def sittings_case(self, body):
        self.many(2)
        self.src.run()
        write(os.path.join(self.src.export_dir, "sittings.json"), body)
        self.src.change_turn("manyVid0000", "Changed.")

    def test_empty_sittings_with_published_records_is_exit_2(self):
        self.sittings_case({"format": 1, "days": {}})
        before = self.gens()
        with self.assertRaises(ex.InputMissing) as cm:
            self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertIn("sittings.json", str(cm.exception))
        self.assertEqual(self.gens(), before)

    def test_a_malformed_sittings_slot_is_exit_2_not_a_traceback(self):
        self.sittings_case({"format": 1, "days": {"senate:2027-01-06:committee:regular": [5]}})
        with self.assertRaises(ex.InputMissing):
            self.src.run(now="2027-01-29T04:15:00-05:00")

    def test_corrupt_sittings_and_lost_latest_is_exit_2(self):
        self.sittings_case("{broken")
        self.lose_latest()
        with self.assertRaises(ex.InputMissing):
            self.src.run(now="2027-01-29T04:15:00-05:00")

    def test_missing_sittings_after_a_generation_is_exit_2(self):
        self.many(2)
        self.src.run()
        os.rename(os.path.join(self.src.export_dir, "sittings.json"), os.path.join(self.src.s.root, "s.moved"))
        with self.assertRaises(ex.InputMissing):
            self.src.run(now="2027-01-29T04:15:00-05:00")

    def test_rebuild_sittings_is_seeded_from_the_last_manifest(self):
        self.src.senate("zebraHear02", "Senate Standing Committee on Transportation", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        self.src.run(now="2027-02-04T04:15:00-05:00")
        first = self.src.exported("yt:zebraHear02")["sitting_id"]
        write(os.path.join(self.src.export_dir, "sittings.json"), "{broken")
        self.src.senate("alphaHear02", "Senate Standing Committee on Aging", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        r = self.src.run(now="2027-02-05T04:15:00-05:00", rebuild_sittings=True)
        self.assertIsNotNone(r["generation"])
        self.assertEqual(self.src.exported("yt:zebraHear02")["sitting_id"], first)
        self.assertEqual(self.src.exported("yt:alphaHear02")["sitting_id"], first[:-1] + "2")

    def test_cli_bad_sittings_is_exit_2(self):
        self.sittings_case({"days": {}})
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT, PIPELINE_FAKE_NOW="2027-01-29T04:15:00-05:00")
        cmd = self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out", self.src.export_dir])
        r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("--rebuild-sittings", r.stderr)
        r = subprocess.run(cmd + ["--rebuild-sittings"], env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    # MED 7: digits and "and" keep sittings apart; continuation words still join
    def test_numbers_and_and_keep_sittings_apart(self):
        apart = [("Senate Standing Committee on Cities 1", "Senate Standing Committee on Cities 2"),
                 ("Senate Standing Committee on Health and Aging", "Senate Standing Committee on Aging"),
                 ("Senate Standing Committee on Children and Families", "Senate Standing Committee on Families"),
                 ("Senate Standing Committee on Cities II", "Senate Standing Committee on Cities III")]
        for a, b in apart:
            with self.subTest(a=a, b=b):
                self.assertFalse(ex.same_sitting(a, b))
        joined = [("Senate Session 01/06/2027", "Senate Session 01/06/2027 - Continued"),
                  ("Senate Session 01/06/2027", "Senate Session 01/06/2027 Pt. 2"),
                  ("Senate Session 01/06/2027", "Senate Session 01/06/2027 Part II"),
                  ("Joint Legislative Budget Hearing Topic Health/Medicaid", "Joint Legislative Budget Hearing - Health"),
                  ("Joint Legislative Budget Hearing on Health and Aging (2027-28)", "Joint Legislative Budget Hearing on Health and Aging Pt. 2"),
                  # round 3 review MED (regression): a separated trailing number is a part, not a topic
                  ("Senate Session 01/06/2027", "Senate Session 01/06/2027 - 2"),
                  ("Senate Session 01/06/2027", "Senate Session 01/06/2027 #2"),
                  ("Senate Session 01/06/2027", "Senate Session 01/06/2027 No. 2"),
                  # round 3 review MED: other date and time forms are not topic words
                  ("Joint Legislative Budget Hearing - Health 01/06/2027", "Joint Legislative Budget Hearing - Health 01-06-27"),
                  ("Joint Legislative Budget Hearing - Health", "Joint Legislative Budget Hearing - Health 1.6.27 11:00 AM")]
        for a, b in joined:
            with self.subTest(a=a, b=b):
                self.assertTrue(ex.same_sitting(a, b))

    def test_cities_1_and_cities_2_are_two_sittings_end_to_end(self):
        self.src.senate("cities00001", "Senate Standing Committee on Cities 1", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        self.src.senate("cities00002", "Senate Standing Committee on Cities 2", "2027-02-03", "committee", "senate",
                        600, [one_turn()])
        self.src.run(now="2027-02-04T04:15:00-05:00")
        self.assertNotEqual(self.src.exported("yt:cities00001")["sitting_id"], self.src.exported("yt:cities00002")["sitting_id"])

    # MED 8: a bridging title never moves a published ordinal
    def test_a_bridging_title_never_renumbers(self):
        self.src.senate("healthHr001", "Joint Legislative Budget Hearing on Health", "2027-02-03", "hearing", "joint",
                        600, [one_turn()])
        self.src.senate("medicaidH01", "Joint Legislative Budget Hearing on Medicaid", "2027-02-03", "hearing", "joint",
                        600, [one_turn()])
        self.src.run(now="2027-02-04T04:15:00-05:00")
        health, medicaid = (self.src.exported(f"yt:{v}")["sitting_id"] for v in ("healthHr001", "medicaidH01"))
        self.assertEqual((health[-1], medicaid[-1]), ("1", "2"))
        self.src.senate("bridgeHr001", "Joint Legislative Budget Hearing Topic Health/Medicaid", "2027-02-03", "hearing",
                        "joint", 600, [one_turn()])
        self.src.run(now="2027-02-05T04:15:00-05:00")
        self.assertEqual(self.src.exported("yt:healthHr001")["sitting_id"], health)
        self.assertEqual(self.src.exported("yt:medicaidH01")["sitting_id"], medicaid)
        self.assertEqual(self.src.exported("yt:bridgeHr001")["sitting_id"], health)

    def test_a_bridging_title_in_one_run_keeps_the_two_topics_apart(self):
        for vid, t in (("healthHr002", "on Health"), ("medicaidH02", "on Medicaid"), ("bridgeHr002", "Topic Health/Medicaid")):
            self.src.senate(vid, f"Joint Legislative Budget Hearing {t}", "2027-02-03", "hearing", "joint", 600, [one_turn()])
        self.src.run(now="2027-02-04T04:15:00-05:00")
        e = lambda v: self.src.exported(f"yt:{v}")["sitting_id"]  # noqa: E731
        self.assertNotEqual(e("healthHr002"), e("medicaidH02"))
        self.assertEqual(e("bridgeHr002"), e("healthHr002"))

    # LOW 9: a retraction is never hidden behind exit 1
    def test_cli_unexportable_and_retracted_together_is_exit_5(self):
        fixture_day(self.src)
        self.src.run()
        self.move_meta("asm-970001")
        self.src.senate("janFloor", "Senate Session 01/06/2027", "2027-01-06", "floor", "senate", 600, [one_turn()])
        env = self.src.s.env(ASSEMBLY=self.src.archive, PIPELINE_COMMIT=COMMIT, PIPELINE_FAKE_NOW="2027-01-29T04:15:00-05:00")
        r = subprocess.run(self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out",
                                                 self.src.export_dir]), env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"WARN .*retracted")
        self.assertRegex(r.stdout, r"WARN .*unexportable")

    # LOW 13: exit 4 writes nothing to the published generations; only the reason file
    def test_a_refused_run_changes_only_the_reason_file(self):
        self.many(8)
        self.src.run()
        state = {f: slurp(os.path.join(self.src.export_dir, f), "rb") for f in ("LATEST", "sittings.json")}
        before = self.gens()
        for k in range(6):
            self.move_meta(f"manyVid{k:04d}")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertTrue(r["refused"])
        self.assertEqual(self.gens(), before)
        self.assertEqual({f: slurp(os.path.join(self.src.export_dir, f), "rb") for f in state}, state)
        self.assertIn("refused", load(os.path.join(self.src.export_dir, "unexportable.json")))
        self.assertIn("unexportable.json", ex.__doc__.split("Exit codes")[1])


class Leftovers(unittest.TestCase):
    """#209: what three review rounds left open in the exporter."""

    def setUp(self):
        self.src = Source()

    def tearDown(self):
        self.src.close()

    many, move_meta, lose_latest, review, gens = (Round3.many, Round3.move_meta, Round3.lose_latest, Round3.review, Round3.gens)

    def manifest(self):
        return load(os.path.join(self.src.latest(), "manifest.json"))

    def cli(self, *more, **env):
        e = self.src.s.env(**{"ASSEMBLY": self.src.archive, "PIPELINE_COMMIT": COMMIT, **env})
        return subprocess.run(self.src.s.sandboxed([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out",
                                                    self.src.export_dir, *more]), env=e, capture_output=True, text=True, timeout=60)

    # MED: importer and exporter count a big drop on the same basis
    def test_the_manifest_names_every_drop_and_its_generation(self):
        self.many(4)
        self.src.run()
        self.assertNotIn("retracted", self.manifest())
        self.move_meta("manyVid0000")
        two = self.src.run(now="2027-01-29T04:15:00-05:00")["generation"]
        self.move_meta("manyVid0001")
        three = self.src.run(now="2027-01-30T04:15:00-05:00")["generation"]
        self.assertEqual(self.manifest()["retracted"], [{"source_id": "yt:manyVid0000", "generation": two},
                                                        {"source_id": "yt:manyVid0001", "generation": three}])
        self.assertNotIn("allow_mass_retract", self.manifest())
        # a recording that comes back leaves the list
        shutil.move(os.path.join(self.src.s.root, "manyVid0000.moved"), os.path.join(self.src.out, "manyVid0000.meta.json"))
        self.src.run(now="2027-01-31T04:15:00-05:00")
        self.assertEqual([x["source_id"] for x in self.manifest()["retracted"]], ["yt:manyVid0001"])

    # MED: the pipeline folder needs its marker too
    def test_an_unmarked_or_wrongly_marked_pipeline_folder_is_exit_2(self):
        self.many(2)
        self.src.run()
        before = self.gens()
        self.move_meta("manyVid0000")       # a stale copy that lacks one video
        marker = os.path.join(self.src.s.diar, ".pipeline-folder")
        for body in (None, "audio\n"):
            os.rename(marker, marker + ".aside") if body is None else write(marker, body)
            r = self.cli(PIPELINE_FAKE_NOW="2027-01-29T04:15:00-05:00")
            self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
            self.assertIn("the pipeline folder", r.stderr)
        self.assertEqual(self.gens(), before)

    # MED: a reviewed date is checked against the title and the upload time
    def video(self, vid, title, published, date="2027-01-10", **more):
        self.src.senate(vid, title, date, "floor", "senate", 600, [one_turn()], published=epoch(published) if published else None,
                        year=2027, **more)

    def held(self, r):
        return {p["id"]: p["reason"] for p in r["pending"]}

    def test_a_reviewed_date_nothing_agrees_with_is_held(self):
        self.video("typoYear001", "Senate Session 01/10/2027", "2027-01-11T18:00:00-05:00")
        self.review("typoYear001", event_date="2025-01-10")
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertIn("the title says 2027-01-10 and it was uploaded on 2027-01-11", self.held(r)["typoYear001"])
        self.review("typoYear001", event_date="2025-01-10", evidence_checked=True)
        self.assertEqual(self.src.run()["exported"], ["yt:typoYear001"])

    def test_a_correction_the_title_or_the_upload_agrees_with_works(self):
        self.video("wrongTitle1", "Senate Session 01/10/2025", "2027-01-11T18:00:00-05:00", date="2025-01-10")   # the title is wrong
        self.review("wrongTitle1", event_date="2027-01-10")
        self.video("oldVideo001", "Senate Session 01/10/2025", "2027-01-11T18:00:00-05:00", date="2025-01-10")   # uploaded years later
        self.review("oldVideo001", event_date="2025-01-10")
        self.video("noEvidence1", "Senator remarks", None)
        self.review("noEvidence1", event_date="2027-01-09")
        r = self.src.run()
        self.assertEqual(sorted(r["exported"]), ["yt:noEvidence1", "yt:oldVideo001", "yt:wrongTitle1"], r["pending"])
        self.assertEqual(self.src.exported("yt:oldVideo001")["data_key"]["session_year"], 2025)

    def test_a_reviewed_date_after_the_upload_is_never_right(self):
        self.video("afterUp0001", "Senate Session 01/20/2027", "2027-01-11T18:00:00-05:00")
        self.review("afterUp0001", event_date="2027-01-20", evidence_checked=True)
        r = self.src.run()
        self.assertEqual(r["exported"], [])
        self.assertIn("9 days earlier", self.held(r)["afterUp0001"])

    def test_a_conflicting_review_keeps_a_published_video(self):
        self.video("pubTypo0001", "Senate Session 01/10/2027", "2027-01-11T18:00:00-05:00")
        self.src.run()
        self.review("pubTypo0001", event_date="2025-01-10")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:pubTypo0001"])
        self.assertEqual(r["retracted"], [])

    def test_a_clips_reviewed_date_is_checked_against_its_listing_and_title(self):
        words = [{"s": 0, "e": 2, "w": "Good", "p": 1}, {"s": 2, "e": 4, "w": "morning.", "p": 1}]
        self.src.assembly(970050, "1-12-27 Assembly Session", "2027-01-14", "sessions", 6, 600, words)
        self.review("asm-970050", event_date="2025-01-12")
        self.assertIn("the title says 2027-01-12 and the video host lists it on 2027-01-14", self.held(self.src.run())["asm-970050"])
        self.review("asm-970050", event_date="2027-01-12")
        self.assertEqual(self.src.run()["exported"], ["granicus:970050"])

    def test_a_stream_announced_before_the_meeting_is_not_held(self):
        self.video("liveStream1", "Senate Session 01/10/2027", "2027-01-04T09:00:00-05:00")
        p = os.path.join(self.src.s.year_dir(2027), "liveStream1.info.json")
        self.assertIn("after the upload", self.held(self.src.run())["liveStream1"])
        write(p, {**load(p), "release_timestamp": epoch("2027-01-10T11:00:00-05:00")})
        self.assertEqual(self.src.run()["exported"], ["yt:liveStream1"])

    # LOWs
    def test_a_lost_latest_is_written_again_when_nothing_changed(self):
        self.many(2)
        gen = self.src.run()["generation"]
        self.lose_latest()
        self.assertIsNone(self.src.run(now="2027-01-29T04:15:00-05:00")["generation"])
        self.assertEqual(slurp(os.path.join(self.src.export_dir, "LATEST")).strip(), gen)
        self.assertNotIn("LATEST", self.src.run(now="2027-01-30T04:15:00-05:00")["baseline"].replace("(LATEST)", ""))

    def test_a_crash_around_the_first_generation_needs_no_rebuild(self):
        self.many(2)
        real, seen = os.rename, []

        def crash(a, b):
            if os.path.basename(b).startswith("mt-") and not seen:
                seen.append(b)
                self.assertTrue(os.path.exists(os.path.join(self.src.export_dir, "sittings.json")), "the ordinals are saved first")
                raise KeyboardInterrupt
            real(a, b)
        os.rename = crash
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.src.run()
        finally:
            os.rename = real
        self.assertEqual(self.gens(), [])
        self.assertEqual(len(self.src.run()["exported"]), 2)

    def test_an_unknown_baseline_with_the_flag_keeps_transient_records(self):
        self.many(3)
        self.src.run()
        last = self.src.latest()
        body = slurp(os.path.join(last, "yt_manyVid0000.machine-transcript.json"))
        write(os.path.join(last, "manifest.json"), "{broken")
        for v in ("manyVid0000", "manyVid0001"):
            os.rename(os.path.join(self.src.out, "done", v), os.path.join(self.src.s.root, v + ".done"))
        write(os.path.join(last, "yt_manyVid0001.machine-transcript.json"), body)     # not that recording: never kept
        r = self.src.run(now="2027-01-29T04:15:00-05:00", allow_mass_retract=True)
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:manyVid0000"])
        self.assertEqual(slurp(os.path.join(self.src.latest(), "yt_manyVid0000.machine-transcript.json")), body)
        self.assertEqual([f["name"] for f in self.manifest()["files"]],
                         [f"yt_manyVid000{k}.machine-transcript.json" for k in (0, 2)])

    def test_an_unknown_baseline_never_brings_back_a_retracted_record(self):
        self.many(3)
        self.src.run()
        self.move_meta("manyVid0000")
        two = self.src.run(now="2027-01-29T04:15:00-05:00")["generation"]
        shutil.move(os.path.join(self.src.s.root, "manyVid0000.moved"), os.path.join(self.src.out, "manyVid0000.meta.json"))
        os.rename(os.path.join(self.src.out, "done", "manyVid0000"), os.path.join(self.src.s.root, "x.done"))
        self.lose_latest()
        write(os.path.join(self.src.export_dir, self.gens()[0], "manifest.json"), "{broken")
        r = self.src.run(now="2027-01-30T04:15:00-05:00", allow_mass_retract=True)
        self.assertEqual(r["kept"], [])
        self.assertEqual(self.manifest()["retracted"], [{"source_id": "yt:manyVid0000", "generation": two}])

    # a meeting posted later that day never takes back a published recording with a plain title
    def test_a_published_plain_title_stays_when_a_named_meeting_joins_the_day(self):
        self.src.senate("plainHear01", "New York State Senate Public Hearing - 01/13/2027", "2027-01-13", "hearing", "senate", 600, [one_turn()])
        self.src.run()
        sitting = self.src.exported("yt:plainHear01")["sitting_id"]
        self.src.senate("namedHear01", "Senate Public Hearing on Housing - 01/13/2027", "2027-01-13", "hearing", "senate", 600, [one_turn()])
        self.src.senate("plainHear02", "Senate Hearing - 01/13/2027", "2027-01-13", "hearing", "senate", 600, [one_turn()])
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual((r["retracted"], r["exported"]), ([], ["yt:namedHear01"]))
        self.assertEqual([u["id"] for u in r["unexportable"]], ["plainHear02"])      # never published: a person decides
        self.assertEqual(self.src.exported("yt:plainHear01")["sitting_id"], sitting)
        self.assertNotEqual(self.src.exported("yt:namedHear01")["sitting_id"], sitting)

    def plain_day(self, *vids):
        for vid, t in (("plainHear01", "New York State Senate Public Hearing"), ("plainHear02", "New York State Senate Public Hearing"),
                       ("namedHear01", "Senate Public Hearing on Housing")):
            if vid in vids:
                self.src.senate(vid, f"{t} - 01/13/2027", "2027-01-13", "hearing", "senate", 600, [one_turn()])

    def test_only_the_published_recording_keeps_its_plain_title_sitting(self):
        self.plain_day("plainHear01")
        self.src.run()
        self.plain_day("plainHear02", "namedHear01")       # the same words in its title, but never published
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual((r["retracted"], r["exported"]), ([], ["yt:namedHear01"]))
        self.assertEqual([u["id"] for u in r["unexportable"]], ["plainHear02"])

    def test_a_plain_title_waits_while_the_days_named_recording_is_missing(self):
        self.plain_day("namedHear01")
        self.src.run()
        done = os.path.join(self.src.out, "done", "namedHear01")
        os.rename(done, os.path.join(self.src.s.root, "x.done"))      # being copied again: kept, but not in this run
        self.plain_day("plainHear01")
        r = self.src.run(now="2027-01-29T04:15:00-05:00")
        self.assertEqual([k["source_id"] for k in r["kept"]], ["yt:namedHear01"])
        self.assertEqual(([u["id"] for u in r["unexportable"]], r["exported"]), (["plainHear01"], []))

    def test_all_kept_says_so(self):
        self.many(2)
        self.src.run()
        for v in ("manyVid0000", "manyVid0001"):
            os.rename(os.path.join(self.src.out, "done", v), os.path.join(self.src.s.root, v + ".done"))
        r = self.cli()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("the last published version of 2 stays", r.stdout)
        self.assertNotIn("nothing could be exported", r.stdout)

    def test_editing_a_date_review_file_does_not_hold_the_video(self):
        self.video("reviewed001", "Senator remarks", "2027-01-11T18:00:00-05:00", date_source="upload")
        self.review("reviewed001", event_date="2027-01-10")
        self.src.rewrite_meta("reviewed001")     # run_all.py lists the review file in the manifest
        self.assertIn("reviewed001.date-review.json", slurp(os.path.join(self.src.out, "reviewed001.manifest.json")))
        self.review("reviewed001", event_date="2027-01-09", note="a longer note than before, after a second look")
        r = self.src.run()
        self.assertEqual(r["exported"], ["yt:reviewed001"], r["pending"])
        self.assertEqual(self.src.exported("yt:reviewed001")["data_key"]["event_date"], "2027-01-09")


class PublicHygiene(unittest.TestCase):
    """This lane's files hold no private folder default, home path or real launchd label."""
    FILES = [os.path.join(HERE, "export_transcripts.py"), os.path.join(HERE, "launchd", "machine-transcript-export.plist.example")]
    SHAPES = [re.compile(r"/Users/[A-Za-z0-9._-]+/"), re.compile(r"/home/[A-Za-z0-9._-]+/"), re.compile(r"/Volumes/[A-Za-z]"),
              re.compile(r"expanduser\(\s*[\"']~/")]

    def test_no_home_paths_or_folder_defaults(self):
        for f in self.FILES:
            text = slurp(f)
            for rx in self.SHAPES:
                with self.subTest(f=os.path.basename(f), shape=rx.pattern):
                    self.assertIsNone(rx.search(text.replace("(/Users/|/home/|/Volumes/", "")))

    def test_launchd_label_is_a_placeholder(self):
        text = slurp(self.FILES[1])
        labels = re.findall(r"<key>Label</key><string>([^<]+)</string>", text)
        self.assertEqual(labels, ["org.example.machine-transcript-export"])
        for name in re.findall(r"[a-z]+(?:\.[a-z0-9-]+){2,}\.plist", text):
            self.assertTrue(name.startswith("org.example."), name)

    def test_folders_must_be_named_no_default(self):
        env = {k: v for k, v in os.environ.items() if k not in ("SENATE_DIARIZE_HOME", "SENATE_AUDIO_ROOT")}
        r = subprocess.run([sys.executable, os.path.join(HERE, "export_transcripts.py"), "--out", "/nonexistent-export-test"],
                           env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("SENATE_DIARIZE_HOME", r.stderr)


def node_ready():
    return shutil.which("node") and os.path.isdir(os.path.join(ROOT, "node_modules", "better-sqlite3"))


def need_node(test):
    """node and better-sqlite3 are required: missing them FAILS (a CI run must not pass by skipping).
    ALLOW_MISSING_TOOLS=1 turns that into a skip, for a laptop without `npm ci`."""
    if node_ready():
        return
    if os.environ.get("ALLOW_MISSING_TOOLS") == "1":
        test.skipTest("node or better-sqlite3 is not installed (ALLOW_MISSING_TOOLS=1)")
        return
    test.fail("node or better-sqlite3 is not installed: run npm ci (or set ALLOW_MISSING_TOOLS=1 to skip locally)")


class CrossLanguage(unittest.TestCase):
    """Python exports; the Node importer accepts every file, and its hashes are Python's."""

    def test_missing_node_fails_unless_allowed(self):
        calls = []

        class T:
            def skipTest(self, why):
                calls.append(("skip", why))

            def fail(self, why):
                calls.append(("fail", why))
        global node_ready
        real = node_ready
        try:
            node_ready = lambda: False  # noqa: E731
            env = os.environ.pop("ALLOW_MISSING_TOOLS", None)
            need_node(T())
            os.environ["ALLOW_MISSING_TOOLS"] = "1"
            need_node(T())
        finally:
            node_ready = real
            os.environ.pop("ALLOW_MISSING_TOOLS", None)
            if env is not None:
                os.environ["ALLOW_MISSING_TOOLS"] = env
        self.assertEqual([c[0] for c in calls], ["fail", "skip"])

    def test_node_importer_accepts_the_python_export(self):
        need_node(self)
        src = Source()
        try:
            fixture_day(src)
            r = src.run()
            db = os.path.join(src.s.root, "scratch.db")
            sqlite3.connect(db).close()
            p = subprocess.run(["node", os.path.join(ROOT, "scripts", "import-machine-transcripts.js"), f"--db={db}",
                                f"--dir={src.latest()}", f"--now={NOW}"], cwd=ROOT, capture_output=True, text=True, timeout=120,
                               env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": src.s.home, "TZ": "America/New_York"})
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertRegex(p.stdout, r"imported 4, unchanged 0, rejected 0")
            con = sqlite3.connect(db)
            stored = dict(con.execute("SELECT source_id, content_sha256 FROM machine_transcripts"))
            con.close()
            want = {sid: src.exported(sid)["checks"]["content_sha256"] for sid in r["exported"]}
            self.assertEqual(stored, want)
        finally:
            src.close()


class DataKeyAgrees(unittest.TestCase):
    """datakey.py (years from the shared clock) must keep giving the session clock's answers."""

    def test_datakey_matches_the_shared_fixture(self):
        import datetime as dt
        import datakey
        sys.path.insert(0, os.path.join(ROOT, "pipeline", "common"))
        import session_clock
        fx = load(os.path.join(ROOT, "test", "fixtures", "session-clock.json"))
        for c in fx["event_dates"]:
            d = dt.date.fromisoformat(c["event_date"])
            k = datakey.record_key(chamber="senate", kind="floor", event_date=d, vid="abcDEF12345")
            with self.subTest(c["event_date"]):
                self.assertEqual(k["session_year"], session_clock.session_year_for_date(c["event_date"]))
                if c["term_year"] is not None:
                    self.assertEqual(k["term_year"], c["term_year"])
        for vid in ("abcDEF12345", "asm-9648"):
            self.assertEqual(datakey.source_id(vid), session_clock.source_id_of(vid))


if __name__ == "__main__":
    unittest.main()
