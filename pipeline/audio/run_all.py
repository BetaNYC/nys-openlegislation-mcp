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
videos too big for this machine, unsent results, saved videos without their sound or their
.info.json, finished videos whose sound file was replaced, guest-name and dictionary steps that failed, years left out and roots it could not read;
and, apart from those, the failed videos that will be tried again ("retrying"). It is written even
when there is nothing to do.

The words name the sound file they were made from, the voiceprints and names the words file. A step's
output is used again only while that still fits, so an unfinished video whose sound file was replaced is
transcribed anew. A finished one is left as it is and listed ("sound_replaced"): a person decides, and
starts it with `run_all.py --redo <id>` (redo()). Files from before this was recorded (2026) say nothing and are
taken as they are.

"Finished" is judged on the files, not on the done mark: a video marked done whose outputs here are
only partly there or not whole is queued again (repair).

Exit codes: 0 everything here is finished; 7 the run ended but some of it is not (see the unresolved
line); 2 a folder or setting is missing; 10 another batch is running; anything else, it broke.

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

Every finished, failed, unsent or capped video adds one line to out/runs.jsonl: id, the data key as in
its metadata (chamber, kind, source_id, event_date, calendar_year, session_year, term_year), hours of
audio, minutes taken, result and, for a failure, the step and the reason. It is the
record the pipeline learns from: which kinds of video fail, how long each kind takes, what to fix
next."""
import ast
import datetime as dt
import fcntl
import glob
import hashlib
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

BUSY, UNFINISHED = 10, 7
NAMED = ".named.thr0.6.json"
MARKERS = (".failed", ".toobig", ".delivery.json", ".manifest.json", ".tmp")   # never in a bundle
ASM = {}            # id -> Assembly work item (assembly.clips)
LAST_FAIL = {}      # id -> (step, reason) of its last failed step
TRIED = set()       # ids that failed in this run: not picked again until the next run
OVER_CAP = {}       # id -> {"id", "chamber", "hours", "source"} skipped for MAX_HOURS this run
LEFT_OUT = {}       # calendar year -> count left out by a helper's YEARS
UNREADABLE = []     # roots that could not be read this run
WANTED = set()      # ids this machine still has to finish, by its last look: queued, or out of tries
STEP_FAILED = {}    # (id, step) -> reason: a step after the video was finished that failed this run
WORDS = {}          # id -> (size and time of its words file, what words() says of it)
REPLACED = set()    # unfinished ids whose words were made from another sound file, by the last look
SOUND_REPLACED = [] # finished ones: for a person
WHOLE = {}          # id -> the size and time of its output files when they were last found whole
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


def words(vid):
    """The words file: is it whole, its content hash, and the sound file it was made from (None in a file
    from before that was recorded). Read again only when the file changed."""
    path = out(vid, ".asr.json")
    try:
        st = os.stat(path)
        sig = st.st_size, st.st_mtime_ns
        if WORDS.get(vid, (None,))[0] != sig:
            with open(path, "rb") as f:
                data = f.read()
            try:
                d = json.loads(data)
            except ValueError:
                d = None
            d = d if isinstance(d, dict) else {}
            source = {k: d.get(k) for k in ("source_sha256", "source_bytes", "source_mtime_ns")}
            WORDS[vid] = sig, {"ok": isinstance(d.get("words"), list), "sha": hashlib.sha256(data).hexdigest(),
                               "source": source if source["source_sha256"] else None}
        return WORDS[vid][1]
    except OSError:
        return {"ok": False, "sha": None, "source": None}


def words_ok(vid):
    return words(vid)["ok"]


def of_these_words(vid, made):
    """Whether a later step's output (its record) was made from the words that are here now. One with no
    record is older than the record: right for words that have none either, too old for words that do."""
    w = words(vid)
    return made["asr_sha256"] == w["sha"] if made.get("asr_sha256") else not w["source"]


def sound_replaced(vid, src):
    """True if its sound file is not the one the words were made from. No sound file, or words with no record:
    not known, so not replaced."""
    was = words(vid)["source"]
    try:
        return bool(was and src) and not pieces.is_that_sound(src, was)
    except OSError:
        return False


def voiceprint_rows(path):
    """How many voiceprints a file holds, or None unless it is what embed_sentences.py saves, whole: a
    NumPy 1.0 file, a table of float32 row by row, with every byte its header promises. (The batch
    itself runs without NumPy, so this reads the header.)"""
    try:
        with open(path, "rb") as f:
            if f.read(8) != b"\x93NUMPY\x01\x00":
                return None
            head = ast.literal_eval(f.read(int.from_bytes(f.read(2), "little")).decode("latin-1"))
            rows, width = head["shape"]
            whole = (head["descr"] == "<f4" and head["fortran_order"] is False and rows >= 0 and width > 0
                     and os.fstat(f.fileno()).st_size == f.tell() + 4 * rows * width)
    except (OSError, ValueError, SyntaxError, TypeError, KeyError):
        return None
    return rows if whole else None


def emb_ok(vid):
    """Voiceprints are whole: a complete table with one row per window of the segment record
    embed_sentences.py writes next to it (an object whose "windows" is a list), the two written together,
    from the words that are here."""
    seg, npy = read_json(out(vid, ".titanetsent.seg.json")), out(vid, ".titanetsent.emb.npy")
    windows = seg.get("windows") if isinstance(seg, dict) else None
    if not isinstance(windows, list) or voiceprint_rows(npy) != len(windows) or not of_these_words(vid, seg):
        return False
    try:
        return not seg.get("npy_sha256") or seg["npy_sha256"] == pieces.file_sha256(npy)
    except OSError:
        return False                    # gone since


def named_ok(vid):
    d = read_json(out(vid, NAMED))
    return isinstance(d, dict) and isinstance(d.get("turns"), list) and of_these_words(vid, d)


NO_AUDIO = []       # Senate ids on done.txt with no audio file, this run
NO_INFO = []        # the same with audio but no readable .info.json: no title, date or length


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


def info_json(year, vid):
    """What yt-dlp saved about the video, or {} when that is missing or not an object."""
    info = read_json(f"{A}/{year}/{vid}.info.json")
    return info if isinstance(info, dict) else {}


def video_info(year, vid):
    """(kind name, date or None, date source, title, hours) from the video's info.json. The date
    comes from the title only. The upload date is a guess (a session is often uploaded the next
    day): it is never the date, never picks an official transcript (upload_guess() reads it)."""
    info = info_json(year, vid)
    t = info.get("title", "")
    day = titles.title_date(t)
    return titles.title_kind(t), day, ("title" if day else None), t, (info.get("duration") or 0) / 3600


def upload_guess(year, vid):
    """yt-dlp's upload date, labeled a guess wherever it is written down."""
    return titles.upload_date(info_json(year, vid))


def video_meta(year, vid):
    """(kind, date, title, hours): kind is the queue order, 0 floor, 1 committee or hearing, 2 other."""
    kind, day, _, t, hours = video_info(year, vid)
    return titles.QUEUE_ORDER[kind], day.isoformat() if day else UNDATED, t, hours


def find_year(vid):
    """The year folder that speaks for this video (pieces.source_dir), or None."""
    d = pieces.source_dir(A, vid)
    return os.path.basename(d) if d else None


def attempts(vid):
    """How many times this video has failed. An old marker (a bare timestamp) counts as one."""
    if not os.path.exists(out(vid, ".failed")):
        return 0
    data = read_json(out(vid, ".failed"))
    return int(data.get("attempts", 1)) if isinstance(data, dict) else 1


def give_up(vid):
    return vid in TRIED or attempts(vid) >= MAX_ATTEMPTS


def bundle_files(vid):
    return sorted(f for f in glob.glob(glob.escape(f"{H}/out/{vid}.") + "*")
                  if not f.endswith(MARKERS) and ".tmp" not in os.path.basename(f))


def outputs_ok(vid):
    """The step outputs this kind of video must have, each whole (metadata not included)."""
    return words_ok(vid) and emb_ok(vid) and (assembly.is_assembly(vid) or named_ok(vid))


def bundle_complete(vid):
    """Every output is whole, the metadata too. The queue asks this about every video before each one
    it starts, so files that have not changed since they were found whole are not read again."""
    seen = []
    for ext in (".asr.json", ".titanetsent.emb.npy", ".titanetsent.seg.json", ".meta.json", NAMED):
        try:
            st = os.stat(out(vid, ext))
            seen.append((st.st_size, st.st_mtime_ns))
        except OSError:
            seen.append(None)
    if WHOLE.get(vid) == seen:
        return True
    ok = outputs_ok(vid) and complete_json(out(vid, ".meta.json"))
    if ok:
        WHOLE[vid] = seen
    return ok


def finished(vid):
    """Nothing left to do here: whole on this machine, or marked done by the machine that has it.
    On the main machine a done mark next to only some of the files proves nothing (an old version, a
    lost file): not finished. A result a helper sent is whole here before it is marked done.
    A helper's own folder says nothing about a done video: its result is on the main machine, and what
    is here may be a copied named file, metadata made from that, or a try that was cut off."""
    if bundle_complete(vid):
        return True
    return SH.is_done(vid) and (bool(SEND_TO) or not any(os.path.exists(out(vid, e)) for e in (
        ".asr.json", ".titanetsent.emb.npy", ".titanetsent.seg.json", NAMED, ".meta.json", ".manifest.json")))


def audio_file(year, vid):
    return pieces.sound_file(f"{A}/{year}", vid)


def delivered(vid):
    """On a helper: the main machine has it. On the main machine: always."""
    return not SEND_TO or bool((read_json(out(vid, ".delivery.json")) or {}).get("sent"))


def left_for_a_person(vid, src):
    """Note a replaced sound file. True if the video was finished once: then it is not done again by itself,
    because its guest check, dictionary candidates and published transcript belong to the old sound.
    (A helper leaves a video marked done alone: the main machine has it, and looks at its own files.)"""
    if (SEND_TO and SH.is_done(vid)) or not sound_replaced(vid, src):
        return False
    if SH.is_done(vid) or any(os.path.exists(out(vid, e)) for e in (".manifest.json", ".manifest.json.tmp", ".guests.json")):
        SOUND_REPLACED.append(vid)
        return True
    REPLACED.add(vid)
    return False


# --- the queue ------------------------------------------------------------------------------------
def queue():
    items = []
    OVER_CAP.clear()
    LEFT_OUT.clear()
    NO_AUDIO.clear()
    NO_INFO.clear()
    WANTED.clear()
    REPLACED.clear()
    SOUND_REPLACED.clear()
    seen = set()
    for year in year_dirs():
        for vid in sorted(done_ids(year)):            # the download archive, not the files that happen to be here
            if vid in seen or vid in SOUND_REPLACED:
                continue                              # in a newer year's folder too, and that one speaks for it
            if words(vid)["source"] and left_for_a_person(vid, pieces.source_sound(A, vid)):
                continue
            if finished(vid) or os.path.exists(out(vid, ".toobig")):
                continue
            if not audio_file(year, vid):
                NO_AUDIO.append(vid)                  # downloaded, but no audio file: say so
                continue
            if not info_json(year, vid):
                NO_INFO.append(vid)
                continue
            seen.add(vid)
            if YEARS and year not in YEARS:
                LEFT_OUT[year] = LEFT_OUT.get(year, 0) + 1
                continue
            kind, date, t, hours = video_meta(year, vid)
            if pieces.over_cap(hours, MAX_HOURS):
                OVER_CAP[vid] = {"id": vid, "chamber": "senate", "hours": round(hours, 2),
                                 "source": audio_file(year, vid)}
                continue
            WANTED.add(vid)
            if give_up(vid):
                continue
            items.append((kind, year, date, vid, t))
    for c in assembly.clips(ASM_ROOTS, None, ASM_CAPTIONS) if ASM_ROOTS else []:
        vid = c["id"]
        if left_for_a_person(vid, c["audio"]):
            continue
        if finished(vid) or os.path.exists(out(vid, ".toobig")):
            continue
        if YEARS and c["year"] not in YEARS:
            LEFT_OUT[c["year"]] = LEFT_OUT.get(c["year"], 0) + 1
            continue
        if pieces.over_cap(c["hours"], MAX_HOURS):
            OVER_CAP[vid] = {"id": vid, "chamber": "assembly", "hours": round(c["hours"], 2), "source": c["audio"]}
            continue
        ASM[vid] = c
        WANTED.add(vid)
        if give_up(vid):
            continue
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


def after_step(cmd, vid, step, made):
    """A step that runs once a video is finished. It cannot undo that, so a failure is kept for the
    report, and the step is tried again at the next run, not before every video of this one."""
    if (vid, step) in STEP_FAILED:
        return
    if run(cmd, vid, step) and made():
        refresh_manifest(vid)
    else:
        STEP_FAILED[vid, step] = LAST_FAIL.pop(vid, (step, "exited 0 but wrote no usable output"))[1]


def verify_missing():
    """Run the guest-name check for every named video that does not have one yet. Cheap: seconds each."""
    for f in sorted(glob.glob(f"{H}/out/*{NAMED}")):
        vid = os.path.basename(f)[: -len(NAMED)]
        if not complete_json(out(vid, ".guests.json")):
            after_step([PY, "verify_guests.py", "--", vid], vid, "guests",   # "--": ids can start with "-"
                       lambda: complete_json(out(vid, ".guests.json")))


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

        def current():                                     # unreadable or missing: made again
            made = read_json(out(vid, ".dict.json"), {})
            return isinstance(made, dict) and made.get("date") == date
        if current():
            continue
        steno = f"work/steno/steno_{date}.txt"
        if kind == 0 and date != UNDATED and os.path.exists(f"{H}/{steno}"):
            after_step([PY, "dictionary_candidates.py", "--steno", steno, "--date", date, "--", vid], vid,
                       "dictionary", current)


def record(vid, hours, minutes, result):
    """One line per video in out/runs.jsonl (see the module docstring)."""
    meta = read_json(out(vid, ".meta.json"))
    if not meta_current(meta):                        # a failed video has none yet
        meta = fresh_meta(vid) or {}
    row = {"at": time.strftime("%FT%T"), "id": vid, **{k: meta.get(k) for k in KEY_FIELDS},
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
    if not year or not info_json(year, vid):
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
    """At start: finish what older versions or a cut-off run left half done, once. Deletes nothing but the
    converted sound of finished videos (clear_sound).
    Nothing is certified unless every output is whole (outputs_ok)."""
    ids = {os.path.basename(f)[: -len(NAMED)] for f in glob.glob(f"{glob.escape(H)}/out/*{NAMED}")}
    ids |= {os.path.basename(f)[: -len(".meta.json")] for f in glob.glob(f"{glob.escape(H)}/out/{assembly.PREFIX}*.meta.json")}
    # Assembly clips an old version finished (words and voiceprints) without metadata
    clip_sound = {}
    for c in assembly.clips(ASM_ROOTS, None, "all") if ASM_ROOTS else []:
        vid = c["id"]
        clip_sound[vid] = c["audio"]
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
        clear_sound(vid, clip_sound.get(vid) or pieces.source_sound(A, vid))     # a run cut off right after the last step, or an older version, left it
        if SEND_TO and not os.path.exists(out(vid, ".delivery.json")):
            write_json_atomic(out(vid, ".delivery.json"), {"sent": False, "attempts": 0,
                                                           "at": time.strftime("%FT%T"), "to": "SEND_TO"})
        if delivered(vid) and not SH.is_done(vid):
            SH.mark_done(vid)


backfill_done = reconcile   # the old name


def deliver_pending():
    """Helper: send results whose earlier copy failed. Returns how many are still unsent."""
    left = 0
    for vid in unsent():
        if not bundle_complete(vid):
            continue
        if int((read_json(out(vid, ".delivery.json")) or {}).get("attempts", 0)) >= MAX_DELIVERY:
            left += 1                       # listed as unsent; a person decides
            continue
        if deliver(vid):
            log(f"sent {vid} (retry)")
        else:
            left += 1
    return left


def unsent():
    """Helper: finished videos whose results the main machine does not have yet. One marked done is
    there already, whoever finished it; its old record here is left as it is."""
    ids = [os.path.basename(f)[: -len(".delivery.json")] for f in sorted(glob.glob(f"{H}/out/*.delivery.json"))]
    return [vid for vid in ids if not delivered(vid) and not SH.is_done(vid)]


def failures():
    """(out of tries, to be tried again): the videos with a .failed marker that are still this machine's
    to finish. One that is not wanted any more (too big for this machine, an Assembly clip whose captions
    came) is in neither. With a folder that cannot be read nobody can tell, so there every marker counts,
    except for a clip that a folder this run did read has, and does not want done.
    A video that waits for a claim with no machine's name in it (stopped between making the claim file
    and writing the name) is to be tried again too: nobody is working on it."""
    failed, retrying, known = [], [], set()
    if UNREADABLE and A not in UNREADABLE:            # the Senate side was read, and these roots
        known = {c["id"] for c in assembly.clips(ASM_ROOTS, None, "all", need_audio=False)}
    for f in sorted(glob.glob(f"{H}/out/*.failed")):
        vid = os.path.basename(f)[: -len(".failed")]
        if finished(vid) or os.path.exists(out(vid, ".toobig")) or not (
                vid in WANTED or A in UNREADABLE or (UNREADABLE and assembly.is_assembly(vid) and vid not in known)):
            continue
        d = read_json(f)
        (failed if attempts(vid) >= MAX_ATTEMPTS else retrying).append({
            "id": vid, "attempts": attempts(vid),
            **({k: d.get(k) for k in ("step", "reason", "at")} if isinstance(d, dict) else {})})
    listed = {x["id"] for x in failed + retrying}
    retrying += [{"id": vid, "attempts": attempts(vid), "step": "claim",
                  "reason": f"its claim names no machine; free again {shared_state.CLAIM_HOURS} h after it was made"}
                 for vid in sorted((SH.unnamed & WANTED) - listed) if not finished(vid)]
    return failed, retrying


def report_unresolved():
    """out/unresolved.json, LONG_BACKLOG and one log line. Written every run, even with no work."""
    failed, retrying = failures()
    waiting = unsent()
    toobig = [os.path.basename(f)[: -len(".toobig")] for f in sorted(glob.glob(f"{H}/out/*.toobig"))]
    steps = [{"id": vid, "step": step, "reason": why} for (vid, step), why in sorted(STEP_FAILED.items())]
    u = {"at": time.strftime("%FT%T"), "failed": failed, "retrying": retrying, "steps_failed": steps, "over_max_hours": sorted(OVER_CAP.values(), key=lambda x: x["id"]),
         "too_big": toobig, "unsent": waiting, "no_audio": sorted(NO_AUDIO), "no_info": sorted(NO_INFO), "sound_replaced": sorted(SOUND_REPLACED),
         "left_out_by_years": dict(sorted(LEFT_OUT.items())),
         "years_ignored": sorted(YEARS_IGNORED), "unreadable_roots": list(UNREADABLE)}
    os.makedirs(f"{H}/out", exist_ok=True)
    write_json_atomic(f"{H}/out/unresolved.json", u)
    if OVER_CAP or os.path.exists(LONG_BACKLOG):
        tmp = f"{LONG_BACKLOG}.{os.getpid()}.tmp"
        with open(tmp, "w") as fh:
            for x in u["over_max_hours"]:
                fh.write(f"{x['id']}\t{x['chamber']}\t{x['hours']}\t{x['source']}\n")
        os.replace(tmp, LONG_BACKLOG)
    log(f"unresolved: {len(failed)} failed after {MAX_ATTEMPTS} tries, {len(retrying)} failed and to be tried again,"
        f" {len(OVER_CAP)} over MAX_HOURS"
        f"{' (listed in ' + LONG_BACKLOG + ')' if OVER_CAP else ''}, {len(toobig)} too big, {len(waiting)} unsent, {len(NO_AUDIO)} with no audio file,"
        f" {len(NO_INFO)} with no .info.json, {len(SOUND_REPLACED)} finished with a replaced sound file, {len(steps)} guest or dictionary steps failed"
        + (f", left out by YEARS: {u['left_out_by_years']}" if LEFT_OUT else "")
        + (f", unreadable: {', '.join(UNREADABLE)}" if UNREADABLE else ""))
    return u


def mark_failed(vid):
    step, reason = LAST_FAIL.get(vid, ("", ""))
    write_json_atomic(out(vid, ".failed"), {"attempts": attempts(vid) + 1, "at": time.strftime("%F %T"),
                                            "step": step, "reason": reason})
    TRIED.add(vid)


# --- one video ------------------------------------------------------------------------------------
def words_and_voices(vid, year, src, *more):
    """The words, then the voiceprints: each only if it is not whole yet."""
    asr = [PY, "asr.py", vid, year, "--src", src, *more]
    if (not words_ok(vid) or vid in REPLACED) and not run(asr, vid, "asr"):
        return False
    if emb_ok(vid):
        return True
    # New voiceprints must come from the very sound the words came from. If the converted sound is gone (clear_sound)
    # or is not provably that one, it is made again, and must then be the one the words name. Older words name none.
    source, why = words(vid)["source"], ""
    fits = lambda: pieces.wav_made_from(f"{H}/work/{vid}.wav", source)      # noqa: E731
    if not source:
        why = "its words do not say which sound file they came from"
    elif not fits():
        if not run(asr + ["--convert-only"], vid, "sound"):
            return False
        if not fits():
            why = "its sound file is not the one its words came from"
    if why:
        why += ", so new voiceprints may not fit them; a person looks (run_all.py --redo)"
        log(f"FAIL {vid} sound: {why}")
        LAST_FAIL[vid] = ("sound", why)
        return False
    return run([PY, "embed_sentences.py", vid, "titanet"], vid, "embed")


def clear_sound(vid, src):
    """A finished video needs its converted sound no more (about 115 MB an hour). It is made again from the
    original (src), with the same bytes, whenever a step needs it. So it goes only while the original is there and
    is the one it was made from: it can be the only copy left. The original and the saved pieces stay."""
    wav, names = f"{H}/work/{vid}.wav", []
    if not os.path.exists(wav) or pieces.can_be_made_again(wav, src):
        names = [wav, wav + ".json"]
    else:
        log(f"{vid}: its converted sound stays: no original here that it was surely made from")
    store = f"{H}/work/{vid}.pieces"                        # one folder per setting and sound (pieces.Store)
    for d, _, _ in os.walk(store) if not os.path.islink(store) else ():
        names += [f"{d}/current.wav", f"{d}/retry.wav"]
    for f in names + [n + ".part" for n in {wav, wav + ".json", *names}]:          # .part: a conversion that was cut off
        try:
            os.remove(f)
        except FileNotFoundError:
            pass
        except OSError as e:
            log(f"WARN {vid}: its converted sound stays: {e}")


def process(pick):
    kind, year, date, vid, title = pick
    t0 = time.time()
    replaced = vid in REPLACED
    log(f"start {vid} [{title}]" + (" (its sound file was replaced: transcribed anew)" if replaced else ""))
    if os.path.exists(out(vid, ".manifest.json")):
        # a repair: with no manifest every reader waits (the export keeps what it published) until finish()
        os.replace(out(vid, ".manifest.json"), out(vid, ".manifest.json.tmp"))
    if assembly.is_assembly(vid):
        c = ASM[vid]
        hours, src = c["hours"], c["audio"]
        ok = words_and_voices(vid, year, src, "--chamber", "assembly")
        note = " (assembly)"
    else:
        hours, src = video_meta(year, vid)[3], audio_file(year, vid) or ""
        steno = f"work/steno/steno_{date}.txt"
        session = datakey.session_clock.session_year_for_date(date) if date != UNDATED else None    # the year folder is a guess
        args = ["name.py", *(["--session", str(session)] if session else []), "--emb", "titanetsent", "--thr", "0.6", "--use-lib", "out/lib_floor.npz", "--quiet"]
        used_steno = kind == 0 and date != UNDATED and os.path.exists(f"{H}/{steno}")   # a stated date only
        if used_steno:
            args += ["--steno", steno]
        ok = (
            words_and_voices(vid, year, src)
            # "--" before the id: YouTube ids can start with "-", which argparse reads as an option
            and run([PY] + args + ["--", vid], vid, "name")
        )
        if ok and not named_ok(vid):
            log(f"FAIL {vid} name: exited 0 but wrote no usable output")   # never loop on the same video
            LAST_FAIL[vid] = ("name", "exited 0 but wrote no usable output")
            ok = False
        note = " (steno)" if used_steno else ""
        made = (read_json(out(vid, NAMED)).get("result") or {}) if ok else {}
        if made.get("senators") == 0:
            note += f" (WARN no senator named: {f'work/senators.json has none for session {session}' if session else 'no stated date'})"
        if "voice_library" in made:
            note += " (WARN voice library not used: it was made with another voice model; build a new one)"
    toobig = os.path.exists(out(vid, ".toobig"))   # memory cap: not a failure, not sent
    result = finish(vid) if ok else "toobig" if toobig else "failed"
    if result == "failed":
        mark_failed(vid)
    elif result == "ok" and os.path.exists(out(vid, ".failed")):
        os.replace(out(vid, ".failed"), out(vid, ".failed.tmp"))      # its tries are over: a later redo starts afresh
    if result not in ("failed", "toobig"):
        clear_sound(vid, src)
    mins = round((time.time() - t0) / 60, 1)
    record(vid, hours, mins, result)
    log(f"{result} {vid} {mins} min{note}")
    return result


def sound_opens(path):
    try:
        with open(path, "rb") as f:
            return bool(f.read(1))
    except OSError:
        return False


def clip_sound_fits(clip):
    """Whether an Assembly clip's media.json, if it gives its sound file's content hash, means the file that is there."""
    sha = (((read_json(os.path.join(clip["dir"], "media.json")) or {}).get("files") or {}).get("mp3") or {}).get("sha256")
    return not sha or sha == pieces.file_sha256(clip["audio"])


def redo(vid):
    """`run_all.py --redo <id>`, by a person: a finished video is to be done again from the sound file that is
    there now. Its files go to out/replaced/ (nothing is deleted) and the next batch makes them anew. The
    manifest goes first, so the export waits and keeps what it published; the words go last, after everything
    made from them. So cut off anywhere, old guests never stand next to new words, and it is just run again.
    The metadata stays (without it the export takes the video as removed), with the length read again."""
    clip = next((c for c in assembly.clips(ASM_ROOTS, None, ASM_CAPTIONS) if c["id"] == vid), None) if ASM_ROOTS else None
    year = find_year(vid)
    if year and not (vid in done_ids(year) and audio_file(year, vid) and info_json(year, vid)):
        year = None                     # the batch would not take it
    if clip:
        src, hours = clip["audio"], clip["hours"]
    elif year:
        src, hours = audio_file(year, vid), video_meta(year, vid)[3]
    if not vid.strip():
        why = "no id given"
    elif not clip and folders.problem(["SENATE_AUDIO_ROOT"], env=ENV):
        why = folders.problem(["SENATE_AUDIO_ROOT"], env=ENV)
    elif SEND_TO:
        why = "this is a helper; run it on the main machine"
    elif not os.path.exists(out(vid, ".asr.json")):
        why = "it has no words here; the next batch does it anyway"
    elif not clip and not year:
        why = "the batch could not do it again: no sound file with its .info.json, or no Assembly clip that is still to be transcribed"
    elif pieces.over_cap(hours, MAX_HOURS):
        why = f"the batch would leave it out: {hours:.1f} hours is over MAX_HOURS"
    elif not sound_opens(src):
        why = f"its sound file cannot be read: {src}"
    elif clip and not clip_sound_fits(clip):
        why = f"media.json names another sound file, so the export would hold the new words: put the new file's own media.json next to {src}"
    else:
        why = None
    if why:
        log(f"redo {vid}: not started: {why}")
        return 1
    if clip:
        ASM[vid] = clip
    aside = f"{H}/out/replaced/{vid}-{time.strftime('%Y%m%d-%H%M%S')}"
    os.makedirs(aside, exist_ok=True)
    stays = [out(vid, e) for e in (".asr.json", ".meta.json", ".date-review.json")]
    first = [out(vid, e) for e in (".manifest.json", ".manifest.json.tmp", ".failed", ".failed.tmp", ".toobig")]
    for f in [f for f in first if os.path.exists(f)] + [f for f in bundle_files(vid) if f not in stays]:
        os.replace(f, os.path.join(aside, os.path.basename(f)))
    old, new = read_json(out(vid, ".meta.json")), fresh_meta(vid)
    if new:
        write_json_atomic(out(vid, ".meta.json"), merge_meta({k: v for k, v in old.items() if k != "hours"} if isinstance(old, dict) else {}, new))
    os.replace(out(vid, ".asr.json"), os.path.join(aside, f"{vid}.asr.json"))
    log(f"redo {vid}: its files are in {aside}; the next batch does it again")
    return 0


# --- the run --------------------------------------------------------------------------------------
def main(again=None):
    """The batch, or with an id: redo() that video. Never both at once (run_all.lock)."""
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
            return _main() if again is None else redo(again)
        finally:
            fcntl.flock(lockf, fcntl.LOCK_UN)


def _main():
    global SH
    TRIED.clear()
    UNREADABLE.clear()
    STEP_FAILED.clear()
    WHOLE.clear()
    if SEND_TO and not SHARED:
        log("FAIL a helper (SEND_TO set) needs SHARED: the main machine takes every year, and only the"
            " shared claims stop both machines from working on the same video; not started")
        return 2
    if SH is None or getattr(SH, "done_dir", None) != f"{H}/out/done":
        SH = shared_state.Shared(SHARED, f"{H}/out/done", log)      # before any report: it asks what is done
    why = folders.problem(["SENATE_AUDIO_ROOT"], env=ENV)
    if why:
        log(f"FAIL Senate audio folder: {why}; nothing run")
        print(why, file=sys.stderr, flush=True)
        UNREADABLE.append(A)
        report_unresolved()
        return 2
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
    SH.sync()          # first: what another machine finished meanwhile needs no work or copy from this one
    reconcile()
    if SEND_TO:
        deliver_pending()
    waiting = rescanned = False
    while True:
        if os.path.exists(STOP):
            os.remove(STOP)
            log("stopped (STOP file)")
            queue()                         # a last look, so the report knows what is still wanted
            break
        if not SEND_TO:
            verify_missing()
            dictionary_missing()
        SH.sync()
        q = queue()
        pick = next((x for x in q if SH.claim(x[3], repair=SH.is_done(x[3]))), None)
        if q and pick is None:
            log(f"all {len(q)} queued videos are finished or being worked on elsewhere")
            q = []
        if not q:
            if not downloads_running():
                if not rescanned:
                    rescanned = True        # the last download may have landed after the scan
                    continue
                again = failures()[1] + [
                    v for v in unsent() if read_json(out(v, ".delivery.json"), {}).get("attempts", 0) < MAX_DELIVERY]
                log(f"queue empty; {len(again)} failed or unsent, to be tried again at the next run" if again else "all done")
                break
            if not waiting:
                log("queue empty; waiting for downloads to finish")
                waiting = True
            time.sleep(WAIT_SECONDS)
            continue
        waiting = rescanned = False
        process(pick)
    u = report_unresolved()
    # over_max_hours and too_big are a bigger machine's work, by this machine's own settings
    left = ("failed", "retrying", "steps_failed", "unsent", "no_audio", "no_info", "sound_replaced", "unreadable_roots")
    return UNFINISHED if any(u[k] for k in left) else 0


if __name__ == "__main__":
    folders.require(["SENATE_DIARIZE_HOME"])   # exit 2 before anything is made; main() reports the audio folder
    configure()
    if sys.argv[1:2] == ["--redo"] and len(sys.argv) != 3 or sys.argv[1:2] not in ([], ["--redo"]):
        sys.exit("usage: run_all.py [--redo <id>]")
    sys.exit(main(*sys.argv[2:]))
