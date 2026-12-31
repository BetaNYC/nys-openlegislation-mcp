# Media archive: New York State Assembly video (Granicus)

Report generated 2026-12-20. Last revised 2026-12-31.

The Assembly publishes its floor sessions, public hearings and events on Granicus
(`nystateassembly.granicus.com`). Each clip there has an MP3, an MP4, captions, timed index points
(agenda items and speaker names) and often an agenda. `granicus_archive.py` saves all of it, one
folder per clip, so the record survives an outage and we never download the same file twice.

## What the library holds (read 2026-12-20)

| View | Kind | Clips | Years | Hours (listed) |
|---|---|---|---|---|
| 6 | Floor sessions | 1,702 | 2005–2026 | about 4,070 |
| 8 | Public hearings (Assembly and joint budget) | 958 | 2006–2026 | about 4,210 |
| 7 | Events (budget conference committees, press conferences) | 400 | 2005–2026 | about 270 |

Audio alone is about 480 GB; video about 4.3 TB. Captions exist for most years back to 2007; the
newest clips get them a few days later, so the script marks those `pending` and asks again later:
about once a day for a clip up to 30 days old (New York date), once every 30 days for an older one
(most of those, 2005 and 2006 above all, never had captions). The long wait needs the site's own
answer that there are none, which is a WebVTT file with no timed lines; after an error it asks
again in about a day, then after 2, 4 and so on up to 30 days while the errors go on
(`captions_errors` counts them). If the site refuses captions (a 429, or a 403 for three clips in a row) the
run stops, and later runs leave captions alone for about a day (`STATE_DIR/captions-refused` has
the time) while they go on with audio and video. Refused agendas are left alone the same way
(`STATE_DIR/agendas-refused`). In `media.json`, `captions_checked` is the last time asked and `captions_answer` is
`yes`, `none` or the error. Anything that is not WebVTT is never saved as captions, and one saved
that way earlier is fetched again (the old file stays as `captions-not-valid.txt`). An agenda that
fails is tried again in about a day too, and never holds up the audio or video. A holding run (below) fetches audio
and video the main archive lacks; it does not re-check captions, so those wait for the next run
that can write to the main archive.

MP3 and video lengths agree within 0–4 seconds on the 11 clips checked (older clips run about 4
seconds longer). A matching length does not prove a matching start, so any work that ties audio
times to caption or index-point times should check the offset first.

## How it fetches

- Everything goes through a real Google Chrome window (Playwright, `channel="chrome"`), with its own
  profile under `STATE_DIR`. Plain HTTP clients get a 403 from the media server.
- Media and agendas are saved by Chrome's own download manager. The script asks Chrome to treat
  each response as a download, then checks the size against what the server sent, records a
  SHA-256 and the `ffprobe` duration, and moves the file into place.
- One file at a time, a few seconds' pause between clips, newest clips first.
- A 429, a 403 on a page, or a 403 on three media files in a row stops the run at once (exit 3).
  `run_archive.sh` then waits six hours. A single 403 on a media file is a missing file, not a
  refusal: the media store (Amazon S3) answers 403 for a file that isn't there. It is noted under
  `missing` in `media.json` and the run goes on.
- The player page's video stream is blocked inside the script's Chrome, so reading index points
  never streams video.

## Run it

```bash
cd pipeline/archive
ARCHIVE_ROOT=/path/to/archive/nys-assembly ./run_archive.sh
```

`run_archive.sh` runs two passes: audio, captions, index points and agendas for every clip
(`MEDIA=mp3`), then the video (`MEDIA=mp3,mp4`). It needs `uv`, `ffprobe` and Google Chrome.
`ARCHIVE_ROOT` must already exist: the script never creates it, so an unmounted network share
can't fill the local disk.

Settings: `ARCHIVE_ROOT` (required), `VIEWS` (default `6,8,7`), `MEDIA` (`mp3`, `mp4` or both),
`LIMIT` (clips per run), `STATE_DIR` (default `~/.granicus-archive`), `LEDGER_SKIP` and
`LEDGER_ROOT` (holding runs, below), `MIN_FREE_GB` (default 25), `STAGE_MIN_FREE_GB` (default
10) and `WATCHDOG_SECS` (default 3600; 0 turns the stall check off). Runner only: `PHASES`, `MAX_TRIES` (default 3), `RETRY_WAIT` (600 s), `MAX_BLOCKS` (4) and
`BLOCK_WAIT` (6 h). Stop: `touch ~/.granicus-archive/STOP` finishes the current clip and exits.

### Views

All three views are the default. Each one also runs on its own, which is how to try one first:

```bash
ARCHIVE_ROOT=... VIEWS=8 LIMIT=2 uv run --python 3.12 granicus_archive.py
```

A job setting such as `VIEWS=6` leaves out hearings and events. Check the installed job with
`preflight.py` (below).

### Exit codes and the run report

| Exit | Meaning | What `run_archive.sh` does |
|---|---|---|
| 0 | Done (or `LIMIT` reached) | Next phase |
| 3 | Refused: a 429, a 403 on a page, or three 403s in a row on media or on captions | Waits `BLOCK_WAIT`, at most `MAX_BLOCKS` times, then exits 3 |
| 4 | Low disk (below) | Exits 4 at once |
| 5 | A listing failed to load, or was empty for a view known to have clips (6, 8, 7, or any view with an earlier non-empty listing), or under half as long as the last good one. That view is skipped and its listing is saved as `….rejected.json`, never as the snapshot | Retries `MAX_TRIES` times, then exits 5 |
| 6 | Some clips failed; the others were saved | Retries `MAX_TRIES` times, then goes on to the video pass and ends with 6 |
| 7 | `ARCHIVE_ROOT` did not answer within 5 minutes (a share gone quiet after the scheduler's check), or the run stalled: no log line and no download progress for `WATCHDOG_SECS` (default 3600) | Exits 7 at once |
| other | A crash | Retries `MAX_TRIES` times, then exits with that code |

A STOP file ends the run after the current clip (or before the first listing) and keeps its
status (6 if a clip had failed). The runner sees the used STOP file and stops too, whatever the
exit code; a STOP file that appears while the runner waits to retry ends it as well. The
runner's exit keeps the worst status a phase ended with: a later good phase or a stop never hides
a failure. A retry that succeeds clears the error it retried.

Every run logs one line per view, `view 6: found 1702, saved 3, skipped 1698, failed 1`, and
writes the same counts and the failed clip ids to `STATE_DIR/last-run.json`.

### Disk

Before each write the script checks two places: the destination (`ARCHIVE_ROOT`) and the local
staging folder Chrome downloads into (`STATE_DIR/staging`). Each must still have its floor free
(`MIN_FREE_GB`, `STAGE_MIN_FREE_GB`) after the next file. The next file's size is estimated
generously from the clip's listed length (120 MB an hour for audio, 1.2 GB an hour for video, 12
hours when the listing gives no length). If it would not fit, the run stops with exit 4 before
it starts the download, and again with the file's real size before it moves a finished download
from staging into the archive. A zero listed length counts as unknown. Nothing is written,
not even the listing snapshot, when there is no room. Free space is read with `df`, since
Python's own reading wraps on a large network share; a `df` that hangs for 30 seconds (an
unreachable share) reads as no free space. A download whose announced size turns out bigger than the room left is cancelled at once (exit 4).
When staging and the archive are on the same disk
the file is counted once (the move is a rename) against the higher floor. Moving to another disk
copies to a hidden temporary name, checks the size, then renames, so a cut-short file never sits
under its real name; `media.json`, pages and captions are written the same way.

### On a schedule, and when the share is out of reach

Point the scheduler (launchd, cron) at `start_archive.sh`, every 30 minutes or so, with
`NAS_ROOT` (the main archive) and `HOLD_ROOT` (a folder on a local disk). If a run is already
going, it does nothing. Otherwise it checks that the archive program can list and write to `NAS_ROOT`, and saves there.
If it can't, it saves to `HOLD_ROOT` and fetches only what the main archive lacks, going by the
ledger (`~/.granicus-archive/ledger.jsonl`, one line per saved clip: clip id, media, root, folder
path and byte counts). Only lines whose root is the main archive (`LEDGER_ROOT`, which
`start_archive.sh` sets to `NAS_ROOT`) count, so a clip saved only in a holding folder is not
taken as saved.

When clips reach the main archive some other way (copied from another machine), seed the ledger
from them, after a check. `seed_ledger.py` writes a line only for a folder whose clip id matches
its folder name, whose listed files are all there at the recorded size, and whose captions
marked `yes` exist. Dry run first:

```bash
python3 seed_ledger.py /path/to/archive/nys-assembly --ledger "$STATE_DIR/ledger.jsonl"
python3 seed_ledger.py /path/to/archive/nys-assembly --ledger "$STATE_DIR/ledger.jsonl" --apply
```

Pass the same path the scheduler uses as `NAS_ROOT`, or the lines won't count. The archive
reads the latest ledger line per clip. When `seed_ledger.py` finds that the ledger claims more
than the archive holds (a file missing or cut short, or no clip folder at all), it writes a
correcting line listing only what is really there (nothing, for a clip whose captions are
lost), so the next holding run fetches the rest. Each ledger line the archive writes lists only
media whose file is in the folder at its recorded size. It
exits 2, writing nothing, when the root is not there. A normal run checks this itself: a file
`media.json` lists but that is missing or short is fetched again, and so are captions marked
`yes` whose file is gone.

This matters on macOS: a launchd job may be refused a network share until the user allows it
in System Settings → Privacy & Security. The refusal shows up as a hang, not an error.
macOS decides this for each program: the scheduler's shell can be let in while the archive program
(run by `uv`) hangs. So `start_archive.sh` asks the program itself, with
`granicus_archive.py --probe`, which lists `NAS_ROOT` and writes an empty `.write-probe` file there.
It gives up after 60 seconds, and the script stops waiting after 90 (`PROBE_WAIT`). To try it from
where you are (exit 0 means it can):

```bash
ARCHIVE_ROOT=/path/to/archive/nys-assembly uv run --python 3.12 granicus_archive.py --probe; echo $?
```

Once the share can be written again, move the held clips in from a session that can write
there:

```bash
NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py           # dry run
NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply
```

It copies in the files the main archive lacks (to a temporary name, checked against the size
`media.json` records, then renamed, with a free-space check first), merges each `media.json`,
and deletes nothing: held files stay in the holding folder. A folder is reported and its
`media.json` is not merged when a file is short on either side, when a `media.json` names a
different clip than its folder, or when the merged `media.json` would list a file (or captions)
that is not there. Two held folders for one clip go into the same main folder. Exit 0 clean, 1 some folders had problems, 4 stopped for low disk. A legacy `media.json` in the main
archive is not given the data key. A clip is matched by its id, so one whose title changed goes into the folder the main archive already has.
The archive itself does the same: a renamed clip keeps its folder. After a merge, run `seed_ledger.py` on
the main archive, so the merged clips count in the next holding run.

`launchd/granicus-archive.plist.example` is a template for the scheduler job. Fill in your own
paths; do not set `VIEWS` unless you mean to leave views out.

## Layout

```
<ARCHIVE_ROOT>/
  _index/view6-sessions-YYYY-MM-DD.json     each run's copy of the listing
  sessions/2026/2026-06-05-session-c9656/
    audio.mp3  video.mp4  captions.vtt  index.json  agenda.*  player.html  media.json
  hearings/…  events/…
```

`media.json` keeps the source links, fetch times, byte counts, hashes, durations, the caption
state and the index-point count. `index.json` is a list of `{time, type, id, title}` in seconds from
the start of the clip, for example `{"time": 53, "title": "Assembly Member Amy Paulin"}`. Folders stay under the clip's calendar year; nothing moves.

New `media.json` files also carry the data key shared with the rest of the pipeline:

| Field | Example | Meaning |
|---|---|---|
| `session_year` | `2027` | The odd start year of the two-year Legislature (2027 for 2027 and 2028) |
| `event_date` | `2027-01-06` | The clip's New York date, as Granicus lists it |
| `calendar_year` | `2027` | The year of `event_date` (the folder year) |
| `chamber` | `assembly`, `joint` | `joint` (with `chambers: ["assembly", "senate"]`) for a joint legislative hearing or a title naming the Senate. A joint hearing of two Assembly committees stays `assembly` |
| `kind` | `sessions`, `hearings`, `events` | The folder kind, as before (the transcriber reads it) |
| `record_kind` | `floor`, `hearing`, `event` | The same, in the plan's words |
| `source_id` | `granicus:7408` | Stable id from the source |

A file that has the data key keeps it current: if Granicus corrects a clip's date, the key moves
with it (the folder stays; the index reports the folder year that no longer matches). Older
`media.json` files are not rewritten. `build_index.py` reads every folder and computes the
same fields (a value already in the file wins), into one index:

```bash
python3 build_index.py /path/to/archive/nys-assembly --out /local/disk/assembly-index.jsonl
```

It only reads the archive, exits 2 (writing nothing) when the root is missing or empty, and
exits 1 when a folder has a problem: a `media.json` it cannot read, no date, two dates that disagree, a clip id that
disagrees with its folder, a date filed under another year, or one clip in two folders.

## Checks

- Offline tests (stub browser, scratch folders, frozen clock, no network):
  `python3 -m unittest discover -s pipeline/archive`. CI runs them.
- A machine's own job settings, by hand only (never in CI):
  `python3 preflight.py --job JOB.plist --mirror MIRROR_DIR --root ARCHIVE_ROOT --stage STATE_DIR/staging`.
  It checks that the job walks views 6, 8 and 7 (`hearing_view`), that the transcriber's mirror
  has this calendar year's `sessions/` folder (`mirror_year`), and free space.

## Citing

Name the source and the date read: "Assembly video, nystateassembly.granicus.com, saved
YYYY-MM-DD". Link the clip's player page (`player_url` in `media.json`), not our copy.
