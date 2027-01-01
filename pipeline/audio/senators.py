"""The list of senators name.py puts names on voices with: work/senators.json, one row for each senator
of each session, {session, id, district, short, full}.

It comes from the newest corpus release that has one (scripts/export-senators.js makes it in the daily
corpus build). nightly.sh runs this before the batch. A list that is not whole, or has lost a senator or a
session the one in place has, is never installed: the one in place stays. (A senator who leaves stays on the
list of that session, so nobody should ever drop off.) Exit: 0 it is today's, 1 it could not be renewed or has nobody for the current session
(the reason is the last line), and the batch runs all the same.

Usage: senators.py
Setting: SENATORS_RELEASES, the address of the list of releases.
"""
import json, os, subprocess, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
from datakey import now_ny, session_clock

RELEASES = "https://api.github.com/repos/BetaNYC/nys-openlegislation-mcp/releases?per_page=100"
MIN_SENATORS = 58                   # of 63: a few seats can be vacant; every session since 2009 has 62 or more


def path(home=None):
    return os.path.join(home or folders.diarize_home(), "work", "senators.json")


def get(url):
    for wait in (2, 5, None):       # not curl's own --retry: with it, macOS's curl 8.14 exits 0 when it failed
        r = subprocess.run(["curl", "-fsSL", "--max-time", "60", url], capture_output=True, text=True, timeout=90)
        if r.returncode == 0:
            return json.loads(r.stdout)
        if wait:
            time.sleep(wait)
    raise ValueError(f"download failed: {r.stderr.strip()[:120] or f'curl exit {r.returncode}'}")


def is_row(r):
    return (isinstance(r, dict) and type(r.get("session")) is int and type(r.get("id")) is int
            and all(isinstance(r.get(k), str) and r[k].strip() for k in ("short", "full")))


def load(home=None):
    """The rows in place; none when the file is missing, damaged or not whole (with one Murray gone, the other
    gets every "Senator Murray"). Names are never worth a failed video."""
    try:
        with open(path(home)) as f:
            rows = json.load(f)
    except (OSError, ValueError):
        return []
    return [] if problem(rows) else rows


def problem(rows):
    """Why this is not a whole list, or None."""
    if not isinstance(rows, list) or not rows:
        return "it is not a list"
    counts = {}
    for r in rows:
        if not is_row(r):
            return f"a row is not a senator: {str(r)[:80]}"
        counts[r["session"]] = counts.get(r["session"], 0) + 1
    if len({(r["session"], r["id"]) for r in rows}) < len(rows):
        return "a senator is on it twice"
    return ", ".join(f"session {s} has {n}" for s, n in sorted(counts.items()) if n < MIN_SENATORS) or None


def newest():
    """The newest corpus release's list. Releases from before the build made one have none."""
    found = [(r.get("published_at") or "", a["browser_download_url"])
             for r in get(os.environ.get("SENATORS_RELEASES") or RELEASES)
             if r.get("tag_name", "").startswith("corpus-") and not r.get("draft") and not r.get("prerelease")
             for a in r.get("assets") or [] if a.get("name") == "senators.json"]
    if not found:
        raise ValueError("no corpus release has a senators.json yet")
    rows = get(max(found)[1])
    if problem(rows):
        raise ValueError(f"the published list is not whole: {problem(rows)}")
    return rows


def main():
    folders.require()
    out, now, old = path(), session_clock.current_session_year(now_ny()), load()
    why = None
    try:
        rows = newest()
        have = {(r["session"], r["id"]) for r in rows}
        lost = [f"{r['short']} ({r['session']})" for r in old if (r["session"], r["id"]) not in have]
        if lost:
            raise ValueError(f"the published list lost {len(lost)} the one in place has: {', '.join(lost[:3])}")
        os.makedirs(os.path.dirname(out), exist_ok=True)
        tmp = f"{out}.{os.getpid()}.tmp"
        with open(tmp, "w") as f:
            json.dump(rows, f, indent=0, ensure_ascii=False)
        os.replace(tmp, out)
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError) as e:
        why, rows = " ".join(str(e).split()), old
    here = sum(1 for r in rows if r["session"] == now)
    if why or not here:
        print(f"senators: FAILED: {why or 'the newest list is from before this session'}; the list in place has {here} for session {now}")
        return 1
    print(f"senators: {here} for session {now}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
