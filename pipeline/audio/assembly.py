"""Assembly clips from the Granicus archive, as work items for the audio pipeline.

The archive (pipeline/archive/) saves each Assembly clip as a folder:
  <root>/<kind>/<year>/<date>-<slug>-c<clip_id>/
      audio.mp3  captions.vtt  index.json  agenda.html  media.json  ...
where <kind> is sessions, hearings or events. media.json holds the date, name, kind, clip id and
caption status ("yes", "pending", ...).

Ids: an Assembly clip's id in out/ is "asm-<clip_id>", so it can never collide with a Senate
YouTube id (always 11 characters, never containing "asm-").

"Has captions" is not enough: some clips marked "yes" carry only a few hundred words for hours of
audio (found 2026-12-21: 8 of 278 captioned 2025-2026 clips). A clip whose captions hold fewer
than THIN_WPM words per minute of audio counts as uncaptioned.

Kinds use the Senate pipeline's order: 0 floor session, 1 committee or hearing, 2 other.
"""
from __future__ import annotations

import glob
import json
import os
import re

PREFIX = "asm-"
KINDS = {"sessions": 0, "hearings": 1, "events": 2}
KIND_NAMES = {"sessions": "floor", "hearings": "hearing", "events": "event"}   # the data key's kind

# Whisper's prompt for Assembly audio: words it hears in nearly every floor session.
PROMPT = ("New York State Assembly. Mr. Speaker. Madam Speaker. Assemblymember. "
          "The Clerk will read. Read the last section. The Clerk will record the vote.")


THIN_WPM = 30   # normal floor captions run about 100-130 words a minute


def caption_words(vtt: str) -> int:
    """Number of words in a WebVTT file (0 if it is missing)."""
    try:
        lines = open(vtt, errors="replace")
    except OSError:
        return 0
    with lines:
        return sum(len(l.split()) for l in lines
                   if l.strip() and "-->" not in l and l.strip() != "WEBVTT" and not l.strip().isdigit())


def is_assembly(vid: str) -> bool:
    return vid.startswith(PREFIX)


def hours(listed: str) -> float:
    """'01h 17m' -> 1.28. Unknown -> 0."""
    m = re.match(r"\s*(\d+)h\s*(\d+)m", listed or "")
    return int(m[1]) + int(m[2]) / 60 if m else 0.0


def clips(roots, years=None, captions="missing", need_audio=True, only=None):
    """Work items from one or more archive roots.

    captions: "missing" = only clips without usable Granicus captions (none, pending or thin);
            "all" = every clip.
    need_audio: False also returns clips whose audio.mp3 is not in the folder (assembly_fetch.py).
    only: a set of clip folders to look at; any other is as if it were not there.
    Returns dicts: id, kind (queue order), kind_name (floor, hearing, event), year, date, title, audio,
    captions, hours, dir, caption_status.
    A clip id seen under two roots is returned once (the first root wins).
    """
    seen, items = set(), []
    for root in roots:
        for f in sorted(glob.glob(os.path.join(root, "*", "[12][0-9][0-9][0-9]", "*", "media.json"))):
            if only is not None and os.path.dirname(f) not in only:
                continue
            try:
                with open(f) as fh:
                    m = json.load(fh)
            except (OSError, ValueError):
                continue
            if not isinstance(m, dict):          # one bad file must not stop every other clip
                continue
            d = os.path.dirname(f)
            year = (m.get("date") or "")[:4]
            if years and year not in years:
                continue
            vid = PREFIX + str(m.get("clip_id", ""))
            if vid == PREFIX or vid in seen:
                continue
            audio = os.path.join(d, "audio.mp3")
            if need_audio and not os.path.exists(audio):
                continue
            status = m.get("captions", "")
            h = hours(m.get("listed_duration", ""))
            vtt = os.path.join(d, "captions.vtt")
            if status == "yes" and h * 60 >= 5 and caption_words(vtt) / (h * 60) < THIN_WPM:
                status = "thin"
            if captions == "missing" and status == "yes":
                continue
            seen.add(vid)
            items.append({
                "id": vid,
                "kind": KINDS.get(m.get("kind", ""), 2),
                "kind_name": KIND_NAMES.get(m.get("kind", ""), "event"),
                "year": year,
                "date": m.get("date") or "0000-00-00",
                "title": m.get("name", ""),
                "audio": audio,
                "captions": vtt,
                "hours": h,
                "dir": d,
                "caption_status": status,
            })
    return items
