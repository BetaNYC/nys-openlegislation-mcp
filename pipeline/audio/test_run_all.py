"""The batch (run_all.py), offline: scratch folders, stubbed steps, no network.
Run: python3 pipeline/audio/test_run_all.py
Pinning tests ported from the 2026-12-22 review: queue_control, delivery_error,
assembly_commit_order, failed_retry, hearing_kind / short_date (through video_meta), and the code
half of office_years and long_session (their setting halves are in preflight.py)."""
import json
import os
import subprocess
import sys
import unittest
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from testkit import Scratch
import run_all
import shared_state
import youtube_lock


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
        if step == "asr":
            json.dump({"id": vid, "words": []}, open(o(".asr.json"), "w"))
        elif step == "embed":
            open(o(".titanetsent.emb.npy"), "wb").write(b"\x93NUMPY")
            json.dump([], open(o(".titanetsent.seg.json"), "w"))
        elif step == "name":
            json.dump({"result": {}, "turns": []}, open(o(".named.thr0.6.json"), "w"))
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

    def test_video_meta_undated_falls_back_to_upload_date(self):
        self.s.add_video(2027, "u", "Senate press event", upload_date="20270107")
        with self.s.guard():
            self.start()
            self.assertEqual(run_all.video_meta("2027", "u")[1], "2027-01-07")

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
            self.start(SEND_TO=main_out)
            self.assertEqual(run_all.main(), 0)
            self.assertFalse(run_all.SH.is_done("a"))
            self.assertFalse(json.load(open(os.path.join(self.out, "a.delivery.json")))["sent"])
            runs = [json.loads(l) for l in open(os.path.join(self.out, "runs.jsonl"))]
            self.assertEqual(runs[-1]["result"], "unsent")
            self.s.scenario(rsync=0)                       # the main machine is back
            self.start(SEND_TO=main_out)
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
                self.assertEqual(run_all.main(), 0)       # one try per run, then the run ends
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
        for ext in (".asr.json", ".titanetsent.emb.npy", ".named.thr0.6.json"):
            open(os.path.join(self.out, f"old{ext}"), "w").write("{}")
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
        json.dump({"words": []}, open(os.path.join(self.out, "asm-9602.asr.json"), "w"))
        open(os.path.join(self.out, "asm-9602.titanetsent.emb.npy"), "wb").write(b"x")
        with self.s.guard():
            self.start(ASSEMBLY=root)
            run_all.main()
            self.assertTrue(run_all.SH.is_done("asm-9602"))
        self.assertNotIn(("asm-9602", "asr"), self.steps.calls)   # finished words are kept
        self.assertTrue(os.path.exists(os.path.join(self.out, "asm-9602.meta.json")))

    def test_half_written_words_are_redone(self):
        self.s.add_video(2027, "a", "Senate Session 01/06/2027")
        open(os.path.join(self.out, "a.asr.json"), "w").write('{"words": [{"s": 1')
        with self.s.guard():
            self.start()
            run_all.main()
        self.assertIn(("a", "asr"), self.steps.calls)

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
        self.assertEqual(len(calls), 3)


if __name__ == "__main__":
    unittest.main()
