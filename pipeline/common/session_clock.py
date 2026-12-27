"""One session clock and one data key (#197, WS5), for the video pipeline.

The New York Legislature sits in two-year terms named by their odd start year: the 2027-2028
Legislature is session year 2027, from Jan 1, 2027 to Dec 31, 2028 in New York. Every default
here reads the New York civil date, never the host's zone.

The same rules live in src/sessionClock.ts (the MCP) and scripts/lib/session-clock.js (the corpus
scripts). All three must pass the one shared fixture, test/fixtures/session-clock.json.

Standard library only. Invalid input raises ValueError.
"""

from __future__ import annotations

import datetime as _dt
import re
from zoneinfo import ZoneInfo

NY_TIME_ZONE = "America/New_York"
_NY = ZoneInfo(NY_TIME_ZONE)

CHAMBERS = ("senate", "assembly", "joint")
KINDS = ("floor", "committee", "hearing", "event")
# Kinds that may carry another session than their date's: a prefile or a late bill action.
BILL_ACTION_KINDS = ("event",)
SESSION_TYPES = ("regular", "extraordinary")

_ISO_DATE = re.compile(r"([0-9]{4})-([0-9]{2})-([0-9]{2})")
_YOUTUBE_ID = re.compile(r"[A-Za-z0-9_-]{11}")
_FISCAL = re.compile(r"(?<![0-9])(20[0-9]{2}) ?[-\u2013] ?(20[0-9]{2}|[0-9]{2})(?![0-9])")


def _now() -> _dt.datetime:
    return _dt.datetime.now(_dt.timezone.utc)


def _aware(instant: _dt.datetime | None) -> _dt.datetime:
    if instant is None:
        return _now()
    if instant.tzinfo is None:
        raise ValueError("instant must carry a time zone; a naive time would use the host's zone")
    return instant


def ny_date(instant: _dt.datetime | None = None) -> str:
    """The New York civil date of an instant, YYYY-MM-DD."""
    return _aware(instant).astimezone(_NY).date().isoformat()


def ny_calendar_year(instant: _dt.datetime | None = None) -> int:
    return int(ny_date(instant)[:4])


def session_year_of(calendar_year: int) -> int:
    """The session year a calendar year belongs to: odd as is, even minus one."""
    if isinstance(calendar_year, bool) or not isinstance(calendar_year, int):
        raise ValueError(f"not a calendar year: {calendar_year!r}")
    return calendar_year - 1 if calendar_year % 2 == 0 else calendar_year


def current_session_year(instant: _dt.datetime | None = None) -> int:
    return session_year_of(ny_calendar_year(instant))


def _parse_date(event_date: str) -> _dt.date:
    m = _ISO_DATE.fullmatch(event_date) if isinstance(event_date, str) else None
    if not m:
        raise ValueError(f"event_date must be YYYY-MM-DD: {event_date!r}")
    try:
        return _dt.date(int(m[1]), int(m[2]), int(m[3]))
    except ValueError:
        raise ValueError(f"no such date: {event_date}") from None


def calendar_year_of(event_date: str) -> int:
    return _parse_date(event_date).year


def session_year_for_date(event_date: str) -> int:
    return session_year_of(calendar_year_of(event_date))


def term_year(session_year: int, event_date: str) -> int | None:
    """1 or 2 inside the term; None outside it (a prefile for the next term is never 0)."""
    n = calendar_year_of(event_date) - session_year + 1
    return n if n in (1, 2) else None


def same_term(calendar_year: int, bill_session_year: int) -> bool:
    """Whether a calendar or agenda numbered in calendar_year can list a bill of that session."""
    return session_year_of(calendar_year) == bill_session_year


def session_years_through(start_year: int, instant: _dt.datetime | None = None) -> list[int]:
    """Every session year from start_year (an even start is normalized) to the current one."""
    return list(range(session_year_of(start_year), current_session_year(instant) + 1, 2))


def calendar_years_through(start_year: int, instant: _dt.datetime | None = None) -> list[int]:
    if isinstance(start_year, bool) or not isinstance(start_year, int):
        raise ValueError(f"not a calendar year: {start_year!r}")
    return list(range(start_year, ny_calendar_year(instant) + 1))


def first_session_day(calendar_year: int) -> str:
    """The Legislature's first meeting in a calendar year: the first Wednesday after the first
    Monday in January (NY Constitution, article XIII, section 4). 2027: January 6."""
    if isinstance(calendar_year, bool) or not isinstance(calendar_year, int):
        raise ValueError(f"not a calendar year: {calendar_year!r}")
    jan1 = _dt.date(calendar_year, 1, 1)
    first_monday = 1 + (7 - jan1.weekday()) % 7  # weekday(): Monday 0
    return _dt.date(calendar_year, 1, first_monday + 2).isoformat()


def session_phase_for_date(event_date: str) -> dict:
    """Inside the session year but before its first meeting, or after. The regular session's end
    is set by the Legislature's calendar each year, so no "off-season" is claimed."""
    cal = calendar_year_of(event_date)
    sy = session_year_of(cal)
    session_first = first_session_day(sy)
    year_first = first_session_day(cal)
    return {
        "ny_date": event_date,
        "calendar_year": cal,
        "session_year": sy,
        "session_first_day": session_first,
        "session_started": event_date >= session_first,
        "year_first_day": year_first,
        "year_started": event_date >= year_first,
    }


def session_phase(instant: _dt.datetime | None = None) -> dict:
    return session_phase_for_date(ny_date(instant))


def source_id_of(raw: str) -> str:
    """yt:<YouTube id> or granicus:<clip id>; a bare YouTube id and asm-<clip> map to them."""
    s = raw if isinstance(raw, str) else ""
    m = re.fullmatch(r"yt:([A-Za-z0-9_-]{11})", s)
    if m:
        return f"yt:{m[1]}"
    m = re.fullmatch(r"(?:granicus:|asm-)([0-9]+)", s)
    if m:
        return f"granicus:{m[1]}"
    if _YOUTUBE_ID.fullmatch(s):
        return f"yt:{s}"
    raise ValueError(f"source_id has no known shape: {raw!r}")


def fiscal_year_of(title: str | None) -> str | None:
    """'SFY 2027-2028', 'FY 2027-28', '2027-28' in a title -> '2027-28'."""
    # Every candidate in turn: a date such as 2027-02-03 earlier in the title is not a fiscal year.
    # Whole ISO dates (2009-10-05) are taken out first, so their year and month never read as one.
    text = re.sub(r"(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])", " ", re.sub(r"\s+", " ", title or ""))
    for m in _FISCAL.finditer(text):
        start = int(m[1])
        end = int(m[2]) if len(m[2]) == 4 else start // 100 * 100 + int(m[2])
        if end == start + 1:
            return f"{start}-{end % 100:02d}"
    return None


def _one_of(field: str, value, allowed: tuple[str, ...]) -> str:
    if isinstance(value, str) and value in allowed:
        return value
    raise ValueError(f"{field} must be one of {', '.join(allowed)}: {value!r}")


def data_key(record: dict) -> dict:
    """Build and check one record's data key (plan section 2.3). Raises ValueError."""
    event_date = record.get("event_date")
    cal = calendar_year_of(event_date)
    from_date = session_year_of(cal)
    session_year = from_date
    given = record.get("session_year")
    if given is not None:
        if isinstance(given, bool) or not isinstance(given, int) or given % 2 == 0:
            raise ValueError(f"session_year must be an odd year: {given!r}")
        # Own session; next one only from an even year (prefile); previous one only from an odd
        # year (action after the term ended). A 2027 date is never session 2029 or 1999.
        # Both exceptions are for bill actions (kind "event") only: a floor session, committee
        # meeting or hearing always sits in its own date's session (#177 review, round 2).
        # Month bounds (same as src/sessionClock.ts): a prefile only Nov 1 - Dec 31 of the even
        # year (fetch-data.js's prefile window); a late action only in January of the new term
        # (NY Const. art. IV sec. 7: 30 days after final adjournment, so Jan 30; Jan 31 is one
        # day of slack, an assumption) (#177 review, round 3).
        month = int(event_date[5:7])
        even = cal % 2 == 0
        bill_action = record.get("kind") in BILL_ACTION_KINDS
        prefile = bill_action and even and month >= 11 and given == from_date + 2
        late_action = bill_action and not even and month == 1 and given == from_date - 2
        if not (given == from_date or prefile or late_action):
            raise ValueError(f"session_year {given} cannot hold an event on {event_date} (its session is {from_date})")
        session_year = given
    chamber = _one_of("chamber", record.get("chamber"), CHAMBERS)
    kind = _one_of("kind", record.get("kind"), KINDS)
    session_type = _one_of("session_type", "regular" if record.get("session_type") is None else record.get("session_type"), SESSION_TYPES)
    return {
        "session_year": session_year,
        "event_date": event_date,
        "calendar_year": cal,
        "chamber": chamber,
        "chambers": ["senate", "assembly"] if chamber == "joint" else [chamber],
        "kind": kind,
        "session_type": session_type,
        "source_id": source_id_of(record.get("source_id")),
        "term_year": term_year(session_year, event_date),
        "fiscal_year": fiscal_year_of(record.get("title")) if kind == "hearing" else None,
    }
