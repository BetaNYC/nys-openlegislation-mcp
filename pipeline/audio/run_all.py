"""Overnight batch: local words + voiceprints + names for every downloaded Senate video.
Order: floor sessions (newest year first), then committees, then hearings/other. Newest first.
Skips videos already named. Loops until the downloads finish and nothing is left.
Then checks guest names against official lists (verify_guests.py) and, for floor sessions with an
official transcript, lists civic dictionary candidates (dictionary_candidates.py).
Output per video: out/<id>.named.thr0.6.json, out/<id>.guests.json and, for floor sessions,
out/<id>.dict.json. Log: run_all.log.

Two machines can share the work, split by year:
  YEARS     comma list of years this machine takes (default: every year). Falls back to a one-line
            years.txt next to this script, so a restart by nightly.sh keeps the split.
  SEND_TO   rsync target (host:path to the other machine's out/). Set it on a helper machine: after
            each video its out/<id>.* files are copied there, and the guest and dictionary steps are
            left to that machine.
  MAX_HOURS skip videos longer than this many hours (default: no limit). Set it on a smaller helper
            machine: a 10-hour hearing needs more memory than a 16 GB Mac can spare, so leave those
            to the bigger machine. Skipped videos are not marked failed.
  MAX_RSS_GB  hard memory cap per step (default: none). A step whose processes together use more
            than this many GB is stopped, and the video gets out/<id>.toobig so this machine skips it
            and a bigger machine takes it. Not marked failed.
  ASSEMBLY  colon list of Granicus archive roots (folders holding sessions/, hearings/, events/).
            Adds Assembly clips to the queue, ids "asm-<clip_id>" (see assembly.py). They get words and
            voiceprints (asr, embed); naming waits for an Assembly voiceprint library.
            Output: out/asm-<clip>.asr.json, .titanetsent.*, .meta.json.
  ASSEMBLY_CAPTIONS  "missing" (default): only clips without usable captions (none, pending or
            thin; see assembly.py); "all": every clip.
  SHARED    the finished list every machine shares (shared_state.py): host:/path or a local path,
            for example on the NAS. A video finished on any machine is skipped on all of them, and
            a video one machine is working on is left alone by the others. Unset: this machine's
            list only.
  STOP      touch <SENATE_DIARIZE_HOME>/STOP to finish the current video and exit (the file is removed).
Each step runs as its own process, so the models leave memory between videos and the batch holds
nothing once it exits.

Every finished, failed or capped video adds one line to out/runs.jsonl: id, chamber, kind, date,
hours of audio, minutes taken, result and, for a failure, the step and the reason. It is the record
the pipeline learns from: which kinds of video fail, how long each kind takes, what to fix next."""
import glob, json, os, re, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import assembly
import folders
folders.require()   # unset folder settings: exit 2 before anything is made
import shared_state

H = folders.diarize_home()
A = folders.audio_root()
PY = f"{H}/.venv/bin/python"
_y = os.environ.get("YEARS") or (open(f"{H}/years.txt").read().strip() if os.path.exists(f"{H}/years.txt") else "")
YEARS = {y.strip() for y in _y.split(",") if y.strip()}
SEND_TO = os.environ.get("SEND_TO", "")
MAX_HOURS = float(os.environ.get("MAX_HOURS") or 0)
MAX_RSS_GB = float(os.environ.get("MAX_RSS_GB") or 0)
STOP = f"{H}/STOP"
ASM_ROOTS = [r for r in os.environ.get("ASSEMBLY", "").split(":") if r]
ASM_CAPTIONS = os.environ.get("ASSEMBLY_CAPTIONS", "missing")
ASM = {}            # id -> Assembly work item (assembly.clips)
LAST_FAIL = {}      # id -> (step, reason) of its last failed step


def log(m):
    print(time.strftime("%F %T"), m, flush=True)


def done_ids(year):
    try:
        return {l.split()[-1] for l in open(f"{A}/{year}/done.txt") if l.strip()}
    except FileNotFoundError:
        return set()


def video_meta(year, vid):
    """(kind, date, title): kind 0 = floor session, 1 = committee or meeting, 2 = other."""
    info = json.load(open(f"{A}/{year}/{vid}.info.json"))
    t = info.get("title", "")
    m = re.search(r"(\d{1,2})/(\d{1,2})/(\d{4})", t)
    date = f"{m[3]}-{int(m[1]):02d}-{int(m[2]):02d}" if m else "0000-00-00"
    tl = t.lower()
    kind = 0 if "session" in tl else 1 if ("committee" in tl or "meeting" in tl) else 2
    return kind, date, t, (info.get("duration") or 0) / 3600


def queue():
    items = []
    years = sorted((os.path.basename(d) for d in glob.glob(f"{A}/[12][0-9][0-9][0-9]")), reverse=True)
    for year in years:
        if YEARS and year not in YEARS:
            continue
        ok = done_ids(year)
        for f in glob.glob(f"{A}/{year}/*.info.json"):
            vid = os.path.basename(f)[: -len(".info.json")]
            if vid not in ok or not os.path.exists(f"{A}/{year}/{vid}.m4a"):
                continue
            if SH.is_done(vid) or os.path.exists(f"{H}/out/{vid}.named.thr0.6.json") or os.path.exists(f"{H}/out/{vid}.failed") \
                    or os.path.exists(f"{H}/out/{vid}.toobig"):
                continue
            kind, date, t, hours = video_meta(year, vid)
            if MAX_HOURS and hours > MAX_HOURS:
                continue
            items.append((kind, year, date, vid, t))
    for c in assembly.clips(ASM_ROOTS, YEARS, ASM_CAPTIONS) if ASM_ROOTS else []:
        vid = c["id"]
        if SH.is_done(vid) or any(os.path.exists(f"{H}/out/{vid}{x}") for x in (".titanetsent.emb.npy", ".failed", ".toobig")):
            continue
        if MAX_HOURS and c["hours"] > MAX_HOURS:
            continue
        ASM[vid] = c
        items.append((c["kind"], c["year"], c["date"], vid, c["title"]))
    # floor first, newest year first, newest date first
    items.sort(key=lambda x: (x[0], -int(x[1]), -int(x[2].replace("-", ""))))
    return items


def group_rss_gb(pgid):
    """Memory in use (resident) by every process in one process group, in GB."""
    out = subprocess.run(["ps", "-o", "rss=", "-g", str(pgid)], capture_output=True, text=True).stdout
    return sum(int(x) for x in out.split() if x.isdigit()) / 1024 / 1024


def run(cmd, vid, step):
    if not MAX_RSS_GB:
        r = subprocess.run(["nice", "-n", "10"] + cmd, cwd=H, capture_output=True, text=True)
    else:
        # own process group, so the cap counts helpers (ffmpeg) and stops them all together
        p = subprocess.Popen(["nice", "-n", "10"] + cmd, cwd=H, stdout=subprocess.PIPE,
                             stderr=subprocess.STDOUT, text=True, start_new_session=True)
        out, peak = [], 0.0
        import threading
        t = threading.Thread(target=lambda: out.append(p.stdout.read()), daemon=True)
        t.start()
        while p.poll() is None:
            gb = group_rss_gb(p.pid)
            peak = max(peak, gb)
            if gb > MAX_RSS_GB:
                os.killpg(p.pid, 9)
                p.wait()
                LAST_FAIL[vid] = (step, f"memory cap {gb:.1f} GB")
                open(f"{H}/out/{vid}.toobig", "w").write(f"{step} {gb:.1f} GB > {MAX_RSS_GB:g} GB\n")
                log(f"memory cap {vid} {step}: {gb:.1f} GB > {MAX_RSS_GB:g} GB; left for a bigger machine")
                return False
            time.sleep(2)
        t.join(5)
        r = subprocess.CompletedProcess(p.args, p.returncode, "".join(out), "")
    if r.returncode:
        # a negative code is a signal: -9 is usually the system killing the process for memory
        why = f"killed by signal {-r.returncode}" if r.returncode < 0 else f"exit {r.returncode}"
        log(f"FAIL {vid} {step} ({why}): {(r.stderr or r.stdout)[-400:]}")
        LAST_FAIL[vid] = (step, f"{why}: {(r.stderr or r.stdout)[-200:].strip()}")
    return r.returncode == 0


def downloads_running():
    return subprocess.run(["pgrep", "-f", "yt-dlp -a urls.txt|download_retry|get_20"], capture_output=True).returncode == 0


def verify_missing():
    """Run the guest-name check for every named video that does not have one yet. Cheap: seconds each."""
    for f in sorted(glob.glob(f"{H}/out/*.named.thr0.6.json")):
        vid = os.path.basename(f)[: -len(".named.thr0.6.json")]
        if not os.path.exists(f"{H}/out/{vid}.guests.json"):
            run([PY, "verify_guests.py", "--", vid], vid, "guests")   # "--": ids can start with "-"


def dictionary_missing():
    """Dictionary candidates for every named floor session that has an official transcript and no
    out/<id>.dict.json yet. Cheap: seconds each."""
    for info in sorted(glob.glob(f"{A}/[12][0-9][0-9][0-9]/*.info.json")):
        year, vid = info.split("/")[-2], os.path.basename(info)[: -len(".info.json")]
        if not os.path.exists(f"{H}/out/{vid}.named.thr0.6.json") or os.path.exists(f"{H}/out/{vid}.dict.json"):
            continue
        kind, date, _, _ = video_meta(year, vid)
        steno = f"work/steno/steno_{date}.txt"
        if kind == 0 and os.path.exists(f"{H}/{steno}"):
            run([PY, "dictionary_candidates.py", "--steno", steno, "--date", date, "--", vid], vid, "dictionary")


def record(vid, chamber, kind, date, hours, minutes, result):
    """One line per video in out/runs.jsonl (see the module docstring)."""
    row = {"at": time.strftime("%FT%T"), "id": vid, "chamber": chamber, "kind": kind, "date": date,
           "hours": round(hours, 2), "minutes": minutes, "result": result}
    if result != "ok" and vid in LAST_FAIL:
        row["step"], row["reason"] = LAST_FAIL[vid]
    with open(f"{H}/out/runs.jsonl", "a") as f:
        f.write(json.dumps(row) + "\n")


def readable(path, seconds=20):
    """True if path can be listed within `seconds`. A job started by launchd can hang forever on a
    network share macOS has not allowed it to read (found 2026-12-21), with nothing in the log."""
    import threading
    box = []
    t = threading.Thread(target=lambda: box.append(os.listdir(path)), daemon=True)
    t.start()
    t.join(seconds)
    return bool(box)


def backfill_done():
    """Put every video this machine has already finished on its done list."""
    for f in glob.glob(f"{H}/out/*.named.thr0.6.json"):
        vid = os.path.basename(f)[: -len(".named.thr0.6.json")]
        if not SH.is_done(vid):
            SH.mark_done(vid)
    for f in glob.glob(f"{H}/out/{assembly.PREFIX}*.meta.json"):
        vid = os.path.basename(f)[: -len(".meta.json")]
        if not SH.is_done(vid):
            SH.mark_done(vid)


def send(vid):
    """Helper machine: copy this video's results to the main machine."""
    files = glob.glob(f"{H}/out/{glob.escape(vid)}.*")
    r = subprocess.run(["rsync", "-a"] + files + [SEND_TO], capture_output=True, text=True)
    if r.returncode:
        log(f"FAIL {vid} send: {r.stderr[-300:]}")


SH = shared_state.Shared(os.environ.get("SHARED", ""), f"{H}/out/done", log)
log(f"run_all start (years: {','.join(sorted(YEARS)) or 'all'}{', helper' if SEND_TO else ''}"
    f"{', shared list' if SH.shared else ''})")
for r in list(ASM_ROOTS):
    if not readable(r):
        log(f"cannot read Assembly folder {r} within 20 s (a macOS permission for network volumes, or"
            f" the share is down); Assembly clips skipped this run")
        ASM_ROOTS.remove(r)
backfill_done()
SH.sync()
waiting = False
while True:
    if os.path.exists(STOP):
        os.remove(STOP)
        log("stopped (STOP file)")
        break
    if not SEND_TO:
        verify_missing()
        dictionary_missing()
    SH.sync()
    q = [x for x in queue()]
    pick = next((x for x in q if SH.claim(x[3])), None)
    if q and pick is None:
        log(f"all {len(q)} queued videos are finished or being worked on elsewhere")
        q = []
    if not q:
        if not downloads_running():
            log("all done")
            break
        if not waiting:
            log("queue empty; waiting for downloads to finish")
            waiting = True
        time.sleep(300)
        continue
    waiting = False
    kind, year, date, vid, title = pick
    t0 = time.time()
    log(f"start {vid} [{title}]")
    if assembly.is_assembly(vid):
        c = ASM[vid]
        ok = (
            (os.path.exists(f"{H}/out/{vid}.asr.json")
             or run([PY, "asr.py", vid, year, "--src", c["audio"], "--chamber", "assembly"], vid, "asr"))
            and run([PY, "embed_sentences.py", vid, "titanet"], vid, "embed")
        )
        if ok:
            SH.mark_done(vid)
            json.dump({k: c[k] for k in ("id", "kind", "year", "date", "title", "hours", "caption_status")}
                      | {"chamber": "assembly", "clip_dir": os.path.relpath(c["dir"], os.path.dirname(os.path.dirname(os.path.dirname(c["dir"]))))},
                      open(f"{H}/out/{vid}.meta.json", "w"))
        toobig = os.path.exists(f"{H}/out/{vid}.toobig")
        if not ok and not toobig:
            open(f"{H}/out/{vid}.failed", "w").write(time.strftime("%F %T"))
        if SEND_TO and not toobig:
            send(vid)
        mins = round((time.time() - t0) / 60, 1)
        record(vid, "assembly", kind, date, c["hours"], mins, "ok" if ok else "toobig" if toobig else "failed")
        log(f"{'ok' if ok else 'failed'} {vid} {mins} min (assembly)")
        continue
    steno = f"work/steno/steno_{date}.txt"
    args = ["name.py", "--emb", "titanetsent", "--thr", "0.6", "--use-lib", "out/lib_floor.npz", "--quiet"]
    used_steno = kind == 0 and os.path.exists(f"{H}/{steno}")
    if used_steno:
        args += ["--steno", steno]
    ok = (
        (os.path.exists(f"{H}/out/{vid}.asr.json") or run([PY, "asr.py", vid, year], vid, "asr"))
        and (os.path.exists(f"{H}/out/{vid}.titanetsent.emb.npy") or run([PY, "embed_sentences.py", vid, "titanet"], vid, "embed"))
        # "--" before the id: YouTube ids can start with "-", which argparse reads as an option
        and run([PY] + args + ["--", vid], vid, "name")
    )
    if ok and not os.path.exists(f"{H}/out/{vid}.named.thr0.6.json"):
        log(f"FAIL {vid} name: exited 0 but wrote no output")   # never loop on the same video
        ok = False
    toobig = os.path.exists(f"{H}/out/{vid}.toobig")   # memory cap: not a failure, not sent
    if not ok and not toobig:
        open(f"{H}/out/{vid}.failed", "w").write(time.strftime("%F %T"))
    if SEND_TO and not toobig:
        send(vid)
    note = " (steno)" if used_steno else ""
    if ok:
        SH.mark_done(vid)
    record(vid, "senate", kind, date, video_meta(year, vid)[3], round((time.time() - t0) / 60, 1),
           "ok" if ok else "toobig" if toobig else "failed")
    log(f"{'ok' if ok else 'failed'} {vid} {round((time.time() - t0) / 60, 1)} min{note}")
