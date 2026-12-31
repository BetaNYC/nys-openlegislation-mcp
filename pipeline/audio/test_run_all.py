"""The batch (run_all.py), offline: scratch folders, stubbed steps, no network.
Run: python3 pipeline/audio/test_run_all.py
Pinning tests ported from the 2026-12-22 review: queue_control, delivery_error,
assembly_commit_order, failed_retry, hearing_kind / short_date (through video_meta), and the code
half of batch_years and long_session (their setting halves are in preflight.py)."""
import json
import os
import subprocess
import sys
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch, npy
import run_all
import shared_state
import youtube_lock


def real_seg(vid):
    """The object embed_sentences.py and diarize.py write next to the .emb.npy (not a bare list)."""
    return {"id": vid, "emb": "titanetsent", "audio_min": 1.0, "seg_seconds": 0, "total_seconds": 1.0,
            "sherpa_speakers": None, "windows": [[0.0, 1.0, 0]]}


class FakeSteps:
    """Stands in for run_all.run: each step writes the file the real step writes."""

    def __init__(self, out, fail=()):
        self.out, self.fail, self.calls = out, set(fail), []

    def __call__(self, cmd, vid, step):
        self.calls.append((vid, step))
        if (vid, step) in self.fail or step in self.fail:
            run_all.LAST_FAIL[vid] = (step, "exit 1: fixture")
            return False
        o = lambda ext: os.path.join(self.out, f"{vid}{ext}")
        if step in ("asr", "sound"):
            source = {}                                            # no command given: as an older version left it
            if cmd:
                src = cmd[cmd.index("--src") + 1]
                st = os.stat(src)
                source = {"source_sha256": run_all.pieces.file_sha256(src), "source_bytes": st.st_size, "source_mtime_ns": st.st_mtime_ns}
            if step == "asr":
                json.dump({"id": vid, "words": [], **source}, open(o(".asr.json"), "w"))
            store = f"{vid}.pieces/p1800.0-o30.0-fixture"          # as pieces.Store names it
            os.makedirs(os.path.join(self.out, "..", "work", store), exist_ok=True)
            for f in (f"{vid}.wav", f"{vid}.wav.json", f"{store}/current.wav", f"{store}/retry.wav", f"{store}/0001.json"):
                open(os.path.join(self.out, "..", "work", f), "w").write("{}")
            wav = os.path.join(self.out, "..", "work", f"{vid}.wav")
            json.dump({**source, "wav": [os.stat(wav).st_size, os.stat(wav).st_mtime_ns]}, open(wav + ".json", "w"))
        elif step in ("embed", "name"):                           # each says what it was made from, if the words do
            sha = run_all.pieces.file_sha256
            named = json.load(open(o(".asr.json"))).get("source_sha256") if os.path.exists(o(".asr.json")) else None
            made = {"asr_sha256": sha(o(".asr.json"))} if named else {}
        if step == "embed":
            open(o(".titanetsent.emb.npy"), "wb").write(npy())
            made |= {"npy_sha256": sha(o(".titanetsent.emb.npy"))} if named else {}
            json.dump({**real_seg(vid), **made}, open(o(".titanetsent.seg.json"), "w"))
        elif step == "name":
            json.dump({"result": {}, "turns": [], **made}, open(o(".named.thr0.6.json"), "w"))
        elif step == "guests":
            json.dump([], open(o(".guests.json"), "w"))
        return True


class Batch(unittest.TestCase):
    def setUp(self):
        self.s = Scratch()
        self.out = os.path.join(self.s.diar, "out")
        self.logs = []

    def tearDown(self):
        self.s.close()

    def start(self, fail=(), **env):
        """Configure run_all for the scratch machine, with stubbed steps and a local shared list."""
        e = self.s.env(**env)
        run_all.configure(e)
        run_all.log = self.logs.append
        run_all.LAST_FAIL.clear()
        run_all.ASM.clear()
        self.steps = FakeSteps(self.out, fail)
        run_all.run = self.steps
        run_all.SH = shared_state.Shared("", os.path.join(self.out, "done"), self.logs.append, me="test")
        return e

    def ids(self):
        return [x[3] for x in run_all.queue()]

    # --- queue -----------------------------------------------------------------------------------
    def test_queue_control(self):
        self.s.add_video(2026, "a", "Senate Session 01/06/2026", hours=0.2)
        with self.s.guard():
            self.start()
            self.assertEqual(self.ids(), ["a"])

    def test_converted_sound_is_cleared_only_when_the_video_is_finished(self):
        self.s.add_video(2027, "-a", "Senate Session 01/06/2027")
        work, o = os.path.join(self.s.diar, "work"), os.path.join(self.out, "-a.titanetsent.emb.npy")
        kept = lambda: sorted(f for _, _, fs in os.walk(work) for f in fs)
        with self.s.guard():
            self.start(fail=["name"])
            run_all.main()
            self.assertEqual(kept(), ["-a.wav", "-a.wav.json", "0001.json", "current.wav", "retry.wav"])   # still needed
            self.start()
            os.replace(os.path.join(self.out, "-a.asr.json"), os.path.join(self.out, "old-words"))
            run_all.TRIED.clear()
            run_all.main()
            self.assertEqual(kept(), ["0001.json"])
            self.assertTrue(run_all.audio_file("2027", "-a"))                                 # the original stays
            os.truncate(o, 6)                              # its voiceprints broke later: the sound is made again,
            os.replace(o.replace("titanetsent.emb.npy", "manifest.json"), o + ".aside")
            run_all.SH = shared_state.Shared("", os.path.join(self.out, "done2"), self.logs.append, me="test")
            self.steps.calls.clear()
            run_all.main()                                 # and the words are not
        self.assertEqual([s for v, s in self.steps.calls if s in ("asr", "sound", "embed")], ["sound", "embed"])
        self.assertEqual(kept(), ["0001.json"])

    def test_converted_sound_left_by_a_cut_off_run_is_cleared_and_only_its_own(self):
        self.s.add_video(2027, "a[1]", "Senate Session 01/06/2027")
        work = os.path.join(self.s.diar, "work")
        with self.s.guard():
            self.start()
            clear, run_all.clear_sound = run_all.clear_sound, lambda vid, src: None      # cut off right before it
            try:
                run_all.main()
            finally:
                run_all.clear_sound = clear
            open(os.path.join(work, "a1.wav"), "w").write("another video, not finished")
            os.makedirs(os.path.join(work, "other"))
            open(os.path.join(work, "other", "current.wav"), "w").write("another video, not finished")
            os.rename(os.path.join(work, "a[1].pieces"), os.path.join(work, "moved"))
            os.symlink(os.path.join(work, "other"), os.path.join(work, "a[1].pieces"))    # never followed
            open(os.path.join(work, "a[1].wav.part"), "w").write("a conversion that was cut off")
            self.assertTrue(os.path.exists(os.path.join(work, "a[1].wav")))
            self.assertEqual(run_all.main(), 0)
        self.assertEqual(sorted(f for _, _, fs in os.walk(work) for f in fs),
                         ["0001.json", "a1.wav", "current.wav", "current.wav", "retry.wav"])

    def test_new_voiceprints_only_from_the_sound_the_words_came_from(self):
        # review: the converted sound is gone when a video is finished, and the original may have been replaced since
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        words = os.path.join(self.out, "a.asr.json")
        with self.s.guard():
            self.start()
            src = run_all.audio_file("2027", "a")
            first = open(src, "rb").read()
            run_all.main()
            again = lambda: (self.steps.calls.clear(), run_all.words_and_voices("a", "2027", src), [c[1] for c in self.steps.calls])[1:]
            open(os.path.join(self.out, "a.titanetsent.emb.npy"), "wb").write(b"broken")
            self.swap(src)
            self.assertEqual(again(), (False, ["sound"]))
            self.assertEqual(again(), (False, ["sound"]))         # nor from the sound the first try made
            self.assertIn("not the one its words came from", run_all.LAST_FAIL["a"][1])
            run_all.clear_sound("a", src)
            named = open(words).read()
            json.dump({"id": "a", "words": []}, open(words, "w"))          # older words
            self.assertEqual(again(), (False, []))
            open(words, "w").write(named)
            open(src, "wb").write(first)
            self.assertEqual(again(), (True, ["sound", "embed"]))
            # review: a conversion of another recording, cut off between the WAV and its record; a record that is no record
            wav = os.path.join(self.s.diar, "work", "a.wav")
            for harm in (lambda: open(wav, "w").write("made from another recording"), lambda: open(wav + ".json", "w").write("[1]")):
                harm()
                open(os.path.join(self.out, "a.titanetsent.emb.npy"), "wb").write(b"broken")
                self.assertEqual(again(), (True, ["sound", "embed"]))
            json.dump({"id": "a", "words": []}, open(words, "w"))          # older words, and a WAV that may be anything
            open(os.path.join(self.out, "a.titanetsent.emb.npy"), "wb").write(b"broken")
            self.assertEqual(again(), (False, []))

    def test_converted_sound_stays_when_it_may_be_the_only_copy(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        wav = os.path.join(self.s.diar, "work", "a.wav")
        with self.s.guard():
            self.start()
            src = run_all.audio_file("2027", "a")
            run_all.main()
            self.steps(["--src", src], "a", "sound")
            rec = open(wav + ".json").read()
            os.replace(src, src + ".gone")                 # the original is not there
            run_all.reconcile()
            self.assertTrue(os.path.exists(wav) and os.path.exists(wav + ".json"))
            os.replace(src + ".gone", src)
            for other in ("{}", "[1]", rec.replace('"wav": [', '"wav": [1')):      # no record, or one of another WAV
                open(wav + ".json", "w").write(other)
                run_all.reconcile()
                self.assertTrue(os.path.exists(wav), other)
            open(wav + ".json", "w").write(rec)
            first, was = open(src, "rb").read(), os.stat(src)
            self.swap(src)                                 # another recording in the original's place, of the same
            os.utime(src, ns=(was.st_atime_ns, was.st_mtime_ns))        # size and time
            run_all.reconcile()
            self.assertTrue(os.path.exists(wav))
            open(src, "wb").write(first)
            run_all.reconcile()
            self.assertFalse(os.path.exists(wav) or os.path.exists(wav + ".json"))

    def test_every_year_folder_on_the_main_machine(self):
        for y in (2025, 2026, 2027, 2028):
            self.s.add_video(y, f"v{y}", f"Senate Session 01/06/{y}")
        with self.s.guard():
            self.start(YEARS="2025")                      # a stale setting on the main machine
            years = {x[1] for x in run_all.queue()}
            run_all.main()
        self.assertGreaterEqual(years, {"2026", "2027", "2028"})
        self.assertTrue(any("YEARS" in m and "ignored" in m for m in self.logs), self.logs)

    def test_helper_years_filter_is_counted(self):
        for y in (2026, 2027):
            self.s.add_video(y, f"v{y}", f"Senate Session 01/06/{y}")
        with self.s.guard():
            self.start(YEARS="2026", SEND_TO=os.path.join(self.s.root, "main-out/"))
            self.assertEqual(self.ids(), ["v2026"])
            u = run_all.report_unresolved()
        self.assertEqual(u["left_out_by_years"], {"2027": 1})

    def test_long_items_go_on_a_named_list(self):
        self.s.add_video(2027, "long", "Joint Legislative Budget Hearing 02/03/2027", hours=9)
        self.s.add_video(2027, "short", "Senate Session 01/06/2027", hours=1)
        backlog = os.path.join(self.s.root, "long-backlog.txt")
        with self.s.guard():
            self.start(MAX_HOURS="4", LONG_BACKLOG=backlog)
            self.assertEqual(self.ids(), ["short"])
            u = run_all.report_unresolved()
        self.assertEqual([x["id"] for x in u["over_max_hours"]], ["long"])
        self.assertIn("long", open(backlog).read())

    def test_video_meta_hearing_kind_and_short_date(self):
        self.s.add_video(2027, "a", "Joint Legislative Budget Hearing – 2027 Session 01/06/27")
        with self.s.guard():
            self.start()
            kind, date, *_ = run_all.video_meta("2027", "a")
        self.assertNotEqual(kind, 0)
        self.assertEqual(date, "2027-01-06")

    def test_video_meta_undated_has_no_date(self):
        # #177 review (Lane A MED): the upload date is a guess; it never stands in for the date
        self.s.add_video(2027, "u", "Senate press event", upload_date="20270107")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.video_meta("2027", "u")[1], "0000-00-00")

    def test_undated_title_never_picks_an_official_transcript(self):
        # #177 review (Lane A MED): an undated floor video uploaded the next day must not be named
        # from that day's official transcript
        self.s.add_video(2027, "u", "Senate Session", upload_date="20270107")
        steno = os.path.join(self.s.diar, "work", "steno")
        os.makedirs(steno)
        open(os.path.join(steno, "steno_2027-01-07.txt"), "w").write("fixture\n")
        cmds = []
        with self.s.guard():
            self.start()
            fake = run_all.run
            run_all.run = lambda cmd, vid, step: (cmds.append(cmd), fake(cmd, vid, step))[1]
            run_all.main()
            run_all.dictionary_missing()
        self.assertTrue(cmds)
        self.assertFalse(any("--steno" in c for c in cmds), cmds)
        m = json.load(open(os.path.join(self.out, "u.meta.json")))
        self.assertIsNone(m["event_date"])
        self.assertIsNone(m["session_year"])
        self.assertEqual(m["upload_date_guess"], "2027-01-07")

    def test_dictionary_remade_when_its_date_differs(self):
        # review round 2 MED: an old .dict.json made with a guessed (different) date was left out of
        # the export forever and never made again
        self.s.add_video(2027, "d", "Senate Session 01/06/2027")
        steno = os.path.join(self.s.diar, "work", "steno")
        os.makedirs(steno)
        open(os.path.join(steno, "steno_2027-01-06.txt"), "w").write("fixture\n")
        json.dump({"result": {}, "turns": []}, open(os.path.join(self.out, "d.named.thr0.6.json"), "w"))
        cmds = []
        with self.s.guard():
            self.start()
            run_all.run = lambda cmd, vid, step: (cmds.append(cmd), True)[1]
            json.dump({"video_id": "d", "date": "2027-01-07"}, open(os.path.join(self.out, "d.dict.json"), "w"))
            run_all.dictionary_missing()
            self.assertEqual(len(cmds), 1, cmds)                       # made again, from the known date
            self.assertIn("2027-01-06", cmds[0])
            json.dump({"video_id": "d", "date": "2027-01-06"}, open(os.path.join(self.out, "d.dict.json"), "w"))
            run_all.dictionary_missing()
            self.assertEqual(len(cmds), 1, cmds)                       # current: left alone

    def test_dated_floor_session_uses_its_official_transcript(self):
        self.s.add_video(2027, "d", "Senate Session 01/06/2027")
        steno = os.path.join(self.s.diar, "work", "steno")
        os.makedirs(steno)
        open(os.path.join(steno, "steno_2027-01-06.txt"), "w").write("fixture\n")
        cmds = []
        with self.s.guard():
            self.start()
            fake = run_all.run
            run_all.run = lambda cmd, vid, step: (cmds.append(cmd), fake(cmd, vid, step))[1]
            run_all.main()
        self.assertTrue(any("--steno" in c for c in cmds), cmds)

    # --- delivery (H1) ---------------------------------------------------------------------------
    def test_delivery_error(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        open(os.path.join(self.out, "a.asr.json"), "w").write("{}")
        with self.s.guard():
            self.start(SEND_TO="main-host:out/")
            real = run_all.subprocess
            run_all.subprocess = SimpleNamespace(run=lambda *a, **k: SimpleNamespace(returncode=1, stderr="offline"))
            try:
                self.assertIs(run_all.send("a"), False)
            finally:
                run_all.subprocess = real

    def test_failed_transfer_is_not_done_and_is_retried_at_next_start(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        main_out = os.path.join(self.s.root, "main-out") + "/"
        self.s.scenario(rsync=23)
        with self.s.guard():
            self.start(SEND_TO=main_out, SHARED=os.path.join(self.s.root, "nas"))
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            self.assertNotIn("all done", self.logs)        # helper_loop.sh stops for good on that line
            self.assertFalse(run_all.SH.is_done("a"))
            self.assertFalse(json.load(open(os.path.join(self.out, "a.delivery.json")))["sent"])
            runs = [json.loads(l) for l in open(os.path.join(self.out, "runs.jsonl"))]
            self.assertEqual(runs[-1]["result"], "unsent")
            self.s.scenario(rsync=0)                       # the main machine is back
            self.start(SEND_TO=main_out, SHARED=os.path.join(self.s.root, "nas"))
            self.assertEqual(run_all.main(), 0)
            self.assertTrue(run_all.SH.is_done("a"))
        self.assertTrue(os.path.exists(os.path.join(main_out, "a.named.thr0.6.json")))
        self.assertTrue(os.path.exists(os.path.join(main_out, "a.manifest.json")))
        last = self.s.calls("rsync")[-1]["argv"]
        self.assertTrue(any(a.endswith("a.manifest.json") for a in last))   # manifest goes last
        self.assertEqual(self.steps.calls, [])           # no re-transcription
        self.s.check_calls()

    def test_assembly_commit_order(self):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9600)
        seen = []
        with self.s.guard():
            self.start(ASSEMBLY=root)
            mark = run_all.SH.mark_done
            run_all.SH.mark_done = lambda vid: (seen.append(os.path.exists(os.path.join(self.out, f"{vid}.meta.json"))
                                                             and os.path.exists(os.path.join(self.out, f"{vid}.manifest.json"))),
                                                mark(vid))
            self.assertEqual(run_all.main(), 0)
        self.assertEqual(seen, [True])

    def test_metadata_carries_the_data_key(self):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "hearings", "2028-01-05", 9700)
        self.s.add_video(2026, "dec", "Senate Session 12/31/2026")
        with self.s.guard():
            self.start(ASSEMBLY=root)
            run_all.main()
        m = json.load(open(os.path.join(self.out, "asm-9700.meta.json")))
        self.assertEqual((m["session_year"], m["calendar_year"], m["event_date"], m["chamber"], m["kind"], m["source_id"]),
                         (2027, 2028, "2028-01-05", "assembly", "hearing", "granicus:9700"))
        m = json.load(open(os.path.join(self.out, "dec.meta.json")))
        self.assertEqual((m["session_year"], m["calendar_year"], m["kind"], m["source_id"]),
                         (2025, 2026, "floor", "yt:dec"))
        self.assertNotIn("year", m)

    # --- retries (H10) ---------------------------------------------------------------------------
    def test_manifest_lists_the_guest_check_and_a_second_run_rewrites_nothing(self):
        """#198 rollover rehearsal: the guest-name check runs after a video is finished, so its file
        must reach the manifest the same night, not on the next run's reconcile."""
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        man = os.path.join(self.out, "a.manifest.json")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            first = open(man).read()
            names = [f["name"] for f in json.loads(first)["files"]]
            self.assertIn("a.guests.json", names)
            mtime = os.stat(man).st_mtime_ns
            self.assertEqual(run_all.main(), 0)
        self.assertEqual(open(man).read(), first)
        self.assertEqual(os.stat(man).st_mtime_ns, mtime)

    def test_failed_retry(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        open(os.path.join(self.out, "a.failed"), "w").write("2026-12-20 03:00:00")   # old marker
        with self.s.guard():
            self.start()
            self.assertEqual(self.ids(), ["a"])

    def test_bounded_attempts_then_visible(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            for n in (1, 2, 3):
                self.start(fail={"asr"}, MAX_ATTEMPTS="3")
                self.assertEqual(run_all.main(), run_all.UNFINISHED)      # one try per run, then the run ends
                self.assertEqual(json.load(open(os.path.join(self.out, "a.failed")))["attempts"], n)
            self.start(fail={"asr"}, MAX_ATTEMPTS="3")
            self.assertEqual(self.ids(), [])
            run_all.main()
        self.assertEqual(self.steps.calls, [])
        u = json.load(open(os.path.join(self.out, "unresolved.json")))
        self.assertEqual([x["id"] for x in u["failed"]], ["a"])

    # --- reconcile and interruption --------------------------------------------------------------
    def test_old_partials_are_reconciled_once(self):
        self.s.add_video(2027, "old", "Senate Session 01/06/2027")
        FakeSteps(self.out)(None, "old", "asr")
        FakeSteps(self.out)(None, "old", "embed")
        FakeSteps(self.out)(None, "old", "name")
        with self.s.guard():
            self.start()
            run_all.reconcile()
            first = open(os.path.join(self.out, "old.manifest.json")).read()
            run_all.reconcile()
            self.assertEqual(open(os.path.join(self.out, "old.manifest.json")).read(), first)
            self.assertTrue(run_all.SH.is_done("old"))
        self.assertTrue(os.path.exists(os.path.join(self.out, "old.meta.json")))

    def test_orphan_embedding_does_not_block_retry(self):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9601)
        open(os.path.join(self.out, "asm-9601.titanetsent.emb.npy"), "wb").write(b"x")
        with self.s.guard():
            self.start(ASSEMBLY=root)
            self.assertEqual(self.ids(), ["asm-9601"])

    def test_interruption_between_embed_and_metadata(self):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9602)
        self.whole("asm-9602", ".titanetsent.seg.json", ".meta.json", run_all.NAMED)
        with self.s.guard():
            self.start(ASSEMBLY=root)
            run_all.main()
            self.assertTrue(run_all.SH.is_done("asm-9602"))
        self.assertNotIn(("asm-9602", "asr"), self.steps.calls)   # finished words are kept
        self.assertTrue(os.path.exists(os.path.join(self.out, "asm-9602.meta.json")))

    def test_real_embedding_output_counts_as_whole(self):
        # review round 2: both embedding scripts write an object with "windows", never a bare list
        with self.s.guard():
            self.start()
            open(os.path.join(self.out, "e.titanetsent.emb.npy"), "wb").write(npy())
            seg = os.path.join(self.out, "e.titanetsent.seg.json")
            json.dump(real_seg("e"), open(seg, "w"))
            self.assertTrue(run_all.emb_ok("e"))
            json.dump({"id": "e"}, open(seg, "w"))             # no windows: not whole
            self.assertFalse(run_all.emb_ok("e"))
            json.dump([], open(seg, "w"))                      # not the shape either script writes
            self.assertFalse(run_all.emb_ok("e"))

    def test_zero_byte_audio_is_no_audio(self):
        # review round 2: a zero-byte audio file is a failed download, not audio to transcribe
        self.s.add_video(2027, "z", "Senate Session 01/06/2027")
        open(os.path.join(self.s.audio, "2027", "z.m4a"), "wb").close()
        with self.s.guard():
            self.start()
            self.assertEqual(self.ids(), [])
            self.assertIn("z", run_all.NO_AUDIO)

    def test_half_written_words_are_redone(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        open(os.path.join(self.out, "a.asr.json"), "w").write('{"words": [{"s": 1')
        with self.s.guard():
            self.start()
            run_all.main()
        self.assertIn(("a", "asr"), self.steps.calls)

    # --- review round 1 ------------------------------------------------------------------------
    def test_old_done_marker_without_metadata_is_repaired(self):
        # H2: the old batch marked Assembly clips done before writing metadata
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9603)
        json.dump({"words": []}, open(os.path.join(self.out, "asm-9603.asr.json"), "w"))
        open(os.path.join(self.out, "asm-9603.titanetsent.emb.npy"), "wb").write(npy())
        json.dump(real_seg("asm-9603"), open(os.path.join(self.out, "asm-9603.titanetsent.seg.json"), "w"))
        with self.s.guard():
            self.start(ASSEMBLY=root)
            run_all.SH.mark_done("asm-9603")
            run_all.main()
        self.assertTrue(os.path.exists(os.path.join(self.out, "asm-9603.meta.json")))

    def old_assembly_clip(self, clip_id):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", clip_id)
        vid = f"asm-{clip_id}"
        json.dump({"words": []}, open(os.path.join(self.out, f"{vid}.asr.json"), "w"))
        open(os.path.join(self.out, f"{vid}.titanetsent.emb.npy"), "wb").write(npy())
        json.dump(real_seg(vid), open(os.path.join(self.out, f"{vid}.titanetsent.seg.json"), "w"))
        # what the old batch wrote: no data key, a numeric kind, bare "year"
        json.dump({"id": vid, "kind": 0, "year": "2027", "date": "2027-01-06", "title": "Old title",
                   "hours": 1.0, "caption_status": "none", "chamber": "assembly", "clip_dir": "sessions/2027/x"},
                  open(os.path.join(self.out, f"{vid}.meta.json"), "w"))
        return root, vid

    def test_old_assembly_metadata_is_upgraded(self):
        # #177 review (Lane A MED): old metadata without event_date stayed unexportable
        for with_clips in (True, False):
            with self.subTest(with_clips=with_clips):
                root, vid = self.old_assembly_clip(9610 + with_clips)
                with self.s.guard():
                    self.start(**({"ASSEMBLY": root} if with_clips else {}))
                    run_all.SH.mark_done(vid)
                    run_all.reconcile()
                m = json.load(open(os.path.join(self.out, f"{vid}.meta.json")))
                self.assertEqual((m["event_date"], m["session_year"], m["calendar_year"], m["term_year"]),
                                 ("2027-01-06", 2027, 2027, 1))
                self.assertEqual((m["chamber"], m["source_id"]), ("assembly", f"granicus:{9610 + with_clips}"))
                self.assertEqual(m["title"], "Old title")           # known values are kept
                self.assertEqual(m["clip_dir"], "sessions/2027/x")
                self.assertNotIn("year", m)
                self.assertEqual(m["legacy"]["year"], "2027")
                self.assertIsInstance(m["kind"], str)

    def guessed_meta(self, vid, source):
        m = {"meta_version": run_all.META_VERSION, "id": vid, "title": "Senate press event", "hours": 1.0,
             "chamber": "senate", "kind": "event", "source_id": f"youtube:{vid}", "event_date": "2027-01-07",
             "calendar_year": 2027, "session_year": 2027, "term_year": 1}
        if source != "missing":
            m["date_source"] = source
        json.dump(m, open(os.path.join(self.out, f"{vid}.meta.json"), "w"))

    def test_guessed_or_unsourced_metadata_is_undated(self):
        # review round 2: a helper's copy whose date came from the upload day (or says nowhere where it
        # came from) is not known; with or without the info.json here, it is rewritten undated
        for source in ("upload", "missing"):
            for with_info in (False, True):
                with self.subTest(source=source, with_info=with_info):
                    vid = f"g{source[0]}{int(with_info)}"
                    if with_info:
                        self.s.add_video(2027, vid, "Senate press event", upload_date="20270107")
                    self.guessed_meta(vid, source)
                    with self.s.guard():
                        self.start()
                        self.assertTrue(run_all.write_meta(vid))
                    m = json.load(open(os.path.join(self.out, f"{vid}.meta.json")))
                    self.assertIsNone(m["event_date"])
                    self.assertEqual((m["calendar_year"], m["session_year"], m["term_year"]), (None, None, None))
                    self.assertEqual(m["upload_date_guess"], "2027-01-07")
                    self.assertTrue(run_all.meta_current(m))

    def test_current_metadata_is_not_rewritten(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start()
            run_all.main()
            p = os.path.join(self.out, "a.meta.json")
            before = os.stat(p).st_mtime_ns, open(p).read()
            run_all.reconcile()
            self.assertEqual((os.stat(p).st_mtime_ns, open(p).read()), before)

    def test_old_done_marker_with_half_outputs_is_queued(self):
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9604)
        json.dump({"words": []}, open(os.path.join(self.out, "asm-9604.asr.json"), "w"))
        with self.s.guard():
            self.start(ASSEMBLY=root)
            run_all.SH.mark_done("asm-9604")
            self.assertEqual(self.ids(), ["asm-9604"])

    def test_corrupt_outputs_are_never_certified(self):
        # H3: one-byte files, no segment file
        self.s.add_video(2027, "bad", "Senate Session 01/06/2027")
        for ext in (".asr.json", ".named.thr0.6.json", ".titanetsent.emb.npy"):
            open(os.path.join(self.out, f"bad{ext}"), "w").write("x")
        with self.s.guard():
            self.start()
            run_all.reconcile()
            self.assertFalse(run_all.SH.is_done("bad"))
            self.assertFalse(os.path.exists(os.path.join(self.out, "bad.manifest.json")))
            self.assertEqual(self.ids(), ["bad"])          # a half-written name output is redone
            run_all.main()
            self.assertTrue(run_all.SH.is_done("bad"))
        self.assertIn(("bad", "asr"), self.steps.calls)
        self.assertIn(("bad", "embed"), self.steps.calls)

    def test_non_m4a_audio_is_transcribed(self):
        # H6: yt-dlp may save .webm when there is no m4a
        self.s.add_video(2027, "wb", "Senate Session 01/06/2027")
        d = os.path.join(self.s.audio, "2027")
        os.rename(os.path.join(d, "wb.m4a"), os.path.join(d, "wb.webm"))
        with self.s.guard():
            self.start()
            self.assertEqual(self.ids(), ["wb"])

    def test_archived_but_no_audio_is_unresolved(self):
        self.s.add_video(2027, "na", "Senate Session 01/06/2027")
        os.rename(os.path.join(self.s.audio, "2027", "na.m4a"), os.path.join(self.s.root, "na.m4a"))
        with self.s.guard():
            self.start()
            u = (run_all.queue(), run_all.report_unresolved())[1]
        self.assertEqual(u["no_audio"], ["na"])

    def test_missing_senate_root_is_reported_not_created(self):
        # M9
        root = os.path.join(self.s.root, "audio-not-mounted")
        with self.s.guard():
            self.start(SENATE_AUDIO_ROOT=root, YOUTUBE_LOCK=os.path.join(root, ".youtube.lock"))
            self.assertEqual(run_all.main(), 2)
        self.assertFalse(os.path.exists(root))
        u = json.load(open(os.path.join(self.out, "unresolved.json")))
        self.assertEqual(u["unreadable_roots"], [root])

    def test_last_download_after_the_empty_scan_is_not_missed(self):
        # M10: the downloader finishes a video between the scan and the lock check
        with self.s.guard():
            self.start()
            def finished_just_now():
                self.s.add_video(2027, "late", "Senate Session 01/06/2027")
                return False
            run_all.downloads_running = finished_just_now
            try:
                run_all.main()
            finally:
                run_all.downloads_running = run_all._downloads_running
            self.assertTrue(run_all.SH.is_done("late"))

    def test_delivery_retries_are_bounded(self):
        # M11
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        self.s.scenario(rsync=23)
        shared = os.path.join(self.s.root, "nas")
        with self.s.guard():
            for _ in range(4):
                self.start(SEND_TO="main:out/", SHARED=shared, MAX_DELIVERY_ATTEMPTS="2")
                run_all.SH = shared_state.Shared(shared, os.path.join(self.out, "done"), self.logs.append, me="h")
                run_all.main()
        self.assertEqual(json.load(open(os.path.join(self.out, "a.delivery.json")))["attempts"], 2)
        self.assertEqual(json.load(open(os.path.join(self.out, "unresolved.json")))["unsent"], ["a"])

    def test_helper_needs_a_shared_list(self):
        # M12: the main machine takes every year, so a helper must claim through SHARED
        with self.s.guard():
            self.start(SEND_TO="main:out/")
            self.assertEqual(run_all.main(), 2)
        self.assertTrue(any("SHARED" in m for m in self.logs), self.logs)

    # --- #247: finished means whole, and a night that is not finished says so -----------------------
    def whole(self, vid, *leave_out):
        """The outputs of a finished video, without those that end in leave_out."""
        src = [os.path.join(d, f) for d, _, fs in os.walk(self.s.root) for f in fs
               if f == f"{vid}.m4a" or f == "audio.mp3" and d.endswith("-c" + vid.split("-")[-1])]
        for step in ("asr", "embed", "name"):
            FakeSteps(self.out)(["--src", src[0]] if src else None, vid, step)
        json.dump({"id": vid}, open(os.path.join(self.out, f"{vid}.meta.json"), "w"))
        for ext in leave_out:
            os.replace(os.path.join(self.out, vid + ext), os.path.join(self.s.root, vid + ext))

    def test_one_good_output_does_not_hide_the_missing_ones(self):
        # item 2: a named file (Senate) or metadata (Assembly) alone kept a video out of the queue and
        # out of the report
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9620)
        self.s.add_video(2027, "sen", "Senate Session 01/06/2027")
        for marked in (False, True):
            with self.subTest(marked=marked), self.s.guard():
                self.whole("sen", ".asr.json", ".titanetsent.emb.npy")
                self.whole("asm-9620", ".titanetsent.emb.npy", run_all.NAMED)
                self.start(ASSEMBLY=root)
                if marked:
                    run_all.SH.mark_done("sen")
                    run_all.SH.mark_done("asm-9620")
                self.assertEqual(sorted(self.ids()), ["asm-9620", "sen"])
                self.assertEqual(run_all.main(), 0)
                self.assertEqual(self.ids(), [])

    def test_finished_elsewhere_is_not_queued(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start()
            run_all.SH.mark_done("a")                      # done, and nothing of it here
            self.assertEqual(self.ids(), [])
            self.whole("a", ".asr.json", ".titanetsent.emb.npy", ".titanetsent.seg.json", ".meta.json")
            self.assertEqual(self.ids(), ["a"])            # the main machine: a named file and no words
            self.start(SEND_TO="main:out/", SHARED=os.path.join(self.s.root, "nas"))
            self.assertEqual(self.ids(), [])               # a helper: the main machine's copy
            self.whole("a", ".titanetsent.emb.npy")        # and what a try of its own left behind
            self.assertEqual(self.ids(), [])

    def test_metadata_alone_is_no_proof_of_another_machine(self):
        # review round 1: a done mark and only the metadata left were skipped for ever, and not reported
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9622)
        self.s.add_video(2027, "sen", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start(ASSEMBLY=root)
            for vid in ("sen", "asm-9622"):
                self.whole(vid, ".asr.json", ".titanetsent.emb.npy", ".titanetsent.seg.json", run_all.NAMED)
                run_all.SH.mark_done(vid)
            self.assertEqual(sorted(self.ids()), ["asm-9622", "sen"])

    def test_an_output_that_goes_bad_is_seen(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start()
            self.whole("a")
            self.assertEqual(self.ids(), [])
            open(os.path.join(self.out, "a.asr.json"), "w").write("{")
            self.assertEqual(self.ids(), ["a"])

    def test_archived_without_info_json_is_reported(self):
        # item 3: the batch listed *.info.json files, so this video was in no queue and no report
        for vid, content in (("gone", None), ("half", '{"id": '), ("list", "[1]")):
            self.s.add_video(2027, vid, "Senate Session 01/06/2027")
            info = os.path.join(self.s.audio, "2027", f"{vid}.info.json")
            os.replace(info, os.path.join(self.s.root, vid)) if content is None else open(info, "w").write(content)
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
        u = json.load(open(os.path.join(self.out, "unresolved.json")))
        self.assertEqual(u["no_info"], ["gone", "half", "list"])

    def test_a_done_mark_with_half_outputs_is_repaired_through_the_shared_list(self):
        # item 4: queued every night, and refused by the shared claims every night
        root = os.path.join(self.s.root, "archive")
        self.s.add_clip(root, "sessions", "2027-01-06", 9621)
        with self.s.guard():
            self.start(ASSEMBLY=root)
            self.whole("asm-9621", ".titanetsent.emb.npy", ".meta.json", run_all.NAMED)
            run_all.SH = shared_state.Shared(os.path.join(self.s.root, "nas"), os.path.join(self.out, "done"),
                                             self.logs.append, me="test")
            run_all.SH.mark_done("asm-9621")
            self.assertEqual(run_all.main(), 0)
            self.assertTrue(run_all.bundle_complete("asm-9621"))
        self.assertIn(("asm-9621", "embed"), self.steps.calls)

    def test_voiceprint_table_must_be_whole(self):
        # item 5: six bytes of header passed
        p = os.path.join(self.out, "e.titanetsent.emb.npy")
        json.dump(real_seg("e"), open(os.path.join(self.out, "e.titanetsent.seg.json"), "w"))   # one window
        with self.s.guard():
            self.start()
            for name, data, ok in (("whole", npy(1), True), ("magic only", b"\x93NUMPY", False),
                                   ("header only", npy(1)[:-8], False), ("cut short", npy(1)[:-1], False),
                                   ("a row too many", npy(2), False), ("no width", npy(1, 0), False),
                                   ("whole numbers", npy(1).replace(b"<f4", b"<i4"), False),
                                   ("column by column", npy(1).replace(b"False", b"True "), False),
                                   ("another NumPy version", npy(1).replace(b"NUMPY\x01", b"NUMPY\x09"), False), ("not a table", npy(1).replace(b"(1, 2)", b"(2,)  "), False),
                                   ("bad header", npy(1).replace(b"{", b"["), False)):
                with self.subTest(name):
                    open(p, "wb").write(data)
                    self.assertIs(run_all.emb_ok("e"), ok)

    def test_a_failed_video_is_not_all_done(self):
        # item 14: "all done", exit 0, and nothing in the report until the last try
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start(fail={"asr"})
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            u = json.load(open(os.path.join(self.out, "unresolved.json")))
            self.assertEqual(([x["id"] for x in u["retrying"]], u["failed"]), (["a"], []))
            self.assertEqual(u["retrying"][0]["step"], "asr")
            self.assertNotIn("all done", self.logs)
            self.start()
            self.assertEqual(run_all.main(), 0)
            u = json.load(open(os.path.join(self.out, "unresolved.json")))
            self.assertEqual(u["retrying"], [])
            self.assertIn("all done", self.logs)

    def test_a_failure_no_later_run_will_try_does_not_keep_the_night_open(self):
        # review round 1: exit 7 every night for ever, for a video this machine will never take again
        root = os.path.join(self.s.root, "archive")
        d = self.s.add_clip(root, "sessions", "2027-01-06", 9623, captions="yes")      # its captions have come
        with open(os.path.join(d, "captions.vtt"), "w") as f:
            f.write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "word " * 9000 + "\n")
        self.s.add_video(2027, "big", "Senate Session 01/06/2027")
        self.s.add_video(2027, "again", "Senate Session 01/07/2027")
        for tries in (1, 3):
            with self.subTest(tries=tries), self.s.guard():
                self.start(ASSEMBLY=root)
                for vid in ("big", "asm-9623"):
                    json.dump({"attempts": tries, "step": "asr"}, open(os.path.join(self.out, f"{vid}.failed"), "w"))
                open(os.path.join(self.out, "big.toobig"), "w").write("asr 20 GB > 16 GB\n")
                self.assertEqual(run_all.main(), 0)
                u = json.load(open(os.path.join(self.out, "unresolved.json")))
                self.assertEqual((u["failed"], u["retrying"], u["too_big"]), ([], [], ["big"]))
                self.assertIn("all done", self.logs)

    def test_a_helper_leaves_a_result_the_main_machine_finished(self):
        # review round 2: it was sent again over the finished one, or, not whole here, kept exit 7 for ever
        nas = os.path.join(self.s.root, "nas")
        os.makedirs(os.path.join(nas, "done"))
        records = {}
        for vid in ("whole", "half"):
            self.whole(vid, *([".asr.json"] if vid == "half" else []))
            records[vid] = os.path.join(self.out, f"{vid}.delivery.json")
            json.dump({"sent": False, "attempts": 1}, open(records[vid], "w"))
            open(os.path.join(nas, "done", vid), "w").close()          # only the shared list knows yet
        with self.s.guard():
            self.start(SEND_TO=os.path.join(self.s.root, "main-out") + "/", SHARED=nas)
            run_all.SH = shared_state.Shared(nas, os.path.join(self.out, "done"), self.logs.append, me="h")
            self.assertEqual(run_all.main(), 0)
        self.assertEqual(self.s.calls("rsync"), [])
        self.assertEqual({json.load(open(p))["sent"] for p in records.values()}, {False})

    def test_an_unreadable_root_does_not_bring_back_a_clip_a_readable_one_ruled_out(self):
        root = os.path.join(self.s.root, "archive")
        d = self.s.add_clip(root, "sessions", "2027-01-06", 9624, captions="yes")
        with open(os.path.join(d, "captions.vtt"), "w") as f:
            f.write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "word " * 9000 + "\n")
        for vid in ("asm-9624", "asm-1", "gone"):              # captioned; in no folder read; a Senate video nobody has
            json.dump({"attempts": 1}, open(os.path.join(self.out, f"{vid}.failed"), "w"))
        with self.s.guard():
            self.start(ASSEMBLY=f"{root}:{os.path.join(self.s.root, 'not-mounted')}")
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
        u = json.load(open(os.path.join(self.out, "unresolved.json")))
        self.assertEqual([x["id"] for x in u["retrying"]], ["asm-1"])

    def test_a_claim_that_names_nobody_is_left_over_work(self):
        # stopped between making own.1 and writing the name: "all done", exit 0, and the video waited
        nas = os.path.join(self.s.root, "nas")
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        d = os.path.join(nas, "claims", "a")
        os.makedirs(d)
        for text, code, left in (("", run_all.UNFINISHED, ["a"]), ("other\n", 0, [])):      # and one someone works on
            with self.subTest(text=text), self.s.guard():
                open(os.path.join(d, "own.1"), "w").write(text)
                self.logs.clear()
                self.start()
                run_all.SH = shared_state.Shared(nas, os.path.join(self.out, "done"), self.logs.append, me="test")
                self.assertEqual(run_all.main(), code)
                u = json.load(open(os.path.join(self.out, "unresolved.json")))
                self.assertEqual([x["id"] for x in u["retrying"]], left)
                self.assertEqual("all done" in self.logs, not left)

    # --- #246: another sound file under the same id ----------------------------------------------------
    def as_an_older_version_left_it(self, vid):
        """Files from before each said what it was made from."""
        for ext in (".asr.json", ".titanetsent.seg.json", run_all.NAMED):
            p = os.path.join(self.out, vid + ext)
            d = {k: v for k, v in json.load(open(p)).items() if not k.startswith("source_") and not k.endswith("_sha256")}
            json.dump(d, open(p, "w"))

    def swap(self, src):
        """Other sound in the same place, as big as before."""
        with open(src, "r+b") as f:
            f.seek(100)
            f.write(os.urandom(8))

    def unresolved(self):
        with open(os.path.join(self.out, "unresolved.json")) as f:
            return json.load(f)

    def test_a_finished_video_with_a_replaced_sound_file_waits_for_a_person(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src = os.path.join(self.s.audio, "2027", "a.m4a")
        o = lambda ext: os.path.join(self.out, f"a{ext}")          # noqa: E731
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            before = {f: open(os.path.join(self.out, f), "rb").read() for f in os.listdir(self.out) if f.startswith("a.")}
            self.swap(src)
            self.steps.calls.clear()
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            self.assertEqual((self.unresolved()["sound_replaced"], self.steps.calls), (["a"], []))
            self.assertEqual(before, {f: open(os.path.join(self.out, f), "rb").read() for f in before})
            # a person starts it
            self.assertEqual(run_all.main("a"), 0)
            self.assertEqual(run_all.main(), 0)
            self.assertEqual([s for _, s in self.steps.calls], ["asr", "embed", "name", "guests"])
            self.assertTrue(run_all.outputs_ok("a") and os.path.exists(o(".manifest.json")))
            self.assertEqual(self.unresolved()["sound_replaced"], [])

    def test_a_redo_makes_the_guest_check_again_whatever_stops_it(self):
        # review: stopped right after the redo, or with the guest step failing once, the old check stayed
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src, stop = os.path.join(self.s.audio, "2027", "a.m4a"), os.path.join(self.s.diar, "STOP")
        guests = os.path.join(self.out, "a.guests.json")
        for how in ("stop", "fail"):
            with self.subTest(how=how), self.s.guard():
                self.start()
                self.assertEqual(run_all.main(), 0)
                self.swap(src)
                self.assertEqual(run_all.main("a"), 0)
                self.start(fail={"guests"} if how == "fail" else ())
                step = run_all.run
                if how == "stop":
                    run_all.run = lambda cmd, v, name: (step(cmd, v, name), open(stop, "w").close() if name == "name" else None)[0]
                run_all.main()
                self.assertFalse(os.path.exists(guests))
                self.start()
                self.assertEqual(run_all.main(), 0)
                self.assertTrue(os.path.exists(guests))
                os.rename(os.path.join(self.out, "replaced"), os.path.join(self.out, "replaced-" + how))

    def test_a_redo_cut_off_anywhere_is_just_run_again(self):
        # review: cut off between the words and the guests, new words got the old guests, and exit 0
        class Cut(Exception):
            pass
        real = os.replace
        for record in (True, False):                          # words that name their sound, and older ones
            n, cut = 0, True
            while cut:
                n += 1
                vid = f"v{int(record)}{n}"
                self.s.add_video(2027, vid, "Senate Session 01/06/2027")
                src = os.path.join(self.s.audio, "2027", f"{vid}.m4a")
                o = lambda ext: os.path.join(self.out, vid + ext)          # noqa: E731
                with self.subTest(record=record, moves=n), self.s.guard():
                    self.start()
                    self.assertEqual(run_all.main(), 0)
                    None if record else self.as_an_older_version_left_it(vid)
                    json.dump(["old"], open(o(".guests.json"), "w"))
                    open(o(".dict.json"), "w").write('{"date": "2027-01-06"}')
                    self.swap(src)
                    moved = []

                    def counted(a, b):
                        if "/replaced/" in b:
                            if len(moved) == n:
                                raise Cut
                            moved.append(a)
                        real(a, b)
                    os.replace = counted
                    try:
                        cut = False
                        run_all.main(vid)
                    except Cut:
                        cut = True
                    finally:
                        os.replace = real
                    old_words = os.path.exists(o(".asr.json"))
                    run_all.main()                            # a batch between the two halves
                    guests = json.load(open(o(".guests.json"))) if os.path.exists(o(".guests.json")) else None
                    self.assertTrue(guests != ["old"] or old_words, "old guests next to new words")
                    if cut:
                        self.assertEqual(run_all.main(vid), 0)
                        self.assertEqual(run_all.main(), 0)
                    self.assertEqual(json.load(open(o(".guests.json"))), [])
                    self.assertFalse(os.path.exists(o(".dict.json")))
                    self.assertEqual(run_all.words(vid)["source"]["source_sha256"], run_all.pieces.file_sha256(src))
            self.assertGreater(n, 5)

    def test_a_redo_reads_the_length_again_and_starts_its_tries_afresh(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=1)
        info, meta = os.path.join(self.s.audio, "2027", "a.info.json"), os.path.join(self.out, "a.meta.json")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            d = json.load(open(meta))
            json.dump(d | {"kept": "by hand"}, open(meta, "w"))
            json.dump({"attempts": 2}, open(os.path.join(self.out, "a.failed"), "w"))     # a crash right after finish()
            json.dump(json.load(open(info)) | {"duration": 7200}, open(info, "w"))
            self.assertEqual(run_all.main("a"), 0)
            m = json.load(open(meta))                         # there all the time: the export needs it
            self.assertEqual((m["hours"], m["kept"], m["event_date"]), (2.0, "by hand", "2027-01-06"))
            self.assertEqual(run_all.attempts("a"), 0)
            self.assertEqual(run_all.main(), 0)
            self.assertEqual(json.load(open(meta))["hours"], 2.0)

    def test_a_redo_takes_the_length_from_the_year_folder_with_the_sound(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=2)
        stale = os.path.join(self.s.year_dir(2028), "a.info.json")            # left behind, no sound next to it
        info = json.load(open(os.path.join(self.s.audio, "2027", "a.info.json")))
        json.dump(info | {"duration": 3600}, open(stale, "w"))
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.assertEqual(run_all.main("a"), 0)
            self.assertEqual(run_all.main(), 0)
            self.assertEqual(json.load(open(os.path.join(self.out, "a.meta.json")))["hours"], 2.0)

    def test_batch_redo_metadata_and_export_look_at_one_sound_file(self):
        # review: the same id finished from 2027, then other sound of the same length in 2028. The old file hid it
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=2)
        old, new = (os.path.join(self.s.audio, y, "a.m4a") for y in ("2027", "2028"))
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.s.add_video(2028, "a", "Senate Session 01/06/2027", hours=1)
            self.swap(new)
            listed = os.path.join(self.s.audio, "2028", "done.txt")
            os.replace(listed, listed + ".later")             # still downloading: 2027 speaks for it
            self.assertEqual((run_all.main(), run_all.find_year("a")), (0, "2027"))
            self.assertEqual(run_all.main("a"), 0)
            self.assertEqual(json.load(open(os.path.join(self.out, "a.meta.json")))["hours"], 2.0)
            self.assertEqual(run_all.main(), 0)
            os.replace(listed + ".later", listed)
            self.assertEqual((run_all.main(), run_all.find_year("a")), (run_all.UNFINISHED, "2028"))
            self.assertEqual(run_all.SOUND_REPLACED, ["a"])

    def test_replaced_sound_is_seen_with_its_info_json_in_another_folder(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src, info = (os.path.join(self.s.audio, "2027", "a" + e) for e in (".m4a", ".info.json"))
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.swap(src)
            os.replace(info, os.path.join(self.s.year_dir(2028), "a.info.json"))
            self.assertEqual((run_all.main(), run_all.SOUND_REPLACED), (run_all.UNFINISHED, ["a"]))

    def test_a_video_over_the_cap_is_not_done_from_an_older_folder(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=1)
        self.s.add_video(2028, "a", "Senate Session 01/06/2027", hours=3)
        with self.s.guard():
            self.start(MAX_HOURS="2")
            self.assertEqual(run_all.queue(), [])
            self.assertEqual(run_all.OVER_CAP["a"]["hours"], 3)

    def test_a_redo_of_a_clip_whose_media_json_names_other_sound_moves_nothing(self):
        root = os.path.join(self.s.root, "archive")
        d = self.s.add_clip(root, "sessions", "2027-01-06", 9630)
        m, mp3 = os.path.join(d, "media.json"), os.path.join(d, "audio.mp3")
        media = json.load(open(m))
        with self.s.guard():
            self.start(ASSEMBLY=root)
            self.assertEqual(run_all.main(), 0)
            before = sorted(os.listdir(self.out))
            json.dump(media | {"files": {"mp3": {"sha256": "0" * 64}}}, open(m, "w"))
            self.assertEqual(run_all.main("asm-9630"), 1)
            self.assertEqual(sorted(os.listdir(self.out)), before)
            json.dump(media | {"files": {"mp3": {"sha256": run_all.pieces.file_sha256(mp3)}}}, open(m, "w"))
            self.assertEqual(run_all.main("asm-9630"), 0)

    def test_a_redo_without_metadata_is_still_done_again(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=2)
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            os.replace(os.path.join(self.out, "a.meta.json"), os.path.join(self.s.root, "a.meta.json"))
            self.assertEqual(run_all.main("a"), 0)
            self.assertEqual(run_all.main(), 0)
            self.assertTrue(os.path.exists(os.path.join(self.out, "a.asr.json")))

    def test_a_redo_survives_metadata_that_is_not_an_object(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=2)
        meta = os.path.join(self.out, "a.meta.json")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            with open(meta, "w") as f:
                f.write("[1]")
            self.assertEqual(run_all.main("a"), 0)
            self.assertEqual(json.load(open(meta))["hours"], 2.0)

    def test_a_helper_does_not_take_a_left_out_year_from_an_older_folder(self):
        for y in (2027, 2028):
            self.s.add_video(y, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start(SEND_TO="main:out/", SHARED=os.path.join(self.s.root, "nas"), YEARS="2027")
            self.assertEqual((run_all.queue(), run_all.LEFT_OUT), ([], {"2028": 1}))

    def test_a_redo_the_batch_would_leave_out_moves_nothing(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", hours=2)
        sound = os.path.join(self.s.audio, "2027", "a.m4a")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            before = sorted(os.listdir(self.out))
            self.start(MAX_HOURS="1")
            self.assertEqual(run_all.main("a"), 1)
            self.start()
            os.chmod(sound, 0)
            try:
                if not os.access(sound, os.R_OK):                              # root reads everything
                    self.assertEqual(run_all.main("a"), 1)
            finally:
                os.chmod(sound, 0o644)
            self.assertEqual(sorted(os.listdir(self.out)), before)
            self.assertEqual(run_all.main("a"), 0)

    def test_a_redo_that_nothing_would_follow_is_refused(self):
        root = os.path.join(self.s.root, "archive")
        d = self.s.add_clip(root, "sessions", "2027-01-06", 9630)
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start(ASSEMBLY=root)
            self.assertEqual(run_all.main(), 0)
            before = sorted(os.listdir(self.out))
            self.assertEqual(run_all.main("nobody"), 1)
            self.assertEqual(run_all.main(""), 1)             # an unset $ID must not start the whole batch
            self.assertEqual(run_all.main(" "), 1)
            os.replace(os.path.join(self.s.audio, "2027", "a.m4a"), os.path.join(self.s.root, "a.m4a"))
            self.assertEqual(run_all.main("a"), 1)            # no sound file
            with open(os.path.join(d, "captions.vtt"), "w") as f:
                f.write("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "word " * 9000 + "\n")
            m = os.path.join(d, "media.json")
            json.dump(json.load(open(m)) | {"captions": "yes"}, open(m, "w"))
            self.assertEqual(run_all.main("asm-9630"), 1)     # captions came: the batch leaves it out now
            self.start(ASSEMBLY=root, SEND_TO="main:out/")
            self.assertEqual(run_all.main("a"), 1)
            with youtube_lock.hold(os.path.join(self.s.diar, "run_all.lock"), os.path.join(self.s.root, "x"), job="batch"):
                self.assertEqual(run_all.main("a"), run_all.BUSY)
            self.assertEqual(sorted(os.listdir(self.out)), before)

    def test_an_old_voiceprint_file_is_not_hashed(self):
        self.whole("a")
        with self.s.guard():
            self.start()
            real, run_all.pieces.file_sha256 = run_all.pieces.file_sha256, lambda p: self.fail(f"read {p}")
            try:
                self.assertTrue(run_all.emb_ok("a"))
                seg = os.path.join(self.out, "a.titanetsent.seg.json")
                d = json.load(open(seg))
                json.dump(d | {"npy_sha256": "0"}, open(seg, "w"))

                def gone(p):
                    raise FileNotFoundError(p)
                run_all.pieces.file_sha256 = gone
                self.assertFalse(run_all.emb_ok("a"))
            finally:
                run_all.pieces.file_sha256 = real

    def test_success_ends_the_count_of_tries(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start(fail={"embed"})
            run_all.main()
            self.assertEqual(run_all.attempts("a"), 1)
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.assertEqual(run_all.attempts("a"), 0)

    def test_an_unfinished_video_with_a_replaced_sound_file_starts_anew(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src = os.path.join(self.s.audio, "2027", "a.m4a")
        with self.s.guard():
            self.start(fail={"embed"})
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            self.swap(src)
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.assertEqual([s for _, s in self.steps.calls], ["asr", "embed", "name", "guests"])

    def test_one_id_in_two_year_folders_is_finished_once(self):
        # review: with other sound in each folder it was done from one, then from the other, for ever
        for y in (2026, 2027):
            self.s.add_video(y, "a", "Senate Session 01/06/2027")
        self.swap(os.path.join(self.s.audio, "2026", "a.m4a"))
        with self.s.guard():
            self.start()
            step = run_all.run

            def bounded(cmd, v, name):
                if len(self.steps.calls) > 20:
                    raise AssertionError("the same video again and again")
                return step(cmd, v, name)
            run_all.run = bounded
            for _ in range(2):
                self.assertEqual(run_all.main(), 0)
            self.assertEqual([s for _, s in self.steps.calls], ["asr", "embed", "name", "guests"])

    def test_a_helpers_unsent_result_with_a_replaced_sound_file(self):
        # review: the old bundle was sent and marked done, and nobody heard of the new sound. The main
        # machine has the same sound file, and reports it
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src, nas = os.path.join(self.s.audio, "2027", "a.m4a"), os.path.join(self.s.root, "nas")
        main_out = os.path.join(self.s.root, "main-home", "out")
        os.makedirs(main_out)
        self.s.scenario(rsync=23)
        with self.s.guard():
            self.start(SEND_TO=main_out + "/", SHARED=nas)
            run_all.SH = shared_state.Shared(nas, os.path.join(self.out, "done"), self.logs.append, me="h")
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            self.swap(src)
            self.s.scenario(rsync=0)
            run_all.main()
            self.start(SENATE_DIARIZE_HOME=os.path.dirname(main_out), SHARED=nas)
            run_all.SH = shared_state.Shared(nas, os.path.join(main_out, "done"), self.logs.append, me="m")
            open(os.path.join(self.s.root, "main-home", ".pipeline-folder"), "w").write("pipeline\n")
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            with open(os.path.join(main_out, "unresolved.json")) as f:
                self.assertEqual(json.load(f)["sound_replaced"], ["a"])

    def test_a_sound_file_copied_again_is_read_once(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src = os.path.join(self.s.audio, "2027", "a.m4a")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            os.utime(src, (1, 1))                              # the same content, another time
            real, read = run_all.pieces.file_sha256, []
            run_all.pieces.file_sha256 = lambda p: (read.append(p), real(p))[1]
            try:
                for _ in range(5):
                    self.assertEqual(self.ids(), [])
            finally:
                run_all.pieces.file_sha256 = real
            self.assertEqual(read.count(src), 1)

    def test_a_repair_is_not_exported_halfway(self):
        # review: new words of the old size next to the old names looked finished to the export
        import export_transcripts
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), 0)
            self.assertIsNone(export_transcripts.pending_reason(self.out, "a"))
            words = os.path.join(self.out, "a.asr.json")
            os.replace(words, words + ".lost")
            step, seen = run_all.run, []
            run_all.run = lambda cmd, v, name: (step(cmd, v, name), seen.append(export_transcripts.pending_reason(self.out, "a")))[0]
            self.assertEqual(run_all.main(), 0)
            self.assertEqual(seen[:2], ["no manifest"] * 2)          # after the words, and after the names
            self.assertIsNone(export_transcripts.pending_reason(self.out, "a"))

    def test_finished_work_with_no_record_stays_finished(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        with self.s.guard():
            self.start()
            self.whole("a")
            run_all.SH.mark_done("a")
            with open(os.path.join(self.s.audio, "2027", "a.m4a"), "ab") as f:
                f.write(b"more")
            self.assertEqual(self.ids(), [])

    def test_a_step_made_from_other_words_is_not_used(self):
        # stopped after new words, or between the two voiceprint files: the old file has as many rows
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        src = os.path.join(self.s.audio, "2027", "a.m4a")
        o = lambda ext: os.path.join(self.out, f"a{ext}")          # noqa: E731
        with self.s.guard():
            self.start()
            self.whole("a")
            self.as_an_older_version_left_it("a")
            self.assertTrue(run_all.outputs_ok("a"))
            run_all.run(["--src", src], "a", "asr")
            self.assertFalse(run_all.emb_ok("a") or run_all.named_ok("a"))      # from before the words
            run_all.run([], "a", "embed")
            run_all.run([], "a", "name")
            self.assertTrue(run_all.outputs_ok("a"))
            whole = open(o(".titanetsent.emb.npy"), "rb").read()
            open(o(".titanetsent.emb.npy"), "wb").write(whole[:-1] + b"\x01")    # another file of the same size
            self.assertFalse(run_all.emb_ok("a"))
            open(o(".titanetsent.emb.npy"), "wb").write(whole)
            d = json.load(open(o(".asr.json")))
            json.dump(d | {"words": [{"w": "other"}]}, open(o(".asr.json"), "w"))
            self.assertFalse(run_all.emb_ok("a") or run_all.named_ok("a"))

    def test_a_stop_before_the_first_video_still_reports_failures(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        json.dump({"attempts": 1}, open(os.path.join(self.out, "a.failed"), "w"))
        open(os.path.join(self.s.diar, "STOP"), "w").close()
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
        self.assertEqual([x["id"] for x in json.load(open(os.path.join(self.out, "unresolved.json")))["retrying"]], ["a"])

    def test_a_failed_later_step_is_reported_and_tried_once_a_run(self):
        for vid in ("a", "b"):
            self.s.add_video(2027, vid, "Senate Session 01/06/2027")
        steno = os.path.join(self.s.diar, "work", "steno")
        os.makedirs(steno)
        open(os.path.join(steno, "steno_2027-01-06.txt"), "w").write("fixture\n")
        with self.s.guard():
            self.start(fail={("a", "guests")})             # and "dictionary" writes nothing (FakeSteps)
            self.assertEqual(run_all.main(), run_all.UNFINISHED)
            u = json.load(open(os.path.join(self.out, "unresolved.json")))
            self.assertEqual([(x["id"], x["step"]) for x in u["steps_failed"]],
                             [("a", "dictionary"), ("a", "guests"), ("b", "dictionary")])
            self.assertEqual(self.steps.calls.count(("a", "guests")), 1)
            self.assertEqual(self.steps.calls.count(("b", "dictionary")), 1)
            self.assertTrue(run_all.SH.is_done("a"))       # the video itself is finished

    def test_run_records_carry_the_data_key(self):
        # a joint hearing was recorded as chamber "senate", kind 1, with no session_year
        self.s.add_video(2027, "j", "Joint Legislative Budget Hearing 02/03/2027")
        for fail in ({"asr"}, ()):                         # a failed video has no metadata file yet
            with self.subTest(fail=fail), self.s.guard():
                self.start(fail=fail)
                run_all.main()
                row = [json.loads(l) for l in open(os.path.join(self.out, "runs.jsonl"))][-1]
                self.assertEqual({k: row[k] for k in run_all.KEY_FIELDS},
                                 {"chamber": "joint", "kind": "hearing", "source_id": "yt:j", "event_date": "2027-02-03",
                                  "calendar_year": 2027, "session_year": 2027, "term_year": 1})

    # --- loud, even with nothing to do ----------------------------------------------------------
    def test_unreadable_root_reported_with_an_empty_queue(self):
        with self.s.guard():
            self.start(ASSEMBLY=os.path.join(self.s.root, "nas-not-mounted"))
            run_all.main()
        u = json.load(open(os.path.join(self.out, "unresolved.json")))
        self.assertEqual(len(u["unreadable_roots"]), 1)
        self.assertTrue(any(m.startswith("unresolved:") for m in self.logs), self.logs)

    def test_two_batches_at_once(self):
        with self.s.guard():
            self.start()
            with youtube_lock.hold(os.path.join(self.s.diar, "run_all.lock"), os.path.join(self.s.root, "x"), job="batch"):
                self.assertEqual(run_all.main(), run_all.BUSY)

    def test_waits_while_a_download_is_running(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027", downloaded=False)
        with self.s.guard():
            e = self.start()
            calls = []
            run_all.downloads_running = lambda: (calls.append(1), len(calls) < 3)[1]
            try:
                self.assertEqual(run_all.main(), 0)
            finally:
                run_all.downloads_running = run_all._downloads_running
        self.assertEqual(len(calls), 4)    # two waits, then one more look after the downloads end


if __name__ == "__main__":
    unittest.main()
