"""Offline test kit for the audio pipeline (#191, Tier 0).

Every test runs in a scratch folder that stands in for a machine's home:

  <scratch>/home/audio/<calendar year>/          audio, urls.txt, done.txt   (SENATE_AUDIO_ROOT)
  <scratch>/home/pipeline/                       scripts, out/, logs          (SENATE_DIARIZE_HOME)
  <scratch>/bin/                                 recording stubs, first on PATH
  <scratch>/calls.jsonl                          one line per stub call: tool, argv, cwd
  <scratch>/scenario.json                        what each stub does (listing rows, failures)

Guards:
  * Inside `with scratch.guard():` any file write, rename, delete or mkdir outside the scratch
    folder raises PathEscape, any network connection raises NetworkBlocked, and starting a
    network tool (ssh, rsync, git, gh, yt-dlp, curl, osascript) that is not a scratch stub raises
    PathEscape. Python's audit hooks do this, so it also covers code the test did not write.
  * env() gives a child process HOME = the scratch home, PATH = stubs first, a frozen New York
    clock (PIPELINE_FAKE_NOW), the host zone TZ if this process has one (the rollover rehearsal
    runs under TZ=UTC and TZ=America/New_York) and no inherited credentials (names with KEY, TOKEN, SECRET,
    PASSWORD, COOKIE or AUTH are dropped).
  * check_calls() fails if any stub was handed a path outside the scratch folder.
  * sandboxed(cmd) wraps a child process (the real wrappers: nightly.sh, download.py, ...) in the
    macOS sandbox: it cannot write outside the scratch folder or open any network connection,
    whatever it is configured to do. The audit-hook guard covers only this Python process, so
    every test that runs a real wrapper runs it sandboxed. Where sandbox-exec is missing (not
    macOS) SANDBOXED is False and sandboxed() skips the test: a wrapper never runs without it.

Stubs (one program, many names) read scenario.json:
  yt-dlp  --flat-playlist: prints scenario["listing"] rows (id, title), honoring
          --playlist-start/--playlist-end; scenario["listing_fail"] = "timeout" | "bot" |
          "partial:<n>" makes it fail (partial prints n rows first).
          download: scenario["download"][id] = "ok" (default) | "timeout" | "bot" | "private";
          "ok" writes <id>.m4a (tiny generated audio), <id>.info.json and the archive line.
  rsync   exit scenario["rsync"] (default 0); on 0 it copies to a local destination.
  git/gh  record and succeed (git clone makes the folder; git diff --quiet says "no change").
  ssh, curl, scp: always fail (there is no network in tests).
  osascript, terminal-notifier: record and succeed (notifications).
"""
from __future__ import annotations

import contextlib
import datetime as dt
import fcntl
import io
import json
import os
import shutil
import stat
import sys
import tempfile
import unittest
import wave

sys.dont_write_bytecode = True   # importing under the guard must not write __pycache__ files

HERE = os.path.dirname(os.path.abspath(__file__))
NETWORK_TOOLS = {"ssh", "scp", "rsync", "git", "gh", "yt-dlp", "curl", "osascript", "terminal-notifier"}
STUBS = sorted(NETWORK_TOOLS)
SECRET_WORDS = ("KEY", "TOKEN", "SECRET", "PASSWORD", "COOKIE", "AUTH", "CREDENTIAL")


SANDBOX_EXEC = "/usr/bin/sandbox-exec"
SANDBOXED = os.path.exists(SANDBOX_EXEC)


NO_SANDBOX = "needs the macOS sandbox (sandbox-exec): the real scripts never run without it"


class PathEscape(AssertionError):
    pass


class NetworkBlocked(AssertionError):
    pass


def tiny_audio(seconds: float = 0.2) -> bytes:
    """A valid, tiny mono WAV (silence). The heavy steps are stubbed, so its content is moot."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(b"\0\0" * int(8000 * seconds))
    return buf.getvalue()


def npy(rows: int = 1, dims: int = 2) -> bytes:
    """A whole NumPy file of float32 zeros, as np.save writes it (these tests run without NumPy)."""
    head = f"{{'descr': '<f4', 'fortran_order': False, 'shape': ({rows}, {dims}), }}"
    head += " " * (-(len(head) + 11) % 64) + "\n"
    return b"\x93NUMPY\x01\x00" + len(head).to_bytes(2, "little") + head.encode() + bytes(4 * rows * dims)


# --- the audit-hook guard ------------------------------------------------------------------------
_ACTIVE: list[str] = []          # scratch roots currently guarded (a stack)
_HOOKED = False
_WRITE_FLAGS = os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_APPEND | os.O_TRUNC


def _fd_path(fd: int) -> str:
    if sys.platform == "darwin":
        return os.fsdecode(fcntl.fcntl(fd, fcntl.F_GETPATH, bytes(1024)).rstrip(b"\0"))
    return os.readlink(f"/proc/self/fd/{fd}")


def _inside(path, root, dir_fd=-1) -> bool:
    """dir_fd: the open folder a relative path starts from (-1 or None: the working folder)."""
    if isinstance(path, int):
        return True              # an already-open descriptor
    path = os.fsdecode(path)
    base = os.getcwd() if os.path.isabs(path) or dir_fd in (-1, None) else _fd_path(dir_fd)
    p = os.path.realpath(os.path.join(base, path))
    return p == root or p.startswith(root + os.sep) or p == os.devnull


# Calls that change the file system -> (where a path is in the call's arguments, where its folder is).
# A link is checked at both ends: a link made outside is a write there, and one to outside opens a way out.
_CHANGES = {"os.mkdir": [(0, 2)], "os.remove": [(0, 1)], "os.rmdir": [(0, 1)], "os.chmod": [(0, 2)],
            "os.truncate": [(0, None)], "os.utime": [(0, 3)], "shutil.rmtree": [(0, 1)],
            "os.symlink": [(0, 2), (1, 2)], "os.link": [(0, 2), (1, 3)], "os.rename": [(0, 2), (1, 3)]}


def _hook(event, args):
    if not _ACTIVE:
        return
    root = _ACTIVE[-1]
    if event == "open":
        path, mode, flags = args
        writing = (isinstance(mode, str) and any(c in mode for c in "wax+")) or \
                  (isinstance(flags, int) and flags & _WRITE_FLAGS)
        if writing and path is not None and not _inside(path, root):
            raise PathEscape(f"write outside scratch: {path}")
    elif event in _CHANGES:
        if event == "os.symlink":            # a relative target starts from the link's own folder
            src, dst = map(os.fsdecode, args[:2])
            args = (os.path.join(os.path.dirname(dst), src), *args[1:])
        for i, fd in _CHANGES[event]:
            if not _inside(args[i], root, args[fd] if fd is not None and fd < len(args) else -1):
                raise PathEscape(f"{event} outside scratch: {args[i]}")
    elif event in ("socket.connect", "socket.getaddrinfo", "socket.sendto"):
        raise NetworkBlocked(f"network use in a test: {event} {args[1] if len(args) > 1 else ''}")
    elif event == "subprocess.Popen":
        exe, argv = args[0], args[1]
        first = os.fsdecode(exe if exe else (argv[0] if isinstance(argv, (list, tuple)) else str(argv).split()[0]))
        if os.path.basename(first) in NETWORK_TOOLS and not _inside(shutil.which(first) or first, root):
            raise PathEscape(f"network tool outside scratch: {first}")


def sandbox(cmd: list, root: str) -> list:
    """cmd, run so that it cannot write outside root or use the network; no sandbox here: skips the test."""
    if not SANDBOXED:
        raise unittest.SkipTest(NO_SANDBOX)
    profile = ('(version 1)(allow default)(deny network-outbound)(deny network-bind)'
               f'(deny file-write* (require-not (require-any (subpath "{os.path.realpath(root)}") (literal "/dev/null")'
               ' (literal "/dev/tty") (literal "/dev/dtracehelper") (regex #"^/dev/fd/"))))')
    return [SANDBOX_EXEC, "-p", profile, *cmd]


# --- the scratch folder --------------------------------------------------------------------------
class Scratch:
    def __init__(self, now: str = "2027-01-06T21:00:00-05:00"):
        self._tmp = tempfile.TemporaryDirectory(prefix="audio-testkit-")
        self.root = os.path.realpath(self._tmp.name)
        self.home = os.path.join(self.root, "home")
        self.audio = os.path.join(self.home, "audio")
        self.diar = os.path.join(self.home, "pipeline")
        self.bin = os.path.join(self.root, "bin")
        self.calls_file = os.path.join(self.root, "calls.jsonl")
        self.scenario_file = os.path.join(self.root, "scenario.json")
        self.now = now
        for d in (self.audio, os.path.join(self.diar, "out"), os.path.join(self.diar, "work"), self.bin):
            os.makedirs(d, exist_ok=True)
        for d, role in ((self.audio, "audio"), (self.diar, "pipeline")):    # what the install step writes
            open(os.path.join(d, ".pipeline-folder"), "w").write(role + "\n")
        self.scenario({})
        self._write_stubs()

    # context manager: cleans up the scratch folder
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        self._tmp.cleanup()

    @contextlib.contextmanager
    def guard(self):
        global _HOOKED
        if not _HOOKED:
            sys.addaudithook(_hook)
            _HOOKED = True
        _ACTIVE.append(self.root)
        old_env = dict(os.environ)
        os.environ.clear()
        os.environ.update(self.env())
        try:
            yield self
        finally:
            _ACTIVE.pop()
            os.environ.clear()
            os.environ.update(old_env)

    def sandboxed(self, cmd: list) -> list:
        """cmd, run so that it cannot write outside the scratch folder or use the network."""
        return sandbox(cmd, self.root)

    def inside(self, path) -> bool:
        return _inside(path, self.root)

    def env(self, **extra) -> dict:
        keep = {k: v for k, v in os.environ.items()
                if k in ("LANG", "LC_ALL", "TMPDIR", "USER", "LOGNAME", "SHELL", "TZ")
                and not any(w in k.upper() for w in SECRET_WORDS)}
        keep.update(
            HOME=self.home,
            PATH=f"{self.bin}:/usr/bin:/bin",
            SENATE_AUDIO_ROOT=self.audio,
            SENATE_DIARIZE_HOME=self.diar,
            YOUTUBE_LOCK=os.path.join(self.root, "youtube.lock"),
            YOUTUBE_COOLDOWN=os.path.join(self.root, "youtube.cooldown"),
            PIPELINE_FAKE_NOW=self.now,
            PYTHONDONTWRITEBYTECODE="1",
            STUB_CALLS=self.calls_file,
            STUB_SCENARIO=self.scenario_file,
            PACE_SECONDS="0",
            YOUTUBE_GAP_SECONDS="0",
            MIN_FREE_GB="0",          # the host's free disk must not decide a test; one test sets it
            WAIT_SECONDS="0.05",
        )
        keep.update({k: str(v) for k, v in extra.items()})
        return keep

    # --- scenario and stubs ----------------------------------------------------------------------
    def scenario(self, data: dict | None = None, **changes) -> dict:
        cur = {} if data is not None else json.load(open(self.scenario_file))
        cur.update(data or {})
        cur.update(changes)
        with open(self.scenario_file, "w") as f:
            json.dump(cur, f)
        return cur

    def _write_stubs(self):
        prog = os.path.join(self.bin, "_stub.py")
        shutil.copy(os.path.join(HERE, "testkit_stub.py"), prog)
        for name in STUBS:
            p = os.path.join(self.bin, name)
            with open(p, "w") as f:
                f.write(f'#!/bin/sh\nexec "{sys.executable}" -B "{prog}" {name} "$@"\n')
            os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    def calls(self, tool: str | None = None) -> list[dict]:
        try:
            rows = [json.loads(l) for l in open(self.calls_file) if l.strip()]
        except FileNotFoundError:
            return []
        return [r for r in rows if tool is None or r["tool"] == tool]

    def check_calls(self):
        """Fail if a stub was handed an absolute path outside the scratch folder."""
        for c in self.calls():
            for a in c["argv"]:
                for part in str(a).replace("=", " ").split():
                    if part.startswith("/") and not self.inside(part):
                        raise PathEscape(f"{c['tool']} got a path outside scratch: {part}")

    # --- fixtures --------------------------------------------------------------------------------
    def year_dir(self, year) -> str:
        d = os.path.join(self.audio, str(year))
        os.makedirs(d, exist_ok=True)
        return d

    def add_video(self, year, vid, title, hours=1.0, downloaded=True, upload_date=None):
        """A downloaded Senate video: <id>.m4a, <id>.info.json and its done.txt line."""
        d = self.year_dir(year)
        info = {"id": vid, "title": title, "duration": int(hours * 3600)}
        if upload_date:
            info["upload_date"] = upload_date
        with open(os.path.join(d, f"{vid}.info.json"), "w") as f:
            json.dump(info, f)
        if downloaded:
            with open(os.path.join(d, f"{vid}.m4a"), "wb") as f:
                f.write(tiny_audio())
            with open(os.path.join(d, "done.txt"), "a") as f:
                f.write(f"youtube {vid}\n")

    def add_clip(self, root, kind_dir, date, clip_id, hours=1.0, captions="no"):
        """An Assembly clip folder as pipeline/archive writes it."""
        d = os.path.join(root, kind_dir, date[:4], f"{date}-test-c{clip_id}")
        os.makedirs(d, exist_ok=True)
        with open(os.path.join(d, "audio.mp3"), "wb") as f:
            f.write(tiny_audio())
        h, m = int(hours), int(round((hours - int(hours)) * 60))
        with open(os.path.join(d, "media.json"), "w") as f:
            json.dump({"clip_id": clip_id, "date": date, "name": f"Test {kind_dir} {date}",
                       "kind": kind_dir, "captions": captions,
                       "listed_duration": f"{h:02d}h {m:02d}m"}, f)
        return d


def ny(iso: str) -> dt.datetime:
    """A frozen New York time for injectable clocks."""
    from datakey import NY
    t = dt.datetime.fromisoformat(iso)
    return t if t.tzinfo else t.replace(tzinfo=NY)
