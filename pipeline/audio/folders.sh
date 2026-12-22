# Sourced by the shell scripts: the same two folders as folders.py, same defaults.
#   SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year (default ~/legislature-audio)
#   SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs (default ~/legislature-pipeline)
# Set both in the scheduled job; the defaults are neutral placeholders.
export SENATE_AUDIO_ROOT=${SENATE_AUDIO_ROOT:-$HOME/legislature-audio}
export SENATE_DIARIZE_HOME=${SENATE_DIARIZE_HOME:-$HOME/legislature-pipeline}
