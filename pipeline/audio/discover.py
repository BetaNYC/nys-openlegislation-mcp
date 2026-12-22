"""Find new Senate YouTube videos and put each on its calendar year's download list (#176).

Lists the channel newest first, one page at a time, back past the newest video we already know,
plus OVERLAP more (a late upload or a reordered listing is still caught). Every new video goes to
<SENATE_AUDIO_ROOT>/<calendar year>/urls.txt, the year taken from the date in its title
(titles.py: MM/DD/YYYY or MM/DD/YY). A video whose title has no date is kept, not dropped: it goes
to the list for the current New York calendar year and is also written to undated.txt.
"Known" means: in any year's urls.txt, done.txt or skip.txt, or in discovery.json from an earlier run.
Videos filed by a run whose listing failed are kept, but do not count as the place to stop until a
later listing gets past them (discovery.json "unconfirmed").
First listing: with nothing confirmed known, a short or empty page proves nothing, so a first run
never certifies the channel (exit 1). It files what it saw and records discovery.json
"first_listing": {"state": "incomplete", "seen": <videos listed>, "last": <oldest id>}. Each later
run walks past known videos (up to MAX_PAGES pages beyond that point) until it has seen that oldest
video or as many videos; only a short page after that ends the listing and clears the state.

No login: listing the channel needs none. Downloads are download.py's job.

Settings (environment):
  SENATE_AUDIO_ROOT  the audio folder (folders.py). It must exist; year folders are
                     made as needed.
  YTDLP              yt-dlp to run (default: yt-dlp on PATH)
  CHANNEL_URL        default https://www.youtube.com/@NYSenate/videos
  PAGE_SIZE          videos per listing page (default 60)
  OVERLAP            videos to read past the first known one (default 20)
  MAX_PAGES          pages before giving up on reaching a known video (default 10)

Exit codes: 0 listed back to a known video; 1 the listing failed or stopped short (what was listed
is still filed); 2 the audio folder is missing; 3 YouTube asked for a bot check; 10 another
discovery is running on this folder (<root>/.discovery.lock).
"""
from __future__ import annotations

import errno
import fcntl
import json
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import datakey
import folders
import titles

OK, FAILED, MISSING, BOT, BUSY = 0, 1, 2, 3, 10
BOT_RE = re.compile(r"not a bot|Sign in to confirm|HTTP Error 429")
CHANNEL = "https://www.youtube.com/@NYSenate/videos"
KEEP_KNOWN = 5000


def ytdlp_lister(ytdlp: str, channel: str, timeout: int = 300):
    """A lister that runs yt-dlp. Returns (rows, ok, error text) for listing positions start..end."""
    def lister(start, end):
        try:
            r = subprocess.run([ytdlp, "--flat-playlist", "--playlist-start", str(start), "--playlist-end", str(end),
                                "--print", "%(id)s\t%(title)s", channel],
                               capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as e:
            return [], False, str(e)
        rows = [tuple(l.split("\t", 1)) for l in r.stdout.splitlines() if "\t" in l]
        return rows, r.returncode == 0, r.stderr.strip()[-500:]
    return lister


def _ids_in(path: str) -> set[str]:
    """urls.txt: ...watch?v=<id>; done.txt: "youtube <id>"; skip.txt: "<id>[TAB reason]"."""
    name = os.path.basename(path)
    try:
        with open(path) as f:
            lines = [l.strip() for l in f if l.strip()]
    except FileNotFoundError:
        return set()
    if name == "urls.txt":
        return {l.split("=")[-1] for l in lines}
    if name == "done.txt":
        return {l.split()[-1] for l in lines}
    return {l.split("\t")[0].split()[0] for l in lines}


def known_ids(root: str, state: dict) -> set[str]:
    known = set(state.get("known", []))
    for d in os.listdir(root):
        if d.isdigit() and len(d) == 4 and os.path.isdir(os.path.join(root, d)):
            for name in ("urls.txt", "done.txt", "skip.txt"):
                known |= _ids_in(os.path.join(root, d, name))
    return known


def _write_json(path: str, data: dict):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f, indent=1)
    os.replace(tmp, path)


def run(root, lister, now=datakey.now_ny, log=print, page_size=60, overlap=20, max_pages=10) -> int:
    if not os.path.isdir(root):
        log(f"discovery: FAIL audio folder {root} is missing (not mounted?); nothing listed")
        return MISSING
    with open(os.path.join(root, ".discovery.lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as e:
            if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                log("discovery: another discovery is running on this folder; not started")
                return BUSY
            log(f"discovery: FAIL could not lock {lock.name}: {e}; nothing listed")
            return FAILED
        try:
            return _run(root, lister, now, log, page_size, overlap, max_pages)
        finally:
            fcntl.flock(lock, fcntl.LOCK_UN)


def _run(root, lister, now, log, page_size, overlap, max_pages) -> int:
    state_path = os.path.join(root, "discovery.json")
    try:
        with open(state_path) as f:
            state = json.load(f)
    except (OSError, ValueError):
        state = {}
    known = known_ids(root, state)                 # never file these again
    # Where listing may stop: known videos, minus those filed by a run that did not finish. A
    # failed page 2 must not make page 1's new videos look like the old boundary next time.
    unconfirmed = set(state.get("unconfirmed", []))
    stop_at = known - unconfirmed
    # First listing (maintainer decision, 2026-12-22): with nothing confirmed known, a short or empty
    # page proves nothing, so a first run never certifies the channel. It records "first listing
    # incomplete", how many videos it saw and the oldest one; the next run walks past known videos
    # until it has reached that point (seen the same oldest video, or at least as many videos), and
    # only a short page after that ends the listing.
    fl = state.get("first_listing") if isinstance(state.get("first_listing"), dict) else None
    backfill = not stop_at or (fl or {}).get("state") == "incomplete"
    prev_seen = int((fl or {}).get("seen") or 0) if backfill else 0
    prev_last = (fl or {}).get("last") if backfill else None
    page_limit = max_pages + (-(-prev_seen // page_size) if backfill else 0)
    rows, code, why, pages = [], OK, "", 0
    start = 1
    while True:
        got, ok, err = lister(start, start + page_size - 1)
        pages += 1
        rows += [r for r in got if len(r) == 2 and r[0]]
        if not ok:
            code, why = (BOT if BOT_RE.search(err or "") else FAILED), err
            break
        if backfill:
            if len(got) < page_size:
                if not rows:
                    code, why = FAILED, "the listing came back empty (exit 0); nothing proves the channel is empty"
                elif not prev_seen:
                    code = FAILED
                    why = (f"first listing on this folder ended with a short page ({len(got)} of {page_size}) after"
                           f" {len(rows)} videos; a first run never proves the end. The next run walks past it")
                elif len(rows) < prev_seen and prev_last not in {r[0] for r in rows}:
                    code = FAILED
                    why = (f"first listing still incomplete: page {pages} came back short after {len(rows)} videos,"
                           f" before the previous run's {prev_seen} (oldest {prev_last})")
                break
            if pages >= page_limit:
                code = FAILED
                why = f"first listing still incomplete: read {len(rows)} videos in {pages} pages; the next run goes on"
                break
            start += page_size
            continue
        first = next((i for i, r in enumerate(rows) if r[0] in stop_at), None)
        if first is not None and len(rows) >= first + 1 + overlap:
            break                                    # past the newest known video, plus overlap
        if len(got) < page_size:
            # A short or empty page is the end of the channel only when a known video was reached.
            # Empty is unknown, never done. (A first run is handled above.)
            if not rows:
                code, why = FAILED, "the listing came back empty (exit 0); nothing proves the channel is empty"
            elif first is None:
                code = FAILED
                why = (f"page {pages} came back with {len(got)} of {page_size} videos (exit 0) before reaching"
                       f" a known video; the rest of the channel was not seen")
            break
        if pages >= max_pages:
            code = FAILED
            why = f"read {len(rows)} videos in {pages} pages without reaching a known one"
            break
        start += page_size

    today = now().astimezone(datakey.NY).date()   # New York, whatever the host or clock zone
    added: dict[str, list[str]] = {}
    undated = []
    for vid, title in rows:
        if vid in known:
            continue
        day = titles.title_date(title)
        year = str(day.year if day else today.year)
        if not day:
            undated.append((vid, title))
        d = os.path.join(root, year)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "urls.txt"), "a") as f:
            f.write(f"https://www.youtube.com/watch?v={vid}\n")
        known.add(vid)
        added.setdefault(year, []).append(vid)
    if undated:
        with open(os.path.join(root, "undated.txt"), "a") as f:
            for vid, title in undated:
                f.write(f"{vid}\t{title}\tfiled under {today.year}, seen {today.isoformat()}\n")

    state.update(last_run=now().isoformat(timespec="seconds"))
    state.setdefault("last_ok", None)
    new_ids = [v for vs in added.values() for v in vs]
    if code == OK:
        # a complete listing: everything it saw becomes the boundary for next time
        order = [r[0] for r in rows] + [v for v in state.get("known", []) if v not in {r[0] for r in rows}]
        state.update(known=order[:KEEP_KNOWN], unconfirmed=[], last_ok=state["last_run"])
        state.pop("first_listing", None)
    else:
        state["unconfirmed"] = sorted(unconfirmed | set(new_ids))
        if backfill:
            seen, last = (len(rows), rows[-1][0]) if rows and len(rows) >= prev_seen else (prev_seen, prev_last)
            state["first_listing"] = {"state": "incomplete", "seen": seen, "last": last}
    _write_json(state_path, state)

    summary = ", ".join(f"{y}: {len(v)}" for y, v in sorted(added.items())) or "none"
    msg = f"listed {len(rows)} videos in {pages} page(s); new: {summary}; undated: {len(undated)}"
    if code == OK:
        log(f"discovery: ok, {msg}")
    elif code == BOT:
        log(f"discovery: YouTube bot check while listing; {msg}")
    else:
        log(f"discovery: FAIL {why[-300:]}; {msg}")
    return code


def main() -> int:
    folders.require(["SENATE_AUDIO_ROOT"])   # unset, missing or unmarked: exit 2, say which
    root = folders.audio_root()
    lister = ytdlp_lister(os.environ.get("YTDLP") or "yt-dlp", os.environ.get("CHANNEL_URL") or CHANNEL)
    return run(root, lister, log=lambda m: print(time.strftime("%F %T"), m, flush=True),
               page_size=int(os.environ.get("PAGE_SIZE") or 60), overlap=int(os.environ.get("OVERLAP") or 20),
               max_pages=int(os.environ.get("MAX_PAGES") or 10))


if __name__ == "__main__":
    sys.exit(main())
