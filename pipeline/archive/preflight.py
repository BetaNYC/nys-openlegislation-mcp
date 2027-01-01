"""Local preflight for the Assembly archive job: checks a machine's own settings. Run by hand
(and in the rollover rehearsal); never in CI, since it reads files that only exist on that machine.

Every setting is read from a path you pass in:

  python3 preflight.py --job JOB.plist            # the scheduler's job file (launchd plist)
                       --mirror MIRROR_DIR        # the helper's copy of the archive, if any
                       [--year 2027]              # calendar year the mirror must have (default: this year, New York)
                       [--root ARCHIVE_ROOT --stage STAGING_DIR --min-free-gb 25 --stage-min-free-gb 10]

Checks:
  hearing_view   the job's VIEWS (default 6,8,7) includes floor sessions (6), hearings (8), events (7)
  mirror_year    MIRROR_DIR/sessions/<year> exists, so the transcriber can see this year's clips
  free_space     the archive root and the staging folder each have more than the floor free

Prints PASS or FAIL per check; exit 1 if any check fails.
"""
import argparse
import plistlib
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))
from granicus_archive import free_bytes  # noqa: E402

REQUIRED_VIEWS = {"6", "8", "7"}


def job_env(job):
    """The EnvironmentVariables of a launchd plist."""
    return plistlib.loads(Path(job).read_bytes()).get("EnvironmentVariables", {})


def check_views(job):
    views = {v.strip() for v in job_env(job).get("VIEWS", "6,8,7").split(",") if v.strip()}
    lacking = sorted(REQUIRED_VIEWS - views)
    return not lacking, f"VIEWS={','.join(sorted(views))}" + (f", lacks {','.join(lacking)}" if lacking else "")


def check_mirror(mirror, year):
    d = Path(mirror) / "sessions" / str(year)
    return d.is_dir(), f"{d} {'exists' if d.is_dir() else 'is missing'}"


def check_free(path, floor_gb):
    free = free_bytes(path) / 1e9  # df, as the archive reads it (statvfs wraps on a large share)
    return free > floor_gb, f"{path}: {free:.1f} GB free (floor {floor_gb:g} GB)"


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--job")
    ap.add_argument("--mirror")
    ap.add_argument("--year", type=int, default=datetime.now(ZoneInfo("America/New_York")).year)
    ap.add_argument("--root")
    ap.add_argument("--stage")
    ap.add_argument("--min-free-gb", type=float, default=25, help="floor for --root")
    ap.add_argument("--stage-min-free-gb", type=float, default=10, help="floor for --stage")
    a = ap.parse_args(argv)
    checks = []
    if a.job:
        checks.append(("hearing_view", *check_views(a.job)))
    if a.mirror:
        checks.append(("mirror_year", *check_mirror(a.mirror, a.year)))
    for p, floor in ((a.root, a.min_free_gb), (a.stage, a.stage_min_free_gb)):
        if p:
            checks.append(("free_space", *check_free(p, floor)))
    if not checks:
        ap.error("nothing to check: pass --job, --mirror, --root or --stage")
    for name, ok, detail in checks:
        print(f"{'PASS' if ok else 'FAIL'} {name}: {detail}")
    return 0 if all(ok for _, ok, _ in checks) else 1


if __name__ == "__main__":
    sys.exit(main())
