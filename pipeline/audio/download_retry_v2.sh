#!/bin/zsh
# Old name, kept so existing jobs and notes still work: runs download.py (see its header).
# YEAR set: only that calendar year's list (exit 2 if its folder is missing).
# YEAR unset: every year folder with pending videos.
# FIRST_WAIT seconds before starting (default 0). PIPELINE_PYTHON picks the Python.
# COOKIES: a cookie file to download signed in; no default (unset: no sign-in, and the log says so).
set -u
here=${0:A:h}
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
why=$(folders_problem SENATE_AUDIO_ROOT) || { print -r -- "$(date '+%F %T') FAIL $why" >&2; exit 2; }
DIAR=$SENATE_DIARIZE_HOME
PY=${PIPELINE_PYTHON:-$DIAR/.venv/bin/python}
[[ -x $PY ]] || PY=python3
w0=${FIRST_WAIT:-0}; [[ $w0 -gt 0 ]] && { echo "$(date +%F\ %T) first wait ${w0}s"; sleep $w0; }
exec "$PY" "$here/download.py" ${YEAR:+--year} ${YEAR:+$YEAR}
