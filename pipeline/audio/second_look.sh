#!/bin/zsh
# A second look for new videos, late the same evening, for the ones posted after the nightly run
# (launchd: launchd/second-look.plist.example). It waits until the evening's run is over, its
# download and its batch too, then starts the same nightly job again, with that job's own settings.
# So two runs never overlap: a run never misses a video that another one listed too late for it.
#
#   second_look.sh <the nightly job's launchd label>
#
# After MAX_WAIT_MINUTES (default 180) it gives up for the night: late videos wait for the next
# evening, as they would without it. Its result is in <SENATE_DIARIZE_HOME>/second-look.json, a status
# record that morning.py reads. Exit: 0 started, 1 could not start it, 2 bad settings. Giving up is a warning, exit 0.
set -u
label=${1:?usage: second_look.sh <label of the nightly job>}
here=${0:A:h}
source "$here/folders.sh"
if ! why=$(folders_problem SENATE_DIARIZE_HOME); then
  print -r -- "$(date '+%F %T') second look: FAIL $why; nothing run" >&2
  exit 2
fi
DIAR=${SENATE_DIARIZE_HOME%/}
began=$(date -Iseconds)
finish() {   # result, exit code, note: the record is written once, at the end
  print -r -- "{\"started\": \"$began\", \"finished\": \"$(date -Iseconds)\", \"result\": \"$1\", \"exit\": $2, \"note\": \"$3\"}" > "$DIAR/second-look.json"
  print -r -- "$(date '+%F %T') second look: $1: $3"
  exit $2
}
# nightly.sh's download and batch run in copies of its own process, until each has logged its end. The path is
# compared as plain text. A batch started some other way holds run_all.lock.
busy() {
  [[ "$(ps -axww -o args=)"$'\n' == *"zsh $DIAR/nightly.sh"$'\n'* ]] ||
    "${PIPELINE_PYTHON:-$DIAR/.venv/bin/python}" "$here/youtube_lock.py" --lock "$DIAR/run_all.lock" --held
}
starts() { grep -s ' nightly start' "$DIAR/nightly.log" | wc -l }
while busy; do
  while busy; do
    (( SECONDS >= ${MAX_WAIT_MINUTES:-180} * 60 )) && finish warn 0 "the evening run was still going; late videos wait for the next evening"
    sleep ${POLL_SECONDS:-60}
  done
  sleep ${GAP_SECONDS:-600}                    # the gap youtube_lock.py keeps after a download; then look again
done
# A person stopped the evening's batch, or a sleeping Mac woke up long after the night: leave it.
[[ -e $DIAR/STOP || "$(grep -E ' (stopped \(STOP file\)$|all done$|queue empty;|run_all start)' "$DIAR/run_all.log" 2>/dev/null | tail -1)" == *STOP* ]] &&
  finish warn 0 "the batch was stopped by a STOP file; no second look tonight"
[[ " ${HOURS:-22 23 00 01 02} " == *" $(date +%H) "* ]] || finish warn 0 "too late in the night; late videos wait for the evening"
before=$(starts)
launchctl kickstart "gui/$(id -u)/$label" || finish failed 1 "could not start the nightly job"
# nightly.sh stops before its first line when a folder is missing: only that line proves it runs.
for i in {1..${START_TRIES:-60}}; do
  (( $(starts) > before )) && finish ok 0 "started the nightly job again"
  sleep 1
done
finish failed 1 "the nightly job was started, but its log shows no new run"
