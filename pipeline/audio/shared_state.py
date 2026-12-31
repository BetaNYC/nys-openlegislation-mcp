"""One "finished" list and one "working on it" list for every machine running run_all.py.

Why: each machine used to know only its own out/ folder. On 2026-12-21 one machine re-transcribed
about 61 videos the other had already finished. Now both share a folder (SHARED, on the NAS):

  <SHARED>/done/<id>     a video that is finished, on any machine (an empty file)
  <SHARED>/claims/<id>/<machine>@<time>   a video some machine is working on now. The folder is made
                         with mkdir, which is atomic, so two machines can never both claim the same
                         video; the file inside says whose claim it is, so a machine that restarts
                         can pick its own video back up (which renews it). Older versions wrote the
                         file without "@<time>"; it counts the same.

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
        # The owner is the newest file in claims/<id>. Renewing or taking over renames exactly the file
        # that was read, to a name with a new time in it: a rename works once, so when two machines go
        # for one old claim, or its owner comes back at that moment, only one of them gets it.
        # A folder with no owner yet (just made, or left empty by a machine that stopped there) has no
        # file to rename. There the shell's own exclusive create decides (set -C, noclobber): .start<n>, n
        # counting those already there. It is never removed, so of the machines that saw the same empty
        # folder only one can make it. mkdir alone is not enough: some systems' mkdir says yes twice when
        # two run at the same instant.
        # Any other owner's file is put aside (.was-<name>): an older version looks only for its own.
        d, me = shlex.quote("./" + vid), shlex.quote(self.me)   # "./": an id can start with "-"
        done = "" if repair else f"if [ -e ../done/{shlex.quote(vid)} ]; then echo done; exit; fi; "
        out = self._sh(
            f"cd {shlex.quote(self.path)}/claims || exit 1; me={me}; new=\"$me@$(date +%s).$$\"; {done}"
            f"start() {{ (set -C; : > {d}/.start$1) 2>/dev/null && : > {d}/\"$new\"; }}; "
            f"if mkdir {d} 2>/dev/null && start 0; then echo new; exit; fi; "
            f"[ -d {d} ] || exit 1; "
            f"all=$(ls -At {d}); cur=$(printf '%s\\n' \"$all\" | grep -v '^[.@]' | head -n 1); how=busy; "
            f"case \"$cur\" in \"$me\"|\"$me\"@*) how=mine;; "
            f"*) [ -z \"$(find {d} -maxdepth 0 -mmin +{CLAIM_HOURS * 60})\" ] || how=stale;; esac; "
            f"if [ $how = busy ]; then echo busy; "
            f"elif if [ -z \"$cur\" ]; then start $(printf '%s\\n' \"$all\" | grep -c '^\\.start'); "
            f"else mv {d}/\"$cur\" {d}/\"$new\"; fi 2>/dev/null; then echo $how; "
            f"for f in $(ls {d}); do [ \"$f\" = \"$new\" ] || [ ! -f {d}/\"$f\" ] || mv {d}/\"$f\" {d}/.was-\"$f\"; done; "
            f"else echo busy; fi")
        if out is None:
            return True
        out = out.strip()
        if out == "done":
            self.mark_done(vid)
        if out == "stale":
            self.log(f"claim on {vid} was older than {CLAIM_HOURS} h; taking it over")
        return out in ("new", "mine", "stale")
