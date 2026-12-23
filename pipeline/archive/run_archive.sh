#!/bin/zsh
# Runs granicus_archive.py until the whole library is saved: audio, captions and pages first,
# then video. If the site answers 403/429 it waits BLOCK_WAIT seconds (default 6 h) and tries
# again. Stop: touch $STATE_DIR/STOP (or ~/.granicus-archive/STOP).
#   ARCHIVE_ROOT  required; PHASES default "mp3 mp3,mp4"
set -u
: ${ARCHIVE_ROOT:?set ARCHIVE_ROOT}
cd "${0:A:h}"
STATE=${STATE_DIR:-$HOME/.granicus-archive}
phases=(${=PHASES:-mp3 mp3,mp4})
for media in $phases; do
  while true; do
    MEDIA=$media uv run -q --python 3.12 granicus_archive.py
    rc=$?
    [[ -n "$(ls $STATE/STOP.used-* 2>/dev/null)" && $(tail -1 $STATE/archive.log) == *"stopped (STOP file)"* ]] && exit 0
    [[ $rc -eq 4 ]] && { echo "$(date '+%F %T') runner: low disk, stopping" >> $STATE/archive.log; exit 4; }
    [[ $rc -eq 3 ]] && { sleep ${BLOCK_WAIT:-21600}; continue; }
    [[ $rc -ne 0 ]] && { echo "$(date '+%F %T') runner: exit $rc, retry in 10 min" >> $STATE/archive.log; sleep 600; continue; }
    break
  done
done
echo "$(date '+%F %T') runner: all phases done" >> $STATE/archive.log
