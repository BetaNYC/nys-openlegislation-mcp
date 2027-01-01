"""Build one index of the Assembly archive, with the data key for every clip folder, old or new.

Older media.json files were written before the data key existed. Nothing is rewritten: this
reads each media.json and computes session_year (the odd start year of the two-year term),
event_date, calendar_year, chamber, kind and source_id, preferring a value the file already has.

  python3 build_index.py ARCHIVE_ROOT --out clips.jsonl     # one JSON line per clip folder
  python3 build_index.py ARCHIVE_ROOT                       # print the problems only

It only reads ARCHIVE_ROOT. The index goes where --out says (write it to a local disk first and
copy it to the share when the share can be written). Exit 1 when a folder has a problem (no
date, a clip id that disagrees with its folder, the same clip in two folders); exit 2, writing
nothing, when ARCHIVE_ROOT is not there or holds no clip folders.
"""
import argparse
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from session_key import VIEW_KINDS, data_key  # noqa: E402

FOLDER_VIEWS = {kind: view for view, (kind, _) in VIEW_KINDS.items()}


def build(root):
    """(rows, problems) for every <kind>/<calendar year>/<folder>/media.json under root."""
    root = Path(root)
    rows, problems, seen = [], [], {}
    for mpath in sorted(root.glob("*/[0-9][0-9][0-9][0-9]/*/media.json")):
        folder = mpath.parent
        rel = str(folder.relative_to(root))
        try:
            m = json.loads(mpath.read_text())
        except (OSError, ValueError) as e:
            problems.append(f"{rel}: media.json unreadable ({e})")
            continue
        fm = re.search(r"-c(\d+)$", folder.name)
        clip = str(m.get("clip_id") or (fm and fm.group(1)) or "")
        if fm and clip != fm.group(1):
            problems.append(f"{rel}: media.json says clip {clip}, the folder says {fm.group(1)}")
        date = m.get("event_date") or m.get("date") or folder.name[:10]
        view = str(m.get("view_id") or FOLDER_VIEWS.get(folder.parts[-3], ""))
        key = data_key(view, m.get("name") or folder.name, date, clip)
        if "session_year" in m:  # written with the data key: its values win over computed ones
            for k in ("session_year", "event_date", "calendar_year", "chamber", "chambers", "record_kind", "source_id"):
                if m.get(k) is not None:
                    key[k] = m[k]
        key["kind"] = m.get("kind") or folder.parts[-3]
        if m.get("event_date") and m.get("date") and m["event_date"] != m["date"]:
            problems.append(f"{rel}: event_date {m['event_date']} disagrees with date {m['date']} (a corrected listing?)")
        if key["calendar_year"] is None:
            problems.append(f"{rel}: no date, so no session year")
        elif str(key["calendar_year"]) != folder.parts[-2]:
            problems.append(f"{rel}: dated {date} but filed under {folder.parts[-2]}")
        files = m.get("files") or {}
        key.update({"clip_id": clip, "name": m.get("name"), "path": rel, "view_id": view or None,
                    "media": sorted(files), "missing": sorted(m.get("missing") or {}),
                    "captions": m.get("captions"), "key_in_file": "session_year" in m})
        if key["source_id"] in seen:
            problems.append(f"{key['source_id']} is in two folders: {seen[key['source_id']]} and {rel}")
        seen.setdefault(key["source_id"], rel)
        rows.append(key)
    return rows, problems


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("root")
    ap.add_argument("--out", help="write the index here, one JSON line per clip folder")
    ap.add_argument("--allow-empty", action="store_true", help="write an index even when no folders are found")
    a = ap.parse_args(argv)
    if not Path(a.root).is_dir():
        print(f"ERROR {a.root} is not a folder (is the share mounted?); no index written")
        return 2
    rows, problems = build(a.root)
    if not rows and not a.allow_empty:
        print(f"ERROR no clip folders under {a.root}; no index written (pass --allow-empty if that is right)")
        return 2
    if a.out:
        out = Path(a.out)
        tmp = out.with_name(out.name + ".tmp")
        tmp.write_text("".join(json.dumps(r, sort_keys=True) + "\n" for r in rows))
        tmp.replace(out)
    for p in problems:
        print("PROBLEM", p)
    by_year = {}
    for r in rows:
        by_year[r["session_year"]] = by_year.get(r["session_year"], 0) + 1
    print(f"{len(rows)} clip folders; by session year: "
          + ", ".join(f"{y}: {n}" for y, n in sorted(by_year.items(), key=lambda x: (x[0] is None, x[0] or 0)))
          + f"; {len(problems)} problems")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
