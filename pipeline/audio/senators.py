"""The list of senators name.py puts names on voices with: work/senators.json, one row for each senator
of each session, {session, id, district, short, full}.

It comes from the newest corpus release that has one (scripts/export-senators.js makes it in the daily
corpus build). nightly.sh runs this before the batch. A list that is not whole is never installed: the one
in place stays. Exit: 0 it is today's, 1 it could not be renewed or has nobody for the current session
(the reason is the last line), and the batch runs all the same.

Usage: senators.py
Setting: SENATORS_RELEASES, the address of the list of releases.
"""
import json, os, subprocess, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import folders
from datakey import session_clock

RELEASES = "https://api.github.com/repos/BetaNYC/nys-openlegislation-mcp/releases?per_page=50"
MIN_SENATORS = 50                   # of 63: a few seats can be vacant, half a chamber cannot


def path():
    return os.path.join(folders.diarize_home(), "work", "senators.json")


def get(url):
    r = subprocess.run(["curl", "-fsSL", "--retry", "2", "--max-time", "60", url], capture_output=True, timeout=240)
    if r.returncode:
        raise ValueError(f"download failed (curl exit {r.returncode})")
    return json.loads(r.stdout)


def problem(rows):
    """Why this is not a whole list, or None."""
    if not isinstance(rows, list) or not rows:
        return "it is not a list"
    counts = {}
    for r in rows:
        if not (isinstance(r, dict) and type(r.get("session")) is int and type(r.get("id")) is int
                and all(isinstance(r.get(k), str) and r[k].strip() for k in ("short", "full"))):
            return f"a row is not a senator: {str(r)[:80]}"
        counts[r["session"]] = counts.get(r["session"], 0) + 1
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
    out, now = path(), session_clock.current_session_year()
    why = None
    try:
        rows = newest()
        os.makedirs(os.path.dirname(out), exist_ok=True)
        with open(out + ".tmp", "w") as f:
            json.dump(rows, f, indent=0, ensure_ascii=False)
        os.replace(out + ".tmp", out)
    except (ValueError, KeyError, TypeError, AttributeError, OSError, subprocess.SubprocessError) as e:
        why = " ".join(str(e).split())
        try:
            with open(out) as f:
                rows = json.load(f)
        except (OSError, ValueError):
            rows = []
    here = 0 if problem(rows) else sum(1 for r in rows if r["session"] == now)
    if why or not here:
        print(f"senators: FAILED: {why or 'the newest list is from before this session'}; the list in place has {here} for session {now}")
        return 1
    print(f"senators: {here} for session {now}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
