# Media archive: New York State Assembly video (Granicus)

Report generated 2026-12-20. Last revised 2026-12-20.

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
newest clips get them a few days later, so the script marks those `pending` and re-checks them on
the next run.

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
`LIMIT` (clips per run), `STATE_DIR` (default `~/.granicus-archive`), `PHASES` and `BLOCK_WAIT`
(runner only), `LEDGER_SKIP` and `MIN_FREE_GB` (default 25; below it the run stops with exit
4; free space is read with `df`, since Python's own reading wraps on a large network share).
Stop: `touch ~/.granicus-archive/STOP` finishes the current clip and exits.

### On a schedule, and when the share is out of reach

Point the scheduler (launchd, cron) at `start_archive.sh`, every 30 minutes or so, with
`NAS_ROOT` (the main archive) and `HOLD_ROOT` (a folder on a local disk). If a run is already
going, it does nothing. Otherwise it checks that it can write to `NAS_ROOT` and saves there.
If it can't, it saves to `HOLD_ROOT` and fetches only what the main archive lacks, going by the
ledger (`~/.granicus-archive/ledger.jsonl`, one line per saved clip).

This matters on macOS: a launchd job may be refused a network share until the user allows it
in System Settings → Privacy & Security. The refusal shows up as a hang, not an error, so
`start_archive.sh` gives the check 15 seconds.

Once the share can be written again, move the held clips in from a session that can write
there:

```bash
NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py           # dry run
NAS_ROOT=... HOLD_ROOT=... python3 merge_holding.py --apply
```

It moves files the main archive lacks, merges each `media.json`, and deletes nothing.

## Layout

```
<ARCHIVE_ROOT>/
  _index/view6-sessions-YYYY-MM-DD.json     each run's copy of the listing
  sessions/2026/2026-06-05-session-c9656/
    audio.mp3  video.mp4  captions.vtt  index.json  agenda.html  player.html  media.json
  hearings/…  events/…
```

`media.json` keeps the source links, fetch times, byte counts, hashes, durations, the caption
state and the index-point count. `index.json` is a list of `{time, type, id, title}` in seconds
from the start of the clip, for example `{"time": 53, "title": "Assembly Member Amy Paulin"}`.

## Citing

Name the source and the date read: "Assembly video, nystateassembly.granicus.com, saved
YYYY-MM-DD". Link the clip's player page (`player_url` in `media.json`), not our copy.
