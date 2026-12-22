"""Step 4: check the names of guests (people who are not senators) against official lists.

name.py names guests from what Whisper heard ("GUEST Surika Kapoor"), so the spelling can be
wrong. This step looks for the same person in official Senate records and, when exactly one
official name fits, records the official spelling and where it came from.

Official lists:
  nominees  : the floor transcript reads each nomination out, "Sarika Kapoor, of Nassau County".
              We look at floor transcripts from the video's date to --days after it.
  witnesses : a public hearing transcript labels each speaker ("GABRIEL O'MALLEY:"). We use the
              hearing transcripts with the video's date.

Usage:
  verify_guests.py <id> [--date YYYY-MM-DD] [--days 14] [--thr 0.6]
Reads  out/<id>.named.thr<thr>.json, ~/senate-audio/<year>/<id>.info.json (for the date),
       work/steno/steno_<date>.txt, work/hearings/hearing_<date>__*.txt
Writes out/<id>.guests.json. Never changes the named file. A guest with no single official
match stays "verified": false, and the MCP should not show that name.
"""
import argparse
import sys, collections, datetime, difflib, glob, json, os, re

H = os.environ.get("SENATE_DIARIZE_HOME") or os.path.expanduser("~/senate-diarize")
AUDIO = os.environ.get("SENATE_AUDIO_ROOT") or os.path.expanduser("~/senate-audio")


def norm(s):
    return re.sub(r"[^a-z]", "", s.lower())


def soundex(s):
    s = norm(s)
    if not s:
        return ""
    codes = {**dict.fromkeys("bfpv", "1"), **dict.fromkeys("cgjkqsxz", "2"), **dict.fromkeys("dt", "3"),
             "l": "4", **dict.fromkeys("mn", "5"), "r": "6"}
    out, last = s[0].upper(), codes.get(s[0], "")
    for ch in s[1:]:
        c = codes.get(ch, "")
        if c and c != last:
            out += c
        if ch not in "hw":
            last = c
    return (out + "000")[:4]


def parts(name):
    """first and last name, skipping initials ("R. Nadine Fontaine" -> Nadine, Fontaine)."""
    toks = [t for t in re.split(r"\s+", name.strip()) if len(norm(t)) > 1]
    if not toks:
        return "", ""
    return (toks[0] if len(toks) > 1 else ""), toks[-1]


def close(a, b, cut):
    a, b = norm(a), norm(b)
    return bool(a) and bool(b) and (a == b or difflib.SequenceMatcher(None, a, b).ratio() >= cut or soundex(a) == soundex(b))


def score(heard, official):
    """0 = no match. Higher = better. Last names must sound alike; so must first names."""
    hf, hl = parts(heard)
    of, ol = parts(official)
    if not close(hl, ol, 0.8):
        return 0.0
    if hf and of and not close(hf, of, 0.7):
        return 0.0
    full = difflib.SequenceMatcher(None, norm(heard), norm(f"{of} {ol}")).ratio()
    return round(1 + full, 3)


# ---------- reading transcripts with page and line numbers ----------
def flatten(path):
    """Text of a transcript as one string, plus where each line starts (page, line)."""
    text, marks, page = "", [], None
    for raw in open(path, errors="replace").read().splitlines():
        if re.fullmatch(r"\s{20,}\d{1,5}\s*", raw):      # page number line
            page = int(raw.strip())
            continue
        m = re.match(r"\s*(\d{1,2})\s(.*)", raw)
        if not m or not m.group(2).strip():
            continue
        marks.append((len(text), page, int(m.group(1))))
        text += re.sub(r"\s+", " ", m.group(2)).strip() + " "
    return text, marks


def where(marks, pos):
    best = None
    for off, page, line in marks:
        if off > pos:
            break
        best = (page, line)
    return best or (None, None)


NAME = r"(?:[A-Z][a-zA-Z'\-]*\.?\s){1,4}?[A-Z][a-zA-Z'\-]+"
NOMINEE = re.compile(rf"({NAME}),\s+of\s+([A-Z][a-z]+(?:\s[A-Z][a-z]+)?)\s+County")
POST = re.compile(r"As ([A-Z][^:;]{3,80}):")


def nominees(path, date):
    text, marks = flatten(path)
    out = []
    for m in NOMINEE.finditer(text):
        name = re.sub(r"^(?:And|and)\s", "", m.group(1)).strip()
        post = None
        for p in POST.finditer(text, max(0, m.start() - 1500), m.start()):
            post = p.group(1)
        page, line = where(marks, m.start())
        out.append({"name": name, "detail": f"of {m.group(2)} County" + (f"; {post}" if post else ""),
                    "source": f"Senate floor transcript {date}", "file": os.path.basename(path), "page": page, "line": line,
                    "kind": "nominee"})
    return out


SKIP = re.compile(r"^(SENATOR|AS+EMBLY|CHAIR|PRESIDING|PRESENT|SPEAKERS|PANEL|OFF-CAMERA|UNIDENTIFIED|THE |ALL |AUDIENCE|ACTING)")
TITLE = re.compile(r"^(DA|DR\.?|JUDGE|JUSTICE|COMMISSIONER|MR\.?|MS\.?|MRS\.?|HON\.?)\s+")
# budget hearings label people by job and last name only: "DOL COMMISSIONER REARDON"
JOB = re.compile(r"\b(COMMISSIONER|CMM?R|COMMR|DIRECTOR|PRESIDENT|MAYOR|CHAIR|SUPERINTENDENT|SUPT|DEPUTY|DEP|CHANCELLOR|"
                 r"CEO|CFO|CCO|COUNSEL|ADMINISTRATOR|JUDGE|ADVISOR|EXEC|PRO TEM|INSPECTOR|COMPTROLLER|SECRETARY)\b\.?")


def witnesses(path, date):
    raw = open(path, errors="replace").read()
    seen, out, page = set(), [], None
    for ln in raw.splitlines():
        if re.fullmatch(r"\s{20,}\d{1,5}\s*", ln):
            page = int(ln.strip()); continue
        # a speaker label starts a transcript line and is followed by what they said
        m = re.match(r"\s*(\d{1,2})\s+([A-Z][A-Z.'\-]+(?: [A-Z][A-Z.'\-]+){0,5}):\s+\S", ln)
        if not m:
            continue
        label = m.group(2).strip()
        if SKIP.match(label) or label in seen:
            continue
        seen.add(label)
        if JOB.search(label) or len(label.split()) == 1:
            # job title + last name only: the first name is not in the record
            out.append({"name": label.split()[-1].title(), "detail": label.title(), "partial": True,
                        "source": f"Senate public hearing transcript {date}", "file": os.path.basename(path),
                        "page": page, "line": int(m.group(1)), "kind": "witness"})
            continue
        name = TITLE.sub("", label)
        # the speaker list on the first pages has the same name in normal case
        mixed = re.search(re.escape(name), raw, flags=re.I)
        nice = mixed.group(0) if mixed and not mixed.group(0).isupper() else name.title()
        out.append({"name": nice, "detail": None, "source": f"Senate public hearing transcript {date}",
                    "file": os.path.basename(path), "page": page, "line": int(m.group(1)), "kind": "witness"})
    return out


def video_date(vid):
    """The video's date from its title, with the batch's own parser (titles.py: 2- or 4-digit years)."""
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import titles
    for f in glob.glob(f"{glob.escape(AUDIO)}/*/{glob.escape(vid)}.info.json"):
        with open(f) as fh:
            day = titles.title_date(json.load(fh).get("title", ""))
        if day:
            return day.isoformat()
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("id"); ap.add_argument("--date"); ap.add_argument("--days", type=int, default=14)
    ap.add_argument("--thr", default="0.6")
    A = ap.parse_args()
    named = json.load(open(f"{H}/out/{A.id}.named.thr{A.thr}.json"))
    date = A.date or video_date(A.id)

    heard = collections.defaultdict(lambda: {"seconds": 0.0, "voices": set(), "turns": 0})
    for t in named["turns"]:
        if t["name"] and t["name"].startswith("GUEST "):
            g = heard[t["name"][6:]]
            g["seconds"] += t["e"] - t["s"]; g["voices"].add(t["voice"]); g["turns"] += 1

    official, used = [], []
    if date:
        d0 = datetime.date.fromisoformat(date)
        for k in range(A.days + 1):
            d = (d0 + datetime.timedelta(days=k)).isoformat()
            p = f"{H}/work/steno/steno_{d}.txt"
            if os.path.exists(p):
                official += nominees(p, d); used.append(os.path.basename(p))
        for p in sorted(glob.glob(f"{H}/work/hearings/hearing_{date}__*.txt")):
            official += witnesses(p, date); used.append(os.path.basename(p))

    guests = []
    for name, g in sorted(heard.items(), key=lambda x: -x[1]["seconds"]):
        scored = sorted(((score(name, o["name"]), o) for o in official), key=lambda x: -x[0])
        scored = [x for x in scored if x[0] > 0]
        # the same person can be read out more than once; count distinct official names
        distinct = {}
        for s, o in scored:
            distinct.setdefault(norm(o["name"]), (s, o))
        best = sorted(distinct.values(), key=lambda x: -x[0])
        row = {"heard": name, "label": f"GUEST {name}", "seconds": round(g["seconds"], 1),
               "voices": sorted(g["voices"]), "turns": g["turns"]}
        if best and best[0][1].get("partial"):
            row.update({"verified": False, "kind": "witness", "candidates": [o["detail"] for _, o in best[:3]],
                        "why": "the official record has the last name only"})
        elif best and (len(best) == 1 or best[0][0] - best[1][0] >= 0.15):
            s, o = best[0]
            row.update({"verified": True, "official": o["name"], "kind": o["kind"], "detail": o["detail"],
                        "source": o["source"], "file": o["file"], "page": o["page"], "line": o["line"], "score": s})
        else:
            row.update({"verified": False, "kind": "guest",
                        "candidates": [o["name"] for _, o in best[:3]],
                        "why": "two or more official names fit" if best else "no official name fits"})
        guests.append(row)

    out = {"id": A.id, "date": date, "sources_checked": used, "official_names_found": len(official),
           "guests": guests, "verified": sum(1 for g in guests if g["verified"]), "unverified": sum(1 for g in guests if not g["verified"])}
    json.dump(out, open(f"{H}/out/{A.id}.guests.json", "w"), indent=1)
    print(json.dumps({k: v for k, v in out.items() if k != "guests"}))
    for g in guests:
        print(("OK  " if g["verified"] else "??  ") + f"{g['heard']:<28} -> " + (g.get("official") or "-") + (f"  ({g['source']}, p{g['page']} l{g['line']})" if g["verified"] else f"  [{g['why']}]"))


if __name__ == "__main__":
    main()
