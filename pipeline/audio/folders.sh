# Sourced by the shell scripts: the same two folders as folders.py.
#   SENATE_AUDIO_ROOT    downloaded audio, one folder per calendar year
#   SENATE_DIARIZE_HOME  the scripts, out/, work/ and logs
# There is no default (since 2026-12-22): set both in the scheduled job. Each script calls
# folders_problem first and stops, saying why, when a folder is unset, missing or not marked.
# The marker (maintainer decision, 2026-12-22): the install step writes .pipeline-folder into each
# folder holding its role, "audio" or "pipeline" (README). No marker = a disk that is not mounted or
# the wrong folder. A new, empty folder with its marker is fine. folders.py checks the same way.
export SENATE_AUDIO_ROOT=${SENATE_AUDIO_ROOT:-} SENATE_DIARIZE_HOME=${SENATE_DIARIZE_HOME:-}

# folders_problem [VAR ...]   (default: both folders). Prints why and returns 1, or prints nothing.
folders_problem() {
  local v p role got
  (( $# )) || set -- SENATE_DIARIZE_HOME SENATE_AUDIO_ROOT
  for v in "$@"; do
    p=${(P)v:-}
    case $v in SENATE_AUDIO_ROOT) role=audio ;; SENATE_DIARIZE_HOME) role=pipeline ;; *) role=$v ;; esac
    if [[ -z $p ]]; then
      print -r -- "$v is not set: set it in the scheduled job (README, \"Running it every night\"); there is no default folder"
      return 1
    fi
    if [[ ! -d $p ]]; then
      print -r -- "$v=$p is missing (not mounted, or the job names the wrong folder)"
      return 1
    fi
    if [[ ! -r $p/.pipeline-folder ]]; then
      print -r -- "$v=$p has no .pipeline-folder file (a disk that is not mounted, or the wrong folder; the install step writes it: echo $role > .pipeline-folder)"
      return 1
    fi
    got=$(<"$p/.pipeline-folder")
    got=${${got%%$'\n'*}//[[:space:]]/}
    if [[ $got != $role ]]; then
      print -r -- "$v=$p is marked '$got' in .pipeline-folder, not '$role' (the wrong folder)"
      return 1
    fi
  done
  return 0
}
