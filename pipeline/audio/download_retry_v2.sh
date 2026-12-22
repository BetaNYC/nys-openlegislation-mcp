#!/bin/zsh
# Transcription machine: download missing Senate audio for one year, no login.
# One video at a time, random 5-10 min gap, stop at the first bot check and back off
# (2h, 4h, 8h, 12h), never push the rest of the list into an active block.
# A second machine can do 2025 with get_2025.sh (different internet address).
# Settings: YEAR (default this year), FIRST_WAIT seconds before the first video (default 0),
# YTDLP path to yt-dlp (default: yt-dlp on PATH), COOKIES a YouTube cookie file to download
# signed in (no default: unset means no sign-in, and the log says so), SENATE_AUDIO_ROOT the
# audio folder (folders.sh).
# nightly.sh starts it.
set -u
YEAR=${YEAR:-$(date +%Y)}
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
why=$(folders_problem SENATE_AUDIO_ROOT) || { print -r -- "$(date '+%F %T') FAIL $why" >&2; exit 2; }
cd "$SENATE_AUDIO_ROOT/$YEAR" || exit 1
COOKIES=${COOKIES:-}
ck=()
if [[ -z $COOKIES ]]; then echo "$(date +%F\ %T) COOKIES not set: downloading without sign-in"
elif [[ -f $COOKIES ]]; then ck=(--cookies "$COOKIES")
else echo "$(date +%F\ %T) COOKIES file not found: downloading without sign-in"; fi
backoff=(7200 14400 28800 43200)
b=1
w0=${FIRST_WAIT:-0}; [[ $w0 -gt 0 ]] && { echo "$(date +%F\ %T) first wait ${w0}s"; sleep $w0; }
while true; do
  blocked=0
  for url in $(cat urls.txt); do   # re-read each round: nightly.sh adds new videos
    id=${url##*=}
    grep -q " $id\$" done.txt 2>/dev/null && continue
    grep -q "^$id\$" skip.txt 2>/dev/null && continue
    echo "$(date +%F\ %T) get $id"
    "${YTDLP:-yt-dlp}" "${ck[@]}" -f "bestaudio[ext=m4a]/bestaudio" --download-archive done.txt \
      --no-overwrites -o "%(id)s.%(ext)s" --write-info-json "$url" > last.log 2>&1
    if grep -q -E "not a bot|Sign in to confirm|HTTP Error 429" last.log; then
      blocked=1; break
    fi
    if grep -q " $id\$" done.txt; then b=1; echo "$(date +%F\ %T) ok $id"
    else echo "$id" >> skip.txt; echo "$(date +%F\ %T) skip $id: $(grep ERROR last.log | head -1 | cut -c1-200)"
    fi
    g=$((300 + RANDOM % 301)); echo "$(date +%F\ %T) sleep ${g}s"; sleep $g
  done
  if [[ $blocked -eq 0 ]]; then echo "$(date +%F\ %T) $YEAR list finished"; break; fi
  [[ $b -gt ${#backoff} ]] && { echo "$(date +%F\ %T) still blocked after all back-offs; stopping"; break; }
  w=${backoff[$b]}; b=$((b+1))
  echo "$(date +%F\ %T) bot check; backing off $((w/3600))h"; sleep $w
done
