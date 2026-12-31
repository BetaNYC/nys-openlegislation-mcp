"""Rollover rehearsal (#198, WS6): the night jobs and the MCP on frozen clocks around each new year
and each term's first session day, under TZ=UTC and TZ=America/New_York.

  python3 pipeline/audio/rehearse_rollover.py                 everything (npm run rehearse:rollover)
  python3 pipeline/audio/rehearse_rollover.py --python-only   only the rollover scenarios below

Everything runs offline in scratch folders, the way rehearse.py does (real wrappers, stubbed
network tools and model steps, the macOS sandbox, a frozen New York clock in PIPELINE_FAKE_NOW).

The rollover scenarios, once per host zone:
  clocks       Dec 31, 2026 23:30 and Jan 1, 2027 00:30; Jan 6, 2027 21:00 (the first session day's
               night run) and Jan 7, 2027 05:00 (the morning); Dec 31, 2027 23:30 and Jan 1, 2028
               00:30; Dec 31, 2028 23:30 and Jan 1, 2029 00:30. At each, nightly.sh runs with an
               undated video and a video titled with the day before. The undated video is filed
               under the New York calendar year; the default session year (the session clock on
               the pipeline's own clock) changes only at New York midnight, 2025 -> 2027 -> 2029,
               and stays 2027 across Jan 1, 2028; the day-before video keeps its own date: a Senate
               video titled 12/31/2026 found on Jan 1, 2027 is calendar year 2026, session year 2025.
  first_day    For each term's first session day (Jan 6, 2027; Jan 5, 2028; Jan 3, 2029): the night
               run captures the Senate floor video and the Assembly floor clip and transcribes them
               (stubbed); at 05:00 the export writes them, the Node importer takes the generation
               into a scratch database and the built MCP's machine-transcript query
               (dist/machineTranscripts.js) answers for that day with "machine transcript" items
               of the right session year. The next night and morning run again with nothing new:
               every step exits 0 and nothing changes (logs and the cooldown stamp aside; three
               status files without their time stamps; the database row by row).

With no --python-only it then runs the two existing rehearsals: rehearse.py under each host zone,
and the Node rehearsal (scripts/rehearse-local-mcp.js, full: both zones, every rollover clock).
Needs a built dist/ and better-sqlite3 (npm ci && npm run build); without them the import and MCP
checks FAIL (never skipped). Each child passes only with exit 0, no FAIL line, its summary line
and exactly EXPECTED_CHECKS PASS lines (exit 0 with fewer or none is a FAIL). Exit 0 all passed,
1 any FAIL.

Also at the clocks before Jan 6, 2027: a video titled "Senate Session 01/06/2027" already listed is
filed under calendar year 2027, session year 2027 (never 2025-2026), and the export holds it back
as pending until its day (never published early). The first-day MCP check asks the built
machine-transcript module (dist/machineTranscripts.js), not the MCP tool over the protocol: the
scratch database holds only the machine-transcript tables. The tool path for machine transcripts
is rehearsed by scripts/rehearse-local-mcp.js (Jan 6 and Jan 7, 2027 clocks).
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from dataclasses import dataclass
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from rehearse import ASK_DAY, Machine, Report, node_ready  # noqa: E402
from testkit import SANDBOXED  # noqa: E402

NY = ZoneInfo("America/New_York")
ZONES = ("UTC", "America/New_York")


@dataclass(frozen=True)
class Clock:
    at: str                  # New York time, ISO
    calendar_year: int       # the New York calendar year at that instant
    session_year: int        # the default session year then

    @property
    def term_year(self) -> int:
        """1 or 2: the first or second year of the term at that instant."""
        return self.calendar_year - self.session_year + 1


CLOCKS = (
    Clock("2026-12-31T23:30:00-05:00", 2026, 2025),
    Clock("2027-01-01T00:30:00-05:00", 2027, 2027),
    Clock("2027-01-06T21:00:00-05:00", 2027, 2027),
    Clock("2027-01-07T05:00:00-05:00", 2027, 2027),
    Clock("2027-12-31T23:30:00-05:00", 2027, 2027),
    Clock("2028-01-01T00:30:00-05:00", 2028, 2027),
    Clock("2028-12-31T23:30:00-05:00", 2028, 2027),
    Clock("2029-01-01T00:30:00-05:00", 2029, 2029),
)


@dataclass(frozen=True)
class Term:
    session_year: int
    term_year: int
    first_day: str           # the first Wednesday after the first Monday in January
    clip: int                # the Assembly floor clip id in the fixture


TERMS = (Term(2027, 1, "2027-01-06", 9701), Term(2027, 2, "2028-01-05", 9702), Term(2029, 1, "2029-01-03", 9703))

# What a run with nothing new may still touch: logs, the YouTube cooldown stamp and the stub call
# log; and in three status files only their time stamps (they are compared without those keys).
# Everything else must be byte for byte the same.
VOLATILE_SUFFIXES = (".log", "calls.jsonl", "youtube.cooldown")
STAMPED = {"discovery.json": ("last_run", "last_ok"), "unexportable.json": ("at",), "unresolved.json": ("at",)}

PROBE = ("import datakey, session_clock, json; n = datakey.now_ny(); d = n.date().isoformat(); "
         "sy = session_clock.current_session_year(n); "
         "print(json.dumps({'ny_date': d, 'session_year': sy, 'term_year': session_clock.term_year(sy, d)}))")


def mdy(day: dt.date) -> str:
    return day.strftime("%m/%d/%Y")


def ny_day(at: str) -> dt.date:
    return dt.datetime.fromisoformat(at).astimezone(NY).date()


def at_ny(day: dt.date, hour: int) -> str:
    return dt.datetime(day.year, day.month, day.day, hour, tzinfo=NY).isoformat()


class ZoneMachine(Machine):
    """A scratch machine whose child processes run under one host zone."""

    def __init__(self, tz: str, now: str, clip=("2027-01-06", 9700)):
        self.tz = tz
        super().__init__(now=now, clip=clip)

    def env(self):
        e = super().env()
        e["TZ"] = self.tz
        e["PIPELINE_FAKE_NOW"] = self.s.now
        return e

    def at(self, now: str):
        self.s.now = now

    def clean_history(self):
        """A machine whose earlier years are all settled: the one known 2026 video has its audio and
        nothing odd is queued. rehearse.py's fixture keeps a video with no audio and an id that is not
        a YouTube id on purpose; here every step must finish with exit 0."""
        d26 = self.s.year_dir(2026)
        with open(os.path.join(d26, "urls.txt"), "w") as f:
            f.write("https://www.youtube.com/watch?v=known01\n")
        self.s.add_video(2026, "known01", "Senate Session 12/15/2026", downloaded=True)
        with open(os.path.join(d26, "done.txt"), "w") as f:
            f.write("youtube known01\n")

    def probe(self) -> dict:
        p = subprocess.run(self.s.sandboxed([sys.executable, "-B", "-c", PROBE]), env=self.env(), cwd=self.s.diar,
                           capture_output=True, text=True, timeout=30)
        try:
            return json.loads(p.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {"error": p.stdout + p.stderr}


def snapshot(root: str) -> dict:
    out = {}
    for d, _, files in os.walk(root):
        for f in files:
            p = os.path.join(d, f)
            if p.endswith(VOLATILE_SUFFIXES) or p.endswith((".db", ".db-wal", ".db-shm", ".db-journal")):
                continue
            try:
                with open(p, "rb") as fh:
                    data = fh.read()
            except OSError:
                continue
            if f in STAMPED:
                try:
                    obj = json.loads(data)
                    data = json.dumps({k: v for k, v in obj.items() if k not in STAMPED[f]}, sort_keys=True).encode()
                except (ValueError, AttributeError):
                    pass             # not the expected JSON: compared as bytes
            out[os.path.relpath(p, root)] = hashlib.sha256(data).hexdigest()
    return out


def changed(a: dict, b: dict) -> list[str]:
    return sorted(k for k in set(a) | set(b) if a.get(k) != b.get(k))


def db_rows(path: str) -> str:
    con = sqlite3.connect(path)
    try:
        return hashlib.sha256("\n".join(con.iterdump()).encode()).hexdigest()
    finally:
        con.close()


# --- clocks ---------------------------------------------------------------------------------------
EARLY_ID, EARLY_DAY = "early202701", dt.date(2027, 1, 6)   # an 11-character YouTube-shaped id


def finished(lg: str, runs: int = 1) -> bool:
    """Every night so far: the downloader and the batch each said "finished". nightly.sh exits once its
    steps are started, so their own lines are the night's result (a failed one only "ends")."""
    return (lg.count("download: finished") == runs and lg.count("batch: finished") == runs
            and "FAIL" not in lg and "pending or unresolved" not in lg)


def clocks(r: Report, tz: str, only=None):
    for c in CLOCKS:
        if only and c.at not in only:
            continue
        tag = f"clocks {c.at} TZ={tz}"
        day = ny_day(c.at)
        eve = day - dt.timedelta(days=1)
        und, evid = f"und{day:%Y%m%d}", f"eve{day:%Y%m%d}"
        m = ZoneMachine(tz, c.at)
        m.clean_history()
        listing = [[und, "Senator remarks"], [evid, f"Senate Session {mdy(eve)}"], ["known01", "Senate Session 12/15/2026"]]
        titles = {und: "Senator remarks", evid: f"Senate Session {mdy(eve)}",
                  "known01": "Senate Session 12/15/2026"}
        early = day < EARLY_DAY      # a video dated Jan 6, 2027 already listed before that day (#177 review)
        if early:
            listing.append([EARLY_ID, f"Senate Session {mdy(EARLY_DAY)}"])
            titles[EARLY_ID] = f"Senate Session {mdy(EARLY_DAY)}"
        m.s.scenario(listing=listing, titles=titles)
        got = m.probe()
        r.check(tag, f"the pipeline's clock reads New York date {day}, default session year {c.session_year}, "
                f"term year {c.term_year}",
                got == {"ny_date": day.isoformat(), "session_year": c.session_year, "term_year": c.term_year}, json.dumps(got))
        code = m.nightly()
        done = m.wait_children()
        r.check(tag, "nightly exit 0 and its background steps ended", code == 0 and done, f"exit {code}\n{m.log()}")
        r.check(tag, "the downloader and the batch both finished (exit 0)", finished(m.log()), m.log())
        r.check(tag, f"the undated video is filed under calendar year {c.calendar_year}",
                und in m.urls(c.calendar_year) and all(und not in m.urls(y) for y in range(2025, 2031) if y != c.calendar_year))
        meta = m.meta(evid)
        want_sy = eve.year if eve.year % 2 else eve.year - 1
        r.check(tag, f"the video titled {mdy(eve)} is calendar year {eve.year}, session year {want_sy}",
                evid in m.urls(eve.year) and (meta.get("calendar_year"), meta.get("session_year"), meta.get("event_date"))
                == (eve.year, want_sy, eve.isoformat()), json.dumps(meta))
        if early:
            early_checks(r, tag, m)
        m.s.close()


def early_checks(r: Report, tag: str, m: ZoneMachine):
    """A 2027-dated video seen before its day: filed under calendar year 2027 with session year 2027
    (never 2025-2026), and held back by the export as pending until its day (never published early)."""
    meta = m.meta(EARLY_ID)
    r.check(tag, f"the video titled {mdy(EARLY_DAY)} is filed under calendar year 2027, session year 2027, never 2025-2026",
            EARLY_ID in m.urls(2027) and all(EARLY_ID not in m.urls(y) for y in (2025, 2026))
            and (meta.get("calendar_year"), meta.get("session_year"), meta.get("event_date")) == (2027, 2027, EARLY_DAY.isoformat()),
            json.dumps(meta))
    exports = os.path.join(m.s.root, "exports-early")
    p = subprocess.run(m.s.sandboxed([sys.executable, os.path.join(m.s.diar, "export_transcripts.py"), "--out", exports]),
                       env=m.env(), cwd=m.s.root, capture_output=True, text=True, timeout=60)
    try:
        with open(os.path.join(exports, "unexportable.json")) as f:
            rep = json.load(f)
    except (OSError, ValueError):
        rep = {}
    published = []
    try:
        with open(os.path.join(exports, "LATEST")) as f:
            published = os.listdir(os.path.join(exports, f.read().strip()))
    except OSError:
        pass
    waiting = {x["id"]: x["reason"] for x in rep.get("pending", [])}
    r.check(tag, f"the video titled {mdy(EARLY_DAY)} is not published before its day (the export holds it back)",
            p.returncode in (0, 1) and not any(EARLY_ID in n for n in published)
            and "after today" in waiting.get(EARLY_ID, ""),
            f"exit {p.returncode}\n{p.stdout}{p.stderr}\n{json.dumps(rep)[:600]}")


# --- first session day, end to end, twice ---------------------------------------------------------
def first_day(r: Report, tz: str, term: Term):
    tag = f"first_day {term.first_day} TZ={tz}"
    day = dt.date.fromisoformat(term.first_day)
    night1, morning1 = at_ny(day, 21), at_ny(day + dt.timedelta(days=1), 5)
    night2, morning2 = at_ny(day + dt.timedelta(days=1), 21), at_ny(day + dt.timedelta(days=2), 5)
    floor = f"rhFloor{day:%Y}"          # an 11-character YouTube-shaped id, so it can be exported
    title = f"Senate Session {mdy(day)}"
    m = ZoneMachine(tz, night1, clip=(term.first_day, term.clip))
    m.clean_history()
    m.s.scenario(listing=[[floor, title], ["known01", "Senate Session 12/15/2026"]],
                 titles={floor: title, "known01": "Senate Session 12/15/2026"})
    exports = os.path.join(m.s.root, "exports")
    db = os.path.join(m.s.root, "scratch-corpus.db")
    sqlite3.connect(db).close()
    node = node_ready()

    def export(now):
        m.at(now)
        p = subprocess.run(m.s.sandboxed([sys.executable, os.path.join(m.s.diar, "export_transcripts.py"), "--out", exports]),
                           env=m.env(), cwd=m.s.root, capture_output=True, text=True, timeout=60)
        return p.returncode, p.stdout + p.stderr

    def node_run(argv):
        nenv = {"PATH": f"{os.path.dirname(node)}:/usr/bin:/bin", "HOME": m.s.home, "TZ": tz, "NYS_CORPUS_DB": db}
        p = subprocess.run(m.s.sandboxed([node, *argv]), env=nenv, cwd=ROOT, capture_output=True, text=True, timeout=120)
        return p.returncode, p.stdout + p.stderr

    def latest():
        with open(os.path.join(exports, "LATEST")) as f:
            return os.path.join(exports, f.read().strip())

    def night_and_morning(n, night, morning):
        m.at(night)
        code = m.nightly()
        done = m.wait_children(runs=n)
        lg = m.log()
        r.check(tag, f"run {n}: nightly at {night} exits 0 and its background steps end", code == 0 and done, f"exit {code}\n{lg}")
        r.check(tag, f"run {n}: the downloader and the batch both finished (exit 0), every night so far", finished(lg, n), lg)
        ecode, etext = export(morning)
        r.check(tag, f"run {n}: the {morning} export exits 0 (nothing unexportable, nothing pending)", ecode == 0, etext)
        if not node:
            return etext, None
        icode, itext = node_run([os.path.join(ROOT, "scripts", "import-machine-transcripts.js"), f"--db={db}",
                                 f"--dir={latest()}", f"--now={morning}"])
        r.check(tag, f"run {n}: the import exits 0", icode == 0, itext)
        return etext, itext

    etext, itext = night_and_morning(1, night1, morning1)
    meta = m.meta(floor)
    r.check(tag, "the Senate floor video is captured under its calendar year and transcribed",
            floor in m.urls(day.year) and os.path.exists(os.path.join(m.out("done"), floor)), m.urls(day.year))
    r.check(tag, f"its data key: session year {term.session_year}, term year {term.term_year}, calendar year {day.year}",
            (meta.get("session_year"), meta.get("term_year"), meta.get("calendar_year"), meta.get("kind"))
            == (term.session_year, term.term_year, day.year, "floor"), json.dumps(meta))
    names = []
    try:
        with open(os.path.join(latest(), "manifest.json")) as f:
            names = sorted(x["name"] for x in json.load(f)["files"])
        keys = {}
        for n in names:
            with open(os.path.join(latest(), n)) as f:
                keys[n] = json.load(f)["data_key"]
    except (OSError, ValueError, KeyError) as e:
        keys = {"error": str(e)}
    want = [f"granicus_{term.clip}.machine-transcript.json", f"yt_{floor}.machine-transcript.json"]
    r.check(tag, "the morning export holds the Senate floor video and the Assembly floor clip", names == want, f"{names}\n{etext}")
    r.check(tag, f"each exported data key says session year {term.session_year}, term year {term.term_year}",
            all((k.get("session_year"), k.get("term_year"), k.get("event_date")) == (term.session_year, term.term_year, term.first_day)
                for k in keys.values()) and len(keys) == 2, json.dumps(keys)[:600])
    if node:
        r.check(tag, "the import takes both", "imported 2, unchanged 0, rejected 0" in (itext or ""), itext)
        c, t = node_run(["--input-type=module", "-e", ASK_DAY, os.path.join(ROOT, "dist"), term.first_day, ""])
        try:
            items = json.loads(t.strip().splitlines()[-1]) if c == 0 else None
        except (ValueError, IndexError):
            items = None
        ids = sorted(i["recording"]["source_id"] for i in items or [])
        r.check(tag, f"the MCP answers {term.first_day} with two \"machine transcript\" items of session year {term.session_year}",
                ids == [f"granicus:{term.clip}", f"yt:{floor}"] and all(i["label"] == "machine transcript"
                                                                    and i["sitting"]["session_year"] == term.session_year for i in items),
                (t or "")[:600])
    else:
        r.check(tag, "node, better-sqlite3 and a built dist/ are there for the import and MCP checks (npm ci && npm run build)", False,
                "the import and MCP checks cannot run, so the rehearsal fails instead of skipping them")

    before, rows_before = snapshot(m.s.root), (db_rows(db) if node else None)
    etext2, itext2 = night_and_morning(2, night2, morning2)
    after = snapshot(m.s.root)
    r.check(tag, "run 2 (nothing new): no new downloads, the export says nothing new",
            m.downloads().count(floor) == 1 and "nothing new" in etext2, f"{m.downloads()}\n{etext2}")
    r.check(tag, "run 2 (nothing new) changes no file", not changed(before, after), ", ".join(changed(before, after)))
    if node:
        r.check(tag, "run 2: the import changes no row", "imported 0, unchanged 2, rejected 0" in (itext2 or "")
                and db_rows(db) == rows_before, itext2)
    try:
        m.s.check_calls()
        r.check(tag, "no stub got a path outside scratch", True)
    except AssertionError as e:
        r.check(tag, "no stub got a path outside scratch", False, str(e))
    m.s.close()


# --- the two existing rehearsals ------------------------------------------------------------------
# How many PASS lines each child rehearsal prints when every check runs (#177 review, round 2). A
# child that exits 0 with fewer (or none: it skipped, or ran nothing) fails here. Adding a check to
# a child means changing its number here, on purpose.
EXPECTED_CHECKS = {"rehearse.py": 43, "rehearse-local-mcp.js": 198}


def child_verdict(stdout: str, stderr: str, code: int, expected: int, summary: str):
    """(ok, detail) for one child rehearsal: exit 0, no FAIL line, exactly `expected` PASS lines,
    and its own summary line (`summary`) printed."""
    lines = stdout.splitlines()
    passes = sum(1 for l in lines if l.startswith("PASS"))
    fails = [l for l in lines if l.startswith("FAIL")]
    problems = []
    if code != 0:
        problems.append(f"exit {code}")
    if fails:
        problems.append(f"{len(fails)} FAIL line(s)")
    if passes != expected:
        problems.append(f"{passes} PASS line(s), expected {expected} (a check added or removed on purpose? "
                        "update EXPECTED_CHECKS in pipeline/audio/rehearse_rollover.py)")
    if summary not in stdout:
        problems.append(f"no summary line ({summary!r})")
    detail = "; ".join(problems) + ("\n" + "\n".join(fails[:20]) if fails else "") + \
        ("\n" + stdout[-2000:] + stderr[-1000:] if problems else "")
    return not problems, detail


def existing(r: Report):
    n = EXPECTED_CHECKS["rehearse.py"]
    for tz in ZONES:
        env = {k: v for k, v in os.environ.items() if k != "ALLOW_MISSING_TOOLS"}
        env["TZ"] = tz
        p = subprocess.run([sys.executable, os.path.join(HERE, "rehearse.py")], env=env, capture_output=True, text=True, timeout=900)
        ok, detail = child_verdict(p.stdout, p.stderr, p.returncode, n, f"{n} passed, 0 failed")
        r.check(f"rehearse.py TZ={tz}", f"every scenario passes ({n} checks)", ok, detail)
    node = shutil.which("node")
    if not node or not os.path.exists(os.path.join(ROOT, "dist", "index.js")):
        r.check("rehearse-local-mcp.js", "node and a built dist/ (npm ci && npm run build)", False)
        return
    p = subprocess.run([node, os.path.join(ROOT, "scripts", "rehearse-local-mcp.js")], cwd=ROOT,
                       capture_output=True, text=True, timeout=1800)
    n = EXPECTED_CHECKS["rehearse-local-mcp.js"]
    ok, detail = child_verdict(p.stdout, p.stderr, p.returncode, n, "rehearse-local-mcp: all checks passed")
    r.check("rehearse-local-mcp.js", f"every check passes, both host zones, every rollover clock ({n} checks)", ok, detail)


def main(argv=None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    r = Report()
    if not SANDBOXED:
        print("NOTE: macOS sandbox-exec not found; the wrappers run without the write and network sandbox")
    for tz in ZONES:
        clocks(r, tz)
        for term in TERMS:
            first_day(r, tz, term)
    if "--python-only" not in argv:
        existing(r)
    print(f"{len(r.rows) - len(r.failed)} passed, {len(r.failed)} failed")
    return 1 if r.failed else 0


if __name__ == "__main__":
    sys.exit(main())
