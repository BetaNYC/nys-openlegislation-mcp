"""Overnight batch: local words + voiceprints + names for every downloaded Senate video.
Order: floor sessions (newest year first), then committees and hearings, then the rest. Newest first.
Skips videos already named. Loops until the downloads finish and nothing is left.
Then checks guest names against official lists (verify_guests.py) and, for floor sessions with an
official transcript, lists civic dictionary candidates (dictionary_candidates.py).
Output per video: out/<id>.named.thr0.6.json, out/<id>.meta.json, out/<id>.manifest.json,
out/<id>.guests.json and, for floor sessions, out/<id>.dict.json. Log: run_all.log.

"Done" means delivered (#194):
  1. the steps finish;
  2. out/<id>.meta.json is written (the data key: session_year, event_date, calendar_year, chamber,
     kind, source_id), then out/<id>.manifest.json (every output file and its size). Both are
     written to a temporary name and renamed, so a reader never sees half a file;
  3. on a helper (SEND_TO set) the files are copied to the main machine, the manifest last, and
     out/<id>.delivery.json records whether that worked;
  4. only then is the video marked done, here and on the shared list.
A failed copy is retried at the next start, without transcribing again. At start the batch also
reconciles results from older versions: a finished video with no metadata or manifest gets them,
and an Assembly clip with voiceprints but no metadata is queued again.

A failed video is retried at later runs, MAX_ATTEMPTS times in all (default 3; out/<id>.failed
holds the count, the step and the reason), then it stays on the unresolved list. Every run ends
with one "unresolved:" log line and out/unresolved.json: failed videos, videos over MAX_HOURS,
videos too big for this machine, unsent results, years left out and roots it could not read.
It is written even when there is nothing to do.

Settings (environment):
  SENATE_DIARIZE_HOME  this folder (folders.py; set it in the job)
  SENATE_AUDIO_ROOT    the downloaded audio, one folder per calendar year (folders.py; set it in the job)
  YEARS     helper machines only: comma list of calendar years this helper takes. Falls back to a
            one-line years.txt next to this script. The main machine (no SEND_TO) takes every year
            folder it finds and says in the log that it ignored YEARS, so a stale setting can never
            hide a new year.
  SEND_TO   rsync target (host:path to the main machine's out/). Set it on a helper machine: after
            each video its out/<id>.* files are copied there, and the guest and dictionary steps are
            left to that machine. A helper must also set SHARED (it will not start without it).
  MAX_HOURS skip videos longer than this many hours (default: no limit). Skipped videos are written
            to LONG_BACKLOG (default out/long-backlog.txt), one line each, for a machine that can
            take them, and counted in the unresolved line. Not marked failed. With LONG_AUDIO=pieces
            it skips nothing: long audio is cut into pieces instead (pieces.over_cap, pieces.py).
  MAX_RSS_GB  hard memory cap per step (default: none). A step whose processes together use more
            than this many GB (memory footprint, GPU memory included; RSS only where the footprint
            cannot be read) is stopped, and the video gets out/<id>.toobig so this machine skips it
            and a bigger machine takes it. Not marked failed.
  MAX_ATTEMPTS  tries per video before it stays on the unresolved list (default 3).
  MAX_DELIVERY_ATTEMPTS  helper only: copies tried per finished video (default 5), then it stays
            on the unresolved list as unsent.
  ASSEMBLY  colon list of Granicus archive roots (folders holding sessions/, hearings/, events/).
            Adds Assembly clips to the queue, ids "asm-<clip_id>" (see assembly.py). They get words and
            voiceprints (asr, embed); naming waits for an Assembly voiceprint library.
            Output: out/asm-<clip>.asr.json, .titanetsent.*, .meta.json, .manifest.json.
  ASSEMBLY_CAPTIONS  "missing" (default): only clips without usable captions (none, pending or
            thin; see assembly.py); "all": every clip.
  SHARED    the finished list every machine shares (shared_state.py): host:/path or a local path,
            for example on the NAS. A video finished on any machine is skipped on all of them, and
            a video one machine is working on is left alone by the others. Unset: this machine's
            list only.
  YOUTUBE_LOCK  the downloader's lock file (youtube_lock.py). While a downloader holds it, an empty
            queue means "wait for downloads", not "all done".
  WAIT_SECONDS  how long to wait between looks while downloads run (default 300).
  PIPELINE_PYTHON  the Python that runs each step (default .venv/bin/python in this folder).
  STOP      touch <SENATE_DIARIZE_HOME>/STOP to finish the current video and exit (the file is removed).
Only one batch runs at a time on a machine (run_all.lock); a second start exits with code 10.
Each step runs as its own process, so the models leave memory between videos and the batch holds
nothing once it exits.

Every finished, failed, unsent or capped video adds one line to out/runs.jsonl: id, chamber, kind,
date, hours of audio, minutes taken, result and, for a failure, the step and the reason. It is the
record the pipeline learns from: which kinds of video fail, how long each kind takes, what to fix
next."""
import datetime as dt
import fcntl
import glob
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import assembly
import datakey
import folders
import pieces
import shared_state
import titles
import youtube_lock

BUSY = 10
NAMED = ".named.thr0.6.json"
MARKERS = (".failed", ".toobig", ".delivery.json", ".manifest.json", ".tmp")   # never in a bundle
ASM = {}            # id -> Assembly work item (assembly.clips)
LAST_FAIL = {}      # id -> (step, reason) of its last failed step
TRIED = set()       # ids that failed in this run: not picked again until the next run
OVER_CAP = {}       # id -> {"id", "chamber", "hours", "source"} skipped for MAX_HOURS this run
LEFT_OUT = {}       # calendar year -> count left out by a helper's YEARS
UNREADABLE = []     # roots that could not be read this run
SH = None           # shared_state.Shared, made in main()


def log(m):
    print(time.strftime("%F %T"), m, flush=True)


def configure(env=None, read_files=True):
    """Read the settings. At import it reads only the environment (no files), so importing this
    module touches nothing; main() and tests call it again with files allowed."""
    global H, A, PY, YEARS, YEARS_IGNORED, SEND_TO, MAX_HOURS, MAX_RSS_GB, MAX_ATTEMPTS, STOP
    global ASM_ROOTS, ASM_CAPTIONS, LONG_BACKLOG, WAIT_SECONDS, YT_LOCK, SHARED, MAX_DELIVERY, ENV
    env = os.environ if env is None else env
    ENV = dict(env)
    H = folders.diarize_home(env)
    A = folders.audio_root(env)
    PY = env.get("PIPELINE_PYTHON") or f"{H}/.venv/bin/python"
    SEND_TO = env.get("SEND_TO", "")
    years_file = f"{H}/years.txt"
    y = env.get("YEARS") or (open(years_file).read().strip() if read_files and os.path.exists(years_file) else "")
    setting = {s.strip() for s in y.split(",") if s.strip()}
    YEARS = setting if SEND_TO else set()
    YEARS_IGNORED = setting if not SEND_TO else set()
    MAX_HOURS = float(env.get("MAX_HOURS") or 0)
    MAX_RSS_GB = float(env.get("MAX_RSS_GB") or 0)
    MAX_ATTEMPTS = int(env.get("MAX_ATTEMPTS") or 3)
    MAX_DELIVERY = int(env.get("MAX_DELIVERY_ATTEMPTS") or 5)
    STOP = f"{H}/STOP"
    ASM_ROOTS = [r for r in env.get("ASSEMBLY", "").split(":") if r]
    ASM_CAPTIONS = env.get("ASSEMBLY_CAPTIONS", "missing")
    LONG_BACKLOG = env.get("LONG_BACKLOG") or f"{H}/out/long-backlog.txt"
    WAIT_SECONDS = float(env.get("WAIT_SECONDS") or 300)
    YT_LOCK = env.get("YOUTUBE_LOCK") or os.path.join(A, ".youtube.lock")
    SHARED = env.get("SHARED", "")


configure(read_files=False)


# --- small file helpers ---------------------------------------------------------------------------
def out(vid, ext):
    return f"{H}/out/{vid}{ext}"


def write_json_atomic(path, data):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def complete_json(path):
    """True if the file exists and parses: a step killed mid-write leaves half a file."""
    return read_json(path) is not None


def words_ok(vid):
    d = read_json(out(vid, ".asr.json"))
    return isinstance(d, dict) and isinstance(d.get("words"), list)


def emb_ok(vid):
    """Voiceprints are whole: a NumPy file, and the segment record embed_sentences.py writes after
    it (an object whose "windows" is a list, one window per voiceprint)."""
    try:
        with open(out(vid, ".titanetsent.emb.npy"), "rb") as f:
            magic = f.read(6)
    except OSError:
        return False
    seg = read_json(out(vid, ".titanetsent.seg.json"))
    return magic == b"\x93NUMPY" and isinstance(seg, dict) and isinstance(seg.get("windows"), list)


def named_ok(vid):
    d = read_json(out(vid, NAMED))
    return isinstance(d, dict) and isinstance(d.get("turns"), list)


AUDIO_EXTS = ("m4a", "webm", "opus", "mp3", "ogg", "aac", "mka")   # what yt-dlp's bestaudio can save
NO_AUDIO = []       # Senate ids on done.txt with no audio file, this run


# --- what is on disk ------------------------------------------------------------------------------
def year_dirs():
    return sorted((os.path.basename(d) for d in glob.glob(f"{A}/[12][0-9][0-9][0-9]") if os.path.isdir(d)),
                  reverse=True)


def done_ids(year):
    try:
        with open(f"{A}/{year}/done.txt") as f:
            return {l.split()[-1] for l in f if l.strip()}
    except FileNotFoundError:
        return set()


UNDATED = "0000-00-00"   # no stated date: sorts last, never names a transcript file


def video_info(year, vid):
    """(kind name, date or None, date source, title, hours) from the video's info.json. The date
    comes from the title only. The upload date is a guess (a session is often uploaded the next
    day): it is never the date, never picks an official transcript (upload_guess() reads it)."""
    info = read_json(f"{A}/{year}/{vid}.info.json", {})
    t = info.get("title", "")
    day = titles.title_date(t)
    return titles.title_kind(t), day, ("title" if day else None), t, (info.get("duration") or 0) / 3600


def upload_guess(year, vid):
    """yt-dlp's upload date, labeled a guess wherever it is written down."""
    return titles.upload_date(read_json(f"{A}/{year}/{vid}.info.json", {}))


def video_meta(year, vid):
    """(kind, date, title, hours): kind is the queue order, 0 floor, 1 committee or hearing, 2 other."""
    kind, day, _, t, hours = video_info(year, vid)
    return titles.QUEUE_ORDER[kind], day.isoformat() if day else UNDATED, t, hours


def find_year(vid):
    for year in year_dirs():
        if os.path.exists(f"{A}/{year}/{vid}.info.json"):
            return year
    return None


def attempts(vid):
    """How many times this video has failed. An old marker (a bare timestamp) counts as one."""
    if not os.path.exists(out(vid, ".failed")):
        return 0
    data = read_json(out(vid, ".failed"))
    return int(data.get("attempts", 1)) if isinstance(data, dict) else 1


def give_up(vid):
    return vid in TRIED or attempts(vid) >= MAX_ATTEMPTS


def bundle_files(vid):
    return sorted(f for f in glob.glob(f"{H}/out/{glob.escape(vid)}.*")
                  if not f.endswith(MARKERS) and ".tmp" not in os.path.basename(f))


def outputs_ok(vid):
    """The step outputs this kind of video must have, each whole (metadata not included)."""
    return words_ok(vid) and emb_ok(vid) and (assembly.is_assembly(vid) or named_ok(vid))


def bundle_complete(vid):
    return outputs_ok(vid) and complete_json(out(vid, ".meta.json"))


def audio_file(year, vid):
    for e in AUDIO_EXTS:
        p = f"{A}/{year}/{vid}.{e}"
        try:
            if os.path.getsize(p) > 0:            # a zero-byte file is a failed download
                return p
        except OSError:
            pass
    return None


def delivered(vid):
    """On a helper: the main machine has it. On the main machine: always."""
    return not SEND_TO or bool((read_json(out(vid, ".delivery.json")) or {}).get("sent"))


# --- the queue ------------------------------------------------------------------------------------
def queue():
    items = []
    OVER_CAP.clear()
    LEFT_OUT.clear()
    NO_AUDIO.clear()
    for year in year_dirs():
        ok = done_ids(year)
        for f in glob.glob(f"{A}/{year}/*.info.json"):
            vid = os.path.basename(f)[: -len(".info.json")]
            if vid not in ok:
                continue
            if SH.is_done(vid) or named_ok(vid) or give_up(vid) or os.path.exists(out(vid, ".toobig")):
                continue
            if not audio_file(year, vid):
                NO_AUDIO.append(vid)                  # downloaded, but no audio file: say so
                continue
            if YEARS and year not in YEARS:
                LEFT_OUT[year] = LEFT_OUT.get(year, 0) + 1
                continue
            kind, date, t, hours = video_meta(year, vid)
            if pieces.over_cap(hours, MAX_HOURS):
                OVER_CAP[vid] = {"id": vid, "chamber": "senate", "hours": round(hours, 2),
                                 "source": audio_file(year, vid)}
                continue
            items.append((kind, year, date, vid, t))
    for c in assembly.clips(ASM_ROOTS, None, ASM_CAPTIONS) if ASM_ROOTS else []:
        vid = c["id"]
        # done only with metadata: voiceprints alone (an interrupted run) do not block a retry.
        # An old version marked clips done before their metadata: a done mark with half the
        # outputs here is queued again (one done elsewhere has no outputs here and is skipped).
        if complete_json(out(vid, ".meta.json")) or give_up(vid) or os.path.exists(out(vid, ".toobig")):
            continue
        if SH.is_done(vid) and not os.path.exists(out(vid, ".asr.json")):
            continue
        if YEARS and c["year"] not in YEARS:
            LEFT_OUT[c["year"]] = LEFT_OUT.get(c["year"], 0) + 1
            continue
        if pieces.over_cap(c["hours"], MAX_HOURS):
            OVER_CAP[vid] = {"id": vid, "chamber": "assembly", "hours": round(c["hours"], 2), "source": c["audio"]}
            continue
        ASM[vid] = c
        items.append((c["kind"], c["year"], c["date"], vid, c["title"]))
    # floor first, newest year first, newest date first
    items.sort(key=lambda x: (x[0], -int(x[1] or 0), -int((x[2] or "0").replace("-", "") or 0)))
    return items


# --- running one step -----------------------------------------------------------------------------
def pid_footprint_bytes(pid):
    """A process's physical memory footprint in bytes (what Activity Monitor and `/usr/bin/time -l`
    call memory), or None if it cannot be read. On Apple Silicon it includes GPU (Metal) memory, which
    RSS leaves out: Whisper in MLX showed 0.85 GB RSS at a 12.4 GB footprint (#222). Read through
    macOS libproc (proc_pid_rusage, rusage_info_v2: ri_phys_footprint is the eighth 64-bit field after
    the 16-byte uuid)."""
    if sys.platform != "darwin":
        return None
    try:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        buf = ctypes.create_string_buffer(512)
        if lib.proc_pid_rusage(ctypes.c_int(pid), ctypes.c_int(2), buf) != 0:
            return None
        return int.from_bytes(buf.raw[16 + 7 * 8:16 + 8 * 8], sys.byteorder)
    except (OSError, AttributeError):
        return None


def group_memory_gb(pgid):
    """Memory used by every process in one process group, in GB: each process's footprint (GPU memory
    included), or its RSS where the footprint cannot be read."""
    o = subprocess.run(["ps", "-o", "pid=,rss=", "-g", str(pgid)], capture_output=True, text=True).stdout
    total = 0
    for line in o.splitlines():
        f = line.split()
        if len(f) != 2 or not (f[0].isdigit() and f[1].isdigit()):
            continue
        fp = pid_footprint_bytes(int(f[0]))
        total += fp if fp is not None else int(f[1]) * 1024
    return total / (1 << 30)


def run(cmd, vid, step):
    if not MAX_RSS_GB:
        r = subprocess.run(["nice", "-n", "10"] + cmd, cwd=H, capture_output=True, text=True)
    else:
        # own process group, so the cap counts helpers (ffmpeg) and stops them all together
        p = subprocess.Popen(["nice", "-n", "10"] + cmd, cwd=H, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, start_new_session=True)
        buf = []
        import threading
        t = threading.Thread(target=lambda: buf.append(p.stdout.read()), daemon=True)
        t.start()
        while p.poll() is None:
            gb = group_memory_gb(p.pid)
            if gb > MAX_RSS_GB:
                os.killpg(p.pid, 9)
                p.wait()
                LAST_FAIL[vid] = (step, f"memory cap {gb:.1f} GB")
                open(out(vid, ".toobig"), "w").write(f"{step} {gb:.1f} GB > {MAX_RSS_GB:g} GB\n")
                log(f"memory cap {vid} {step}: {gb:.1f} GB > {MAX_RSS_GB:g} GB; left for a bigger machine")
                return False
            time.sleep(2)
        t.join(5)
        r = subprocess.CompletedProcess(p.args, p.returncode, "".join(buf), "")
    if r.returncode:
        # a negative code is a signal: -9 is usually the system killing the process for memory
        why = f"killed by signal {-r.returncode}" if r.returncode < 0 else f"exit {r.returncode}"
        log(f"FAIL {vid} {step} ({why}): {(r.stderr or r.stdout)[-400:]}")
        LAST_FAIL[vid] = (step, f"{why}: {(r.stderr or r.stdout)[-200:].strip()}")
    return r.returncode == 0


def _downloads_running():
    """True while a downloader holds the YouTube lock (youtube_lock.py) on this machine."""
    return youtube_lock.is_held(YT_LOCK)


downloads_running = _downloads_running


def verify_missing():
    """Run the guest-name check for every named video that does not have one yet. Cheap: seconds each."""
    for f in sorted(glob.glob(f"{H}/out/*{NAMED}")):
        vid = os.path.basename(f)[: -len(NAMED)]
        if not os.path.exists(out(vid, ".guests.json")):
            if run([PY, "verify_guests.py", "--", vid], vid, "guests"):   # "--": ids can start with "-"
                refresh_manifest(vid)


def dictionary_missing():
    """Dictionary candidates for every named floor session that has an official transcript and no
    current out/<id>.dict.json. A .dict.json records the date it was made from ("date"); one made from
    another date (an older version's guess) is made again from the known date, or the export would
    leave that session out for good. Cheap: seconds each."""
    for info in sorted(glob.glob(f"{A}/[12][0-9][0-9][0-9]/*.info.json")):
        year, vid = info.split("/")[-2], os.path.basename(info)[: -len(".info.json")]
        if not os.path.exists(out(vid, NAMED)):
            continue
        kind, date, _, _ = video_meta(year, vid)
        made = read_json(out(vid, ".dict.json"), {})       # unreadable or missing: made again
        if isinstance(made, dict) and made.get("date") == date:
            continue
        steno = f"work/steno/steno_{date}.txt"
        if kind == 0 and date != UNDATED and os.path.exists(f"{H}/{steno}"):
            if run([PY, "dictionary_candidates.py", "--steno", steno, "--date", date, "--", vid], vid, "dictionary"):
                refresh_manifest(vid)


def record(vid, chamber, kind, date, hours, minutes, result):
    """One line per video in out/runs.jsonl (see the module docstring)."""
    row = {"at": time.strftime("%FT%T"), "id": vid, "chamber": chamber, "kind": kind, "date": date,
           "hours": round(hours, 2), "minutes": minutes, "result": result}
    if result not in ("ok", "unsent") and vid in LAST_FAIL:
        row["step"], row["reason"] = LAST_FAIL[vid]
    with open(f"{H}/out/runs.jsonl", "a") as f:
        f.write(json.dumps(row) + "\n")


def readable(path, seconds=20):
    """True if path can be listed within `seconds`. A job started by launchd can hang forever on a
    network share macOS has not allowed it to read (found 2026-12-21), with nothing in the log."""
    import threading
    box = []

    def look():
        try:
            box.append(os.listdir(path))
        except OSError:
            pass
    t = threading.Thread(target=look, daemon=True)
    t.start()
    t.join(seconds)
    return bool(box)


# --- metadata, manifest, delivery ----------------------------------------------------------------
META_VERSION = 3        # 3: event_date only from a stated date (title, Granicus), never a guess
KEY_FIELDS = ("chamber", "kind", "source_id", "event_date", "calendar_year", "session_year", "term_year")
LEGACY_FIELDS = ("year", "date")


def _iso_day(s):
    try:
        return dt.date.fromisoformat(str(s)) if s else None
    except ValueError:
        return None


KNOWN_DATE_SOURCES = ("title", "granicus")   # stated dates; anything else (upload, missing) is a guess


def date_known(m):
    """An event_date counts only with a stated source. Missing or guessed source = not known."""
    if m.get("event_date") is None:
        return True
    src = m.get("date_source")
    if src is None and assembly.is_assembly(m.get("id") or ""):
        src = "granicus"     # Assembly ids exist only for Granicus clip folders, named by their date
    return src in KNOWN_DATE_SOURCES


def meta_current(m):
    return (bool(m) and m.get("meta_version", 0) >= META_VERSION and all(k in m for k in KEY_FIELDS)
            and date_known(m))


def undated_meta(old, vid):
    """An old file whose date is not known, with no facts here to redo it: the same record, undated.
    The old date is kept only as upload_date_guess (never event_date, never published)."""
    t = old.get("title") or ""
    kind = old.get("kind") if isinstance(old.get("kind"), str) else titles.title_kind(t)
    chamber = old.get("chamber") or titles.chamber_of(t, "senate")
    m = {k: v for k, v in old.items() if k not in LEGACY_FIELDS}
    guess = old.get("event_date") or old.get("date")
    m.update(meta_version=META_VERSION, date_source=None,
             **datakey.record_key(chamber=chamber, kind=kind, event_date=None, vid=old.get("id") or vid))
    if _iso_day(guess):
        m.setdefault("upload_date_guess", str(guess))
    legacy = {k: old[k] for k in LEGACY_FIELDS if k in old}
    if legacy:
        m["legacy"] = {**(old.get("legacy") or {}), **legacy}
    return m


def fresh_meta(vid, old=None):
    """The metadata this version writes, or None if the facts are not here."""
    if assembly.is_assembly(vid):
        c = ASM.get(vid)
        if c:
            day = _iso_day(c["date"])
            return {"meta_version": META_VERSION, "id": vid, "title": c["title"], "hours": c["hours"],
                    "caption_status": c["caption_status"], "date_source": "granicus" if day else None,
                    "clip_dir": os.path.relpath(c["dir"], os.path.dirname(os.path.dirname(os.path.dirname(c["dir"])))),
                    **datakey.record_key(chamber=titles.chamber_of(c["title"], "assembly"), kind=c["kind_name"],
                                         event_date=day, vid=vid)}
        if not old:
            return None
        # No clip folder here: the old metadata's own Granicus date is a stated date.
        t = old.get("title") or ""
        day = (_iso_day(old.get("event_date")) or _iso_day(old.get("date"))) if date_known(
            {**old, "event_date": old.get("event_date") or old.get("date")}) else None
        return {"meta_version": META_VERSION, "id": vid, "date_source": "granicus" if day else None,
                **datakey.record_key(chamber=titles.chamber_of(t, "assembly"), kind=titles.title_kind(t),
                                     event_date=day, vid=vid)}
    year = find_year(vid)
    if not year:
        return None
    kind, day, src, t, hours = video_info(year, vid)
    meta = {"meta_version": META_VERSION, "id": vid, "title": t, "hours": round(hours, 2), "date_source": src,
            **datakey.record_key(chamber=titles.chamber_of(t, "senate"), kind=kind, event_date=day, vid=vid)}
    guess = None if day else upload_guess(year, vid)
    if guess:
        meta["upload_date_guess"] = guess.isoformat()   # a guess: not event_date, not published
    return meta


def merge_meta(old, new):
    """An older file upgraded: the data key from this version (an old stated date fills a gap; an
    old guessed one does not), every other known old value kept, old bare fields under "legacy"."""
    if not old:
        return new
    m = dict(new)
    guessed = not date_known({**old, "event_date": old.get("event_date") or old.get("date")})
    if m.get("event_date") is None and not guessed:
        day = _iso_day(old.get("event_date"))
        if day:
            m.update(datakey.record_key(chamber=m["chamber"], kind=m["kind"], event_date=day, vid=old.get("id") or m["id"]))
    legacy = {k: old[k] for k in LEGACY_FIELDS if k in old}
    if "kind" in old and not isinstance(old["kind"], str):
        legacy["kind"] = old["kind"]
    for k, v in old.items():
        if k in KEY_FIELDS or k in LEGACY_FIELDS or k in ("meta_version", "date_source", "legacy") or v is None:
            continue
        m[k] = v
    if guessed and m.get("event_date") is None and old.get("event_date"):
        m.setdefault("upload_date_guess", old["event_date"])
    if legacy or old.get("legacy"):
        m["legacy"] = {**(old.get("legacy") or {}), **legacy}
    return m


def write_meta(vid):
    """out/<id>.meta.json with the data key (datakey.py). Written once; an older file that lacks
    fields (or carries a guessed date) is upgraded in place, keeping its known values."""
    path = out(vid, ".meta.json")
    old = read_json(path)
    if meta_current(old):
        return True
    new = fresh_meta(vid, old)
    if new is None:
        if old is None:
            return False
        if not date_known({**old, "event_date": old.get("event_date") or old.get("date")}):
            write_json_atomic(path, undated_meta(old, vid))   # a guessed date is never kept as known
        return True                 # otherwise an old file the facts here cannot upgrade stays as it is
    write_json_atomic(path, merge_meta(old, new))
    return True


def write_manifest(vid):
    files = [{"name": os.path.basename(f), "bytes": os.path.getsize(f)} for f in bundle_files(vid)]
    cur = read_json(out(vid, ".manifest.json"))
    if cur and cur.get("files") == files:
        return                       # unchanged: a second reconcile writes nothing
    write_json_atomic(out(vid, ".manifest.json"), {"id": vid, "files": files})


def refresh_manifest(vid):
    """A step that runs after a video is finished (guest check, dictionary candidates) adds a file:
    list it in the manifest the same night, so the next run's reconcile has nothing to rewrite."""
    if os.path.exists(out(vid, ".manifest.json")) and bundle_complete(vid):
        write_manifest(vid)


def send(vid):
    """Helper machine: copy this video's results to the main machine, the manifest last.
    True only if both copies worked."""
    files = bundle_files(vid)
    for batch in (files, [out(vid, ".manifest.json")]):
        if not batch:
            continue
        r = subprocess.run(["rsync", "-a"] + batch + [SEND_TO], capture_output=True, text=True)
        if r.returncode:
            log(f"FAIL {vid} send: {(r.stderr or '')[-300:]}")
            return False
    return True


def deliver(vid):
    """Send if this is a helper, record the result, and mark done only once delivered."""
    if SEND_TO:
        prev = read_json(out(vid, ".delivery.json")) or {}
        ok = send(vid)
        write_json_atomic(out(vid, ".delivery.json"), {"sent": ok, "attempts": int(prev.get("attempts", 0)) + 1,
                                                       "at": time.strftime("%FT%T"), "to": "SEND_TO"})
        if not ok:
            return False
    SH.mark_done(vid)
    return True


def finish(vid):
    """After the steps: check the outputs, then metadata, manifest, delivery, done."""
    if not outputs_ok(vid):
        LAST_FAIL[vid] = ("check", "a step output is missing or not whole")
        return "failed"
    if not write_meta(vid):
        LAST_FAIL[vid] = ("meta", "no info.json or clip folder for the metadata")
        return "failed"
    write_manifest(vid)
    return "ok" if deliver(vid) else "unsent"


def reconcile():
    """At start: finish what older versions left half done, once. Never deletes anything.
    Nothing is certified unless every output is whole (outputs_ok)."""
    ids = {os.path.basename(f)[: -len(NAMED)] for f in glob.glob(f"{H}/out/*{NAMED}")}
    ids |= {os.path.basename(f)[: -len(".meta.json")] for f in glob.glob(f"{H}/out/{assembly.PREFIX}*.meta.json")}
    # Assembly clips an old version finished (words and voiceprints) without metadata
    for c in assembly.clips(ASM_ROOTS, None, "all") if ASM_ROOTS else []:
        vid = c["id"]
        if not meta_current(read_json(out(vid, ".meta.json"))) and words_ok(vid) and emb_ok(vid):
            ASM[vid] = c
            if write_meta(vid):
                ids.add(vid)
    for vid in sorted(ids):
        if not write_meta(vid) and not assembly.is_assembly(vid):   # also upgrades old metadata
            continue                     # no info.json here (a helper's copy): leave it
        if not bundle_complete(vid):
            continue
        write_manifest(vid)
        if SEND_TO and not os.path.exists(out(vid, ".delivery.json")):
            write_json_atomic(out(vid, ".delivery.json"), {"sent": False, "attempts": 0,
                                                           "at": time.strftime("%FT%T"), "to": "SEND_TO"})
        if delivered(vid) and not SH.is_done(vid):
            SH.mark_done(vid)


backfill_done = reconcile   # the old name


def deliver_pending():
    """Helper: send results whose earlier copy failed. Returns how many are still unsent."""
    left = 0
    for f in sorted(glob.glob(f"{H}/out/*.delivery.json")):
        vid = os.path.basename(f)[: -len(".delivery.json")]
        if delivered(vid) or not bundle_complete(vid):
            continue
        if int((read_json(f) or {}).get("attempts", 0)) >= MAX_DELIVERY:
            left += 1                       # listed as unsent; a person decides
            continue
        if deliver(vid):
            log(f"sent {vid} (retry)")
        else:
            left += 1
    return left


def report_unresolved():
    """out/unresolved.json, LONG_BACKLOG and one log line. Written every run, even with no work."""
    failed = []
    for f in sorted(glob.glob(f"{H}/out/*.failed")):
        vid = os.path.basename(f)[: -len(".failed")]
        if attempts(vid) >= MAX_ATTEMPTS and not SH.is_done(vid):
            d = read_json(f)
            failed.append({"id": vid, "attempts": attempts(vid),
                           **({k: d.get(k) for k in ("step", "reason", "at")} if isinstance(d, dict) else {})})
    unsent = [os.path.basename(f)[: -len(".delivery.json")] for f in sorted(glob.glob(f"{H}/out/*.delivery.json"))
              if SEND_TO and not delivered(os.path.basename(f)[: -len(".delivery.json")])]
    toobig = [os.path.basename(f)[: -len(".toobig")] for f in sorted(glob.glob(f"{H}/out/*.toobig"))]
    u = {"at": time.strftime("%FT%T"), "failed": failed, "over_max_hours": sorted(OVER_CAP.values(), key=lambda x: x["id"]),
         "too_big": toobig, "unsent": unsent, "no_audio": sorted(NO_AUDIO), "left_out_by_years": dict(sorted(LEFT_OUT.items())),
         "years_ignored": sorted(YEARS_IGNORED), "unreadable_roots": list(UNREADABLE)}
    os.makedirs(f"{H}/out", exist_ok=True)
    write_json_atomic(f"{H}/out/unresolved.json", u)
    if OVER_CAP or os.path.exists(LONG_BACKLOG):
        tmp = f"{LONG_BACKLOG}.{os.getpid()}.tmp"
        with open(tmp, "w") as fh:
            for x in u["over_max_hours"]:
                fh.write(f"{x['id']}\t{x['chamber']}\t{x['hours']}\t{x['source']}\n")
        os.replace(tmp, LONG_BACKLOG)
    log(f"unresolved: {len(failed)} failed after {MAX_ATTEMPTS} tries, {len(OVER_CAP)} over MAX_HOURS"
        f"{' (listed in ' + LONG_BACKLOG + ')' if OVER_CAP else ''}, {len(toobig)} too big, {len(unsent)} unsent, {len(NO_AUDIO)} with no audio file"
        + (f", left out by YEARS: {u['left_out_by_years']}" if LEFT_OUT else "")
        + (f", unreadable: {', '.join(UNREADABLE)}" if UNREADABLE else ""))
    return u


def mark_failed(vid):
    step, reason = LAST_FAIL.get(vid, ("", ""))
    write_json_atomic(out(vid, ".failed"), {"attempts": attempts(vid) + 1, "at": time.strftime("%F %T"),
                                            "step": step, "reason": reason})
    TRIED.add(vid)


# --- one video ------------------------------------------------------------------------------------
def process(pick):
    kind, year, date, vid, title = pick
    t0 = time.time()
    log(f"start {vid} [{title}]")
    if assembly.is_assembly(vid):
        c = ASM[vid]
        chamber, hours = "assembly", c["hours"]
        ok = (
            (words_ok(vid)
             or run([PY, "asr.py", vid, year, "--src", c["audio"], "--chamber", "assembly"], vid, "asr"))
            and run([PY, "embed_sentences.py", vid, "titanet"], vid, "embed")
        )
        note = " (assembly)"
    else:
        chamber, hours = "senate", video_meta(year, vid)[3]
        steno = f"work/steno/steno_{date}.txt"
        args = ["name.py", "--emb", "titanetsent", "--thr", "0.6", "--use-lib", "out/lib_floor.npz", "--quiet"]
        used_steno = kind == 0 and date != UNDATED and os.path.exists(f"{H}/{steno}")   # a stated date only
        if used_steno:
            args += ["--steno", steno]
        ok = (
            (words_ok(vid) or run([PY, "asr.py", vid, year, "--src", audio_file(year, vid) or ""], vid, "asr"))
            and (emb_ok(vid) or run([PY, "embed_sentences.py", vid, "titanet"], vid, "embed"))
            # "--" before the id: YouTube ids can start with "-", which argparse reads as an option
            and run([PY] + args + ["--", vid], vid, "name")
        )
        if ok and not named_ok(vid):
            log(f"FAIL {vid} name: exited 0 but wrote no usable output")   # never loop on the same video
            LAST_FAIL[vid] = ("name", "exited 0 but wrote no usable output")
            ok = False
        note = " (steno)" if used_steno else ""
    toobig = os.path.exists(out(vid, ".toobig"))   # memory cap: not a failure, not sent
    result = finish(vid) if ok else "toobig" if toobig else "failed"
    if result == "failed":
        mark_failed(vid)
    mins = round((time.time() - t0) / 60, 1)
    record(vid, chamber, kind, date, hours, mins, result)
    log(f"{result} {vid} {mins} min{note}")
    return result


# --- the run --------------------------------------------------------------------------------------
def main():
    # the pipeline folder: unset, missing or unmarked -> say which setting, make nothing. (The audio
    # folder is checked in _main, which records it in unresolved.json for the morning status.)
    why = folders.problem(["SENATE_DIARIZE_HOME"], env=ENV)
    if why:
        log(f"FAIL {why}; not started")
        print(why, file=sys.stderr, flush=True)
        return 2
    os.makedirs(f"{H}/out", exist_ok=True)
    with open(f"{H}/run_all.lock", "a") as lockf:
        try:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            log("another batch is already running on this machine (run_all.lock); exiting")
            return BUSY
        try:
            return _main()
        finally:
            fcntl.flock(lockf, fcntl.LOCK_UN)


def _main():
    global SH
    TRIED.clear()
    UNREADABLE.clear()
    if SEND_TO and not SHARED:
        log("FAIL a helper (SEND_TO set) needs SHARED: the main machine takes every year, and only the"
            " shared claims stop both machines from working on the same video; not started")
        return 2
    why = folders.problem(["SENATE_AUDIO_ROOT"], env=ENV)
    if why:
        log(f"FAIL Senate audio folder: {why}; nothing run")
        print(why, file=sys.stderr, flush=True)
        UNREADABLE.append(A)
        report_unresolved()
        return 2
    if SH is None or getattr(SH, "done_dir", None) != f"{H}/out/done":
        SH = shared_state.Shared(SHARED, f"{H}/out/done", log)
    log(f"run_all start (years: {','.join(sorted(YEARS)) or 'all'}{', helper' if SEND_TO else ''}"
        f"{', shared list' if SH.shared else ''})")
    if YEARS_IGNORED:
        log(f"YEARS={','.join(sorted(YEARS_IGNORED))} ignored: the main machine (no SEND_TO) takes every year")
    for r in list(ASM_ROOTS):
        if not readable(r):
            log(f"cannot read Assembly folder {r} within 20 s (a macOS permission for network volumes, or"
                f" the share is down); Assembly clips skipped this run")
            ASM_ROOTS.remove(r)
            UNREADABLE.append(r)
    reconcile()
    if SEND_TO:
        deliver_pending()
    SH.sync()
    waiting = rescanned = False
    while True:
        if os.path.exists(STOP):
            os.remove(STOP)
            log("stopped (STOP file)")
            break
        if not SEND_TO:
            verify_missing()
            dictionary_missing()
        SH.sync()
        q = queue()
        pick = next((x for x in q if SH.claim(x[3])), None)
        if q and pick is None:
            log(f"all {len(q)} queued videos are finished or being worked on elsewhere")
            q = []
        if not q:
            if not downloads_running():
                if not rescanned:
                    rescanned = True        # the last download may have landed after the scan
                    continue
                log("all done")
                break
            if not waiting:
                log("queue empty; waiting for downloads to finish")
                waiting = True
            time.sleep(WAIT_SECONDS)
            continue
        waiting = rescanned = False
        process(pick)
    report_unresolved()
    return 0


if __name__ == "__main__":
    folders.require()   # unset folder settings: exit 2 before anything is made
    configure()
    sys.exit(main())
