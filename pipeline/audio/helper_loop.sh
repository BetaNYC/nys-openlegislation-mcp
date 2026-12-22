#!/bin/zsh
# Helper loop for a second machine that is still downloading on the main machine.
# Every 15 minutes: pull new audio for YEARS and the main machine's finished-video markers,
# run run_all.py (which sends results back to SEND_TO), and repeat. It stops when run_all.py
# finds nothing left AND every year's download log on the main machine says "<year> list
# finished" (download_retry_v2.sh writes that line). Stop early: touch ~/senate-diarize/STOP.
#
#   MAIN   ssh host of the main machine (required)
#   YEARS  comma-separated years this helper takes, e.g. 2025 (required; run_all.py reads it too)
set -u
: ${MAIN:?set MAIN to the main machine ssh host}
: ${YEARS:?set YEARS, e.g. 2025}
cd ~/senate-diarize
while true; do
  for y in ${(s:,:)YEARS}; do
    mkdir -p ~/senate-audio/${y}
    rsync -a --include="*.m4a" --include="*.info.json" --include="done.txt" --exclude="*" \
      ${MAIN}:senate-audio/${y}/ ~/senate-audio/${y}/
  done
  rsync -a --include="*.named.thr0.6.json" --include="*.failed" --exclude="*" \
    ${MAIN}:senate-diarize/out/ out/
  .venv/bin/python run_all.py
  last=$(tail -2 run_all.log)   # run_all.py ends with its "unresolved:" line, after "all done"
  [[ $last == *"stopped (STOP file)"* ]] && { echo "$(date "+%F %T") helper loop stopped" >> run_all.log; break; }
  if [[ $last == *"all done"* ]]; then
    finished=1
    for y in ${(s:,:)YEARS}; do
      ssh ${MAIN} "grep -q '${y} list finished' ~/senate-audio/${y}/retry.log 2>/dev/null" || finished=0
    done
    (( finished )) && { echo "$(date "+%F %T") helper loop: ${YEARS} finished" >> run_all.log; break; }
  fi
  sleep 900
done
