# Morning status: one line per night job

Report generated 2026-12-22. Last revised 2026-12-31.

`morning.py` runs at 05:00 New York time on the main machine, after the night's jobs. It reads the
run records those jobs already write and prints one summary line, then one line per job, per disk
and per missed session day. Nothing fails silently: a job that did not run is a failure, not a
missing line.

    NYS capture 2027-01-07 05:00 New York: 0 failing, 1 warning, 4 ok
    OK   Senate nightly: found 3, downloaded 2, still waiting 1
    WARN Transcription: transcribed 1 (senate floor 1), failed 1, capped 1, unsent 0; 1 failed, will retry
    OK   Assembly archive: found 6, downloaded 1 (floor 1), failed 0
    OK   Disk Senate audio: 812 GB free (floor 5 GB)
    OK   Disk Assembly archive: 3100 GB free (floor 60 GB)

It writes to stdout and appends the same lines to a local log (`"log"` in the config, or `--log`).
**It never posts anything.** Posting the lines to a chat channel needs the maintainer's approval
and is a later step. The lines hold no paths, only the names given in the config, so they can be posted as
they are once that is approved.

Stdlib Python only. It uses `datakey.py` (the New York clock, which reads the shared
`pipeline/common/session_clock.py`), `titles.py` (the plan's kinds) and `assembly.py` (which
Assembly clips carry usable captions) from `pipeline/audio/`: run it from the repo, or copy it
next to the audio scripts with `session_clock.py`.

## What counts as what

OK needs evidence: a record that proves success for the window reported. A missing, empty,
unreadable, stale or future-dated input is a failure line, never OK and never a traceback.

Every check goes through one evidence gate (`Result` in `morning.py`). A record counts only if it
parses fully, its time is whole and valid, inside the window and not after now (no slack: a
record two minutes ahead is a clock or record error), and its result is a known value. A step
line cut short or worded in a way the reporter does not know, a row with an unreadable time or
an unknown result, a file modified in the future: each is a FAIL note naming the record (for
example `runs.jsonl: 1 row(s) with an unknown result`). A file's name proves nothing; its
content does. Records are opened only if they are regular files (a FIFO or folder with the right
name never blocks or counts), and the config and the local log are read and written within a
time limit. Free text from a record (a result, a note, a `FAIL` line) is never printed with a
path in it: plain result words print as they are, anything else prints as "not shown", and a
path in a note or `FAIL` line is cut to the next `;`, spaces and all.

| Line | OK | WARN | FAIL |
|---|---|---|---|
| Any job | ran in its window | | **did not run in its window** (the missing-run alarm); no run record at all; a record dated in the future; still running but nothing written for `stall_hours` (**stalled**; a batch that holds its lock is a warning for the first 24 hours: it writes nothing while it works on one long video); a step with no end line whose lock is free (**not running**), or, with no lock configured, that has written nothing for `quiet_minutes`; a log line or record time dated in the future; its files did not answer within `read_timeout_seconds`; the check itself broke |
| Senate nightly | | YouTube bot check; downloader not started (lock or cooldown); downloads that need a person (`unresolved.txt`); videos waiting and no download that worked tonight; a batch that ended with some videos not finished (the Transcription line says which); a batch stopped early by a `STOP` file. (Another batch still running at the start is only a note: the night is judged by how that one ends.) | a start line with no `nightly: steps started` after it (**hung or killed**); no discovery result; discovery failed; download failed or was interrupted; batch failed; a `discovery:`, `download:` or `batch:` line that is not one of the known whole lines (cut short); dictionary step failed; a log line inside the window with an unreadable time (older bad lines are ignored); the audio folder not mounted, not readable or holding no year folder with real files (a `urls.txt` or `done.txt` with real video ids, a non-empty audio file or a readable `.info.json`; an empty file or a folder with the right name is not evidence), unless the job's `mount_point` is mounted and holds the folder; a `FAIL` line from the log is printed with any folder path replaced by "(a folder)" |
| Transcription | | videos that failed tonight and will be retried; results not yet sent by a helper; a video on `done.txt` with no audio or no `.info.json`; a guest-name or dictionary step that failed; a finished video whose sound file was replaced | videos that failed every try; a folder the batch could not read; `runs.jsonl` rows dated in the future, with an unreadable time, no readable id or an unknown result (the good rows still count); an `unresolved.json` with an unreadable time or a list field that is not a list; the audio folder not mounted |
| Assembly archive | | | any result but `done` (blocked, low disk, a listing failed, clips failed); no views, or a view without its `listed`, `saved` and `failed` counts (missing stats are never "OK 0") |
| Data releases | each kind published, or had nothing new | a kind failed last night, or the job missed one run (with `red_after_missed` 2) | a kind with no good night in two runs, or none yet; a kind that was **refused** (a big shrink, a secret, a failed check): a person must look, so it is red at once; an unknown result |
| Generic record | `result` `ok` or `done` | `result` `warn` | any other result; an unreadable `started` or `finished`; an `exit` that is not a number; counts that are not whole non-negative numbers |
| Disk | free space above the floor | | below the floor; the path did not answer `df` within 30 s; with `mount_point`, the volume is not mounted (an empty mount-point folder would report the boot disk) |
| Session day | | | a listed day, per chamber, with no floor transcript two mornings later, until a transcript exists (Assembly: or usable captions) or a person acknowledges it; a list that cannot be read or is empty; an acknowledged file that cannot be read |

When a job did not run, its line starts with the alarm and labels the old numbers as the last
run's counts, so nobody reads them as tonight's.

Exit codes: **0** nothing failing (warnings allowed), **1** at least one failure, **2** the config
is wrong. Every key's type is checked before any check runs: `disks` not a list, a `log` that is
not text, an empty chamber object, a number given as text: each is exit 2 with a config error,
never a traceback or a silent skip.

### The columns

`found` (new on the source's listing), `downloaded` (saved tonight), `transcribed` (machine
transcripts finished tonight, by chamber and kind), `imported` (into the MCP; from a generic
record), `failed`, `capped` (over `MAX_HOURS` or the memory cap, waiting for a bigger machine),
`still waiting` (queued, not done yet), `unsent` (a helper's results not yet delivered). A job
shows only the columns its record can answer. Chambers and kinds use the plan's words: `senate`,
`assembly`, `joint`; `floor`, `committee`, `hearing`, `event`. Granicus views: 6 floor, 8 hearing,
7 event.

### Windows

Each job has a `schedule`, in New York time:

- `daily HH:MM`: the latest run must have started after the most recent HH:MM that is at least
  `grace_minutes` (default 15) in the past, less `early_minutes` (default 60) for a run started a
  little early by hand. At 05:00, `daily 21:30` means "since 20:30 last night".
- `every 30m` / `every 2h`: the record must be newer than the interval plus `grace_minutes`.

`red_after_missed` (default 1): how many runs in a row a job may miss before its line is a failure.
With 2, one missed run is a warning and the second is a failure.

`stall_hours` (default 6): a job still running whose log has not moved for this long is stalled.
The batch logs nothing while it works on one video, so with `batch_lock` set and held, that is a warning
("on one video since ...") for the first 24 hours and a failure after that. The time is that of the
batch's own last line: the line a second start adds each night ("already running") does not count.
A Senate download that an earlier night started and that still holds `download_lock` is judged by the
last line of `download_log` in the same way, with no 24 hours of grace. When another program holds that
lock, the night's "not started" stays a warning.
A lock says sooner: `batch_lock` (`run_all.lock`) and `download_lock` (the YouTube lock) on
`senate-nightly`, `batch_lock` on `audio-batch` and `lock` on `record`. A step with no end line
whose lock is free has stopped, so it fails at once. The probe takes the lock for an instant and
gives it back. With no lock configured nothing proves the step is alive, so it counts as running
only while its log was written in the last `quiet_minutes` (default 60); after that it is a
failure. Configure the lock for steps that can stay quiet longer.

`read_timeout_seconds` (top level, default 60): each job, disk and the session-day check must
answer within this time, or it is one FAIL line (a network share that has gone quiet).
Every comparison is done in UTC, so the night clocks change (March, November) do not shift it.
A zone-less time the November change makes ambiguous (01:00 to 01:59 happens twice) is read as
the reading nearest the record file's own modification time, or the first not before the line
above it, so a batch that finished in the second 01:20 is not taken for a dead one.
Times inside the jobs' own logs carry no zone; `clock_zone` (default `America/New_York`) says
which zone the machine writes them in, whatever the zone of the host running the report. An
unknown zone is a config error (exit 2).

## The run records it reads (`type`)

| Type | `path` | What it reads |
|---|---|---|
| `senate-nightly` | `nightly.log` | the last real `nightly start` (a second start that stopped at once is skipped) and the step lines after it (a `download:` or `batch:` line is tonight's when it ends with the same `[run <id>]` as the start line; in a log from before run ids, when it comes after discovery ended, and for `batch:` after the Assembly copy ended too; any other is an earlier run's, told only if it went wrong): `discovery:` (new videos per calendar year), `download:`, `batch:`, `dictionary:`. With `audio_root`: audio files saved since that start, videos on `urls.txt` not on `done.txt` or `skip.txt`, and `unresolved.txt`; `mount_point` (optional) proves the audio folder is the mounted volume when its year folders are still empty. When the job started twice that night (`second_look.sh`), the last run is judged the same way, what went wrong in the first is told too, and new videos and audio files count from the first start. Tonight's `nightly start` is required, whatever is still running from an earlier night. A step with no end line is still running; `download_log` and `batch_log` give its last sign of life. `assembly copy:` is read too: a failed copy is a failure, clips left for a later night are a note, and with `"assembly_copy": true` a night without that line is a failure |
| `audio-batch` | the batch's `out/` | `unresolved.json` (written at the end of every batch: the last finish) and `runs.jsonl` rows inside tonight's window. A `batch_log` newer than the last finish means a batch is running. With `audio_root`: audio not yet done (`out/done/<id>`) |
| `granicus-archive` | `STATE_DIR/last-run.json` | `finished` (UTC), `result`, `views` (listed / saved / failed per view), `failed_clips`. A run stopped by exit 7 (share not answering, watchdog) writes no new record, so its age raises the alarm. A backlog run can last days and writes its record only at the end: with `run_log` (`STATE_DIR/archive.log`), a run that began after that record, has no end line, wrote its log in the last `quiet_minutes` and saved at least one clip in the window is OK, "still running". Clips that fail meanwhile are a warning, or a failure when more fail than are saved |
| `media-publish` | the publisher's `status.json` | `scripts/publish-media-data.js` (#192): `started`, `finished`, and per kind (`mt` machine transcripts, `cap` Assembly captions) the last `result`, `note`, `tag` and `last_ok`, its last good night. A dry run writes another file, so it never counts |
| `record` | any JSON file | the generic status record, below |

### The generic record: the extension point

A job that has no record of its own (the WS7 export, the 04:30 MCP refresh and import, a new
helper job) writes one small JSON file at its start and at its end:

```json
{"started": "2027-01-07T04:30:00-05:00", "finished": "2027-01-07T04:41:00-05:00",
 "result": "ok", "exit": 0, "counts": {"imported": 4, "failed": 0}, "note": "optional, short"}
```

`started` newer than `finished` means it is running. `counts` takes any of the columns above. A new
kind of record is one function in `ADAPTERS` in `morning.py`.

**Not built:** a weekly count (listed, saved, transcribed, searchable, by chamber and kind) and a
`searchable` column.

## Session days

Each chamber has its own list of the days it sat: `session_days.senate.days` and
`session_days.assembly.days`, one `YYYY-MM-DD` per line (`#` comments), or a JSON list. The two
chambers do not sit on the same days, so one shared list would fail a chamber for days it never
sat. Write each list from the chamber's own floor calendar (for the Assembly, the dates of its
floor calendars in the MCP corpus; for the Senate, its floor calendars on Open Legislation).

Every listed day is checked from the morning two days after it (the night after the session day
is the deadline), with no look-back limit: a missed day stays a **failure** every morning until
one of these exists:

- the chamber's **floor transcript**: a batch metadata file `out/<id>.meta.json` (written only
  once every step's output is whole) with `kind` floor, that `event_date`, and `chamber` the
  chamber or `joint` (a joint session counts for both, whichever chamber's `out` holds it). `out`
  is set per chamber; every configured `out` is read. The record's own fields decide, never its
  file name. Only a known date counts: a `date_source` in the record must be `title` (or
  `granicus`); `upload` is a guess and never clears a day. With no `date_source`, an Assembly
  clip's date is the Granicus record's, and an older Senate record counts only when its official
  `title` names that same day.
- for the Assembly, a floor clip under `assembly.archive_root` with **usable captions**
  (`assembly.py`'s rule: marked "yes" and not thin) and a `captions.vtt` that exists as a regular
  file with words in it (a clip under five minutes skips the thin test, so the file itself must
  prove it). The default batch skips those clips, so their captions are the day's record.
- a line in the **acknowledged** file (`session_days.acknowledged`), written by a person who has
  looked: `YYYY-MM-DD senate|assembly|both reason`. A line it cannot read is itself a failure.

The line says whether a floor video was saved (Senate: a downloaded video whose title gives that
date and reads as a floor session, from `senate.audio_root`; Assembly: a clip folder
`sessions/<calendar year>/<date>-...` under `assembly.archive_root`) or not. An empty list (no
dates, `[]`, `[{}]`) is a failure line, never a quiet "nothing due". `first_day`
(optional, `YYYY-MM-DD`) skips listed days before it. The old shared `path` and `lookback_days`
are refused (exit 2).

## Install (main machine)

1. Copy `morning.py`, `datakey.py`, `titles.py`, `assembly.py` and `pipeline/common/session_clock.py` next to
   each other (for example into the
   audio scripts folder, `PIPELINE_HOME`). It uses the downloader's own rule for a video skipped for good
   when `download.py`, `folders.py` and `youtube_lock.py` are there too; without them every skipped video
   counts as still waiting. Copy `morning.example.json` to `morning.json` too. Replace
   `PIPELINE_HOME`, `AUDIO_ROOT`, `ARCHIVE_ROOT`, `ARCHIVE_MOUNT` (the share's mount point) and
   `ARCHIVE_STATE_DIR` and `PUBLISH_STATE` (leave that job out until the publisher is on); set each `schedule` to the job's real start time.
2. Write each chamber's session-day list (above).
3. Run it by hand: `python3 morning.py --config morning.json`. Read every line.
4. Only with the operator's OK: copy `launchd/morning-status.plist.example` into your user
   LaunchAgents folder under a label of your own (`org.example.morning-status` is a placeholder),
   replace `PIPELINE_HOME`, and load it. It runs at 05:00 machine time; the machine must be set to
   New York time.

## Tests (offline)

    python3 -m unittest discover -s pipeline/status -p 'test_*.py'

Frozen New York clock and fixture run records in a scratch folder, through the audio pipeline's
test kit (`pipeline/audio/testkit.py`): no network, no writes outside the scratch folder, and the
real script run once inside the macOS sandbox on a host set to UTC. They cover a good night, a
job that did not run, a missing record, a stale archive record, every-30-minutes windows, a
duplicate start, each failing step, a bot check, unresolved downloads, unsent and given-up
videos, low and missing disks, the generic record, bad configs, stalled and still-running jobs,
session days per chamber, and the March clock change. They also cover the #177 review: a log
with only its start line, missed session days that never age out and clear only with a
transcript or an acknowledgment, an audio folder not mounted, a dead batch with its lock free, an
empty mount point, future-dated records, null views and bad log times, a hung share, and no
private paths or launchd labels in this folder. The second review added: captioned Assembly
floor sessions, upload-date guesses, empty day lists, truncated `runs.jsonl` rows, missing
archive stats, no lock and a quiet log, future step lines, a duplicate launch during discovery,
bad times outside and inside the window, folder paths in log lines, an empty year folder and an
unknown clock zone. The tests check that nothing is posted.
