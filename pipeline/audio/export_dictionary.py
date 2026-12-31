"""Add new Senate dictionary candidates to hearings-transcripts' misheard-unchecked.csv.

Reads every out/<id>.dict.json (dictionary_candidates.py), adds the pairs up across sessions and
appends the new, repeated ones to lexicon/civic-dictionary/misheard-unchecked.csv in a local
clone of BetaNYC/hearings-transcripts. It never writes misheard.csv: a row moves there only after
a person listens to the recording.

Usage:
  export_dictionary.py --dict ~/hearings-transcripts/lexicon/civic-dictionary [--min-count 3] [--dry-run]

Rules:
  * A pair is added once. Pairs already in misheard.csv or misheard-unchecked.csv are skipped, and
    every pair ever exported is remembered in out/dictionary-exported.json, so a row a person
    deletes as wrong never comes back. When that ledger is lost, nothing is added until it is restored.
  * Only pairs heard at least --min-count times in all (default 3) are added: one-off slips are
    not worth a person's time.
  * Names: the dictionary holds the names of elected officials only, never staff or witnesses.
    A pair whose right spelling is a name is added only when the name is a State legislator in
    terms.csv (kinds state-senator, state-assembly-member). Other name pairs are left out and
    counted in the summary.
  * Only sessions whose date is known are used: out/<id>.meta.json must give an event_date with a
    stated source (date_source "title" or "granicus") equal to the date the candidates were made
    for. A .dict.json from an older version that went by a guessed date (the upload day) is left
    out, and the summary says how many and why.
  * Noise (dictionary_candidates.not_for_a_person: number formats, grammar, cut-off formulas) is left
    out, never a name, a vote word or two different numbers.
  * `correct` is spelled as terms.csv spells a State legislator ("O'Mara", "Hoylman-Sigal"); the
    candidates have no punctuation. Pairs are compared without punctuation, so a row a person
    respelled is the same row.
  * Columns are the file's own: heard, correct, note, added_by, added. `note` gives the count,
    the sessions, a YouTube link a few seconds before the first example, and the page and line of
    the Senate's official transcript.
"""
from __future__ import annotations

import argparse
import collections
import csv
import datetime as dt
import glob
import io
import json
import os
import re
import unicodedata

import sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
from dictionary_candidates import not_for_a_person
H = folders.diarize_home()
STATE = f"{H}/out/dictionary-exported.json"
FIELDS = ["heard", "correct", "note", "added_by", "added"]
ADDED_BY = ("AI assistant (Senate audio pipeline); checked against the Senate's official "
            "transcript, not against the recording")
NOTE_START = "NY Senate floor, Whisper vs. the official transcript"
LEGISLATOR_KINDS = {"state-senator", "state-assembly-member"}
SMALL = {"a", "an", "the", "and", "of", "to", "senator", "senators", "mr", "madam", "president",
         "acting", "leader", "on", "for", "in"}


def line_ending(path: str) -> str:
    """The file's own line ending (the dictionary's CSVs use CRLF), so appended rows match."""
    try:
        with open(path, "rb") as f:
            return "\r\n" if b"\r\n" in f.readline() else "\n"
    except FileNotFoundError:
        return "\r\n"


def key(heard: str, correct: str) -> str:
    """One pair's key, the same however its punctuation is written: "hoylman sigal" is "Hoylman-Sigal"."""
    return f"{' '.join(tokens(heard))}\t{' '.join(tokens(correct))}"


def tokens(text: str) -> list[str]:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.findall(r"[a-z0-9]+", re.sub(r"['’]", "", text.lower()))


def legislator_tokens(dict_dir: str) -> set[str]:
    out: set[str] = set()
    with open(os.path.join(dict_dir, "terms.csv"), encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if LEGISLATOR_KINDS & set((row.get("kind") or "").split(";")):
                out.update(t for t in tokens(row["term"]) if len(t) > 2)
    return out


def legislator_spellings(dict_dir: str) -> dict[tuple[str, ...], str]:
    """{("hoylman", "sigal"): "Hoylman-Sigal", ("omara",): "O'Mara"}: the words of State legislators'
    names in terms.csv that hold a hyphen, an apostrophe or an accent."""
    out: dict[tuple[str, ...], str] = {}
    with open(os.path.join(dict_dir, "terms.csv"), encoding="utf-8", newline="") as f:
        for row in csv.DictReader(f):
            if LEGISLATOR_KINDS & set((row.get("kind") or "").split(";")):
                for word in row["term"].split():
                    word = word.strip(".,\"()")
                    if not re.fullmatch(r"[A-Za-z0-9.]*", word) and tokens(word):
                        out[tuple(tokens(word))] = word
    return out


def spelled(correct: str, spellings: dict[tuple[str, ...], str]) -> str:
    """`correct` with each legislator's name as terms.csv writes it."""
    words, out, i = correct.split(), [], 0
    low = [" ".join(tokens(w)) for w in words]
    while i < len(words):
        n = next((n for n in (3, 2, 1) if tuple(low[i:i + n]) in spellings), 0)
        out.append(spellings[tuple(low[i:i + n])] if n else words[i])
        i += n or 1
    return " ".join(out)


def noise(p: dict, legislators: set[str]) -> bool:
    """A name is never noise: the pair's own kind says so, or terms.csv does ("five" / "May")."""
    return p["kind"] != "name" and not_for_a_person(tuple(tokens(p["heard"])), tuple(tokens(p["correct"])), legislators)


def existing_keys(dict_dir: str) -> set[str]:
    keys = set()
    for name in ("misheard.csv", "misheard-unchecked.csv"):
        p = os.path.join(dict_dir, name)
        if os.path.exists(p):
            with open(p, encoding="utf-8", newline="") as f:
                keys |= {key(r["heard"], r["correct"]) for r in csv.DictReader(f) if r.get("heard")}
    return keys


def load_ledger(path: str) -> set[str]:
    """The keys of every pair ever exported; empty when there is no file."""
    if not os.path.exists(path):
        return set()
    try:
        with open(path) as f:
            lines = json.load(f)
        pairs = [line.split("\t") for line in lines] if isinstance(lines, list) else [[]]
        if all(len(p) == 2 and tokens(p[0]) and tokens(p[1]) for p in pairs):
            return {key(*p) for p in pairs}
    except (OSError, ValueError, TypeError, AttributeError):
        pass
    raise SystemExit(f"the ledger of exported pairs ({path}) cannot be read: it must be a JSON list of "
                     "\"heard<tab>correct\" lines. Restore or fix it; nothing written")


def ledger_lost(dict_dir: str, exported: set[str]) -> bool:
    """True when either list holds rows this script added (a person may have moved them) but the ledger
    is empty: rows a person deleted would all come back."""
    if exported:
        return False
    for name in ("misheard.csv", "misheard-unchecked.csv"):
        p = os.path.join(dict_dir, name)
        if os.path.exists(p):
            with open(p, encoding="utf-8", newline="") as f:
                if any(r.get("added_by") == ADDED_BY or (r.get("note") or "").startswith(NOTE_START) for r in csv.DictReader(f)):
                    return True
    return False


def name_ok(correct: str, legislators: set[str]) -> bool:
    toks = tokens(correct)
    return any(t in legislators for t in toks) and all(t in legislators or t in SMALL for t in toks)


def aggregate(files: list[dict]) -> dict[str, dict]:
    pairs: dict[str, dict] = {}
    for d in files:
        for r in d["rows"]:
            k = key(r["heard"], r["correct"])
            p = pairs.setdefault(k, {"heard": r["heard"], "correct": r["correct"], "kind": r["kind"],
                                     "count": 0, "sessions": [], "first": None})
            p["count"] += r["count"]
            p["sessions"].append(d.get("date") or d["video_id"])
            first = (d.get("date") or "", d["video_id"], r["times"][0], r["page"], r["line"])
            if p["first"] is None or first < p["first"]:
                p["first"] = first
    return pairs


def note(p: dict) -> str:
    date, vid, t, page, line = p["first"]
    sessions = sorted(set(p["sessions"]))
    where = f"{len(sessions)} sessions ({sessions[0]} to {sessions[-1]})" if len(sessions) > 1 else f"1 session ({sessions[0]})"
    return (f"{NOTE_START} ({p['kind']}): heard {p['count']} "
            f"times in {where}. Listen: https://www.youtube.com/watch?v={vid}&t={max(int(t) - 3, 0)}s "
            f"(transcript of {date}, page {page}, line {line})")


KNOWN_DATE_SOURCES = ("title", "granicus")


def load_sessions(out_dir: str) -> tuple[list[dict], collections.Counter]:
    """Every <id>.dict.json whose date is known (see Rules), and a count of those left out, by why."""
    files, left_out = [], collections.Counter()
    for f in sorted(glob.glob(os.path.join(out_dir, "*.dict.json"))):
        try:
            with open(f) as fh:
                d = json.load(fh)
        except (OSError, ValueError):
            left_out["unreadable"] += 1
            continue
        try:
            with open(os.path.join(out_dir, f"{d.get('video_id')}.meta.json")) as fh:
                meta = json.load(fh)
        except (OSError, ValueError):
            left_out["no metadata"] += 1
            continue
        if not meta.get("event_date") or meta.get("date_source") not in KNOWN_DATE_SOURCES:
            left_out["date not known"] += 1
        elif meta["event_date"] != d.get("date"):
            left_out["date differs from the metadata"] += 1
        else:
            files.append(d)
    return files, left_out


def summary(files, rows, skipped, left_out) -> str:
    s = f"sessions {len(files)}; new rows {len(rows)}; skipped {dict(skipped)}"
    if left_out:
        s += (f"; left out {sum(left_out.values())} session file(s) whose date is not known"
              f" ({', '.join(f'{k}: {v}' for k, v in sorted(left_out.items()))})")
    return s


def plan(pairs: dict[str, dict], *, existing: set[str], exported: set[str], legislators: set[str],
         min_count: int) -> tuple[list[dict], collections.Counter]:
    skipped: collections.Counter = collections.Counter()
    new = []
    for k, p in pairs.items():
        if k in existing or k in exported:
            skipped["already listed or exported"] += 1
        elif p["count"] < min_count:
            skipped[f"heard fewer than {min_count} times"] += 1
        elif p["kind"] == "name" and not name_ok(p["correct"], legislators):
            skipped["name not a State legislator"] += 1
        elif noise(p, legislators):
            skipped["number format or grammar"] += 1
        else:
            new.append(p)
    new.sort(key=lambda p: (-p["count"], p["kind"] != "name", p["heard"]))
    return new, skipped


def main() -> None:
    folders.require(["SENATE_DIARIZE_HOME"])
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--dict", required=True, help="hearings-transcripts/lexicon/civic-dictionary")
    ap.add_argument("--min-count", type=int, default=3)
    ap.add_argument("--dry-run", action="store_true")
    A = ap.parse_args()
    dict_dir = os.path.expanduser(A.dict)
    files, left_out = load_sessions(f"{H}/out")
    exported = load_ledger(STATE)
    if ledger_lost(dict_dir, exported):
        why = (f"the ledger of exported pairs ({STATE}) is missing or empty, but the dictionary already holds rows "
               "from it; rows a person deleted would come back. Restore the ledger; nothing written")
        if not A.dry_run:
            raise SystemExit(why)
        print(f"dry run: {why}")
    new, skipped = plan(aggregate(files), existing=existing_keys(dict_dir), exported=exported,
                        legislators=legislator_tokens(dict_dir), min_count=A.min_count)
    spellings = legislator_spellings(dict_dir)
    today = dt.date.today().isoformat()
    rows = [{"heard": p["heard"], "correct": spelled(p["correct"], spellings), "note": note(p), "added_by": ADDED_BY,
             "added": today} for p in new]
    print(summary(files, rows, skipped, left_out))
    if A.dry_run or not rows:
        for r in rows[:30]:
            print(f"  {r['heard']} -> {r['correct']}")
        return
    path = os.path.join(dict_dir, "misheard-unchecked.csv")
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=FIELDS, lineterminator=line_ending(path))
    if not os.path.exists(path) or os.path.getsize(path) == 0:
        w.writeheader()
    w.writerows(rows)
    with open(path, "a", encoding="utf-8", newline="") as f:
        f.write(buf.getvalue())
    exported |= {key(r["heard"], r["correct"]) for r in rows}
    tmp = STATE + ".tmp"
    json.dump(sorted(exported), open(tmp, "w"), indent=0)
    os.replace(tmp, STATE)


if __name__ == "__main__":
    main()
