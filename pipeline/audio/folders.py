"""Where the audio pipeline keeps its files. Every script reads the two folders through here.

  SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year
                       (default ~/legislature-audio)
  SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs (default ~/legislature-pipeline)

Set both in the scheduled job (see README.md, "Running it every night"). The defaults here are
only neutral placeholders so modules import. Every script that does work calls require() first: an
unset or missing folder stops it with exit 2 and a line naming the setting, before it creates
anything. folders.sh gives shell scripts the same two values with no default at all:
every scheduled job goes through a shell script, which stops (folders_problem) when a folder is
unset, missing or empty.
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


def problem(names=ROLES, env=None):
    """Why the named folder settings cannot be used (unset, or not a folder), or None."""
    e = os.environ if env is None else env
    for v in names:
        p = e.get(v)
        if not p:
            return f'{v} is not set: set it in the scheduled job (README, "Running it every night"); there is no default folder'
        if not os.path.isdir(p):
            return f"{v}={p} is missing (not mounted, or the job names the wrong folder)"
    return None


def require(names=ROLES, env=None):
    """Stop (exit 2, reason on stderr) unless every named folder setting is set and is a folder."""
    why = problem(names, env)
    if why:
        print(why, file=sys.stderr, flush=True)
        raise SystemExit(2)
