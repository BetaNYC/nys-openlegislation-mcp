"""Move clips saved in the holding folder (HOLD_ROOT) into the main archive (NAS_ROOT).

start_archive.sh saves to a holding folder when it cannot write to the main archive. Run this
by hand, from a session that can write there, once access is back:
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py          # dry run: says what it would do
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply

For each clip folder: files the main archive lacks are moved in; files it already has stay as
they are; media.json is merged (each source's "files" entries are kept). Nothing is deleted: a
holding file whose twin is already in the main archive is left in the holding folder, and the
holding folder is left for you to move to the Trash after a look.
"""
import json, os, shutil, sys
from pathlib import Path

NAS, HOLD = Path(os.environ["NAS_ROOT"]), Path(os.environ["HOLD_ROOT"])
APPLY = "--apply" in sys.argv
moved = kept = merged = 0
for hm in sorted(HOLD.glob("*/*/*/media.json")):
    hdir = hm.parent
    ndir = NAS / hdir.relative_to(HOLD)
    if APPLY:
        ndir.mkdir(parents=True, exist_ok=True)
    for f in sorted(hdir.iterdir()):
        if f.name == "media.json":
            continue
        if (ndir / f.name).exists():
            kept += 1
            continue
        print(("move " if APPLY else "would move ") + str(f.relative_to(HOLD)))
        if APPLY:
            shutil.move(str(f), str(ndir / f.name))
        moved += 1
    h = json.loads(hm.read_text())
    nm = ndir / "media.json"
    n = json.loads(nm.read_text()) if nm.exists() else {}
    out = {**h, **n}
    out["files"] = {**h.get("files", {}), **n.get("files", {})}
    if n.get("captions") == "pending" and h.get("captions") == "yes":
        out["captions"] = "yes"
    if APPLY:
        nm.write_text(json.dumps(out, indent=1))
    merged += 1
print(f"{'done' if APPLY else 'dry run'}: {moved} files moved, {kept} already in the main archive, "
      f"{merged} media.json merged")
