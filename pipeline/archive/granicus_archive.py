# /// script
# requires-python = ">=3.12,<3.14"
# dependencies = ["playwright==1.56.0"]
# ///
"""Archive the New York State Assembly's video library (Granicus) to a local or network folder.

Everything is fetched through a real Google Chrome window (Playwright, channel "chrome"), so the
site sees an ordinary browser. Media files are saved by Chrome's own download manager.

For each clip it keeps, in one folder:
  player.html     the clip's player page as served
  index.json      timed index points (agenda items and speakers) from the player page
  captions.vtt    the Assembly's captions, when it has them (newest clips get them later)
  agenda.*        the agenda document, when the listing has one
  audio.mp3       the MP3 (MEDIA includes mp3)
  video.mp4       the MP4 (MEDIA includes mp4)
  media.json      source links, fetch times, sizes, durations, and what is still missing

Settings (environment):
  ARCHIVE_ROOT  where clip folders go (required), e.g. a mounted network share
  VIEWS         Granicus view ids to walk, default "6,8,7" (6 sessions, 8 hearings, 7 events)
  MEDIA         "mp3", "mp4" or "mp3,mp4" (default "mp3")
  LIMIT         stop after this many clips this run (default: no limit)
  STATE_DIR     Chrome profile, staging area, log, ledger and STOP file (default ~/.granicus-archive)
  LEDGER_SKIP   "1": skip clips the ledger already lists, without looking in ARCHIVE_ROOT
  MIN_FREE_GB   stop (exit 4) when ARCHIVE_ROOT has less free space than this (default 25)

Stop early: touch $STATE_DIR/STOP (finishes the current clip). A 429, a 403 on a page, or a 403
on 3 media files in a row stops the run at once with exit code 3 (one 403 on a media file is a
missing file: it is noted in media.json under "missing" and the run goes on), so a scheduler
can wait before trying again.
"""
import asyncio, base64, hashlib, html as H, json, os, random, re, shutil, subprocess, sys, threading, time
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import caption_file
from session_key import data_key

SITE = "https://nystateassembly.granicus.com"
KINDS = {"6": "sessions", "8": "hearings", "7": "events"}


def configure(env=None):
    """Read the settings from the environment (or a dict, for tests) into module globals."""
    global ROOT, VIEWS, MEDIA, LIMIT, STATE, STAGE, LOG, STOP, LEDGER, LEDGER_SKIP, LEDGER_ROOT
    global MIN_FREE_GB, STAGE_MIN_FREE_GB, WATCHDOG_SECS
    env = os.environ if env is None else env
    ROOT = Path(env["ARCHIVE_ROOT"]) if env.get("ARCHIVE_ROOT") else None
    VIEWS = [v.strip() for v in env.get("VIEWS", "6,8,7").split(",") if v.strip()]
    MEDIA = {m.strip() for m in env.get("MEDIA", "mp3").split(",") if m.strip()}
    LIMIT = int(env.get("LIMIT") or 0)
    STATE = Path(env.get("STATE_DIR") or "~/.granicus-archive").expanduser()
    STAGE, LOG, STOP = STATE / "staging", STATE / "archive.log", STATE / "STOP"
    # Ledger of saved clips, kept beside the log (not in ARCHIVE_ROOT), one JSON line per saved clip.
    # With LEDGER_SKIP=1 a clip the ledger already has is skipped without looking in ARCHIVE_ROOT,
    # so a run pointed at a holding folder does not fetch again what the main archive has.
    # Only lines whose root is LEDGER_ROOT (the main archive) count: a clip saved in a holding
    # folder, or anywhere else, is not taken as saved in the main archive.
    LEDGER, LEDGER_SKIP = STATE / "ledger.jsonl", env.get("LEDGER_SKIP") == "1"
    LEDGER_ROOT = env.get("LEDGER_ROOT") or None
    # Free-space floors: the destination (ARCHIVE_ROOT) and the local staging folder Chrome
    # downloads into. Each must keep this much free after the next file is written.
    MIN_FREE_GB = float(env.get("MIN_FREE_GB") or 25)
    # Seconds with no log line and no download progress before the run ends itself (exit 7).
    WATCHDOG_SECS = float(env.get("WATCHDOG_SECS") or 3600)
    STAGE_MIN_FREE_GB = float(env.get("STAGE_MIN_FREE_GB") or 10)


configure()


def same_root(a, b):
    return bool(a and b) and os.path.normpath(str(a)) == os.path.normpath(str(b))


def ledger_media():
    """{clip: media} saved in LEDGER_ROOT, by the ledger. Lines for any other root are ignored.
    Each line lists everything saved for the clip, so the latest line wins: seed_ledger.py
    writes a correcting line when a copy turns out to be missing."""
    got = {}
    if not LEDGER.exists() or not LEDGER_ROOT:
        return got
    for line in LEDGER.read_text().splitlines():
        try:
            r = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(r, dict) or "clip" not in r or not same_root(r.get("root"), LEDGER_ROOT):
            continue
        got[str(r["clip"])] = set(r.get("media", []))  # the latest line for a clip wins
    return got


def ledger_add(clip, files, root, folder):
    """One line per saved clip: the media saved, the root and the folder under it. Only media
    whose file is really in the folder at its recorded size are listed."""
    files = {m: info for m, info in files.items() if present(folder, info, m)}
    append_line(LEDGER, json.dumps({"clip": clip, "media": sorted(files), "root": str(root),
                                    "path": str(folder.relative_to(root)),
                                    "bytes": {m: files[m].get("bytes") for m in sorted(files)}, "at": now()}))


def append_line(path, line):
    """Append one line, first ending a cut-short last line (an interrupted write) so the new
    line is never glued onto it and lost."""
    with open(path, "ab+") as f:
        f.seek(0, os.SEEK_END)
        if f.tell():
            f.seek(-1, os.SEEK_END)
            if f.read(1) != b"\n":
                f.write(b"\n")
        f.write(line.encode() + b"\n")


def write_atomic(path, data):
    """Write text or bytes to a temporary sibling, then rename it into place, so an interrupted
    write never leaves a cut-short media.json (or page) behind."""
    tmp = path.with_name(f".{path.name}.partial")
    (tmp.write_bytes if isinstance(data, bytes) else tmp.write_text)(data)
    os.replace(tmp, path)


def device(path):
    """st_dev of path, or of its nearest existing parent."""
    p = Path(path)
    while not p.exists() and p != p.parent:
        p = p.parent
    return p.stat().st_dev


class Blocked(Exception):
    pass


class LowDisk(Exception):
    pass


class ListingError(Exception):
    """A listing that is empty, or much shorter than the last good one, for a view with clips."""


def free_bytes(path):
    """Free space on the disk that holds path. Asks df, because Python's statvfs on macOS
    keeps block counts in 32 bits: on an 11 TB SMB share it wraps around (8.6 TB free read as
    60 GB), which stopped the run with a false LOW DISK on 2026-12-21.
    A df that hangs (an unreachable share) reads as no free space, so the run stops instead of
    hanging in a second, unbounded call."""
    try:
        out = subprocess.run(["/bin/df", "-k", str(path)], capture_output=True, text=True,
                             timeout=30, check=True).stdout.splitlines()
        return int(out[-1].split()[3]) * 1024
    except subprocess.TimeoutExpired:
        return 0
    except (OSError, subprocess.CalledProcessError, ValueError, IndexError):
        if not Path("/bin/df").exists():
            return shutil.disk_usage(path).free
        return 0


# Bytes per listed hour, set high on purpose (measured: audio about 56 MB an hour, video about
# 500 MB an hour, from the library's listed hours and sizes).
BYTES_PER_HOUR = {"mp3": 120e6, "mp4": 1.2e9}
UNKNOWN_HOURS = 12  # a clip whose length the listing does not give is treated as this long


def listed_hours(duration):
    """'09h 10m' -> 9.17. None when the listing gives no length (or a zero one)."""
    parts = dict((u, int(n)) for n, u in re.findall(r"(\d+)\s*([hms])", duration or ""))
    hours = parts.get("h", 0) + parts.get("m", 0) / 60 + parts.get("s", 0) / 3600
    return hours if hours > 0 else None  # "00h 00m" is a listing without a length


def estimate_bytes(row, m):
    """A generous size for the next download of medium m ("mp3", "mp4"; anything else, such as
    the pages and agenda, 50 MB)."""
    if m not in BYTES_PER_HOUR:
        return int(50e6)
    hours = listed_hours(row.get("duration"))
    return int(BYTES_PER_HOUR[m] * (hours if hours is not None else UNKNOWN_HOURS))


def check_space(need, what):
    """Stop (LowDisk) unless the destination and the local staging folder can each take `need`
    more bytes and still keep their floor."""
    if device(ROOT) == device(STAGE):  # one disk: the file lands once (a rename), keep the higher floor
        check_room(ROOT, max(MIN_FREE_GB, STAGE_MIN_FREE_GB), need, f"{what}, up to {need / 1e9:.1f} GB",
                   "archive and staging")
        return
    for path, floor, label in ((ROOT, MIN_FREE_GB, "archive"), (STAGE, STAGE_MIN_FREE_GB, "staging")):
        check_room(path, floor, need, f"{what}, up to {need / 1e9:.1f} GB", label)


def room_short(remaining):
    """None when staging (and the archive, when on the same disk) can take `remaining` more bytes
    above their floors; otherwise why not. Used once a download announces its real size."""
    try:
        check_room(STAGE, max(STAGE_MIN_FREE_GB, MIN_FREE_GB) if device(ROOT) == device(STAGE) else STAGE_MIN_FREE_GB,
                   remaining, f"announced size {remaining / 1e9:.1f} GB", "staging")
    except LowDisk as e:
        return str(e)
    return None


def check_room(path, floor, need, what, label):
    free = free_bytes(path)
    if free - need < floor * 1e9:
        raise LowDisk(f"{label} {path}: {free / 1e9:.1f} GB free, the next file ({what}) "
                      f"would leave less than the {floor:g} GB floor")


class Gone(Exception):
    """A media file answered 403. Granicus's storage (Amazon S3) says 403 for a file that does
    not exist, so one 403 is a missing file; MAX_GONE in a row means we are being refused."""


MAX_GONE = 3
GONE_RUN = [0]


LEDGER_HAVE = {}


def clock():
    """The current time, aware. Tests replace this to freeze the clock."""
    return datetime.now(timezone.utc)


def now():
    return clock().astimezone(timezone.utc).isoformat(timespec="seconds")


HEARTBEAT = [time.monotonic()]


def beat():
    HEARTBEAT[0] = time.monotonic()


def watchdog(limit, on_stall=None):
    """Start a daemon thread that ends the process with exit 7 when nothing has happened (no
    log line, no download progress) for `limit` seconds: a call stuck on an unreachable share
    must not hold up the next scheduled run."""
    def run():
        while True:
            time.sleep(min(60, limit / 4))
            idle = time.monotonic() - HEARTBEAT[0]
            if idle > limit:
                (on_stall or stall)(idle)
                return

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t


def stall(idle):
    try:
        with LOG.open("a") as f:
            f.write(f"{clock().astimezone():%Y-%m-%d %H:%M:%S} STALLED: nothing happened for {idle:.0f} s "
                    f"(is the archive folder answering?). Stopping (exit 7).\n")
    finally:
        os._exit(7)


def log(msg):
    beat()
    line = f"{clock().astimezone():%Y-%m-%d %H:%M:%S} {msg}"
    print(line, flush=True)
    with LOG.open("a") as f:
        f.write(line + "\n")


def text(s):
    return H.unescape(re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", s))).strip()


def parse_listing(src):
    rows = []
    for tr in re.findall(r'<tr class="(?:odd|even)".*?</tr>', src, re.S):
        tds = re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)
        clip = re.search(r"clip_id=(\d+)", tr)
        if not clip or len(tds) < 3:
            continue
        mp3 = re.search(r'href="([^"]+\.mp3)"', tr)
        mp4 = re.search(r'href="([^"]+\.mp4)"', tr)
        rows.append(dict(clip=clip.group(1), name=text(tds[0]), date=text(tds[1]),
                         duration=text(tds[2]).replace("\xa0", " "),
                         agenda="AgendaViewer" in tr,
                         mp3=mp3 and mp3.group(1), mp4=mp4 and mp4.group(1)))
    return rows


def slug(s, n=60):
    s = re.sub(r"^\d{1,2}-\d{1,2}-\d{2,4}\s*", "", s)
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")[:n].rstrip("-")


def iso_date(d):
    try:
        return datetime.strptime(d, "%b %d, %Y").strftime("%Y-%m-%d")
    except ValueError:
        return "0000-00-00"


def sha256(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def probe_seconds(p):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(p)],
                       capture_output=True, text=True)
    try:
        return round(float(r.stdout.strip()), 1)
    except ValueError:
        return None


def place(src, dest, url, total, started):
    """Move a finished download from staging into the archive, after checking its size against
    what the server sent and that the archive has room for it above the floor."""
    size = src.stat().st_size
    if total and size != total:
        raise RuntimeError(f"size {size} != {total} for {url}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    same_disk = device(src) == device(dest.parent)
    if not same_disk:  # a copy to another disk needs room there; a rename needs none
        check_room(ROOT, MIN_FREE_GB, size, f"{dest.name} ({size / 1e9:.2f} GB staged)", "archive")
    secs = probe_seconds(src) if dest.suffix in (".mp3", ".mp4") else None
    digest = sha256(src)
    if same_disk:
        os.replace(src, dest)
    else:  # copy to a temporary sibling, check it, then rename: no cut-short file under the real name
        tmp = dest.with_name(f".{dest.name}.partial")
        shutil.copyfile(src, tmp)
        if tmp.stat().st_size != size:
            raise RuntimeError(f"copy of {dest.name} is {tmp.stat().st_size} bytes, expected {size}")
        os.replace(tmp, dest)
        src.unlink()  # the staged copy, now safely in the archive
    return {"url": url, "file": dest.name, "bytes": size, "sha256": digest, "seconds": secs,
            "fetched": now(), "download_seconds": round(time.time() - started, 1)}


class Chrome:
    """One Chrome window, two tabs: `web` for pages, `dl` for downloads."""

    async def start(self, p):
        STAGE.mkdir(parents=True, exist_ok=True)
        self.ctx = await p.chromium.launch_persistent_context(
            str(STATE / "chrome-profile"), channel="chrome", headless=False, accept_downloads=True,
            args=["--window-position=40,40", "--window-size=1000,700"])
        self.web = self.ctx.pages[0] if self.ctx.pages else await self.ctx.new_page()
        # The player page starts streaming video by itself; we never need that stream.
        await self.web.route(re.compile(r"archive-stream\.granicus\.com|\.m3u8|\.ts(\?|$)"), lambda r: r.abort())
        self.dl = await self.ctx.new_page()
        try:  # any same-site page will do for the download tab; a slow one must not stop the run
            await self.dl.goto(SITE + "/ViewPublisher.php?view_id=" + VIEWS[0], wait_until="domcontentloaded")
        except Exception as e:
            log(f"download tab: first page did not load ({' '.join(str(e).split())[:200]}); going on")
        self.cdp = await self.ctx.new_cdp_session(self.dl)
        await self.cdp.send("Browser.setDownloadBehavior",
                            {"behavior": "allowAndName", "downloadPath": str(STAGE), "eventsEnabled": True})
        await self.cdp.send("Fetch.enable", {"patterns": [
            {"urlPattern": "*", "requestStage": "Response"}]})
        self.cdp.on("Fetch.requestPaused", lambda ev: asyncio.ensure_future(self._paused(ev)))
        self.cdp.on("Browser.downloadWillBegin", self._begin)
        self.cdp.on("Browser.downloadProgress", self._progress)
        self.wait = None
        self.status = None

    async def _paused(self, ev):
        code = ev.get("responseStatusCode", 200)
        self.status = code
        hdrs = [h for h in ev.get("responseHeaders", []) if h["name"].lower() != "content-disposition"]
        if code in (200, 206):
            hdrs.append({"name": "Content-Disposition", "value": "attachment"})
        await self.cdp.send("Fetch.continueResponse",
                            {"requestId": ev["requestId"], "responseCode": code, "responseHeaders": hdrs})
        if code >= 400 and self.wait and not self.wait.done():
            self.wait.set_result({"state": "http", "code": code})

    def _begin(self, ev):
        self.guid = ev["guid"]
        self.suggested = ev.get("suggestedFilename") or ""

    def _progress(self, ev):
        if ev.get("guid") != self.guid:
            return  # a late event from an earlier download
        beat()
        if ev["state"] == "inProgress" and not self.size_checked and ev.get("totalBytes"):
            self.size_checked = True
            short = room_short(ev["totalBytes"] - ev.get("receivedBytes", 0))
            if short and self.wait and not self.wait.done():  # bigger than estimated: cancel, stop
                asyncio.ensure_future(self.cdp.send("Browser.cancelDownload", {"guid": self.guid}))
                self.wait.set_result({"state": "nospace", "why": short})
                return
        if ev["state"] in ("completed", "canceled") and self.wait and not self.wait.done():
            self.wait.set_result(ev)

    async def page(self, url):
        r = await self.web.goto(url, wait_until="domcontentloaded", timeout=120000)
        if r and r.status in (403, 429):
            raise Blocked(f"{r.status} on {url}")
        return await self.web.content()

    async def fetch_text(self, path):
        """Same-site fetch from inside the page (captions, agenda)."""
        return await self.web.evaluate("""async (p) => { const r = await fetch(p);
            const b = new Uint8Array(await r.arrayBuffer());
            let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
            return {status: r.status, type: r.headers.get('content-type') || '', url: r.url, b64: btoa(s)}; }""", path)

    async def download(self, url, dest, keep_ext=False):
        """Save `url` through Chrome's download manager. keep_ext: use the served file's extension."""
        self.wait = asyncio.get_running_loop().create_future()
        self.guid, self.status, self.suggested, self.size_checked = None, None, "", False
        t = time.time()
        try:
            await self.dl.goto(url, timeout=60000)
        except Exception:
            pass  # "Download is starting" is the normal outcome
        ev = await asyncio.wait_for(self.wait, 6 * 3600)
        if ev["state"] == "http":
            if ev["code"] == 429:
                raise Blocked(f"429 on {url}")
            if ev["code"] == 403:
                GONE_RUN[0] += 1
                if GONE_RUN[0] >= MAX_GONE:
                    raise Blocked(f"403 on {MAX_GONE} files in a row, last {url}")
                raise Gone(url)
            raise RuntimeError(f"HTTP {ev['code']} on {url}")
        if ev["state"] == "nospace":
            raise LowDisk(f"{url}: {ev['why']}")
        if ev["state"] != "completed":
            raise RuntimeError(f"download {ev['state']} for {url}")
        GONE_RUN[0] = 0
        src = STAGE / self.guid
        for _ in range(240):  # Chrome can report "completed" just before it renames the file
            if src.exists():
                break
            await asyncio.sleep(0.5)
        if keep_ext:
            dest = dest.with_suffix(Path(self.suggested).suffix.lower() or ".bin")
        return place(src, dest, url, ev.get("totalBytes"), t)

    async def close(self):
        await self.ctx.close()
        if getattr(self, "playwright", None):
            await self.playwright.stop()


def parse_player(src):
    cues = []
    m = re.search(r'(\[\{"time":\d+.*?\}\])', src)
    if m:
        try:
            cues = json.loads(m.group(1))
        except json.JSONDecodeError:
            cues = []
    titles = {i: text(t) for i, t in re.findall(r'data-id="(\d+)"[^>]*>(.*?)</', src, re.S)}
    for c in cues:
        c["title"] = titles.get(str(c.get("id")), "")
    stream = re.search(r'video_url="([^"]+)"', src)
    return cues, stream and stream.group(1)


def scan_clip_dirs():
    """{clip id: folder} for every clip folder already in ROOT (<kind>/<calendar year>/...-c<id>).
    A clip whose title changed keeps its folder: we look it up by id, not by name."""
    found = {}
    for d in sorted(ROOT.glob("*/[0-9][0-9][0-9][0-9]/*-c*")):
        m = re.search(r"-c(\d+)$", d.name)
        if m and d.is_dir():
            found.setdefault(m.group(1), d)
    return found


CLIP_DIRS = {}


def present(folder, info, m):
    """True when media.json lists medium m and its file is really in the folder at that size.
    A file removed or cut short is fetched again rather than taken as saved."""
    if not info:
        return False
    f = folder / (info.get("file") or ("audio.mp3" if m == "mp3" else "video.mp4"))
    try:
        return f.stat().st_size == info["bytes"] if info.get("bytes") is not None else f.is_file()
    except OSError:
        return False


NEW_YORK = ZoneInfo("America/New_York")
CAPTIONS_NEW_DAYS = 30  # captions usually arrive a few days after the clip
RECHECK_HOURS = 20  # wait after an error, or for a clip that new: about once a day
RECHECK_OLD_HOURS = 30 * 24  # wait for an older clip the site says has no captions
CAPTIONS_REFUSED = [0]  # 403s on captions in a row


def waited(since, hours):
    """True when `since` (a saved time) is at least that many hours ago. A missing or unusable
    time, or one in the future (a clock that was wrong), never holds up a check."""
    try:
        gone = (clock() - datetime.fromisoformat(since)).total_seconds() / 3600
    except (TypeError, ValueError):
        return True
    return gone < 0 or gone >= hours


def captions_due(meta, date):
    """True when it is time to ask again for captions the site did not have last time. Without
    this wait every run asks again for every clip that has none, and those never finish. The long
    wait needs the site's own answer that there are none. An error gets the short one, doubled for
    each error in a row (at most the long one), so clips that always fail, first in the list, can't
    use up every day's tries and keep the later ones from being asked for."""
    try:
        errors = min(max(int(meta.get("captions_errors") or 0), 0), 10)
    except (TypeError, ValueError):
        errors = 0
    hours = min(RECHECK_HOURS * 2 ** max(errors - 1, 0), RECHECK_OLD_HOURS)
    if meta.get("captions_answer") == "none":
        try:
            age = clock().astimezone(NEW_YORK).date() - datetime.strptime(date, "%Y-%m-%d").date()
            if age.days > CAPTIONS_NEW_DAYS:
                hours = RECHECK_OLD_HOURS
        except ValueError:
            pass  # no usable date: keep the short wait
    return waited(meta.get("captions_checked"), hours)


def suspended(what):
    """True for about a day after the site refused `what` ("captions" or "agendas"). The file is in
    STATE, so it holds across runs: they go on with audio and video instead of being stopped again."""
    try:
        return not waited((STATE / f"{what}-refused").read_text().strip(), RECHECK_HOURS)
    except OSError:
        return False


def suspend(what):
    write_atomic(STATE / f"{what}-refused", now())
    log(f"{what} refused; not asking for {what} again for about a day")


def captions_refused(why):
    suspend("captions")
    CAPTIONS_REFUSED[0] = 0
    raise Blocked(why)


def caption_error(meta, answer):
    """Note a failed try for captions, so the wait before the next one grows."""
    meta["captions_answer"], meta["captions_checked"] = answer, now()
    meta["captions_errors"] = int(meta.get("captions_errors") or 0) + 1


async def read_captions(ch, clip, folder, meta):
    """Ask for a clip's captions once and note the answer in meta (the caller saves it, also when
    this raises Blocked).
    For a clip without captions the site answers 200 with a WebVTT header and no lines; only
    that counts as "none"."""
    try:
        c = await ch.fetch_text(f"/videos/{clip}/captions.vtt")
        status, body = c["status"], base64.b64decode(c["b64"])
    except Exception as e:
        status, body, answer = None, b"", f"error: {' '.join(str(e).split())[:200]}"
    if status == 200 and caption_file.is_vtt(body):
        answer = "yes" if caption_file.has_cues(body) else "none"
    elif status:
        answer = f"error: HTTP {status}" + (", not a captions file" if status == 200 else "")
    saved = caption_file.state(folder)
    if saved == "unknown":  # never write over a file we could not look at
        answer = "error: the saved captions.vtt could not be read"
    if saved == "bad":  # an error message saved as captions
        os.replace(folder / "captions.vtt", folder / caption_file.BAD_NAME)
    if answer == "yes":
        write_atomic(folder / "captions.vtt", body)
    elif answer != "none":
        log(f"c{clip} captions not read ({answer}); asking again later")
    keep = saved == "ok" or (saved == "unknown" and meta.get("captions") == "yes")
    meta["captions"] = "yes" if answer == "yes" or keep else "pending"
    if answer in ("yes", "none"):
        meta["captions_answer"], meta["captions_checked"] = answer, now()
        meta.pop("captions_errors", None)
    else:
        caption_error(meta, answer)
    if status == 429:
        captions_refused(f"429 on captions of c{clip}")
    if status == 403:
        CAPTIONS_REFUSED[0] += 1
        if CAPTIONS_REFUSED[0] >= MAX_GONE:
            captions_refused(f"403 on captions of {MAX_GONE} clips in a row, last c{clip}")
    elif status:
        CAPTIONS_REFUSED[0] = 0


class AgendaFailed(Exception):
    """The clip's agenda was not saved; everything else was."""


async def archive_clip(ch, view, row):
    """Save one clip. Returns True when something was fetched, False when it was already done."""
    kind = KINDS.get(view, f"view{view}")
    want = {m for m in MEDIA if row.get(m)}
    if LEDGER_SKIP:  # holding folder: fetch only what the main archive does not have yet
        want -= LEDGER_HAVE.get(row["clip"], set())
        if not want:
            return False
    d = iso_date(row["date"])
    folder = CLIP_DIRS.get(row["clip"]) or ROOT / kind / d[:4] / f"{d}-{slug(row['name'])}-c{row['clip']}"
    mpath = folder / "media.json"
    meta = json.loads(mpath.read_text()) if mpath.exists() else {}
    if meta and str(meta.get("clip_id") or "") != row["clip"]:  # never mix two clips' files
        raise RuntimeError(f"{folder.name}: media.json says clip {meta.get('clip_id')}; left for a person to look at")
    have = {m for m in want if meta.get("missing", {}).get(m) or present(folder, meta.get("files", {}).get(m), m)}
    pages_done = meta.get("pages_fetched")
    ask = not suspended("captions")
    caps_pending = ask and ((meta.get("captions") == "pending" and captions_due(meta, d)) or (
        meta.get("captions") == "yes" and caption_file.state(folder) in ("missing", "bad")))  # fetch again
    agenda_due = row["agenda"] and not meta.get("agenda") and waited(meta.get("agenda_tried"), RECHECK_HOURS) and (
        not suspended("agendas"))
    if have == want and pages_done and not caps_pending and not agenda_due:
        return False
    check_space(estimate_bytes(row, "pages"), f"c{row['clip']} pages")
    new = not meta
    folder.mkdir(parents=True, exist_ok=True)
    CLIP_DIRS[row["clip"]] = folder
    meta.setdefault("chamber", "assembly")  # a joint hearing's "joint" survives later passes
    meta.update({"kind": kind, "view_id": view, "clip_id": row["clip"],
                 "name": row["name"], "date": d, "listed_duration": row["duration"],
                 "player_url": f"{SITE}/player/clip/{row['clip']}?view_id={view}",
                 "mp3_url": row.get("mp3"), "mp4_url": row.get("mp4")})
    if new or "session_year" in meta:  # new and already-keyed files; old ones get it from the index
        meta.update(data_key(view, row["name"], d, row["clip"]))  # a corrected listing date moves the key too
    meta.setdefault("files", {})
    lost = [m for m in sorted(want - have) if meta["files"].pop(m, None)]
    for m in lost:
        log(f"c{row['clip']} {m}: media.json lists it but the file is missing or short; fetching again")
    if lost:  # withdraw the ledger's claim now, in case the new fetch fails
        write_atomic(mpath, json.dumps(meta, indent=1))
        ledger_add(row["clip"], meta["files"], ROOT, folder)
    if not pages_done or caps_pending:
        try:
            src = await ch.page(meta["player_url"] + "&redirect=true")
        except Blocked as e:
            if pages_done:  # only here for captions: the try counts, so other clips get their turn
                caption_error(meta, f"error: {e}")
                write_atomic(mpath, json.dumps(meta, indent=1))
            raise
        write_atomic(folder / "player.html", src)
        cues, stream = parse_player(src)
        write_atomic(folder / "index.json", json.dumps(cues, indent=1))
        meta["index_points"], meta["stream_url"] = len(cues), stream
        if ask:
            try:
                await read_captions(ch, row["clip"], folder, meta)
            except Blocked:  # keep the page and the try, so this clip is not first in line again
                meta["pages_fetched"] = now()
                write_atomic(mpath, json.dumps(meta, indent=1))
                raise
        else:
            meta.setdefault("captions", "pending")  # no check time: due as soon as captions can be asked for
        meta["pages_fetched"] = now()
        write_atomic(mpath, json.dumps(meta, indent=1))
    agenda_error = None
    if agenda_due:  # after the pages are recorded, so a bad agenda costs neither them nor the media
        try:
            meta["agenda"] = await ch.download(f"{SITE}/AgendaViewer.php?view_id={view}&clip_id={row['clip']}",
                                               folder / "agenda", keep_ext=True)
        except LowDisk:
            raise
        except Blocked:  # note the try and leave agendas alone, so the next runs get to the media
            suspend("agendas")
            meta["agenda_tried"] = now()
            write_atomic(mpath, json.dumps(meta, indent=1))
            raise
        except Exception as e:
            agenda_error, meta["agenda_tried"] = f"{type(e).__name__} {e}", now()
        write_atomic(mpath, json.dumps(meta, indent=1))
    for m in sorted(want - have):
        check_space(estimate_bytes(row, m), f"c{row['clip']} {m}")
        try:
            info = await ch.download(row[m], folder / ("audio.mp3" if m == "mp3" else "video.mp4"))
        except Gone:
            meta.setdefault("missing", {})[m] = {"url": row[m], "status": 403, "checked": now()}
            write_atomic(mpath, json.dumps(meta, indent=1))
            log(f"missing c{row['clip']} {m}: the source file answers 403 (not on Granicus's storage)")
            continue
        meta["files"][m] = info
        write_atomic(mpath, json.dumps(meta, indent=1))
    ledger_add(row["clip"], meta["files"], ROOT, folder)
    log(f"ok c{row['clip']} {kind} {d} {row['name'][:60]} "
        f"[{','.join(sorted(meta['files']))}; captions {meta['captions']}; {meta.get('index_points', 0)} index pts]")
    if agenda_error:  # reported once the rest is saved; tried again in about a day
        raise AgendaFailed(f"agenda not saved: {agenda_error}")
    return True


SCAN_TIMEOUT = 300  # seconds for the first look at ARCHIVE_ROOT (exists, _index, clip folders)


def bounded(fn, timeout=None):
    """(True, fn()) or (False, None) when fn takes longer than the timeout. fn runs in a daemon
    thread, so a call stuck on an unreachable share cannot hold up the run."""
    box = {}

    def run():
        try:
            box["value"] = fn()
        except BaseException as e:  # passed back to the caller
            box["error"] = e

    t = threading.Thread(target=run, daemon=True)
    t.start()
    t.join(SCAN_TIMEOUT if timeout is None else timeout)
    if t.is_alive():
        return False, None
    if "error" in box:
        raise box["error"]
    return True, box["value"]


PROBE_TIMEOUT = 60  # seconds for --probe; start_archive.sh allows 90 for the whole command


def probe(timeout=None):
    """True when this process can list ARCHIVE_ROOT and its _index folder and write there.
    start_archive.sh asks before it picks a folder. It has to be asked of this program: macOS
    allows network drives per program, so the scheduler's shell may get in where we hang."""
    def look():
        if ROOT is None or not ROOT.is_dir():  # never create the root (it may be unmounted)
            return False
        names = os.listdir(ROOT)
        if "_index" in names:
            os.listdir(ROOT / "_index")
        (ROOT / ".write-probe").write_bytes(b"")
        return True

    try:
        ok, can = bounded(look, PROBE_TIMEOUT if timeout is None else timeout)
    except OSError:
        return False
    return bool(ok and can)


LISTING_MIN_RATIO = 0.5  # a listing under half as long as the last good one is taken as partial


def last_listing_count(view):
    """Row count of the newest good listing snapshot for a view, or None."""
    snaps = sorted(p for p in (ROOT / "_index").glob(f"view{view}-*.json") if not p.name.endswith(".rejected.json"))
    for p in reversed(snaps):
        try:
            return len(json.loads(p.read_text()))
        except (OSError, ValueError):
            continue
    return None


def check_listing(view, rows):
    """Raise ListingError for an empty listing of a view known to have clips (views 6, 8, 7, or
    any view with an earlier non-empty snapshot), or one far shorter than the last good one."""
    prev = last_listing_count(view)
    if not rows and (view in KINDS or prev):
        raise ListingError(f"EMPTY LISTING for view {view}, which is known to have clips "
                           f"(last good listing: {prev if prev is not None else 'none saved'})")
    if prev and len(rows) < prev * LISTING_MIN_RATIO:
        raise ListingError(f"PARTIAL LISTING for view {view}: {len(rows)} clips, last good listing had {prev}")


async def playwright_chrome():
    """The real browser: one Chrome window driven by Playwright."""
    from playwright.async_api import async_playwright
    p = await async_playwright().start()
    ch = Chrome()
    try:
        await ch.start(p)
    except BaseException:
        await p.stop()
        raise
    ch.playwright = p
    return ch


def report(counts, failed, why):
    """Log one line per view and write STATE/last-run.json (found / saved / skipped / failed)."""
    for view, c in counts.items():
        log(f"view {view}: found {c['listed']}, saved {c['saved']}, skipped {c['skipped']}, failed {c['failed']}")
    (STATE / "last-run.json").write_text(json.dumps(
        {"finished": now(), "result": why, "views": counts, "failed_clips": failed}, indent=1))


async def main(open_browser=None):
    """open_browser: async function returning an object with page/fetch_text/download/close
    (tests pass a stub; the default is the real Chrome).
    Exit codes: 0 done, 3 refused (try later), 4 low disk, 5 a listing failed, was empty or partial,
    6 some clips failed (the others were saved), 7 ARCHIVE_ROOT did not respond or the run stalled."""
    if ROOT is None:
        sys.exit("set ARCHIVE_ROOT")
    STATE.mkdir(parents=True, exist_ok=True)
    if WATCHDOG_SECS:
        beat()
        watchdog(WATCHDOG_SECS)
    ok, found = bounded(lambda: ROOT.is_dir() and ((ROOT / "_index").mkdir(exist_ok=True) or scan_clip_dirs()))
    if not ok:
        log(f"SHARE NOT RESPONDING: {ROOT} did not answer within {SCAN_TIMEOUT} s. Stopping.")
        return 7
    if found is False:  # never create the root: an unmounted share would fill the local disk
        sys.exit(f"ARCHIVE_ROOT {ROOT} does not exist (is the share mounted?)")
    LEDGER_HAVE.clear()
    LEDGER_HAVE.update(ledger_media())
    if LEDGER_SKIP and not LEDGER_ROOT:
        log("ledger: LEDGER_SKIP is set but LEDGER_ROOT is not, so no ledger line counts as saved")
    CLIP_DIRS.clear()
    CLIP_DIRS.update(found)
    log(f"start views={','.join(VIEWS)} media={','.join(sorted(MEDIA))} root={ROOT}")
    done, counts, failed, listing_bad = 0, {}, [], False
    rc, why = 0, "done"
    ch = await (open_browser or playwright_chrome)()
    try:
        for view in VIEWS:
            c = counts[view] = {"listed": 0, "saved": 0, "skipped": 0, "failed": 0}
            if STOP.exists():
                STOP.rename(STATE / f"STOP.used-{int(time.time())}")
                report(counts, failed, "stopped")
                log("stopped (STOP file)")
                return 5 if listing_bad else 6 if failed else 0
            check_space(estimate_bytes({}, "pages"), f"view {view} listing")
            try:
                src = await ch.page(f"{SITE}/ViewPublisher.php?view_id={view}")
            except Blocked:
                raise
            except Exception as e:  # a timeout on one listing must not hide the other views
                log(f"LISTING FAILED for view {view}: {' '.join(str(e).split())[:300]}. Skipping this view.")
                listing_bad = True
                continue
            rows = parse_listing(src)
            c["listed"] = len(rows)
            stamp = clock().astimezone().strftime("%Y-%m-%d")
            snap = ROOT / "_index" / f"view{view}-{KINDS.get(view, view)}-{stamp}.json"
            try:
                check_listing(view, rows)
            except ListingError as e:
                log(f"{e}. Skipping this view.")
                write_atomic(snap.with_suffix(".rejected.json"), json.dumps(rows, indent=1))
                listing_bad = True
                continue
            write_atomic(snap, json.dumps(rows, indent=1))
            log(f"view {view}: {len(rows)} clips listed")
            for row in rows:  # newest first, as listed
                if STOP.exists():
                    STOP.rename(STATE / f"STOP.used-{int(time.time())}")
                    report(counts, failed, "stopped")
                    log("stopped (STOP file)")  # the runner looks for this line, whatever the exit
                    return 5 if listing_bad else 6 if failed else 0
                try:
                    if await archive_clip(ch, view, row):
                        done += 1
                        c["saved"] += 1
                        await asyncio.sleep(random.uniform(3, 8))
                    else:
                        c["skipped"] += 1
                except (Blocked, LowDisk):
                    raise
                except Exception as e:
                    c["failed"] += 1
                    failed.append(row["clip"])
                    log(f"FAIL c{row['clip']} {row['name'][:60]}: {' '.join(str(e).split())[:300]}")
                    if isinstance(e, AgendaFailed):  # the rest was fetched: count it and pause as usual
                        done += 1
                        await asyncio.sleep(random.uniform(3, 8))
                if LIMIT and done >= LIMIT:
                    log(f"limit {LIMIT} reached")
                    break
            if LIMIT and done >= LIMIT:
                break
        if listing_bad:
            rc, why = 5, "a listing failed, was empty or partial"
        elif failed:
            rc, why = 6, f"{len(failed)} clips failed"
        log(f"all done ({done} clips this run)" if rc == 0 else f"finished with errors: {why} (exit {rc})")
    except Blocked as e:
        log(f"BLOCKED: {e}. Stopping; try again later.")
        rc, why = 3, "blocked"
    except LowDisk as e:
        log(f"LOW DISK: {e}. Stopping.")
        rc, why = 4, "low disk"
    finally:
        await ch.close()
    report(counts, failed, why)
    return rc

if __name__ == "__main__":
    if sys.argv[1:] == ["--probe"]:
        os._exit(0 if probe() else 1)  # no clean-up: a thread stuck on the share must not hold us
    sys.exit(asyncio.run(main()))
