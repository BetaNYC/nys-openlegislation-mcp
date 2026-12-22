"""Export machine transcripts (#199): each finished, delivered video -> one export-format-1 file.

  python3 export_transcripts.py --out <folder>        [--home DIR] [--audio DIR] [--assembly ROOTS]

A machine transcript is text made by speech recognition from a video. It is never the official
record; every file says so ("kind_of_text": "machine transcript", "label": "machine"). The format,
its checks and the manifest are in docs/machine-transcripts.md; the Node importer
(scripts/import-machine-transcripts.js) checks every file again. Standard library only.

What is exported: every video run_all.py finished and delivered, and nothing else. On this
machine that means all of these (anything less is "pending" and waits for a later run):
  - out/done/<id> exists (run_all.py marks it only after the outputs, metadata, manifest and,
    on a helper, the copy to the main machine);
  - out/<id>.manifest.json parses and every file it lists is there at the listed size (a
    helper's copy that is still arriving does not count);
  - out/<id>.meta.json, out/<id>.asr.json (with its word list) and, for a Senate video,
    out/<id>.named.thr0.6.json (with its turns) parse.

A finished video can still be unexportable; it is listed with the reason in <out>/unexportable.json
and on stdout, never guessed: no event date, a source id that is not a YouTube id or a Granicus
clip, no words, an Assembly clip with no Granicus view, a data key the session clock refuses, two
sittings it could belong to, or something private in its metadata (a file path, an email address,
a login word).

The output folder:
  <out>/<generation>/   the export files and manifest.json: one whole generation, ready for
                        `node scripts/import-machine-transcripts.js --db=<db> --dir=<that folder>`
  <out>/LATEST          the newest generation's name
  <out>/unexportable.json
A generation is cumulative (every recording to date, as docs/machine-transcripts-transport.md
says). It is built in a hidden staging folder and renamed into place, so nobody sees half of
one. A file whose bytes are the same as in the last generation is linked, not written again; a
recording no longer found in out/ is carried over from the last generation. When nothing changed,
no new generation is made. Its name: mt-<New York date>-<pipeline commit, 7 characters> (or
"nocommit"), with -2, -3... for a second one the same day. Older generations are kept.

Field mapping (docs/machine-transcripts.md):
  source_id    yt:<YouTube id>, or granicus:<clip> for asm-<clip>
  data_key     the shared session clock's data_key (pipeline/common/session_clock.py)
  sitting_id   <chamber>:<event_date>:<kind>:<session_type>:<ordinal>; the recordings of one
               sitting (a joint hearing filmed by both chambers) share it. Within one chamber, day,
               kind and session type, recordings whose title topics agree are one sitting; the
               ordinal follows the topics in alphabetical order (see sittings()).
  media        title from the metadata; duration from the Senate info.json or the clip's
               media.json, else the metadata's hours (never shorter than the last word);
               the public URL; published_at (Senate upload time) and sha256_audio (Assembly
               audio) when known, else null
  asr          engine = the model asr.json names; made_at = when asr.json was written, New York
               time; pipeline_commit from --pipeline-commit / PIPELINE_COMMIT, else null
  segments     Senate: the named turns, in whole milliseconds, label SPEAKER_<voice>; a name
               only when it is set, is not a role (PRESIDING, SECRETARY, CHAIR, CLERK), and a
               guest's name only when verify_guests.py verified it (the official spelling).
               Assembly: the words grouped into sentences, no speaker, never a name (#189).
Never exported: the pipeline's own id, clip_dir, caption_status, date_source, meta_version, the
year fields of the metadata, any path or machine name.

Exit codes: 0 done (something exported or nothing new); 1 one or more finished videos were
unexportable (the rest exported); 2 usage error or a folder is missing.
"""
from __future__ import annotations

import argparse
import datetime as dt
import glob
import hashlib
import json
import os
import re
import shutil
import sys
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "common"))   # in the repository
sys.path.insert(0, HERE)                                  # copied next to the scripts on a machine
import session_clock  # noqa: E402

NY = ZoneInfo(session_clock.NY_TIME_ZONE)
NAMED = ".named.thr0.6.json"
SUFFIX = ".machine-transcript.json"
ROLES = {"PRESIDING", "SECRETARY", "CHAIR", "CLERK"}
NAME_SOURCES = {"cue", "voiceprint", "official-transcript-alignment"}
VIEW_OF_FOLDER = {"sessions": "6", "hearings": "8", "events": "7"}   # pipeline/archive session_key.VIEW_KINDS
GRANICUS = "https://nystateassembly.granicus.com/MediaPlayer.php?view_id={view}&clip_id={clip}"
YOUTUBE = "https://www.youtube.com/watch?v={id}"
MAX_TEXT = 20000
GENERATION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")

# The importer's list (scripts/lib/machine-transcripts.js PRIVATE): never in the public corpus.
PRIVATE = [
    (re.compile(r"(^|[\s\"'(=])(/Users/|/home/|/Volumes/|/private/|/var/folders/|~/|[A-Za-z]:\\)"), "a file path"),
    (re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}"), "an email address"),
    (re.compile(r"\bfile://", re.I), "a file URL"),
    (re.compile(r"cookie|password|passwd|token=|api[_-]?key", re.I), "a login or credential word"),
]
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

# Words that say what kind of sitting it is, not which one (for sittings()).
TOPIC_STOP = set("""a an and at for in of on the to joint legislative public budget hearing hearings session sessions
senate assembly state new york ny committee committees meeting standing executive proposal fiscal year sfy fy
regular extraordinary floor house part video live stream""".split()) | {
    m.lower() for m in ("January February March April May June July August September October November December".split()
                        + "Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec".split())}


# --- small helpers ---------------------------------------------------------------------------
def read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def ms_number(x: float):
    """Seconds rounded to whole milliseconds, written as an integer when whole (as JavaScript does)."""
    m = round(x * 1000)
    return m // 1000 if m % 1000 == 0 else m / 1000


def ny_iso(t: dt.datetime) -> str:
    return t.astimezone(NY).replace(microsecond=0).isoformat()


def now_ny(now=None) -> dt.datetime:
    """New York time. PIPELINE_FAKE_NOW (tests and rehearsals only) or --now replace it."""
    fake = now or os.environ.get("PIPELINE_FAKE_NOW")
    if fake:
        t = dt.datetime.fromisoformat(fake) if isinstance(fake, str) else fake
        return (t if t.tzinfo else t.replace(tzinfo=NY)).astimezone(NY)
    return dt.datetime.now(NY)


def private_in(value: str):
    for rx, what in PRIVATE:
        if rx.search(value):
            return what
    return None


# --- the documented checks -------------------------------------------------------------------
def canonical(segments) -> str:
    rows = [[s["i"], round(s["start_s"] * 1000), round(s["end_s"] * 1000), s["text"],
             s["speaker"]["label"], s["speaker"]["name_guess"], s["speaker"]["name_source"],
             None if s["speaker"]["confidence"] is None else round(s["speaker"]["confidence"] * 1000)]
            for s in segments]
    return json.dumps(rows, separators=(",", ":"), ensure_ascii=False)


def content_sha256(segments) -> str:
    return sha256_hex(canonical(segments).encode("utf-8"))


def checks(segments) -> dict:
    return {"segments": len(segments), "chars": sum(len(s["text"]) for s in segments),
            "content_sha256": content_sha256(segments)}


# --- done means delivered --------------------------------------------------------------------
def pending_reason(out_dir, vid):
    """None when run_all.py finished and delivered this video; else why it waits."""
    o = lambda ext: os.path.join(out_dir, vid + ext)  # noqa: E731
    if not os.path.exists(os.path.join(out_dir, "done", vid)):
        return "not marked done"
    man = read_json(o(".manifest.json"))
    if not isinstance(man, dict) or not isinstance(man.get("files"), list):
        return "no manifest"
    for f in man["files"]:
        name = f.get("name") if isinstance(f, dict) else None
        if not isinstance(name, str) or os.path.basename(name) != name:
            return "a manifest entry is not a file name"
        p = os.path.join(out_dir, name)
        if not os.path.exists(p) or os.path.getsize(p) != f.get("bytes"):
            return f"{name} is missing or not the size the manifest lists"
    if not isinstance(read_json(o(".meta.json")), dict):
        return "no metadata"
    asr = read_json(o(".asr.json"))
    if not isinstance(asr, dict) or not isinstance(asr.get("words"), list):
        return "words not whole"
    if not vid.startswith("asm-"):
        named = read_json(o(NAMED))
        if not isinstance(named, dict) or not isinstance(named.get("turns"), list):
            return "named turns not whole"
    return None


# --- segments --------------------------------------------------------------------------------
def clean_text(t) -> str:
    return re.sub(r"\s+", " ", CONTROL.sub(" ", t if isinstance(t, str) else "")).strip()


def split_text(text: str, start: float, end: float):
    """A turn longer than the format allows, cut at spaces into pieces under MAX_TEXT characters,
    each with a share of the time proportional to its characters."""
    if len(text) <= MAX_TEXT:
        return [(start, end, text)]
    words, pieces, cur = text.split(" "), [], ""
    for w in words:
        if cur and len(cur) + 1 + len(w) > MAX_TEXT:
            pieces.append(cur)
            cur = w
        else:
            cur = f"{cur} {w}" if cur else w
    pieces.append(cur)
    total, done, out = sum(len(p) for p in pieces), 0, []
    for k, p in enumerate(pieces):
        a = start + (end - start) * done / total
        done += len(p)
        b = end if k == len(pieces) - 1 else start + (end - start) * done / total
        out.append((a, b, p))
    return out


def tidy(raw, duration):
    """(start, end, text, speaker) rows -> numbered segments in whole milliseconds, in order, never
    overlapping, inside the recording. A row that would be empty or zero-length after that joins the
    one before it, so no words are lost."""
    segs = []
    end_ms = round(duration * 1000)
    for start, end, text, speaker in raw:
        text = clean_text(text)
        if not text:
            continue
        a, b = round(max(0.0, float(start)) * 1000), min(round(float(end) * 1000), end_ms)
        if segs:
            a = max(a, segs[-1]["_e"])
        if b <= a:
            if segs:
                segs[-1]["text"] = f'{segs[-1]["text"]} {text}'
            continue
        segs.append({"_s": a, "_e": b, "text": text, "speaker": speaker})
    out = []
    for s in segs:
        for a, b, piece in split_text(s["text"], s["_s"] / 1000, s["_e"] / 1000):
            out.append({"i": len(out), "start_s": ms_number(a), "end_s": ms_number(b), "text": piece,
                        "speaker": dict(s["speaker"])})
    # a cut can round two pieces onto one millisecond: keep them touching, never overlapping
    for x, y in zip(out, out[1:]):
        if y["start_s"] < x["end_s"]:
            y["start_s"] = x["end_s"]
    out = [s for s in out if s["end_s"] > s["start_s"]]
    for k, s in enumerate(out):
        s["i"] = k
    return out


def verified_guests(guests) -> dict:
    rows = guests.get("guests") if isinstance(guests, dict) else guests
    return {g["label"]: g["official"] for g in rows or []
            if isinstance(g, dict) and g.get("verified") is True and isinstance(g.get("label"), str)
            and isinstance(g.get("official"), str) and g["official"].strip()}


def speaker_of(turn, guests: dict):
    voice = turn.get("voice")
    label = f"SPEAKER_{voice:02d}" if isinstance(voice, int) and not isinstance(voice, bool) and 0 <= voice <= 9999 else None
    name, source = turn.get("name"), turn.get("name_source")
    guess = None
    if isinstance(name, str) and name.strip() and source in NAME_SOURCES:
        if name.startswith("GUEST"):
            guess = guests.get(name)
        elif name.strip().upper() not in ROLES:
            guess = name.strip()
    conf = turn.get("confidence")
    conf = ms_number(conf) if isinstance(conf, (int, float)) and not isinstance(conf, bool) and 0 <= conf <= 1 else None
    if guess and len(guess) > 120:
        guess = None
    return {"label": label, "name_guess": guess, "name_source": source if guess else None, "confidence": conf}


def senate_segments(named, guests, duration):
    g = verified_guests(guests)
    return tidy(((t.get("s", 0), t.get("e", 0), t.get("text"), speaker_of(t, g)) for t in named["turns"] if isinstance(t, dict)), duration)


def word_segments(words, duration, pause=1.0, longest=30.0):
    """Assembly: no speaker turns yet, so the words grouped into sentences (end punctuation, a
    pause, or `longest` seconds). No label and never a name."""
    rows, cur = [], []
    for w in words:
        if not isinstance(w, dict) or not isinstance(w.get("s"), (int, float)) or not isinstance(w.get("e"), (int, float)):
            continue
        if cur and (w["s"] - cur[-1]["e"] > pause or w["e"] - cur[0]["s"] > longest):
            rows.append(cur)
            cur = []
        cur.append(w)
        if str(w.get("w", ""))[-1:] in ".?!":
            rows.append(cur)
            cur = []
    if cur:
        rows.append(cur)
    none = {"label": None, "name_guess": None, "name_source": None, "confidence": None}
    return tidy(((r[0]["s"], r[-1]["e"], " ".join(str(w.get("w", "")) for w in r), none) for r in rows), duration)


# --- one recording ---------------------------------------------------------------------------
class Unexportable(Exception):
    pass


def senate_info(audio, vid):
    for p in sorted(glob.glob(os.path.join(audio, "[12][0-9][0-9][0-9]", f"{glob.escape(vid)}.info.json")), reverse=True):
        info = read_json(p)
        if isinstance(info, dict):
            return info
    return {}


def clip_media(roots, clip_dir):
    for root in roots:
        m = read_json(os.path.join(root, clip_dir, "media.json")) if clip_dir else None
        if isinstance(m, dict):
            return m
    return {}


def number(x):
    return x if isinstance(x, (int, float)) and not isinstance(x, bool) and x > 0 else None


def build(vid, out_dir, audio, assembly_roots, pipeline_commit):
    """The export record for one finished video (sitting_id filled in later), or Unexportable."""
    o = lambda ext: os.path.join(out_dir, vid + ext)  # noqa: E731
    meta, asr = read_json(o(".meta.json")), read_json(o(".asr.json"))
    title = clean_text(meta.get("title"))
    if not meta.get("event_date"):
        raise Unexportable("no event date")
    try:
        sid = session_clock.source_id_of(vid)
    except ValueError:
        raise Unexportable(f"source id: {vid!r} is not a YouTube id or an Assembly clip") from None
    if meta.get("source_id") and meta["source_id"] != sid:
        raise Unexportable(f"source id: the metadata says {meta['source_id']}, the file name {sid}")
    if not title or len(title) > 300:
        raise Unexportable("no title (or one over 300 characters)")
    try:
        key = session_clock.data_key({"event_date": meta["event_date"], "chamber": meta.get("chamber"), "kind": meta.get("kind"),
                                      "session_type": meta.get("session_type"), "source_id": sid, "title": title})
    except ValueError as e:
        raise Unexportable(f"data key: {e}") from None
    last_word = max((w.get("e", 0) for w in asr["words"] if isinstance(w, dict) and isinstance(w.get("e"), (int, float))), default=0)
    if sid.startswith("granicus:"):
        clip = sid.split(":", 1)[1]
        media = clip_media(assembly_roots, meta.get("clip_dir"))
        view = str(media.get("view_id") or VIEW_OF_FOLDER.get(str(meta.get("clip_dir") or "").split("/")[0], ""))
        if not re.fullmatch(r"[0-9]{1,4}", view):
            raise Unexportable("no Granicus view id for the clip's public page")
        mp3 = (media.get("files") or {}).get("mp3") or {}
        duration = number(mp3.get("seconds"))
        sha = mp3.get("sha256") if isinstance(mp3.get("sha256"), str) and re.fullmatch(r"[0-9a-f]{64}", mp3["sha256"]) else None
        url, published = GRANICUS.format(view=view, clip=clip), None
        segments_of = lambda d: word_segments(asr["words"], d)  # noqa: E731
    else:
        info = senate_info(audio, vid)
        duration, sha = number(info.get("duration")), None
        url = YOUTUBE.format(id=sid.split(":", 1)[1])
        ts = info.get("timestamp") or info.get("release_timestamp")
        published = ny_iso(dt.datetime.fromtimestamp(ts, dt.timezone.utc)) if isinstance(ts, (int, float)) and not isinstance(ts, bool) else None
        named, guests = read_json(o(NAMED)), read_json(o(".guests.json"))
        segments_of = lambda d: senate_segments(named, guests, d)  # noqa: E731
    if duration is None:
        hours = number(meta.get("hours"))
        duration = max(round(hours * 3600, 3), last_word) if hours else (last_word or None)
    if not duration or duration > 86400:
        raise Unexportable("no duration (or one over a day)")
    duration = ms_number(duration)
    segments = segments_of(duration)
    if not segments:
        raise Unexportable("no speech segments")
    engine = clean_text(asr.get("model")) or "unknown"
    made_at = ny_iso(dt.datetime.fromtimestamp(os.path.getmtime(o(".asr.json")), dt.timezone.utc))
    rec = {
        "format": 1, "kind_of_text": "machine transcript", "label": "machine", "source_id": sid,
        "sitting_id": None,
        "data_key": key,
        "media": {"url": url, "duration_s": duration, "title": title, "published_at": published, "sha256_audio": sha},
        "asr": {"engine": engine[:80], "engine_version": None, "pipeline_commit": pipeline_commit, "made_at": made_at,
                "language": "en", "chunked": bool(asr.get("chunked", False))},
        "segments": segments,
        "checks": checks(segments),
    }
    strings = [title, url, engine, made_at] + [s["speaker"]["name_guess"] for s in segments if s["speaker"]["name_guess"]]
    for v in strings:
        what = private_in(v)
        if what:
            raise Unexportable(f"its metadata holds {what}; nothing personal or machine-specific is exported")
    return rec


# --- sittings --------------------------------------------------------------------------------
def topic(title: str) -> frozenset:
    words = re.findall(r"[a-z]+", re.sub(r"\([^)]*\)", " ", title.lower()))
    return frozenset(w for w in words if w not in TOPIC_STOP and len(w) > 1)


def sittings(records: dict, unexportable: list):
    """Fill in each record's sitting_id. Recordings with the same chamber, day, kind and session type
    are one sitting when their title topics agree (equal, or one holds the other, or one has none:
    "Senate Session 01/06/2027" twice is one floor sitting; the Senate's and the Assembly's videos
    of one joint hearing are one sitting). A recording that fits two sittings is unexportable: a
    person picks. Ordinals follow the topics in alphabetical order, from 1."""
    groups = {}
    for sid, rec in records.items():
        k = rec["data_key"]
        groups.setdefault((k["chamber"], k["event_date"], k["kind"], k["session_type"]), []).append(sid)
    for (chamber, day, kind, stype), sids in groups.items():
        found = []   # [topic words, [source ids]]
        for sid in sorted(sids, key=lambda s: (-len(topic(records[s]["media"]["title"])), s)):
            t = topic(records[sid]["media"]["title"])
            fits = [g for g in found if t <= g[0] or g[0] <= t]
            if len(fits) > 1:
                unexportable.append((sid, "two sittings that day fit its title; a person decides which"))
                continue
            if fits:
                fits[0][0] |= t
                fits[0][1].append(sid)
            else:
                found.append([set(t), [sid]])
        found.sort(key=lambda g: (" ".join(sorted(g[0])), min(g[1])))
        if len(found) > 99:
            for g in found[99:]:
                unexportable.extend((sid, "more than 99 sittings that day") for sid in g[1])
            found = found[:99]
        for n, (_, members) in enumerate(found, 1):
            for sid in members:
                records[sid]["sitting_id"] = f"{chamber}:{day}:{kind}:{stype}:{n}"
    for sid, _ in unexportable:
        records.pop(sid, None)


# --- the run ---------------------------------------------------------------------------------
def file_name(sid):
    return sid.replace(":", "_", 1) + SUFFIX


def encode(rec) -> bytes:
    return (json.dumps(rec, ensure_ascii=False, indent=1) + "\n").encode("utf-8")


def write_atomic(path, data: bytes):
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def latest_generation(out):
    try:
        with open(os.path.join(out, "LATEST"), encoding="utf-8") as f:
            name = f.read().strip()
    except OSError:
        return None
    return name if GENERATION.match(name) and os.path.isdir(os.path.join(out, name)) else None


def generation_name(out, when: dt.datetime, commit):
    base = f"mt-{when.date().isoformat()}-{commit[:7] if commit else 'nocommit'}"
    name, n = base, 1
    while os.path.exists(os.path.join(out, name)):
        n += 1
        name = f"{base}-{n}"
    return name


def run(out, home=None, audio=None, assembly=None, now=None, pipeline_commit=None, log=print):
    """Export every finished, delivered video under <home>/out into a new generation in <out>.
    Returns {"generation", "exported", "unchanged", "carried", "pending", "unexportable"}."""
    home = home or os.environ.get("SENATE_DIARIZE_HOME") or os.path.expanduser("~/senate-diarize")
    audio = audio or os.environ.get("SENATE_AUDIO_ROOT") or os.path.expanduser("~/senate-audio")
    roots = assembly if assembly is not None else [r for r in os.environ.get("ASSEMBLY", "").split(":") if r]
    if pipeline_commit is not None and not re.fullmatch(r"[0-9a-f]{40}", pipeline_commit):
        pipeline_commit = None
    out_dir = os.path.join(home, "out")
    if not os.path.isdir(out_dir):
        raise FileNotFoundError(f"no out folder at {out_dir}")
    os.makedirs(out, exist_ok=True)
    when = now_ny(now)

    ids = sorted(os.path.basename(p)[: -len(".meta.json")] for p in glob.glob(os.path.join(glob.escape(out_dir), "*.meta.json")))
    pending, problems, records = [], [], {}
    for vid in ids:
        why = pending_reason(out_dir, vid)
        if why:
            pending.append(vid)
            continue
        try:
            rec = build(vid, out_dir, audio, roots, pipeline_commit)
        except Unexportable as e:
            problems.append((vid, str(e)))
            continue
        if rec["source_id"] in records:
            problems.append((vid, f"{rec['source_id']} is exported from another id already"))
            continue
        records[rec["source_id"]] = rec
    late = []
    sittings(records, late)
    vid_of = {session_clock.source_id_of(v): v for v in ids if _sid_ok(v)}
    problems += [(vid_of.get(sid, sid), why) for sid, why in late]
    unexportable = [{"id": v, "reason": why} for v, why in sorted(problems)]

    prev = latest_generation(out)
    prev_dir = os.path.join(out, prev) if prev else None
    prev_files = {}
    if prev_dir:
        man = read_json(os.path.join(prev_dir, "manifest.json")) or {}
        prev_files = {f["name"]: f for f in man.get("files", []) if isinstance(f, dict) and isinstance(f.get("name"), str)}
    exported, unchanged, carried = [], [], []
    staged = {}
    for sid, rec in sorted(records.items()):
        body = encode(rec)
        name = file_name(sid)
        if name in prev_files and prev_files[name].get("sha256") == sha256_hex(body):
            unchanged.append(sid)
        else:
            exported.append(sid)
        staged[name] = body
    for name in sorted(prev_files):
        if name not in staged and os.path.exists(os.path.join(prev_dir, name)):
            carried.append(name[: -len(SUFFIX)].replace("_", ":", 1))
            staged[name] = None    # linked from the last generation as it is

    write_atomic(os.path.join(out, "unexportable.json"),
                 encode({"at": ny_iso(when), "unexportable": unexportable, "pending": pending}))
    result = {"generation": None, "exported": exported, "unchanged": unchanged, "carried": carried,
              "pending": pending, "unexportable": unexportable}
    if not exported:
        log(f"export: nothing new ({len(unchanged)} unchanged, {len(pending)} pending, {len(unexportable)} unexportable)")
        return result

    gen = generation_name(out, when, pipeline_commit)
    stage = os.path.join(out, f".staging-{gen}-{os.getpid()}")
    os.makedirs(stage)
    try:
        files = []
        for name in sorted(staged):
            dest = os.path.join(stage, name)
            body = staged[name]
            if body is None or (name in prev_files and prev_files[name].get("sha256") == sha256_hex(body)):
                src = os.path.join(prev_dir, name)
                try:
                    os.link(src, dest)
                except OSError:
                    shutil.copy2(src, dest)
                with open(dest, "rb") as f:
                    body = f.read()
            else:
                write_atomic(dest, body)
            segs = json.loads(body)["checks"]["segments"]
            files.append({"name": name, "sha256": sha256_hex(body), "bytes": len(body), "segments": segs})
        manifest = {"format": 1, "kind": "machine-transcript-export", "generation": gen, "created_at": ny_iso(when),
                    "files": files, "counts": {"files": len(files), "segments": sum(f["segments"] for f in files)}}
        write_atomic(os.path.join(stage, "manifest.json"), (json.dumps(manifest, indent=2) + "\n").encode("utf-8"))
        os.rename(stage, os.path.join(out, gen))
    except BaseException:
        # leave nothing half made under a generation's name; the staging folder is moved aside, not deleted
        if os.path.isdir(stage):
            os.rename(stage, os.path.join(out, f".failed-{gen}-{os.getpid()}"))
        raise
    write_atomic(os.path.join(out, "LATEST"), (gen + "\n").encode("utf-8"))
    result["generation"] = gen
    log(f"export: generation {gen}: exported {len(exported)}, unchanged {len(unchanged)}, carried {len(carried)}, "
        f"pending {len(pending)}, unexportable {len(unexportable)}")
    return result


def _sid_ok(vid):
    try:
        session_clock.source_id_of(vid)
        return True
    except ValueError:
        return False


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", required=True, help="the export folder (generations, LATEST, unexportable.json)")
    ap.add_argument("--home", help="the pipeline folder with out/ (default SENATE_DIARIZE_HOME)")
    ap.add_argument("--audio", help="the Senate audio root with <year>/<id>.info.json (default SENATE_AUDIO_ROOT)")
    ap.add_argument("--assembly", help="Assembly archive roots, colon-separated (default ASSEMBLY)")
    ap.add_argument("--pipeline-commit", default=os.environ.get("PIPELINE_COMMIT"), help="the 40-character commit these scripts came from")
    a = ap.parse_args(argv)
    try:
        r = run(a.out, home=a.home, audio=a.audio,
                assembly=[x for x in a.assembly.split(":") if x] if a.assembly else None, pipeline_commit=a.pipeline_commit)
    except FileNotFoundError as e:
        print(f"export: {e}", file=sys.stderr)
        return 2
    for u in r["unexportable"]:
        print(f"export: unexportable {u['id']}: {u['reason']}")
    return 1 if r["unexportable"] else 0


if __name__ == "__main__":
    sys.exit(main())
