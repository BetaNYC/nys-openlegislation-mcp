# Morning status: one line per night job

Report generated 2026-12-22. Last revised 2026-12-22 (first part of #201, ships with installation).

`morning.py` runs at 05:00 New York time on the main machine, after the night's jobs. It reads the
run records those jobs already write and prints one summary line, then one line per job, per disk
and per late session day. Nothing fails silently: a job that did not run is a failure, not a
missing line.

    NYS capture 2027-01-07 05:00 New York: 0 failing, 1 warning, 4 ok
    OK   Senate nightly: found 3, downloaded 2, still waiting 1
    WARN Transcription: transcribed 1 (senate floor 1), failed 1, capped 1, unsent 0; 1 failed, will retry
    OK   Assembly archive: found 6, downloaded 1 (floor 1), failed 0
    OK   Disk Senate audio: 812 GB free (floor 5 GB)
    OK   Disk Assembly archive: 3100 GB free (floor 60 GB)

It writes to stdout and appends the same lines to a local log (`"log"` in the config, or `--log`).
**It never posts anything.** Posting the lines to a chat channel needs Noel's approval and is a
later step. The lines hold no paths, only the names given in the config, so they can be posted as
they are once that is approved.

Stdlib Python only. It uses `datakey.py` (the New York clock) and `titles.py` (the plan's kinds)
from `pipeline/audio/`: run it from the repo, or copy it next to the audio scripts.

## What counts as what

| Line | OK | WARN | FAIL |
|---|---|---|---|
| Any job | ran in its window | | **did not run in its window** (the missing-run alarm); no run record at all; still running but nothing written for `stall_hours` (**stalled**) |
| Senate nightly | | YouTube bot check; downloader not started (lock or cooldown); downloads that need a person (`unresolved.txt`) | discovery failed; download failed or was interrupted; batch failed; dictionary step failed; the audio folder missing |
| Transcription | | videos that failed tonight and will be retried; results not yet sent by a helper; a video on `done.txt` with no audio | videos that failed every try; a folder the batch could not read |
| Assembly archive | | | any result but `done` (blocked, low disk, a listing failed, clips failed) |
| Generic record | `result` `ok` or `done` | `result` `warn` | any other result |
| Disk | free space above the floor | | below the floor, or the path did not answer `df` within 30 s |
| Session day | | no floor video saved by the next night, per chamber | the session-day list could not be read |

When a job did not run, its line starts with the alarm and labels the old numbers as the last
run's counts, so nobody reads them as tonight's.

Exit codes: **0** nothing failing (warnings allowed), **1** at least one failure, **2** the config
is wrong.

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

`stall_hours` (default 6): a job still running whose log has not moved for this long is stalled.
Every comparison is done in UTC, so the night clocks change (March, November) do not shift it.
Times inside the jobs' own logs carry no zone; `clock_zone` (default `America/New_York`) says
which zone the machine writes them in, whatever the zone of the host running the report.

## The run records it reads (`type`)

| Type | `path` | What it reads |
|---|---|---|
| `senate-nightly` | `nightly.log` | the last real `nightly start` (a second start that stopped at once is skipped) and the step lines after it: `discovery:` (new videos per calendar year), `download:`, `batch:`, `dictionary:`. With `audio_root`: audio files saved since that start, videos on `urls.txt` not on `done.txt` or `skip.txt`, and `unresolved.txt`. A step with no end line is still running; `download_log` and `batch_log` give its last sign of life |
| `audio-batch` | the batch's `out/` | `unresolved.json` (written at the end of every batch: the last finish) and `runs.jsonl` rows inside tonight's window. A `batch_log` newer than the last finish means a batch is running. With `audio_root`: audio not yet done (`out/done/<id>`) |
| `granicus-archive` | `STATE_DIR/last-run.json` | `finished` (UTC), `result`, `views` (listed / saved / failed per view), `failed_clips`. A run stopped by exit 7 (share not answering, watchdog) writes no new record, so its age raises the alarm |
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

**Waiting for #199 (WS7):** the weekly count (listed vs saved vs transcribed vs searchable, by
chamber and kind, events and recordings counted separately) and the `searchable` column. Add
`searchable` to `COUNT_FIELDS` and a weekly mode once the MCP import writes its record.

## Session days

`session_days.path` is a list of session days: one `YYYY-MM-DD` per line (`#` comments), or a JSON
list. The MCP corpus already holds them (`legislature_session_days`, 62 days for 2027). One way to
write the file, on a machine with the corpus:

    sqlite3 data/corpus.db "SELECT date FROM legislature_session_days t
      WHERE year = 2027 AND version = (SELECT MAX(version) FROM legislature_session_days u WHERE u.year = t.year)
      ORDER BY date" > session-days.txt

A session day is checked from the morning two days after it (the night after the session day is
the deadline), back `lookback_days` (default 14). Each chamber is checked on its own:

- **Senate** (`senate.audio_root`, `senate.out`): a downloaded video whose title gives that date
  and reads as a floor session, or a batch metadata file with `chamber` senate, `kind` floor and
  that `event_date`.
- **Assembly** (`assembly.archive_root`): a clip folder `sessions/<calendar year>/<date>-...` in
  the archive (Granicus view 6). A share that does not answer in 20 s is named in the warning.

## Install (main machine)

1. Copy `morning.py`, `datakey.py` and `titles.py` next to each other (for example into the
   audio scripts folder), and `morning.example.json` to `morning.json`. Replace `HOME_DIR`,
   `ARCHIVE_ROOT` and `ARCHIVE_STATE_DIR`; set each `schedule` to the job's real start time.
2. Write the session-day list (above).
3. Run it by hand: `python3 morning.py --config morning.json`. Read every line.
4. Only with the operator's OK: copy `launchd/morning-status.plist.example` to
   `~/Library/LaunchAgents/nyc.betanyc.morning-status.plist`, replace `HOME_DIR`, and load it. It
   runs at 05:00 machine time; the machine must be set to New York time.

## Tests (offline)

    python3 -m unittest discover -s pipeline/status -p 'test_*.py'

Frozen New York clock and fixture run records in a scratch folder, through the audio pipeline's
test kit (`pipeline/audio/testkit.py`): no network, no writes outside the scratch folder, and the
real script run once inside the macOS sandbox on a host set to UTC. They cover a good night, a
job that did not run, a missing record, a stale archive record, every-30-minutes windows, a
duplicate start, each failing step, a bot check, unresolved downloads, unsent and given-up
videos, low and missing disks, the generic record, bad configs, stalled and still-running jobs,
session days per chamber, and the March clock change. The tests check that nothing is posted.
