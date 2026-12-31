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
source "${0:A:h}/folders.sh"
if ! why=$(folders_problem SENATE_DIARIZE_HOME); then
  print -r -- "$(date '+%F %T') second look: FAIL $why; nothing run" >&2
  exit 2
fi
began=$(date +%FT%T)
finish() {   # result, exit code, note: the record is written once, at the end
  print -r -- "{\"started\": \"$began\", \"finished\": \"$(date +%FT%T)\", \"result\": \"$1\", \"exit\": $2, \"note\": \"$3\"}" > "$SENATE_DIARIZE_HOME/second-look.json"
  print -r -- "$(date '+%F %T') second look: $1: $3"
  exit $2
}
# nightly.sh's download and batch run in copies of its own process, until each has logged its end.
busy() { pgrep -f "zsh $SENATE_DIARIZE_HOME/nightly\.sh$" > /dev/null }
waited=0
while busy; do
  (( SECONDS >= ${MAX_WAIT_MINUTES:-180} * 60 )) && finish warn 0 "the evening run was still going; late videos wait for the next evening"
  waited=1
  sleep ${POLL_SECONDS:-60}
done
(( waited )) && sleep ${GAP_SECONDS:-600}      # the gap youtube_lock.py keeps after a download
launchctl kickstart "gui/$(id -u)/$label" || finish failed 1 "could not start the nightly job"
finish ok 0 "started the nightly job again"
