#!/bin/zsh
# Send downloaded Senate audio to Deepgram Nova-3. One JSON per video in transcripts/.
# Skips files already done. Loops until the downloader finishes and nothing is left.
# Takes every calendar-year folder it finds (no fixed years).
# Settings: DG_HEADER a mode-600 file holding the Deepgram key header (required; the key is never
# on the command line), SENATE_AUDIO_ROOT the audio folder (folders.sh).
set -u
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
why=$(folders_problem SENATE_AUDIO_ROOT) || { print -r -- "$(date '+%F %T') FAIL $why" >&2; exit 2; }
cd "$SENATE_AUDIO_ROOT" || exit 1
HDR=${DG_HEADER:?set DG_HEADER to the Deepgram header file}
Q="model=nova-3&language=en&diarize=true&smart_format=true&punctuate=true&paragraphs=true&utterances=true"
one() {
  local f=$1 id=${${1:t}%.*}
  local out=transcripts/$id.json
  [[ -s $out ]] && return 0
  [[ -e failed/$id ]] && return 0
  grep -q " $id\$" ${f:h}/done.txt 2>/dev/null || return 0
  for try in 1 2; do
    curl -s --max-time 3600 -X POST -H @$HDR -H "Content-Type: audio/mp4" \
      --data-binary @$f "https://api.deepgram.com/v1/listen?$Q" -o $out.tmp
    if python3 -c "import json,sys;d=json.load(open(sys.argv[1]));assert d[\"results\"][\"channels\"]" $out.tmp 2>/dev/null; then
      mv $out.tmp $out
      echo "$(date +%F\ %T) ok $id $(python3 -c "import json,sys;print(round(json.load(open(sys.argv[1]))[\"metadata\"][\"duration\"]/60,1))" $out) min"
      return 0
    fi
    echo "$(date +%F\ %T) fail $id try $try: $(head -c 300 $out.tmp)"; sleep 30
  done
  mv $out.tmp failed/$id; return 1
}
here=${0:A:h}
held() { python3 "$here/youtube_lock.py" --held; }   # a downloader is running
while true; do
  for f in [12][0-9][0-9][0-9]/*.m4a(N); do one $f; done
  held || break
  sleep 120
done
for f in [12][0-9][0-9][0-9]/*.m4a(N); do one $f; done
echo "$(date +%F\ %T) all done"
