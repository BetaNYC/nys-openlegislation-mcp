"""Copy Assembly clips from the archive to this machine, so the nightly batch can read them (#242).

  python3 assembly_fetch.py [--dry-run]

A scheduled job on macOS cannot read a network drive until someone at the screen allows it, so the
batch (run_all.py) reads Assembly clips from a copy on this machine: the first folder in ASSEMBLY.
nightly.sh runs this before the batch. Over ssh, from the archive on another machine, it copies:
  - media.json and captions.vtt of every clip from ASSEMBLY_FROM_YEAR on, when new or changed. So a
    clip whose captions arrive later leaves the queue, and the copy has each year's folder as soon
    as the archive does (preflight.py, mirror_year);
  - audio.mp3 only for the clips the batch needs: no usable captions (assembly.py: none, pending or
    thin) and not finished yet. Newest first, up to ASSEMBLY_FETCH_HOURS of audio waiting in the
    copy, so a backlog is spread over several nights and tonight's clips always come first.

A sound file counts only when the archive says it is whole (media.json gives its size), and the copy is
checked against media.json's sha256 before it gets its name. Each file is written next to its place
and renamed. Nothing is ever deleted, here or in the archive: when the archive renames a clip's folder,
the old one here moves to .renamed/, so the batch reads only the new one.

Settings (environment):
  ASSEMBLY_ARCHIVE      host:/folder (over ssh) or a folder: the archive root, holding sessions/,
                        hearings/ and events/. Unset: nightly.sh skips this step.
  ASSEMBLY              the first root is the copy. It must exist and hold its marker
                        (.pipeline-folder, "assembly").
  ASSEMBLY_FROM_YEAR    first calendar year to look at (default 2025)
  ASSEMBLY_FETCH_HOURS  audio waiting in the copy after a run, in hours (default 60)
  ASSEMBLY_MIN_FREE_GB  stop copying sound when the disk would go under this (default 60)
  ASSEMBLY_FETCH_MINUTES  the whole run's time limit (default 45), so a slow network cannot hold up
                        the batch. What is not copied by then waits for the next night.
  SENATE_DIARIZE_HOME, SHARED, MAX_ATTEMPTS, MAX_HOURS, LONG_AUDIO  as for run_all.py: which clips
                        are finished, and which this machine never takes
The archive's machine needs python3, tar and cat.

Prints one "assembly copy:" line with the result. Exit code: 0; 1 something failed (what was copied
is whole and stays); 2 a setting or folder is wrong; 10 another copy is running.
"""
from __future__ import annotations

import argparse
import fcntl
import glob
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tarfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import assembly
import folders
import pieces
import shared_state

BUSY = 10
MIN_SECONDS = 30        # shorter than this there is nothing to transcribe
REMOTE = re.compile(r"([A-Za-z0-9][\w.@-]*):(/.+)")
PLACE = re.compile(r"(?:sessions|hearings|events)/([12]\d{3})/[^/]+/(?:media\.json|captions\.vtt|audio\.mp3)")
SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=15"]
# Runs where the archive is. Any folder it cannot read is an error, never "no clips".
LISTER = r"""
import json, os, sys
root, first = sys.argv[1], int(sys.argv[2])
rows = []
for kind in ("sessions", "hearings", "events"):
    for year in os.listdir(os.path.join(root, kind)):
        if not (len(year) == 4 and year.isdigit() and int(year) >= first):
            continue
        for clip in os.listdir(os.path.join(root, kind, year)):
            d = os.path.join(root, kind, year, clip)
            if clip.startswith(("@", ".")) or not os.path.isdir(d):
                continue
            for f in os.scandir(d):
                if f.name in ("media.json", "captions.vtt", "audio.mp3") and f.is_file(follow_symlinks=False):
                    s = f.stat()
                    rows.append(["/".join((kind, year, clip, f.name)), s.st_size, int(s.st_mtime)])
json.dump(rows, sys.stdout)
"""


class Stop(Exception):
    """The run cannot go on; the message is the reason."""


def log(m):
    print(time.strftime("%F %T"), m, flush=True)


class Archive:
    """The archive, here or on another machine. Every command is a shell line run where it is."""

    def __init__(self, where, minutes=45):
        self.ends = time.monotonic() + minutes * 60
        m = REMOTE.fullmatch(where)
        self.host, self.root = (m[1], m[2]) if m else ("", where)

    def cmd(self, line):
        return SSH + [self.host, line] if self.host else ["/bin/sh", "-c", line]

    def left(self):
        """Seconds until the run's time limit."""
        return self.ends - time.monotonic()

    def run(self, line, stdin, minutes, stdout=subprocess.PIPE):
        seconds = max(1, min(minutes * 60, self.left()))
        try:
            r = subprocess.run(self.cmd(line), input=stdin, stdout=stdout, stderr=subprocess.PIPE, timeout=seconds)
        except subprocess.TimeoutExpired:
            raise Stop(f"the archive took longer than {seconds / 60:.0f} minutes")
        if r.returncode:
            err = r.stderr.decode(errors="replace").strip().splitlines()
            raise Stop(f"the archive could not be read (exit {r.returncode}): {err[-1][-160:] if err else 'no reason given'}")
        return r.stdout

    def listing(self, first_year):
        """{path in the archive: (bytes, mtime)}"""
        out = self.run(f"python3 -I - {shlex.quote(self.root)} {int(first_year)}", LISTER.encode(), 10)
        try:
            return {p: (int(size), int(mtime)) for p, size, mtime in json.loads(out) if PLACE.fullmatch(p)}
        except (ValueError, TypeError):
            raise Stop("the archive's list could not be read")

    def small_files(self, paths, to):
        """The named files as a tar, written to `to`."""
        with open(to, "wb") as f:
            self.run(f"cd {shlex.quote(self.root)} && tar --null -T - -cf -", b"\0".join(p.encode() for p in paths) + b"\0", 15, f)

    def audio(self, path, to):
        with open(to, "wb") as f:
            self.run(f"cat {shlex.quote(os.path.join(self.root, path))}", b"", 30, f)


def current(path, size, mtime):
    try:
        s = os.stat(path)
    except OSError:
        return False
    return s.st_size == size and int(s.st_mtime) == mtime


def copy_small(archive, copy, files, work):
    """Copy new and changed media.json and captions.vtt files. Returns how many."""
    want = sorted(p for p, (size, mtime) in files.items()
                  if not p.endswith("audio.mp3") and not current(os.path.join(copy, p), size, mtime))
    if not want:
        return 0
    tar = os.path.join(work, "small.tar")
    archive.small_files(want, tar)
    asked, got = set(want), 0
    with tarfile.open(tar) as t:
        for m in t:
            if m.name not in asked or not m.isfile():
                continue
            to = os.path.join(copy, m.name)
            os.makedirs(os.path.dirname(to), exist_ok=True)
            tmp = os.path.join(work, "small.tmp")
            with t.extractfile(m) as src, open(tmp, "wb") as dst:
                shutil.copyfileobj(src, dst)
            os.utime(tmp, (m.mtime, m.mtime))
            os.replace(tmp, to)
            got += 1
    if got != len(want):
        raise Stop(f"the archive sent {got} of {len(want)} small files")
    return got


def set_aside_renamed(copy, there):
    """Move clip folders the archive no longer has to .renamed/, when it has the clip in another folder."""
    ids = {re.search(r"-c(\d+)$", d)[1] for d in there if re.search(r"-c(\d+)$", d)}
    for f in glob.glob(os.path.join(glob.escape(copy), "*", "[12][0-9][0-9][0-9]", "*", "media.json")):
        d = os.path.dirname(f)
        m = re.search(r"-c(\d+)$", d)
        if d in there or not m or m[1] not in ids:
            continue
        os.makedirs(os.path.join(copy, ".renamed"), exist_ok=True)
        os.rename(d, os.path.join(copy, ".renamed", f"{time.strftime('%Y%m%d%H%M%S')}-{os.path.basename(d)}"))
        log(f"  the archive renamed the folder of clip {m[1]}; the old copy is in .renamed")


def finished(home, shared, vid, max_attempts=3):
    """The batch has nothing left to do for this clip (run_all.py's queue rules)."""
    def out(ext):
        return os.path.join(home, "out", vid + ext)
    try:
        with open(out(".failed")) as f:
            tries = json.load(f).get("attempts", 1)
    except OSError:
        tries = 0
    except (ValueError, AttributeError):
        tries = 1
    try:
        with open(out(".meta.json")) as f:
            json.load(f)
        return True
    except (OSError, ValueError):                # none, or cut short: the batch does it again
        pass
    # marked done with half the outputs here: the batch queues it again (run_all.py, queue)
    done = shared.is_done(vid) and not os.path.exists(out(".asr.json"))
    return done or os.path.exists(out(".toobig")) or tries >= max_attempts


def media(clip):
    """(bytes, sha256, seconds) of the clip's sound file, from its media.json. None: not said."""
    try:
        with open(os.path.join(clip["dir"], "media.json")) as f:
            m = json.load(f)["files"]["mp3"]
        return m.get("bytes"), m.get("sha256"), m.get("seconds")
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None, None, None


def copy_audio(archive, path, to, size, sha, work):
    tmp = os.path.join(work, "audio.tmp")
    archive.audio(path, tmp)
    if os.path.getsize(tmp) != size:
        raise Stop(f"{path} arrived with {os.path.getsize(tmp)} bytes, not {size}")
    if sha:
        h = hashlib.sha256()
        with open(tmp, "rb") as f:
            for block in iter(lambda: f.read(1 << 20), b""):
                h.update(block)
        if h.hexdigest() != sha:
            raise Stop(f"{path} does not match its checksum")
    os.replace(tmp, to)


def fetch(env, dry_run=False):
    """One run. Returns the result line."""
    copy = next(r for r in env["ASSEMBLY"].split(":") if r)
    home = env["SENATE_DIARIZE_HOME"]
    first = int(env.get("ASSEMBLY_FROM_YEAR") or 2025)
    cap = float(env.get("ASSEMBLY_FETCH_HOURS") or 60)
    floor = float(env.get("ASSEMBLY_MIN_FREE_GB") or 60) * 1e9
    work = os.path.join(copy, ".incoming")
    os.makedirs(work, exist_ok=True)
    archive = Archive(env["ASSEMBLY_ARCHIVE"], float(env.get("ASSEMBLY_FETCH_MINUTES") or 45))
    tries, longest = int(env.get("MAX_ATTEMPTS") or 3), float(env.get("MAX_HOURS") or 0)
    files = archive.listing(first)
    total = sum(p.endswith("/media.json") for p in files)
    if not total:
        raise Stop(f"the archive has no clips from {first} on")   # empty is not done
    small = copy_small(archive, copy, files, work)

    shared = shared_state.Shared(env.get("SHARED", ""), os.path.join(home, "out", "done"), log)
    shared.sync()
    years = {p.split("/")[1] for p in files}
    # Only folders the archive has now: one it renamed or dropped must not hide the clip's new folder.
    there = {os.path.join(copy, os.path.dirname(p)) for p in files if p.endswith("/media.json")}
    set_aside_renamed(copy, there)
    todo = [c for c in assembly.clips([copy], years, need_audio=False, only=there)
            if not finished(home, shared, c["id"], tries) and not pieces.over_cap(c["hours"], longest)]
    waiting, need, no_sound, short = 0.0, [], 0, 0
    for c in todo:
        path = os.path.relpath(c["audio"], copy)
        size, sha, seconds = media(c)
        length = seconds / 3600 if seconds else c["hours"]
        if os.path.exists(c["audio"]) and size in (None, os.path.getsize(c["audio"])):
            waiting += length
        elif not size or path not in files or size != files[path][0]:
            no_sound += 1                      # none in the archive, or still being saved
        elif seconds is not None and seconds < MIN_SECONDS:
            short += 1
        else:
            need.append((c["date"], c["id"], path, c["audio"], files[path][0], sha, length))
    need.sort(reverse=True)
    got, hours, bad, low = 0, 0.0, [], False
    for _, vid, path, to, size, sha, length in need:
        if waiting and waiting + length > cap:
            break                              # strictly newest first: no skipping ahead
        if archive.left() <= 0:
            break
        if shutil.disk_usage(copy).free - size < floor:
            low = True
            break
        if not dry_run:
            try:
                copy_audio(archive, path, to, size, sha, work)
            except Stop as e:                  # one bad file does not hold up the others
                if got and archive.left() <= 0:
                    break                      # out of time, not a bad file
                bad.append(f"{vid}: {e}")
                log(f"  {vid}: {e}")
                if len(bad) >= 3:
                    break
                continue
        got, hours, waiting = got + 1, hours + length, waiting + length
    left = len(need) - got - len(bad)
    counts = (f"{total} clips from {first} on; small files new or changed: {small}; sound copied: {got} ({hours:.1f} h);"
              f" left for later: {left}; no sound yet: {no_sound}; too short: {short}")
    if bad:
        raise Stop(f"{len(bad)} sound file(s) not copied, first {bad[0]}; {counts}")
    if low:
        raise Stop(f"low disk; {counts}")
    return f"ok, {counts}"


def problem(env):
    """Why this machine is not set up for the copy, or None."""
    why = folders.problem(["SENATE_DIARIZE_HOME"], env=env)
    if why:
        return why
    if not env.get("ASSEMBLY_ARCHIVE"):
        return "ASSEMBLY_ARCHIVE is not set"
    copy = next((r for r in env.get("ASSEMBLY", "").split(":") if r), "")
    if not copy:
        return "ASSEMBLY is not set"
    try:
        with open(os.path.join(copy, folders.MARKER)) as f:
            role = f.read().strip()
    except OSError:
        role = ""
    return None if role == "assembly" else 'the Assembly copy folder is missing or has no .pipeline-folder marker ("assembly")'


def main(argv=None, env=None):
    p = argparse.ArgumentParser(description="Copy Assembly clips from the archive to this machine.")
    p.add_argument("--dry-run", action="store_true", help="copy the small files, only count the sound files")
    a = p.parse_args(argv)
    env = os.environ if env is None else env
    why = problem(env)
    if why:
        log(f"assembly copy: FAILED: {why}")
        print(why, file=sys.stderr, flush=True)
        return 2
    copy = next(r for r in env["ASSEMBLY"].split(":") if r)
    with open(os.path.join(copy, ".fetch.lock"), "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            log("assembly copy: another copy is running; not started")
            return BUSY
        try:
            log(f"assembly copy: {fetch(env, a.dry_run)}{' (dry run)' if a.dry_run else ''}")
            return 0
        except (Stop, OSError, ValueError, tarfile.TarError) as e:
            log(f"assembly copy: FAILED: {e}")
            return 1


if __name__ == "__main__":
    sys.exit(main())
