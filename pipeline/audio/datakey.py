"""The data key every new record carries (plan section 2.3), and the New York clock.

The session year, calendar year and term year come from the one shared session clock,
pipeline/common/session_clock.py (#197), the same rules as the MCP's src/sessionClock.ts; this
file keeps no year arithmetic of its own:
  Dec 31, 2026 -> session year 2025;  Jan 1 and Jan 6, 2027 -> 2027;  Dec 31, 2028 -> 2027.
Copied to a machine, session_clock.py goes next to this file (or stays in ../common/).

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
import sys
from zoneinfo import ZoneInfo

_HERE = os.path.dirname(os.path.abspath(__file__))
for _p in (_HERE, os.path.join(_HERE, "..", "common")):   # next to this file, or in the repo
    if _p not in sys.path:
        sys.path.append(_p)
import session_clock  # noqa: E402  (the shared clock; a missing copy fails loudly, never a guess)

NY = ZoneInfo(session_clock.NY_TIME_ZONE)


def now_ny() -> dt.datetime:
    """The current New York time. PIPELINE_FAKE_NOW (ISO time) replaces it in tests and
    rehearsals only; preflight.py fails if a job sets it."""
    fake = os.environ.get("PIPELINE_FAKE_NOW")
    if fake:
        t = dt.datetime.fromisoformat(fake)
        return (t if t.tzinfo else t.replace(tzinfo=NY)).astimezone(NY)
    return dt.datetime.now(NY)


def session_year(day: dt.date) -> int:
    """Odd start year of the Legislature sitting on this New York date (the shared clock)."""
    return session_clock.session_year_for_date(day.isoformat())


def source_id(vid: str) -> str:
    return f"granicus:{vid[4:]}" if vid.startswith("asm-") else f"yt:{vid}"


def record_key(*, chamber: str, kind: str, event_date: dt.date | None, vid: str) -> dict:
    """The data key for one record. An unknown date gives null year fields, never a guess."""
    key = {"chamber": chamber, "kind": kind, "source_id": source_id(vid),
           "event_date": None, "calendar_year": None, "session_year": None, "term_year": None}
    if event_date:
        iso = event_date.isoformat()
        sy = session_year(event_date)
        key.update(event_date=iso, calendar_year=session_clock.calendar_year_of(iso),
                   session_year=sy, term_year=session_clock.term_year(sy, iso))
    return key
