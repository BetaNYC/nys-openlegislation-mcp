"""Find new Senate YouTube videos and put each on its calendar year's download list (#176).

Lists the channel newest first, one page at a time, back past the newest video we already know,
plus OVERLAP more (a late upload or a reordered listing is still caught). Every new video goes to
<SENATE_AUDIO_ROOT>/<calendar year>/urls.txt, the year taken from the date in its title
(titles.py: MM/DD/YYYY or MM/DD/YY). A video whose title has no date is kept, not dropped: it goes
to the list for the current New York calendar year and is also written to undated.txt.
"Known" means: in any year's urls.txt, done.txt or skip.txt, or in discovery.json from an earlier run.
Videos filed by a run whose listing failed are kept, but do not count as the place to stop until a
later listing gets past them (discovery.json "unconfirmed"). New ids are written there before they go
on any list, so a run killed halfway leaves no false stopping place.
First listing (nothing confirmed known yet, the last first listing incomplete, or MAX_PAGES pages
read without reaching a known video): the whole channel in one yt-dlp call, no paging. It certifies
(exit 0) only on positive evidence of the channel's end: yt-dlp reports the entry count
(playlist_count, which it fills in for a channel only once its walk ran out of entries) and the walk
listed that many entries (an id listed twice is two entries). A short or empty listing proves
nothing, even twice at the same spot: exit 1, what was seen is filed (nothing, if the call timed out:
yt-dlp prints a full listing only at its end), discovery.json records "first_listing": {"state":
"incomplete", "seen": <n>}, and the next run lists the whole channel again. yt-dlp runs with the youtube extractor argument raise_incomplete_data, and an "Incomplete
data received" warning also fails the listing: otherwise yt-dlp stops a walk at one bad page with
exit 0 and counts only what it got. Limit: the count proves the walk ended cleanly, not that YouTube
served every page it has.

No login: listing the channel needs none. Downloads are download.py's job.

Settings (environment):
  SENATE_AUDIO_ROOT  the audio folder (folders.py). It must exist; year folders are
                     made as needed.
  YTDLP              yt-dlp to run (default: yt-dlp on PATH)
  CHANNEL_URL        default https://www.youtube.com/@NYSenate/videos
                     Use a channel tab: a playlist's count is YouTube's own and can include videos
                     it hides, and then a first listing never certifies.
  PAGE_SIZE          videos per listing page (default 60)
  OVERLAP            videos to read past the first known one (default 20)
  MAX_PAGES          pages read looking for a known video before the whole channel is listed in one
                     call instead (default 10; that call's timeout is FULL_LIST_TIMEOUT seconds,
                     default 3600)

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


PRINT = "%(playlist_count)s\t%(id)s\t%(title)s"
INCOMPLETE_RE = re.compile(r"Incomplete data received", re.I)


def ytdlp_lister(ytdlp: str, channel: str, timeout: int = 300, full_timeout: int = 3600):
    """A lister that runs yt-dlp. lister(start, end) returns (rows, ok, error text, count) for listing
    positions start..end; end=None lists the whole channel in one call. count is yt-dlp's entry count
    (playlist_count) or None when it prints NA. For a channel tab yt-dlp fills it in only after the walk
    ran out of entries with nothing left unrequested (yt-dlp's PlaylistEntries.get_full_count): its own
    record that the listing reached the end. A walk stopped by --playlist-end prints NA."""
    def lister(start, end):
        rng = [] if end is None else ["--playlist-start", str(start), "--playlist-end", str(end)]
        try:
            r = subprocess.run([ytdlp, "--flat-playlist", "--extractor-args", "youtube:raise_incomplete_data=1",
                                *rng, "--print", PRINT, channel],
                               capture_output=True, text=True, timeout=full_timeout if end is None else timeout)
        except (OSError, subprocess.TimeoutExpired) as e:
            return [], False, str(e), None
        rows, counts = [], set()
        for line in r.stdout.splitlines():
            parts = line.split("\t", 2)
            if len(parts) == 3:
                counts.add(parts[0])
                rows.append((parts[1], parts[2]))
        only = counts.pop() if len(counts) == 1 else ""
        # yt-dlp stops a walk on a bad page with only a warning and exit 0, then counts what it got;
        # raise_incomplete_data makes it an error, and the warning text is checked as a second guard.
        ok = r.returncode == 0 and not INCOMPLETE_RE.search(r.stderr or "")
        return rows, ok, r.stderr.strip()[-500:], int(only) if only.isdigit() else None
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
    except FileNotFoundError:
        state = {}
    except (OSError, ValueError):
        # Which videos were unconfirmed is lost, so no known video is a safe place to stop.
        state = {"first_listing": {"state": "incomplete"}}
    known = known_ids(root, state)                 # never file these again
    # Where listing may stop: known videos, minus those filed by a run that did not finish. A
    # failed page 2 must not make page 1's new videos look like the old boundary next time.
    unconfirmed = set(state.get("unconfirmed", []))
    stop_at = known - unconfirmed
    # First listing (review round 3): with nothing confirmed known there is no place to stop, so the
    # whole channel is listed in one call (one night, not one page budget a night). It certifies only
    # on positive evidence of the channel's end: yt-dlp reports the entry count and the walk listed
    # that many entries. A short or empty listing, or the same short listing twice, proves
    # nothing: the run fails, files what it saw, and the next run lists the whole channel again.
    fl = state.get("first_listing") if isinstance(state.get("first_listing"), dict) else None
    backfill = not stop_at or (fl or {}).get("state") == "incomplete"
    rows, code, why, pages = [], OK, "", 0
    start = 1
    while not backfill:
        got, ok, err, _count = lister(start, start + page_size - 1)
        pages += 1
        rows += [r for r in got if len(r) == 2 and r[0]]
        if not ok:
            code, why = (BOT if BOT_RE.search(err or "") else FAILED), err
            break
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
            # A gap longer than the page budget: the same pages again tomorrow would never close it.
            backfill = True
        start += page_size
    if backfill:
        got, ok, err, count = lister(1, None)
        pages += 1
        got = [r for r in got if len(r) == 2 and r[0]]
        rows = got + [r for r in rows if r not in got]   # the pages read before it are filed too
        if not ok:
            code, why = (BOT if BOT_RE.search(err or "") else FAILED), err
        elif not got:
            code, why = FAILED, "the listing came back empty (exit 0); nothing proves the channel is empty"
        elif count is None:
            code = FAILED
            why = (f"first listing: {len(got)} videos, but yt-dlp did not report the channel's entry count, so"
                   " nothing proves the listing reached the end. The next run lists the whole channel again")
        elif count != len(got):
            code = FAILED
            why = f"first listing: listed {len(got)} of the {count} videos yt-dlp reports. The next run lists it again"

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
        known.add(vid)
        added.setdefault(year, []).append(vid)
    if added:
        # Before any list: a run killed while filing must not leave its new videos looking like the
        # last one we knew. An id saved here but not yet on a list is still new to the next run.
        state["unconfirmed"] = sorted(unconfirmed | {v for vs in added.values() for v in vs})
        _write_json(state_path, state)
    for year, vids in added.items():
        d = os.path.join(root, year)
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "urls.txt"), "a") as f:
            f.writelines(f"https://www.youtube.com/watch?v={vid}\n" for vid in vids)
    if undated:
        with open(os.path.join(root, "undated.txt"), "a") as f:
            for vid, title in undated:
                f.write(f"{vid}\t{title}\tfiled under {today.year}, seen {today.isoformat()}\n")

    state.update(last_run=now().isoformat(timespec="seconds"))
    state.setdefault("last_ok", None)
    if code == OK:
        # a complete listing: everything it saw becomes the boundary for next time
        order = [r[0] for r in rows] + [v for v in state.get("known", []) if v not in {r[0] for r in rows}]
        state.update(known=order[:KEEP_KNOWN], unconfirmed=[], last_ok=state["last_run"])
        state.pop("first_listing", None)
    elif backfill:
        state["first_listing"] = {"state": "incomplete", "seen": len({r[0] for r in rows})}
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
    lister = ytdlp_lister(os.environ.get("YTDLP") or "yt-dlp", os.environ.get("CHANNEL_URL") or CHANNEL,
                          full_timeout=int(os.environ.get("FULL_LIST_TIMEOUT") or 3600))
    return run(root, lister, log=lambda m: print(time.strftime("%F %T"), m, flush=True),
               page_size=int(os.environ.get("PAGE_SIZE") or 60), overlap=int(os.environ.get("OVERLAP") or 20),
               max_pages=int(os.environ.get("MAX_PAGES") or 10))


if __name__ == "__main__":
    sys.exit(main())
