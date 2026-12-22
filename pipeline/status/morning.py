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
    from the job's "schedule": "daily HH:MM" (New York time) or "every 30m" / "every 2h".
  * OK needs evidence. A missing, empty, unreadable, stale or future-dated record is a FAILURE
    line, never OK and never a traceback; a check that hangs past "read_timeout_seconds" is one.
  * A job that is still running but has written nothing for "stall_hours" is a FAILURE (stalled);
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
import fcntl
import glob
import json
import os
import re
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

NY = datakey.NY
UTC = dt.timezone.utc
# Count columns, in print order. "searchable" joins after #199.
COUNT_FIELDS = ("found", "downloaded", "transcribed", "imported", "failed", "capped", "still waiting", "unsent")
AUDIO_EXT = (".m4a", ".webm", ".opus", ".mp3", ".ogg", ".aac", ".wav")
QUEUE_KIND = {0: "floor", 1: "committee or hearing", 2: "event"}   # run_all.py's queue order
VIEW_KIND = {"6": "floor", "8": "hearing", "7": "event"}           # Granicus views (plan 2.1)
LOG_LINE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) (.*)$")
DATED = re.compile(r"^\d")            # a line that starts like a log time but may not parse
PATHLIKE = re.compile(r"(?<![\w.])(?:~|\.{0,2})?/[^\s;,()]+")
RANK = {"OK": 0, "WARN": 1, "FAIL": 2}
FUTURE_SLACK = dt.timedelta(minutes=5)   # a record newer than now plus this is an error, never OK


class ConfigError(Exception):
    pass


class Result:
    """One job's line: status, counts, notes. running/activity feed the stall check."""

    def __init__(self):
        self.status = "OK"
        self.counts: dict[str, int] = {}
        self.breakdown: dict[str, str] = {}
        self.notes: list[str] = []
        self.last: dt.datetime | None = None       # last start or finish, aware
        self.running = False
        self.activity: dt.datetime | None = None   # last sign of life while running

    def flag(self, status, note=None):
        if RANK[status] > RANK[self.status]:
            self.status = status
        if note and note not in self.notes:
            self.notes.append(note)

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


def parse_time(value, zone) -> dt.datetime | None:
    """ISO text (or 'YYYY-MM-DD HH:MM:SS') to an aware UTC time. A naive time is in `zone`."""
    if not value:
        return None
    try:
        t = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return (t if t.tzinfo else t.replace(tzinfo=zone)).astimezone(UTC)


def mtime(path) -> dt.datetime | None:
    try:
        return dt.datetime.fromtimestamp(os.stat(path).st_mtime, UTC)
    except OSError:
        return None


def lock_held(path) -> bool | None:
    """Whether a job holds its flock(2) lock file now (run_all.lock, the YouTube lock). A missing
    file means nobody holds it. None: the file could not be opened. The probe takes the lock for
    an instant and gives it back; flock locks are freed by the system when a job dies."""
    try:
        f = open(path, "r")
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
        if activity and now and quiet and now - activity <= quiet:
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


def scrub(text) -> str:
    """A log or record line as safe to print: any folder path becomes '(a folder)'."""
    return PATHLIKE.sub("(a folder)", str(text))


def ny(t: dt.datetime) -> str:
    return t.astimezone(NY).strftime("%Y-%m-%d %H:%M")


def read_text(path) -> str:
    with open(path) as f:
        return f.read()


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def ids_in(path, last_word=False) -> set:
    """Video ids in urls.txt (watch?v=), done.txt ("youtube <id>") or skip.txt ("<id>\\t...")."""
    out = set()
    try:
        lines = read_text(path).splitlines()
    except OSError:
        return out
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.search(r"[?&]v=([\w-]{11})", line)
        if m:
            out.add(m.group(1))
        elif last_word:
            out.add(line.split()[-1])
        else:
            out.add(line.split("\t")[0].split()[0])
    return out


KNOWN_FILES = ("urls.txt", "done.txt")


def audio_years(root) -> dict | None:
    """{year folder: its file names} under an audio root, or None when the root is missing, not
    readable, or holds no evidence: no year folder with a urls.txt, done.txt, audio file or
    .info.json (a share not mounted leaves its empty mount point, maybe an empty year folder)."""
    try:
        years = sorted(d for d in os.listdir(root) if d.isdigit() and len(d) == 4
                       and os.path.isdir(os.path.join(root, d)))
        found = {y: os.listdir(os.path.join(root, y)) for y in years}
    except OSError:
        return None
    evidence = any(f in KNOWN_FILES or f.endswith(AUDIO_EXT + (".info.json",))
                   for names in found.values() for f in names)
    return found if evidence else None


NOT_MOUNTED = "audio folder not mounted or not readable (no year folder with its files)"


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
def senate_nightly(job, now, zone, start) -> Result:
    """nightly.log: '<YYYY-MM-DD HH:MM:SS> <message>' lines (nightly.sh and discover.py)."""
    r = Result()
    try:
        lines = [l for l in read_text(job["path"]).splitlines() if DATED.match(l)]
    except (OSError, UnicodeDecodeError):
        return r
    parsed = []                                   # (time or None, message)
    for l in lines:
        m = LOG_LINE.match(l)
        parsed.append((parse_time(m.group(1), zone), m.group(2)) if m else (None, l))
    # Judge only the window: a bad line before the last good line older than the window is old
    # history and ignored; one after it could hide a newer run, so it is a FAILURE.
    old = max([n for n, (t, _) in enumerate(parsed) if t is not None and t < start], default=-1)
    bad = sum(t is None for t, _ in parsed[old + 1:])
    future = sum(t is not None and t > now + FUTURE_SLACK for t, _ in parsed[old + 1:])
    rows = [(t, msg) for t, msg in parsed if t is not None and t <= now + FUTURE_SLACK]
    if bad:
        r.flag("FAIL", f"{bad} log line(s) with an unreadable time")
    if future:
        r.flag("FAIL", f"{future} log line(s) dated in the future")
    # A launch that stopped at once because another run was in discovery is not a run, and it
    # does not split the real run's block (it can land in the middle of that run's discovery).
    DUP = "another nightly run is in discovery"
    starts = [i for i, (_, msg) in enumerate(rows) if msg.startswith("nightly start")]
    dup = set()
    for k, i in enumerate(starts):
        nxt = starts[k + 1] if k + 1 < len(starts) else len(rows)
        if any(DUP in m for _, m in rows[i + 1:nxt]):
            dup.add(i)
    rows = [row for n, row in enumerate(rows) if n not in dup and DUP not in row[1]]
    starts = [i for i, (_, msg) in enumerate(rows) if msg.startswith("nightly start")]
    if not starts:
        return r
    i, nxt = starts[-1], len(rows)
    r.last = rows[i][0]
    msgs = [m for _, m in rows[i + 1:]]          # steps 2 and 3 may log after a later start
    own = [m for _, m in rows[i + 1:nxt]]
    found, dl_expected, dl_end, batch_end, started = 0, True, None, None, False
    for m in own:
        if m.startswith("FAIL"):
            r.flag("FAIL", scrub(m[5:].split(";")[0]))
        elif m.startswith("discovery:"):
            n = re.search(r"new: (.*?); undated", m)
            if n and m.startswith(("discovery: ok", "discovery: FAIL ", "discovery: YouTube bot check while")):
                found += sum(int(x) for x in re.findall(r"\d{4}: (\d+)", n.group(1)))
            if "bot check" in m:
                r.flag("WARN", "discovery: YouTube bot check, downloads skipped")
                dl_expected = False
            elif m.startswith(("discovery: FAIL", "discovery: FAILED")):
                r.flag("FAIL", "discovery failed")
            elif "another discovery is running" in m:
                r.flag("WARN", "discovery: another discovery was running")
        elif m.startswith("dictionary: FAILED"):
            r.flag("FAIL", "dictionary step failed")
        elif m.startswith("nightly: steps started"):
            started = True
    # Empty is not done: the run must prove it got through its steps and its discovery.
    if not started and not any(m.startswith("FAIL") for m in own):
        r.flag("FAIL", f"started {ny(r.last)} but never logged 'steps started' (hung or killed)")
    elif started and not any(m.startswith("discovery:") for m in own):
        r.flag("FAIL", "no discovery result in the log (found unknown)")
    for m in msgs:
        if m.startswith("download:") and dl_end is None:
            dl_end = m
        elif m.startswith("batch:") and batch_end is None:
            batch_end = m
    if dl_end:
        if "FAILED" in dl_end or "interrupted" in dl_end:
            r.flag("FAIL", scrub(dl_end))
        elif "bot check" in dl_end or "not started" in dl_end:
            r.flag("WARN", scrub(dl_end))
    if batch_end and "FAILED" in batch_end:
        r.flag("FAIL", scrub(batch_end))
    pending = []

    def sign_of_life(log):
        return max([t for t in (mtime(log) if log else None, r.last) if t])

    for step, expected, end in (("download", dl_expected, dl_end), ("batch", True, batch_end)):
        log = job.get(f"{step}_log")
        if started and expected and not end and alive(r, step, job.get(f"{step}_lock"),
                                                      sign_of_life(log), now, quiet_of(job)):
            pending.append((step, log))
    if pending:
        r.running = True
        r.activity = max(sign_of_life(p) for _, p in pending)
        r.notes.append(f"{' and '.join(n for n, _ in pending)} still running")
    if any(m.startswith("discovery:") for m in own):
        r.counts["found"] = found                 # no discovery line: found is unknown, not 0
    root = job.get("audio_root")
    if root:
        downloaded = waiting = stuck = 0
        years = audio_years(root)
        if years is None:
            r.flag("FAIL", NOT_MOUNTED)
            return r
        for y, names in years.items():
            d = os.path.join(root, y)
            for f in names:
                if f.endswith(AUDIO_EXT) and (mtime(os.path.join(d, f)) or r.last) >= r.last:
                    downloaded += 1
            have = ids_in(os.path.join(d, "done.txt"), last_word=True) | ids_in(os.path.join(d, "skip.txt"))
            waiting += len(ids_in(os.path.join(d, "urls.txt")) - have)
            stuck += len(ids_in(os.path.join(d, "unresolved.txt")))
        r.counts["downloaded"] = downloaded
        r.counts["still waiting"] = waiting
        if stuck:
            r.flag("WARN", f"needs a person {stuck}")
    return r


def audio_batch(job, now, zone, start) -> Result:
    """run_all.py's out/: unresolved.json (written at the end of every batch) and runs.jsonl."""
    r = Result()
    out = job["path"]
    u = read_json(os.path.join(out, "unresolved.json"))
    if not isinstance(u, dict):
        return r
    r.last = parse_time(u.get("at"), zone)
    log_t = mtime(job["batch_log"]) if job.get("batch_log") else None
    if log_t and r.last and log_t > r.last + dt.timedelta(minutes=1):
        r.last = log_t                            # the log moved on after the last finish
        if alive(r, "batch", job.get("batch_lock"), log_t, now, quiet_of(job)):
            r.running, r.activity = True, log_t
            r.notes.append("still running")
    done, failed, toobig, unsent, by = 0, 0, 0, 0, {}
    rows, unreadable = [], 0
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
            rows.append(row)
        else:
            unreadable += 1                       # count the good rows, report the bad
    if unreadable:
        r.flag("FAIL", f"{unreadable} unreadable runs.jsonl row(s)")
    future = 0
    for row in rows:
        at = parse_time(row.get("at"), zone)
        if not at or at < start:
            continue
        if at > now + FUTURE_SLACK:
            future += 1
            continue
        res = row.get("result")
        if res == "ok":
            done += 1
            meta = read_json(os.path.join(out, f"{row.get('id')}.meta.json")) or {}
            kind = meta.get("kind") or QUEUE_KIND.get(row.get("kind"), str(row.get("kind")))
            key = f"{meta.get('chamber') or row.get('chamber')} {kind}"
            by[key] = by.get(key, 0) + 1
        elif res == "failed":
            failed += 1
        elif res == "toobig":
            toobig += 1
        elif res == "unsent":
            unsent += 1
    r.counts["transcribed"] = done
    r.breakdown["transcribed"] = ", ".join(f"{k} {v}" for k, v in sorted(by.items()))
    r.counts["failed"] = failed
    capped = len(u.get("over_max_hours") or []) + len(u.get("too_big") or [])
    r.counts["capped"] = capped
    gave_up = {x.get("id") if isinstance(x, dict) else x for x in u.get("failed") or []}
    r.counts["unsent"] = len(u.get("unsent") or [])
    if future:
        r.flag("FAIL", f"{future} runs.jsonl row(s) dated in the future")
    if failed:
        r.flag("WARN", f"{failed} failed, will retry")
    if gave_up:
        r.flag("FAIL", f"{len(gave_up)} failed every try")
    if r.counts["unsent"]:
        r.flag("WARN", "results not yet sent to the main machine")
    if u.get("unreadable_roots"):
        r.flag("FAIL", f"{len(u['unreadable_roots'])} folder(s) unreadable")
    if u.get("no_audio"):
        r.flag("WARN", f"{len(u['no_audio'])} with no audio file")
    root = job.get("audio_root")
    if root:
        skip = gave_up | set(u.get("too_big") or []) | {x.get("id") for x in u.get("over_max_hours") or []
                                                         if isinstance(x, dict)}
        waiting = 0
        years = audio_years(root)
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


def granicus_archive(job, now, zone, start) -> Result:
    """The Assembly archive's STATE_DIR/last-run.json: finished (UTC), result, views, failed_clips."""
    r = Result()
    d = read_json(job["path"])
    if not isinstance(d, dict):
        return r
    r.last = parse_time(d.get("finished"), zone)
    views = d.get("views")

    def count(v, k):
        n = v.get(k) if isinstance(v, dict) else None
        if isinstance(n, bool) or not isinstance(n, int):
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
    r.breakdown["downloaded"] = ", ".join(f"{VIEW_KIND.get(k, 'view ' + k)} {count(v, 'saved')}"
                                          for k, v in views.items() if count(v, "saved"))
    if d.get("result") != "done":
        r.flag("FAIL", str(d.get("result") or "no result"))
    elif failed:
        r.flag("FAIL", f"{failed} clips failed")
    return r


def record(job, now, zone, start) -> Result:
    """The generic status record, for jobs with no record of their own (WS7 export, MCP import):
    {"started": ISO, "finished": ISO, "result": "ok"|"warn"|other, "exit": int, "counts": {...},
     "note": "..."}. A naive time is in clock_zone."""
    r = Result()
    d = read_json(job["path"])
    if not isinstance(d, dict):
        return r
    r.last = parse_time(d.get("finished"), zone)
    started = parse_time(d.get("started"), zone)
    if started and (not r.last or started > r.last):
        r.last = started
        if alive(r, "the job", job.get("lock"), mtime(job["path"]) or started, now, quiet_of(job)):
            r.running, r.activity = True, mtime(job["path"]) or started
            r.notes.append("still running")
        else:
            return r
    for k, v in (d.get("counts") or {}).items():
        if k in COUNT_FIELDS and isinstance(v, int):
            r.counts[k] = v
    if not r.running:
        res = str(d.get("result") or "")
        if res in ("ok", "done"):
            pass
        elif res == "warn":
            r.flag("WARN")
        else:
            r.flag("FAIL", f"{res or 'no result'}" + (f" (exit {d['exit']})" if d.get("exit") else ""))
    if d.get("note"):
        r.notes.append(scrub(d["note"])[:200])
    return r


ADAPTERS = {"senate-nightly": senate_nightly, "audio-batch": audio_batch,
            "granicus-archive": granicus_archive, "record": record}


# --- the checks ----------------------------------------------------------------------------------
def check_job(job, now, zone) -> tuple[str, str]:
    for key in ("name", "type", "path", "schedule"):
        if not job.get(key):
            raise ConfigError(f"a job needs {key!r}")
    if job["type"] not in ADAPTERS:
        raise ConfigError(f"job {job['name']!r}: unknown type {job['type']!r} ({', '.join(ADAPTERS)})")
    sched = parse_schedule(job["schedule"])
    grace = dt.timedelta(minutes=float(job.get("grace_minutes", 15)))
    early = dt.timedelta(minutes=float(job.get("early_minutes", 60)))
    stall = dt.timedelta(hours=float(job.get("stall_hours", 6)))
    start, due_text = window_start(sched, now, grace, early)
    r = ADAPTERS[job["type"]](job, now, zone, start)
    if r.last is None:
        r.flag("FAIL", f"no run record ({os.path.basename(job['path'].rstrip('/'))})")
    elif r.last > now + FUTURE_SLACK:
        r.flag("FAIL", f"run record dated in the future ({ny(r.last)}): the clock or the record is wrong")
    elif r.running and now - (r.activity or r.last) > stall:
        r.flag("FAIL", f"stalled: nothing written since {ny(r.activity or r.last)}")
    elif not r.running and r.last < start:
        old = r.text()                            # the counts are the last run's, not tonight's
        return "FAIL", f"did not run: expected after {due_text}, last run {ny(r.last)}; last run's counts: {old}"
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


def floor_transcripts(out) -> dict:
    """{chamber: {date}} of the floor transcripts the batch finished (out/<id>.meta.json, written
    only once every step's output is whole). A joint session counts for both chambers.
    Only a known date counts: an Assembly clip's date is the Granicus record's; a Senate video's
    must come from its title (date_source "title"), never the upload-day guess."""
    found = {c: set() for c in CHAMBERS}
    for f in glob.glob(os.path.join(out, "*.meta.json")):
        m = read_json(f)
        if not isinstance(m, dict) or m.get("kind") != "floor":
            continue
        if not assembly.is_assembly(os.path.basename(f)) and m.get("date_source") != "title":
            continue
        try:
            day = dt.date.fromisoformat(str(m.get("event_date")))
        except ValueError:
            continue
        for c in (CHAMBERS if m.get("chamber") == "joint" else (m.get("chamber"),)):
            if c in found:
                found[c].add(day)
    return found


def senate_floor_videos(cfg) -> set:
    """Dates of downloaded Senate videos whose title reads as a floor session (for the message)."""
    days = set()
    if cfg.get("audio_root"):
        for f in glob.glob(os.path.join(cfg["audio_root"], "[0-9][0-9][0-9][0-9]", "*.info.json")):
            info = read_json(f) or {}
            title = info.get("title", "") if isinstance(info, dict) else ""
            day = titles.title_date(title)
            if day and titles.title_kind(title) == "floor":
                days.add(day)
    return days


def assembly_captioned_floor(cfg) -> set:
    """Dates of Assembly floor clips whose Granicus captions are usable (assembly.py's rule:
    marked "yes" and not thin). The default batch skips those clips, so their captions are the
    day's record."""
    root = cfg.get("archive_root")
    if not root:
        return set()
    days = set()
    for c in assembly.clips([root], None, "all"):
        if c["kind_name"] == "floor" and c["caption_status"] == "yes":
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
    for d in glob.glob(os.path.join(root, "sessions", "[0-9][0-9][0-9][0-9]", "*")):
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
    chamber's floor transcript exists or the day is acknowledged. Missed days never age out."""
    if not isinstance(cfg, dict):
        raise ConfigError("'session_days' must be an object")
    if "path" in cfg or "lookback_days" in cfg:
        raise ConfigError("session_days: give each chamber its own list ('senate': {'days': ...},"
                          " 'assembly': {'days': ...}); 'path' and 'lookback_days' are gone"
                          " (missed days no longer age out)")
    chambers = [c for c in CHAMBERS if cfg.get(c)]
    if not chambers:
        raise ConfigError("session_days needs 'senate' and/or 'assembly'")
    for c in chambers:
        if not isinstance(cfg[c], dict) or not cfg[c].get("days") or not cfg[c].get("out"):
            raise ConfigError(f"session_days.{c} needs 'days' (its own list) and 'out' (the batch's out/)")
    first = None
    if cfg.get("first_day"):
        try:
            first = dt.date.fromisoformat(str(cfg["first_day"]))
        except ValueError:
            raise ConfigError(f"session_days.first_day {cfg['first_day']!r} is not YYYY-MM-DD") from None
    lines, acks = [], set()
    if cfg.get("acknowledged") and os.path.exists(cfg["acknowledged"]):
        try:
            acks, problems = read_acknowledged(cfg["acknowledged"])
        except (OSError, UnicodeDecodeError):
            problems = ["could not be read"]
        lines += [("FAIL", f"Session days acknowledged file: {p}") for p in problems]
    today = now.astimezone(NY).date()
    deadline = today - dt.timedelta(days=2)       # the night after a session day is the deadline
    transcripts = {}
    for c in chambers:
        try:
            days = read_days(cfg[c]["days"])
        except (OSError, ValueError, TypeError, AttributeError, UnicodeDecodeError):
            lines.append(("FAIL", f"Session days: the {c} list of session days could not be read or is empty"))
            continue
        due = [d for d in days if d <= deadline and (first is None or d >= first) and (d, c) not in acks]
        if not due:
            continue
        out = cfg[c]["out"]
        if out not in transcripts:
            transcripts[out] = floor_transcripts(out)
        done = transcripts[out][c] | (assembly_captioned_floor(cfg[c]) if c == "assembly" else set())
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


def report(cfg, now) -> list[tuple[str, str]]:
    try:
        zone = ZoneInfo(cfg.get("clock_zone") or "America/New_York")
    except (ZoneInfoNotFoundError, ValueError, TypeError):
        raise ConfigError(f"clock_zone {cfg.get('clock_zone')!r} is not a known time zone") from None
    jobs = cfg.get("jobs")
    if not isinstance(jobs, list) or not jobs:
        raise ConfigError("'jobs' must be a non-empty list")
    try:
        limit = float(cfg.get("read_timeout_seconds", 60))
    except (TypeError, ValueError):
        raise ConfigError("'read_timeout_seconds' must be a number") from None
    rows = []
    for job in jobs:
        if not isinstance(job, dict):
            raise ConfigError("each job must be an object")
        name = job.get("name") or "?"
        rows += guarded(name, lambda: [(lambda s, x: (s, f"{name}: {x}"))(*check_job(job, now, zone))], limit)
    for d in cfg.get("disks") or []:
        if not isinstance(d, dict):
            raise ConfigError("each disk must be an object")
        rows += guarded(f"Disk {d.get('name') or '?'}", lambda: [check_disk(d)], limit)
    if cfg.get("session_days"):
        rows += guarded("Session days", lambda: check_session_days(cfg["session_days"], now), limit)
    return rows


def main(argv=None, out=print) -> int:
    p = argparse.ArgumentParser(description="Morning status of the night jobs (never posts).")
    p.add_argument("--config", default=os.environ.get("MORNING_STATUS_CONFIG"))
    p.add_argument("--log", help="local log to append to (default: the config's 'log')")
    a = p.parse_args(argv)
    now = datakey.now_ny().astimezone(UTC)
    try:
        if not a.config:
            raise ConfigError("no config: pass --config or set MORNING_STATUS_CONFIG")
        cfg = read_json(a.config)
        if not isinstance(cfg, dict):
            raise ConfigError("the config is not a readable JSON object")
        rows = report(cfg, now)
    except ConfigError as e:
        out(f"FAIL Config: {e}")
        return 2
    log_path = a.log or cfg.get("log")
    fails = sum(s == "FAIL" for s, _ in rows)
    warns = sum(s == "WARN" for s, _ in rows)
    lines = [f"NYS capture {ny(now)} New York: {fails} failing, {warns} warning, {len(rows) - fails - warns} ok"]
    lines += [f"{s:<4} {t}" for s, t in rows]
    if log_path:
        try:
            with open(log_path, "a") as f:
                f.write("\n".join(lines) + "\n\n")
        except OSError:
            lines.append("FAIL Log: the local log could not be written")
            fails += 1
    for line in lines:
        out(line)
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
