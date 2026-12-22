#!/bin/zsh
# Runs granicus_archive.py until the whole library is saved: audio, captions and pages first,
# then video. Every retry is bounded, so a broken run ends with a non-zero exit instead of
# looping forever. Stop: touch $STATE_DIR/STOP (or ~/.granicus-archive/STOP).
#   ARCHIVE_ROOT  required; PHASES default "mp3 mp3,mp4"
#   MAX_TRIES     runs per phase after an error (default 3), RETRY_WAIT seconds between (600)
#   MAX_BLOCKS    refusals (403/429) per phase before giving up (default 4), BLOCK_WAIT (6 h)
# Exit codes from granicus_archive.py: 0 done, 3 refused, 4 low disk (stop at once), 5 a listing
# was empty or partial (stop after MAX_TRIES), 6 some clips failed (go on to the next phase after
# MAX_TRIES, and end with 6). Anything else (a crash) stops after MAX_TRIES with that code.
set -u
: ${ARCHIVE_ROOT:?set ARCHIVE_ROOT}
cd "${0:A:h}"
STATE=${STATE_DIR:-$HOME/.granicus-archive}
mkdir -p "$STATE"
CMD=${ARCHIVE_CMD:-uv run -q --python 3.12 granicus_archive.py}
phases=(${=PHASES:-mp3 mp3,mp4})
note() { echo "$(date '+%F %T') runner: $*" >> $STATE/archive.log; }
final=0
for media in $phases; do
  tries=0 blocks=0
  while true; do
    started=$(date +%s)
    MEDIA=$media ${=CMD}
    rc=$?
    # A deliberate stop ends the runner, whatever the exit code (it keeps any failure status).
    stopped=0
    for f in $STATE/STOP.used-*(N); do (( ${f##*-} >= started )) && stopped=1; done
    (( stopped )) && { note "stopped by the STOP file (exit $rc)"; exit $rc; }
    [[ $rc -eq 0 ]] && break
    [[ $rc -eq 4 ]] && { note "low disk, stopping"; exit 4; }
    if [[ $rc -eq 3 ]]; then
      (( ++blocks >= ${MAX_BLOCKS:-4} )) && { note "refused $blocks times in phase $media, giving up (exit 3)"; exit 3; }
      sleep ${BLOCK_WAIT:-21600}; continue
    fi
    if (( ++tries >= ${MAX_TRIES:-3} )); then
      if [[ $rc -eq 6 ]]; then
        note "phase $media: clips still failing after $tries runs, going on (see last-run.json)"
        final=6; break
      fi
      note "phase $media: exit $rc after $tries runs, giving up"
      exit $rc
    fi
    note "exit $rc, retry $tries of ${MAX_TRIES:-3} in ${RETRY_WAIT:-600} s"
    sleep ${RETRY_WAIT:-600}
  done
done
note "all phases done (exit $final)"
exit $final
