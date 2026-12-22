"""The data key every Assembly archive record carries (session year, calendar year, chamber, kind).

The Legislature sits in two-year terms that start in odd years. A record's session year is the
odd start year of its term: 2027 for anything dated in 2027 or 2028, 2025 for 2025-2026. The
calendar year is the plain year of the date (folders and Granicus listings use it).

Dates here are already New York dates: Granicus lists each clip by its New York day.
"""
import re

# Granicus view id -> (folder kind, record kind). The folder kind ("sessions", ...) is what the
# folders and older media.json files use; the record kind uses the plan's words.
VIEW_KINDS = {"6": ("sessions", "floor"), "8": ("hearings", "hearing"), "7": ("events", "event")}


def calendar_year(date):
    """'2027-01-06' -> 2027. None for a missing or placeholder date ('0000-00-00')."""
    m = re.match(r"^(\d{4})-\d{2}-\d{2}$", date or "")
    if not m or m.group(1) == "0000":
        return None
    return int(m.group(1))


def session_year(date):
    """The odd start year of the two-year term the date falls in. None when there is no date."""
    y = calendar_year(date)
    if y is None:
        return None
    return y if y % 2 else y - 1


def chamber_of(title):
    """(chamber, chambers) for an Assembly clip title.

    A joint legislative hearing (the budget hearings) or a title that names the Senate is "joint",
    with both chambers listed. "Joint hearing of the Assembly committees on ..." is two Assembly
    committees, so it stays "assembly".
    """
    t = (title or "").lower()
    if re.search(r"\bjoint legislative\b", t) or re.search(r"\bsenate\b", t):
        return "joint", ["assembly", "senate"]
    return "assembly", ["assembly"]


def data_key(view, title, date, clip):
    """The fields every new media.json and every index row carries."""
    kind, record_kind = VIEW_KINDS.get(str(view), (f"view{view}", "event"))
    chamber, chambers = chamber_of(title)
    key = {"session_year": session_year(date), "event_date": date if calendar_year(date) else None,
           "calendar_year": calendar_year(date), "chamber": chamber, "kind": kind,
           "record_kind": record_kind, "source_id": f"granicus:{clip}"}
    if chamber == "joint":
        key["chambers"] = chambers
    return key
