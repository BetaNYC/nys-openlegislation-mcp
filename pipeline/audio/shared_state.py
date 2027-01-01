"""One "finished" list and one "working on it" list for every machine running run_all.py.

Why: each machine used to know only its own out/ folder. On 2026-12-21 one machine re-transcribed
about 61 videos the other had already finished. Now both share a folder (SHARED, on the NAS):

  <SHARED>/done/<id>     a video that is finished, on any machine (an empty file)
  <SHARED>/claims/<id>/own.<n>   a video some machine is working on now. The file with the highest
                         number names that machine. Only one machine can create a given number, so two
                         can never both claim the same video, and one that restarts can pick its own
                         video back up (which renews it). Every machine must run this same version:
                         stop every worker, then update them all together.
                         Not solved: a machine that stalls on one video for over CLAIM_HOURS and then
                         wakes up can still deliver it after another machine took it over. That must be
                         solved before a second machine is used.

SHARED is "host:/path" (reached over ssh) or a plain local path. Each machine keeps a copy of the
done list in out/done/ and swaps it with the shared one (new entries only, both ways), so a
machine that cannot reach the share still knows everything it knew before, and keeps working.

A claim older than CLAIM_HOURS is treated as abandoned (a machine that crashed or was turned off)
and can be taken over; the old owner then no longer has it. Nothing here deletes anything.
"""
from __future__ import annotations

import os
import shlex
import socket
import subprocess

CLAIM_HOURS = 24


class Shared:
    def __init__(self, shared: str, done_dir: str, log=print, me: str = ""):
        self.shared = shared.rstrip("/")
        self.me = me or socket.gethostname().split(".")[0] or "machine"   # whose claim it is
        self.done_dir = done_dir
        self.log = log
        self.reachable = True
        self.unnamed = set()      # ids whose newest claim file, not yet old, names no machine
        os.makedirs(done_dir, exist_ok=True)
        if ":" in self.shared and not self.shared.startswith("/"):
            self.host, self.path = self.shared.split(":", 1)
        else:
            self.host, self.path = "", self.shared

    # --- plumbing ---------------------------------------------------------------------------
    def _sh(self, script: str, stdin: str = ""):
        """Run a shell script where the shared folder lives. Returns stdout, or None on failure."""
        cmd = (["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", self.host, script]
               if self.host else ["sh", "-c", script])
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=60, input=stdin)
        except subprocess.TimeoutExpired:
            return self._down("timed out")
        if r.returncode:
            return self._down(r.stderr.strip()[-200:])
        self._up()
        return r.stdout

    def _down(self, why):
        if self.reachable:
            self.log(f"shared list unreachable ({why}); using this machine's list until it is back")
        self.reachable = False
        return None

    def _up(self):
        if not self.reachable:
            self.log("shared list reachable again")
        self.reachable = True

    # --- the done list ----------------------------------------------------------------------
    def is_done(self, vid: str) -> bool:
        return os.path.exists(os.path.join(self.done_dir, vid))

    def mark_done(self, vid: str):
        open(os.path.join(self.done_dir, vid), "a").close()

    def sync(self):
        """Swap done lists with the shared folder: new entries only, both ways."""
        if not self.shared:
            return
        # plain ssh and sh, no rsync: a NAS's rsync may refuse connections (found 2026-12-21)
        p = shlex.quote(self.path)
        out = self._sh(f"mkdir -p {p}/done {p}/claims && ls -A {p}/done")
        if out is None:
            return
        remote = set(out.split("\n")) - {""}
        local = set(os.listdir(self.done_dir))
        for vid in remote - local:
            self.mark_done(vid)
        new = sorted(local - remote)
        if new:
            self._sh(f'cd {p}/done && while IFS= read -r f; do : > "./$f"; done', "\n".join(new) + "\n")

    # --- claims -----------------------------------------------------------------------------
    def claim(self, vid: str, repair: bool = False) -> bool:
        """True if this machine may work on vid now. Unreachable share: True (work goes on).
        repair: vid is marked done but its outputs are not whole, so the done mark does not refuse it."""
        if not self.shared:
            return True
        # claims/<id>/own.1, own.2, ... each name a machine; the highest one is the owner. Taking a claim
        # (new, renewed or over 24 h old) means creating the next number, with the shell's exclusive create
        # (set -C). The files are never changed or removed, so whatever a machine saw stays true, and of
        # all that saw the same owner only one can make the next number, however long any of them paused.
        # What an older version left has no number: its own single file is taken back up, else it counts
        # as someone's claim until the folder is over 24 h old.
        d, me = shlex.quote("./" + vid), shlex.quote(self.me)   # "./": an id can start with "-"
        done = "" if repair else f"if [ -e ../done/{shlex.quote(vid)} ]; then echo done; exit; fi; "
        out = self._sh(
            f"cd {shlex.quote(self.path)}/claims || exit 1; {done}mkdir -p {d} || exit 1; "
            f"all=$(ls {d}); n=$(printf '%s\\n' \"$all\" | sed -n 's/^own\\.//p' | sort -n | tail -n 1); "
            f"if [ -n \"$n\" ]; then seen={d}/own.$n; who=$(cat \"$seen\"); else seen={d}; who=$all; fi; "
            f"if [ -z \"$all\" ]; then how=new; elif [ \"$who\" = {me} ]; then how=mine; "
            f"elif [ -n \"$(find \"$seen\" -maxdepth 0 -mmin +{CLAIM_HOURS * 60})\" ]; then how=stale; "
            f"elif [ -n \"$n\" ] && [ -z \"$who\" ]; then echo unnamed; exit; else echo busy; exit; fi; "
            f"next={d}/own.$((${{n:-0}} + 1)); "
            f"if (set -C; printf '%s\\n' {me} > \"$next\") 2>/dev/null; then echo $how; "
            f"elif [ -e \"$next\" ]; then echo busy; else exit 1; fi")
        if out is None:
            return True
        out = out.strip()
        (self.unnamed.add if out == "unnamed" else self.unnamed.discard)(vid)
        if out == "done":
            self.mark_done(vid)
        if out == "stale":
            self.log(f"claim on {vid} was older than {CLAIM_HOURS} h; taking it over")
        return out in ("new", "mine", "stale")
