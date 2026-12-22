"""Where the audio pipeline keeps its files. Every script reads the two folders through here.

  SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year
                       (default ~/legislature-audio)
  SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs (default ~/legislature-pipeline)

Set both in the scheduled job (see README.md, "Running it every night"). The defaults here are
only neutral placeholders so modules import; a default folder that does not exist is reported by
the step that needs it. folders.sh gives shell scripts the same two values with no default at all:
every scheduled job goes through a shell script, which stops (folders_problem) when a folder is
unset, missing or empty.
"""
import os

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
