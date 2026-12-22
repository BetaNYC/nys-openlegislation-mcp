#!/bin/zsh
# Nightly Senate audio job, for the transcription machine. Run it once a night (launchd:
# launchd/audio-nightly.plist.example). Each step is skipped if it is already running.
#   1. Look at the newest videos on the Senate's YouTube channel (one page, no login) and add
#      this year's new ones to <year>/urls.txt.
#   2. Start the paced downloader (download_retry_v2.sh) for this year if it is not running.
#   3. Start the batch (run_all.py: words, voices, names, guest-name check, dictionary candidates)
#      if it is not running.
#   4. Put new civic dictionary candidates in a pull request on hearings-transcripts
#      (dictionary_pr.sh). Runs even on a night YouTube shows a bot check.
# Settings (environment): YTDLP (default yt-dlp on PATH), PLAYLIST_END (default 60).
# Folders: SENATE_AUDIO_ROOT and SENATE_DIARIZE_HOME (folders.sh; set both in the job).
# Log: <SENATE_DIARIZE_HOME>/nightly.log
set -u
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME
AUDIO=$SENATE_AUDIO_ROOT
DIAR=$SENATE_DIARIZE_HOME
YTDLP=${YTDLP:-yt-dlp}
YEAR=$(date +%Y)
log() { echo "$(date '+%F %T') $*" >> $DIAR/nightly.log; }

# 1. new videos for this year
mkdir -p $AUDIO/$YEAR && touch $AUDIO/$YEAR/urls.txt
before=$(wc -l < $AUDIO/$YEAR/urls.txt)
"$YTDLP" --flat-playlist --playlist-end ${PLAYLIST_END:-60} --print "%(id)s	%(title)s" \
    "https://www.youtube.com/@NYSenate/videos" 2> $DIAR/nightly.list.err |
  while IFS=$'\t' read -r id title; do
    [[ "$title" == *"/$YEAR"* ]] || continue                    # titles end with MM/DD/YYYY
    grep -q -- "=$id\$" $AUDIO/$YEAR/urls.txt || echo "https://www.youtube.com/watch?v=$id" >> $AUDIO/$YEAR/urls.txt
  done
bot=0
if grep -q -E "not a bot|Sign in to confirm|HTTP Error 429" $DIAR/nightly.list.err; then
  log "list: YouTube bot check; skipping downloads tonight"; bot=1
else
  log "list: $(( $(wc -l < $AUDIO/$YEAR/urls.txt) - before )) new $YEAR videos"
fi

# 2. downloader
if (( bot )); then
  :
elif pgrep -f download_retry > /dev/null; then
  log "downloader already running"
else
  ( cd $AUDIO/$YEAR && YEAR=$YEAR FIRST_WAIT=0 nohup $DIAR/download_retry_v2.sh >> $AUDIO/$YEAR/retry.log 2>&1 < /dev/null & )
  log "downloader started for $YEAR"
fi

# 3. batch
if pgrep -f "python run_all.py" > /dev/null; then
  log "batch already running"
else
  ( cd $DIAR && nohup ./.venv/bin/python run_all.py >> run_all.log 2>&1 < /dev/null & )
  log "batch started"
fi

# 4. dictionary candidates -> pull request on hearings-transcripts
if out=$($DIAR/dictionary_pr.sh 2>&1); then log "${out##*$'\n'}"; else log "dictionary: FAILED: ${out##*$'\n'}"; fi
