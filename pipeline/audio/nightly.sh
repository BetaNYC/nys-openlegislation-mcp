#!/bin/zsh
# Nightly Senate audio job, for the main machine. Run it once a night (launchd:
# launchd/audio-nightly.plist.example).
#   1. discover.py: list the Senate's YouTube channel (no login) back past the last video we know,
#      and put each new video on its calendar year's urls.txt (the date in its title decides).
#   2. download.py: download what is waiting in every year folder, paced, one YouTube job at a time
#      (shared lock and cooldown, youtube_lock.py). Skipped after a bot check while listing.
#      Then assembly_fetch.py, when ASSEMBLY_ARCHIVE is set: copy the Assembly clips the batch needs
#      from the archive on another machine to this one, over ssh. And senators.py: the list of
#      senators the names come from; when it cannot be renewed, the one in place is used.
#   3. run_all.py: the batch (words, voices, names, guest-name check, dictionary candidates).
#   4. dictionary_pr.sh: new civic dictionary candidates to a pull request on hearings-transcripts.
# Steps 2 and 3 run in the background and can outlast this script; each logs its own exit code to
# nightly.log when it ends. The launchd job must set AbandonProcessGroup, or launchd stops them
# when this script exits (preflight.py checks it). A second nightly run that finds discovery
# running stops at once (exit 10); a second downloader or batch exits at once and says so.
#
# Settings (environment): SENATE_DIARIZE_HOME and SENATE_AUDIO_ROOT (folders.sh; required, no
# default: unset, missing or without its .pipeline-folder marker stops the job with exit 2 and the reason on stderr and in
# nightly.log when that folder is usable), PIPELINE_PYTHON (default .venv/bin/python in SENATE_DIARIZE_HOME),
# plus each script's own (YTDLP, COOKIES, CHANNEL_URL, YOUTUBE_LOCK, ...).
# Log: <SENATE_DIARIZE_HOME>/nightly.log. Exit code: 0, or the first failure (1 discovery failed,
# 2 a folder is missing, 3 bot check, 5 the dictionary step failed, 6 the
# Assembly copy failed; the batch runs all the same, on what is here).
set -u
if [[ ! -r ${0:A:h}/folders.sh ]]; then   # copied without its helper: say so, never die on set -u
  print -r -- "$(date '+%F %T') nightly: FAIL folders.sh is missing next to nightly.sh (${0:A:h}); copy it with the other scripts; nothing run" >&2
  exit 2
fi
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
if ! why=$(folders_problem); then
  # Say why where someone will look: stderr (the job's launchd log) and, if the pipeline folder is
  # usable (set, present and marked), nightly.log. An old-style job without the settings lands here.
  msg="$(date '+%F %T') nightly: FAIL $why; nothing run"
  print -r -- "$msg" >&2
  folders_problem SENATE_DIARIZE_HOME >/dev/null && [[ -w $SENATE_DIARIZE_HOME ]] && print -r -- "$msg" >> "$SENATE_DIARIZE_HOME/nightly.log"
  exit 2
fi
DIAR=$SENATE_DIARIZE_HOME
AUDIO=$SENATE_AUDIO_ROOT
PY=${PIPELINE_PYTHON:-$DIAR/.venv/bin/python}
export SENATE_DIARIZE_HOME=$DIAR SENATE_AUDIO_ROOT=$AUDIO PIPELINE_PYTHON=$PY
LOG=$DIAR/nightly.log
RUN=$(date +%Y%m%d-%H%M%S)-$$          # at the end of each line: which run a late end line belongs to
log() { echo "$(date '+%F %T') $* [run $RUN]" >> $LOG; }
rc=0
fail() { (( rc )) || rc=$1; }

meaning() {   # download.py and run_all.py exit codes, in words
  case $1 in
    0) echo "finished" ;; 1) echo "some videos still pending or unresolved" ;;
    2) echo "FAILED: a folder is missing" ;; 3) echo "bot check; cooling down" ;;
    4) echo "FAILED: low disk" ;; 10) echo "another job holds the lock; not started" ;;
    11) echo "cooling down after the last YouTube job; not started" ;;
    130) echo "interrupted" ;; *) echo "FAILED (exit $1)" ;;
  esac
}

log "nightly start"
# The reviewed revision this run's scripts came from, and each installed file's hash
# (revision_check.py, #193). "UNCHECKED" until the install is checked with --record. Never stops the job.
if [[ -f $DIAR/revision_check.py ]]; then
  "$PY" "$DIAR/revision_check.py" stamp --install "$DIAR" --job nightly >> $LOG 2>&1 || log "revision: stamp failed"
fi
if [[ ! -d $AUDIO ]]; then
  log "FAIL audio folder $AUDIO is missing (not mounted?); nothing run"
  exit 2
fi

# 1. discovery
"$PY" "$DIAR/discover.py" >> $LOG 2>&1
d=$?
case $d in
  0) ;;
  10) log "nightly: another nightly run is in discovery; this one stops (nothing started)"; exit 10 ;;
  3) log "discovery: YouTube bot check; downloads skipped tonight"; fail 3 ;;
  *) log "discovery: FAILED (exit $d); downloading what is already queued"; fail $d ;;
esac

# 2. downloader, every year with pending videos
if (( d != 3 )); then
  ( "$PY" "$DIAR/download.py" >> $AUDIO/download.log 2>&1; c=$?; log "download: $(meaning $c)" ) &
  dlpid=$!
  disown
  # let it take the lock before the batch looks, so the batch waits for downloads
  for i in {1..50}; do
    "$PY" "$DIAR/youtube_lock.py" --held && break
    kill -0 $dlpid 2>/dev/null || break
    sleep 0.2
  done
fi

# 2b. Assembly clips the batch needs, from the archive (assembly_fetch.py logs its own result line)
if [[ -n ${ASSEMBLY_ARCHIVE:-} ]]; then
  "$PY" "$DIAR/assembly_fetch.py" >> $LOG 2>&1
  c=$?
  case $c in
    0|10) ;;
    1|2) fail 6 ;;
    *) log "assembly copy: FAILED: exit $c"; fail 6 ;;
  esac
fi

# 2c. this session's senators, for the names (the last line is the result)
line=$("$PY" "$DIAR/senators.py" 2>&1 | tail -1)
[[ $line == "senators: "* ]] || line="senators: FAILED: $line"
log "$line"

# 3. batch
( cd $DIAR && "$PY" run_all.py >> $DIAR/run_all.log 2>&1; c=$?
  case $c in 0) log "batch: finished (see the unresolved line in run_all.log)" ;;
             7) log "batch: ended with some videos not finished (see the unresolved line in run_all.log)" ;;
             10) log "batch: already running; not started" ;;
             *) log "batch: FAILED (exit $c)" ;; esac ) &!

# 4. dictionary candidates -> pull request on hearings-transcripts
if out=$($DIAR/dictionary_pr.sh 2>&1); then log "${out##*$'\n'}"; else log "dictionary: FAILED: ${out##*$'\n'}"; fail 5; fi
log "nightly: steps started"
exit $rc
