"""Where the audio pipeline keeps its files. Every script reads the two folders through here.

  SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year
                       (default ~/legislature-audio)
  SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs (default ~/legislature-pipeline)

Set both in the scheduled job (see README.md, "Running it every night"). The defaults here are
only neutral placeholders so modules import. Every script that does work calls require() first: an
unset or missing folder stops it with exit 2 and a line naming the setting, before it creates
anything. folders.sh gives shell scripts the same two values with no default at all and the same
check (folders_problem).

Proof of the right folder (maintainer decision, 2026-12-22): the install step writes a marker file,
.pipeline-folder, into each folder, holding its role ("audio" for SENATE_AUDIO_ROOT, "pipeline" for
SENATE_DIARIZE_HOME; README, "Running it every night"). No marker means the disk is not mounted or
the job names the wrong folder: exit 2 with the reason. A new, empty folder with its marker is fine.
"""
import os, sys

AUDIO_ROOT_DEFAULT = "legislature-audio"
DIARIZE_HOME_DEFAULT = "legislature-pipeline"


def _home(env):
    return env.get("HOME") or os.path.expanduser("~")


def audio_root(env=None):
    """SENATE_AUDIO_ROOT, or <HOME>/legislature-audio."""
    e = os.environ if env is None else env
    return e.get("SENATE_AUDIO_ROOT") or os.path.join(_home(e), AUDIO_ROOT_DEFAULT)


def diarize_home(env=None):
    """SENATE_DIARIZE_HOME, or <HOME>/legislature-pipeline."""
    e = os.environ if env is None else env
    return e.get("SENATE_DIARIZE_HOME") or os.path.join(_home(e), DIARIZE_HOME_DEFAULT)


ROLES = ("SENATE_DIARIZE_HOME", "SENATE_AUDIO_ROOT")
MARKER = ".pipeline-folder"
ROLE = {"SENATE_AUDIO_ROOT": "audio", "SENATE_DIARIZE_HOME": "pipeline"}


def marker_problem(v, p):
    """Why folder p is not the one setting v names (no marker, or another role's marker), or None."""
    try:
        with open(os.path.join(p, MARKER)) as f:
            got = f.read().strip()
    except OSError:
        return (f"{v}={p} has no {MARKER} file (a disk that is not mounted, or the wrong folder; the install"
                f" step writes it: echo {ROLE[v]} > {MARKER})")
    if got != ROLE[v]:
        return f"{v}={p} is marked '{got}' in {MARKER}, not '{ROLE[v]}' (the wrong folder)"
    return None


def problem(names=ROLES, env=None):
    """Why the named folder settings cannot be used (unset, not a folder, no marker), or None."""
    e = os.environ if env is None else env
    for v in names:
        p = e.get(v)
        if not p:
            return f'{v} is not set: set it in the scheduled job (README, "Running it every night"); there is no default folder'
        if not os.path.isdir(p):
            return f"{v}={p} is missing (not mounted, or the job names the wrong folder)"
        why = marker_problem(v, p)
        if why:
            return why
    return None


def require(names=ROLES, env=None):
    """Stop (exit 2, reason on stderr) unless every named folder is set, present and marked."""
    why = problem(names, env)
    if why:
        print(why, file=sys.stderr, flush=True)
        raise SystemExit(2)
