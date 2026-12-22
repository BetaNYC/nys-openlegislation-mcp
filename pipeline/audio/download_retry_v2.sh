#!/bin/zsh
# Old name, kept so existing jobs and notes still work: runs download.py (see its header).
# YEAR set: only that calendar year's list (exit 2 if its folder is missing).
# YEAR unset: every year folder with pending videos.
# FIRST_WAIT seconds before starting (default 0). PIPELINE_PYTHON picks the Python.
set -u
here=${0:A:h}
DIAR=${SENATE_DIARIZE_HOME:-$HOME/senate-diarize}
PY=${PIPELINE_PYTHON:-$DIAR/.venv/bin/python}
[[ -x $PY ]] || PY=python3
w0=${FIRST_WAIT:-0}; [[ $w0 -gt 0 ]] && { echo "$(date +%F\ %T) first wait ${w0}s"; sleep $w0; }
exec "$PY" "$here/download.py" ${YEAR:+--year} ${YEAR:+$YEAR}
