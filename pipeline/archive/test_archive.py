"""Offline tests for the Assembly archive. Run: python3 -m unittest discover -s pipeline/archive

Every test runs in scratch folders (a temporary HOME, ARCHIVE_ROOT and STATE_DIR) with a stub
browser, a frozen clock and no network: opening a socket fails the test. Nothing here reads a
machine's own job settings; those checks live in preflight.py, run by hand.
"""
import asyncio
import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import granicus_archive as ga  # noqa: E402
import session_key  # noqa: E402
import build_index  # noqa: E402
import seed_ledger  # noqa: E402
import caption_file  # noqa: E402
import merge_holding  # noqa: E402
import preflight  # noqa: E402

REAL_FREE_BYTES = ga.free_bytes  # the Scratch tests replace ga.free_bytes; keep the real one

FROZEN = datetime(2027, 1, 7, 2, 0, tzinfo=timezone.utc)  # Jan 6, 2027, 9 pm in New York


def listing(rows):
    """A Granicus listing page with the given rows: (clip, name, 'Jan 06, 2027', '01h 30m')."""
    trs = []
    for i, (clip, name, date, dur) in enumerate(rows):
        trs.append(
            f'<tr class="{"odd" if i % 2 else "even"}"><td>{name}</td><td>{date}</td><td>{dur}</td>'
            f'<td><a href="player/clip/{clip}?view_id=6&clip_id={clip}">Video</a></td>'
            f'<td><a href="https://example.invalid/{clip}.mp3">MP3</a></td>'
            f'<td><a href="https://example.invalid/{clip}.mp4">MP4</a></td></tr>')
    return "<table>" + "".join(trs) + "</table>"


class FakeBrowser:
    """Stands in for Chrome. listings: {view: html}. fail: {clip: exception} raised on media."""

    def __init__(self, listings, fail=None, captions=True):
        self.listings, self.fail, self.captions = listings, fail or {}, captions
        self.pages, self.downloads, self.closed = [], [], False

    async def page(self, url):
        self.pages.append(url)
        if "ViewPublisher.php" in url:
            return self.listings.get(url.rsplit("=", 1)[1], "<table></table>")
        return '<div data-id="1">Speaker</div> [{"time":53,"id":1}] video_url="x.m3u8"'

    async def fetch_text(self, path):
        import base64
        body = b"WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello there, Assembly.\n"
        if not self.captions:
            return {"status": 200, "b64": base64.b64encode(b"WEBVTT\n\n").decode()}  # what the site really sends
        return {"status": 200, "b64": base64.b64encode(body).decode()}

    async def download(self, url, dest, keep_ext=False):
        clip = url.rsplit("/", 1)[-1].split(".")[0]
        if clip in self.fail:
            raise self.fail[clip]
        self.downloads.append(url)
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(b"x" * 10)
        return {"url": url, "file": dest.name, "bytes": 10, "sha256": "0" * 64, "seconds": 1.0,
                "fetched": ga.now(), "download_seconds": 0}

    async def close(self):
        self.closed = True


class Scratch(unittest.TestCase):
    """Scratch roots, no network, frozen clock, settings from a dict."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="archive-test-"))
        self.root = self.tmp / "archive"
        self.root.mkdir()
        self.state = self.tmp / "state"
        self.home = self.tmp / "home"
        self.home.mkdir()
        patches = [
            mock.patch.dict(os.environ, {"HOME": str(self.home)}),
            mock.patch.object(socket.socket, "connect", side_effect=AssertionError("network in a test")),
            mock.patch.object(ga, "clock", lambda: FROZEN),
            mock.patch.object(ga.asyncio, "sleep", self._nosleep),
            mock.patch.object(ga, "free_bytes", lambda p: 10 ** 15),
            mock.patch.object(ga, "print", lambda *a, **k: None, create=True),  # keep test output quiet
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.configure()

    @staticmethod
    async def _nosleep(*a):
        return None

    def configure(self, **env):
        base = {"ARCHIVE_ROOT": str(self.root), "STATE_DIR": str(self.state), "VIEWS": "6,8,7", "WATCHDOG_SECS": "0"}
        base.update(env)
        ga.configure(base)
        ga.LEDGER_HAVE.clear()
        ga.GONE_RUN[0] = 0
        for p in (ga.ROOT, ga.STATE, ga.LEDGER):  # every path the script writes is in scratch
            self.assertTrue(str(Path(p).resolve()).startswith(str(self.tmp.resolve())), p)

    def run_main(self, browser):
        return asyncio.run(ga.main(lambda: self._open(browser)))

    @staticmethod
    async def _open(browser):
        return browser

    def two_disks(self):
        """Pretend the staging folder and the archive are on different disks."""
        stage = str(ga.STAGE)
        return mock.patch.object(ga, "device", lambda p: 1 if str(p).startswith(stage) else 2)

    def summary(self):
        return json.loads((self.state / "last-run.json").read_text())


ROWS6 = [("101", "1-6-27 Session", "Jan 06, 2027", "01h 30m"), ("100", "12-30-26 Session", "Dec 30, 2026", "00h 20m")]
ROWS8 = [("201", "Joint Legislative Budget Hearing: Health", "Feb 03, 2027", "09h 10m")]
ROWS7 = [("301", "Budget Conference Committee", "Mar 20, 2027", "00h 45m")]


def all_views():
    return {"6": listing(ROWS6), "8": listing(ROWS8), "7": listing(ROWS7)}


class Listings(Scratch):
    def test_empty_listing(self):
        """Pinning test empty_listing: a view known to have clips listing none is an error."""
        self.configure(VIEWS="6")
        rc = self.run_main(FakeBrowser({"6": "<html>maintenance</html>"}))
        self.assertNotEqual(rc, 0)
        self.assertEqual(rc, 5)
        self.assertIn("EMPTY LISTING", (self.state / "archive.log").read_text())
        # An empty listing never becomes the snapshot the next run compares against.
        snaps = list((self.root / "_index").glob("view6-*.json"))
        self.assertTrue(snaps)
        self.assertTrue(all(p.name.endswith(".rejected.json") for p in snaps), snaps)

    def test_partial_listing_against_last_snapshot(self):
        self.configure(VIEWS="6")
        (self.root / "_index").mkdir()
        (self.root / "_index" / "view6-sessions-2027-01-05.json").write_text(json.dumps([{}] * 100))
        rc = self.run_main(FakeBrowser({"6": listing(ROWS6)}))
        self.assertEqual(rc, 5)
        self.assertIn("PARTIAL LISTING", (self.state / "archive.log").read_text())

    def test_listing_timeout_does_not_hide_other_views(self):
        class Flaky(FakeBrowser):
            async def page(self, url):
                if url.endswith("view_id=6"):
                    raise TimeoutError("listing timed out")
                return await super().page(url)

        self.configure(VIEWS="6,8")
        rc = self.run_main(Flaky({"8": listing(ROWS8)}))
        self.assertEqual(rc, 5)
        self.assertEqual(self.summary()["views"]["8"]["saved"], 1)
        self.assertIn("LISTING FAILED for view 6", (self.state / "archive.log").read_text())

    def test_unknown_view_empty_is_not_an_error(self):
        self.configure(VIEWS="99")
        self.assertEqual(self.run_main(FakeBrowser({})), 0)

    def test_each_view_on_its_own(self):
        """H3: views 6, 8 and 7 each work alone, and all three are the default."""
        for view, rows, kind in (("6", ROWS6, "sessions"), ("8", ROWS8, "hearings"), ("7", ROWS7, "events")):
            with self.subTest(view=view):
                self.configure(VIEWS=view)
                rc = self.run_main(FakeBrowser({view: listing(rows)}))
                self.assertEqual(rc, 0)
                self.assertTrue(list((self.root / kind).glob("*/*/media.json")))
                self.assertEqual(self.summary()["views"][view]["saved"], len(rows))

    def test_default_views_are_6_8_7(self):
        ga.configure({"ARCHIVE_ROOT": str(self.root), "STATE_DIR": str(self.state), "WATCHDOG_SECS": "0"})
        self.assertEqual(ga.VIEWS, ["6", "8", "7"])
        rc = self.run_main(FakeBrowser(all_views()))
        self.assertEqual(rc, 0)
        self.assertEqual(sorted(self.summary()["views"]), ["6", "7", "8"])


class Failures(Scratch):
    def test_clip_error(self):
        """Pinning test clip_error: a run where clips fail returns non-zero with counts."""
        self.configure(VIEWS="6")
        rc = self.run_main(FakeBrowser({"6": listing(ROWS6)}, fail={"101": ValueError("fixture")}))
        self.assertEqual(rc, 6)
        v = self.summary()["views"]["6"]
        self.assertEqual((v["listed"], v["saved"], v["failed"]), (2, 1, 1))
        self.assertEqual(self.summary()["failed_clips"], ["101"])
        log = (self.state / "archive.log").read_text()
        self.assertIn("FAIL c101", log)
        self.assertIn("found 2, saved 1, skipped 0, failed 1", log)

    def test_every_clip_fails(self):
        self.configure(VIEWS="6")
        boom = {c: RuntimeError("x") for c, *_ in ROWS6}
        self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)}, fail=boom)), 6)

    def test_second_run_skips_and_succeeds(self):
        self.configure(VIEWS="6")
        self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)})), 0)
        b = FakeBrowser({"6": listing(ROWS6)})
        self.assertEqual(self.run_main(b), 0)
        self.assertEqual(b.downloads, [])
        self.assertEqual(self.summary()["views"]["6"]["skipped"], 2)

    def test_refusal_is_exit_3(self):
        self.configure(VIEWS="6")
        rc = self.run_main(FakeBrowser({"6": listing(ROWS6)}, fail={"101": ga.Blocked("429")}))
        self.assertEqual(rc, 3)

    def test_stop_file(self):
        self.configure(VIEWS="6")
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / "STOP").touch()
        self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)})), 0)
        self.assertTrue((self.state / "archive.log").read_text().rstrip().endswith("stopped (STOP file)"))


class Disk(Scratch):
    def test_low_destination(self):
        self.configure(VIEWS="6", MIN_FREE_GB="25")
        with mock.patch.object(ga, "free_bytes", lambda p: 20 * 10 ** 9):
            self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)})), 4)

    def test_low_staging_stops_before_download(self):
        """Local staging is checked too: Chrome writes there before the move."""
        self.configure(VIEWS="6", MEDIA="mp3,mp4", STAGE_MIN_FREE_GB="5")
        stage = str(ga.STAGE)

        def free(p):
            return 6 * 10 ** 9 if str(p).startswith(stage) else 10 ** 15

        b = FakeBrowser({"6": listing(ROWS6)})
        with mock.patch.object(ga, "free_bytes", free), self.two_disks():
            rc = self.run_main(b)
        self.assertEqual(rc, 4)
        self.assertNotIn("https://example.invalid/101.mp4", b.downloads)
        self.assertIn("staging", (self.state / "archive.log").read_text())

    def test_headroom_covers_next_file(self):
        """A 9-hour hearing's video does not fit in 30 GB over a 25 GB floor."""
        self.configure(VIEWS="8", MEDIA="mp3,mp4", MIN_FREE_GB="25")
        need = ga.estimate_bytes({"duration": "09h 10m"}, "mp4")
        self.assertGreater(need, 5 * 10 ** 9)
        with mock.patch.object(ga, "free_bytes", lambda p: 30 * 10 ** 9):
            self.assertEqual(self.run_main(FakeBrowser({"8": listing(ROWS8)})), 4)

    def test_estimate_unknown_duration_is_large(self):
        self.assertGreaterEqual(ga.estimate_bytes({"duration": ""}, "mp4"), ga.estimate_bytes({"duration": "08h 00m"}, "mp4"))


class Metadata(Scratch):
    def test_new_media_json_has_the_data_key(self):
        self.configure(VIEWS="6,8")
        self.run_main(FakeBrowser({"6": listing(ROWS6), "8": listing(ROWS8)}))
        m = json.loads(next((self.root / "sessions" / "2027").glob("*-c101/media.json")).read_text())
        self.assertEqual((m["session_year"], m["event_date"], m["calendar_year"]), (2027, "2027-01-06", 2027))
        self.assertEqual((m["chamber"], m["kind"], m["record_kind"], m["source_id"]),
                         ("assembly", "sessions", "floor", "granicus:101"))
        old = json.loads(next((self.root / "sessions" / "2026").glob("*-c100/media.json")).read_text())
        self.assertEqual((old["session_year"], old["calendar_year"]), (2025, 2026))
        h = json.loads(next((self.root / "hearings" / "2027").glob("*-c201/media.json")).read_text())
        self.assertEqual((h["chamber"], h["chambers"], h["record_kind"]), ("joint", ["assembly", "senate"], "hearing"))

    def test_old_media_json_is_not_rewritten_with_new_fields(self):
        self.configure(VIEWS="6", MEDIA="mp3")
        folder = self.root / "sessions" / "2027" / "2027-01-06-session-c101"
        folder.mkdir(parents=True)
        old = {"chamber": "assembly", "kind": "sessions", "clip_id": "101", "date": "2027-01-06",
               "captions": "pending", "pages_fetched": "2027-01-06T00:00:00+00:00", "files": {"mp3": {"bytes": 1}}}
        (folder / "media.json").write_text(json.dumps(old))
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        m = json.loads((folder / "media.json").read_text())
        self.assertEqual(m["captions"], "yes")  # the pending captions were re-checked
        self.assertNotIn("session_year", m)
        self.assertNotIn("source_id", m)

    def test_title_change_reuses_the_clip_folder(self):
        """A renamed clip keeps its folder: found by clip id, not rebuilt from the title."""
        self.configure(VIEWS="6", MEDIA="mp3")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        renamed = [("101", "1-6-27 Session (corrected)", "Jan 06, 2027", "01h 30m")]
        b = FakeBrowser({"6": listing(renamed)})
        self.run_main(b)
        self.assertEqual(b.downloads, [])
        self.assertEqual(len(list(self.root.glob("sessions/2027/*-c101"))), 1)


class RoundOne(Scratch):
    def test_joint_chamber_survives_the_video_pass(self):
        self.configure(VIEWS="8", MEDIA="mp3")
        self.run_main(FakeBrowser({"8": listing(ROWS8)}))
        self.configure(VIEWS="8", MEDIA="mp3,mp4")
        self.run_main(FakeBrowser({"8": listing(ROWS8)}))
        m = json.loads(next(self.root.glob("hearings/2027/*-c201/media.json")).read_text())
        self.assertEqual((m["chamber"], sorted(m["files"])), ("joint", ["mp3", "mp4"]))

    def test_no_free_space_writes_nothing(self):
        self.configure(VIEWS="6")
        with mock.patch.object(ga, "free_bytes", lambda p: 1):
            self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)})), 4)
        self.assertEqual(list((self.root / "_index").glob("*.json")), [])

    def test_zero_duration_is_unknown(self):
        self.assertEqual(ga.estimate_bytes({"duration": "00h 00m"}, "mp4"), ga.estimate_bytes({"duration": ""}, "mp4"))

    def test_staged_file_checked_before_the_move(self):
        self.configure(MIN_FREE_GB="25")
        ga.STAGE.mkdir(parents=True)
        src = ga.STAGE / "guid"
        src.write_bytes(b"x" * 100)
        with mock.patch.object(ga, "free_bytes", lambda p: 25 * 10 ** 9 + 50), \
                mock.patch.object(ga, "probe_seconds", lambda p: None), self.two_disks():
            with self.assertRaises(ga.LowDisk):
                ga.place(src, self.root / "a" / "audio.mp3", "u", 100, 0)
        self.assertTrue(src.exists())
        self.assertFalse((self.root / "a" / "audio.mp3").exists())

    def test_place_cross_disk_copies_then_renames(self):
        self.configure()
        ga.STAGE.mkdir(parents=True)
        src = ga.STAGE / "guid"
        src.write_bytes(b"x" * 100)
        with mock.patch.object(ga, "probe_seconds", lambda p: None), self.two_disks():
            info = ga.place(src, self.root / "a" / "audio.mp3", "u", 100, 0)
        self.assertEqual(((self.root / "a" / "audio.mp3").stat().st_size, info["bytes"]), (100, 100))
        self.assertEqual(list((self.root / "a").glob(".*")), [])
        self.assertFalse(src.exists())

    def test_same_disk_counts_the_file_once(self):
        """Staging and archive on one disk: 30 GB free takes a 4 GB file over a 25 GB floor."""
        self.configure(MIN_FREE_GB="25", STAGE_MIN_FREE_GB="10")
        with mock.patch.object(ga, "free_bytes", lambda p: 30 * 10 ** 9):
            ga.check_space(4 * 10 ** 9, "x")
            with self.assertRaises(ga.LowDisk):
                ga.check_space(6 * 10 ** 9, "x")

    def test_stop_keeps_an_earlier_failure(self):
        self.configure(VIEWS="6")

        class StopAfterFail(FakeBrowser):
            async def download(self, url, dest, keep_ext=False):
                ga.STOP.touch()
                return await super().download(url, dest, keep_ext)

        b = StopAfterFail({"6": listing(ROWS6)}, fail={"101": ValueError("x")})
        self.assertEqual(self.run_main(b), 6)

    def test_df_timeout_reads_as_no_space(self):
        with mock.patch.object(ga.subprocess, "run", side_effect=subprocess.TimeoutExpired("df", 30)):
            self.assertEqual(REAL_FREE_BYTES(self.root), 0)

    def test_index_missing_root(self):
        with mock.patch("builtins.print"):
            self.assertEqual(build_index.main([str(self.tmp / "not-mounted"), "--out", str(self.tmp / "i")]), 2)
        self.assertFalse((self.tmp / "i").exists())
        with mock.patch("builtins.print"):
            self.assertEqual(build_index.main([str(self.root), "--out", str(self.tmp / "i")]), 2)


class RoundTwo(Scratch):
    def test_audio_pass_does_not_restore_a_missing_video_claim(self):
        self.configure(VIEWS="6", MEDIA="mp3,mp4")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        folder = next(self.root.glob("sessions/2027/*-c101"))
        (folder / "video.mp4").rename(self.tmp / "gone.mp4")
        (folder / "captions.vtt").rename(self.tmp / "gone.vtt")  # makes the audio pass touch the clip
        self.configure(VIEWS="6", MEDIA="mp3")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        last = json.loads(ga.LEDGER.read_text().splitlines()[-1])
        self.assertEqual(last["media"], ["mp3"])
        self.assertTrue((folder / "captions.vtt").exists())  # lost captions were fetched again

    def test_media_json_writes_are_atomic(self):
        self.configure(VIEWS="6")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        self.assertEqual(list(self.root.rglob(".*.partial")), [])

    def test_share_not_responding_is_exit_7(self):
        self.configure(VIEWS="6")
        with mock.patch.object(ga, "bounded", lambda fn, timeout=None: (False, None)):
            self.assertEqual(self.run_main(FakeBrowser({"6": listing(ROWS6)})), 7)

    def test_bounded_times_out(self):
        import threading
        ev = threading.Event()
        self.assertEqual(ga.bounded(lambda: ev.wait(5), timeout=0.05), (False, None))
        ev.set()
        self.assertEqual(ga.bounded(lambda: 42, timeout=5), (True, 42))

    def test_stop_before_the_first_listing(self):
        self.configure(VIEWS="6")
        self.state.mkdir(parents=True, exist_ok=True)
        (self.state / "STOP").touch()
        b = FakeBrowser({"6": listing(ROWS6)})
        self.assertEqual(self.run_main(b), 0)
        self.assertEqual([u for u in b.pages if "ViewPublisher" in u], [])

    def test_merge_refuses_mismatched_clip_ids(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        n = make_clip(nas, "sessions", "2026", "a", 104)
        h = make_clip(hold, "sessions", "2026", "b", 104, files=("mp4",))
        m = json.loads((h / "media.json").read_text())
        m["clip_id"] = "105"
        (h / "media.json").write_text(json.dumps(m))
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            *_, status = merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(status, 1)
        self.assertFalse((n / "video.mp4").exists())

    def test_merge_refuses_a_claim_with_no_file(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        nas.mkdir()
        h = make_clip(hold, "sessions", "2026", "a", 9)
        (h / "audio.mp3").rename(self.tmp / "gone.mp3")
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            *_, status = merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(status, 1)
        self.assertEqual(list(nas.glob("*/*/*/media.json")), [])

    def test_merge_low_disk_is_exit_4(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        nas.mkdir()
        make_clip(hold, "sessions", "2026", "a", 9)
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 0):
            *_, status = merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(status, 4)

    def test_seed_withdraws_a_claim_when_captions_are_gone(self):
        d = make_clip(self.root, "sessions", "2027", "s", 101, date="2027-01-06")
        ledger = self.tmp / "l.jsonl"
        ledger.write_text(json.dumps({"clip": "101", "media": ["mp3"], "root": str(self.root)}) + "\n")
        (d / "captions.vtt").rename(self.tmp / "gone.vtt")
        _, bad, corrected = seed_ledger.seed(self.root, ledger, apply=True)
        self.assertEqual([(e["clip"], e["media"]) for e in corrected], [("101", [])])


class RoundThree(Scratch):
    def test_failed_repair_withdraws_the_claim(self):
        self.configure(VIEWS="6", MEDIA="mp3")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        folder = next(self.root.glob("sessions/2027/*-c101"))
        (folder / "audio.mp3").rename(self.tmp / "gone.mp3")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}, fail={"101": RuntimeError("net")}))
        self.configure(LEDGER_SKIP="1", LEDGER_ROOT=str(self.root))
        self.assertEqual(ga.ledger_media().get("101"), set())

    def test_mismatched_clip_id_is_left_alone(self):
        self.configure(VIEWS="6", MEDIA="mp3,mp4")
        d = make_clip(self.root, "sessions", "2027", "s", 101, date="2027-01-06")
        m = json.loads((d / "media.json").read_text())
        m["clip_id"] = "999"
        (d / "media.json").write_text(json.dumps(m))
        before = (d / "media.json").read_text()
        b = FakeBrowser({"6": listing(ROWS6[:1])})
        self.assertEqual(self.run_main(b), 6)
        self.assertEqual(b.downloads, [])
        self.assertEqual((d / "media.json").read_text(), before)

    def test_truncated_ledger_line_does_not_swallow_the_next(self):
        self.configure(LEDGER_SKIP="1", LEDGER_ROOT=str(self.root))
        self.state.mkdir(parents=True, exist_ok=True)
        ga.LEDGER.write_text(json.dumps({"clip": "1", "media": ["mp3"], "root": str(self.root)}) + "\n" + '{"clip": "2", "med')
        d = make_clip(self.root, "sessions", "2027", "s", 3, date="2027-01-06")
        ga.ledger_add("3", json.loads((d / "media.json").read_text())["files"], self.root, d)
        self.assertEqual(ga.ledger_media(), {"1": {"mp3"}, "3": {"mp3"}})

    def test_seed_rejects_empty_captions(self):
        d = make_clip(self.root, "sessions", "2027", "s", 3, date="2027-01-06")
        (d / "captions.vtt").write_text("")
        ok, bad, _ = seed_ledger.seed(self.root, self.tmp / "l.jsonl")
        self.assertEqual((ok, [c for c, _ in bad]), ([], ["3"]))

    def test_merge_two_held_copies_of_one_clip_land_in_one_folder(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        nas.mkdir()
        make_clip(hold, "sessions", "2026", "title-a", 9, files=("mp3",))
        make_clip(hold, "sessions", "2026", "title-b", 9, files=("mp4",), captions="no")
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(len(list(nas.glob("sessions/2026/*-c9"))), 1)

    def test_corrected_date_moves_the_key(self):
        self.configure(VIEWS="6")
        self.run_main(FakeBrowser({"6": listing([("101", "Session", "Dec 31, 2026", "01h 00m")])}))
        self.state.mkdir(parents=True, exist_ok=True)
        folder = next(self.root.glob("sessions/2026/*-c101"))
        m = json.loads((folder / "media.json").read_text())
        m["captions"] = "pending"
        del m["captions_checked"]  # due now
        (folder / "media.json").write_text(json.dumps(m))
        self.run_main(FakeBrowser({"6": listing([("101", "Session", "Jan 06, 2027", "01h 00m")])}))
        m = json.loads((folder / "media.json").read_text())
        self.assertEqual((m["date"], m["event_date"], m["session_year"]), ("2027-01-06", "2027-01-06", 2027))
        rows, problems = build_index.build(self.root)
        self.assertTrue(any("filed under 2026" in p for p in problems))

    def test_watchdog_fires_on_a_stall(self):
        fired = []
        ga.HEARTBEAT[0] = ga.time.monotonic() - 100
        t = ga.watchdog(0.2, on_stall=fired.append)
        t.join(5)
        self.assertTrue(fired and fired[0] > 0.2)

    def test_download_bigger_than_room_is_cancelled(self):
        self.configure(MIN_FREE_GB="25", STAGE_MIN_FREE_GB="10")
        with mock.patch.object(ga, "free_bytes", lambda p: 30 * 10 ** 9):
            self.assertIsNone(ga.room_short(4 * 10 ** 9))
            self.assertIn("staging", ga.room_short(6 * 10 ** 9))


class CaptionRechecks(Scratch):
    """Clips without captions must not be asked about on every run (2,362 visits to 157 clips
    in one morning, 2026-12-24)."""

    OLD = ("50", "3-7-05 Session", "Mar 07, 2005", "01h 00m")
    H, D = timedelta(hours=1), timedelta(days=1)

    def setUp(self):
        super().setUp()
        ga.CAPTIONS_REFUSED[0] = 0

    def run_at(self, when, rows, answer="none", rc=0, agenda=False, fail=None, visits=None, **env):
        """One run at time `when`. answer: "yes", "none", or a (status, body) / exception the
        caption request gives. Returns the browser, with .asked = clips asked for captions."""
        self.configure(VIEWS="6", **env)
        html = listing(rows)
        if agenda:
            html = html.replace("</tr>", '<td><a href="AgendaViewer.php?x">Agenda</a></td></tr>')
        b = FakeBrowser({"6": html}, fail=fail, captions=answer == "yes")
        b.asked, real = [], b.fetch_text

        async def fetch_text(path):
            b.asked.append(path.split("/")[2])
            if isinstance(answer, Exception):
                raise answer
            if isinstance(answer, tuple):
                return {"status": answer[0], "b64": base64.b64encode(answer[1]).decode()}
            return await real(path)

        b.fetch_text = fetch_text
        with mock.patch.object(ga, "clock", lambda: when):
            self.assertEqual(self.run_main(b), rc)
        opened = sum("/player/clip/" in u for u in b.pages)  # one page visit per ask, unless told otherwise
        self.assertEqual(opened, len(b.asked) if visits is None else visits)
        return b

    def asked(self, *a, **k):
        return len(self.run_at(*a, **k).asked)

    def folder(self):
        return next(self.root.glob("sessions/*/*/media.json")).parent

    def meta(self):
        return json.loads((self.folder() / "media.json").read_text())

    def test_old_clip_waits_a_month(self):
        rows = [self.OLD]
        self.assertEqual(self.asked(FROZEN, rows), 1)
        self.assertEqual((self.meta()["captions"], self.meta()["captions_answer"]), ("pending", "none"))
        self.assertEqual(self.asked(FROZEN + self.H / 2, rows), 0)
        self.assertEqual(self.asked(FROZEN + 29 * self.D, rows), 0)
        self.assertEqual(self.asked(FROZEN + 30 * self.D, rows), 1)
        self.assertEqual(self.asked(FROZEN + 31 * self.D, rows), 0)  # the wait starts over

    def test_new_clip_is_asked_daily_until_captions_come(self):
        rows = [("51", "Session", "Jan 06, 2027", "01h 00m")]
        self.assertEqual(self.asked(FROZEN, rows), 1)
        self.assertEqual(self.asked(FROZEN + 19 * self.H, rows), 0)
        self.assertEqual(self.asked(FROZEN + 20 * self.H, rows, "yes"), 1)
        self.assertEqual((self.meta()["captions"], self.meta()["captions_answer"]), ("yes", "yes"))
        self.assertEqual(self.asked(FROZEN + 60 * self.D, rows), 0)

    def test_errors_get_the_short_wait_and_media_still_saves(self):
        for n, bad in enumerate([(503, b"busy"), (404, b""), (410, b""), (200, b"Failed to connect to database"), (200, b""),
                                 (403, b"no"), OSError("dropped")]):
            row = (str(60 + n), "Session", "Mar 07, 2005", "01h 00m")
            with self.subTest(bad=bad):
                self.assertEqual(self.asked(FROZEN, [row], bad), 1)
                d = next(self.root.glob(f"sessions/*/*-c{row[0]}"))
                m = json.loads((d / "media.json").read_text())
                self.assertTrue(m["captions_answer"].startswith("error"), m["captions_answer"])
                self.assertEqual((m["captions"], sorted(m["files"])), ("pending", ["mp3"]))
                self.assertFalse((d / "captions.vtt").exists())
                self.assertEqual(self.asked(FROZEN + self.H, [row]), 0)
                self.assertEqual(self.asked(FROZEN + 20 * self.H, [row], "yes"), 1)
                self.assertTrue((d / "captions.vtt").exists())

    def test_refusals_stop_the_run(self):
        self.assertEqual(self.asked(FROZEN, [self.OLD], (429, b""), rc=3), 1)
        (self.state / "captions-refused").rename(self.tmp / "refused-429")  # the day's wait is over
        rows = [(str(n), "Session", "Mar 07, 2005", "01h 00m") for n in range(70, 76)]
        self.assertEqual(self.asked(FROZEN, rows, (403, b""), rc=3), 3)

    def test_error_message_saved_as_captions_is_replaced(self):
        for answer, status in (("none", "pending"), ("yes", "yes")):
            with self.subTest(answer=answer):
                self.run_at(FROZEN, [self.OLD], "yes")
                (self.folder() / "captions.vtt").write_text("Failed to connect to database")
                self.assertEqual(self.asked(FROZEN + self.H, [self.OLD], answer), 1)
                self.assertEqual(self.meta()["captions"], status)
                self.assertEqual((self.folder() / "captions.vtt").exists(), answer == "yes")
                self.assertEqual(self.asked(FROZEN + 2 * self.H, [self.OLD]), 0)
                m = self.meta()  # back to a clean start for the next case
                m["captions_checked"] = None
                (self.folder() / "media.json").write_text(json.dumps(m))

    def test_age_is_counted_in_new_york(self):
        """At 9 pm on Jan 6 in New York a Dec 7 clip is 30 days old, though it is Jan 7 in UTC."""
        meta = {"captions_answer": "none", "captions_checked": (FROZEN - 21 * self.H).isoformat()}
        self.assertTrue(ga.captions_due(meta, "2026-12-07"))
        self.assertFalse(ga.captions_due(meta, "2026-12-06"))

    def test_video_pass_does_not_ask_again(self):
        self.assertEqual(self.asked(FROZEN, [self.OLD], MEDIA="mp3"), 1)
        self.assertEqual(self.asked(FROZEN + self.H, [self.OLD], MEDIA="mp3,mp4"), 0)
        self.assertEqual(sorted(self.meta()["files"]), ["mp3", "mp4"])

    def test_agenda_posted_later_is_fetched_without_asking_for_captions(self):
        self.run_at(FROZEN, [self.OLD])
        b = self.run_at(FROZEN + self.H, [self.OLD], agenda=True)
        self.assertEqual((len(b.asked), len(b.downloads)), (0, 1))
        self.assertIn("agenda", self.meta())

    def test_failed_agenda_costs_nothing_else_and_waits(self):
        bad = {"AgendaViewer": RuntimeError("timeout")}
        b = self.run_at(FROZEN, [self.OLD], agenda=True, fail=bad, rc=6)
        self.assertEqual((len(b.asked), sorted(self.meta()["files"])), (1, ["mp3"]))
        b = self.run_at(FROZEN + self.H / 6, [self.OLD], agenda=True, fail=bad)  # the runner's retry
        self.assertEqual((b.asked, b.downloads), ([], []))
        b = self.run_at(FROZEN + 20 * self.H, [self.OLD], agenda=True)
        self.assertEqual((len(b.asked), len(b.downloads)), (0, 1))

    def test_unusable_times_and_dates_ask_sooner(self):
        with mock.patch.object(ga, "clock", lambda: FROZEN):
            for t in (None, "", "soon", "2026-01-01T00:00:00", (FROZEN + 9 * self.D).isoformat()):
                self.assertTrue(ga.captions_due({"captions_answer": "none", "captions_checked": t}, "2005-03-07"), t)
            m = {"captions_answer": "none", "captions_checked": (FROZEN - self.D).isoformat()}
            self.assertTrue(ga.captions_due(m, "0000-00-00"))
            self.assertFalse(ga.captions_due(m, "2005-03-07"))
            self.assertTrue(ga.captions_due({"captions_checked": m["captions_checked"]}, "2005-03-07"))  # older media.json

    def test_refused_captions_do_not_starve_the_media(self):
        """30 clips whose captions are refused: one stop, then every file is saved."""
        rows = [(str(n), "Session", "Mar 07, 2005", "01h 00m") for n in range(100, 130)]
        self.assertEqual(self.asked(FROZEN, rows, (403, b""), rc=3), 3)
        b = self.run_at(FROZEN + 6 * self.H, rows, (403, b""), visits=27)  # pages still saved, captions left alone
        self.assertEqual(b.asked, [])
        self.assertEqual(len(list(self.root.glob("sessions/*/*/audio.mp3"))), 30)
        b = self.run_at(FROZEN + 7 * self.H, rows, MEDIA="mp3,mp4")
        self.assertEqual((len(b.asked), sum(u.endswith(".mp4") for u in b.downloads)), (0, 30))
        self.assertEqual(self.asked(FROZEN + 21 * self.H, rows, "yes"), 30)  # and captions come later
        self.assertEqual(self.asked(FROZEN + 22 * self.H, rows), 0)

    def test_read_error_never_displaces_captions(self):
        self.run_at(FROZEN, [self.OLD], "yes")
        good = (self.folder() / "captions.vtt").read_bytes()
        with mock.patch.object(caption_file, "state", lambda f: "unknown"):
            self.assertEqual(self.asked(FROZEN + self.H, [self.OLD], (503, b"")), 0)
            meta = self.meta()
            asyncio.run(ga.read_captions(FakeBrowser({}, captions=False), "50", self.folder(), meta))
        self.assertEqual((meta["captions"], (self.folder() / "captions.vtt").read_bytes()), ("yes", good))
        self.assertFalse((self.folder() / caption_file.BAD_NAME).exists())

    def test_unreadable_captions_are_not_overwritten(self):
        self.run_at(FROZEN, [self.OLD], "yes")
        f = self.folder() / "captions.vtt"
        f.write_text("WEBVTT\n\n00:00:09.000 --> 00:00:10.000\nMine\n")
        before, meta = f.read_bytes(), {**self.meta(), "captions": "pending"}
        with mock.patch.object(caption_file, "state", lambda d: "unknown"):
            asyncio.run(ga.read_captions(FakeBrowser({}), "50", self.folder(), meta))
        self.assertEqual((f.read_bytes(), meta["captions"]), (before, "pending"))
        with mock.patch.object(ga, "clock", lambda: FROZEN + 20 * self.H):
            self.assertTrue(ga.captions_due(meta, "2005-03-07"))

    def test_clips_that_always_fail_do_not_block_the_later_ones(self):
        """Clips 1-3 always answer 403; clip 4 has captions. It must get its turn."""
        rows = [(str(n), "Session", "Mar 07, 2005", "01h 00m") for n in (1, 2, 3, 4)]
        self.configure(VIEWS="6")
        b_page, asked = "/videos/4/", []

        def browser():
            b = FakeBrowser({"6": listing(rows)})
            real = b.fetch_text

            async def fetch_text(path):
                asked.append(path)
                return await real(path) if b_page in path else {"status": 403, "b64": ""}

            b.fetch_text = fetch_text
            return b

        for hour in range(0, 61, 5):
            with mock.patch.object(ga, "clock", lambda: FROZEN + hour * self.H):
                self.run_main(browser())
        m = json.loads(next(self.root.glob("sessions/*/*-c4/media.json")).read_text())
        self.assertEqual(m["captions"], "yes")
        self.assertLessEqual(len(asked), 10)

    def test_error_wait_doubles_and_resets(self):
        for hours, due in ((0, 1), (19, 0), (20, 1), (59, 0), (60, 1), (139, 0), (140, 1)):
            with self.subTest(hours=hours):
                self.assertEqual(self.asked(FROZEN + hours * self.H, [self.OLD], (503, b"")), due)
        self.assertEqual(self.meta()["captions_errors"], 4)
        self.assertEqual(self.asked(FROZEN + 300 * self.H, [self.OLD]), 1)
        self.assertNotIn("captions_errors", self.meta())
        with mock.patch.object(ga, "clock", lambda: FROZEN):
            m = {"captions_answer": "error", "captions_checked": (FROZEN - 30 * self.D).isoformat()}
            for n in (50, 10 ** 9, "x", -4):
                self.assertTrue(ga.captions_due({**m, "captions_errors": n}, "2005-03-07"), n)

    def test_refused_agenda_does_not_hold_up_the_video(self):
        self.run_at(FROZEN, [self.OLD], MEDIA="mp3")
        bad = {"AgendaViewer": ga.Blocked("429")}
        self.run_at(FROZEN + self.H, [self.OLD], agenda=True, fail=bad, rc=3, MEDIA="mp3")
        self.run_at(FROZEN + 7 * self.H, [self.OLD], agenda=True, fail=bad, MEDIA="mp3,mp4")
        self.assertIn("mp4", self.meta()["files"])

    def test_many_refused_agendas_do_not_starve_the_media(self):
        """Eight saved clips gain agendas that are refused; a ninth clip still needs its audio."""
        rows = [(str(n), "Session", "Mar 07, 2005", "01h 00m") for n in range(200, 209)]
        self.run_at(FROZEN, rows[:8], MEDIA="mp3")
        bad = {"AgendaViewer": ga.Blocked("429")}
        self.run_at(FROZEN + self.H, rows, agenda=True, fail=bad, rc=3, MEDIA="mp3", visits=0)
        self.run_at(FROZEN + 7 * self.H, rows, agenda=True, fail=bad, MEDIA="mp3")
        b = self.run_at(FROZEN + 8 * self.H, rows, agenda=True, fail=bad, MEDIA="mp3,mp4")
        self.assertEqual(sum(u.endswith(".mp4") for u in b.downloads), 9)
        b = self.run_at(FROZEN + 30 * self.H, rows, agenda=True, MEDIA="mp3,mp4")  # and agendas come later
        self.assertEqual(sum("AgendaViewer" in u for u in b.downloads), 9)

    def test_refused_player_page_does_not_block_other_captions(self):
        rows = [(str(n), "Session", "Mar 07, 2005", "01h 00m") for n in (1, 2)]
        self.run_at(FROZEN, rows)
        for days in (30, 30.25):
            self.configure(VIEWS="6")
            b = FakeBrowser({"6": listing(rows)})
            real = b.page

            async def page(url):
                if "/player/clip/1?" in url:
                    raise ga.Blocked("403")
                return await real(url)

            b.page = page
            with mock.patch.object(ga, "clock", lambda: FROZEN + days * self.D):
                self.run_main(b)
        m = json.loads(next(self.root.glob("sessions/*/*-c2/media.json")).read_text())
        self.assertEqual(m["captions"], "yes")

    def test_caption_file_states(self):
        d = self.tmp
        self.assertEqual(caption_file.state(d), "missing")
        (d / "captions.vtt").write_bytes(b"\xef\xbb\xbfWEBVTT\n\n" + b"NOTE long\n" * 900 + b"00:00:20.180 --> 00:00:23.583\nHi\n")
        self.assertEqual(caption_file.state(d), "ok")  # the first timed line is past the first read
        (d / "captions.vtt").write_bytes(b"WEBVTT\n\n")
        self.assertEqual(caption_file.state(d), "bad")
        (d / "captions.vtt").write_text("Failed to connect to database")
        self.assertEqual(caption_file.state(d), "bad")
        with mock.patch.object(caption_file, "open", side_effect=OSError("share"), create=True):
            self.assertEqual(caption_file.state(d), "unknown")
        self.assertFalse(caption_file.has_cues(b"WEBVTT\n\nNOTE a --> b\n"))
        self.assertTrue(caption_file.has_cues(b"WEBVTT\n\n00:00:20.180 --> 00:00:23.583\nHi\n"))

    def test_failed_agenda_counts_toward_the_limit(self):
        rows = [self.OLD, ("52", "Session", "Mar 08, 2005", "01h 00m")]
        b = self.run_at(FROZEN, rows, agenda=True, fail={"AgendaViewer": RuntimeError("timeout")}, rc=6, LIMIT="1")
        self.assertEqual(len(b.downloads), 1)

    def merged(self, main, held, main_vtt=None, held_vtt=None):
        """Merge one clip: main and held are media.json fields. Returns (status, media.json, folder)."""
        base = Path(tempfile.mkdtemp(dir=self.tmp))
        nas, hold = base / "nas", base / "hold"
        nas.mkdir(), hold.mkdir()
        for root, extra, vtt in ((nas, main, main_vtt), (hold, held, held_vtt)):
            d = make_clip(root, "sessions", "2026", "a", 9, captions="pending", extra=extra)
            if vtt:
                (d / "captions.vtt").write_text(vtt)
        with mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15), \
                mock.patch.object(merge_holding, "print", lambda *a: None, create=True):
            merge_holding.merge(nas, hold)  # the dry run changes nothing
            self.assertEqual((next(nas.glob("sessions/*/*")) / "captions.vtt").exists(), bool(main_vtt))
            status = merge_holding.merge(nas, hold, apply=True)[3]
        folder = next(nas.glob("sessions/*/*"))
        return status, json.loads((folder / "media.json").read_text()), folder

    def test_merge_takes_the_newest_check_whole(self):
        old, new = "2027-01-07T00:00:00+00:00", "2027-02-06T00:00:00+00:00"
        full = lambda t: {"captions_answer": "none", "captions_checked": t}  # noqa: E731
        legacy = lambda t: {"captions_checked": t}  # noqa: E731
        for main, held, want in ((full(old), full(new), full(new)), (full(new), full(old), full(new)),
                                 (legacy(new), full(old), legacy(new)), (full(old), legacy(new), legacy(new)),
                                 ({}, full(old), full(old)), (full(old), {}, full(old))):
            with self.subTest(main=main, held=held):
                status, m, _ = self.merged(main, held)
                self.assertEqual((status, {k: m[k] for k in m if k.startswith("captions_")}), (0, want))

    def test_merge_prefers_real_captions_over_a_saved_error(self):
        bad, good = "Failed to connect to database", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n"
        yes = {"captions": "yes"}
        status, m, d = self.merged(yes, yes, bad, good)
        self.assertEqual((status, m["captions"], (d / "captions.vtt").read_text()), (0, "yes", good))
        self.assertEqual((d / caption_file.BAD_NAME).read_text(), bad)
        status, m, d = self.merged(yes, yes, "WEBVTT\n\n", good)  # a header with no lines is not captions
        self.assertEqual((status, (d / "captions.vtt").read_text()), (0, good))
        status, m, d = self.merged(yes, yes, good, bad)
        self.assertEqual((status, (d / "captions.vtt").read_text()), (0, good))
        status, m, d = self.merged({}, yes, None, bad)
        self.assertEqual((status, m["captions"], (d / "captions.vtt").exists()), (1, "pending", False))
        self.assertTrue(seed_ledger.verify(self.merged(yes, {}, bad)[2])[2])  # the ledger check sees it too


class SessionKey(unittest.TestCase):
    def test_new_york_controls(self):
        for date, year in (("2026-12-31", 2025), ("2027-01-01", 2027), ("2027-01-06", 2027), ("2028-12-31", 2027)):
            self.assertEqual(session_key.session_year(date), year, date)

    def test_bad_dates(self):
        self.assertIsNone(session_key.session_year("0000-00-00"))
        self.assertIsNone(session_key.session_year(""))

    def test_chamber(self):
        self.assertEqual(session_key.chamber_of("Joint Legislative Budget Hearing: Health")[0], "joint")
        # Joint hearings of two Assembly committees are still Assembly.
        self.assertEqual(session_key.chamber_of("Joint Hearing: Assembly Standing Committees on Health and Aging")[0],
                         "assembly")


def make_clip(root, kind, year, name, clip, files=("mp3",), captions="yes", date=None, extra=None):
    d = root / kind / year / f"{date or year + '-03-01'}-{name}-c{clip}"
    d.mkdir(parents=True)
    meta = {"chamber": "assembly", "kind": kind, "clip_id": str(clip), "date": date or f"{year}-03-01",
            "name": name, "captions": captions, "files": {}}
    for m in files:
        fn = "audio.mp3" if m == "mp3" else "video.mp4"
        (d / fn).write_bytes(b"abc")
        meta["files"][m] = {"file": fn, "bytes": 3}
    if captions == "yes":
        (d / "captions.vtt").write_text("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello.\n")
    meta.update(extra or {})
    (d / "media.json").write_text(json.dumps(meta))
    return d


class Index(Scratch):
    def test_index_computes_session_year_for_old_folders(self):
        make_clip(self.root, "sessions", "2026", "session", 100, date="2026-12-30")
        make_clip(self.root, "hearings", "2028", "joint-legislative-budget-hearing", 900, date="2028-02-01",
                  extra={"name": "Joint Legislative Budget Hearing"})
        before = {p: p.read_text() for p in self.root.glob("*/*/*/media.json")}
        rows, problems = build_index.build(self.root)
        by = {r["source_id"]: r for r in rows}
        self.assertEqual(by["granicus:100"]["session_year"], 2025)
        self.assertEqual(by["granicus:100"]["calendar_year"], 2026)
        self.assertEqual(by["granicus:900"]["session_year"], 2027)
        self.assertEqual(by["granicus:900"]["chamber"], "joint")
        self.assertEqual(problems, [])
        self.assertEqual(before, {p: p.read_text() for p in self.root.glob("*/*/*/media.json")})

    def test_index_flags_duplicates_and_bad_dates(self):
        make_clip(self.root, "sessions", "2026", "a", 5)
        make_clip(self.root, "sessions", "2026", "b", 5)
        make_clip(self.root, "events", "0000", "c", 6, date="0000-00-00")
        rows, problems = build_index.build(self.root)
        text = " ".join(problems)
        self.assertIn("granicus:5", text)
        self.assertIn("no date", text)

    def test_cli_writes_only_to_out(self):
        make_clip(self.root, "sessions", "2027", "s", 7, date="2027-01-06")
        out = self.tmp / "index.jsonl"
        r = subprocess.run([sys.executable, str(HERE / "build_index.py"), str(self.root), "--out", str(out)],
                           capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(out.read_text().splitlines()[0])["session_year"], 2027)


class Ledger(Scratch):
    def test_seed_verifies_before_writing(self):
        good = make_clip(self.root, "sessions", "2026", "good", 1)
        bad_size = make_clip(self.root, "sessions", "2026", "short", 2)
        (bad_size / "audio.mp3").write_bytes(b"a")
        no_caps = make_clip(self.root, "sessions", "2026", "nocaps", 3)
        (no_caps / "captions.vtt").rename(self.tmp / "gone.vtt")
        wrong_id = make_clip(self.root, "sessions", "2026", "wrong", 4)
        m = json.loads((wrong_id / "media.json").read_text())
        m["clip_id"] = "44"
        (wrong_id / "media.json").write_text(json.dumps(m))
        ledger = self.tmp / "ledger.jsonl"
        ok, bad, corrected = seed_ledger.seed(self.root, ledger, apply=False)
        self.assertFalse(ledger.exists())  # dry run writes nothing
        self.assertEqual([e["clip"] for e in ok], ["1"])
        self.assertEqual(sorted(c for c, _ in bad), ["2", "3", "4"])
        seed_ledger.seed(self.root, ledger, apply=True)
        lines = [json.loads(x) for x in ledger.read_text().splitlines()]
        self.assertEqual([(e["clip"], e["root"], e["path"]) for e in lines],
                         [("1", str(self.root), str(good.relative_to(self.root)))])

    def test_ledger_reader_honors_root(self):
        self.configure(LEDGER_SKIP="1", LEDGER_ROOT="/main")
        self.state.mkdir(parents=True, exist_ok=True)
        ga.LEDGER.write_text("\n".join(json.dumps(x) for x in [
            {"clip": "1", "media": ["mp3"], "root": "/main"},
            {"clip": "2", "media": ["mp3"], "root": "/somewhere-else"},
            {"clip": "3", "media": ["mp3"]},
        ]) + "\n")
        self.assertEqual(ga.ledger_media(), {"1": {"mp3"}})

    def test_holding_run_does_not_hide_a_missing_copy(self):
        """In a holding run only the main archive's ledger lines count, so a clip saved only in an
        earlier holding folder (or elsewhere) is fetched again rather than taken as saved."""
        self.configure(VIEWS="6", LEDGER_SKIP="1", LEDGER_ROOT="/main")
        self.state.mkdir(parents=True, exist_ok=True)
        ga.LEDGER.write_text(json.dumps({"clip": "101", "media": ["mp3"], "root": "/old-holding"}) + "\n"
                             + json.dumps({"clip": "100", "media": ["mp3"], "root": "/main"}) + "\n")
        b = FakeBrowser({"6": listing(ROWS6)})
        self.assertEqual(self.run_main(b), 0)
        self.assertEqual(b.downloads, ["https://example.invalid/101.mp3"])


    def test_seed_corrects_a_stale_claim_and_holding_refetches(self):
        """Round 1 finding: a copy removed from the main archive stayed hidden by an old ledger line."""
        d = make_clip(self.root, "sessions", "2027", "s", 101, date="2027-01-06")
        ledger = self.tmp / "state" / "ledger.jsonl"
        ledger.parent.mkdir(parents=True)
        ledger.write_text(json.dumps({"clip": "101", "media": ["mp3"], "root": str(self.root)}) + "\n"
                          + json.dumps({"clip": "777", "media": ["mp3"], "root": str(self.root)}) + "\n")
        (d / "audio.mp3").rename(self.tmp / "gone.mp3")
        ok, bad, corrected = seed_ledger.seed(self.root, ledger, apply=True)
        self.assertEqual(sorted((e["clip"], e["media"]) for e in corrected), [("101", []), ("777", [])])
        hold = self.tmp / "hold"
        hold.mkdir()
        self.configure(ARCHIVE_ROOT=str(hold), VIEWS="6", LEDGER_SKIP="1", LEDGER_ROOT=str(self.root))
        b = FakeBrowser({"6": listing(ROWS6[:1])})
        self.assertEqual(self.run_main(b), 0)
        self.assertEqual(b.downloads, ["https://example.invalid/101.mp3"])

    def test_seed_missing_root(self):
        with self.assertRaises(FileNotFoundError):
            seed_ledger.seed(self.tmp / "not-mounted", self.tmp / "l.jsonl")
        with mock.patch("builtins.print"):
            self.assertEqual(seed_ledger.main([str(self.tmp / "not-mounted"), "--ledger", str(self.tmp / "l")]), 2)

    def test_removed_file_is_fetched_again(self):
        self.configure(VIEWS="6")
        self.run_main(FakeBrowser({"6": listing(ROWS6[:1])}))
        folder = next(self.root.glob("sessions/2027/*-c101"))
        (folder / "audio.mp3").write_bytes(b"x")  # cut short
        b = FakeBrowser({"6": listing(ROWS6[:1])})
        self.assertEqual(self.run_main(b), 0)
        self.assertEqual(b.downloads, ["https://example.invalid/101.mp3"])


class Merge(Scratch):
    def test_merge_matches_renamed_folder_by_clip_id(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        make_clip(nas, "sessions", "2026", "old-title", 9, files=("mp3",))
        h = make_clip(hold, "sessions", "2026", "new-title", 9, files=("mp4",), captions="no")
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(len(list(nas.glob("sessions/2026/*-c9"))), 1)
        target = next(nas.glob("sessions/2026/*-c9"))
        self.assertTrue((target / "video.mp4").exists())
        self.assertEqual(sorted(json.loads((target / "media.json").read_text())["files"]), ["mp3", "mp4"])
        self.assertTrue(h.exists() and (h / "video.mp4").exists())  # nothing deleted or moved away

    def test_merge_short_files_are_not_merged(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        n = make_clip(nas, "sessions", "2026", "a", 9, files=("mp3",))
        (n / "audio.mp3").write_bytes(b"a")  # an earlier interrupted copy
        h = make_clip(hold, "sessions", "2026", "a", 9, files=("mp3", "mp4"))
        (h / "video.mp4").write_bytes(b"v")  # held file cut short
        before = (n / "media.json").read_text()
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            *_, status = merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(status, 1)
        self.assertFalse((n / "video.mp4").exists())
        self.assertEqual((n / "media.json").read_text(), before)

    def test_merge_keeps_legacy_media_json_legacy(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        n = make_clip(nas, "sessions", "2026", "a", 9, files=("mp3",))
        make_clip(hold, "sessions", "2026", "a", 9, files=("mp4",), captions="no",
                  extra={"session_year": 2025, "source_id": "granicus:9", "calendar_year": 2026})
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 10 ** 15):
            merge_holding.merge(nas, hold, apply=True)
        m = json.loads((n / "media.json").read_text())
        self.assertEqual(sorted(m["files"]), ["mp3", "mp4"])
        self.assertNotIn("session_year", m)
        self.assertNotIn("source_id", m)

    def test_merge_low_disk_copies_nothing(self):
        nas, hold = self.tmp / "nas", self.tmp / "hold"
        nas.mkdir()
        make_clip(hold, "sessions", "2026", "a", 9)
        with mock.patch("builtins.print"), mock.patch.object(merge_holding, "free_bytes", lambda p: 0):
            merge_holding.merge(nas, hold, apply=True)
        self.assertEqual(list(nas.glob("*/*/*/audio.mp3")), [])


class Preflight(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="archive-preflight-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def plist(self, env):
        import plistlib
        p = self.tmp / "job.plist"
        p.write_bytes(plistlib.dumps({"Label": "example", "EnvironmentVariables": env}))
        return p

    def test_hearing_view(self):
        self.assertTrue(preflight.check_views(self.plist({}))[0])
        self.assertTrue(preflight.check_views(self.plist({"VIEWS": "6,8,7"}))[0])
        self.assertFalse(preflight.check_views(self.plist({"VIEWS": "6"}))[0])

    def test_mirror_year(self):
        (self.tmp / "mirror" / "sessions" / "2026").mkdir(parents=True)
        self.assertTrue(preflight.check_mirror(self.tmp / "mirror", 2026)[0])
        self.assertFalse(preflight.check_mirror(self.tmp / "mirror", 2027)[0])


class Runner(unittest.TestCase):
    """run_archive.sh with a fake archive command: retries are bounded."""

    def setUp(self):
        if not shutil.which("zsh"):
            self.skipTest("zsh not installed")
        self.tmp = Path(tempfile.mkdtemp(prefix="archive-runner-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def run_with(self, codes, **env):
        seq = self.tmp / "codes"
        seq.write_text("\n".join(map(str, codes)) + "\n")
        fake = self.tmp / "fake.sh"
        fake.write_text('#!/bin/sh\nc=$(head -1 "$SEQ"); sed -i.bak 1d "$SEQ"; echo "$MEDIA" >> "$CALLS"; exit ${c:-0}\n')
        fake.chmod(0o755)
        e = {"PATH": "/usr/bin:/bin", "HOME": str(self.tmp), "ARCHIVE_ROOT": str(self.tmp),
             "STATE_DIR": str(self.tmp / "state"), "ARCHIVE_CMD": str(fake), "SEQ": str(seq),
             "CALLS": str(self.tmp / "calls"), "RETRY_WAIT": "0", "BLOCK_WAIT": "0"}
        e.update(env)
        (self.tmp / "state").mkdir(exist_ok=True)
        r = subprocess.run(["/bin/zsh", "-f", str(HERE / "run_archive.sh")], env=e, capture_output=True,
                           text=True, timeout=30)
        calls = (self.tmp / "calls").read_text().split() if (self.tmp / "calls").exists() else []
        return r.returncode, calls

    def test_success(self):
        self.assertEqual(self.run_with([0, 0]), (0, ["mp3", "mp3,mp4"]))

    def test_crash_retries_are_bounded(self):
        rc, calls = self.run_with([1] * 10, MAX_TRIES="3")
        self.assertEqual((rc, len(calls)), (1, 3))

    def test_refusals_are_bounded(self):
        rc, calls = self.run_with([3] * 10, MAX_BLOCKS="2")
        self.assertEqual((rc, len(calls)), (3, 2))

    def test_clip_failures_do_not_block_the_video_pass(self):
        rc, calls = self.run_with([6, 6, 0], MAX_TRIES="2")
        self.assertEqual(calls, ["mp3", "mp3", "mp3,mp4"])
        self.assertEqual(rc, 6)

    def test_empty_listing_stops(self):
        rc, calls = self.run_with([5, 5, 5], MAX_TRIES="2")
        self.assertEqual((rc, calls), (5, ["mp3", "mp3"]))

    def test_stop_file_ends_the_runner_whatever_the_exit(self):
        fake = self.tmp / "stopper.sh"
        fake.write_text('#!/bin/sh\necho "$MEDIA" >> "$CALLS"; touch "$STATE_DIR/STOP.used-$(date +%s)"; exit 6\n')
        fake.chmod(0o755)
        rc, calls = self.run_with([], ARCHIVE_CMD=str(fake))
        self.assertEqual((rc, calls), (6, ["mp3"]))

    def test_stop_in_a_later_phase_keeps_the_earlier_failure(self):
        fake = self.tmp / "phased.sh"
        fake.write_text('#!/bin/sh\necho "$MEDIA" >> "$CALLS"\n'
                        'if [ "$MEDIA" = "mp3" ]; then exit 6; fi\n'
                        'touch "$STATE_DIR/STOP.used-$(date +%s)"; exit 0\n')
        fake.chmod(0o755)
        rc, calls = self.run_with([], ARCHIVE_CMD=str(fake), MAX_TRIES="1")
        self.assertEqual((rc, calls), (6, ["mp3", "mp3,mp4"]))

    def test_stop_during_a_wait(self):
        (self.tmp / "state").mkdir(exist_ok=True)
        (self.tmp / "state" / "STOP").touch()
        rc, calls = self.run_with([6, 6, 6], MAX_TRIES="3", RETRY_WAIT="1")
        self.assertEqual((rc, len(calls)), (6, 1))
        self.assertFalse((self.tmp / "state" / "STOP").exists())

    def test_share_not_responding_stops_at_once(self):
        self.assertEqual(self.run_with([7, 0]), (7, ["mp3"]))

    def test_low_disk_stops_at_once(self):
        self.assertEqual(self.run_with([4, 0]), (4, ["mp3"]))


class Probe(Scratch):
    """--probe: can this program list and write in ARCHIVE_ROOT?"""

    def test_a_folder_it_can_use(self):
        (self.root / "_index").mkdir(exist_ok=True)
        self.assertTrue(ga.probe())

    def test_a_missing_root_is_no_and_is_not_created(self):
        gone = self.root / "gone"
        with mock.patch.object(ga, "ROOT", gone):
            self.assertFalse(ga.probe())
        self.assertFalse(gone.exists())

    def test_a_listing_that_hangs_is_no(self):
        free = threading.Event()
        self.addCleanup(free.set)
        with mock.patch.object(ga.os, "listdir", side_effect=lambda p: free.wait(20)):
            self.assertFalse(ga.probe(timeout=0.2))

    def test_a_refusal_is_no(self):
        with mock.patch.object(ga.os, "listdir", side_effect=PermissionError("no")):
            self.assertFalse(ga.probe())

    def test_command_line(self):
        for root, want in ((self.root, 0), (self.root / "gone", 1)):
            r = subprocess.run([sys.executable, str(HERE / "granicus_archive.py"), "--probe"], timeout=30,
                               env={**os.environ, "ARCHIVE_ROOT": str(root), "STATE_DIR": str(self.state)})
            self.assertEqual(r.returncode, want)


class Scheduler(unittest.TestCase):
    """start_archive.sh picks the folder by asking the archive program, not the shell."""

    def start(self, probe, **env):
        if not shutil.which("zsh"):
            self.skipTest("zsh not installed")
        tmp = Path(tempfile.mkdtemp(prefix="archive-scheduler-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        nas, hold, calls = tmp / "nas", tmp / "hold", tmp / "calls"
        nas.mkdir()  # the shell can always write here
        fake = tmp / "fake.sh"
        fake.write_text('#!/bin/sh\nif [ "$1" = "--probe" ]; then\n  echo "probe $ARCHIVE_ROOT" >> "$CALLS"\n'
                        f'  {probe}\nfi\necho "run $ARCHIVE_ROOT ${{LEDGER_ROOT:-none}}" >> "$CALLS"\n')
        fake.chmod(0o755)
        pgrep = tmp / "pgrep"  # "nothing running", so a real job on this machine does not stop the test
        pgrep.write_text("#!/bin/sh\nexit 1\n")
        pgrep.chmod(0o755)
        subprocess.run(["/bin/zsh", "-f", str(HERE / "start_archive.sh")], capture_output=True, timeout=30, check=True,
                       env={"PATH": f"{tmp}:/usr/bin:/bin", "HOME": str(tmp), "NAS_ROOT": str(nas), "HOLD_ROOT": str(hold),
                            "STATE_DIR": str(tmp / "state"), "ARCHIVE_CMD": str(fake), "CALLS": str(calls),
                            "PHASES": "mp3", **env})
        return calls.read_text().splitlines(), nas, hold

    def test_saves_to_the_main_archive_when_the_program_gets_in(self):
        calls, nas, _ = self.start("exit 0")
        self.assertEqual(calls, [f"probe {nas}", f"run {nas} none"])

    def test_holds_when_only_the_shell_gets_in(self):
        calls, nas, hold = self.start("exit 1")
        self.assertEqual(calls, [f"probe {nas}", f"run {hold} {nas}"])

    def test_holds_when_the_program_hangs(self):
        calls, nas, hold = self.start('sleep 20 & echo $! >> "$CALLS"; wait', PROBE_WAIT="3")
        self.assertEqual([calls[0], *calls[2:]], [f"probe {nas}", f"run {hold} {nas}"])
        for _ in range(20):  # the hung child is killed too, not left behind
            if subprocess.run(["ps", "-p", calls[1], "-o", "stat="], capture_output=True, text=True).stdout.strip()[:1] in ("", "Z"):
                return
            time.sleep(0.1)
        self.fail("the hung child is still running")

    def test_an_answer_in_the_last_second_counts(self):
        calls, nas, _ = self.start("sleep 0.3; exit 0", PROBE_WAIT="1")
        self.assertEqual(calls, [f"probe {nas}", f"run {nas} none"])


if __name__ == "__main__":
    unittest.main()
