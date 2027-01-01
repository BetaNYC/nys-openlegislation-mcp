#!/bin/zsh
# HISTORICAL: the one-off 2025 backfill, run on a second machine before the nightly job existed.
# Do not schedule it. Nightly downloads are download.py's job, on the main machine only.
# Kept for the record and for a one-off backfill of a past calendar year, run by hand.
#
# Downloads one year's Senate audio, one video at a time with a random 5-10 min gap, then copies
# each file to the transcription machine and marks it done there.
# Settings (environment):
#   YEAR                 the calendar year (required; it picks both folders below)
#   SENATE_DIARIZE_HOST  ssh name of the transcription machine (required)
#   YTDLP_COOKIES        a yt-dlp cookies file (required; keep it mode 600, never commit it)
#   WORKDIR              local folder holding urls.txt and done.txt (required)
#   REMOTE_AUDIO_ROOT    the audio folder on the transcription machine (required; its
#                        SENATE_AUDIO_ROOT)
#   YTDLP                path to yt-dlp (default: yt-dlp on PATH)
set -u
Y=${YEAR:?set YEAR, the calendar year to back-fill}
# Same login as the nightly downloader: run under the shared YouTube lock and cooldown.
if [[ -z ${YOUTUBE_LOCK_HELD:-} ]]; then
  exec python3 "${0:A:h}/youtube_lock.py" --job backfill -- /bin/zsh "$0" "$@"
fi
HOST=${SENATE_DIARIZE_HOST:?set SENATE_DIARIZE_HOST}
CK=${YTDLP_COOKIES:?set YTDLP_COOKIES}
RA=${REMOTE_AUDIO_ROOT:?set REMOTE_AUDIO_ROOT}
cd "${WORKDIR:?set WORKDIR}" || exit 2
blocks=0
for url in $(cat urls.txt); do
  id=${url##*=}
  grep -q " $id\$" done.txt 2>/dev/null && continue
  ssh "$HOST" "grep -q ' $id\$' $RA/$Y/done.txt 2>/dev/null" && { echo "youtube $id" >> done.txt; continue; }
  echo "$(date +%F\ %T) get $id"
  "${YTDLP:-yt-dlp}" --cookies "$CK" \
    -f "bestaudio[ext=m4a]/bestaudio" --download-archive done.txt --no-overwrites \
    -o "%(id)s.%(ext)s" --write-info-json "$url" > last.log 2>&1
  if grep -q "not a bot" last.log; then
    blocks=$((blocks+1)); echo "$(date +%F\ %T) bot check ($blocks); waiting 1h"; sleep 3600
    [[ $blocks -ge 3 ]] && { echo "$(date +%F\ %T) stopping after 3 bot checks"; exit 1; }
    continue
  fi
  if grep -q " $id\$" done.txt; then
    blocks=0
    scp -q $id.m4a $id.info.json "$HOST:$RA/$Y/" && \
      ssh "$HOST" "echo 'youtube $id' >> $RA/$Y/done.txt" && echo "$(date +%F\ %T) ok $id -> $HOST"
  else
    echo "$(date +%F\ %T) error $id: $(grep ERROR last.log | head -1 | cut -c1-200)"
  fi
  g=$((300 + RANDOM % 301)); echo "$(date +%F\ %T) sleep ${g}s"; sleep $g
done
echo "$(date +%F\ %T) $Y list done"
