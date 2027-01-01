"""Seed the archive ledger from clip folders that are already in an archive, after checking them.

Use it when clips reach the main archive by another road (copied from another machine, merged
from a holding folder by hand), so a holding run (LEDGER_SKIP=1) does not fetch them again.
A ledger line is a promise that the clip is saved, so each folder is checked first:

  - the clip id in media.json matches the folder name (…-c<id>);
  - every file media.json lists under "files" is there, with the byte count it records;
  - captions marked "yes" have a captions.vtt that is really captions (WebVTT).

Only folders that pass are written, with their root and folder path. Dry run by default:

  python3 seed_ledger.py ARCHIVE_ROOT --ledger STATE_DIR/ledger.jsonl            # report only
  python3 seed_ledger.py ARCHIVE_ROOT --ledger STATE_DIR/ledger.jsonl --apply    # append lines

ARCHIVE_ROOT is the same path the scheduler passes as NAS_ROOT, so the lines count in holding
runs (the ledger reader only trusts lines for that root). Clips the ledger already lists for
that root are not written again. A ledger line the archive does not back up (a file missing or
cut short, or no clip folder at all) gets a correcting line listing only what is really there;
the archive reads the latest line per clip, so a holding run fetches the rest again.
Exit 1 when any folder failed a check, 2 when ARCHIVE_ROOT is not there.
"""
import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import caption_file  # noqa: E402
from granicus_archive import append_line  # noqa: E402


def verify(folder):
    """(clip, media that check out, problems) for one clip folder."""
    problems = []
    fm = re.search(r"-c(\d+)$", folder.name)
    try:
        m = json.loads((folder / "media.json").read_text())
    except (OSError, ValueError) as e:
        return (fm.group(1) if fm else folder.name), {}, [f"media.json unreadable ({e})"]
    clip = str(m.get("clip_id") or "")
    if not fm or clip != fm.group(1):
        problems.append(f"clip id {clip or 'missing'} does not match the folder name")
        return (fm.group(1) if fm else folder.name), {}, problems
    good = {}
    for medium, info in sorted((m.get("files") or {}).items()):
        f = folder / (info.get("file") or ("audio.mp3" if medium == "mp3" else "video.mp4"))
        if not f.is_file():
            problems.append(f"{medium}: {f.name} is missing")
        elif info.get("bytes") is not None and f.stat().st_size != info["bytes"]:
            problems.append(f"{medium}: {f.name} is {f.stat().st_size} bytes, media.json says {info['bytes']}")
        else:
            good[medium] = info.get("bytes")
    if m.get("captions") == "yes" and caption_file.state(folder) != "ok":
        problems.append("captions marked yes but captions.vtt is missing or not captions")
    return clip, good, problems


def current(ledger, root):
    """{clip: media} the ledger now says is saved in root (the latest line for a clip wins)."""
    cur = {}
    if ledger.exists():
        for line in ledger.read_text().splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if isinstance(r, dict) and r.get("root") and os.path.normpath(str(r["root"])) == str(root):
                cur[str(r.get("clip"))] = set(r.get("media", []))
    return cur


def seed(root, ledger, apply=False):
    """Check every clip folder under root against the ledger.

    Returns (seeded, bad, corrected): seeded are new lines for folders that pass every check;
    bad is [(clip, problems)] for folders that fail one (never seeded); corrected are lines that
    replace a ledger claim the archive does not back up (a file missing or cut short, or a clip
    with no folder at all), so a holding run fetches those again instead of trusting the ledger.
    """
    root, ledger = Path(os.path.normpath(str(root))), Path(ledger)
    if not root.is_dir():
        raise FileNotFoundError(f"{root} is not a folder (is the share mounted?)")
    cur = current(ledger, root)
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    seeded, bad, corrected, seen = [], [], [], set()
    for mpath in sorted(root.glob("*/[0-9][0-9][0-9][0-9]/*/media.json")):
        folder = mpath.parent
        clip, good, problems = verify(folder)
        seen.add(clip)
        line = {"clip": clip, "media": sorted(good), "bytes": dict(sorted(good.items())), "root": str(root),
                "path": str(folder.relative_to(root))}
        if problems:
            bad.append((clip, problems))
            if clip in cur and cur[clip]:  # an incomplete clip is not claimed: a holding run fetches it again
                corrected.append({**line, "media": [], "bytes": {}, "at": f"corrected {stamp}", "problems": problems})
            continue
        if cur.get(clip) != set(good):
            (corrected if clip in cur else seeded).append({**line, "at": f"seeded {stamp}"})
    for clip in sorted(set(cur) - seen):
        if cur[clip]:
            corrected.append({"clip": clip, "media": [], "bytes": {}, "root": str(root), "path": None,
                              "at": f"corrected {stamp}", "problems": ["no clip folder in the archive"]})
    if apply and (seeded or corrected):
        for e in seeded + corrected:
            append_line(ledger, json.dumps(e))
    return seeded, bad, corrected


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("root")
    ap.add_argument("--ledger", required=True)
    ap.add_argument("--apply", action="store_true")
    a = ap.parse_args(argv)
    try:
        ok, bad, corrected = seed(a.root, a.ledger, a.apply)
    except FileNotFoundError as e:
        print(f"ERROR {e}")
        return 2
    for clip, problems in bad:
        print(f"NOT SEEDED c{clip}: " + "; ".join(problems))
    for e in corrected:
        print(f"{'CORRECTED' if a.apply else 'WOULD CORRECT'} c{e['clip']}: ledger now lists {e['media'] or 'nothing'}")
    print(f"{'seeded' if a.apply else 'would seed'} {len(ok)} clips, "
          f"{'corrected' if a.apply else 'would correct'} {len(corrected)}; {len(bad)} failed a check")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
