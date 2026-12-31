"""Download the Senate audio waiting on each calendar year's list, one video at a time (#176).

Drains every year folder with pending work (newest year first), so December's queue is still
finished on a January night. Each video: yt-dlp, audio only, with --download-archive done.txt;
then a random 5-10 minute gap. It stops at the first bot check and sets the shared cooldown
(youtube_lock.py) instead of pushing on into a block.

A failed video is not skipped for good:
  * a transient error (timeout, network, anything unknown) is counted in <year>/attempts.json and
    tried again on later runs, MAX_ATTEMPTS times in all; after that it is written to
    <year>/unresolved.txt and left for a person;
  * a permanent error (private, removed, members-only video; never "try again later") goes to <year>/skip.txt with the reason
    ("<id><TAB><reason>"). A bare id there is from the old downloader, which skipped timeouts too:
    it goes back to bounded retries;
  * a video on done.txt with no audio file (m4a, webm, opus, ...), or only an empty one, or with no
    readable <id>.info.json (the batch cannot take it without one), is listed in unresolved.txt.
Every list is read again at the very end: a video discovery added while downloads ran is pending, and
a list gone missing, empty or unreadable is a failure that leaves that year's unresolved.txt alone.
Stored skip reasons are classified again on every read, so a reason an older version treated as
permanent ("try again later") goes back to retries.

Only one YouTube job runs at a time on one login: this holds YOUTUBE_LOCK, and it does not start
while YOUTUBE_COOLDOWN says to wait (see youtube_lock.py).

Usage: download.py [--year YYYY ...]     (default: every year folder with pending videos)
Settings (environment):
  SENATE_AUDIO_ROOT  the audio folder (folders.py)
  YTDLP              yt-dlp to run (default: yt-dlp on PATH)
  COOKIES            a cookie file to download signed in (optional, no default; unset means no
                     sign-in, and the log says so; never commit one)
  MAX_ATTEMPTS       tries per video for transient errors (default 5)
  MIN_FREE_GB        stop before a download when the disk has less free space (default 5)
  PACE_SECONDS       fixed gap between videos (default: random 300-600)
  YOUTUBE_LOCK, YOUTUBE_COOLDOWN, YOUTUBE_GAP_SECONDS   see youtube_lock.py

A past year folder with done.txt and no urls.txt (an archive, e.g. what get_2025.sh leaves) is
skipped with a one-line note. An unreadable urls.txt is a failure, and so is none for the current
calendar year (New York) or a year given with --year.

Exit codes: 0 every list finished; 1 some videos still pending or unresolved; 2 a folder is missing;
5 a year's urls.txt is missing, empty or unreadable (unknown, never "finished"), or the program broke;
3 bot check (cooldown set); 4 low disk; 10 another YouTube job holds the lock; 11 cooling down;
130 interrupted.
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import shutil
import subprocess
import sys
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import datakey
import folders
import youtube_lock

OK, PENDING, MISSING, BOT, LOW_DISK, FAILED, INTERRUPTED = 0, 1, 2, 3, 4, 5, 130
WORST_FIRST = (FAILED, LOW_DISK, BOT, PENDING, OK)     # which one a run that met several reports
AUDIO_EXTS = ("m4a", "webm", "opus", "mp3", "ogg", "aac", "mka")   # what bestaudio can save
BOT_RE = re.compile(r"not a bot|Sign in to confirm|HTTP Error 429")
# Permanent only on YouTube's own wording for it, read from the message yt-dlp prints after
# "ERROR: [youtube] <id>: ". A word like "copyright" anywhere else (a file name, a page title) proves
# nothing. A bare "Video unavailable" proves nothing either (YouTube's rate limit says "Video
# unavailable. This content isn't available, try again later"): it, anything matching
# RETRYABLE_RE, and anything unknown get bounded retries instead of skip.txt.
YT_ERROR_RE = re.compile(r"ERROR: \[youtube(?::[\w]+)?\] [\w-]+: (.*)")
PERMANENT_RE = re.compile(
    r"(?:Video unavailable\. )?(?:"
    r"Private video\. Sign in if you've been granted access"
    r"|This video is private"
    r"|This video has been removed by the uploader"
    r"|This video has been removed for violating YouTube's"
    r"|This video is no longer available because the YouTube account associated with this video has been terminated"
    r"|This video is no longer available due to a copyright claim"
    r"|This video contains content from .{1,200}, who has blocked it (?:in your country )?on copyright grounds"
    r"|Join this channel to get access to members-only content"
    r"|This video is available to this channel's members"
    r")")
RETRYABLE_RE = re.compile(r"try again later|temporarily|rate.?limit|too many requests|timed out", re.I)


def is_permanent(err: str) -> bool:
    m = YT_ERROR_RE.search(err or "")
    return bool(m and PERMANENT_RE.match(m.group(1))) and not RETRYABLE_RE.search(err)


def log(m):
    print(time.strftime("%F %T"), m, flush=True)


def vid_of(line: str) -> str:
    return line.strip().split("=")[-1].split("/")[-1]


def read_ids(path, last_word=False):
    try:
        with open(path) as f:
            return {(l.split()[-1] if last_word else l.strip()) for l in f if l.strip()}
    except FileNotFoundError:
        return set()


def read_skips(path):
    """Ids skipped for good. Lines are "<id><TAB><reason>". Every stored reason is classified again
    with today's is_permanent: an older version skipped "try again later" and other retryable
    errors, and those go back to bounded retries. A bare id is from the old downloader, which
    skipped timeouts too: it is not trusted either."""
    try:
        with open(path) as f:
            rows = [l.rstrip("\n").split("\t", 1) for l in f if "\t" in l]
    except FileNotFoundError:
        return set()
    return {r[0].strip() for r in rows if is_permanent(r[1])}


def has_audio(d, vid):
    """A usable audio file: present and not empty (a zero-byte file is a failed download)."""
    for e in AUDIO_EXTS:
        try:
            if os.path.getsize(os.path.join(d, f"{vid}.{e}")) > 0:
                return True
        except OSError:
            pass
    return False


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def write_json(path, data):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


class Year:
    def __init__(self, root, year, max_attempts):
        self.year, self.dir, self.max = year, os.path.join(root, year), max_attempts
        self.attempts_file = os.path.join(self.dir, "attempts.json")

    def urls(self):
        """The year's list, or None when urls.txt is missing or unreadable (unknown, not empty)."""
        try:
            with open(os.path.join(self.dir, "urls.txt")) as f:
                lines = [l.strip() for l in f if l.strip()]
        except (OSError, UnicodeDecodeError):
            return None
        seen, out = set(), []
        for l in lines:
            if vid_of(l) not in seen:
                seen.add(vid_of(l))
                out.append(l)
        return out

    def attempts(self):
        return read_json(self.attempts_file)

    def pending(self, urls):
        """Of these urls: those still to try now, and the ids that need a person (past the attempt
        limit, or on the download archive without the files the batch needs)."""
        done = read_ids(os.path.join(self.dir, "done.txt"), last_word=True)
        skip = read_skips(os.path.join(self.dir, "skip.txt"))
        att = self.attempts()
        todo, stuck = [], []
        for url in urls:
            vid = vid_of(url)
            if vid in done and self.missing(vid):
                stuck.append(url)                   # archived, so yt-dlp will never fetch it again
                continue
            if vid in done or vid in skip:
                continue
            (stuck if att.get(vid, {}).get("n", 0) >= self.max else todo).append(url)
        return todo, [vid_of(u) for u in stuck]

    def missing(self, vid):
        """What the batch needs and an archived video does not have, or None."""
        if not has_audio(self.dir, vid):
            return "no audio file (missing or empty)"
        info = read_json(os.path.join(self.dir, f"{vid}.info.json"))
        if not (isinstance(info, dict) and info):
            return "no .info.json (missing or unreadable)"
        return None

    def note_failure(self, vid, err):
        att = self.attempts()
        row = att.get(vid, {"n": 0})
        row.update(n=row["n"] + 1, last=time.strftime("%FT%T"), error=err[:300])
        att[vid] = row
        write_json(self.attempts_file, att)
        return row["n"]

    def write_unresolved(self, stuck):
        path = os.path.join(self.dir, "unresolved.txt")
        if not stuck and not os.path.exists(path):
            return
        att = self.attempts()
        done = read_ids(os.path.join(self.dir, "done.txt"), last_word=True)
        with open(f"{path}.tmp", "w") as f:
            for vid in stuck:
                a = att.get(vid, {})
                gone = self.missing(vid) if vid in done else None
                why = f"on done.txt but {gone}" if gone else (
                    f"{a.get('n', 0)} tries\t{a.get('last', '')}\t{a.get('error', '')}")
                f.write(f"{vid}\t{why}\n")
        os.replace(f"{path}.tmp", path)

    def note(self, line):
        with open(os.path.join(self.dir, "retry.log"), "a") as f:
            f.write(f"{time.strftime('%F %T')} {line}\n")


def free_gb(path):
    return shutil.disk_usage(path).free / 1e9


def year_folders(root):
    return sorted((d for d in os.listdir(root) if d.isdigit() and len(d) == 4
                   and os.path.isdir(os.path.join(root, d))), reverse=True)


def download_all(root, years, ytdlp="yt-dlp", cookies="", max_attempts=5, min_free_gb=5.0,
                 pace=None, sleep=time.sleep, runner=subprocess.run) -> int:
    if not os.path.isdir(root):
        log(f"FAIL audio folder {root} is missing (not mounted?)")
        return MISSING
    missing = [y for y in years if not os.path.isdir(os.path.join(root, y))]
    if missing:
        log(f"FAIL year folder missing: {', '.join(missing)} (run discovery first; nothing downloaded)")
        return MISSING
    ck = ["--cookies", cookies] if cookies and os.path.isfile(cookies) else []
    if not cookies:
        log("COOKIES not set: downloading without sign-in")
    elif not ck:
        log("COOKIES file not found: downloading without sign-in")
    codes = []
    at_start = years or year_folders(root)
    # Only a year with no list from the start can be an archive year; a list that goes away is lost.
    listless = {y for y in at_start if not os.path.lexists(os.path.join(root, y, "urls.txt"))}
    try:
        codes.append(drain([Year(root, y, max_attempts) for y in at_start],
                           [ytdlp, *ck], min_free_gb, pace, sleep, runner))
    finally:
        # However the downloads ended (bot check, low disk, a kill), every year gets its report. The
        # folders are listed again: discovery may have made one, or added to one, in the meantime. One that
        # was there at the start is looked at too: a folder that went away is a failure.
        for y in years or sorted({*at_start, *year_folders(root)}, reverse=True):
            codes.append(report(Year(root, y, max_attempts), may_be_archive=not years and y in listless))
    return min(codes, key=WORST_FIRST.index)


def drain(years, ytdlp, min_free_gb, pace, sleep, runner) -> int:
    """Download what is waiting, one video at a time. Stops everything at a bot check or low disk."""
    code, first = OK, True
    for yr in years:
        todo, _ = yr.pending(yr.urls() or [])         # no list: report() says so
        for url in todo:
            vid = vid_of(url)
            if free_gb(yr.dir) < min_free_gb:
                log(f"FAIL low disk: under {min_free_gb:g} GB free at {yr.dir}; stopping, {vid} and the rest wait")
                return LOW_DISK
            if not first:
                g = pace if pace is not None else 300 + random.randint(0, 300)
                log(f"sleep {g}s")
                sleep(g)
            first = False
            log(f"get {vid} ({yr.year})")
            # --no-mtime: the file keeps tonight's time, not YouTube's (the morning status counts by it)
            r = runner([*ytdlp, "-f", "bestaudio[ext=m4a]/bestaudio", "--download-archive", "done.txt",
                        "--no-overwrites", "--no-mtime", "-o", "%(id)s.%(ext)s", "--write-info-json", url],
                       cwd=yr.dir, capture_output=True, text=True)
            text = (r.stdout or "") + (r.stderr or "")
            if BOT_RE.search(text):
                wait = youtube_lock.block(youtube_lock.default_cooldown(), f"bot check on {vid}")
                log(f"bot check on {vid}; cooling down {wait // 3600}h; the rest wait for the next run")
                return BOT
            if vid in read_ids(os.path.join(yr.dir, "done.txt"), last_word=True) and has_audio(yr.dir, vid):
                log(f"ok {vid}")
                continue
            err = next((l for l in text.splitlines() if "ERROR" in l), text.strip()[-200:] or f"exit {r.returncode}")
            if is_permanent(err):
                # the whole error line, never cut: read_skips classifies it again on every run, and a
                # cut phrase would no longer match (one line: tabs and newlines become spaces)
                with open(os.path.join(yr.dir, "skip.txt"), "a") as f:
                    f.write(f"{vid}\t{' '.join(err.split())}\n")
                yr.note(f"skip {vid}: {err[:200]}")
                log(f"skip {vid} for good: {err[:200]}")
                continue
            n = yr.note_failure(vid, err)
            log(f"failed {vid} (try {n} of {yr.max}), will retry: {err[:200]}")
            code = PENDING
    return code


def report(yr, may_be_archive) -> int:
    """The last look at one year: what is left, and its unresolved.txt."""
    y, listed = yr.year, yr.urls()
    if not os.path.isdir(yr.dir):
        log(f"FAIL {y}: {yr.dir} went away during the run; what is left to download is unknown, not finished")
        return FAILED
    if (listed is None and may_be_archive and int(y) < datakey.now_ny().year
            and not os.path.lexists(os.path.join(yr.dir, "urls.txt"))
            and os.path.exists(os.path.join(yr.dir, "done.txt"))):
        # a past year with a download archive and no list (what get_2025.sh leaves): an archive year,
        # nothing to drain. The current year, a year asked for, a list that is there but cannot be read,
        # or one that was there when the run began never gets this pass.
        log(f"{y}: archive year (done.txt, no urls.txt); skipped")
        return OK
    if not listed:
        # empty is unknown, not done: a missing or empty list never reads as "finished"
        what = "missing or unreadable" if listed is None else "empty"
        log(f"FAIL {y}: {yr.dir}/urls.txt is {what}; what is left to download is unknown, not finished")
        return FAILED
    todo, stuck = yr.pending(listed)
    yr.write_unresolved(stuck)
    if stuck:
        log(f"{y}: {len(stuck)} video(s) need a person (failed {yr.max} times, or on done.txt without"
            f" their files); see {yr.dir}/unresolved.txt")
    if todo:
        log(f"{y}: {len(todo)} video(s) wait for the next run")
    if todo or stuck:
        return PENDING
    yr.note(f"{y} list finished")
    log(f"{y} list finished")
    return OK


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Download pending Senate audio.")
    p.add_argument("--year", action="append", default=[])
    a = p.parse_args(argv)
    folders.require(["SENATE_AUDIO_ROOT"])   # unset, missing or unmarked: exit 2, say which
    root = folders.audio_root()
    pace = os.environ.get("PACE_SECONDS")
    gap = float(os.environ.get("YOUTUBE_GAP_SECONDS") or youtube_lock.GAP_SECONDS)
    if not os.path.isdir(root):
        log(f"FAIL audio folder {root} is missing (not mounted?)")
        return MISSING
    try:
        with youtube_lock.hold(job="senate-download", gap=gap) as run:
            return download_all(root, a.year, ytdlp=os.environ.get("YTDLP") or "yt-dlp",
                                cookies=os.environ.get("COOKIES", ""),
                                max_attempts=int(os.environ.get("MAX_ATTEMPTS") or 5),
                                min_free_gb=float(os.environ.get("MIN_FREE_GB") or 5),
                                pace=float(pace) if pace else None, runner=run)
    except (youtube_lock.Busy, youtube_lock.Cooling) as e:
        log(f"not starting: {e}")
        return e.code
    except KeyboardInterrupt:
        log("interrupted; partial downloads stay as .part files and resume next run")
        return INTERRUPTED
    except Exception:
        # Python's own exit code for this is 1, which reads as "some videos still pending"
        traceback.print_exc()
        log("FAIL the downloader broke (see the error above); what is left is unknown")
        return FAILED


if __name__ == "__main__":
    youtube_lock.stop_on_sigterm()
    sys.exit(main())
