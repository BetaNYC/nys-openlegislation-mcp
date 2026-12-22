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
import asyncio, hashlib, html as H, json, os, random, re, shutil, subprocess, sys, time
from datetime import datetime, timezone
from pathlib import Path

SITE = "https://nystateassembly.granicus.com"
KINDS = {"6": "sessions", "8": "hearings", "7": "events"}


def configure(env=None):
    """Read the settings from the environment (or a dict, for tests) into module globals."""
    global ROOT, VIEWS, MEDIA, LIMIT, STATE, STAGE, LOG, STOP, LEDGER, LEDGER_SKIP, MIN_FREE_GB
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
    LEDGER, LEDGER_SKIP = STATE / "ledger.jsonl", env.get("LEDGER_SKIP") == "1"
    MIN_FREE_GB = float(env.get("MIN_FREE_GB") or 25)


configure()


def ledger_media():
    got = {}
    if LEDGER.exists():
        for line in LEDGER.read_text().splitlines():
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            got.setdefault(r["clip"], set()).update(r.get("media", []))
    return got


def ledger_add(clip, media, root):
    with LEDGER.open("a") as f:
        f.write(json.dumps({"clip": clip, "media": sorted(media), "root": str(root), "at": now()}) + "\n")


class Blocked(Exception):
    pass


class LowDisk(Exception):
    pass


def free_bytes(path):
    """Free space on the disk that holds path. Asks df, because Python's statvfs on macOS
    keeps block counts in 32 bits: on an 11 TB SMB share it wraps around (8.6 TB free read as
    60 GB), which stopped the run with a false LOW DISK on 2026-12-21."""
    try:
        out = subprocess.run(["/bin/df", "-k", str(path)], capture_output=True, text=True,
                             timeout=30, check=True).stdout.splitlines()
        return int(out[-1].split()[3]) * 1024
    except Exception:
        return shutil.disk_usage(path).free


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


def log(msg):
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
        await self.dl.goto(SITE + "/ViewPublisher.php?view_id=" + VIEWS[0], wait_until="domcontentloaded")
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
        self.guid, self.status, self.suggested = None, None, ""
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
        if ev["state"] != "completed":
            raise RuntimeError(f"download {ev['state']} for {url}")
        GONE_RUN[0] = 0
        src = STAGE / self.guid
        for _ in range(240):  # Chrome can report "completed" just before it renames the file
            if src.exists():
                break
            await asyncio.sleep(0.5)
        size = src.stat().st_size
        if ev.get("totalBytes") and size != ev["totalBytes"]:
            raise RuntimeError(f"size {size} != {ev['totalBytes']} for {url}")
        if keep_ext:
            ext = Path(self.suggested).suffix.lower() or ".bin"
            dest = dest.with_suffix(ext)
        secs = probe_seconds(src) if dest.suffix in (".mp3", ".mp4") else None
        digest = sha256(src)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dest))
        return {"url": url, "file": dest.name, "bytes": size, "sha256": digest, "seconds": secs,
                "fetched": now(), "download_seconds": round(time.time() - t, 1)}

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


async def archive_clip(ch, view, row):
    kind = KINDS.get(view, f"view{view}")
    want = {m for m in MEDIA if row.get(m)}
    if LEDGER_SKIP:  # holding folder: fetch only what the main archive does not have yet
        want -= LEDGER_HAVE.get(row["clip"], set())
        if not want:
            return False
    if free_bytes(ROOT) < MIN_FREE_GB * 1e9:
        raise LowDisk(f"under {MIN_FREE_GB:g} GB free on {ROOT}")
    d = iso_date(row["date"])
    folder = ROOT / kind / d[:4] / f"{d}-{slug(row['name'])}-c{row['clip']}"
    mpath = folder / "media.json"
    meta = json.loads(mpath.read_text()) if mpath.exists() else {}
    have = {m for m in want if meta.get("files", {}).get(m) or meta.get("missing", {}).get(m)}
    pages_done = meta.get("pages_fetched")
    caps_pending = meta.get("captions") == "pending"
    if have == want and pages_done and not caps_pending:
        return False
    folder.mkdir(parents=True, exist_ok=True)
    meta.update({"chamber": "assembly", "kind": kind, "view_id": view, "clip_id": row["clip"],
                 "name": row["name"], "date": d, "listed_duration": row["duration"],
                 "player_url": f"{SITE}/player/clip/{row['clip']}?view_id={view}",
                 "mp3_url": row.get("mp3"), "mp4_url": row.get("mp4")})
    meta.setdefault("files", {})
    if not pages_done or caps_pending:
        src = await ch.page(meta["player_url"] + "&redirect=true")
        (folder / "player.html").write_text(src)
        cues, stream = parse_player(src)
        (folder / "index.json").write_text(json.dumps(cues, indent=1))
        meta["index_points"], meta["stream_url"] = len(cues), stream
        import base64
        c = await ch.fetch_text(f"/videos/{row['clip']}/captions.vtt")
        body = base64.b64decode(c["b64"])
        if c["status"] == 200 and len(body) > 20:
            (folder / "captions.vtt").write_bytes(body)
            meta["captions"] = "yes"
        else:
            meta["captions"] = "pending"
            meta["captions_checked"] = now()
        if row["agenda"] and not meta.get("agenda"):
            meta["agenda"] = await ch.download(f"{SITE}/AgendaViewer.php?view_id={view}&clip_id={row['clip']}",
                                               folder / "agenda", keep_ext=True)
        meta["pages_fetched"] = now()
        mpath.write_text(json.dumps(meta, indent=1))
    for m in sorted(want - have):
        try:
            info = await ch.download(row[m], folder / ("audio.mp3" if m == "mp3" else "video.mp4"))
        except Gone:
            meta.setdefault("missing", {})[m] = {"url": row[m], "status": 403, "checked": now()}
            mpath.write_text(json.dumps(meta, indent=1))
            log(f"missing c{row['clip']} {m}: the source file answers 403 (not on Granicus's storage)")
            continue
        meta["files"][m] = info
        mpath.write_text(json.dumps(meta, indent=1))
    ledger_add(row["clip"], meta["files"], ROOT)
    log(f"ok c{row['clip']} {kind} {d} {row['name'][:60]} "
        f"[{','.join(sorted(meta['files']))}; captions {meta['captions']}; {meta.get('index_points', 0)} index pts]")
    return True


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


async def main(open_browser=None):
    """open_browser: async function returning an object with page/fetch_text/download/close
    (tests pass a stub; the default is the real Chrome)."""
    if ROOT is None:
        sys.exit("set ARCHIVE_ROOT")
    if not ROOT.is_dir():  # never create the root: an unmounted share would fill the local disk
        sys.exit(f"ARCHIVE_ROOT {ROOT} does not exist (is the share mounted?)")
    STATE.mkdir(parents=True, exist_ok=True)
    (ROOT / "_index").mkdir(parents=True, exist_ok=True)
    LEDGER_HAVE.update(ledger_media())
    log(f"start views={','.join(VIEWS)} media={','.join(sorted(MEDIA))} root={ROOT}")
    done = 0
    ch = await (open_browser or playwright_chrome)()
    try:
        for view in VIEWS:
            src = await ch.page(f"{SITE}/ViewPublisher.php?view_id={view}")
            rows = parse_listing(src)
            stamp = clock().astimezone().strftime("%Y-%m-%d")
            (ROOT / "_index" / f"view{view}-{KINDS.get(view, view)}-{stamp}.json").write_text(json.dumps(rows, indent=1))
            log(f"view {view}: {len(rows)} clips listed")
            for row in rows:  # newest first, as listed
                if STOP.exists():
                    STOP.rename(STATE / f"STOP.used-{int(time.time())}")
                    log("stopped (STOP file)")
                    return 0
                try:
                    if await archive_clip(ch, view, row):
                        done += 1
                        await asyncio.sleep(random.uniform(3, 8))
                except (Blocked, LowDisk):
                    raise
                except Exception as e:
                    log(f"FAIL c{row['clip']} {row['name'][:60]}: {' '.join(str(e).split())[:300]}")
                if LIMIT and done >= LIMIT:
                    log(f"limit {LIMIT} reached")
                    return 0
        log(f"all done ({done} clips this run)")
        return 0
    except Blocked as e:
        log(f"BLOCKED: {e}. Stopping; try again later.")
        return 3
    except LowDisk as e:
        log(f"LOW DISK: {e}. Stopping.")
        return 4
    finally:
        await ch.close()


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
