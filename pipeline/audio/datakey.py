"""The data key every new record carries (plan section 2.3), and the New York clock.

A tiny local version. A shared session-clock helper is being written separately; this one passes
the same dates so it can be swapped for it later:
  Dec 31, 2026 -> session year 2025;  Jan 1 and Jan 6, 2027 -> 2027;  Dec 31, 2028 -> 2027.

  session_year   the odd year the two-year Legislature started (2027 for 2027 and 2028)
  event_date     the New York date of the legislative day, YYYY-MM-DD
  calendar_year  the year of event_date (never called bare "year")
  chamber        senate, assembly or joint
  kind           floor, committee, hearing or event
  source_id      yt:<YouTube id> or granicus:<clip id>
  term_year      1 or 2: first or second year of the term
"""
from __future__ import annotations

import datetime as dt
import os
from zoneinfo import ZoneInfo

NY = ZoneInfo("America/New_York")


def now_ny() -> dt.datetime:
    """The current New York time. PIPELINE_FAKE_NOW (ISO time) replaces it in tests and
    rehearsals only; preflight.py fails if a job sets it."""
    fake = os.environ.get("PIPELINE_FAKE_NOW")
    if fake:
        t = dt.datetime.fromisoformat(fake)
        return (t if t.tzinfo else t.replace(tzinfo=NY)).astimezone(NY)
    return dt.datetime.now(NY)


def session_year(day: dt.date) -> int:
    """Odd start year of the Legislature sitting on this New York date."""
    return day.year if day.year % 2 else day.year - 1


def source_id(vid: str) -> str:
    return f"granicus:{vid[4:]}" if vid.startswith("asm-") else f"yt:{vid}"


def record_key(*, chamber: str, kind: str, event_date: dt.date | None, vid: str) -> dict:
    """The data key for one record. An unknown date gives null year fields, never a guess."""
    key = {"chamber": chamber, "kind": kind, "source_id": source_id(vid),
           "event_date": None, "calendar_year": None, "session_year": None, "term_year": None}
    if event_date:
        sy = session_year(event_date)
        key.update(event_date=event_date.isoformat(), calendar_year=event_date.year,
                   session_year=sy, term_year=event_date.year - sy + 1)
    return key
