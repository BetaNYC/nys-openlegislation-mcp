"""Local preflight: does this machine's job setup cover the new Legislature? Run it by hand, and in
the rollover rehearsal. It reads job settings; it never changes anything and never runs in CI.

  python3 pipeline/audio/preflight.py --transcribe-job <batch job .plist> --jobs-dir <launchd folder> \
      --archive-job <Granicus archive job .plist> [--audio-root DIR] [--assembly-mirror DIR] [--role main|helper]

Every path comes from an argument or the environment; none is built in:
  --transcribe-job   PREFLIGHT_TRANSCRIBE_JOB   the batch job (run_all.py) definition
  --jobs-dir         PREFLIGHT_JOBS_DIR         the folder of job definitions to search for nightly.sh
  --archive-job      PREFLIGHT_ARCHIVE_JOB      the Assembly archive job definition
  --audio-root       SENATE_AUDIO_ROOT          the Senate audio folder (default ~/senate-audio)
  --assembly-mirror  PREFLIGHT_ASSEMBLY_MIRROR  Assembly archive roots, colon list (default: the
                                                batch job's ASSEMBLY setting)
  --role             main (default) or helper

Checks (PASS or FAIL, one line each; exit 1 if any FAIL):
  office_years       the batch takes every calendar year: no YEARS on the main machine, and no
                     SEND_TO (the main machine keeps its results)
  long_session       MAX_HOURS does not hide long videos: unset, or set together with LONG_BACKLOG,
                     the named list the helper machine takes them from
  nightly_installed  a job runs nightly.sh on a schedule, and the script it names exists
  mirror_year        each Assembly root has sessions/<this calendar year> (before Jan 15, last
                     year's folder is enough: the first session day may not have happened)
  hearing_view       the archive job's VIEWS includes 8 (hearings); unset means the default 6,8,7
  fake_clock         no job sets PIPELINE_FAKE_NOW (a test-only clock)
"""
from __future__ import annotations

import argparse
import glob
import os
import plistlib
import sys
import threading

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import datakey


def job_env(path):
    with open(path, "rb") as f:
        return plistlib.load(f).get("EnvironmentVariables", {}) or {}


def readable(path, seconds=10):
    box = []

    def look():
        try:
            box.append(os.listdir(path))
        except OSError:
            pass
    t = threading.Thread(target=look, daemon=True)
    t.start()
    t.join(seconds)
    return bool(box)


class Checks:
    def __init__(self):
        self.rows = []

    def add(self, name, ok, detail):
        self.rows.append((name, ok))
        print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def run(a, now=datakey.now_ny) -> int:
    c = Checks()
    today = now().date()
    env = {}
    if a.transcribe_job and os.path.exists(a.transcribe_job):
        env = job_env(a.transcribe_job)

    # office_years
    if not env:
        c.add("office_years", False, "batch job not given or not found (--transcribe-job)")
    elif a.role == "helper":
        c.add("office_years", True, f"helper machine; takes {env.get('YEARS') or 'every year'}")
    else:
        years = sorted(os.path.basename(d) for d in glob.glob(os.path.join(a.audio_root, "[12][0-9][0-9][0-9]")))
        need = sorted(set(years) | {str(today.year)})
        problems = []
        if env.get("YEARS"):
            problems.append(f"YEARS={env['YEARS']} set; remove it (needed: {','.join(need)})")
        if env.get("SEND_TO"):
            problems.append("SEND_TO set: the main machine sends its results away; remove it")
        c.add("office_years", not problems, "; ".join(problems) or f"every year folder ({','.join(need)})")

    # long_session (the setting half; the code half is in test_run_all.py)
    if not env:
        c.add("long_session", False, "batch job not given or not found")
    else:
        mh = float(env.get("MAX_HOURS") or 0)
        if not mh:
            c.add("long_session", True, "no MAX_HOURS: long videos are transcribed here")
        elif env.get("LONG_BACKLOG"):
            c.add("long_session", True, f"videos over {mh:g} h are listed in LONG_BACKLOG for the helper")
        else:
            c.add("long_session", False, f"MAX_HOURS={mh:g} hides longer videos and no LONG_BACKLOG names where they go")

    # nightly_installed
    if not a.jobs_dir or not os.path.isdir(a.jobs_dir):
        c.add("nightly_installed", False, "jobs folder not given or not found (--jobs-dir)")
    else:
        found = []
        for p in sorted(glob.glob(os.path.join(a.jobs_dir, "*.plist"))):
            try:
                with open(p, "rb") as f:
                    job = plistlib.load(f)
            except Exception:
                continue
            args = job.get("ProgramArguments", [])
            script = next((x for x in args if x.endswith("nightly.sh")), None)
            if script:
                found.append((os.path.basename(p), script, "StartCalendarInterval" in job, os.path.exists(script)))
        good = [f for f in found if f[2] and f[3]]
        if good:
            c.add("nightly_installed", True, f"{good[0][0]} runs nightly.sh on a schedule")
        elif found:
            f = found[0]
            c.add("nightly_installed", False, f"{f[0]}: " + ("no schedule" if not f[2] else f"script missing: {f[1]}"))
        else:
            c.add("nightly_installed", False, "no job runs nightly.sh")

    # mirror_year
    roots = [r for r in (a.assembly_mirror or env.get("ASSEMBLY", "")).split(":") if r]
    if not roots:
        c.add("mirror_year", False, "no Assembly root given (--assembly-mirror or the batch job's ASSEMBLY)")
    for r in roots:
        if not readable(r):
            c.add("mirror_year", False, f"cannot read {r} (not mounted, or no permission for this program)")
            continue
        ok_years = {str(today.year)} | ({str(today.year - 1)} if today.month == 1 and today.day < 15 else set())
        have = {os.path.basename(d) for d in glob.glob(os.path.join(r, "sessions", "[12][0-9][0-9][0-9]"))}
        c.add("mirror_year", bool(have & ok_years),
              f"{r}: sessions/ has {','.join(sorted(have)) or 'no year folders'}; needs {' or '.join(sorted(ok_years))}")

    # hearing_view
    if not a.archive_job or not os.path.exists(a.archive_job):
        c.add("hearing_view", False, "archive job not given or not found (--archive-job)")
        aenv = {}
    else:
        aenv = job_env(a.archive_job)
        views = [v.strip() for v in (aenv.get("VIEWS") or "6,8,7").split(",")]
        c.add("hearing_view", "8" in views, f"VIEWS={','.join(views)}" + ("" if "8" in views else "; add 8 (hearings)"))

    # fake_clock
    bad = [n for n, e in (("batch job", env), ("archive job", aenv)) if e.get("PIPELINE_FAKE_NOW")]
    c.add("fake_clock", not bad, f"PIPELINE_FAKE_NOW set in: {', '.join(bad)}" if bad else "no test clock in the jobs")

    failed = [n for n, ok in c.rows if not ok]
    print(f"{len(c.rows) - len(failed)} passed, {len(failed)} failed")
    return 1 if failed else 0


def main(argv=None) -> int:
    e = os.environ
    p = argparse.ArgumentParser(description="Check this machine's audio job settings.")
    p.add_argument("--transcribe-job", default=e.get("PREFLIGHT_TRANSCRIBE_JOB"))
    p.add_argument("--jobs-dir", default=e.get("PREFLIGHT_JOBS_DIR"))
    p.add_argument("--archive-job", default=e.get("PREFLIGHT_ARCHIVE_JOB"))
    p.add_argument("--audio-root", default=e.get("SENATE_AUDIO_ROOT") or os.path.expanduser("~/senate-audio"))
    p.add_argument("--assembly-mirror", default=e.get("PREFLIGHT_ASSEMBLY_MIRROR"))
    p.add_argument("--role", choices=("main", "helper"), default="main")
    return run(p.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
