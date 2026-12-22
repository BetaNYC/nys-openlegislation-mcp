"""Move clips saved in the holding folder (HOLD_ROOT) into the main archive (NAS_ROOT).

start_archive.sh saves to a holding folder when it cannot write to the main archive. Run this
by hand, from a session that can write there, once access is back:
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py          # dry run: says what it would do
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply

For each clip folder: files the main archive lacks are moved in; files it already has stay as
they are; media.json is merged (each source's "files" entries are kept). A clip is matched by
its id (the folder's -c<id> ending), so a clip whose title changed between the two copies goes
into the main archive's existing folder, not a second one. Nothing is deleted: a holding file
whose twin is already in the main archive is left in the holding folder, and the holding folder
is left for you to move to the Trash after a look.
"""
import json
import os
import re
import shutil
import sys
from pathlib import Path


def clip_dirs(root):
    found = {}
    for d in sorted(root.glob("*/[0-9][0-9][0-9][0-9]/*-c*")):
        m = re.search(r"-c(\d+)$", d.name)
        if m and d.is_dir():
            found.setdefault(m.group(1), d)
    return found


def merge(nas, hold, apply=False):
    """(moved, kept, merged) counts."""
    nas, hold = Path(nas), Path(hold)
    existing = clip_dirs(nas)
    moved = kept = merged = 0
    for hm in sorted(hold.glob("*/*/*/media.json")):
        hdir = hm.parent
        m = re.search(r"-c(\d+)$", hdir.name)
        ndir = existing.get(m.group(1)) if m else None
        ndir = ndir or nas / hdir.relative_to(hold)
        if ndir.name != hdir.name:
            print(f"clip folder renamed: {hdir.relative_to(hold)} goes into {ndir.relative_to(nas)}")
        if apply:
            ndir.mkdir(parents=True, exist_ok=True)
        for f in sorted(hdir.iterdir()):
            if f.name == "media.json":
                continue
            if (ndir / f.name).exists():
                kept += 1
                continue
            print(("move " if apply else "would move ") + str(f.relative_to(hold)))
            if apply:
                shutil.move(str(f), str(ndir / f.name))
            moved += 1
        h = json.loads(hm.read_text())
        nm = ndir / "media.json"
        n = json.loads(nm.read_text()) if nm.exists() else {}
        out = {**h, **n}
        out["files"] = {**h.get("files", {}), **n.get("files", {})}
        if n.get("captions") == "pending" and h.get("captions") == "yes":
            out["captions"] = "yes"
        if apply:
            nm.write_text(json.dumps(out, indent=1))
        merged += 1
    return moved, kept, merged


if __name__ == "__main__":
    APPLY = "--apply" in sys.argv
    moved, kept, merged = merge(os.environ["NAS_ROOT"], os.environ["HOLD_ROOT"], APPLY)
    print(f"{'done' if APPLY else 'dry run'}: {moved} files moved, {kept} already in the main archive, "
          f"{merged} media.json merged")
