"""Export machine transcripts (#199): each finished, delivered video -> one export-format-1 file.

  python3 export_transcripts.py --out <folder>        [--home DIR] [--audio DIR] [--assembly ROOTS]
                                                      [--allow-mass-retract] [--rebuild-sittings]

--home (or SENATE_DIARIZE_HOME) and --audio (or SENATE_AUDIO_ROOT) have no default. Empty is not
done: an unset or missing folder, an unreadable out/, an out/ with no <id>.meta.json, or a named
Assembly root that is missing (not mounted) is exit 2, and nothing is written. A folder is the
right one only with its marker file, .pipeline-folder (the install step writes it, as for the rest
of the pipeline, folders.py): "pipeline" in the pipeline folder, "audio" in the Senate audio folder,
"assembly" in each Assembly archive root. No marker, or another role's, is exit 2: an empty mount point never passes.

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
    out/<id>.named.thr0.6.json (with its turns) parse;
  - its event date is known, not guessed: the metadata's date_source is "title" or "official"
    for a YouTube video, "granicus" (or none) or "official" for an Assembly clip; never "upload"
    (a guess from the upload time), missing, or a source that cannot date that kind of recording;
    the date is not after today in New York (never published early); and a YouTube title date has
    upload evidence (info.json with its timestamp; without it the video waits, unknown is not OK)
    and is not more than TITLE_BEFORE_UPLOAD_DAYS (30) before or TITLE_AFTER_UPLOAD_DAYS (1, for
    time zones) after the upload (that needs review).
A person's date decision lives in its own file, out/<id>.date-review.json, which run_all.py never
writes (so its nightly reconcile cannot undo it): {"event_date": "YYYY-MM-DD", "decided_by_role":
"maintainer", "note": "<why>"}. It replaces the metadata's date (date_source "official", the
session clock's session year) and so clears a guess, a needs-review hold or a missing date. The
date must still not be after today, nor more than a day after the upload, and something must agree
with it: the date in the title, the upload time (up to 30 days after it) or, for a clip, the day
the video host lists. When none does, the decision is most likely a typing mistake and the video is
held, unless the file also says "evidence_checked": true (a person saw that they disagree). A file
that is there but unreadable or incomplete holds the video (with the reason), never ignored.
Each pending video is listed with its reason in <out>/unexportable.json.

A finished video can still be unexportable; it is listed with the reason in <out>/unexportable.json
and on stdout, never guessed: no event date, a source id that is not a YouTube id or a Granicus
clip, no words, a word or turn ending past the known length by more than slack() (60 s or 2%), an
Assembly clip with no Granicus view, a data key the session clock refuses, a
metadata session year the session clock disagrees with, a title with no topic on a day whose other
sittings have one, or something private in its metadata (a file path, an email address, a login
word).

The output folder:
  <out>/<generation>/   the export files and manifest.json: one whole generation, ready for
                        `node scripts/import-machine-transcripts.js --db=<db> --dir=<that folder>`
  <out>/LATEST          the newest generation's name
  <out>/unexportable.json   unexportable, pending, kept, retracted (and refused), each with a reason
  <out>/sittings.json   the sitting ordinals given so far (see sittings())
A generation's manifest lists the full set of published recordings: the importer deletes what is
not in it (docs/machine-transcripts-transport.md, "Retraction"). It is built in a hidden staging
folder and renamed into place, so nobody sees half of one. A file whose bytes are the same as in
the last generation is linked, not written again. A recording in the last generation drops out
("retracted") only for a definite reason: its metadata is gone from out/, its date is now held
(a guess, a wrong source, after today, needs review), or it became unexportable. A transient
state (not marked done, manifest missing, a file not at its listed size: still growing or still
copying; a date-review file that cannot be used; no upload evidence) keeps the last published
file ("kept"), and so does a record whose published_at, sha256_audio or duration would change
only because its source (info.json, media.json) is missing now: a published value is never
overwritten from a missing source. The last generation (the baseline) is the one LATEST names;
when LATEST is lost it is the newest generation folder by its manifest's created_at, and the run
says so. When the published set cannot be known (LATEST's manifest unreadable or a listed file
missing; LATEST lost and some generation's manifest unreadable) nothing can be counted as
retracted, so the run is refused like a mass retraction. A run that would drop at least 2 records
and more than 5 or more than 20% of the last generation, or every record, is refused too (no
generation, exit 4) unless --allow-mass-retract; the manifest then says "allow_mass_retract":
true. With an unknown baseline and that flag, a transient video keeps the last file that is still
whole in the generation it was published in. The manifest's "retracted" list (only when there is
something in it) names every recording an earlier or this generation dropped and which one did, so
an importer that missed a generation can tell those drops from new ones. When nothing changed and nothing dropped out, no new generation is made. Its name:
mt-<New York date>-<pipeline commit, 7 characters> (or "nocommit"), with -2, -3... for a second
one the same day. Older generations are kept.

Field mapping (docs/machine-transcripts.md):
  source_id    yt:<YouTube id>, or granicus:<clip> for asm-<clip>
  data_key     the shared session clock's data_key (pipeline/common/session_clock.py)
  sitting_id   <chamber>:<event_date>:<kind>:<session_type>:<ordinal>; the recordings of one
               sitting (a joint hearing filmed by both chambers) share it. Within one chamber, day,
               kind and session type, see same_sitting(); an ordinal, once given, is kept
               (sittings.json); a new sitting takes the next one (see sittings()). sittings.json
               that is unreadable, not its shape, missing a published sitting, or missing after a
               generation exists is exit 2 (never a silent renumbering); --rebuild-sittings builds
               it again from the baseline generation's records.
  media        title from the metadata; duration from the Senate info.json or the clip's
               media.json, else the metadata's hours (never shorter than the last word or turn);
               the public URL; published_at (Senate upload time) and sha256_audio (Assembly
               audio) when known, else null
  asr          engine = the model asr.json names; made_at = when asr.json was written, New York
               time; pipeline_commit from --pipeline-commit / PIPELINE_COMMIT, else null;
               chunked = asr.json's "pieces" count is more than 1 (LONG_AUDIO=pieces cut the audio)
  segments     Senate: the named turns, in whole milliseconds, label SPEAKER_<voice>; a name
               only when it is set, is not a role (PRESIDING, SECRETARY, CHAIR, CLERK), and a
               guest's name only when verify_guests.py verified it (the official spelling). A turn
               longer than 30 seconds is cut into pieces at the engine's own word times, at a
               sentence end or a pause and never inside a bill number (cut_turn).
               Assembly: the words grouped into sentences, no speaker, never a name (#189).
Never exported: the pipeline's own id, clip_dir, caption_status, date_source, meta_version, the
year fields of the metadata, any path or machine name.

Exit codes (the first that applies): 2 usage error, a folder unset, missing, unmarked, unreadable
or empty, or a sittings.json that cannot be trusted (nothing written); 4 a mass retraction or an
unknown baseline refused (nothing written to the published side: no generation, LATEST and
sittings.json untouched; only <out>/unexportable.json is rewritten, with the reason under
"refused"; WARN line); 5 both: some finished videos unexportable and published records retracted;
1 one or more finished videos were unexportable (the rest exported); 3 published records were
retracted, or every video in out/ is pending (whether or not their last version stays); 0 done (something exported, or nothing new). Each of
5, 1 and 3 prints a WARN line per cause (retracted, unexportable, all pending) for the morning
status, so a retraction is never hidden behind exit 1.
"""
from __future__ import annotations

import argparse
import datetime as dt
import difflib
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
import pieces  # noqa: E402  (which sound file words were made from)
import session_clock  # noqa: E402
import titles  # noqa: E402  (the date a title names)

NY = ZoneInfo(session_clock.NY_TIME_ZONE)
NAMED = ".named.thr0.6.json"
SUFFIX = ".machine-transcript.json"
ROLES = {"PRESIDING", "SECRETARY", "CHAIR", "CLERK"}
AUDIO_EXTS = ("m4a", "webm", "opus", "mp3", "ogg", "aac", "mka")     # what the downloader saves
NAME_SOURCES = {"cue", "voiceprint", "official-transcript-alignment"}
VIEW_OF_FOLDER = {"sessions": "6", "hearings": "8", "events": "7"}   # pipeline/archive session_key.VIEW_KINDS
GRANICUS = "https://nystateassembly.granicus.com/MediaPlayer.php?view_id={view}&clip_id={clip}"
YOUTUBE = "https://www.youtube.com/watch?v={id}"
MAX_TEXT = 20000
GENERATION = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")
# The folder marker (lane A's rule, folders.py): the install step writes it; it holds the folder's role.
MARKER = ".pipeline-folder"
# A person's date decision for one video, next to its metadata; run_all.py never writes it.
REVIEW = ".date-review.json"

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
regular extraordinary floor house part pt cont continued continuation topic video live stream""".split()) | {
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
        if name == vid + REVIEW:
            continue      # a person's file, not an output: editing it must not hold the video (date_review checks it)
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


# Where an event date may come from to be published (run_all.py's meta "date_source"). "upload" is a
# guess from the video's upload time and is never published; an Assembly clip's date is the
# Granicus listing's own (official), so an asm- id with no date_source counts as "granicus".
KNOWN_DATE_SOURCES = {"title", "official", "granicus"}
# Which stated source may date which kind of recording: a YouTube video's date comes from its title
# or an official list, never from a Granicus listing; an Assembly clip's from its Granicus listing
# or an official list, never from a YouTube title.
ALLOWED_DATE_SOURCES = {"yt": {"title", "official"}, "granicus": {"granicus", "official"}}
# A title date this many days before the YouTube upload is held for a person to review (a title
# copied from an older video, a typo in the year); so is a title date more than
# TITLE_AFTER_UPLOAD_DAYS after it (nobody uploads a meeting that has not happened; one day of slack
# for time zones). A date-review file (date_review()) clears either.
TITLE_BEFORE_UPLOAD_DAYS = 30
TITLE_AFTER_UPLOAD_DAYS = 1


def date_review(out_dir, vid):
    """A person's date decision, out/<id>.date-review.json: {"event_date": "YYYY-MM-DD",
    "decided_by_role": "maintainer", "note": "<why>"}. run_all.py never writes this file, so its
    nightly reconcile cannot undo it. Returns (decision, None), (None, None) when there is no file,
    or (None, why) when the file is there but cannot be used (the video is held, never guessed)."""
    p = os.path.join(out_dir, vid + REVIEW)
    if not os.path.lexists(p):
        return None, None
    r = read_json(p)
    if not isinstance(r, dict):
        return None, f"its date-review file ({vid}{REVIEW}) cannot be read; fix it or move it aside"
    day = r.get("event_date")
    try:
        ok = isinstance(day, str) and dt.date.fromisoformat(day).isoformat() == day
    except ValueError:
        ok = False
    if not ok:
        return None, f"its date-review file gives no event_date as YYYY-MM-DD ({day!r})"
    if r.get("decided_by_role") != "maintainer":
        return None, "its date-review file is not decided_by_role \"maintainer\""
    if not isinstance(r.get("note"), str) or not r["note"].strip():
        return None, "its date-review file has no note saying why"
    return r, None


def review_day(out_dir, vid):
    r = read_json(os.path.join(out_dir, vid + REVIEW))
    return r.get("event_date") if isinstance(r, dict) else None


def apply_review(meta, review):
    """The metadata as the person decided: their event date, from an official source. The
    metadata's session year was worked out for the old date, so the session clock's is used."""
    m = dict(meta)
    m.update({"event_date": review["event_date"], "date_source": "official", "session_year": None})
    return m


CLIP_DATE = re.compile(r"^\s*(\d{1,2})[-./](\d{1,2})[-./](\d{4}|\d{2})\b")   # "2-27-25 Revenue Forecasting ..."


def title_day(vid, title):
    """The day the title names, or None. A clip's title may open with it, written with dashes."""
    day = titles.title_date(title if isinstance(title, str) else "")
    m = CLIP_DATE.match(title) if day is None and isinstance(title, str) and vid.startswith("asm-") else None
    if m:
        try:
            day = dt.date(int(m[3]) + (2000 if len(m[3]) == 2 else 0), int(m[1]), int(m[2]))
        except ValueError:
            pass
    return day


def review_conflict(vid, meta, review, audio):
    """Why a person's date cannot be right as written, or None. `meta` is the metadata before the
    review. A correction is right when the title, the upload time or the clip's listed day agrees
    with it (the others may be what was wrong); when each of them speaks against it, it is most
    likely a typing mistake, and only "evidence_checked": true lets it through. More than
    TITLE_AFTER_UPLOAD_DAYS after the upload is never right. Nothing to compare with is fine."""
    day = dt.date.fromisoformat(review["event_date"])
    said = []           # what speaks against the date
    named = title_day(vid, meta.get("title"))
    if named == day:
        agrees = True
    else:
        agrees = False
        if named:
            said.append(f"the title says {named.isoformat()}")
    if vid.startswith("asm-"):
        posted, how = [], "the video host lists it on"
        if meta.get("date_source", "granicus") == "granicus":
            try:
                posted = [dt.date.fromisoformat(meta["event_date"])]
            except (KeyError, TypeError, ValueError):
                pass
    else:
        posted, how = upload_days(senate_info(audio, vid)), "it was uploaded on"
    if posted:
        after = (day - max(posted)).days
        if after > TITLE_AFTER_UPLOAD_DAYS:
            return (f"its date-review file says {day.isoformat()}, but {how} {max(posted).isoformat()}, "
                    f"{after} days earlier; fix the file")
        if any(-TITLE_AFTER_UPLOAD_DAYS <= (p - day).days <= TITLE_BEFORE_UPLOAD_DAYS for p in posted):
            agrees = True
        else:
            said.append(f"{how} {max(posted).isoformat()}")
    if agrees or not said or review.get("evidence_checked") is True:
        return None
    return (f"its date-review file says {day.isoformat()}, but {' and '.join(said)}; fix the file, or add "
            "\"evidence_checked\": true if the date is right all the same")


def date_hold(vid, meta, today: dt.date):
    """None when the event date is known and not after today (New York); else why the video waits."""
    day = meta.get("event_date")
    if not day:
        return None          # no date at all: build() lists it unexportable
    src = meta.get("date_source", "granicus" if vid.startswith("asm-") else None)
    if src not in KNOWN_DATE_SOURCES:
        what = "a guess from the upload date" if src == "upload" else f"from no stated source ({src!r})"
        return f"event date {day} is {what}; it waits for a title or official date"
    kind = "granicus" if vid.startswith("asm-") else "yt"
    if src not in ALLOWED_DATE_SOURCES[kind]:
        return f"event date {day} has date_source {src!r}, which cannot date a {'Granicus clip' if kind == 'granicus' else 'YouTube video'}"
    try:
        if dt.date.fromisoformat(day) > today:
            return f"event date {day} is after today in New York ({today.isoformat()}); not published early"
    except (TypeError, ValueError):
        return None          # build() lists a bad date unexportable
    return None


def upload_time(info):
    ts = info.get("timestamp") or info.get("release_timestamp")
    return ts if isinstance(ts, (int, float)) and not isinstance(ts, bool) else None


def upload_days(info):
    """The New York days the upload evidence names. A scheduled live stream's `timestamp` can be the
    day it was announced and `release_timestamp` the day it ran, so both count."""
    out = []
    for k in ("timestamp", "release_timestamp"):
        ts = info.get(k)
        if isinstance(ts, (int, float)) and not isinstance(ts, bool) and ts:
            out.append(dt.datetime.fromtimestamp(ts, dt.timezone.utc).astimezone(NY).date())
    return out


def title_date_hold(vid, meta, audio):
    """(None, False) unless a Senate title date cannot be checked against the upload, or is more than
    TITLE_BEFORE_UPLOAD_DAYS before or TITLE_AFTER_UPLOAD_DAYS after it; then (why, unknown). unknown
    is True when the upload evidence (info.json and its timestamp) is missing: the date is not OK,
    and a record already published keeps its last version. Only date_source "title"."""
    if vid.startswith("asm-") or meta.get("date_source") != "title":
        return None, False
    try:
        day = dt.date.fromisoformat(meta["event_date"])
    except (KeyError, TypeError, ValueError):
        return None, False   # build() lists it unexportable
    days = upload_days(senate_info(audio, vid))
    if not days:
        return (f"the title date {day.isoformat()} cannot be checked: no upload time ({vid}.info.json missing "
                "or without a timestamp); it waits for the upload evidence or a date-review file"), True
    up = max(days)      # the later one: a stream announced before the meeting ran on the later day
    fix = f"a person fixes the title or writes {vid}{REVIEW}"
    if (up - day).days > TITLE_BEFORE_UPLOAD_DAYS:
        return (f"needs review: the title date {day.isoformat()} is {(up - day).days} days before the upload "
                f"({up.isoformat()}); {fix}"), False
    if (day - up).days > TITLE_AFTER_UPLOAD_DAYS:
        return (f"needs review: the title date {day.isoformat()} is {(day - up).days} days after the upload "
                f"({up.isoformat()}); a meeting cannot be uploaded before it happens; {fix}"), False
    return None, False


# --- segments --------------------------------------------------------------------------------
def clean_text(t) -> str:
    return re.sub(r"\s+", " ", CONTROL.sub(" ", t if isinstance(t, str) else "")).strip()


# The speech engine cuts words into pieces and they are joined with spaces, so its text reads
# "long -term", "S -1242A", "11 ,560", "7 .8 %" and "O 'Mara". Each space is put back only where the
# piece after it cannot start a word; a dash with a space on both sides stays a dash.
STRAY = [
    (re.compile(r"(?<=\d) ,(?=\d{3}(?!\d))"), ","),
    (re.compile(r"(?<=\d) \.(?=\d)"), "."),
    (re.compile(r"(?<=\d) %"), "%"),
    (re.compile(r"(?<=\w) -(?=\w)"), "-"),
    (re.compile(r"(?<=\b[A-Z]) \.(?=[A-Z]\b)"), "."),
    (re.compile(r"\b([ODod]|[Mm]a|[Yy]) '(?=[A-Za-z])"), r"\1'"),
]


def join_pieces(text: str) -> str:
    for pattern, to in STRAY:
        text = pattern.sub(to, text)
    return text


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
        text = join_pieces(clean_text(text))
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


LONGEST = 30.0   # seconds: a link opens where its segment starts, so a segment is never much longer
ENOUGH = 10.0    # seconds: from here a sentence end is a good place to cut
BILL_WORD = re.compile(r"^\W*(?:senate|assembly|bills?|print|number|no\.?|calendar|chapter|section|[sa][.-]?|)$", re.I)
NUMBER_WORD = re.compile(r"^(?:\W*\d|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|"
                         r"twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|oh\b)", re.I)


def can_cut(before: str, after: str) -> bool:
    """Whether a segment may end between these two words: never inside a word the engine cut in
    pieces ("10" + ",642"), nor inside a bill number or between it and the words that name it
    ("Senate Print" + "10642"), because a number is looked for in one segment at a time."""
    if not after[:1].isalnum() or BILL_WORD.search(before):
        return False
    if NUMBER_WORD.match(before) and (after.strip(".,").lower() == "and" or re.fullmatch(r"[A-Za-z]\W*", after)):
        return False   # "one hundred" + "and twenty", "1086" + "D" (the amendment letter)
    return not NUMBER_WORD.match(after)


def word_times(turns, words):
    """For each turn, its words with their times: [(word, start or None, end or None), ...]. A turn's
    text is the engine's words in order, so they are matched in order over the whole recording; a
    word that does not match (text corrected afterwards) has no time and is never a place to cut."""
    timed = [(x, w["s"], w["e"]) for w in words
             if isinstance(w, dict) and isinstance(w.get("s"), (int, float)) and isinstance(w.get("e"), (int, float))
             for x in str(w.get("w", "")).split()]
    texts = [clean_text(t.get("text")).split() for t in turns]
    said = [x for t in texts for x in t]
    heard = [x for x, _, _ in timed]
    times = [(None, None)] * len(said)
    if said == heard:
        times = [(s, e) for _, s, e in timed]
    else:
        for a, b, n in difflib.SequenceMatcher(None, said, heard, autojunk=False).get_matching_blocks():
            for k in range(n):
                times[a + k] = timed[b + k][1:]
    out, at = [], 0
    for t in texts:
        out.append([(x, *times[at + k]) for k, x in enumerate(t)])
        at += len(t)
    return out


def cut_turn(start, end, words, longest=LONGEST, enough=ENOUGH):
    """A turn longer than `longest` seconds, cut into (start, end, text) at the engine's own word
    times: at the first sentence end past `enough` seconds, else at the longest pause before
    `longest`. Where no cut is allowed (can_cut) the piece runs on to the next place that is."""
    n, out, i, at = len(words), [], 0, start

    def cut_ok(k):   # a cut before word k
        s = words[k][1]
        return s is not None and at < s < end and can_cut(words[k - 1][0], words[k][0])

    while i < n and end - at > longest:
        best, pause = None, -1.0
        for k in range(i + 1, n):
            s = words[k][1]
            if s is None:
                continue
            if s - at > longest and best is not None:
                break
            if s - at < enough or not cut_ok(k):
                continue
            if words[k - 1][0][-1:] in ".?!":
                best = k
                break
            gap = s - (words[k - 1][2] if words[k - 1][2] is not None else s)
            if gap > pause:
                best, pause = k, gap
        if best is None:
            break
        stop = words[best - 1][2]
        stop = words[best][1] if stop is None else min(max(stop, at), words[best][1])
        out.append((at, stop, " ".join(w[0] for w in words[i:best])))
        i, at = best, words[best][1]
    out.append((at, end, " ".join(w[0] for w in words[i:])))
    return out


def senate_segments(named, guests, duration, words=()):
    """The named turns; one longer than LONGEST is cut at the engine's word times, each piece with
    the turn's speaker (4.1.0 test: turns of up to 22 minutes put links minutes early)."""
    g = verified_guests(guests)
    turns = [t for t in named["turns"] if isinstance(t, dict)]
    is_long = [isinstance(t.get("e"), (int, float)) and isinstance(t.get("s", 0), (int, float))
               and t["e"] - t.get("s", 0) > LONGEST for t in turns]
    timed = word_times(turns, words) if words and any(is_long) else [[]] * len(turns)
    rows = []
    for t, cut, w in zip(turns, is_long, timed):
        speaker = speaker_of(t, g)
        if cut and w:
            rows += [(a, b, text, speaker) for a, b, text in cut_turn(t.get("s", 0), t["e"], w)]
        else:
            rows.append((t.get("s", 0), t.get("e", 0), t.get("text"), speaker))
    return tidy(rows, duration)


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


def sound_file(year_dir, vid):
    """The sound file the batch uses in this year folder (run_all.audio_file: the first kind that is not empty)."""
    return next((p for e in AUDIO_EXTS if os.path.isfile(p := os.path.join(year_dir, f"{vid}.{e}"))
                 and os.path.getsize(p)), None)


def senate_info(audio, vid):
    """Its info.json: the newest year folder's, one that has its sound too before one that has not (as run_all.py)."""
    found = sorted(glob.glob(os.path.join(audio, "[12][0-9][0-9][0-9]", f"{glob.escape(vid)}.info.json")), reverse=True)
    for p in sorted(found, key=lambda p: not sound_file(os.path.dirname(p), vid)) if len(found) > 1 else found:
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


def chunked(asr) -> bool:
    """asr.py (LONG_AUDIO=pieces) writes "pieces": {"count": n, "piece_seconds", "overlap_seconds"}
    when it cut the audio (pieces.transcribe_in_pieces); chunked only for more than one piece. An
    older file may say "chunked": true."""
    p = asr.get("pieces")
    if isinstance(p, dict):
        n = p.get("count")
        return isinstance(n, int) and not isinstance(n, bool) and n > 1   # one piece is the whole audio
    return asr.get("chunked") is True


def slack(seconds):
    """How far the last word or turn may run past a known length (the metadata's hours are rounded
    to 0.01 h = 36 s): 60 seconds or 2 percent, whichever is more."""
    return max(60.0, 0.02 * seconds)


def other_sound(vid, out_dir, audio, roots, meta):
    """Why this video waits because its words were made from another sound than the one published with them,
    or None. The words name their sound file (asr.py); words from before that do not, and pass as always."""
    asr = read_json(os.path.join(out_dir, vid + ".asr.json"))
    if not asr.get("source_sha256"):
        return None
    if vid.startswith("asm-"):
        sha = ((clip_media(roots, meta.get("clip_dir")).get("files") or {}).get("mp3") or {}).get("sha256")
        return "media.json names another sound file than the words were made from" if sha and sha != asr["source_sha256"] else None
    try:
        files = [p for y in glob.glob(os.path.join(audio, "[12][0-9][0-9][0-9]")) if (p := sound_file(y, vid))]
        if files and not any(pieces.is_that_sound(p, asr) for p in files):
            return "its sound file is not the one the words were made from"
    except OSError:
        return "its sound file cannot be read"
    listed, heard = number(senate_info(audio, vid).get("duration")), number(asr.get("source_seconds"))
    if listed and heard and abs(listed - heard) > slack(heard):
        return f"its info.json says {listed:g} s, the sound the words were made from is {heard:g} s long"
    return None


def build(vid, out_dir, audio, assembly_roots, pipeline_commit, meta=None):
    """(the export record for one finished video (sitting_id filled in later), the media fields whose
    source is missing), or Unexportable. A missing source: no info.json timestamp (published_at), no
    mp3 sha256 (sha256_audio), no info.json or media.json length (duration_s, from the hours)."""
    o = lambda ext: os.path.join(out_dir, vid + ext)  # noqa: E731
    meta = read_json(o(".meta.json")) if meta is None else meta
    asr = read_json(o(".asr.json"))
    missing = set()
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
    chamber, source = meta.get("chamber"), "assembly" if sid.startswith("granicus:") else "senate"
    if chamber == "joint" and titles.joint_committees(title, source):
        chamber = source     # metadata written before #241 says "joint" for two committees of one house
    try:
        key = session_clock.data_key({"event_date": meta["event_date"], "chamber": chamber, "kind": meta.get("kind"),
                                      "session_type": meta.get("session_type"), "source_id": sid, "title": title})
    except ValueError as e:
        raise Unexportable(f"data key: {e}") from None
    given = meta.get("session_year")
    if given is not None and given != key["session_year"]:
        raise Unexportable(f"the metadata's session year {given!r} disagrees with the session clock's "
                           f"{key['session_year']} for {meta['event_date']}")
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
        if sha is None:
            missing.add("sha256_audio")
        segments_of = lambda d: word_segments(asr["words"], d)  # noqa: E731
    else:
        info = senate_info(audio, vid)
        duration, sha = number(info.get("duration")), None
        url = YOUTUBE.format(id=sid.split(":", 1)[1])
        ts = upload_time(info)
        published = ny_iso(dt.datetime.fromtimestamp(ts, dt.timezone.utc)) if ts is not None else None
        if published is None:
            missing.add("published_at")
        named, guests = read_json(o(NAMED)), read_json(o(".guests.json"))
        segments_of = lambda d: senate_segments(named, guests, d, asr["words"])  # noqa: E731
        last_word = max([last_word] + [t.get("e") for t in named["turns"] if isinstance(t, dict)
                                       and isinstance(t.get("e"), (int, float)) and not isinstance(t.get("e"), bool)])
    known = duration
    if known is None:
        missing.add("duration_s")
        hours = number(meta.get("hours"))
        known = round(hours * 3600, 3) if hours else None
    if known is None:
        duration = last_word or None
    elif last_word > known + slack(known):
        raise Unexportable(f"a word or turn ends at {last_word:g} s, past the recording's {known:g} s; "
                           "the times are wrong, not the length")
    else:
        duration = max(known, last_word)   # a little speech past the listed length: the length is short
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
                "language": "en", "chunked": chunked(asr)},
        "segments": segments,
        "checks": checks(segments),
    }
    strings = [title, url, engine, made_at] + [s["speaker"]["name_guess"] for s in segments if s["speaker"]["name_guess"]]
    for v in strings:
        what = private_in(v)
        if what:
            raise Unexportable(f"its metadata holds {what}; nothing personal or machine-specific is exported")
    return rec, missing


# --- sittings --------------------------------------------------------------------------------
MONTHS = "jan feb mar apr may jun jul aug sep sept oct nov dec".split()
# Dates, years and part numbers say which piece or which day, not which sitting: dropped first.
NOT_TOPIC = re.compile(
    r"\b\d{1,2}/\d{1,2}/\d{2,4}\b"                                   # 01/06/2027
    r"|\b\d{4}-\d{2}-\d{2}\b"                                         # 2027-01-06
    r"|\b(?:" + "|".join(MONTHS) + r")[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?\b"   # January 6, Jan. 6th
    r"|\b(?:19|20)\d{2}(?:-\d{2}(?:\d{2})?)?\b"                         # 2027, 2027-28, 2027-2028
    r"|\b\d{1,2}[-.]\d{1,2}[-.]\d{2,4}\b"                             # 01-06-27, 1.6.27
    r"|\b\d{1,2}:\d{2}(?:\s*[ap]\.?m\b\.?)?"                           # 11:00, 11:00 AM
    r"|\b(?:part|pt)\b\.?\s*(?:\d+|[ivx]+)\b"                          # Part 2, Pt. 2, Part II
    r"|#\s*\d+\b|\bno\.?\s*\d+\b"                                       # #2, No. 2
    r"|\s[-\u2013\u2014]\s*\d{1,2}\s*$")                                  # "... - 2" at the end


def _normal(title: str) -> str:
    return NOT_TOPIC.sub(" ", re.sub(r"\([^)]*\)", " ", title.lower()))


def _tokens(text: str) -> frozenset:
    out = set()
    for w in re.findall(r"\d+|[a-z]+", text):
        if w.isdigit():
            out.add(str(int(w)))       # "Cities 1" and "Cities 2" are two sittings
        elif w not in TOPIC_STOP and len(w) > 1:
            out.add(w)
    return frozenset(out)


JOINT_COMMITTEES = frozenset({"(joint committees)"})   # no title word has parentheses


def is_joint_committees(title: str, chamber: str | None) -> bool:
    """Only in a sitting of one house: a "joint" record is both houses' meeting, whatever its title."""
    return chamber in ("senate", "assembly") and titles.joint_committees(title, chamber)


def topic(title: str, chamber: str | None = None) -> frozenset:
    """The words of a title that say which sitting it is: no kind words, months, dates, years, part
    numbers or continuation words ("Continued", "Pt. 2", "Part II"). Other numbers stay. A joint
    meeting of one house's committees says so, also when its title names none of them: it is never
    the meeting of one of those committees, and never a title that could be any sitting (#241)."""
    return _tokens(_normal(title)) | (JOINT_COMMITTEES if is_joint_committees(title, chamber) else frozenset())


def phrases(title: str) -> frozenset:
    """The title's topic as a set of listed topics: "Topic Health/Medicaid" -> {health}, {medicaid}.
    A list is split at "/", ",", ";" and " - "; each piece keeps all its words, so "Higher
    Education" stays one phrase that "Education" is not, and "Health and Aging" stays one topic
    ("and" names one committee's two subjects, not two sittings)."""
    return frozenset(p for p in (_tokens(x) for x in re.split(r"[/,;]|\s[-\u2013\u2014]\s", _normal(title))) if p)


def same_sitting(a: str, b: str, chamber: str | None = None) -> bool:
    """Two titles name one sitting when their topic words are the same, or when every listed topic of
    one is a listed topic of the other (a joint hearing filmed as "Health/Medicaid" by one chamber
    and "Health" by the other). One topic merely holding the other's words is not enough:
    "Education" and "Higher Education", "Aging" and "Health and Aging" are two hearings. Nor is one
    committee in common: Finance can meet alone and with two others on one day."""
    ta, tb = topic(a, chamber), topic(b, chamber)
    if ta == tb:
        return True
    if not ta or not tb or is_joint_committees(a, chamber) or is_joint_committees(b, chamber):
        return False
    pa, pb = phrases(a), phrases(b)
    return bool(pa) and bool(pb) and (pa <= pb or pb <= pa)


SITTINGS_FILE = "sittings.json"
SITTING_KEY = re.compile(r"^[a-z]+:\d{4}-\d{2}-\d{2}:[a-z_-]+:[a-z_-]+$")


def published_sittings(base_dir, base_files):
    """[(key, ordinal, title, source id)] of the records in the baseline generation."""
    out = []
    for name in sorted(base_files or {}):
        rec = read_json(os.path.join(base_dir, name))
        try:
            chamber, day, kind, stype, n = rec["sitting_id"].rsplit(":", 4)
            out.append((f"{chamber}:{day}:{kind}:{stype}", int(n), rec["media"]["title"], rec["source_id"]))
        except (TypeError, KeyError, ValueError, AttributeError):
            continue
    return out


def seed_ordinals(published):
    days = {}
    for key, n, title, _ in published:
        slots = days.setdefault(key, [])
        while len(slots) < n:
            slots.append([])
        if title not in slots[n - 1]:
            slots[n - 1].append(title)
    return days


def load_ordinals(out, published, any_generation, rebuild=False):
    """The ordinals given so far: {"<chamber>:<day>:<kind>:<type>": [[title, ...] per ordinal]},
    from <out>/sittings.json. Missing is fine only before the first generation. A file that is
    unreadable, not that shape, or missing a published sitting is BadState (exit 2): renumbering
    would move published ordinals. rebuild=True (--rebuild-sittings) builds it again from the
    baseline generation's records instead."""
    if rebuild:
        return seed_ordinals(published)
    path = os.path.join(out, SITTINGS_FILE)
    fix = "check it, or run again with --rebuild-sittings to rebuild it from the last readable generation"
    if not os.path.lexists(path):
        if not any_generation:
            return {}
        raise BadState(f"{path} is missing but generations exist; the ordinals given so far are unknown: {fix}")
    state = read_json(path)
    if not isinstance(state, dict) or not isinstance(state.get("days"), dict):
        raise BadState(f"{path} cannot be read or has no \"days\": {fix}")
    days = state["days"]
    for k, v in days.items():
        if not SITTING_KEY.match(k) or not isinstance(v, list) or \
                not all(isinstance(slot, list) and all(isinstance(t, str) for t in slot) for slot in v):
            raise BadState(f"{path}: the entry {k!r} is not a list of title lists: {fix}")
    for key, n, _, _ in published:
        if key not in days or n > len(days[key]):
            raise BadState(f"{path} does not hold the published sitting {key}:{n}: {fix}")
    return {k: [list(t) for t in v] for k, v in days.items()}


def save_ordinals(out, days):
    write_atomic(os.path.join(out, SITTINGS_FILE), encode({"format": 1, "days": days}))


def _rank(t, seen, chamber):
    """How closely title t matches a sitting's titles: 0 the same title, 1 the same topic, 2 a listed
    topic in common (same_sitting), None no match."""
    if t in seen:
        return 0
    if any(topic(t, chamber) == topic(x, chamber) for x in seen):
        return 1
    if any(same_sitting(t, x, chamber) for x in seen):
        return 2
    return None


def sittings(records: dict, unexportable: list, ordinals: dict = None, published: list = ()):
    """Fill in each record's sitting_id. Recordings with the same chamber, day, kind and session type
    are one sitting when same_sitting() says so ("Senate Session 01/06/2027", its "- Continued" and
    its "Pt. 2" are one floor sitting; the Senate's and the Assembly's videos of one joint hearing
    are one sitting). A title with no topic words joins only other such titles; when that day also
    has sittings with a topic (in this run or given before), it could be any of them, so it is
    unexportable and a person decides. Only the very recording the last generation (`published`)
    holds in one of that day's sittings keeps it: another video with the same plain title does not.
    Published ordinals never change (`ordinals`, kept in <out>/sittings.json and updated here): a
    title seen before keeps its sitting; another title joins the sitting it matches best (the same
    topic before a shared listed topic; the earliest of equals), so a bridging title such as
    "Health/Medicaid" joins one sitting and never merges two; a title matching none takes the next
    ordinal. Within a run, single-topic titles go first (alphabetically), then topic lists."""
    ordinals = {} if ordinals is None else ordinals
    was = {(sid, key): n for key, n, _, sid in published}
    groups = {}
    for sid, rec in records.items():
        k = rec["data_key"]
        groups.setdefault((k["chamber"], k["event_date"], k["kind"], k["session_type"]), []).append(sid)
    for (chamber, day, kind, stype), sids in groups.items():
        title = {sid: records[sid]["media"]["title"] for sid in sids}
        key = f"{chamber}:{day}:{kind}:{stype}"
        slots = ordinals.setdefault(key, [])
        # a recording published while it was alone that day stays: a video posted later never takes it back (#209)
        bare = [sid for sid in sorted(sids) if not topic(title[sid], chamber) and (sid, key) not in was]
        if bare and any(topic(t, chamber) for t in [*title.values(), *(t for seen in slots for t in seen)]):
            unexportable.extend((sid, "its title names no topic and other sittings that day do; a person decides which")
                                for sid in bare)
            sids = [sid for sid in sids if sid not in bare]
        order = sorted(sids, key=lambda s: (len(phrases(title[s])), " ".join(sorted(topic(title[s], chamber))), s))
        where = {}
        for sid in order:                       # a title seen before stays where it is
            if not topic(title[sid], chamber) and (sid, key) in was:
                where[sid] = was[sid, key] - 1
                continue
            hits = [n for n, seen in enumerate(slots) if title[sid] in seen]
            if hits:
                where[sid] = min(hits)
        for sid in order:
            if sid in where:
                continue
            best = None
            for n, seen in enumerate(slots):
                r = _rank(title[sid], seen, chamber)
                if r is not None and (best is None or r < best[0]):
                    best = (r, n)
            if best is None:
                slots.append([])
                n = len(slots) - 1
            else:
                n = best[1]
            where[sid] = n
            if title[sid] not in slots[n]:
                slots[n].append(title[sid])
        for sid in order:
            n = where[sid]
            if n >= 99:
                unexportable.append((sid, "more than 99 sittings that day"))
                continue
            records[sid]["sitting_id"] = f"{key}:{n + 1}"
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


def generation_files(out, gen):
    """{name: manifest entry} of a generation whose manifest.json is readable and whose listed files
    are all there; else None (that generation cannot tell what was published)."""
    man = read_json(os.path.join(out, gen, "manifest.json"))
    if not isinstance(man, dict) or not isinstance(man.get("files"), list):
        return None
    files = {}
    for f in man["files"]:
        name = f.get("name") if isinstance(f, dict) else None
        if not isinstance(name, str) or os.path.basename(name) != name or not name.endswith(SUFFIX) \
                or not os.path.isfile(os.path.join(out, gen, name)):
            return None
        files[name] = f
    return files


def _created(out, gen):
    man = read_json(os.path.join(out, gen, "manifest.json")) or {}
    try:
        return dt.datetime.fromisoformat(man["created_at"])
    except (KeyError, TypeError, ValueError):
        return None


def baseline(out):
    """What was published last: {"generation", "files", "note", "unknown"}. From LATEST and its
    manifest. When LATEST is lost (missing, unreadable, or naming no generation folder), the newest
    generation folder by its manifest's created_at, and "note" says so. "unknown" (a reason) when
    the published set cannot be known ("maybe" then names the generation folders that could be it,
    newest first): LATEST's manifest is unreadable or lists a missing file, or
    LATEST is lost and some generation folder's manifest is unreadable (which is newest is
    unknown). No LATEST and no generation folder at all is the first run (empty, not unknown)."""
    b = {"generation": None, "files": {}, "note": None, "unknown": None, "maybe": []}
    try:
        with open(os.path.join(out, "LATEST"), encoding="utf-8") as f:
            name = f.read().strip()
        lost = None if GENERATION.match(name) and os.path.isdir(os.path.join(out, name)) else \
            f"names no generation folder ({name[:80]!r})"
    except FileNotFoundError:
        name, lost = None, "missing"
    except OSError as e:
        name, lost = None, f"unreadable ({e.strerror})"
    if not lost:
        files = generation_files(out, name)
        if files is None:
            b["unknown"] = (f"the last generation {name} (LATEST) has no readable manifest.json, or a file it lists "
                            "is missing")
            b["maybe"] = [name]
        else:
            b.update(generation=name, files=files, note=f"generation {name} (LATEST)")
        return b
    gens = sorted(g for g in os.listdir(out) if g.startswith("mt-") and GENERATION.match(g)
                  and os.path.isdir(os.path.join(out, g)))
    if not gens:
        if name is not None:
            b["unknown"] = f"LATEST {lost} and there is no generation folder"
        else:
            b["note"] = "none (no LATEST and no generation folder: the first generation)"
        return b
    readable = {g: generation_files(out, g) for g in gens}
    broken = [g for g, f in readable.items() if f is None or _created(out, g) is None]
    if broken:
        b["unknown"] = (f"LATEST is {lost} and generation(s) {', '.join(broken)} have no readable manifest; "
                        "which generation is newest is unknown")
        whole = [g for g in gens if g not in broken]
        maybe = broken + ([max(whole, key=lambda g: (_created(out, g), g))] if whole else [])
        b["maybe"] = sorted(maybe, key=lambda g: (os.path.getmtime(os.path.join(out, g)), g), reverse=True)
        return b
    newest = max(gens, key=lambda g: (_created(out, g), g))
    b.update(generation=newest, files=readable[newest],
             note=f"LATEST is {lost}; the baseline is the newest readable generation, {newest} (by its created_at)")
    return b


def retracted_before(out, gens):
    """{source_id: generation} of the drops the manifests of these generations record."""
    found = {}
    for g in gens:
        man = read_json(os.path.join(out, g, "manifest.json"))
        for x in (man.get("retracted") if isinstance(man, dict) and isinstance(man.get("retracted"), list) else []):
            if isinstance(x, dict) and isinstance(x.get("source_id"), str) and isinstance(x.get("generation"), str):
                found.setdefault(x["source_id"], x["generation"])
    return found


def whole_copy(out, gens, sid):
    """The path of the last published file of `sid` in the first of these generation folders that has
    it, when it is whole (its own checks hold; the folder's manifest cannot vouch for it); else None."""
    for g in gens:
        path = os.path.join(out, g, file_name(sid))
        if not os.path.isfile(path):
            continue
        rec = read_json(path)
        try:
            ok = rec["source_id"] == sid and rec["checks"] == checks(rec["segments"])
        except (KeyError, TypeError, ValueError):
            ok = False
        return path if ok else None
    return None


def generation_name(out, when: dt.datetime, commit):
    base = f"mt-{when.date().isoformat()}-{commit[:7] if commit else 'nocommit'}"
    name, n = base, 1
    while os.path.exists(os.path.join(out, name)):
        n += 1
        name = f"{base}-{n}"
    return name


class InputMissing(Exception):
    """A folder is not set, missing, unreadable or empty: exit 2, nothing written (empty is not done)."""


class BadState(InputMissing):
    """<out>/sittings.json cannot be trusted: exit 2, nothing written (no silent renumbering)."""


def marker_problem(path, role, what):
    """Why folder `path` is not a marked `role` folder (lane A's rule: the install step writes
    .pipeline-folder holding the role), or None. A disk that is not mounted has no marker."""
    try:
        with open(os.path.join(path, MARKER), encoding="utf-8") as f:
            got = f.read().strip()
    except OSError:
        return (f"{what} {path} has no {MARKER} file (a disk that is not mounted, or the wrong folder; the "
                f"install step writes it: echo {role} > {MARKER})")
    if got != role:
        return f"{what} {path} is marked {got!r} in {MARKER}, not {role!r} (the wrong folder)"
    return None


# A generation that would drop more than this many published records (or the share below) is not
# written unless the operator says so (--allow-mass-retract); the manifest then says
# "allow_mass_retract": true so the importer knows the drop is meant. One record dropping never
# needs the flag; every record dropping always does.
MASS_RETRACT_COUNT = 5
MASS_RETRACT_SHARE = 0.20


def is_mass_retract(dropped: int, before: int, after: int) -> bool:
    """docs/machine-transcripts-transport.md, "Retraction": dropped >= 2 and (dropped > 5 or
    dropped > 20% of the last generation), or a non-empty generation followed by an empty one."""
    if before and not after:
        return True
    return dropped >= 2 and (dropped > MASS_RETRACT_COUNT or dropped > MASS_RETRACT_SHARE * before)


def vid_of_source(sid):
    return sid.split(":", 1)[1] if sid.startswith("yt:") else "asm-" + sid.split(":", 1)[1]


def run(out, home=None, audio=None, assembly=None, now=None, pipeline_commit=None, log=print, allow_mass_retract=False,
        rebuild_sittings=False):
    """Export every finished, delivered video under <home>/out into a new generation in <out>.
    Returns {"generation", "baseline", "exported", "unchanged", "kept", "retracted", "pending",
    "unexportable", "refused"}. The folders have no default: --home / SENATE_DIARIZE_HOME and --audio
    / SENATE_AUDIO_ROOT. Raises InputMissing (exit 2) for a folder that is unset, missing, unmarked,
    unreadable or (out/) empty, and BadState (exit 2) for a sittings.json that cannot be trusted."""
    home = home or os.environ.get("SENATE_DIARIZE_HOME")
    audio = audio or os.environ.get("SENATE_AUDIO_ROOT")
    if not home:
        raise InputMissing("no pipeline folder: give --home or set SENATE_DIARIZE_HOME")
    if not audio:
        raise InputMissing("no Senate audio folder: give --audio or set SENATE_AUDIO_ROOT")
    if not os.path.isdir(home):
        raise InputMissing(f"the pipeline folder {home} is missing (not mounted?)")
    why = marker_problem(home, "pipeline", "the pipeline folder")
    if why:
        raise InputMissing(why)
    if not os.path.isdir(audio):
        raise InputMissing(f"the Senate audio folder {audio} is missing (not mounted?)")
    why = marker_problem(audio, "audio", "the Senate audio folder")
    if why:
        raise InputMissing(why)
    roots = assembly if assembly is not None else [r for r in os.environ.get("ASSEMBLY", "").split(":") if r]
    for r in roots:
        if not os.path.isdir(r):
            raise InputMissing(f"the Assembly archive root {r} is missing (not mounted?)")
        why = marker_problem(r, "assembly", "the Assembly archive root")
        if why:
            raise InputMissing(why)
    if pipeline_commit is not None and not re.fullmatch(r"[0-9a-f]{40}", pipeline_commit):
        pipeline_commit = None
    out_dir = os.path.join(home, "out")
    if not os.path.isdir(out_dir):
        raise InputMissing(f"no out folder at {out_dir}")
    try:
        names = os.listdir(out_dir)
    except OSError as e:
        raise InputMissing(f"the out folder {out_dir} cannot be read ({e.strerror})") from None
    ids = sorted(n[: -len(".meta.json")] for n in names if n.endswith(".meta.json") and not n.startswith("."))
    if not ids:
        raise InputMissing(f"the out folder {out_dir} is empty (no <id>.meta.json): empty is not done, nothing written")
    os.makedirs(out, exist_ok=True)
    when = now_ny(now)

    # transient: the video is not (or not yet again) whole on disk, or the evidence to check it is
    # missing; its last published version stays. definite: the record itself says it must not be
    # published (see the docstring at the top).
    pending, transient, problems, records, missing = [], set(), [], {}, {}
    for vid in ids:
        meta = read_json(os.path.join(out_dir, vid + ".meta.json"))
        why = pending_reason(out_dir, vid) or other_sound(vid, out_dir, audio, roots, meta)
        unknown = bool(why)
        if not why:
            review, why = date_review(out_dir, vid)
            unknown = bool(why)
            if review and review["event_date"] > when.date().isoformat():
                # a reviewed date after today is most likely a typo: held as unknown, so a published
                # video keeps its last version instead of being retracted
                review, unknown = None, True
                why = (f"its date-review file gives event_date {review_day(out_dir, vid)}, after today in New York"
                       f" ({when.date().isoformat()}); fix the file")
            if review:
                why = review_conflict(vid, meta, review, audio)
                unknown = bool(why)      # held as unknown, like a date after today: a published video stays
                meta = apply_review(meta, review)
        if not why:
            why = date_hold(vid, meta, when.date())
        if not why:
            why, unknown = title_date_hold(vid, meta, audio)
        if why:
            if unknown:
                transient.add(vid)
            pending.append({"id": vid, "reason": why})
            continue
        try:
            rec, gone = build(vid, out_dir, audio, roots, pipeline_commit, meta=meta)
        except Unexportable as e:
            problems.append((vid, str(e)))
            continue
        if rec["source_id"] in records:
            problems.append((vid, f"{rec['source_id']} is exported from another id already"))
            continue
        records[rec["source_id"]] = rec
        missing[rec["source_id"]] = gone

    base = baseline(out)
    prev, prev_files = base["generation"], base["files"]
    prev_dir = os.path.join(out, prev) if prev else None
    if base["note"] and not base["note"].startswith("generation "):
        log(f"export: baseline: {base['note']}")

    any_generation = bool(prev) or bool(base["unknown"]) or any(
        g.startswith("mt-") and os.path.isdir(os.path.join(out, g)) for g in os.listdir(out))
    published = published_sittings(prev_dir, prev_files)
    ordinals = load_ordinals(out, published, any_generation, rebuild=rebuild_sittings)
    if rebuild_sittings:
        log(f"export: sittings.json rebuilt from {prev or 'nothing (no readable generation)'}")
    late = []
    sittings(records, late, ordinals, published)
    vid_of = {session_clock.source_id_of(v): v for v in ids if _sid_ok(v)}
    problems += [(vid_of.get(sid, sid), why) for sid, why in late]
    unexportable = [{"id": v, "reason": why} for v, why in sorted(problems)]

    exported, unchanged, kept = [], [], []
    staged = {}       # name -> bytes, or the path of an already published file to link unchanged
    for sid, rec in sorted(records.items()):
        body = encode(rec)
        name = file_name(sid)
        if name in prev_files and prev_files[name].get("sha256") == sha256_hex(body):
            unchanged.append(sid)
            staged[name] = os.path.join(prev_dir, name)
            continue
        if name in prev_files and missing.get(sid):
            # a source is missing now (info.json, media.json): never overwrite a published value with null
            old = read_json(os.path.join(prev_dir, name)) or {}
            lost = sorted(f for f in missing[sid] if (old.get("media") or {}).get(f) not in (None, rec["media"][f]))
            if lost:
                kept.append({"source_id": sid, "reason": f"the source of {', '.join(lost)} is missing now (info.json or "
                                                         "media.json); the last published version stays"})
                staged[name] = os.path.join(prev_dir, name)
                continue
        exported.append(sid)
        staged[name] = body
    why_of = {v["id"]: v["reason"] for v in pending}
    why_of.update({u["id"]: u["reason"] for u in unexportable})
    retracted = []
    for name in sorted(prev_files):
        if name in staged:
            continue
        sid = name[: -len(SUFFIX)].replace("_", ":", 1)
        vid = vid_of_source(sid)
        if vid in transient:
            # still growing, being copied, not re-marked done, evidence missing: keep what was published
            kept.append({"source_id": sid, "reason": why_of[vid]})
            staged[name] = os.path.join(prev_dir, name)
        else:
            retracted.append({"source_id": sid, "reason": why_of.get(vid, "no longer in out/ (its metadata is gone)")})

    dropped = retracted_before(out, [prev] if prev else [])
    if base["unknown"]:
        # what was published is unknown, but a transient video's last file may still be there and whole
        gens = [g for g in os.listdir(out) if g.startswith("mt-") and os.path.isdir(os.path.join(out, g))]
        dropped = retracted_before(out, sorted(gens))
        for vid in sorted(transient):
            sid = session_clock.source_id_of(vid) if _sid_ok(vid) else None
            path = whole_copy(out, base["maybe"], sid) if sid and sid not in dropped else None
            if path:
                kept.append({"source_id": sid, "reason": why_of[vid]})
                staged[file_name(sid)] = path
        for g in gens:            # every recording a readable generation held and this one does not
            for name in generation_files(out, g) or {}:
                if name not in staged:
                    dropped.setdefault(name[: -len(SUFFIX)].replace("_", ":", 1), None)

    mass = bool(base["unknown"]) or is_mass_retract(len(retracted), len(prev_files), len(staged))
    refused = mass and not allow_mass_retract
    odd = base["unknown"] or (base["note"] if base["generation"] and not base["note"].startswith("generation ") else None)
    report = {"at": ny_iso(when), "unexportable": unexportable, "pending": pending, "kept": kept, "retracted": retracted}
    if odd:
        report["baseline"] = odd     # only when LATEST is lost or the published set unknown: a quiet run stays quiet
    if refused and base["unknown"]:
        report["refused"] = (f"the published baseline is unknown: {base['unknown']}; nothing can be counted as "
                             "retracted, so not written. Restore LATEST or the manifest; if a fresh published set "
                             "is meant, run again with --allow-mass-retract")
    elif refused:
        report["refused"] = (f"this run would retract {len(retracted)} of the {len(prev_files)} published records "
                             f"(generation {prev}); not written. Check the folders; if the drop is meant, "
                             "run again with --allow-mass-retract")
    # the reason file is written on every run, a refused one too; the published side (generations,
    # LATEST, sittings.json) only when a generation may be written
    write_atomic(os.path.join(out, "unexportable.json"), encode(report))
    result = {"generation": None, "baseline": base["unknown"] or base["note"], "exported": exported, "unchanged": unchanged,
              "kept": kept, "retracted": retracted, "pending": pending, "unexportable": unexportable, "refused": refused}
    if refused:
        log(f"export: WARN {report['refused']}")
        return result
    if not exported and not retracted and not base["unknown"]:
        save_ordinals(out, ordinals)
        if prev and not base["note"].startswith("generation "):
            write_atomic(os.path.join(out, "LATEST"), (prev + "\n").encode("utf-8"))
            log(f"export: LATEST written again: {prev}")
        log(f"export: nothing new ({len(unchanged)} unchanged, {len(kept)} kept, {len(pending)} pending, "
            f"{len(unexportable)} unexportable)")
        return result

    gen = generation_name(out, when, pipeline_commit)
    stage = os.path.join(out, f".staging-{gen}-{os.getpid()}")
    os.makedirs(stage)
    try:
        files = []
        for name in sorted(staged):
            dest = os.path.join(stage, name)
            body = staged[name]
            if isinstance(body, str):
                try:
                    os.link(body, dest)
                except OSError:
                    shutil.copy2(body, dest)
                with open(dest, "rb") as f:
                    body = f.read()
            else:
                write_atomic(dest, body)
            segs = json.loads(body)["checks"]["segments"]
            files.append({"name": name, "sha256": sha256_hex(body), "bytes": len(body), "segments": segs})
        manifest = {"format": 1, "kind": "machine-transcript-export", "generation": gen, "created_at": ny_iso(when),
                    "files": files, "counts": {"files": len(files), "segments": sum(f["segments"] for f in files)}}
        if allow_mass_retract and mass:
            manifest["allow_mass_retract"] = True
        for x in retracted:
            dropped[x["source_id"]] = gen
        gone = [{"source_id": sid, "generation": g or gen} for sid, g in sorted(dropped.items()) if file_name(sid) not in staged]
        if gone:
            manifest["retracted"] = gone
            if retracted and not base["unknown"]:
                manifest["retracted_from"] = len(prev_files)
        write_atomic(os.path.join(stage, "manifest.json"), (json.dumps(manifest, indent=2) + "\n").encode("utf-8"))
        # The ordinals first: a crash after this leaves only sittings nobody has seen, which the next
        # run gives again; the other way round, a generation whose ordinals are lost stops every run.
        save_ordinals(out, ordinals)
        os.rename(stage, os.path.join(out, gen))
    except BaseException:
        # leave nothing half made under a generation's name; the staging folder is moved aside, not deleted
        if os.path.isdir(stage):
            os.rename(stage, os.path.join(out, f".failed-{gen}-{os.getpid()}"))
        raise
    write_atomic(os.path.join(out, "LATEST"), (gen + "\n").encode("utf-8"))
    result["generation"] = gen
    log(f"export: generation {gen}: exported {len(exported)}, unchanged {len(unchanged)}, kept {len(kept)}, "
        f"retracted {len(retracted)}, pending {len(pending)}, unexportable {len(unexportable)}")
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
    ap.add_argument("--allow-mass-retract", action="store_true",
                    help="write a generation even when it drops many published records or the baseline is unknown")
    ap.add_argument("--rebuild-sittings", action="store_true",
                    help="rebuild sittings.json from the last readable generation (only when it is lost or broken)")
    a = ap.parse_args(argv)
    try:
        r = run(a.out, home=a.home, audio=a.audio,
                assembly=[x for x in a.assembly.split(":") if x] if a.assembly else None, pipeline_commit=a.pipeline_commit,
                allow_mass_retract=a.allow_mass_retract, rebuild_sittings=a.rebuild_sittings)
    except InputMissing as e:
        print(f"export: {e}", file=sys.stderr)
        return 2
    for u in r["unexportable"]:
        print(f"export: unexportable {u['id']}: {u['reason']}")
    for x in r["kept"]:
        print(f"export: kept {x['source_id']} (last published version): {x['reason']}")
    for x in r["retracted"]:
        print(f"export: {'would retract' if r['refused'] else 'retracted'} {x['source_id']}: {x['reason']}")
    if r["refused"]:
        return 4
    if r["retracted"]:
        print(f"export: WARN {len(r['retracted'])} published record(s) retracted in generation {r['generation']}")
    if r["unexportable"]:
        print(f"export: WARN {len(r['unexportable'])} finished video(s) unexportable (listed above)")
    nothing = not r["exported"] and not r["unchanged"] and not r["unexportable"]
    if nothing:
        print(f"export: WARN every video in out/ is pending ({len(r['pending'])}); " +
              (f"the last published version of {len(r['kept'])} stays" if r["kept"] else "nothing could be exported"))
    if r["unexportable"] and r["retracted"]:
        return 5
    if r["unexportable"]:
        return 1
    return 3 if r["retracted"] or nothing else 0


if __name__ == "__main__":
    sys.exit(main())
