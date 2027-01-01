"""Move clips saved in the holding folder (HOLD_ROOT) into the main archive (NAS_ROOT).

start_archive.sh saves to a holding folder when it cannot write to the main archive. Run this
by hand, from a session that can write there, once access is back:
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py          # dry run: says what it would do
  NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply

For each clip folder: files the main archive lacks are copied in (to a temporary name, checked
against the size media.json records, then renamed), with a free-space check first; files it
already has stay as they are (except a captions.vtt that holds an error message, not captions: it
is renamed captions-not-valid.txt and the held captions are used); media.json is merged (each source's "files" entries are kept). A
folder with a problem (a short file on either side) is reported and its media.json is not
merged. An existing main-archive media.json keeps its own fields: a legacy file is not given the
data key (the index computes it). A clip is matched by
its id (the folder's -c<id> ending), so a clip whose title changed between the two copies goes
into the main archive's existing folder, not a second one. Nothing is deleted: every held file
stays in the holding folder, which is left for you to move to the Trash after a look. Exit 0 clean, 1 a folder had a problem
(reported, not merged), 4 stopped for low disk.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import caption_file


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


def later(a, b):
    """True when a's captions check is a usable time and newer than b's (or b has none)."""
    def when(m):
        try:
            t = datetime.fromisoformat(m.get("captions_checked"))
        except (TypeError, ValueError):
            return None
        return t if t.tzinfo else None
    ta, tb = when(a), when(b)
    return ta is not None and (tb is None or ta > tb)


def merge(nas, hold, apply=False):
    """(copied, kept, merged, status). Problems are printed and the clip's media.json is not merged.
    status: 0 clean, 1 a folder had a problem, 4 stopped for low disk."""
    nas, hold = Path(nas), Path(hold)
    if not nas.is_dir() or not hold.is_dir():
        raise FileNotFoundError(f"{nas if not nas.is_dir() else hold} is not a folder (is the share mounted?)")
    existing = clip_dirs(nas)
    moved = kept = merged = status = 0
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
            status = max(status, 1)
            continue
        replaced = False  # the main archive's captions were an error message; the held ones are used
        problems, files_out = [], {**h.get("files", {}), **n.get("files", {})}
        cid = m.group(1) if m else None
        for side, meta, folder in (("held", h, hdir), ("main archive", n, ndir)):
            if meta and str(meta.get("clip_id") or "") != cid:
                problems.append(f"{side} media.json says clip {meta.get('clip_id')}, its folder says {cid}")
        if problems:  # never mix two clips' files
            status = max(status, 1)
            for p in problems:
                print(f"PROBLEM {hdir.relative_to(hold)}: {p}")
            continue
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
            if f.name == "captions.vtt" and caption_file.state(hdir) != "ok":
                continue  # an error message saved as captions, or unreadable: not worth copying
            if f.name == "captions.vtt" and caption_file.state(ndir) == "bad":
                print(f"{ndir.relative_to(nas)}: captions.vtt is not captions; using the held copy")
                if apply:
                    dest.replace(ndir / caption_file.BAD_NAME)
                replaced = True
            elif dest.exists():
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
                    return moved, kept, merged, 4
                err = safe_copy(f, dest, want)
                if err:
                    problems.append(err)
                    continue
            moved += 1
        # Every file the merged media.json will claim must be in the main archive folder at its
        # recorded size (or, on a dry run, in one of the two folders), and captions marked yes too.
        for medium, info in sorted(files_out.items()):
            name = info.get("file") or ("audio.mp3" if medium == "mp3" else "video.mp4")
            places = [ndir / name] if apply else [ndir / name, hdir / name]
            if not any(p.is_file() and (info.get("bytes") is None or p.stat().st_size == info["bytes"]) for p in places):
                problems.append(f"{medium}: media.json lists {name} but no copy of the right size is there")
        if "yes" in (h.get("captions"), n.get("captions")):
            if not any(caption_file.state(p) == "ok" for p in ([ndir] if apply else [ndir, hdir])):
                problems.append("captions marked yes but captions.vtt is missing or not captions")
        if problems:
            status = max(status, 1)
            for p in problems:
                print(f"PROBLEM {hdir.relative_to(hold)}: {p}")
            continue  # media.json is not merged, so the clip is not claimed as complete
        if n and "session_year" not in n:  # a legacy media.json gets the data key from the index, not here
            out = {**{k: v for k, v in h.items() if k not in KEY_FIELDS}, **n}
        else:
            out = {**h, **n}
        out["files"] = files_out
        # The captions fields come from one side only, so an answer never gets the other's time.
        hc, nc = h.get("captions"), n.get("captions")
        held = not n or (hc == "yes" and (replaced or nc != "yes")) or (hc == nc == "pending" and later(h, n))
        for k in ("captions", "captions_checked", "captions_answer", "captions_errors"):
            out.pop(k, None)
            if k in (h if held else n):
                out[k] = (h if held else n)[k]
        if cid:
            existing[cid] = ndir  # a second held folder for this clip goes into the same place
        if apply:
            tmp = nm.with_name(".media.json.merging")
            tmp.write_text(json.dumps(out, indent=1))
            tmp.replace(nm)
        merged += 1
    return moved, kept, merged, status


if __name__ == "__main__":
    APPLY = "--apply" in sys.argv
    moved, kept, merged, status = merge(os.environ["NAS_ROOT"], os.environ["HOLD_ROOT"], APPLY)
    print(f"{'stopped (low disk)' if status == 4 else 'done' if APPLY else 'dry run'}: {moved} files copied, "
          f"{kept} already in the main archive, {merged} media.json merged"
          + ("; some folders had problems (above)" if status == 1 else ""))
    sys.exit(status)
