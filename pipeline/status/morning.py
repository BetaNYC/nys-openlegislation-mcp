"""The 05:00 morning status: one line per night job, so nothing fails silently (#201, first part).

Reads the run records each night job already writes, checks them against the schedule it is given,
and prints one summary line, then one line per job, per disk and per late session day:

  NYS capture 2027-01-07 05:00 New York: 0 failing, 1 warning, 3 ok
  OK   Senate nightly: found 3, downloaded 2, still waiting 1
  WARN Transcription: transcribed 1 (senate floor 1), failed 1, capped 1, unsent 0; 1 failed, will retry
  OK   Assembly archive: found 6, downloaded 1 (floor 1), failed 0
  OK   Disk Senate audio: 812 GB free (floor 60 GB)

It writes to stdout and appends the same lines to a local log. It never posts anything: posting
to a chat channel needs the maintainer's approval and is a later step. No paths appear in the
lines, only the names given in the config, so the text can be posted later as is.

Rules:
  * A job that did not run in its window is a FAILURE (the missing-run alarm). The window comes
    from the job's "schedule": "daily HH:MM" (New York time) or "every 30m" / "every 2h". With
    "red_after_missed": 2, one missed run is a WARNING and the second a FAILURE.
  * OK needs evidence. A missing, empty, unreadable, stale or future-dated record is a FAILURE
    line, never OK and never a traceback; a check that hangs past "read_timeout_seconds" is one.
  * A job that is still running but has written nothing for "stall_hours" is a FAILURE (stalled).
    The batch writes nothing while it works on one video, so while it holds its "batch_lock" a quiet
    batch is a WARNING, and a FAILURE only after a day (LONG_STEP);
    a step with no end line whose lock file is free is a FAILURE at once (not running).
  * A disk below its floor, a disk that does not answer, or a "mount_point" not mounted is a
    FAILURE.
  * A session day from a chamber's own list with no floor transcript two mornings later is a
    FAILURE, every morning, until the transcript exists or the day is in the acknowledged file.
  * Videos that failed tonight and will be retried, a bot check, and results not yet sent are
    WARNINGS. Videos that failed every try, a failed step, an unreadable folder are FAILURES.

Usage: morning.py --config morning.json [--log FILE]     (or MORNING_STATUS_CONFIG=morning.json)
Exit codes: 0 nothing failing (warnings allowed); 1 at least one failure; 2 the config is wrong.
Config: see morning.example.json and pipeline/status/README.md. Stdlib only. The clock is New York
time (PIPELINE_FAKE_NOW replaces it in tests only); "clock_zone" names the zone the jobs' own log
times are written in (default America/New_York), whatever the zone of the host running this.

Extension point (#199): the weekly count (listed / saved / transcribed / searchable, by chamber
and kind) and the "searchable" column wait for the MCP import (WS7). A new job type is one function
in ADAPTERS; a job that has no record of its own yet writes the generic "record" file (see README).
"""
from __future__ import annotations

import argparse
import datetime as dt
import errno
import fcntl
import glob
import json
import math
import os
import re
import stat
import subprocess
import sys
import threading
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

HERE = os.path.dirname(os.path.abspath(__file__))
for _p in (HERE, os.path.join(HERE, "..", "audio")):   # next to the audio scripts, or in the repo
    if _p not in sys.path:
        sys.path.append(_p)
import assembly  # noqa: E402  (which Assembly clips carry usable captions)
import datakey  # noqa: E402  (New York clock, PIPELINE_FAKE_NOW)
import titles   # noqa: E402  (the plan's kinds, from a video title)
try:
    from download import read_skips  # noqa: E402  (which skipped videos the downloader will never try again)
except ImportError:                  # installed without the downloader: then every skipped one counts as waiting
    def read_skips(path):
        return set()

NY = datakey.NY
UTC = dt.timezone.utc
# Count columns, in print order. "searchable" joins after #199.
COUNT_FIELDS = ("found", "downloaded", "transcribed", "imported", "failed", "capped", "still waiting", "unsent")
AUDIO_EXT = (".m4a", ".webm", ".opus", ".mp3", ".ogg", ".aac", ".mka", ".wav")
QUEUE_KIND = {0: "floor", 1: "committee or hearing", 2: "event"}   # run_all.py's queue order
VIEW_KIND = {"6": "floor", "8": "hearing", "7": "event"}           # Granicus views (plan 2.1)
RUN_ID = re.compile(r" \[run ([\w-]+)\]$")       # nightly.sh ends its lines with it
LOG_LINE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)$")
DATED = re.compile(r"^\d")            # a line that starts like a log time but may not parse
ISO_TIME = re.compile(r"\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-]\d\d:?\d\d)?")
VID = re.compile(r"[\w-]{1,64}")      # a video or clip id as the batch writes it
# Where a path starts: at the line start or after a space or bracket, a slash (after a tilde or
# one or two dots, or alone), or a drive letter.
PATH_START = re.compile(r"(?:^|(?<=[\s(\[\"'=:,]))(?:~|\.{1,2})?/|\b[A-Za-z]:\\")
PLAIN = re.compile(r"[A-Za-z0-9][A-Za-z0-9 ,_()-]{0,60}")   # a result safe to print as is
RANK = {"OK": 0, "WARN": 1, "FAIL": 2}


class ConfigError(Exception):
    pass


class Result:
    """One job's line: status, counts, notes. running/activity feed the stall check.

    It is also the evidence gate every check goes through: a record counts only if it parses
    fully, its time is valid, inside the window and not after now, and its result is a known
    value. Anything else is a problem, and every problem is a FAIL note naming the record."""

    def __init__(self, now=None, start=None):
        self.status = "OK"
        self.counts: dict[str, int] = {}
        self.breakdown: dict[str, str] = {}
        self.notes: list[str] = []
        self.last: dt.datetime | None = None       # last start or finish, aware
        self.running = False
        # (step, last sign of life, holds the batch lock) for each step still running, when the adapter knows
        self.steps: list[tuple[str, dt.datetime, bool]] = []
        self.activity: dt.datetime | None = None   # last sign of life while running
        self.now, self.start = now, start
        self.problems: dict[tuple[str, str], int] = {}

    def flag(self, status, note=None):
        if RANK[status] > RANK[self.status]:
            self.status = status
        if note and note not in self.notes:
            self.notes.append(note)

    # --- the evidence gate ---------------------------------------------------------------------
    def bad(self, label, what):
        """A record that does not count. Reported as FAIL '<label>: <n> <what>' at close()."""
        self.problems[(label, what)] = self.problems.get((label, what), 0) + 1

    def close(self):
        for (label, what), n in self.problems.items():
            self.flag("FAIL", f"{label}: {n} {what}")
        self.problems = {}

    def when(self, label, value, zone, after=None, near=None) -> dt.datetime | None:
        """A record's time, if it is whole and not after now; else a problem and None."""
        t = parse_time(value, zone, after=after, near=near)
        if t is None:
            self.bad(label, "record(s) with an unreadable time")
            return None
        if t > self.now:
            self.bad(label, f"record(s) dated in the future ({ny(t)})")
            return None
        return t

    def stamp(self, label, path) -> dt.datetime | None:
        """A file's modification time as evidence: None if missing; a future time is a problem."""
        t = mtime(path) if path else None
        if t is not None and t > self.now:
            self.bad(label, "file(s) modified in the future")
            return None
        return t

    def series(self, label, items, zone) -> list:
        """[(time text, payload)] in file order -> [(time, payload)] for whole times not after
        now. A bad or future time is a problem, unless it sits before the last good line older
        than the window (old history); one after it could hide a newer run."""
        parsed, prev = [], None
        for raw, payload in items:
            t = parse_time(raw, zone, after=prev)
            if t is not None and t <= self.now:
                prev = t
            parsed.append((t, payload))
        old = max([n for n, (t, _) in enumerate(parsed) if t is not None and t < self.start], default=-1)
        rows = []
        for n, (t, payload) in enumerate(parsed):
            if t is None:
                if n > old:
                    self.bad(label, "line(s) with an unreadable time")
            elif t > self.now:
                self.bad(label, "line(s) dated in the future")
            else:
                rows.append((t, payload))
        return rows

    def text(self):
        parts = []
        for k in COUNT_FIELDS:
            if k in self.counts:
                s = f"{k} {self.counts[k]}"
                if self.breakdown.get(k):
                    s += f" ({self.breakdown[k]})"
                parts.append(s)
        body = ", ".join(parts)
        if self.notes:
            body = f"{body}; {'; '.join(self.notes)}" if body else "; ".join(self.notes)
        return body or "nothing to report"


# --- small helpers -------------------------------------------------------------------------------
TIMED_OUT = object()


def bounded(fn, seconds=20, default=TIMED_OUT):
    """fn() in a daemon thread; `default` if it has not answered in `seconds` (a network share
    gone quiet). An exception inside fn() is raised here."""
    box = []

    def run():
        try:
            box.append((True, fn()))
        except BaseException as e:                # noqa: BLE001  (handed back to the caller)
            box.append((False, e))

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(seconds)
    if not box:
        return default
    ok, value = box[0]
    if not ok:
        raise value
    return value


def guarded(label, fn, seconds) -> list[tuple[str, str]]:
    """Rows from fn(), or one FAIL row when it hangs or breaks: never a traceback, never silence."""
    try:
        rows = bounded(fn, seconds=seconds)
    except ConfigError:
        raise
    except Exception as e:                        # noqa: BLE001
        return [("FAIL", f"{label}: could not be checked ({type(e).__name__})")]
    if rows is TIMED_OUT:
        return [("FAIL", f"{label}: its files did not answer within {seconds:g} s (a share not answering?)")]
    return rows


def parse_time(value, zone, after=None, near=None) -> dt.datetime | None:
    """Whole ISO text (or 'YYYY-MM-DD HH:MM:SS') to an aware UTC time; anything else None. A
    naive time is in `zone`. A naive time the fall clock change makes ambiguous (01:00-01:59
    twice) is the reading closest to `near` (the file's own modification time), else the first
    reading not before `after` (the line before it), else the first."""
    if not isinstance(value, str) or not ISO_TIME.fullmatch(value):
        return None
    try:
        t = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if t.tzinfo:
        return t.astimezone(UTC)
    first = t.replace(tzinfo=zone, fold=0).astimezone(UTC)
    second = t.replace(tzinfo=zone, fold=1).astimezone(UTC)
    if first == second:
        return first
    if near is not None:
        return min((first, second), key=lambda x: abs(x - near))
    if after is not None and first < after <= second:
        return second
    return first


def mtime(path) -> dt.datetime | None:
    try:
        return dt.datetime.fromtimestamp(os.stat(path).st_mtime, UTC)
    except (OSError, TypeError, ValueError):
        return None


def open_regular(path, write=False):
    """A file object for a regular file only. The open never blocks (a FIFO with no writer would
    hang a plain open) and the type is checked on the open file: a FIFO, device or folder is an
    OSError like a missing file. `write` appends, creating the file."""
    flags = (os.O_WRONLY | os.O_APPEND | os.O_CREAT) if write else os.O_RDONLY
    fd = os.open(path, flags | os.O_NONBLOCK, 0o644)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, "not a regular file")
        os.set_blocking(fd, True)
        return os.fdopen(fd, "a" if write else "r", encoding="utf-8")
    except BaseException:
        os.close(fd)
        raise


def nonempty_file(path) -> bool:
    """A regular file with something in it (a folder or FIFO with the right name proves nothing)."""
    try:
        st = os.stat(path)
    except (OSError, TypeError, ValueError):
        return False
    return stat.S_ISREG(st.st_mode) and st.st_size > 0


def lock_held(path) -> bool | None:
    """Whether a job holds its flock(2) lock file now (run_all.lock, the YouTube lock). A missing
    file means nobody holds it. None: the file could not be opened or is not a regular file. The
    probe takes the lock for an instant and gives it back; flock locks are freed by the system
    when a job dies."""
    try:
        f = open_regular(path)
    except FileNotFoundError:
        return False
    except OSError:
        return None
    with f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
        except OSError:
            return None
        fcntl.flock(f, fcntl.LOCK_UN)
        return False


def alive(r, step, lock, activity=None, now=None, quiet=None) -> bool:
    """A step with no end line. With a lock: alive while the lock is held. Without one, only a
    sign of life (its log written) within `quiet` counts; otherwise it is a FAILURE (nothing
    proves it is running)."""
    if not lock:
        if activity and now and quiet and dt.timedelta(0) <= now - activity <= quiet:
            return True
        r.flag("FAIL", f"{step} stalled or gone: no end line, nothing written for"
                       f" {quiet.total_seconds() / 60:g} min, and no lock configured to prove it runs"
                       if quiet else f"{step}: no end line and no lock configured to prove it runs")
        return False
    held = lock_held(lock)
    if held is None:
        r.flag("FAIL", f"{step}: its lock file could not be read")
        return False
    if not held:
        r.flag("FAIL", f"{step} not running (its lock is free) and logged no end line")
    return held


def quiet_of(job) -> dt.timedelta:
    """How long a step with no lock may write nothing and still count as running."""
    return dt.timedelta(minutes=float(job.get("quiet_minutes", 60)))


def scrub(text, limit=200) -> str:
    """A log or record line as safe to print: each path, from where it starts to the next ';'
    or the end (a folder name can hold spaces), becomes '(a folder)'. No control characters."""
    out = re.sub(r"[\x00-\x1f\x7f]", " ", str(text))
    while (m := PATH_START.search(out)):
        end = out.find(";", m.end())
        out = out[:m.start()] + "(a folder)" + ("" if end < 0 else out[end:])
    return out[:limit]


def plain(value, missing="no result") -> str:
    """A record's result word as safe to print: plain words only, never a path or free text."""
    if value is None or value == "":
        return missing
    if isinstance(value, str) and PLAIN.fullmatch(value):
        return value
    return "not shown (not a plain word)"


def ny(t: dt.datetime) -> str:
    return t.astimezone(NY).strftime("%Y-%m-%d %H:%M")


def read_text(path) -> str:
    with open_regular(path) as f:
        return f.read()


def read_json(path):
    try:
        with open_regular(path) as f:
            return json.load(f)
    except (OSError, ValueError, TypeError):
        return None


URL_ID = re.compile(r"[?&]v=([\w-]{11})(?![\w-])")
DONE_ID = re.compile(r"\S+ ([\w-]{11})")          # done.txt: "youtube <id>"
SKIP_ID = re.compile(r"([\w-]{11})(?:\t.*)?")      # unresolved.txt: "<id>\t..."


def ids_in(path, kind="urls") -> set:
    """Video ids in urls.txt (watch?v=), done.txt ("youtube <id>") or skip.txt ("<id>\\t...").
    Only whole lines count; a line of another shape proves nothing."""
    out = set()
    try:
        lines = read_text(path).splitlines()
    except (OSError, UnicodeDecodeError):
        return out
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if kind == "urls":
            m = URL_ID.search(line)
        else:
            m = (DONE_ID if kind == "done" else SKIP_ID).fullmatch(line)
        if m:
            out.add(m.group(1))
    return out


def skipped_for_good(path) -> set:
    try:
        return read_skips(path)
    except (OSError, UnicodeDecodeError):
        return set()


def real_evidence(path, name) -> bool:
    """One file that proves the audio folder is the real one: its content, not its name."""
    if name == "urls.txt":
        return bool(ids_in(path, "urls"))
    if name == "done.txt":
        return bool(ids_in(path, "done"))
    if name.endswith(".info.json"):
        info = read_json(path) if nonempty_file(path) else None
        return isinstance(info, dict) and isinstance(info.get("id"), str)
    return name.endswith(AUDIO_EXT) and nonempty_file(path)


def mounted(mount_point, path) -> bool:
    """The volume is mounted at mount_point and path is on it."""
    return is_mount(mount_point) and same_device(mount_point, path)


def audio_years(root, mount_point=None) -> dict | None:
    """{year folder: its file names} under an audio root, or None when the root is missing, not
    readable, or holds no evidence: a configured mount_point that is mounted, or one year
    folder with a urls.txt or done.txt holding real ids, a non-empty audio file or a readable
    .info.json (a share not mounted leaves its empty mount point, maybe empty year folders)."""
    try:
        years = sorted(d for d in os.listdir(root) if d.isdigit() and len(d) == 4
                       and os.path.isdir(os.path.join(root, d)))
        found = {y: os.listdir(os.path.join(root, y)) for y in years}
    except (OSError, TypeError):
        return None
    if mount_point and mounted(mount_point, root):
        return found
    evidence = any(real_evidence(os.path.join(root, y, f), f) for y, names in found.items() for f in names)
    return found if evidence else None


NOT_MOUNTED = "audio folder not mounted or not readable (no year folder with real files)"


# --- schedules -----------------------------------------------------------------------------------
def parse_schedule(text):
    m = re.fullmatch(r"\s*daily\s+(\d{1,2}):(\d\d)\s*", text or "")
    if m and int(m.group(1)) < 24 and int(m.group(2)) < 60:
        return ("daily", dt.time(int(m.group(1)), int(m.group(2))))
    m = re.fullmatch(r"\s*every\s+(\d+)\s*([mh])\s*", text or "")
    if m and int(m.group(1)) > 0:
        return ("every", dt.timedelta(minutes=int(m.group(1)) * (60 if m.group(2) == "h" else 1)))
    raise ConfigError(f"schedule {text!r}: use 'daily HH:MM' or 'every 30m' / 'every 2h'")


def window_start(schedule, now, grace, early) -> tuple[dt.datetime, str]:
    """The time the latest run should have started by (minus `early`), and how to say it."""
    kind, val = schedule
    if kind == "daily":
        local = now.astimezone(NY)
        due = dt.datetime.combine(local.date(), val, tzinfo=NY)
        if due.astimezone(UTC) > now - grace:
            due = dt.datetime.combine(local.date() - dt.timedelta(days=1), val, tzinfo=NY)
        return due.astimezone(UTC) - early, ny(due)
    cutoff = now - val - grace
    return cutoff, ny(cutoff)


# --- adapters: one per kind of run record --------------------------------------------------------
# nightly.log step lines, whole: each known line and what it means. A line that starts like a step
# but matches none of these (cut short, or a new wording) is a FAILURE, never "done".
LISTING = (r"listed \d+ videos in \d+ page\(s\); new: (?P<new>none|\d{4}: \d+(?:, \d{4}: \d+)*);"
           r" undated: \d+")
DISCOVERY = (   # (pattern, status, note); found counts only from a line with the whole listing
    (re.compile(r"discovery: ok, " + LISTING), "OK", None),
    (re.compile(r"discovery: YouTube bot check while listing; " + LISTING), "WARN",
     "discovery: YouTube bot check, downloads skipped"),
    (re.compile(r"discovery: YouTube bot check; downloads skipped tonight"), "WARN",
     "discovery: YouTube bot check, downloads skipped"),
    (re.compile(r"discovery: FAIL .*; " + LISTING), "FAIL", "discovery failed"),
    (re.compile(r"discovery: FAILED \(exit \d+\); downloading what is already queued"), "FAIL",
     "discovery failed"),
    (re.compile(r"discovery: FAIL .+"), "FAIL", "discovery failed"),
    (re.compile(r"discovery: another discovery is running on this folder; not started"), "WARN",
     "discovery: another discovery was running"),
)
DOWNLOAD_PENDING = "some videos still pending or unresolved"
DOWNLOAD = (    # nightly.sh's meaning() of download.py's exit code
    (re.compile(r"finished"), "OK"),
    (re.compile(DOWNLOAD_PENDING), "OK"),
    (re.compile(r"bot check; cooling down"), "WARN"),
    (re.compile(r"another job holds the lock; not started"), "WARN"),
    (re.compile(r"cooling down after the last YouTube job; not started"), "WARN"),
    (re.compile(r"FAILED: a folder is missing"), "FAIL"),
    (re.compile(r"FAILED: low disk"), "FAIL"),
    (re.compile(r"interrupted"), "FAIL"),
    (re.compile(r"FAILED \(exit \d+\)"), "FAIL"),
)
BATCH = (
    (re.compile(r"finished \(see the unresolved line in run_all\.log\)"), "OK"),
    # which videos, and how bad it is, is the Transcription line's to say
    (re.compile(r"ended with some videos not finished \(see the unresolved line in run_all\.log\)"), "WARN"),
    (re.compile(r"FAILED \(exit \d+\)"), "FAIL"),
)
COPY = (        # assembly_fetch.py's result line
    (re.compile(r"ok, \d+ clips from \d{4} on; small files new or changed: \d+; sound copied: \d+ \(\d+\.\d h\);"
                r" left for later: \d+; no sound yet: \d+; too short: \d+"), "OK"),
    (re.compile(r"another copy is running; not started"), "WARN"),
    (re.compile(r"FAILED: .+"), "FAIL"),
)
# An earlier batch still held the lock. It looks for new videos before each one it starts, so it takes
# tonight's too. What counts is how THAT batch ends: its line comes after this one.
DOWNLOAD_SHARED = "download: another job holds the lock; not started"
BATCH_SHARED = "batch: already running; not started"
BATCH_STOPPED, BATCH_DONE = "stopped (STOP file)", "all done"     # run_all.py's own last line in run_all.log
OTHER_DISCOVERY = "discovery: another discovery is running on this folder; not started"
START, STEPS, DUP = ("nightly start", "nightly: steps started",
                     "nightly: another nightly run is in discovery; this one stops (nothing started)")


def classify(text, table):
    for pat, status in table:
        if pat.fullmatch(text):
            return status
    return None


def stopped_early(r, log, zone, end) -> bool:
    """run_all.py exits 0 both when its queue is empty ("all done") and when a STOP file ended it:
    did the last batch to end from this run's start to `end`, when it logged its own end, end on a STOP file?"""
    try:
        lines = read_text(log).splitlines() if log else []
    except (OSError, UnicodeDecodeError):
        return False                              # the batch log is the Transcription job's to report
    ends = [m.groups() for m in map(LOG_LINE.match, lines)
            if m and m.group(2).rstrip() in (BATCH_STOPPED, BATCH_DONE)]
    ends = [msg.rstrip() for t, msg in r.series("batch log", ends, zone) if r.last <= t <= end]
    return bool(ends) and ends[-1] == BATCH_STOPPED


# What a start that found the lock held, or a cooldown, adds to a log that is not its own.
SECOND_START = ("another batch is already running", "not starting: ")


def last_line(r, step, log, zone) -> dt.datetime | None:
    """When the step that is running last wrote. The file's time will not do: every nightly start while it
    runs adds a second start's line. It counts only for a log with no dated line."""
    label = f"{step} log"
    t = r.stamp(label, log) if log else None
    try:
        lines = [m.groups() for m in map(LOG_LINE.match, read_text(log).splitlines()) if m] if t else []
    except (OSError, UnicodeDecodeError):
        return t
    rows = r.series(label, [x for x in lines if not x[1].startswith(SECOND_START)], zone)
    return rows[-1][0] if rows else None if lines else t


def our_download(lock) -> dict | None:
    """What the Senate downloader wrote in the YouTube lock file (youtube_lock.py), if it holds it now.
    Any job on the same login takes this lock: one held by another says nothing of ours."""
    d = read_json(lock) if lock_held(lock) else None
    return d if isinstance(d, dict) and d.get("job") == "senate-download" else None


def nightly_run(r, rows, i, job, now, zone, over=()) -> tuple[int | None, dict]:
    """One run of nightly.sh, from its start at rows[i]: what went wrong goes on r. Returns how many new videos
    it found (None: not known) and its steps' end lines. over: the steps that cannot still be running."""
    r.last, _, run = rows[i]
    ids = [x for _, _, x in rows[i + 1:]]
    own = [m for _, m, _ in rows[i + 1:]]        # steps 2 and 3 may log after a later start
    found, discovered, dl_expected, started, failed_line = None, False, True, False, False
    for m, line_run in zip(own, ids):
        if m.startswith("FAIL"):
            failed_line = True
            r.flag("FAIL", scrub(m[4:].strip().split(";")[0]) or "a FAIL line")
        elif m.startswith("discovery:"):
            discovered = True
            hit = next(((p.fullmatch(m), s, n) for p, s, n in DISCOVERY if p.fullmatch(m)), None)
            if hit is None:
                r.flag("FAIL", "discovery line not understood (cut short?): found unknown")
                continue
            mm, status, note = hit
            if "new" in mm.groupdict():
                new = mm.group("new")
                found = (found or 0) + sum(int(x) for x in re.findall(r"\d{4}: (\d+)", new))
            if "bot check" in m:
                dl_expected = False
            r.flag(status, note)
        elif m.startswith("senators: FAILED"):
            r.flag("WARN", f"list of senators not renewed, new names may be missing: {scrub(m[17:].strip())}")
        elif m.startswith("dictionary: FAILED"):
            r.flag("FAIL", "dictionary step failed")
        elif m == STEPS and line_run == run:
            started = True
    # Empty is not done: the run must prove it got through its steps and its discovery.
    if not started and not failed_line:
        r.flag("FAIL", f"started {ny(r.last)} but never logged 'steps started' (hung or killed)")
    elif started and not discovered:
        r.flag("FAIL", "no discovery result in the log (found unknown)")
    copy = next((m[len("assembly copy:"):].strip() for m in own if m.startswith("assembly copy:")), None)
    status = classify(copy, COPY) if copy else None
    if copy and status is None:
        r.flag("FAIL", "assembly copy: result line not understood (cut short?)")
    elif copy and status != "OK":
        r.flag(status, f"assembly copy: {scrub(copy.split(';')[0])}")
    elif copy:
        left = int(re.search(r"left for later: (\d+)", copy)[1])
        if left:
            r.notes.append(f"Assembly clips waiting for a later night {left}")
    elif job.get("assembly_copy") and started:
        r.flag("FAIL", "no Assembly copy result in the log")
    ends, at_end, shared = {}, {}, {}
    # Which end lines are tonight's: those with tonight's run id. In a log from before run ids, by place:
    # nightly.sh starts the download when discovery is over, and the batch when the Assembly copy is too, so
    # an end line before that is an earlier run's step ending late, and tonight's may be dead.
    begin = {"download": ("discovery:",), "batch": ("discovery:", "assembly copy:")}
    for step, table in (("download", DOWNLOAD), ("batch", BATCH)):
        at = [n for n, m in enumerate(own) if m.startswith(f"{step}:")]
        began = max([n for n, m in enumerate(own) if m.startswith(begin[step])], default=-1)
        mine = [n for n in at if (ids[n] == run if run else n > began)]
        for n in at:                                          # a bad end is told, whichever run it was
            status, whose = classify(own[n][len(step) + 1:].strip(), table), "" if n in mine else "an earlier run's "
            if own[n] == BATCH_SHARED:
                continue
            if status is None:
                r.flag("FAIL", f"{whose}{step} end line not understood (cut short?)")
            elif status != "OK":
                r.flag(status, f"{whose}{own[n]}")
        skips = [n for n in mine if own[n] == BATCH_SHARED]
        shared[step] = bool(skips)
        if skips:                                             # two launches can both find it running
            r.notes.append("an earlier batch was still running at the start")
            mine = [n for n in at if n > skips[-1]]           # none left: still running, or gone (below)
        if mine:
            ends[step], at_end[step] = own[mine[-1]], rows[i + 1 + mine[-1]][0]
    if classify(ends.get("batch", "")[6:].strip(), BATCH) == "OK" and stopped_early(r, job.get("batch_log"), zone, at_end["batch"]):
        r.flag("WARN", "batch: stopped early by a STOP file; videos may be left for the next run")
    for step, expected in (("download", dl_expected), ("batch", True)):
        lock = job.get(f"{step}_lock")
        if started and expected and step not in ends and step in over:
            r.flag("FAIL", f"{step} logged no end line (killed?)")
        elif started and expected and step not in ends:
            if step == "download" and lock and lock_held(lock) and not our_download(lock):
                r.flag("FAIL", "download not running (another job holds its lock) and logged no end line")
                continue
            sign = last_line(r, step, job.get(f"{step}_log"), zone) or r.last
            if not shared.get(step):                          # tonight's own: its start is a sign of life too
                sign = max(sign, r.last)
            if alive(r, step, lock, sign, now, quiet_of(job)):
                r.steps.append((step, sign, step == "batch" and bool(lock)))
        elif ends.get(step) == DOWNLOAD_SHARED and lock and (held := our_download(lock)):
            sign = last_line(r, step, job.get(f"{step}_log"), zone)      # an earlier night's: is it getting anywhere?
            began = held.get("started")
            if not sign and isinstance(began, int) and 0 < began <= now.timestamp():
                sign = dt.datetime.fromtimestamp(began, UTC)             # it logged nothing of its own
            if sign:
                r.steps.append((step, sign, False))
    if r.steps:
        r.running = True
        r.activity = max(t for _, t, _ in r.steps)
        r.notes.append(f"{' and '.join(n for n, _, _ in r.steps)} still running")
    return found, ends


def senate_nightly(job, now, zone, start) -> Result:
    """nightly.log: '<YYYY-MM-DD HH:MM:SS> <message>' lines (nightly.sh and discover.py)."""
    r = Result(now, start)
    try:
        lines = [l for l in read_text(job["path"]).splitlines() if DATED.match(l)]
    except (OSError, UnicodeDecodeError):
        return r
    items = []
    for l in lines:
        m = LOG_LINE.match(l)
        items.append((m.group(1), m.group(2).rstrip()) if m else (None, l))
    rows = r.series("nightly log", items, zone)
    rows = [(t, RUN_ID.sub("", msg), (RUN_ID.search(msg) or [None, None])[1]) for t, msg in rows]
    # A launch that stopped at once because another run was in discovery is not a run, and it
    # does not split the real run's block (it can land in the middle of that run's discovery).
    starts = [i for i, (_, msg, _) in enumerate(rows) if msg == START]
    # Its start is the one with the same run id; in a log from before run ids, the last one before it.
    dup = set()
    for n, (_, msg, x) in enumerate(rows):
        if msg == DUP:
            dup.update([i for i in starts if i < n and (not x or rows[i][2] == x)][-1:])
    # Its own discovery line goes with it: discover.py says so only in a launch that then stops.
    rows = [row for n, row in enumerate(rows) if n not in dup and row[1] != DUP
            and not (dup and row[1] == OTHER_DISCOVERY)]
    starts = [i for i, (_, msg, _) in enumerate(rows) if msg == START]
    if not starts:
        return r
    found, ends = nightly_run(r, rows, starts[-1], job, now, zone)
    # A second look starts the job again the same night: what went wrong in the run before it is told too,
    # and what it found counts.
    night = [i for i in starts if rows[i][0] >= start]
    for i, nxt, after in zip(night, night[1:], night[2:] + [len(rows)]):
        first = Result(now, start)
        late = [row for row in rows[nxt:] if row[2] and row[2] == rows[i][2]]      # its steps that ended after
        # The next run started the same step and did not find its lock held: this run's was over by then.
        said = [m for n, (_, m, x) in enumerate(rows) if nxt <= n < after or n >= after and x and x == rows[nxt][2]]
        tried = STEPS in said
        over = ["batch"] if tried and BATCH_SHARED not in said else []
        if tried and DOWNLOAD_SHARED not in said and not any("bot check" in m or "cooling down" in m for m in said):
            over.append("download")
        n, _ = nightly_run(first, rows[:nxt] + late, i, job, now, zone, over)
        first.close()
        if first.status != "OK":
            r.flag(first.status, f"the {rows[i][0].astimezone(NY):%H:%M} run: {'; '.join(first.notes)}")
        found = None if n is None or found is None else found + n
    if found is not None:
        r.counts["found"] = found                 # no whole discovery line: found is unknown, not 0
    since = rows[night[0]][0] if night else r.last
    root = job.get("audio_root")
    if root:
        downloaded = waiting = retry = stuck = 0
        years = audio_years(root, job.get("mount_point"))
        if years is None:
            r.flag("FAIL", NOT_MOUNTED)
            return r
        for y, names in years.items():
            d = os.path.join(root, y)
            for f in names:
                if f.endswith(AUDIO_EXT) and nonempty_file(os.path.join(d, f)):
                    t = r.stamp("audio", os.path.join(d, f))
                    if t is not None and t >= since:
                        downloaded += 1
            have = ids_in(os.path.join(d, "done.txt"), "done") | skipped_for_good(os.path.join(d, "skip.txt"))
            left = ids_in(os.path.join(d, "urls.txt")) - have
            person = ids_in(os.path.join(d, "unresolved.txt"), "skip")
            waiting += len(left)
            retry += len(left - person)
            stuck += len(person)
        r.counts["downloaded"] = downloaded
        r.counts["still waiting"] = waiting
        if retry and not downloaded and ends.get("download", "").endswith(DOWNLOAD_PENDING):
            r.flag("WARN", "no download worked tonight, will retry")
        if stuck:
            r.flag("WARN", f"needs a person {stuck}")
    return r


RUN_RESULTS = ("ok", "failed", "toobig", "unsent")      # run_all.py's record() results
UNRESOLVED_LISTS = ("failed", "retrying", "over_max_hours", "too_big", "unsent", "no_audio", "no_info", "sound_replaced", "steps_failed",
                    "unreadable_roots")


def audio_batch(job, now, zone, start) -> Result:
    """run_all.py's out/: unresolved.json (written at the end of every batch) and runs.jsonl."""
    r = Result(now, start)
    out = job["path"]
    upath = os.path.join(out, "unresolved.json")
    u = read_json(upath)
    if not isinstance(u, dict):
        return r
    r.last = r.when("unresolved.json", u.get("at"), zone, near=mtime(upath))
    if r.last is None:
        return r
    if any(not isinstance(u.get(k, []), list) for k in UNRESOLVED_LISTS):
        r.last = None
        r.bad("unresolved.json", "record(s) not understood (a list field is not a list)")
        return r
    log_t = last_line(r, "batch", job.get("batch_log"), zone)
    if log_t and log_t > r.last + dt.timedelta(minutes=1):
        r.last = log_t                            # the log moved on after the last finish
        if alive(r, "batch", job.get("batch_lock"), log_t, now, quiet_of(job)):
            r.running, r.activity = True, log_t
            r.steps = [("batch", log_t, bool(job.get("batch_lock")))]
            if job.get("batch_lock"):
                r.last = now                      # its lock proves it runs now; how long it is quiet is judged below
            r.notes.append("still running")
    done, failed, by = 0, [], {}
    items, unreadable = [], 0
    try:
        text = read_text(os.path.join(out, "runs.jsonl"))
    except FileNotFoundError:
        text = ""                                 # no video finished yet: counts are zero
    except (OSError, UnicodeDecodeError):
        text = None
        r.flag("FAIL", "runs.jsonl could not be read (counts unknown)")
    for l in (text or "").splitlines():
        if not l.strip():
            continue
        try:
            row = json.loads(l)
        except ValueError:
            row = None
        if isinstance(row, dict):
            items.append((row.get("at"), row))
        else:
            unreadable += 1                       # count the good rows, report the bad
    if unreadable:
        r.flag("FAIL", f"{unreadable} unreadable runs.jsonl row(s)")
    for at, row in r.series("runs.jsonl", items, zone):
        if at < start:
            continue
        vid, res = row.get("id"), row.get("result")
        if not isinstance(vid, str) or not VID.fullmatch(vid):
            r.bad("runs.jsonl", "row(s) with no readable id")
            continue
        if res not in RUN_RESULTS:
            r.bad("runs.jsonl", "row(s) with an unknown result")
            continue
        if res == "ok":
            done += 1
            meta = read_json(os.path.join(out, f"{vid}.meta.json"))
            meta = meta if isinstance(meta, dict) else {}
            kind = row.get("kind")                    # the data key's word; an older row has a number
            kind = meta.get("kind") or QUEUE_KIND.get(kind, kind if isinstance(kind, str) else None)
            key = f"{plain(meta.get('chamber') or row.get('chamber'), 'chamber unknown')} {plain(kind, 'kind unknown')}"
            by[key] = by.get(key, 0) + 1
        elif res == "failed":
            failed.append(vid)
    r.counts["transcribed"] = done
    r.breakdown["transcribed"] = ", ".join(f"{k} {v}" for k, v in sorted(by.items()))
    r.counts["failed"] = len(failed)
    r.counts["capped"] = len(u.get("over_max_hours") or []) + len(u.get("too_big") or [])
    gave_up = [x.get("id") if isinstance(x, dict) else x for x in u.get("failed") or []]
    r.counts["unsent"] = len(u.get("unsent") or [])
    again = [v for v in failed if v not in gave_up]
    if again:
        r.flag("WARN", f"{len(again)} failed, will retry")
    earlier = [x for x in u.get("retrying") or [] if (x.get("id") if isinstance(x, dict) else x) not in failed]
    if earlier:
        r.flag("WARN", f"{len(earlier)} failed on an earlier night, will retry")
    if gave_up:
        r.flag("FAIL", f"{len(gave_up)} failed every try")
    if r.counts["unsent"]:
        r.flag("WARN", "results not yet sent to the main machine")
    if u.get("unreadable_roots"):
        r.flag("FAIL", f"{len(u['unreadable_roots'])} folder(s) unreadable")
    if u.get("no_audio"):
        r.flag("WARN", f"{len(u['no_audio'])} with no audio file")
    if u.get("no_info"):
        r.flag("WARN", f"{len(u['no_info'])} with no .info.json")
    if u.get("sound_replaced"):
        r.flag("WARN", f"{len(u['sound_replaced'])} finished with a sound file that was replaced since: needs a person")
    if u.get("steps_failed"):
        r.flag("WARN", f"{len(u['steps_failed'])} guest-name or dictionary step(s) failed, will retry")
    root = job.get("audio_root")
    if root:
        skip = {x for x in gave_up if isinstance(x, str)} | {x for x in u.get("too_big") or [] if isinstance(x, str)} | {
            x.get("id") for x in u.get("over_max_hours") or [] if isinstance(x, dict)}
        waiting = 0
        years = audio_years(root, job.get("mount_point"))
        if years is None:
            r.flag("FAIL", NOT_MOUNTED)
            return r
        for y, names in years.items():
            for f in names:
                vid, ext = os.path.splitext(f)
                if ext in AUDIO_EXT and vid not in skip and not os.path.exists(os.path.join(out, "done", vid)):
                    waiting += 1
        r.counts["still waiting"] = waiting
    return r


ARCHIVE_LINE = re.compile(r"(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)")
ARCHIVE_SAVED = re.compile(r"ok c\d+ (\w+) ")
ARCHIVE_FAILED = re.compile(r"FAIL c\d+ ")
# How a run ends in archive.log. A "runner:" or "scheduler:" line also means the program itself is gone.
ARCHIVE_END = re.compile(r"all done|finished with errors|stopped \(|BLOCKED|LOW DISK|SHARE NOT RESPONDING|STALLED|"
                         r"runner:|scheduler:")


def archive_running(job, r, now, zone, start) -> bool:
    """A backlog run takes days and writes last-run.json only when it ends. With the job's "run_log"
    (STATE_DIR/archive.log), a run that began after that record, has no end line, wrote its log within
    quiet_minutes AND saved a clip in the window is running. The saved clip is required: a run that hangs
    and restarts all night also keeps its log fresh. False leaves the missing-run alarm to fire."""
    try:
        text = read_text(job["run_log"])
    except (OSError, UnicodeDecodeError):
        r.flag("FAIL", "run_log could not be read")
        return False
    began = ended = last = None
    saved, failed = {}, 0
    for line in text.splitlines():
        m = ARCHIVE_LINE.match(line)
        t = m and parse_time(m[1], zone, after=last)
        if not t or t > now:                     # the run may log a line while this report is being made
            continue
        last, what = t, m[2]
        if what.startswith("start views="):
            began, ended = t, None
        elif ARCHIVE_END.match(what):
            ended = t
        elif t >= start:
            ok = ARCHIVE_SAVED.match(what)
            if ok:
                saved[ok[1]] = saved.get(ok[1], 0) + 1
            elif ARCHIVE_FAILED.match(what):
                failed += 1
    if not began or ended or began < r.last:
        return False
    if not alive(r, "the run", None, last, now, quiet_of(job)):
        return False
    if not saved:
        r.flag("FAIL", "a run is going but has saved nothing in the window")
        return False
    r.last = r.activity = last
    r.running = True
    r.counts.update(downloaded=sum(saved.values()), failed=failed)
    r.breakdown["downloaded"] = ", ".join(f"{k} {n}" for k, n in sorted(saved.items()))
    r.notes.append(f"still running since {ny(began)}")
    if failed:
        r.flag("FAIL" if failed > sum(saved.values()) else "WARN", f"{failed} clips failed so far")
    return True


def granicus_archive(job, now, zone, start) -> Result:
    """The Assembly archive's STATE_DIR/last-run.json: finished (UTC), result, views, failed_clips. When
    that is older than the window, a long run still going is judged by its log (archive_running)."""
    r = Result(now, start)
    d = read_json(job["path"])
    if not isinstance(d, dict):
        return r
    r.last = r.when("archive record", d.get("finished"), zone)
    if r.last is None:
        return r
    if job.get("run_log") and r.last < start and archive_running(job, r, now, zone, start):
        return r
    views = d.get("views")

    def count(v, k):
        n = v.get(k) if isinstance(v, dict) else None
        if isinstance(n, bool) or not isinstance(n, int) or n < 0:
            raise ValueError(k)
        return n

    try:                                          # missing stats prove nothing: never "OK 0"
        if not isinstance(views, dict) or not views:
            raise ValueError("views")
        found = sum(count(v, "listed") for v in views.values())
        saved = sum(count(v, "saved") for v in views.values())
        failed = sum(count(v, "failed") for v in views.values())
    except ValueError:
        r.flag("FAIL", "record unreadable: no views, or a view without its listed/saved/failed counts")
        return r
    r.counts.update(found=found, downloaded=saved, failed=failed)
    r.breakdown["downloaded"] = ", ".join(f"{VIEW_KIND.get(k, 'view ' + plain(k, '?'))} {count(v, 'saved')}"
                                          for k, v in views.items() if count(v, "saved"))
    if d.get("result") != "done":                # "done" is the one success value
        r.flag("FAIL", plain(d.get("result")))
    elif failed:
        r.flag("FAIL", f"{failed} clips failed")
    return r


def red_from(job, start) -> dt.datetime:
    """A job last seen before this is a FAILURE: `red_after_missed` runs of its schedule missed (default 1,
    so any missed run). Between this and `start` it is a WARNING."""
    extra = int(job.get("red_after_missed", 1)) - 1
    kind, val = parse_schedule(job["schedule"])
    if kind == "every":
        return start - extra * val
    return (start.astimezone(NY) - dt.timedelta(days=extra)).astimezone(UTC)     # whole New York days


MEDIA_KINDS = {"mt": "machine transcripts", "cap": "Assembly captions"}
MEDIA_GOOD = ("published", "unchanged")
MEDIA_BAD = ("github", "failed", "refused")            # scripts/publish-media-data.js


def media_publish(job, now, zone, start) -> Result:
    """scripts/publish-media-data.js's status.json: {"started", "finished", "kinds": {"mt": {"result",
    "note", "tag", "at", "last_ok"}, "cap": {...}}}. Each kind is judged by its last good night (published,
    or nothing new): a night that failed is a WARNING until red_after_missed of them are missed.
    "refused" needs a person (a big shrink, a secret, a failed check), so it is a FAILURE at once."""
    r = Result(now, start)
    label = "publish status"
    d = read_json(job["path"])
    if not isinstance(d, dict):
        return r
    if not isinstance(d.get("kinds"), dict) or not all(isinstance(v, dict) for v in d["kinds"].values()):
        r.bad(label, "record(s) not understood")
        return r
    started = r.when(label, d.get("started"), zone)
    finished = r.when(label, d["finished"], zone) if d.get("finished") is not None else None
    if r.problems:
        return r
    r.last = max(t for t in (started, finished) if t)
    if not finished or started > finished:
        sign = r.stamp(label, job["path"]) or started
        if not alive(r, "publishing", None, sign, now, quiet_of(job)):
            return r
        r.running, r.activity = True, sign
        r.notes.append("still running")
    red = red_from(job, start)
    for kind, name in MEDIA_KINDS.items():
        k = d["kinds"].get(kind)
        if k is None:
            r.flag("FAIL", f"{name}: never published by this job")
            continue
        res, note = k.get("result"), scrub(k["note"]) if isinstance(k.get("note"), str) else "no reason given"
        if res in MEDIA_GOOD:
            tag = plain(k.get("tag"), "no release named")
            r.notes.append(f"{name} {tag}" if res == "published" else f"{name} nothing new since {tag}")
        elif res in MEDIA_BAD:
            r.flag("FAIL" if res == "refused" else "WARN", f"{name} {'GitHub trouble' if res == 'github' else res}: {note}")
        else:
            r.bad(label, "result(s) not understood")
            continue
        ok = r.when(label, k.get("last_ok"), zone) if k.get("last_ok") is not None else None
        if ok is None or ok < red:
            r.flag("FAIL", f"{name}: last good night {ny(ok)}" if ok else f"{name}: no good night yet")
        elif ok < start and res in MEDIA_GOOD and r.last >= start and not r.running:
            r.flag("WARN", f"{name}: not part of the last run")
    return r


RECORD_RESULTS = {"ok": "OK", "done": "OK", "warn": "WARN"}


def record(job, now, zone, start) -> Result:
    """The generic status record, for jobs with no record of their own (WS7 export, MCP import):
    {"started": ISO, "finished": ISO, "result": "ok"|"warn"|other, "exit": int, "counts": {...},
     "note": "..."}. A naive time is in clock_zone."""
    r = Result(now, start)
    d = read_json(job["path"])
    if not isinstance(d, dict):
        return r
    label = "status record"
    finished = r.when(label, d["finished"], zone) if d.get("finished") is not None else None
    started = r.when(label, d["started"], zone) if d.get("started") is not None else None
    if r.problems:
        return r
    r.last = finished
    exit_code = d.get("exit")
    if exit_code is not None and (isinstance(exit_code, bool) or not isinstance(exit_code, int)):
        r.bad(label, "exit code(s) not a number")
        exit_code = None
    counts = d.get("counts")
    if counts is not None and not isinstance(counts, dict):
        r.bad(label, "counts not understood")
        counts = None
    for k, v in (counts or {}).items():
        if k in COUNT_FIELDS and isinstance(v, int) and not isinstance(v, bool) and v >= 0:
            r.counts[k] = v
        else:
            r.bad(label, "count(s) not understood")
    if started and (not r.last or started > r.last):
        r.last = started
        sign = r.stamp(label, job["path"]) or started
        if alive(r, "the job", job.get("lock"), sign, now, quiet_of(job)):
            r.running, r.activity = True, sign
            r.notes.append("still running")
        else:
            return r
    if not r.running:
        res = d.get("result")
        status = RECORD_RESULTS.get(res) if isinstance(res, str) else None
        if status is not None and exit_code:          # "ok" with a nonzero exit is not evidence
            status = None
        if status == "WARN":
            r.flag("WARN")
        elif status is None:
            r.flag("FAIL", f"result {plain(res)}" + (f" (exit {exit_code})" if exit_code else ""))
    if d.get("note"):
        r.notes.append(scrub(d["note"]))
    return r


ADAPTERS = {"senate-nightly": senate_nightly, "audio-batch": audio_batch,
            "granicus-archive": granicus_archive, "media-publish": media_publish, "record": record}
RECORD_LABEL = {"senate-nightly": "nightly log", "audio-batch": "unresolved.json",
                "granicus-archive": "archive record", "media-publish": "publish status", "record": "status record"}


LONG_STEP = dt.timedelta(hours=24)     # no video takes the batch this long (shared_state.py: CLAIM_HOURS)


# --- the checks ----------------------------------------------------------------------------------
def check_job(job, now, zone) -> tuple[str, str]:
    sched = parse_schedule(job["schedule"])
    grace = dt.timedelta(minutes=float(job.get("grace_minutes", 15)))
    early = dt.timedelta(minutes=float(job.get("early_minutes", 60)))
    stall = dt.timedelta(hours=float(job.get("stall_hours", 6)))
    start, due_text = window_start(sched, now, grace, early)
    r = ADAPTERS[job["type"]](job, now, zone, start)
    r.close()
    if r.last is None:
        r.flag("FAIL", f"no run record ({RECORD_LABEL[job['type']]})")
    elif r.last > now:
        r.flag("FAIL", f"run record dated in the future ({ny(r.last)}): the clock or the record is wrong")
    elif r.last < start:                          # tonight's start is required, running or not
        old = r.text()                            # the counts are the last run's, not tonight's
        late = "FAIL" if r.last < red_from(job, start) or r.status == "FAIL" else "WARN"
        return late, f"did not run: expected after {due_text}, last run {ny(r.last)}; last run's counts: {old}"
    elif r.running:
        for step, sign, held in r.steps or [("the job", r.activity or r.last, False)]:
            if held and stall < now - sign <= LONG_STEP:
                r.flag("WARN", f"on one video since {ny(sign)} (the batch holds its lock)")
            elif now - sign > stall:
                r.flag("FAIL", f"{step} stalled: nothing written since {ny(sign)}")
    return r.status, r.text()


def free_gb(path, seconds=30):
    """Free space from df (Python's own reading can wrap on a large network share). None if the
    path is missing or does not answer."""
    try:
        p = subprocess.run(["df", "-Pk", path], capture_output=True, text=True, timeout=seconds)
    except (subprocess.TimeoutExpired, OSError):
        return None
    if p.returncode != 0:
        return None
    try:
        return int(p.stdout.strip().splitlines()[-1].split()[3]) * 1024 / 1e9
    except (IndexError, ValueError):
        return None


def is_mount(path) -> bool:
    """A mounted volume's root: its device differs from its parent's (os.path.ismount)."""
    try:
        return os.path.ismount(path)
    except OSError:
        return False


def same_device(a, b) -> bool:
    try:
        return os.stat(a).st_dev == os.stat(b).st_dev
    except OSError:
        return False


def check_disk(d) -> tuple[str, str]:
    if not d.get("name") or not d.get("path"):
        raise ConfigError("a disk needs 'name' and 'path'")
    floor = float(d.get("min_free_gb", 0))
    mp = d.get("mount_point")
    if mp:                                        # an empty mount point would report the boot disk
        ok = bounded(lambda: is_mount(mp) and same_device(mp, d["path"]), seconds=30, default=None)
        if ok is None:
            return "FAIL", f"Disk {d['name']}: the mount point did not answer"
        if not ok:
            return "FAIL", f"Disk {d['name']}: not mounted (its folder is not on the mounted volume)"
    free = free_gb(d["path"])
    if free is None:
        return "FAIL", f"Disk {d['name']}: not reachable"
    status = "FAIL" if free < floor else "OK"
    return status, f"Disk {d['name']}: {free:.0f} GB free (floor {floor:g} GB)"


def read_days(path) -> list[dt.date]:
    """One YYYY-MM-DD per line ('#' comments), or a JSON list of dates or {"date": ...}.
    An empty list is an error: it would switch the missed-day alarm off without a word."""
    text = read_text(path)
    if text.lstrip().startswith("["):
        items = [x.get("date") if isinstance(x, dict) else x for x in json.loads(text)]
        if any(not x for x in items):
            raise ValueError("an entry with no date")
    else:
        items = [l.split("#")[0].strip() for l in text.splitlines()]
    days = sorted({dt.date.fromisoformat(str(x)[:10]) for x in items if x})
    if not days:
        raise ValueError("no session days listed")
    return days


CHAMBERS = ("senate", "assembly")
KNOWN_DATE_SOURCES = ("title", "granicus")     # a date from a stated source; "upload" is a guess
DAY = re.compile(r"\d{4}-\d\d-\d\d")


def floor_transcripts(outs) -> dict:
    """{chamber: {date}} of the floor transcripts the batch finished, in every out/ folder given
    (out/<id>.meta.json, written only once every step's output is whole). A joint session counts
    for both chambers, whichever out/ holds it. The record's own fields decide, never its file
    name: its chamber, and its date only when known. A date_source in the record must be a
    stated source (the title); with none, an Assembly clip's date is the Granicus record's, and
    an older Senate record's date counts only when its official title names that day."""
    found = {c: set() for c in CHAMBERS}
    for out in outs:
        for f in glob.glob(os.path.join(glob.escape(out), "*.meta.json")):
            m = read_json(f)
            if not isinstance(m, dict) or m.get("kind") != "floor":
                continue
            raw = m.get("event_date")
            if not isinstance(raw, str) or not DAY.fullmatch(raw):
                continue
            try:
                day = dt.date.fromisoformat(raw)
            except ValueError:
                continue
            if "date_source" in m:
                if m["date_source"] not in KNOWN_DATE_SOURCES:
                    continue
            elif not assembly.is_assembly(os.path.basename(f)):
                title = m.get("title")
                if not isinstance(title, str) or titles.title_date(title) != day:
                    continue
            chamber = m.get("chamber")
            for c in (CHAMBERS if chamber == "joint" else (chamber,)):
                if c in found:
                    found[c].add(day)
    return found


def senate_floor_videos(cfg) -> set:
    """Dates of downloaded Senate videos whose title reads as a floor session (for the message)."""
    days = set()
    if cfg.get("audio_root"):
        for f in glob.glob(os.path.join(glob.escape(cfg["audio_root"]), "[0-9][0-9][0-9][0-9]", "*.info.json")):
            info = read_json(f)
            title = info.get("title") if isinstance(info, dict) else None
            day = titles.title_date(title) if isinstance(title, str) else None
            if day and titles.title_kind(title) == "floor":
                days.add(day)
    return days


def assembly_captioned_floor(cfg) -> set:
    """Dates of Assembly floor clips whose Granicus captions are usable: assembly.py's own rule
    (marked "yes" and not thin), and the caption file exists as a regular file with words in it
    (a short clip skips the thin test, so a missing or empty file must not pass). The default
    batch skips those clips, so their captions are the day's record."""
    root = cfg.get("archive_root")
    if not root:
        return set()
    days = set()
    for c in assembly.clips([root], None, "all"):
        if (c["kind_name"] == "floor" and c["caption_status"] == "yes" and nonempty_file(c["captions"])
                and assembly.caption_words(c["captions"]) > 0 and DAY.fullmatch(str(c["date"]))):
            try:
                days.add(dt.date.fromisoformat(c["date"]))
            except ValueError:
                pass
    return days


def assembly_floor_videos(cfg) -> set | None:
    """Dates with a clip folder sessions/<year>/<date>-... in the archive; None if it is not set."""
    root = cfg.get("archive_root")
    if not root:
        return None
    days = set()
    for d in glob.glob(os.path.join(glob.escape(root), "sessions", "[0-9][0-9][0-9][0-9]", "*")):
        try:
            days.add(dt.date.fromisoformat(os.path.basename(d)[:10]))
        except ValueError:
            pass
    return days


def read_acknowledged(path) -> tuple[set, list[str]]:
    """'YYYY-MM-DD senate|assembly|both reason' per line ('#' comments): days a person has
    looked at and accepted as missed. Returns ({(date, chamber)}, problems)."""
    acks, problems = set(), []
    for n, line in enumerate(read_text(path).splitlines(), 1):
        words = line.split("#")[0].split()
        if not words:
            continue
        try:
            day = dt.date.fromisoformat(words[0])
            who = words[1]
            if who not in CHAMBERS + ("both",):
                raise ValueError
        except (ValueError, IndexError):
            problems.append(f"line {n} not understood (use: YYYY-MM-DD senate|assembly|both reason)")
            continue
        for c in (CHAMBERS if who == "both" else (who,)):
            acks.add((day, c))
    return acks, problems


def check_session_days(cfg, now) -> list[tuple[str, str]]:
    """Every listed session day, per chamber, from two mornings after it: a FAILURE until the
    chamber's floor transcript exists or the day is acknowledged. Missed days never age out.
    The config's shape is checked before any check runs (check_config)."""
    chambers = [c for c in CHAMBERS if c in cfg]
    first = dt.date.fromisoformat(cfg["first_day"]) if cfg.get("first_day") else None
    lines, acks = [], set()
    if cfg.get("acknowledged") and os.path.lexists(cfg["acknowledged"]):
        try:
            acks, problems = read_acknowledged(cfg["acknowledged"])
        except (OSError, UnicodeDecodeError):
            problems = ["could not be read"]
        lines += [("FAIL", f"Session days acknowledged file: {p}") for p in problems]
    today = now.astimezone(NY).date()
    deadline = today - dt.timedelta(days=2)       # the night after a session day is the deadline
    transcripts = None
    for c in chambers:
        try:
            days = read_days(cfg[c]["days"])
        except (OSError, ValueError, TypeError, AttributeError, UnicodeDecodeError):
            lines.append(("FAIL", f"Session days: the {c} list of session days could not be read or is empty"))
            continue
        due = [d for d in days if d <= deadline and (first is None or d >= first) and (d, c) not in acks]
        if not due:
            continue
        if transcripts is None:                   # every out/: a joint session may sit in either
            transcripts = floor_transcripts(list(dict.fromkeys(cfg[x]["out"] for x in chambers)))
        done = transcripts[c] | (assembly_captioned_floor(cfg[c]) if c == "assembly" else set())
        videos = senate_floor_videos(cfg[c]) if c == "senate" else assembly_floor_videos(cfg[c])
        for d in due:
            if d in done:
                continue
            what = ("floor video saved, no transcript yet" if videos and d in videos
                    else "no floor video saved and no transcript")
            fix = "a transcript, usable captions or" if c == "assembly" else "a transcript or"
            lines.append(("FAIL", f"Session day {d.isoformat()} {c}: {what}"
                                  f" (clears with {fix} a line in the acknowledged file)"))
    return lines


# --- the config's shape, checked before anything runs ----------------------------------------------
JOB_TEXT = ("audio_root", "download_log", "batch_log", "download_lock", "batch_lock", "lock", "mount_point", "run_log")
JOB_NUMBERS = ("grace_minutes", "early_minutes", "stall_hours", "quiet_minutes", "red_after_missed")


def text_key(obj, key, where, required=False):
    v = obj.get(key)
    if v is None and not required:
        return
    if not isinstance(v, str) or not v.strip() or "\x00" in v:
        raise ConfigError(f"{where}: {key!r} must be {'a' if required else 'a non-empty'} text value")


def number_key(obj, key, where, positive=False):
    v = obj.get(key)
    if v is None:
        return
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 \
            or (positive and v == 0):
        raise ConfigError(f"{where}: {key!r} must be a {'positive' if positive else 'non-negative'} number")


def check_config(cfg) -> tuple[ZoneInfo, float]:
    """Every key's type and shape; any problem is a ConfigError (exit 2), never a traceback, a
    silent skip or a check that breaks later. Returns the clock zone and the read time limit."""
    text_key(cfg, "log", "config")
    if cfg.get("clock_zone") is not None and not isinstance(cfg["clock_zone"], str):
        raise ConfigError("'clock_zone' must be a time zone name")
    try:
        zone = ZoneInfo(cfg.get("clock_zone") or "America/New_York")
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        raise ConfigError(f"clock_zone {cfg.get('clock_zone')!r} is not a known time zone") from None
    number_key(cfg, "read_timeout_seconds", "config", positive=True)
    limit = float(cfg.get("read_timeout_seconds", 60))
    jobs = cfg.get("jobs")
    if not isinstance(jobs, list) or not jobs:
        raise ConfigError("'jobs' must be a non-empty list")
    for job in jobs:
        if not isinstance(job, dict):
            raise ConfigError("each job must be an object")
        for key in ("name", "type", "path", "schedule"):
            text_key(job, key, "a job", required=True)
        where = f"job {job['name']!r}"
        if job["type"] not in ADAPTERS:
            raise ConfigError(f"{where}: unknown type {job['type']!r} ({', '.join(ADAPTERS)})")
        parse_schedule(job["schedule"])
        for key in JOB_TEXT:
            text_key(job, key, where)
        for key in JOB_NUMBERS:
            number_key(job, key, where)
        if job.get("red_after_missed") is not None and (job["red_after_missed"] < 1 or job["red_after_missed"] % 1):
            raise ConfigError(f"{where}: 'red_after_missed' must be a whole number from 1")
    disks = cfg.get("disks")
    if disks is not None and not isinstance(disks, list):
        raise ConfigError("'disks' must be a list")
    for d in disks or []:
        if not isinstance(d, dict):
            raise ConfigError("each disk must be an object")
        text_key(d, "name", "a disk", required=True)
        text_key(d, "path", "a disk", required=True)
        text_key(d, "mount_point", f"disk {d['name']!r}")
        number_key(d, "min_free_gb", f"disk {d['name']!r}")
    if "session_days" in cfg and cfg["session_days"] is not None:
        sd = cfg["session_days"]
        if not isinstance(sd, dict):
            raise ConfigError("'session_days' must be an object")
        if "path" in sd or "lookback_days" in sd:
            raise ConfigError("session_days: give each chamber its own list ('senate': {'days': ...},"
                              " 'assembly': {'days': ...}); 'path' and 'lookback_days' are gone"
                              " (missed days no longer age out)")
        chambers = [c for c in CHAMBERS if c in sd]
        if not chambers:
            raise ConfigError("session_days needs 'senate' and/or 'assembly'")
        for c in chambers:
            if not isinstance(sd[c], dict) or not sd[c].get("days") or not sd[c].get("out"):
                raise ConfigError(f"session_days.{c} needs 'days' (its own list) and 'out' (the batch's out/)")
            for key in ("days", "out", "audio_root", "archive_root"):
                text_key(sd[c], key, f"session_days.{c}")
        text_key(sd, "acknowledged", "session_days")
        if sd.get("first_day") is not None:
            try:
                if not isinstance(sd["first_day"], str) or not DAY.fullmatch(sd["first_day"]):
                    raise ValueError
                dt.date.fromisoformat(sd["first_day"])
            except ValueError:
                raise ConfigError(f"session_days.first_day {sd['first_day']!r} is not YYYY-MM-DD") from None
    return zone, limit


def report(cfg, now) -> list[tuple[str, str]]:
    zone, limit = check_config(cfg)
    rows = []
    for job in cfg["jobs"]:
        name = job["name"]
        rows += guarded(name, lambda: [(lambda s, x: (s, f"{name}: {x}"))(*check_job(job, now, zone))], limit)
    for d in cfg.get("disks") or []:
        rows += guarded(f"Disk {d['name']}", lambda: [check_disk(d)], limit)
    if cfg.get("session_days") is not None:
        rows += guarded("Session days", lambda: check_session_days(cfg["session_days"], now), limit)
    return rows


def read_config(path, seconds=30) -> dict:
    """The config, from a regular file only, read within `seconds` (a share can hang)."""
    try:
        cfg = bounded(lambda: read_json(path), seconds=seconds, default=None)
    except Exception:                             # noqa: BLE001
        cfg = None
    if not isinstance(cfg, dict):
        raise ConfigError("the config is not a readable JSON object in a regular file")
    return cfg


def append_log(path, text, seconds) -> bool:
    """Append to the local log, a regular file only, within `seconds`. False if it failed."""
    def write():
        with open_regular(path, write=True) as f:
            f.write(text)
        return True
    try:
        return bounded(write, seconds=seconds, default=False) is True
    except Exception:                             # noqa: BLE001
        return False


def main(argv=None, out=print) -> int:
    p = argparse.ArgumentParser(description="Morning status of the night jobs (never posts).")
    p.add_argument("--config", default=os.environ.get("MORNING_STATUS_CONFIG"))
    p.add_argument("--log", help="local log to append to (default: the config's 'log')")
    a = p.parse_args(argv)
    try:
        try:
            now = datakey.now_ny().astimezone(UTC)
        except ValueError:
            raise ConfigError("PIPELINE_FAKE_NOW is not an ISO time (it is for tests only: remove it)") from None
        if not a.config:
            raise ConfigError("no config: pass --config or set MORNING_STATUS_CONFIG")
        cfg = read_config(a.config)
        rows = report(cfg, now)
    except ConfigError as e:
        out(f"FAIL Config: {e}")
        return 2
    log_path = a.log or cfg.get("log")
    limit = float(cfg.get("read_timeout_seconds", 60))
    fails = sum(s == "FAIL" for s, _ in rows)
    warns = sum(s == "WARN" for s, _ in rows)
    lines = [f"NYS capture {ny(now)} New York: {fails} failing, {warns} warning, {len(rows) - fails - warns} ok"]
    lines += [f"{s:<4} {t}" for s, t in rows]
    if log_path and not append_log(log_path, "\n".join(lines) + "\n\n", limit):
        lines.append("FAIL Log: the local log could not be written (missing folder, not a regular file,"
                     " or it did not answer)")
        fails += 1
    for line in lines:
        out(line)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
