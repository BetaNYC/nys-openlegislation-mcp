"""Scheduler rehearsal (#191): run the real nightly wrapper end to end in a scratch folder.

  python3 pipeline/audio/rehearse.py            all scenarios, PASS/FAIL per check, exit 1 on any FAIL
  python3 pipeline/audio/rehearse.py --keep     keep the scratch folders and print where they are

What runs for real: nightly.sh, discover.py, download.py, download_retry_v2.sh, run_all.py,
youtube_lock.py, dictionary_pr.sh, titles.py, datakey.py, assembly.py, shared_state.py,
export_transcripts.py, pipeline/common/session_clock.py and revision_check.py, copied
into a scratch "home" the way they are copied onto a machine. What is stubbed: yt-dlp, rsync, git,
gh, ssh and curl (testkit.py's recording stubs), and the heavy model steps (asr.py,
embed_sentences.py, name.py, verify_guests.py, dictionary_candidates.py, export_dictionary.py),
which write small files of the right names. Each nightly run is sandboxed (testkit.sandboxed): it
cannot write outside the scratch folder or use the network, and this process runs under the
testkit guard. The clock is frozen at a New York time.

Scenarios:
  first_night      Jan 6, 2027, 9 pm: a Dec 31 video, a Jan 6 hearing with a two-digit year, the Jan 6
                   floor session, an undated video and a December video still queued from 2026
  second_run       the same night again: no new list entries, no new downloads, no duplicate ids
  listing_timeout  the channel listing times out: nightly exits non-zero, queued videos still download
  bot_check        YouTube asks for a bot check while listing: no downloads tonight
  two_at_once      two nightly runs start together: one downloader and one batch, each video once
  export_import    the night's finished videos go through export_transcripts.py into a generation
                   folder, the Node importer puts it in a scratch database (twice: the second is a
                   no-op), and the built MCP's machine-transcript query for find_video_by_date
                   (dist/machineTranscripts.js machineTranscriptsOn) answers for that day with a
                   "machine transcript" item. The query is asked of the built module, not over the
                   MCP protocol: the full find_video_by_date also asks the live API, which only the
                   Node rehearsal (scripts/rehearse-local-mcp.js) fakes. Needs node, better-sqlite3
                   and a built dist/ (npm ci && npm run build); without them the rehearsal FAILS
                   (ALLOW_MISSING_TOOLS=1 skips those checks and says so, for a laptop only).
"""
from __future__ import annotations

import json
import os
import shutil
import sqlite3
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, HERE)
from testkit import NO_SANDBOX, SANDBOXED, Scratch, npy

REAL = ["nightly.sh", "discover.py", "download.py", "download_retry_v2.sh", "run_all.py", "youtube_lock.py",
        "dictionary_pr.sh", "titles.py", "datakey.py", "assembly.py", "assembly_fetch.py", "shared_state.py", "export_transcripts.py",
        "folders.py", "folders.sh", "pieces.py"]
COMMON = ["session_clock.py", "revision_check.py"]   # pipeline/common, copied next to the scripts the same way

STEP = f"NPY = {npy()!r}\n" + r'''import hashlib, json, os, sys
step = os.path.basename(sys.argv[0])
args = [a for a in sys.argv[1:] if not a.startswith("--")]
vid = sys.argv[sys.argv.index("--") + 1] if "--" in sys.argv else (args[0] if args else "")
out = lambda ext: os.path.join("out", vid + ext)
sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
if step == "asr.py":
    os.makedirs("work", exist_ok=True)
    src, wav = sys.argv[sys.argv.index("--src") + 1], os.path.join("work", vid + ".wav")
    open(wav, "w").write("rehearsal stub")
    st, w = os.stat(src), os.stat(wav)
    source = {"source_sha256": sha(src), "source_bytes": st.st_size,
              "source_mtime_ns": st.st_mtime_ns}
    json.dump({**source, "wav": [w.st_size, w.st_mtime_ns]}, open(wav + ".json", "w"))
    if "--convert-only" in sys.argv:
        sys.exit()
    json.dump({**source, "id": vid, "model": "rehearsal-stub", "words": [{"s": 0.5, "e": 2.25, "w": "Fixture words.", "p": 1}]},
              open(out(".asr.json"), "w"))
elif step == "embed_sentences.py":
    open(out(".titanetsent.emb.npy"), "wb").write(NPY)
    # the shape embed_sentences.py writes: an object with one window per voiceprint
    json.dump({"id": vid, "emb": "titanetsent", "audio_min": 1.0, "seg_seconds": 0, "total_seconds": 1.0,
               "sherpa_speakers": None, "windows": [[0.0, 1.0, 0]],
               "npy_sha256": sha(out(".titanetsent.emb.npy")), "asr_sha256": sha(out(".asr.json"))}, open(out(".titanetsent.seg.json"), "w"))
elif step == "name.py":
    json.dump({"result": {}, "asr_sha256": sha(out(".asr.json")), "turns": [{"s": 0.5, "e": 2.25, "voice": 0, "name": None, "name_source": None,
                                        "text": "Fixture words."}]}, open(out(".named.thr0.6.json"), "w"))
elif step == "verify_guests.py":
    json.dump([], open(out(".guests.json"), "w"))
'''
STEPS = ["asr.py", "embed_sentences.py", "name.py", "verify_guests.py", "dictionary_candidates.py", "export_dictionary.py"]

LISTING = [
    ["janHear", "Joint Legislative Budget Hearing – 2027 Session 01/06/27"],
    ["janFloor", "Senate Session 01/06/2027"],
    ["undated1", "Senator remarks"],
    ["decLate", "Senate Session 12/31/2026"],
    ["known01", "Senate Session 12/15/2026"],
] + [[f"old{i:02d}", "Senate Session 12/01/2026"] for i in range(25)]


class Machine:
    """One scratch machine with the scripts installed."""

    def __init__(self, now="2027-01-06T21:00:00-05:00", clip=("2027-01-06", 9700)):
        self.s = Scratch(now=now)
        for f in REAL:
            shutil.copy(os.path.join(HERE, f), os.path.join(self.s.diar, f))
        for f in COMMON:
            shutil.copy(os.path.join(ROOT, "pipeline", "common", f), os.path.join(self.s.diar, f))
        for f in STEPS:
            open(os.path.join(self.s.diar, f), "w").write(STEP)
        open(os.path.join(self.s.diar, "senators.py"), "w").write('print("senators: 62 for session 2027")')     # the real one needs the network
        venv = os.path.join(self.s.diar, ".venv", "bin")
        os.makedirs(venv)
        os.symlink(sys.executable, os.path.join(venv, "python"))
        d26 = self.s.year_dir(2026)
        open(os.path.join(d26, "urls.txt"), "w").write(
            "https://www.youtube.com/watch?v=known01\nhttps://www.youtube.com/watch?v=decQueued\n")
        self.s.add_video(2026, "known01", "Senate Session 12/15/2026")     # its audio and done.txt line too
        self.archive = os.path.join(self.s.root, "archive")
        self.s.add_clip(self.archive, "sessions", *clip)
        for d, role in ((self.s.audio, "audio"), (self.s.diar, "pipeline"), (self.archive, "assembly")):
            with open(os.path.join(d, ".pipeline-folder"), "w") as f:     # what the install step writes
                f.write(role + "\n")
        self.s.scenario(listing=LISTING, titles={r[0]: r[1] for r in LISTING} | {"decQueued": "Senate Session 12/30/2026"})

    def env(self):
        return self.s.env(PIPELINE_PYTHON=os.path.join(self.s.diar, ".venv", "bin", "python"),
                          ASSEMBLY=self.archive, PAGE_SIZE="10", OVERLAP="3", MAX_ATTEMPTS="2")

    def nightly(self, wait=True):
        p = subprocess.Popen(self.s.sandboxed(["/bin/zsh", "-f", os.path.join(self.s.diar, "nightly.sh")]), env=self.env(),
                             cwd=self.s.root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return self.finish(p) if wait else p

    def finish(self, p, timeout=90):
        code = p.wait(timeout=timeout)
        return code

    def log(self):
        try:
            return open(os.path.join(self.s.diar, "nightly.log")).read()
        except FileNotFoundError:
            return ""

    def wait_children(self, runs=1, timeout=90):
        """Background steps log 'download: ...' and 'batch: ...' when they end."""
        end = time.time() + timeout
        while time.time() < end:
            lg = self.log()
            if lg.count("batch: ") >= runs and (lg.count("download: ") >= runs or "downloads skipped" in lg):
                time.sleep(0.2)
                return True
            time.sleep(0.2)
        return False

    def urls(self, year):
        try:
            return open(os.path.join(self.s.audio, str(year), "urls.txt")).read()
        except FileNotFoundError:
            return ""

    def downloads(self):
        return [c["argv"][-1].split("=")[-1] for c in self.s.calls("yt-dlp") if "--flat-playlist" not in c["argv"]]

    def out(self, name):
        return os.path.join(self.s.diar, "out", name)

    def meta(self, vid):
        try:
            return json.load(open(self.out(f"{vid}.meta.json")))
        except (OSError, ValueError):
            return {}


class Report:
    def __init__(self):
        self.rows = []

    def check(self, scenario, name, ok, detail=""):
        self.rows.append((scenario, name, bool(ok), detail))
        print(f"{'PASS' if ok else 'FAIL'} {scenario}: {name}{'' if ok or not detail else ' — ' + detail}", flush=True)

    @property
    def failed(self):
        return [r for r in self.rows if not r[2]]


def first_night(r: Report, keep=False):
    m = Machine()
    code = m.nightly()
    done = m.wait_children()
    lg = m.log()
    r.check("first_night", "nightly exit 0", code == 0, f"exit {code}\n{lg}")
    r.check("first_night", "background steps ended and logged", done, lg)
    r.check("first_night", "the downloader and the batch both finished clean",
            "download: finished" in lg and "batch: finished" in lg, lg)
    r.check("first_night", "Dec 31 video filed under 2026", "decLate" in m.urls(2026))
    r.check("first_night", "two-digit-year hearing filed under 2027", "janHear" in m.urls(2027))
    r.check("first_night", "undated video kept", "undated1" in m.urls(2027))
    got = m.downloads()
    r.check("first_night", "prior December queue drained", "decQueued" in got, str(got))
    r.check("first_night", "each video downloaded once", len(got) == len(set(got)), str(got))
    for vid in ("janFloor", "janHear", "decLate", "decQueued", "asm-9700"):
        meta = m.meta(vid)
        r.check("first_night", f"{vid} finished with metadata and manifest",
                bool(meta) and os.path.exists(m.out(f"{vid}.manifest.json"))
                and os.path.exists(os.path.join(m.out("done"), vid)), json.dumps(meta))
    r.check("first_night", "Dec 31 video is session year 2025", m.meta("decLate").get("session_year") == 2025)
    r.check("first_night", "Jan 6 hearing is a joint hearing, session year 2027",
            (m.meta("janHear").get("chamber"), m.meta("janHear").get("kind"), m.meta("janHear").get("session_year"))
            == ("joint", "hearing", 2027), json.dumps(m.meta("janHear")))
    r.check("first_night", "the night log names the revision it runs (UNCHECKED: no revision record in scratch)",
            "revision: nightly runs UNCHECKED" in lg, lg)
    r.check("first_night", "unresolved line logged", "unresolved:" in open(os.path.join(m.s.diar, "run_all.log")).read())
    r.check("first_night", "dictionary step ran against stubs", any(c["tool"] == "gh" for c in m.s.calls()))
    try:
        m.s.check_calls()
        r.check("first_night", "no stub got a path outside scratch", True)
    except AssertionError as e:
        r.check("first_night", "no stub got a path outside scratch", False, str(e))
    return m


def second_run(r: Report, m: Machine):
    before_dl = len(m.downloads())
    before_urls = m.urls(2026) + m.urls(2027)
    code = m.nightly()
    m.wait_children(runs=2)
    r.check("second_run", "nightly exit 0", code == 0, m.log())
    r.check("second_run", "the downloader and the batch both finished clean",
            m.log().count("download: finished") == 2 and m.log().count("batch: finished") == 2, m.log())
    r.check("second_run", "no new list entries", m.urls(2026) + m.urls(2027) == before_urls)
    r.check("second_run", "no new downloads", len(m.downloads()) == before_dl, str(m.downloads()))
    allurls = (m.urls(2026) + m.urls(2027)).split()
    r.check("second_run", "no duplicate ids", len(allurls) == len(set(allurls)))


def listing_timeout(r: Report):
    m = Machine()
    m.s.scenario(listing_fail="timeout")
    code = m.nightly()
    m.wait_children()
    lg = m.log()
    r.check("listing_timeout", "nightly exits non-zero", code != 0, f"exit {code}")
    r.check("listing_timeout", "log says FAIL", "discovery: FAIL" in lg, lg)
    r.check("listing_timeout", "queued video still downloaded", "decQueued" in m.downloads(), str(m.downloads()))
    m.s.close()


def bot_check(r: Report):
    m = Machine()
    m.s.scenario(listing_fail="bot")
    code = m.nightly()
    m.wait_children()
    r.check("bot_check", "nightly exits 3", code == 3, f"exit {code}")
    r.check("bot_check", "no downloads tonight", m.downloads() == [], str(m.downloads()))
    m.s.close()


def two_at_once(r: Report):
    m = Machine()
    a, b = m.nightly(wait=False), m.nightly(wait=False)
    codes = sorted([m.finish(a), m.finish(b)])
    done = m.wait_children(runs=codes.count(0))    # a run that exits 0 started both steps, even if they only say "busy"
    lg = m.log()
    got = m.downloads()
    # the first listing page also holds five older videos past the known one: new to us, so kept
    want = {"janHear", "janFloor", "undated1", "decLate", "decQueued"} | {f"old{i:02d}" for i in range(5)}
    r.check("two_at_once", "one run worked, the other stopped or skipped", codes[0] == 0 and codes[1] in (0, 10), str(codes))
    r.check("two_at_once", "background steps ended and logged", done, lg)
    r.check("two_at_once", "every video downloaded exactly once", sorted(got) == sorted(want), str(got))
    r.check("two_at_once", "the second run says what it skipped", "not started" in lg or "this one stops" in lg, lg)
    runs = [json.loads(l)["id"] for l in open(m.out("runs.jsonl"))]
    r.check("two_at_once", "every video transcribed exactly once", sorted(runs) == sorted(want | {"asm-9700", "known01"}), str(runs))
    m.s.close()


EXPORT_LISTING = [
    ["rhJanFloor1", "Senate Session 01/06/2027"],
    ["rhJanHear01", "Joint Legislative Budget Hearing – 2027 Session 01/06/27"],
    ["known01", "Senate Session 12/15/2026"],
] + [[f"old{i:02d}", "Senate Session 12/01/2026"] for i in range(25)]

ASK_DAY = r'''
const [dist, day, chamber] = process.argv.slice(1);
const m = await import(dist + "/machineTranscripts.js");
console.log(JSON.stringify(await m.machineTranscriptsOn(day, chamber || undefined)));
'''


def node_ready():
    node = shutil.which("node")
    ok = node and os.path.isdir(os.path.join(ROOT, "node_modules", "better-sqlite3")) and \
        os.path.exists(os.path.join(ROOT, "dist", "machineTranscripts.js"))
    return node if ok else None


def export_import(r: Report):
    m = Machine()
    m.s.scenario(listing=EXPORT_LISTING, titles={x[0]: x[1] for x in EXPORT_LISTING} | {"decQueued": "Senate Session 12/30/2026"})
    code = m.nightly()
    m.wait_children()
    r.check("export_import", "nightly exit 0", code == 0, m.log())
    exports = os.path.join(m.s.root, "exports")

    def export():
        p = subprocess.run(m.s.sandboxed([sys.executable, os.path.join(m.s.diar, "export_transcripts.py"), "--out", exports]),
                           env=m.env(), cwd=m.s.root, capture_output=True, text=True, timeout=60)
        return p.returncode, p.stdout + p.stderr

    code, text = export()
    r.check("export_import", "export runs (exit 1: some finished videos are unexportable, listed)", code in (0, 1), text)
    try:
        with open(os.path.join(exports, "LATEST")) as f:
            gen = os.path.join(exports, f.read().strip())
        with open(os.path.join(gen, "manifest.json")) as f:
            names = sorted(x["name"] for x in json.load(f)["files"])
        with open(os.path.join(exports, "unexportable.json")) as f:
            unexp = {u["id"]: u["reason"] for u in json.load(f)["unexportable"]}
    except (OSError, ValueError, KeyError) as e:
        r.check("export_import", "a generation folder with its manifest", False, f"{e}\n{text}")
        m.s.close()
        return
    want = ["granicus_9700.machine-transcript.json", "yt_rhJanFloor1.machine-transcript.json", "yt_rhJanHear01.machine-transcript.json"]
    r.check("export_import", "the Jan 6 floor day, the joint hearing and the Assembly clip are exported", names == want, str(names))
    r.check("export_import", "a video whose id is not a YouTube id is listed, never exported",
            "source id" in unexp.get("decQueued", ""), json.dumps(unexp))
    code2, text2 = export()
    r.check("export_import", "a second export makes no new generation", code2 in (0, 1) and "nothing new" in text2, text2)

    node = node_ready()
    if not node:
        if os.environ.get("ALLOW_MISSING_TOOLS") == "1":
            print("NOTE export_import: node, better-sqlite3 or dist/ missing; import and MCP checks skipped (ALLOW_MISSING_TOOLS=1)")
        else:
            r.check("export_import", "node, better-sqlite3 and a built dist/ are here for the import and MCP checks", False,
                    "run npm ci && npm run build (or set ALLOW_MISSING_TOOLS=1 to skip them on a laptop)")
        m.s.close()
        return
    db = os.path.join(m.s.root, "scratch-corpus.db")
    sqlite3.connect(db).close()
    nenv = {"PATH": f"{os.path.dirname(node)}:/usr/bin:/bin", "HOME": m.s.home, "TZ": "America/New_York"}

    def node_run(argv):
        p = subprocess.run(m.s.sandboxed([node, *argv]), env=nenv, cwd=ROOT, capture_output=True, text=True, timeout=120)
        return p.returncode, p.stdout + p.stderr

    imp = [os.path.join(ROOT, "scripts", "import-machine-transcripts.js"), f"--db={db}", f"--dir={gen}", "--now=2027-01-07T04:30:00-05:00"]
    c1, t1 = node_run(imp)
    r.check("export_import", "the Node importer takes the whole generation", c1 == 0 and "imported 3, unchanged 0, rejected 0" in t1, t1)
    c2, t2 = node_run(imp)
    r.check("export_import", "a repeat import is a no-op", c2 == 0 and "imported 0, unchanged 3, rejected 0" in t2, t2)
    nenv["NYS_CORPUS_DB"] = db
    asks = {}
    for chamber in ("", "senate", "assembly"):
        c, t = node_run(["--input-type=module", "-e", ASK_DAY, os.path.join(ROOT, "dist"), "2027-01-06", chamber])
        try:
            asks[chamber] = json.loads(t.strip().splitlines()[-1]) if c == 0 else None
        except (ValueError, IndexError):
            asks[chamber] = None
        if asks[chamber] is None:
            r.check("export_import", f"the built MCP answers for 2027-01-06 {chamber or 'all'}", False, t)
    ids = lambda items: sorted(i["recording"]["source_id"] for i in items or [])  # noqa: E731
    day = asks.get("") or []
    r.check("export_import", "find_video_by_date 2027-01-06: three machine-transcript items, each labeled",
            ids(day) == ["granicus:9700", "yt:rhJanFloor1", "yt:rhJanHear01"] and all(i["label"] == "machine transcript" for i in day),
            json.dumps(day)[:600])
    floor = next((i for i in day if i["recording"]["source_id"] == "yt:rhJanFloor1"), {})
    r.check("export_import", "the Senate floor item opens YouTube at the second speech starts",
            floor.get("opens_at", {}).get("url") == "https://www.youtube.com/watch?v=rhJanFloor1&t=0", json.dumps(floor)[:400])
    r.check("export_import", "the joint hearing is found from the Senate side",
            ids(asks.get("senate")) == ["yt:rhJanFloor1", "yt:rhJanHear01"], json.dumps(asks.get("senate"))[:400])
    asm = (asks.get("assembly") or [{}])
    r.check("export_import", "the Assembly clip gives the Granicus clip and says it cannot open at a second",
            ids(asks.get("assembly")) == ["granicus:9700", "yt:rhJanHear01"]
            and any(i["recording"]["url"] == "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=6&clip_id=9700"
                    and i.get("opens_at", {}).get("opens_at_second") is False for i in asm), json.dumps(asm)[:400])
    m.s.close()


def main(argv=None) -> int:
    keep = "--keep" in (argv if argv is not None else sys.argv[1:])
    if not SANDBOXED:
        print(f"FAIL rehearsal not run: {NO_SANDBOX}")
        return 2
    r = Report()
    m = first_night(r)
    second_run(r, m)
    if keep:
        print(f"scratch kept: {m.s.root}")
    else:
        m.s.close()
    listing_timeout(r)
    bot_check(r)
    two_at_once(r)
    export_import(r)
    print(f"{len(r.rows) - len(r.failed)} passed, {len(r.failed)} failed")
    return 1 if r.failed else 0


if __name__ == "__main__":
    sys.exit(main())
