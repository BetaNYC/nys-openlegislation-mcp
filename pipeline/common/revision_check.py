"""Revision check (#193 item 4): do the installed copies of the night jobs match a reviewed revision?

The night jobs run copies of repository files installed in a folder on the machine (for the audio
pipeline, the scripts sit flat in one folder). This compares each installed copy, by SHA-256, with
the blob of the same file at one git revision (`git show <rev>:<path>`), never with the working
tree, and prints PASS or FAIL per file and the full revision.

  python3 revision_check.py check --repo <checkout> --rev <revision> --install <folder> \\
        [--files <list.txt>] [--record] [<repo path>[=<installed name>] ...]

      Each file is a repository path, installed under its base name, or under another name
      relative to the install folder after "=". --files reads one per line (# comments allowed).
      --record writes <install>/REVISION.json (revision, check time, each file's hash) when every
      file passes; the jobs' stamp lines read it. Exit 0 all pass, 1 any FAIL, 2 usage error
      (unknown revision, no files, a name outside the install folder).

  python3 revision_check.py stamp --install <folder> --job <name> [<installed name> ...]

      For a job to call at its start: one line naming the recorded revision (or UNCHECKED), then
      one line per file (when none are named: every recorded file, or with no record every *.py
      and *.sh in the folder) with its hash and whether it still matches the record. Never fails
      the job: exit 0 whatever it finds. Python entry points call log_stamp(job, log) instead.

From Python: compare(repo, rev, install, parse_specs([...])) gives the rows; stamp(install, names,
job) gives the lines. Standard library only. Writes nothing except REVISION.json with --record.
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import subprocess
import sys
from dataclasses import dataclass

RECORD_NAME = "REVISION.json"


class UsageError(ValueError):
    pass


@dataclass
class Row:
    path: str             # repository path
    name: str             # installed name, relative to the install folder
    ok: bool
    installed_sha: str | None
    revision_sha: str | None
    why: str


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str) -> str | None:
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def parse_specs(specs: list[str]) -> list[tuple[str, str]]:
    """'repo/path' or 'repo/path=installed/name' -> (repo path, installed name)."""
    out = []
    for raw in specs:
        s = raw.strip()
        if not s or s.startswith("#"):
            continue
        path, _, name = s.partition("=")
        path, name = path.strip(), (name.strip() or os.path.basename(path.strip()))
        if not path or os.path.isabs(name) or os.path.normpath(name).split(os.sep)[0] == "..":
            raise UsageError(f"not a file to check: {raw!r} (the installed name must stay inside the install folder)")
        out.append((path, name))
    return out


def _git(repo: str, *args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", "-C", repo, *args], capture_output=True)


def resolve(repo: str, rev: str) -> str:
    p = _git(repo, "rev-parse", "--verify", "--quiet", f"{rev}^{{commit}}")
    if p.returncode != 0:
        raise UsageError(f"unknown revision {rev!r} in {repo}")
    return p.stdout.decode().strip()


def compare(repo: str, rev: str, install: str, files: list[tuple[str, str]]) -> list[Row]:
    full = resolve(repo, rev)
    rows = []
    for path, name in files:
        blob = _git(repo, "show", f"{full}:{path}")
        want = sha256_bytes(blob.stdout) if blob.returncode == 0 else None
        have = sha256_file(os.path.join(install, name))
        if want is None:
            rows.append(Row(path, name, False, have, None, "not in revision"))
        elif have is None:
            rows.append(Row(path, name, False, None, want, "not installed"))
        elif have != want:
            rows.append(Row(path, name, False, have, want, f"differs: installed {have[:12]}, revision {want[:12]}"))
        else:
            rows.append(Row(path, name, True, have, want, "matches"))
    return rows


def write_record(install: str, rev: str, rows: list[Row], now: dt.datetime | None = None) -> str:
    when = (now or dt.datetime.now(dt.timezone.utc)).isoformat(timespec="seconds")
    rec = {"revision": rev, "checked_at": when,
           "files": {r.name: {"path": r.path, "sha256": r.installed_sha} for r in rows}}
    dest = os.path.join(install, RECORD_NAME)
    tmp = dest + ".tmp"
    with open(tmp, "w") as f:
        json.dump(rec, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, dest)
    return dest


def read_record(install: str) -> dict | None:
    try:
        with open(os.path.join(install, RECORD_NAME)) as f:
            rec = json.load(f)
        return rec if isinstance(rec, dict) and isinstance(rec.get("files"), dict) else None
    except (OSError, ValueError):
        return None


def _scripts_in(install: str) -> list[str]:
    try:
        return sorted(f for f in os.listdir(install)
                      if f.endswith((".py", ".sh")) and os.path.isfile(os.path.join(install, f)))
    except OSError:
        return []


def stamp(install: str, names: list[str] | None = None, job: str = "job") -> list[str]:
    """Lines for a job's log at its start. With no names: every recorded file, or with no record
    every *.py and *.sh in the folder, so an unchecked install still logs what it runs. Never raises
    for a missing file, folder or record."""
    rec = read_record(install)
    lines = [f"revision: {job} runs {rec['revision']}" if rec and rec.get("revision")
             else f"revision: {job} runs UNCHECKED (no revision record; run revision_check.py check --record)"]
    known = (rec or {}).get("files", {})
    for name in names or sorted(known) or _scripts_in(install):
        have = sha256_file(os.path.join(install, name))
        if have is None:
            lines.append(f"revision: {name} missing")
            continue
        want = (known.get(name) or {}).get("sha256")
        state = "matches" if want == have else ("not in the record" if want is None else "CHANGED since the revision check")
        lines.append(f"revision: {name} {have} {state}")
    return lines


def log_stamp(job: str, log, install: str | None = None, names: list[str] | None = None) -> None:
    """For a Python entry point: write the stamp lines through its own log function. install
    defaults to the folder this module sits in (on a machine, the jobs' script folder). Never raises."""
    try:
        lines = stamp(install or os.path.dirname(os.path.abspath(__file__)), names, job)
    except Exception as e:   # the stamp must never stop a job
        lines = [f"revision: {job} runs UNCHECKED (stamp failed: {e.__class__.__name__})"]
    for line in lines:
        log(line)


def _files_from(path: str) -> list[str]:
    try:
        with open(path) as f:
            return [l for l in f.read().splitlines() if l.strip() and not l.lstrip().startswith("#")]
    except OSError as e:
        raise UsageError(f"cannot read --files {path}: {e.strerror}") from None


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="revision_check.py", description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check")
    c.add_argument("--repo", required=True)
    c.add_argument("--rev", required=True)
    c.add_argument("--install", required=True)
    c.add_argument("--files")
    c.add_argument("--record", action="store_true")
    c.add_argument("specs", nargs="*")
    s = sub.add_parser("stamp")
    s.add_argument("--install", required=True)
    s.add_argument("--job", default="job")
    s.add_argument("names", nargs="*")
    try:
        a = ap.parse_args(argv)
    except SystemExit as e:
        return 2 if e.code else 0

    if a.cmd == "stamp":
        for line in stamp(a.install, a.names, a.job):
            print(line)
        return 0

    try:
        specs = parse_specs((_files_from(a.files) if a.files else []) + a.specs)
        if not specs:
            raise UsageError("no files to check (list them, or give --files)")
        if not os.path.isdir(a.install):
            raise UsageError(f"no install folder: {a.install}")
        full = resolve(a.repo, a.rev)
        rows = compare(a.repo, full, a.install, specs)
    except UsageError as e:
        print(f"revision check: {e}")
        return 2
    print(f"revision {full}" + ("" if a.rev == full else f" ({a.rev})"))
    for r in rows:
        print(f"{'PASS' if r.ok else 'FAIL'} {r.name} ({r.path}) {r.why}")
    bad = [r for r in rows if not r.ok]
    print(f"{len(rows) - len(bad)} pass, {len(bad)} fail")
    if a.record:
        if bad:
            print(f"{RECORD_NAME} not recorded: fix the FAIL lines first")
        else:
            write_record(a.install, full, rows)
            print(f"recorded {RECORD_NAME} in the install folder")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
