#!/bin/zsh
# Nightly: put new civic dictionary candidates in a pull request on BetaNYC/hearings-transcripts.
# Runs export_dictionary.py against a local clone, then commits to one open pull request (it reuses
# the open one, or opens a new one from main). A person reviews and merges; nothing is merged here.
# The rows go to lexicon/civic-dictionary/misheard-unchecked.csv only, never misheard.csv.
# Needs: git, gh (signed in), and the clone (made on first run).
# Settings (environment): SENATE_DIARIZE_HOME (folders.sh), HEARINGS_REPO (default
#   <SENATE_DIARIZE_HOME>/hearings-transcripts),
#   DICT_MIN_COUNT (default 3).
set -eu
source "${0:A:h}/folders.sh"   # SENATE_AUDIO_ROOT, SENATE_DIARIZE_HOME, folders_problem
why=$(folders_problem SENATE_DIARIZE_HOME) || { print -r -- "$(date '+%F %T') FAIL $why" >&2; exit 2; }
DIAR=$SENATE_DIARIZE_HOME
REPO=${HEARINGS_REPO:-$DIAR/hearings-transcripts}
PREFIX=senate-dictionary-
FILE=lexicon/civic-dictionary/misheard-unchecked.csv

[[ -d $REPO/.git ]] || git clone -q https://github.com/BetaNYC/hearings-transcripts.git "$REPO"
cd "$REPO"
git fetch -q origin
open_branch=$(gh pr list --state open --json headRefName -q '.[].headRefName' | grep "^$PREFIX" | head -1 || true)
if [[ -n $open_branch ]]; then
  git checkout -q "$open_branch" && git merge -q --ff-only "origin/$open_branch"
  branch=$open_branch
else
  branch=$PREFIX$(date +%F)
  git checkout -q -B "$branch" origin/main
fi

summary=$("${PIPELINE_PYTHON:-$DIAR/.venv/bin/python}" "$DIAR/export_dictionary.py" --dict "$REPO/lexicon/civic-dictionary" \
    --min-count "${DICT_MIN_COUNT:-3}")
print -r -- "$summary"
# nightly.sh logs only the last line: carry the export's "left out" count (sessions whose date is not
# known) onto it, so it reaches nightly.log
left=""
[[ ${summary##*$'\n'} == *"; left out "* ]] && left="; left out ${${summary##*$'\n'}##*; left out }"
if git diff --quiet -- "$FILE"; then
  echo "dictionary: no new candidates$left"; exit 0
fi
n=$(git diff --numstat -- "$FILE" | awk '{print $1}')
git add -- "$FILE"
git commit -q -m "Civic dictionary: $n Senate mishearings to check (misheard-unchecked.csv)" \
  -m "Found by the Senate audio pipeline (BetaNYC/nys-openlegislation-mcp, pipeline/audio): Whisper's words vs. the Senate's official transcript. Checked against the transcript, not the recording." \
  -m "Refs #84"
git push -q -u origin "$branch"
if [[ -z $open_branch ]]; then
  gh pr create --head "$branch" --base main \
    --title "Civic dictionary: Senate mishearings to check" \
    --body "New rows for \`$FILE\`, found by the nightly Senate audio pipeline (#84). Each pair is a place where Whisper's words differ from the Senate's official transcript, heard at least ${DICT_MIN_COUNT:-3} times. Each row's note has a YouTube link a few seconds before the first example and the transcript's page and line.

These rows are leads, not fixes. They were checked against the official transcript, not against the recording. Before merging, drop any row that names a person who is not an elected official. Moving a row to \`misheard.csv\` still needs a person to listen (see #81).

New rows are added to this pull request each night until it is merged or closed. A closed row is never added again."
fi
echo "dictionary: $n rows on $branch$left"
