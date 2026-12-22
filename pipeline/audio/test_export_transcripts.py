"""The machine-transcript exporter (#199): finished, delivered videos -> export format 1 + manifest.
Run: python3 pipeline/audio/test_export_transcripts.py (or the whole folder with unittest discover).

The source data here is pipeline-shaped (out/<id>.meta.json, .asr.json, .named.thr0.6.json,
.manifest.json, out/done/<id>, the Senate info.json and the Assembly clip's media.json) and made to
reproduce lane G's fixtures in test/fixtures/machine-transcripts/, so the Python export can be
compared with them and imported by the Node importer (cross-language test, skipped only when
node or better-sqlite3 is missing)."""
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
from testkit import Scratch  # noqa: E402
import export_transcripts as ex  # noqa: E402

FIXTURES = os.path.join(ROOT, "test", "fixtures", "machine-transcripts")
COMMIT = "0123456789abcdef0123456789abcdef01234567"
NOW = "2027-01-07T04:15:00-05:00"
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
        self.export_dir = os.path.join(self.s.root, "exports")

    def close(self):
        self.s.close()

    def finish(self, vid, meta, words, turns=None, guests=None, done=True):
        """The outputs run_all.py certifies, then its manifest, then the done marker."""
        o = lambda ext: os.path.join(self.out, vid + ext)  # noqa: E731
        write(o(".asr.json"), {"id": vid, "model": "whisper-large-v3-turbo (mlx)", "words": words})
        os.utime(o(".asr.json"), (ASR_TIME, ASR_TIME))
        with open(o(".titanetsent.emb.npy"), "wb") as f:
            f.write(b"\x93NUMPY fixture")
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

    def senate(self, vid, title, date, kind, chamber, duration, turns, published=None, guests=None, year=None):
        info = {"id": vid, "title": title, "duration": duration}
        if published is not None:
            info["timestamp"] = published
        write(os.path.join(self.s.year_dir(year or int(date[:4])), f"{vid}.info.json"), info)
        meta = {"meta_version": 2, "id": vid, "title": title, "hours": round(duration / 3600, 2), "date_source": "title",
                "chamber": chamber, "kind": kind, "source_id": f"yt:{vid}", "event_date": date,
                "calendar_year": int(date[:4]) if date else None, "session_year": None, "term_year": None}
        words = [{"s": t["s"], "e": t["e"], "w": "x", "p": 1} for t in turns]
        self.finish(vid, meta, words, turns=turns, guests=guests)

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
        self.assertRegex(os.path.basename(gen), r"^mt-2027-01-07-0123456$")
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
        self.assertEqual(sorted(r["pending"]), ["halfAsr0001", "noManifest1", "notDone0001", "shortFile01"])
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
        # one recording's words change: only that file is exported again; the rest are carried over
        self.src.change_turn("fixtureSen1", "Good morning. The Senate will come to order, again.")
        third = self.src.run(now="2027-01-08T04:15:00-05:00")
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
        self.assertEqual(r["generation"], "mt-2027-01-07-0123456-2")

    def test_a_recording_gone_from_out_is_carried_over(self):
        fixture_day(self.src)
        self.src.run()
        shutil.move(os.path.join(self.src.out, "asm-970001.meta.json"), os.path.join(self.src.s.root, "moved.json"))
        self.src.change_turn("fixtureSen1", "Changed.")
        self.src.run()
        self.assertTrue(os.path.exists(os.path.join(self.src.latest(), "granicus_970001.machine-transcript.json")))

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
                         [(0, 0.123, 2.001, "one"), (1, 2.001, 4.0, "two three"), (2, 9.0, 10, "four")])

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
                            self.src.s.root, self.src.archive, "senate-diarize", "senate-audio", "/Users/", "/Volumes/"):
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
        self.assertTrue(os.path.basename(self.src.latest()).startswith("mt-2027-01-07-0123456"))


def node_ready():
    return shutil.which("node") and os.path.isdir(os.path.join(ROOT, "node_modules", "better-sqlite3"))


@unittest.skipUnless(node_ready(), "node or better-sqlite3 is not installed (npm ci)")
class CrossLanguage(unittest.TestCase):
    """Python exports; the Node importer accepts every file, and its hashes are Python's."""

    def test_node_importer_accepts_the_python_export(self):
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
    """datakey.py stays (see the README) but must keep giving the session clock's answers."""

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
