"""One lock and one cooldown for every job that downloads from YouTube with the same login.

Two downloaders on one login at once invite a bot check. Every such job (the nightly Senate
downloader here, and any other channel job on the same machine) holds this lock while it
downloads, and respects the cooldown file before it starts.

  YOUTUBE_LOCK      the lock file (default <SENATE_AUDIO_ROOT>/.youtube.lock). Keep it on a local
                    disk: file locks on network shares are not reliable. The lock is an exclusive
                    flock(2), so it is released by the system if a job crashes. The download itself
                    holds it too: if the job is killed outright, the lock stays held until its
                    download ends. The file is never deleted; it holds the current owner (pid, start
                    time, job name) for people.
  YOUTUBE_COOLDOWN  JSON {"until": epoch seconds, "reason": ..., "blocks": n}. A job that starts
                    before "until" does nothing and says so. A normal finish sets a short gap
                    (GAP_SECONDS, default 600); a bot check sets a longer back-off (2, 4, 8, 12 h).

From another program or shell script, run the job under the lock:
  python3 youtube_lock.py --job channel-archive -- <command> <args...>
Exit 10: another job holds the lock. Exit 11: cooling down. Exit 130: interrupted (the command is
stopped too). Otherwise the command's exit code.
  python3 youtube_lock.py --held      exit 0 if some job holds the lock now, 1 if not.
A command run this way sees YOUTUBE_LOCK_HELD in its environment, so a script can re-run itself
under the lock when that is unset (get_2025.sh does).
"""
from __future__ import annotations

import contextlib
import fcntl
import functools
import json
import os
import signal
import subprocess
import sys
import time

GAP_SECONDS = 600
BACKOFF = (7200, 14400, 28800, 43200)
BUSY, COOLING = 10, 11


class Busy(Exception):
    code = BUSY


class Cooling(Exception):
    code = COOLING


def _audio_root() -> str:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import folders
    return folders.audio_root()


def default_lock() -> str:
    return os.environ.get("YOUTUBE_LOCK") or os.path.join(
        _audio_root(), ".youtube.lock")


def default_cooldown() -> str:
    return os.environ.get("YOUTUBE_COOLDOWN") or os.path.join(
        _audio_root(), ".youtube.cooldown")


def read_cooldown(path: str) -> dict:
    try:
        return json.load(open(path))
    except (OSError, ValueError):
        return {}


def write_cooldown(path: str, data: dict):
    tmp = f"{path}.tmp{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def cooldown_left(path: str, now: float | None = None) -> float:
    now = time.time() if now is None else now
    return max(0.0, float(read_cooldown(path).get("until", 0)) - now)


def block(path: str, reason: str, now: float | None = None) -> float:
    """Record a bot check: back off longer each time in a row. Returns the back-off in seconds."""
    now = time.time() if now is None else now
    cur = read_cooldown(path)
    n = int(cur.get("blocks", 0)) + 1
    wait = BACKOFF[min(n, len(BACKOFF)) - 1]
    write_cooldown(path, {"until": now + wait, "reason": reason, "blocks": n})
    return wait


def is_held(lock: str) -> bool:
    """Read-only: a missing lock file means nobody holds it (nothing is created)."""
    try:
        f = open(lock, "r")
    except FileNotFoundError:
        return False
    with f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True
        fcntl.flock(f, fcntl.LOCK_UN)
        return False


def owner(lock: str) -> str:
    try:
        return open(lock).read().strip() or "unknown"
    except OSError:
        return "unknown"


def run_holding(f, cmd, capture_output=False, **kw) -> subprocess.CompletedProcess:
    """subprocess.run, but the command holds the open lock file f too, and has its own process group:
    if this process is stopped, the whole group (a wrapped script and its yt-dlp) stops with it; if it
    is killed outright, the lock is held for as long as the download goes on."""
    if capture_output:
        kw.update(stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    p = subprocess.Popen(cmd, pass_fds=(f.fileno(),), start_new_session=True, **kw)
    try:
        out, err = p.communicate()
    except BaseException:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(p.pid, signal.SIGKILL)
        p.wait()
        raise
    return subprocess.CompletedProcess(cmd, p.returncode, out, err)


def stop_on_sigterm():
    """SIGTERM ends the program like Ctrl-C, so the download is stopped and the lock file tidied."""
    signal.signal(signal.SIGTERM, lambda *a: (_ for _ in ()).throw(KeyboardInterrupt()))


@contextlib.contextmanager
def hold(lock: str | None = None, cooldown: str | None = None, job: str = "download",
         gap: float = GAP_SECONDS, now=time.time):
    """Hold the lock for the body. Raises Cooling or Busy instead of waiting. Yields the function that
    starts a download under it (run_holding).
    On a normal exit, starts the short gap unless the body set a longer back-off."""
    lock, cooldown = lock or default_lock(), cooldown or default_cooldown()
    left = cooldown_left(cooldown, now())
    if left > 0:
        raise Cooling(f"YouTube cooldown for {int(left)} s more ({read_cooldown(cooldown).get('reason', '')})")
    os.makedirs(os.path.dirname(lock) or ".", exist_ok=True)
    f = open(lock, "a+")
    try:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise Busy(f"another YouTube job holds the lock: {owner(lock)}") from None
        left = cooldown_left(cooldown, now())      # again: the last holder may have just set one
        if left > 0:
            fcntl.flock(f, fcntl.LOCK_UN)
            raise Cooling(f"YouTube cooldown for {int(left)} s more ({read_cooldown(cooldown).get('reason', '')})")
        os.environ["YOUTUBE_LOCK_HELD"] = lock       # children (a wrapped script) know they hold it
        f.seek(0)
        f.truncate()
        f.write(json.dumps({"job": job, "pid": os.getpid(), "started": int(now())}) + "\n")
        f.flush()
        ok = False
        try:
            yield functools.partial(run_holding, f)
            ok = True
        finally:
            cur = read_cooldown(cooldown)
            if float(cur.get("until", 0)) <= now() + gap:
                # a clean finish resets the back-off count; an error keeps it
                write_cooldown(cooldown, {"until": now() + gap, "reason": f"gap after {job}",
                                          "blocks": 0 if ok else int(cur.get("blocks", 0))})
            f.seek(0)
            f.truncate()
            os.environ.pop("YOUTUBE_LOCK_HELD", None)
    finally:
        f.close()       # frees the lock, unless a command started under it is still running


def main(argv=None) -> int:
    import argparse
    p = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    p.add_argument("--lock")
    p.add_argument("--cooldown")
    p.add_argument("--job", default="download")
    p.add_argument("--gap", type=float, default=GAP_SECONDS)
    p.add_argument("--held", action="store_true", help="exit 0 if some job holds the lock now")
    p.add_argument("cmd", nargs=argparse.REMAINDER)
    a = p.parse_args(argv)
    lock = a.lock or default_lock()
    if a.held:
        return 0 if is_held(lock) else 1
    cmd = a.cmd[1:] if a.cmd[:1] == ["--"] else a.cmd
    if not cmd:
        p.error("give a command after --")
    try:
        with hold(lock, a.cooldown, a.job, a.gap) as run:
            return run(cmd).returncode
    except (Busy, Cooling) as e:
        print(e, file=sys.stderr)
        return e.code
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    stop_on_sigterm()
    sys.exit(main())
