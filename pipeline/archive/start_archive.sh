#!/bin/zsh
# Scheduler entry point (launchd, cron). Starts run_archive.sh unless one is already running.
# Saves to NAS_ROOT when this process can write there; otherwise to HOLD_ROOT, a local folder,
# skipping clips the ledger says are already saved. Copy HOLD_ROOT into NAS_ROOT later
# (see README). Why: on macOS a launchd job may be refused a network share until the user
# allows it under Privacy & Security, and the refusal shows up as a hang, not an error.
#   NAS_ROOT, HOLD_ROOT  required; PROBE_WAIT seconds for the check (default 90)
set -u
: ${NAS_ROOT:?set NAS_ROOT} ${HOLD_ROOT:?set HOLD_ROOT}
STATE=${STATE_DIR:-$HOME/.granicus-archive}
mkdir -p "$STATE"
# One at a time. Anchored so a shell or editor that merely mentions the scripts doesn't count.
pgrep -f '^/bin/zsh [^ ]*(start|run)_archive\.sh$' | grep -qvx "$$" && exit 0
CMD=${ARCHIVE_CMD:-uv run -q --python 3.12 granicus_archive.py}
# Asks the archive program itself, started the way run_archive.sh starts it, to list and write in
# NAS_ROOT. A check from this shell is not enough: macOS allows network drives per program, so the
# shell can get in while the program hangs. The program gives up by itself after 60 seconds;
# PROBE_WAIT covers a start-up that hangs before that.
can_write() {
  ARCHIVE_ROOT=$NAS_ROOT ${=CMD} --probe >/dev/null 2>&1 &
  local pid=$! i
  for (( i = 0; i < ${PROBE_WAIT:-90}; i++ )); do
    kill -0 $pid 2>/dev/null || { wait $pid; return $?; }
    sleep 1
  done
  kill -0 $pid 2>/dev/null || { wait $pid; return $?; }  # it may have answered in the last second
  kill -STOP $pid 2>/dev/null  # so it cannot carry on when its child is killed
  pkill -KILL -P $pid 2>/dev/null
  kill -9 $pid 2>/dev/null
  return 1
}
cd "${0:A:h}"
if can_write; then
  echo "$(date '+%F %T') scheduler: saving to the main archive" >> $STATE/archive.log
  ARCHIVE_ROOT=$NAS_ROOT exec /bin/zsh ./run_archive.sh
fi
mkdir -p "$HOLD_ROOT"
echo "$(date '+%F %T') scheduler: main archive not writable, saving to holding folder $HOLD_ROOT" >> $STATE/archive.log
# Only ledger lines for NAS_ROOT count as saved; a clip held earlier but never merged is fetched again.
ARCHIVE_ROOT=$HOLD_ROOT LEDGER_SKIP=1 LEDGER_ROOT=$NAS_ROOT exec /bin/zsh ./run_archive.sh
