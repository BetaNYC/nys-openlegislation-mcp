"""Move clips saved in the holding folder (HOLD_ROOT) into the main archive (NAS_ROOT).

start_archive.sh saves to a holding folder when it cannot write to the main archive. Run this
by hand, from a session that can write there, once access is back:
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py          # dry run: says what it would do
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply

For each clip folder: files the main archive lacks are copied in (to a temporary name, checked
against the size media.json records, then renamed), with a free-space check first; files it
already has stay as they are; media.json is merged (each source's "files" entries are kept). A
folder with a problem (a short file on either side) is reported and its media.json is not
merged. An existing main-archive media.json keeps its own fields: a legacy file is not given the
data key (the index computes it). A clip is matched by
its id (the folder's -c<id> ending), so a clip whose title changed between the two copies goes
into the main archive's existing folder, not a second one. Nothing is deleted: every held file
stays in the holding folder, which is left for you to move to the Trash after a look.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path


def clip_dirs(root):
    found = {}
    for d in sorted(root.glob("*/[0-9][0-9][0-9][0-9]/*-c*")):
        m = re.search(r"-c(\d+)$", d.name)
        if m and d.is_dir():
            found.setdefault(m.group(1), d)
    return found


KEY_FIELDS = ("session_year", "event_date", "calendar_year", "chambers", "record_kind", "source_id")
MIN_FREE_GB = float(os.environ.get("MIN_FREE_GB") or 25)


def free_bytes(path):
    """Free bytes by df (Python's statvfs wraps on a large share). A hang reads as 0."""
    try:
        out = subprocess.run(["/bin/df", "-k", str(path)], capture_output=True, text=True,
                             timeout=30, check=True).stdout.splitlines()
        return int(out[-1].split()[3]) * 1024
    except Exception:
        return 0


def expected_bytes(meta, name):
    """The byte count media.json records for the file called name, or None."""
    for info in (meta.get("files") or {}).values():
        if info.get("file") == name and info.get("bytes") is not None:
            return info["bytes"]
    return None


def safe_copy(src, dest, want):
    """Copy src next to dest under a temporary name, check the size, then rename into place.
    The source stays where it is. Returns a problem string, or None."""
    tmp = dest.with_name(f".{dest.name}.merging")
    shutil.copy2(src, tmp)
    got = tmp.stat().st_size
    if got != src.stat().st_size or (want is not None and got != want):
        tmp.rename(dest.with_name(f".{dest.name}.bad-copy-{int(time.time())}"))
        return f"copy of {src.name} is {got} bytes, expected {want if want is not None else src.stat().st_size}"
    tmp.rename(dest)
    return None


def merge(nas, hold, apply=False):
    """(moved, kept, merged) counts. Problems are printed and the clip's media.json is not merged."""
    nas, hold = Path(nas), Path(hold)
    if not nas.is_dir() or not hold.is_dir():
        raise FileNotFoundError(f"{nas if not nas.is_dir() else hold} is not a folder (is the share mounted?)")
    existing = clip_dirs(nas)
    moved = kept = merged = 0
    for hm in sorted(hold.glob("*/*/*/media.json")):
        hdir = hm.parent
        m = re.search(r"-c(\d+)$", hdir.name)
        ndir = existing.get(m.group(1)) if m else None
        ndir = ndir or nas / hdir.relative_to(hold)
        if ndir.name != hdir.name:
            print(f"clip folder renamed: {hdir.relative_to(hold)} goes into {ndir.relative_to(nas)}")
        try:
            h = json.loads(hm.read_text())
            nm = ndir / "media.json"
            n = json.loads(nm.read_text()) if nm.exists() else {}
        except (OSError, ValueError) as e:
            print(f"PROBLEM {hdir.relative_to(hold)}: media.json unreadable ({e}); skipped")
            continue
        problems, files_out = [], {**h.get("files", {}), **n.get("files", {})}
        if apply:
            ndir.mkdir(parents=True, exist_ok=True)
        for f in sorted(hdir.iterdir()):
            if f.name == "media.json" or f.name.startswith("."):
                continue
            want = expected_bytes(h, f.name)
            if want is not None and f.stat().st_size != want:
                problems.append(f"held {f.name} is {f.stat().st_size} bytes, media.json says {want}")
                continue
            dest = ndir / f.name
            if dest.exists():
                have = expected_bytes(n, f.name)
                if have is not None and dest.stat().st_size != have:
                    problems.append(f"main archive's {f.name} is {dest.stat().st_size} bytes, its media.json "
                                    f"says {have}; left for a person to look at")
                kept += 1
                continue
            print(("copy " if apply else "would copy ") + str(f.relative_to(hold)))
            if apply:
                if free_bytes(ndir) - f.stat().st_size < MIN_FREE_GB * 1e9:
                    print(f"LOW DISK on the main archive before {f.relative_to(hold)}; stopping")
                    return moved, kept, merged
                err = safe_copy(f, dest, want)
                if err:
                    problems.append(err)
                    continue
            moved += 1
        if problems:
            for p in problems:
                print(f"PROBLEM {hdir.relative_to(hold)}: {p}")
            continue  # media.json is not merged, so the clip is not claimed as complete
        if n and "session_year" not in n:  # a legacy media.json gets the data key from the index, not here
            out = {**{k: v for k, v in h.items() if k not in KEY_FIELDS}, **n}
        else:
            out = {**h, **n}
        out["files"] = files_out
        if n.get("captions") == "pending" and h.get("captions") == "yes":
            out["captions"] = "yes"
        if apply:
            tmp = nm.with_name(".media.json.merging")
            tmp.write_text(json.dumps(out, indent=1))
            tmp.replace(nm)
        merged += 1
    return moved, kept, merged


if __name__ == "__main__":
    APPLY = "--apply" in sys.argv
    moved, kept, merged = merge(os.environ["NAS_ROOT"], os.environ["HOLD_ROOT"], APPLY)
    print(f"{'done' if APPLY else 'dry run'}: {moved} files copied, {kept} already in the main archive, "
          f"{merged} media.json merged")
