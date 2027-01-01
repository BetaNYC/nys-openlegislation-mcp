#!/bin/zsh
# Helper loop for a second machine that is still downloading on the main machine.
# Every 15 minutes: pull new audio for YEARS and the main machine's finished-video markers,
# run run_all.py (which sends results back to SEND_TO), and repeat. It stops when run_all.py
# finds nothing left AND every year's download log on the main machine says "<year> list
# finished" (download_retry_v2.sh writes that line). Stop early: touch <SENATE_DIARIZE_HOME>/STOP.
#
#   MAIN   ssh host of the main machine (required)
#   YEARS  comma-separated years this helper takes, e.g. 2025 (required; run_all.py reads it too)
#   MAIN_AUDIO_ROOT, MAIN_DIARIZE_HOME  the two folders on the main machine (required: no default,
#          since 2026-12-22; the helper's own paths are not the main machine's)
# Each missing setting stops it with exit 2 and the reason on stderr, before anything is copied.
set -u
fail() { print -r -- "$(date '+%F %T') helper loop: FAIL $*" >&2; exit 2; }
[[ -r ${0:A:h}/folders.sh ]] || fail "folders.sh is missing next to helper_loop.sh (${0:A:h}); copy it with the other scripts"
[[ -n ${MAIN:-} ]] || fail "MAIN is not set: the main machine's ssh host"
[[ -n ${YEARS:-} ]] || fail "YEARS is not set: the years this helper takes, e.g. 2025"
[[ -n ${MAIN_AUDIO_ROOT:-} ]] || fail "MAIN_AUDIO_ROOT is not set: the audio folder on the main machine"
[[ -n ${MAIN_DIARIZE_HOME:-} ]] || fail "MAIN_DIARIZE_HOME is not set: the scripts folder on the main machine"
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
why=$(folders_problem) || fail "$why"     # the same marker rule as nightly.sh and preflight.py
cd "$SENATE_DIARIZE_HOME" || exit 1
while true; do
  for y in ${(s:,:)YEARS}; do
    mkdir -p "$SENATE_AUDIO_ROOT/${y}"
    rsync -a --include="*.m4a" --include="*.info.json" --include="done.txt" --exclude="*" \
      "${MAIN}:${MAIN_AUDIO_ROOT}/${y}/" "$SENATE_AUDIO_ROOT/${y}/"
  done
  rsync -a --include="*.named.thr0.6.json" --include="*.failed" --exclude="*" \
    "${MAIN}:${MAIN_DIARIZE_HOME}/out/" out/
  rsync -a "${MAIN}:${MAIN_DIARIZE_HOME}/work/senators.json" work/      # the main machine renews it every night
  .venv/bin/python run_all.py
  # run_all.py ends with its "unresolved:" line, after "all done" (or, with failed videos to try again,
  # "queue empty; ...": then this loop goes round once more)
  last=$(tail -2 run_all.log)
  [[ $last == *"stopped (STOP file)"* ]] && { echo "$(date "+%F %T") helper loop stopped" >> run_all.log; break; }
  if [[ $last == *"all done"* ]]; then
    finished=1
    for y in ${(s:,:)YEARS}; do
      ssh ${MAIN} "grep -q '${y} list finished' ${MAIN_AUDIO_ROOT}/${y}/retry.log 2>/dev/null" || finished=0
    done
    (( finished )) && { echo "$(date "+%F %T") helper loop: ${YEARS} finished" >> run_all.log; break; }
  fi
  sleep 900
done
