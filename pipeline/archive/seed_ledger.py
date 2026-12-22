"""Seed the archive ledger from clip folders that are already in an archive, after checking them.

Use it when clips reach the main archive by another road (copied from another machine, merged
from a holding folder by hand), so a holding run (LEDGER_SKIP=1) does not fetch them again.
A ledger line is a promise that the clip is saved, so each folder is checked first:

  - the clip id in media.json matches the folder name (…-c<id>);
  - every file media.json lists under "files" is there, with the byte count it records;
  - captions marked "yes" have a captions.vtt.

Only folders that pass are written, with their root and folder path. Dry run by default:

  python3 seed_ledger.py ARCHIVE_ROOT --ledger STATE_DIR/ledger.jsonl            # report only
  python3 seed_ledger.py ARCHIVE_ROOT --ledger STATE_DIR/ledger.jsonl --apply    # append lines

ARCHIVE_ROOT is the same path the scheduler passes as NAS_ROOT, so the lines count in holding
runs (the ledger reader only trusts lines for that root). Clips the ledger already lists for
that root are not written again. Exit 1 when any folder failed a check.
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path


def verify(folder):
    """(entry, problems) for one clip folder. entry is None when there is a problem."""
    problems = []
    try:
        m = json.loads((folder / "media.json").read_text())
    except (OSError, ValueError) as e:
        return None, [f"media.json unreadable ({e})"]
    fm = re.search(r"-c(\d+)$", folder.name)
    clip = str(m.get("clip_id") or "")
    if not fm or clip != fm.group(1):
        problems.append(f"clip id {clip or 'missing'} does not match the folder name")
    files = m.get("files") or {}
    for medium, info in sorted(files.items()):
        f = folder / (info.get("file") or ("audio.mp3" if medium == "mp3" else "video.mp4"))
        if not f.is_file():
            problems.append(f"{medium}: {f.name} is missing")
        elif info.get("bytes") is not None and f.stat().st_size != info["bytes"]:
            problems.append(f"{medium}: {f.name} is {f.stat().st_size} bytes, media.json says {info['bytes']}")
    if m.get("captions") == "yes" and not (folder / "captions.vtt").is_file():
        problems.append("captions marked yes but captions.vtt is missing")
    if problems:
        return None, problems
    return {"clip": clip, "media": sorted(files), "bytes": {k: v.get("bytes") for k, v in sorted(files.items())}}, []


def seed(root, ledger, apply=False):
    """(seeded entries, [(clip, problems)]) for every clip folder under root."""
    root, ledger = Path(os.path.normpath(str(root))), Path(ledger)
    listed = set()
    if ledger.exists():
        for line in ledger.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and r.get("root") and os.path.normpath(str(r["root"])) == str(root):
                listed.add(str(r.get("clip")))
    ok, bad = [], []
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    for mpath in sorted(root.glob("*/[0-9][0-9][0-9][0-9]/*/media.json")):
        folder = mpath.parent
        entry, problems = verify(folder)
        if problems:
            fm = re.search(r"-c(\d+)$", folder.name)
            bad.append((fm.group(1) if fm else folder.name, problems))
            continue
        if entry["clip"] in listed:
            continue
        entry.update({"root": str(root), "path": str(folder.relative_to(root)), "at": f"seeded {stamp}"})
        ok.append(entry)
        listed.add(entry["clip"])
    if apply and ok:
        with ledger.open("a") as f:
            for e in ok:
                f.write(json.dumps(e) + "\n")
    return ok, bad


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("root")
    ap.add_argument("--ledger", required=True)
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args(argv)
    ok, bad = seed(a.root, a.ledger, a.apply)
    for clip, problems in bad:
        print(f"NOT SEEDED c{clip}: " + "; ".join(problems))
    print(f"{'seeded' if a.apply else 'would seed'} {len(ok)} clips; {len(bad)} failed a check")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
