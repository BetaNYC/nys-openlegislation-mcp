"""One date and kind parser for Senate video titles, shared by discovery and the batch.

Senate YouTube titles end with the day of the sitting, usually MM/DD/YYYY, sometimes MM/DD/YY:
  "Senate Session 01/06/2027"
  "Joint Legislative Budget Hearing – 2027 Session 01/06/27"
The last date in the title wins (a title can name a session year before the date).

Kind, in this order (the first match wins):
  hearing    the title says "hearing" ("hearing" wins over "session")
  committee  the title says "committee" or "meeting"
  floor      the title says "session"
  event      anything else
"""
from __future__ import annotations

import datetime as dt
import re

_NUMERIC = re.compile(r"(?<!\d)(\d{1,2})/(\d{1,2})/(\d{4}|\d{2})(?!\d)")
_MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september",
     "october", "november", "december"], 1)}
_WORDS = re.compile(r"\b(" + "|".join(_MONTHS) + r")\s+(\d{1,2}),?\s+(\d{4})\b", re.I)

KINDS = ("floor", "committee", "hearing", "event")
# The batch's queue order: 0 floor first, then committees and hearings, then the rest.
QUEUE_ORDER = {"floor": 0, "committee": 1, "hearing": 1, "event": 2}


def _year(text: str) -> int:
    y = int(text)
    return 2000 + y if len(text) == 2 else y


def title_date(title: str) -> dt.date | None:
    """The New York date a title names, or None. The last valid date in the title wins."""
    found = []
    for m in _NUMERIC.finditer(title or ""):
        found.append((m.start(), int(m[1]), int(m[2]), _year(m[3])))
    for m in _WORDS.finditer(title or ""):
        found.append((m.start(), _MONTHS[m[1].lower()], int(m[2]), int(m[3])))
    for _, month, day, year in sorted(found, reverse=True):
        try:
            return dt.date(year, month, day)
        except ValueError:
            continue
    return None


def title_kind(title: str) -> str:
    t = (title or "").lower()
    if "hearing" in t:
        return "hearing"
    if "committee" in t or "meeting" in t:
        return "committee"
    if "session" in t:
        return "floor"
    return "event"


def upload_date(info: dict) -> dt.date | None:
    """yt-dlp's upload_date (YYYYMMDD): a guess, labeled as one; never the event date."""
    s = str(info.get("upload_date") or "")
    try:
        return dt.date(int(s[:4]), int(s[4:6]), int(s[6:8])) if len(s) == 8 else None
    except ValueError:
        return None


_JOINT_COMMITTEES = re.compile(r"\s*joint\s+(?:(senate|assembly)\s+)?standing\s+committee(.*)", re.I)


def joint_committees(title: str, source: str) -> bool:
    """True for two or more committees of one house meeting together: "Joint Standing Committee on
    Finance and Transportation", "Joint Senate Standing Committee Meeting" (#241). A hearing, or a
    title that also names the other house, is not one."""
    m = _JOINT_COMMITTEES.match(title or "")
    other = "assembly" if source == "senate" else "senate"
    return bool(m) and (m[1] or source).lower() == source and not re.search(rf"\b(?:hearing|legislat|{other})", m[2], re.I)


def chamber_of(title: str, source: str) -> str:
    """"joint" for a joint legislative hearing (both houses), else the source's chamber."""
    if joint_committees(title, source):
        return source
    t = (title or "").lower()
    return "joint" if t.startswith("joint ") or "joint legislative" in t else source
