#!/bin/zsh
# Transcription machine: download missing 2026 Senate audio, no login.
# One video at a time, random 5-10 min gap, stop at the first bot check and back off
# (2h, 4h, 8h, 12h), never push the rest of the list into an active block.
# A second machine can do 2025 with get_2025.sh (different internet address).
# YTDLP: path to yt-dlp (default: yt-dlp on PATH).
set -u
cd ~/senate-audio/2026
backoff=(7200 14400 28800 43200)
b=1
echo "$(date +%F\ %T) first wait 2h (bot check at ~21:00)"; sleep 7200
while true; do
  blocked=0
  for url in $(cat urls.txt); do
    id=${url##*=}
    grep -q " $id\$" done.txt 2>/dev/null && continue
    grep -q "^$id\$" skip.txt 2>/dev/null && continue
    echo "$(date +%F\ %T) get $id"
    "${YTDLP:-yt-dlp}" -f "bestaudio[ext=m4a]/bestaudio" --download-archive done.txt \
      --no-overwrites -o "%(id)s.%(ext)s" --write-info-json "$url" > last.log 2>&1
    if grep -q -E "not a bot|Sign in to confirm|HTTP Error 429" last.log; then
      blocked=1; break
    fi
    if grep -q " $id\$" done.txt; then b=1; echo "$(date +%F\ %T) ok $id"
    else echo "$id" >> skip.txt; echo "$(date +%F\ %T) skip $id: $(grep ERROR last.log | head -1 | cut -c1-200)"
    fi
    g=$((300 + RANDOM % 301)); echo "$(date +%F\ %T) sleep ${g}s"; sleep $g
  done
  if [[ $blocked -eq 0 ]]; then echo "$(date +%F\ %T) 2026 list finished"; break; fi
  [[ $b -gt ${#backoff} ]] && { echo "$(date +%F\ %T) still blocked after all back-offs; stopping"; break; }
  w=${backoff[$b]}; b=$((b+1))
  echo "$(date +%F\ %T) bot check; backing off $((w/3600))h"; sleep $w
done
