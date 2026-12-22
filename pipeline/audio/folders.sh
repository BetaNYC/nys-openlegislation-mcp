# Sourced by the shell scripts: the same two folders as folders.py.
#   SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year
#   SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs
# There is no default (since 2026-12-22): set both in the scheduled job. Each script calls
# folders_problem first and stops, saying why, when a folder is unset, missing or empty (an empty
# folder is often a disk that is not mounted), instead of using a placeholder folder.
export SENATE_AUDIO_ROOT=${SENATE_AUDIO_ROOT:-} SENATE_DIARIZE_HOME=${SENATE_DIARIZE_HOME:-}

# folders_problem [VAR[:any] ...]   (default: both folders, neither empty). VAR:any allows an empty
# folder (a new helper's audio folder). Prints why and returns 1, or prints nothing.
folders_problem() {
  local v p arg
  local -a any
  (( $# )) || set -- SENATE_DIARIZE_HOME SENATE_AUDIO_ROOT
  for arg in "$@"; do
    v=${arg%%:*}
    p=${(P)v:-}
    if [[ -z $p ]]; then
      print -r -- "$v is not set: set it in the scheduled job (README, \"Running it every night\"); there is no default folder"
      return 1
    fi
    if [[ ! -d $p ]]; then
      print -r -- "$v=$p is missing (not mounted, or the job names the wrong folder)"
      return 1
    fi
    any=( "$p"/*(DN[1]) )
    if [[ $arg != *:any ]] && (( ! ${#any} )); then
      print -r -- "$v=$p is empty (a disk that is not mounted, or the wrong folder)"
      return 1
    fi
  done
  return 0
}
