"""Local preflight: does this machine's job setup cover the new Legislature? Run it by hand, and in
the rollover rehearsal. It reads job settings; it never changes anything and never runs in CI.

  python3 pipeline/audio/preflight.py --transcribe-job <batch job .plist> --jobs-dir <launchd folder> \
      --archive-job <Granicus archive job .plist> [--audio-root DIR] [--assembly-mirror DIR] [--role main|helper]

Every path comes from an argument or the environment; none is built in:
  --transcribe-job   PREFLIGHT_TRANSCRIBE_JOB   a separate batch job (run_all.py), if there is one
  --jobs-dir         PREFLIGHT_JOBS_DIR         the folder of job definitions to search for nightly.sh
  --archive-job      PREFLIGHT_ARCHIVE_JOB      the Assembly archive job definition
  --audio-root       SENATE_AUDIO_ROOT          the Senate audio folder (folders.py)
  --assembly-mirror  PREFLIGHT_ASSEMBLY_MIRROR  Assembly archive roots, colon list (default: the
                                                batch job's ASSEMBLY setting)
  --role             main (default) or helper

Checks (PASS or FAIL, one line each; exit 1 if any FAIL):
  batch_years       the batch takes every calendar year: no YEARS on the main machine, and no
                     SEND_TO (the main machine keeps its results). Judged on the nightly job's own
                     settings (nightly.sh starts the batch with them) and on any separate batch job
  long_session       MAX_HOURS does not hide long videos: unset, set with LONG_AUDIO=pieces (the
                     batch cuts them into pieces, pieces.py), or set together with LONG_BACKLOG, the
                     named list the helper machine takes them from
  nightly_installed  exactly one job runs this pipeline's nightly.sh, on a schedule, the script exists,
                     and AbandonProcessGroup is true (else launchd stops the downloader and batch when
                     nightly.sh exits). Every such job's settings are checked. Another program's
                     nightly.sh does not count (see is_ours). With --role helper the reverse: no
                     job runs it (a helper never downloads from YouTube) and the helper's own batch
                     job (--transcribe-job) exists
  mirror_year        each Assembly root has the folder sessions/<this calendar year>. It fails from
                     Jan 1 until the first session day of the year is archived; that is expected
  hearing_view       the archive job's VIEWS includes 8 (hearings); unset means the default 6,8,7
  fake_clock         no job sets PIPELINE_FAKE_NOW (a test-only clock)
  folders            the nightly job and any separate batch job set SENATE_AUDIO_ROOT and
                     SENATE_DIARIZE_HOME, each to a folder that exists and holds its .pipeline-folder
                     marker ("audio" or "pipeline", written by the install step; an empty folder with
                     its marker is fine). There is no default since 2026-12-22: an older job without
                     them would stop every night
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
import folders
import pieces
import senators


def job_env(path):
    with open(path, "rb") as f:
        return plistlib.load(f).get("EnvironmentVariables", {}) or {}


def readable(path, seconds=10, nonempty=False):
    """True if path can be listed within `seconds` (and, with nonempty, holds something)."""
    box = []

    def look():
        try:
            box.append(os.listdir(path))
        except OSError:
            pass
    t = threading.Thread(target=look, daemon=True)
    t.start()
    t.join(seconds)
    return bool(box) and (bool(box[0]) or not nonempty)


class Checks:
    def __init__(self):
        self.rows = []

    def add(self, name, ok, detail):
        self.rows.append((name, ok))
        print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}", flush=True)


def is_ours(job, script):
    """This pipeline's nightly.sh, not another program's script of the same name: the job names the
    pipeline folder, or the script's own folder is marked as one or has the batch next to it."""
    d = os.path.dirname(script)
    return ("SENATE_DIARIZE_HOME" in (job.get("EnvironmentVariables") or {})
            or folders.marker_problem("SENATE_DIARIZE_HOME", d) is None
            or os.path.exists(os.path.join(d, "run_all.py")))


def find_nightly(jobs_dir):
    """[(file name, job dict, script path)] for every job that runs this pipeline's nightly.sh."""
    found = []
    for p in sorted(glob.glob(os.path.join(jobs_dir, "*.plist"))):
        try:
            with open(p, "rb") as f:
                job = plistlib.load(f)
        except Exception:
            continue
        script = next((x for x in [job.get("Program") or "", *job.get("ProgramArguments", [])]
                       if os.path.basename(x) == "nightly.sh"), None)
        if script and is_ours(job, script):
            found.append((os.path.basename(p), job, script))
    return found


def run(a, now=datakey.now_ny) -> int:
    c = Checks()
    today = now().date()
    nightly = find_nightly(a.jobs_dir) if a.jobs_dir and os.path.isdir(a.jobs_dir) else []
    # The batch's settings: nightly.sh starts run_all.py, so on the main machine the nightly job's
    # environment is what the batch really gets. A separate batch job, if given, is checked too.
    envs = []
    for name, job, _ in nightly:
        envs.append((f"nightly job {name}", job.get("EnvironmentVariables", {}) or {}))
    if a.transcribe_job and os.path.exists(a.transcribe_job):
        envs.append((f"batch job {os.path.basename(a.transcribe_job)}", job_env(a.transcribe_job)))

    # nightly_installed
    if not a.jobs_dir or not os.path.isdir(a.jobs_dir):
        c.add("nightly_installed", False, "jobs folder not given or not found (--jobs-dir)")
    elif a.role == "helper":
        if nightly:
            c.add("nightly_installed", False, f"{', '.join(n for n, _, _ in nightly)}: runs nightly.sh on a helper, which"
                  " never downloads from YouTube (the login stays on the main machine); remove that job")
        elif not a.transcribe_job or not os.path.exists(a.transcribe_job):
            c.add("nightly_installed", False, "helper machine: its batch job is not found (--transcribe-job)")
        else:
            c.add("nightly_installed", True, "helper machine: no nightly job, as it should be; its batch job is"
                  f" {os.path.basename(a.transcribe_job)}")
    elif not nightly:
        c.add("nightly_installed", False, "no job runs this pipeline's nightly.sh")
    else:
        names, problems = ", ".join(n for n, _, _ in nightly), []
        if len(nightly) > 1:
            problems.append(f"{len(nightly)} jobs run nightly.sh ({names}); keep one")
        for name, job, script in nightly:
            if "StartCalendarInterval" not in job:
                problems.append(f"{name}: no schedule")
            if not os.path.exists(script):
                problems.append(f"{name}: script missing: {script}")
            if job.get("AbandonProcessGroup") is not True:
                problems.append(f"{name}: AbandonProcessGroup is not true: launchd would stop the downloader and batch")
        c.add("nightly_installed", not problems, "; ".join(problems) or f"{names}: runs nightly.sh on a schedule")

    # batch_years
    if not envs:
        c.add("batch_years", False, "no nightly job and no batch job found")
    elif a.role == "helper":
        c.add("batch_years", True, "helper machine; " + "; ".join(f"{n}: {e.get('YEARS') or 'every year'}" for n, e in envs))
    else:
        years = sorted(os.path.basename(d) for d in glob.glob(os.path.join(a.audio_root, "[12][0-9][0-9][0-9]")))
        need = sorted(set(years) | {str(today.year)})
        problems = []
        for n, e in envs:
            if e.get("YEARS"):
                problems.append(f"{n}: YEARS={e['YEARS']} set; remove it (needed: {','.join(need)})")
            if e.get("SEND_TO"):
                problems.append(f"{n}: SEND_TO set: the main machine sends its results away; remove it")
        c.add("batch_years", not problems, "; ".join(problems) or f"every year folder ({','.join(need)})")

    # long_session (the setting half; the code half is in test_run_all.py)
    if not envs:
        c.add("long_session", False, "no nightly job and no batch job found")
    else:
        problems, notes = [], []
        for n, e in envs:
            try:
                if not 0 <= pieces.overlap_seconds(e) < pieces.piece_seconds(e):
                    raise ValueError("OVERLAP_SECONDS must be at least 0 and shorter than PIECE_MINUTES")
            except ValueError as err:
                problems.append(f"{n}: {err}")
            mh = float(e.get("MAX_HOURS") or 0)
            if mh and (e.get("LONG_AUDIO") or "").strip().lower() == "pieces":
                notes.append(f"{n}: MAX_HOURS={mh:g} with LONG_AUDIO=pieces: long videos are cut into pieces here")
            elif mh and not e.get("LONG_BACKLOG"):
                problems.append(f"{n}: MAX_HOURS={mh:g} hides longer videos and no LONG_BACKLOG names where they go")
            elif mh:
                notes.append(f"{n}: over {mh:g} h listed in LONG_BACKLOG")
        c.add("long_session", not problems, "; ".join(problems or notes) or "no MAX_HOURS: long videos are transcribed here")

    # mirror_year: needs this calendar year's folder (it exists once the first session day is filed)
    roots = [r for r in (a.assembly_mirror or next((e.get("ASSEMBLY") for _, e in envs if e.get("ASSEMBLY")), "")).split(":") if r]
    if not roots and a.role == "helper":
        c.add("mirror_year", True, "helper machine: takes no Assembly clips (no ASSEMBLY)")
    elif not roots:
        c.add("mirror_year", False, "no Assembly root given (--assembly-mirror or ASSEMBLY in the nightly or batch job)")
    for r in roots:
        if not readable(r):
            c.add("mirror_year", False, f"cannot read {r} (not mounted, or no permission for this program)")
            continue
        want = os.path.join(r, "sessions", str(today.year))
        have = sorted(os.path.basename(d) for d in glob.glob(os.path.join(r, "sessions", "[12][0-9][0-9][0-9]")) if os.path.isdir(d))
        c.add("mirror_year", os.path.isdir(want),
              f"{r}: sessions/ has {','.join(have) or 'no year folders'}; needs {today.year}"
              + ("" if os.path.isdir(want) else " (expected to fail until the first session day of the year is archived)"))

    # hearing_view
    aenv = {}
    if a.role == "helper" and not a.archive_job:
        c.add("hearing_view", True, "helper machine: the archive job is the main machine's")
    elif not a.archive_job or not os.path.exists(a.archive_job):
        c.add("hearing_view", False, "archive job not given or not found (--archive-job)")
    else:
        aenv = job_env(a.archive_job)
        views = [v.strip() for v in (aenv.get("VIEWS") or "6,8,7").split(",")]
        c.add("hearing_view", "8" in views, f"VIEWS={','.join(views)}" + ("" if "8" in views else "; add 8 (hearings)"))

    # folders: the job's own settings, as nightly.sh and the batch will see them
    if not envs:
        c.add("folders", False, "no nightly job and no batch job found")
    else:
        problems = []
        for n, e in envs:
            for v in ("SENATE_DIARIZE_HOME", "SENATE_AUDIO_ROOT"):
                p = e.get(v)
                if not p:
                    problems.append(f"{n}: {v} is not set (no default since 2026-12-22; add it to the job)")
                elif not os.path.isdir(p):
                    problems.append(f"{n}: {v}={p} is missing (not mounted, or the wrong folder)")
                elif not readable(p):
                    problems.append(f"{n}: {v}={p} cannot be read within 10 s (a disk that is not mounted?)")
                elif folders.marker_problem(v, p):   # the same rule as nightly.sh and the batch
                    problems.append(f"{n}: {folders.marker_problem(v, p)}")
        c.add("folders", not problems, "; ".join(problems) or "both folders set, present and marked in every job")

    # senators: the names (senators.py fetches the list; nightly.sh runs it)
    now_s = datakey.session_clock.current_session_year(now())
    for h in sorted({e["SENATE_DIARIZE_HOME"] for _, e in envs if e.get("SENATE_DIARIZE_HOME")}):
        n = sum(r["session"] == now_s for r in senators.load(h))
        c.add("senators", n > 0, f"{n} for session {now_s}" + ("" if n else f" in {h}/work/senators.json; run senators.py"))

    # fake_clock
    bad = [n for n, e in envs + [("archive job", aenv)] if e.get("PIPELINE_FAKE_NOW")]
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
    p.add_argument("--audio-root", default=folders.audio_root(e))
    p.add_argument("--assembly-mirror", default=e.get("PREFLIGHT_ASSEMBLY_MIRROR"))
    p.add_argument("--role", choices=("main", "helper"), default="main")
    return run(p.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
