# Senate video audio: download, transcribe, name the speakers

Report generated 2026-12-18. Last revised 2026-12-31.

A batch job that runs **outside** the MCP server. It downloads NY State Senate YouTube
audio, writes a local transcript with word times, groups the voices, and puts names on
them. The MCP server reads only what the export makes of it ("Machine transcripts: the export"). Part of #153.

Machine names and the cookie file come from environment settings (see each script's header).
The two folders do too, read through `folders.py` (and `folders.sh` for the shell scripts):
`SENATE_AUDIO_ROOT` (downloaded audio, one folder per calendar year) and `SENATE_DIARIZE_HOME`
(the scripts, `out/`, `work/` and logs). Set both in the scheduled job: there is no default
(since 2026-12-22). Each folder holds a marker file, `.pipeline-folder`, that the install step
writes (`audio` in the audio folder, `pipeline` in the scripts folder). Every script, shell or
Python, stops with exit 2 and says why (on stderr, and in `nightly.log` when the scripts folder is
usable) when a folder is unset, missing or has no marker: a missing marker means a disk that is not
mounted or the wrong folder. A new, empty folder with its marker is fine. `preflight.py` checks
the job's settings the same way (`folders`). An older job that relied on a default must add both
settings and the markers. In Python (`folders.py`) an unset folder falls back to a neutral
placeholder only so that modules import; nothing runs or is created there. YouTube sign-in is used only when
`COOKIES` names a cookie file; there is no default, and without it the log says "COOKIES not set:
downloading without sign-in". The scripts
are tested offline (see "Tests and the rehearsal"), in CI too. Nothing here is in the npm
package.

## Why

BetaNYC is a nonprofit, and this is educational, non-commercial use of the Senate's public
proceedings. The official floor transcript has names but no video times. Committee
meetings have no transcript at all. Local transcription gives both.

## The steps

| Step | Script | What it does |
|---|---|---|
| 0. Find | `discover.py`, `titles.py` | lists the channel back past the last known video and files each new one under its title's calendar year (see "Finding new videos") |
| 1. Download | `download.py` (old name `download_retry_v2.sh`), `youtube_lock.py` | yt-dlp, audio only (`m4a`), one video at a time, random 5-10 min gap, every year folder with pending videos; stops at the first "confirm you're not a bot" and sets a shared cooldown; one YouTube job per login at a time. `get_2025.sh` is the historical 2025 backfill, not scheduled |
| 2. Words | `asr.py` | mlx-whisper `whisper-large-v3-turbo` on the Apple GPU, word timestamps; long audio in pieces with `LONG_AUDIO=pieces` (`pieces.py`) |
| 2a. Assembly clips | `assembly.py`, `caption_offset.py` | Granicus archive audio instead of YouTube; queues clips with no usable captions; measures caption-to-audio offset (see "Assembly clips") |
| 2b. Assembly copy | `assembly_fetch.py` | each night, over ssh: copies new and changed `media.json` and captions from the archive on another machine, and the sound of clips with no usable captions (see "Assembly clips") |
| 2c. Senators | `senators.py` | each night: takes `senators.json` from the newest corpus release that has one and puts it in `work/senators.json`, the senators of every session. `name.py` names only senators of the video's own session; when two share a last name ("Senator Murray" in 2027) it needs the first name too, or leaves the name empty. If the list cannot be renewed the old one stays and the morning status warns |
| 3. Voiceprints | `embed_sentences.py` | one TitaNet voiceprint per spoken sentence (sherpa-onnx) |
| 4. Names | `name.py` | groups voices, then names them from (a) cues like "Thank you, Senator X", (b) the official floor transcript, aligned word by word, (c) a voiceprint library |
| 5. Guest names | `verify_guests.py` | checks each guest name (nominee, witness) against official lists; keeps the official spelling and its page and line, or marks the name unverified |
| 6. Dictionary candidates | `dictionary_candidates.py`, `export_dictionary.py`, `dictionary_pr.sh` | floor sessions: where Whisper's words differ from the official transcript, lists "heard X, record says Y" pairs; new repeated pairs go to a pull request on [hearings-transcripts](https://github.com/BetaNYC/hearings-transcripts) |
| 7. Machine-transcript export | `export_transcripts.py` + `launchd/machine-transcript-export.plist.example` | each finished, delivered video becomes one export-format-1 file in a generation folder with its manifest, for the MCP and the public corpus (see "Machine transcripts: the export") |
| Batch | `run_all.py` | runs 2-5 on every downloaded video: floor sessions first, newest first; uses the floor transcript when one exists for that date |
| Nightly | `nightly.sh` + `launchd/audio-nightly.plist.example` | each night on the main machine: discovery, then the downloader and the batch (each skipped if already running). Log: `nightly.log`, one line per step with its result |
| Morning status | `../status/morning.py` | at 05:00: one line per night job, the missing-run alarm, disk headroom, late session days; prints and logs, never posts (see `pipeline/status/README.md`) |
| Check | `preflight.py` | run by hand: does this machine's job setup cover every year, long videos, the nightly job, the Assembly mirror and hearings? Never in CI |
| Optional | `transcribe.sh` | sends audio to Deepgram Nova-3 (paid). Kept for rush jobs only; reads the key from a mode-600 header file, never the command line |
| Kept for comparison | `diarize.py` | pyannote-segmentation variant; not used |

No Hugging Face token is needed. pyannote's models are gated; this stack avoids them.
Licenses: mlx-whisper (MIT), sherpa-onnx (Apache-2.0), TitaNet (CC-BY-4.0, credit NVIDIA).

## Results on three test videos (2026-12-18)

| Test | Local | Deepgram |
|---|---|---|
| Floor session 05/28, 4.4 h, not tuned on: speech with a name | 83% | no names |
| Same: named speech that was right (vs. official transcript) | 96% | - |
| Same: voice groups that are one real person | 97% | 93.5% |
| Judiciary committee 06/03: main voices named | 25 of 40 | - |

- Our words line up with the stenographer's text at about 98%, so every page:line of a
  floor transcript gets a video time with no captions and no YouTube key.
- Speed on an Apple M4 (24 GB): about 6 minutes per hour of audio.
- Guest names (nominees, witnesses) come from Whisper's spelling, so step 5 checks them.

## Guest names: checked against official lists

`name.py` names people who are not senators from what the chair says ("next is Judge X"),
spelled the way Whisper heard it. `verify_guests.py` then looks for each one in:

- **Floor transcripts**, from the video's date to 14 days later. The Senate reads every
  nomination out: "Sarika Kapoor, of Nassau County". (`work/steno/steno_<date>.txt`)
- **Public hearing transcripts** from the same date. Each speaker is labeled:
  "GABRIEL O'MALLEY:". (`work/hearings/hearing_<date>__<name>.txt`, exported from the
  Open Legislation hearing transcripts)

A name is verified only when exactly one official name fits: last names alike in spelling
or sound (Soundex), and first names alike too. Otherwise it stays unverified with the
reason. Budget hearings label people by job and last name only ("DOL Commissioner
Reardon"), so those stay unverified: a last name alone could be someone else.

Judiciary committee, 06/03/2026: 14 of 14 guest names verified against the 06/04 floor
transcript. Examples: "Surika Kapoor" is Sarika Kapoor (page 7504, line 19); "Joseph
Recy" is Joseph Risi (7503:19); "Danielle Eady" is Danielle Eaddy (7504:25).

Committee meetings with no nominations and no transcript have no official list yet, so
their guests stay unverified. The export gives only verified guest names; the rest have no name. Tests: `python3 pipeline/audio/test_verify_guests.py`.

## Dictionary candidates: what Whisper mishears

For each floor session with an official transcript, `dictionary_candidates.py` lines Whisper's
words up with the transcript's and lists the places they differ, with times and the
transcript's page and line (`out/<id>.dict.json`). It drops noise: spacing, number formatting,
plurals and verb endings, contractions, "bill's" / "bill is", abbreviations ("NY"), small-word
swaps, votes and titles ("the sponsor" / "the senator"), and pairs that do not sound alike
(usually the transcript's formal wording, not a mishearing). The transcript decides spelling;
YouTube captions are not used, because the first test (#161) found they are often the ones that
are wrong.

Each night `dictionary_pr.sh` runs `export_dictionary.py`, which adds the pairs up across all
sessions and appends the new ones heard at least 3 times to
`lexicon/civic-dictionary/misheard-unchecked.csv` in hearings-transcripts, then commits them to
one open pull request there (it opens one when none is open). Rules:

- Never `misheard.csv`: a row moves there only after a person listens to the recording.
- Names: only State legislators (from the dictionary's `terms.csv`). Pairs whose right spelling
  is any other person's name are left out; the dictionary holds no staff or witness names.
- A pair is added once. Pairs already in either file are skipped, and every exported pair is
  remembered in `out/dictionary-exported.json`, so a row a person deletes never comes back.
  If that file is lost or cannot be read, nothing is added until it is restored. A row a person respelled
  ("Hoylman-Sigal") is the same row.
- One number written two ways, grammar pairs and phrases cut in the middle are left out. Never left
  out: a legislator's name, a vote word, and two numbers that differ in any digit or in the print
  letter ("8311" / "8311A" stays, and so does "26" / "2026").
- Legislators' names are spelled as in `terms.csv`, with their hyphens and apostrophes.

First run, 2026-12-19, 46 floor sessions: 320 new pairs, such as "counter" / "calendar",
"homeroom" / "home rule", "gennaris" / "Gianaris" and "Kansas City" / "Canzoneri".
Tests: `python3 pipeline/audio/test_dictionary_candidates.py`.

## Assembly clips (#189)

The Assembly's video comes from its Granicus archive (`pipeline/archive/`), not YouTube. Set
`ASSEMBLY` to one or more archive roots (colon-separated) and `run_all.py` adds Assembly clips to
the queue as `asm-<clip_id>`. `assembly.py` reads each clip's `media.json` and `audio.mp3`.

- By default only clips without usable captions are queued (`ASSEMBLY_CAPTIONS=missing`): no
  captions, captions still pending, or **thin** captions. Some clips marked as captioned hold a few
  hundred words for hours of audio; on 2026-12-21, 8 of 278 captioned 2025-2026 clips were thin.
  Under 30 words a minute counts as thin (normal floor captions run 100-130).
- Assembly clips get words and voiceprints (steps 2 and 3), with an Assembly prompt for Whisper.
  Naming waits for an Assembly voiceprint library.
- Each clip also gets `out/asm-<clip>.meta.json`: kind, date, title, caption status and the clip's
  folder in the archive.

**macOS and network shares.** A job started by launchd can hang, silently, the first time it
reads a network share (the NAS): macOS waits for someone at the screen to allow it. `run_all.py`
now tries each `ASSEMBLY` folder for 20 seconds at start and logs it if it cannot read it. Until
the permission is granted on that machine, point `ASSEMBLY` at a local copy of the clips (only
`audio.mp3`, `media.json` and `captions.vtt` are needed).

**Keeping the local copy current (#242).** With `ASSEMBLY_ARCHIVE=HOST:/folder` in the nightly job,
`nightly.sh` runs `assembly_fetch.py` before the batch. ssh needs no click on the screen. It fills
the first `ASSEMBLY` folder:

- `media.json` and `captions.vtt` of every clip from `ASSEMBLY_FROM_YEAR` (default 2025) on, when
  new or changed. A clip whose captions arrive later leaves the queue.
- `audio.mp3` only for clips with no usable captions that are not finished. Newest first, until
  `ASSEMBLY_FETCH_HOURS` (default 60) hours of audio wait in the copy. A lower first year adds a
  backlog, and this spreads it over several nights.

The whole copy stops after `ASSEMBLY_FETCH_MINUTES` (default 45), so a slow network cannot hold up the
batch. Each sound file is checked against the checksum the archive saved. Nothing is deleted. Setup: make the folder,
`echo assembly > <folder>/.pipeline-folder`, and give the job's user a key for the archive's
machine, which needs `python3`, `tar` and `cat`. To look without copying sound:
`python3 assembly_fetch.py --dry-run`, with the job's settings.

### Captions versus audio: the offset

Granicus captions look like live captions: upper case, typed during the session, a few seconds
behind. `caption_offset.py <clip_dir> ...` measures that: it transcribes two 4-minute windows (15%
and 85% into the clip), lines Whisper's words up with the captions' words, and reports the median
gap and how much it changes across the clip (drift).

First sample, six 2025-2026 floor sessions (2026-12-21):

| Clip | Date | Offset (captions behind) | Drift |
|---|---|---|---|
| 8721 | 2025-01-08 | 7.4 s | 0.0 s |
| 9041 | 2025-05-08 | 8.7 s, then 7.1 s | -1.7 s |
| 9329 | 2026-01-13 | 3.5 s | -0.3 s |
| 9500 | 2026-03-26 | 3.3 s | +0.3 s |
| 9592 | 2026-05-14 | 3.5 s | 0.0 s |
| 8928 | 2025-03-26 | no match: captions are thin | |

So one offset per clip is close enough for comparing words (within about 2 seconds), but it
differs between clips (3-9 s), so it has to be measured per clip, not assumed.

## Run record: out/runs.jsonl

Every video `run_all.py` finishes, fails or caps adds one line: id, the data key from its metadata
(`chamber`, `kind`, `source_id`, `event_date`, `calendar_year`, `session_year`, `term_year`; lines from
before 2027 have a numeric `kind` and a bare `date` instead), hours of audio, minutes taken, result (`ok`, `failed`, `toobig`, `unsent`) and, on a failure, the step and the reason.
It is the record to learn from: which kinds of video fail, how long each kind takes per hour of
audio, and what to fix next.

## One finished list for every machine (`SHARED`)

On 2026-12-21 one machine re-transcribed about 61 videos another had already finished: each knew
only its own `out/` folder. Now `run_all.py` can share two lists through a folder every machine
reaches, such as the NAS (`SHARED=host:/path`, or a local path):

- `done/<id>`: finished on some machine. Each machine keeps a copy in `out/done/` and swaps new
  entries both ways before each video, so it skips anything finished anywhere. At start it adds
  everything it has already finished and delivered.
- `claims/<id>/own.<n>`: a machine is working on it. The file with the highest number names the machine.
  A machine that restarts picks its own claim back up; a claim older than 24 hours (a machine that
  crashed or was turned off) can be taken over. Either way it creates the next number, which only one
  machine can do, so two never both get it.
- **Updating:** every machine must run the same version. Stop every worker first, then update all
  machines together. What an older version left in `claims/` is safe to find: a machine picks its own
  claim back up when its file is the only one there, and anything else waits until it is 24 hours old.
- **Not solved, and to be solved before a second machine is used:** a machine that stalls for over 24
  hours on one video and then wakes up can still deliver it after another machine took it over.
- A machine stopped in the instant between making its claim file and writing its name in it leaves a
  claim that names nobody. The video waits until that claim is 24 hours old; until then the batch lists
  it under `retrying` (step `claim`) and does not say "all done".
- A video marked done whose outputs on this machine are not whole is claimed for repair the same way.

If the shared folder cannot be reached, the machine says so once in the log and keeps working
from its own copy. It uses plain `ssh` and `sh`, not `rsync`: a NAS's rsync service may refuse
connections. Tests: `python3 pipeline/audio/test_shared_state.py`.

## Finding new videos (`discover.py`)

The Senate's channel is listed newest first, a page at a time (`PAGE_SIZE`, default 60), back past
the newest video already known plus `OVERLAP` more (default 20), so a late upload of an older
video is still found. Known means: in any year's `urls.txt`, `done.txt` or `skip.txt`, or in
`discovery.json` from an earlier run.

- Each new video goes on `<calendar year>/urls.txt`, the year from the date in its title
  (`titles.py`: `MM/DD/YYYY` or `MM/DD/YY`, or a month name). A video from Dec 31 first seen on
  Jan 1 is filed under the old year, not dropped.
- A title with no date is kept: it goes on the current New York calendar year's list and is also
  written to `undated.txt`. Its metadata has no date (`event_date` and the year fields are null);
  YouTube's upload date is written as `upload_date_guess` only, and never picks an official
  transcript. Metadata from an older version that lacks fields is upgraded in place at start,
  keeping its known values.
- Kind, from the title: "hearing" wins over "session" ("Joint Legislative Budget Hearing – 2027
  Session 01/06/27" is a hearing), then committee or meeting, then session (floor), else event.
  The batch's `video_meta` uses the same parser.
- Exit codes: 0 listed back to a known video; 1 the listing failed or stopped short (what was
  listed is still filed; those videos do not count as the place to stop until a later listing
  gets past them, so a failed page 2 is listed again next time); 2 the audio folder is missing (it is never created, it may be an
  unmounted disk); 3 bot check; 10 another discovery is running.
- First listing on a folder (nothing known yet): the whole channel in one yt-dlp call (no paging,
  so a 6,000-video channel takes one night, not eleven). It counts as complete (exit 0) only on
  positive evidence of the end: yt-dlp reports the entry count, which it fills in for a channel only
  once its walk ran out of entries, and the walk listed that many entries. A short or empty listing
  proves nothing, even twice at the same spot: the run files what it saw, exits 1 and records
  `first_listing` (`incomplete`, how many it saw) in `discovery.json`; the next run lists the whole
  channel again. A video deleted in between does not matter. Limit: if YouTube itself stopped
  serving the channel's pages early, yt-dlp would count what it got.
- A gap of more than `MAX_PAGES` pages (default 10, so 600 videos) back to the last known video: the
  same run lists the whole channel in one call, judged the same way.
- New ids are saved in `discovery.json` (`unconfirmed`) before they go on any list, so a run killed
  halfway cannot make its own new videos look like the last known one.

## Downloads: retries, the shared lock and the cooldown

`download.py` drains every year folder with pending videos, newest year first, so December's
queue still finishes on a January night. A failed video is not skipped for good:

- A transient error (timeout, network, anything unknown) is counted in `<year>/attempts.json` and
  tried again on later runs, `MAX_ATTEMPTS` times in all (default 5). Then it is written to
  `<year>/unresolved.txt` and the downloader keeps exiting 1 until a person looks.
- A permanent error (private, removed or unavailable video) goes to `<year>/skip.txt` as
  `<id><TAB><reason>`. A bare id there was written by the old downloader, which skipped timeouts
  too, so it goes back to bounded retries.
- A video on `done.txt` with no audio file (`m4a`, `webm`, `opus`, ...), or with no readable
  `<id>.info.json`, is listed in `<year>/unresolved.txt`: yt-dlp will not fetch it again by itself.
- However a run ends (a bot check, low disk, a stop), every year is looked at once more and its
  `unresolved.txt` is written. A video discovery added in the meantime makes it exit 1 (pending). A
  `urls.txt` that is missing, empty or unreadable is exit 5, as is a crash: what is left is unknown,
  and the last `unresolved.txt` is kept.
- Low disk (`MIN_FREE_GB`, default 5) stops it before the next download (exit 4).
- Other exits: 0 every list finished, 2 a folder is missing, 3 bot check, 130 interrupted.

Two downloaders on one YouTube login invite a bot check. Every job that downloads with the same
login holds `YOUTUBE_LOCK` (an exclusive file lock; keep the file on a local disk) and respects
`YOUTUBE_COOLDOWN` (checked again once the lock is held): after a clean run a short gap (`YOUTUBE_GAP_SECONDS`, default 600), after a bot
check a back-off of 2, 4, 8, then 12 hours. A job that finds the lock held exits 10; during a
cooldown, 11. Another program can join in without code changes:
`python3 youtube_lock.py --job channel-archive -- <its command>`. `get_2025.sh` re-runs itself
that way. Stopping the job stops its download too. If the job is killed outright, its download may go
on, and the lock stays held until that ends.

The cookie file is optional and only used when `COOKIES` names it. There is no default path.

## Done means delivered (`run_all.py`)

- After the steps, the batch writes `out/<id>.meta.json`, then `out/<id>.manifest.json` (every
  output file and its size). Both go to a temporary name first and are renamed, so nobody reads
  half a file. Only then is the video marked done, on this machine and on the shared list.
- On a helper (`SEND_TO` set) the files are copied first and the manifest last;
  `out/<id>.delivery.json` records whether it worked. A failed copy is not done: it is tried
  again at the next start, without transcribing again, and counted as unsent until then.
- At start the batch reconciles what older versions left: a finished video with no metadata or
  manifest gets them, once. An Assembly clip with voiceprints but no metadata (an interrupted
  run) is queued again. Words (`asr.json`) are kept only if the file is whole.
- Finished is judged on the files. A video whose words, voiceprints, names or metadata are missing or
  not whole is queued on the main machine, whatever its done mark says. One marked done with nothing of
  it here is another machine's, and is left alone; a helper leaves every video marked done alone.
- A failed video is tried again at later runs, `MAX_ATTEMPTS` times in all (default 3);
  `out/<id>.failed` holds the count, the step and the reason. An old marker counts as one try.
- Every run ends with one `unresolved:` line in `run_all.log` and `out/unresolved.json`: videos
  that failed every try, videos over `MAX_HOURS`, videos too big for this machine, unsent results,
  saved videos with no audio or no `.info.json`, finished videos whose sound file was replaced, guest-name and dictionary steps that failed, years a
  helper left out and folders it could not read. Videos that failed and will be tried again are listed
  apart (`retrying`), and only while this machine will really try them: not one that is too big for it, or
  an Assembly clip whose captions have come since. It is written even with nothing to do.
- Exit 0 means everything here is finished; 7, the run ended and something on that list is not
  (videos over `MAX_HOURS` or too big are left to another machine and do not count). The log says "all
  done" only when nothing is left to try again.
- Every step output must be whole before anything is certified: words with a word list, a complete
  NumPy voiceprint table (float32) with one row per segment, named turns. A half-written file is redone, never
  published. An Assembly clip an older version marked done before its metadata is repaired from
  the archive, or queued again if its outputs are incomplete.
- A helper's copies are tried `MAX_DELIVERY_ATTEMPTS` times (default 5), then listed as unsent.
- A missing Senate audio folder stops the batch with exit 2 and is listed as unreadable; it is
  never created. Before saying "all done" the batch looks once more, in case the last download
  landed just after its last look.
- Only one batch runs per machine (`run_all.lock`); a second start exits 10.

### The data key in each new metadata file

Each new `out/<id>.meta.json` (`meta_version` 3) carries the key from the 2027-2028 plan:
`session_year` (the odd year the two-year Legislature started: Dec 31, 2026 is 2025; Jan 6, 2027
and Dec 31, 2028 are 2027), `event_date` (New York date), `calendar_year` (the year of that date;
never called bare `year`), `chamber` (`senate`, `assembly`, or `joint` for a joint legislative
hearing; two Senate committees meeting together are `senate`), `kind` (`floor`, `committee`, `hearing`, `event`), `source_id` (`yt:<id>` or
`granicus:<clip>`) and `term_year` (1 or 2). An unknown date gives null year fields, never a
guess. `datakey.py` takes the years from the shared session clock,
`pipeline/common/session_clock.py` (#197): copy `session_clock.py` next to `datakey.py` on each
machine, or the batch stops at once. Older metadata files are upgraded to version 3 at the next start:
their known values are kept, old bare fields move under `legacy`, and a date that was only a guess is no
longer given as the date.

## Machine transcripts: the export (#199)

`export_transcripts.py --out <folder>` turns every finished, delivered video into one file of
export format 1 ([docs/machine-transcripts.md](../../docs/machine-transcripts.md)): the words with
their times, the machine's speaker labels and (Senate only) checked name guesses, the shared data
key and the public video link. The Node importer (`scripts/import-machine-transcripts.js`) checks
every file again before anything reaches the MCP. A machine transcript is never the official record,
and every file says so.

- **Only finished work.** A video is exported only when `out/done/<id>` exists, its
  `out/<id>.manifest.json` lists files that are all there at the listed sizes, and its metadata,
  words and (Senate) named turns are whole. Anything else is "pending" and waits for a later run.
- **Known dates only.** The event date must come from the title or an official list
  (`date_source` `title` or `official`; an Assembly clip's date is the Granicus listing's, and a
  YouTube video can never be dated `granicus`). An upload-date guess (`date_source` `upload`) or
  no stated source is pending, with the reason, and is never published. A date after today in New
  York is pending too (never published early), and so is a title date with no upload time to check
  it against (`info.json` or its `timestamp` missing: unknown is not OK), more than 30 days before
  the YouTube upload, or more than 1 day after it (needs review). The session year is the session
  clock's; metadata that disagrees is unexportable.
- **A person's date decision.** It lives in its own file next to the metadata,
  `out/<id>.date-review.json`, which `run_all.py` never writes, so the nightly reconcile cannot
  undo it:

      {"event_date": "2027-01-06", "decided_by_role": "maintainer", "note": "checked the Senate calendar"}

  The exporter uses that date (as `official`, with the session clock's session year) in place of
  the metadata's, which clears an upload guess, a needs-review hold or a missing date. A date after
  today still waits, and so does one more than a day after the upload. Something must agree with the
  date: the title's own date, the upload time (up to 30 days after it) or, for a clip, the day the
  video host lists. When all of them disagree it is most likely a typing mistake; if it is right all
  the same, add `"evidence_checked": true`. A file that is unreadable or misses a field holds the
  video, with the reason; a published video keeps its last version.
- **Listed, never guessed.** A finished video with no event date, an id that is not a YouTube id
  or a clip, no words, no Granicus view, or a private string in its metadata (a path, an email, a
  login word) is listed in `<folder>/unexportable.json` and on stdout with the reason (exit 1).
  Pending videos are listed there too, each with its reason.
- **Empty is not done.** An unset, missing or unreadable folder, an `out/` with no
  `<id>.meta.json` (an unmounted disk) or a missing Assembly root is exit 2 and writes nothing.
  The pipeline folder, the audio folder and each Assembly root count only with their
  `.pipeline-folder` marker (the same rule as the rest of the pipeline): `pipeline` in the pipeline
  folder, `audio` in the audio folder, `assembly` in each Assembly root
  (`echo assembly > <root>/.pipeline-folder` once, at install). An empty mount point has none.
- **Generations.** Each run that finds something new writes a whole new folder,
  `<folder>/mt-<New York date>-<commit sha7>` (`-2`, `-3` for a second one that day), in a hidden
  staging folder renamed into place, then `<folder>/LATEST`. Its manifest lists the full set of
  published recordings; the importer deletes what is not in it (contract:
  [transport, "Retraction"](../../docs/machine-transcripts-transport.md)). An unchanged file is
  linked from the last generation, not written again. A recording drops out (`retracted`, with
  the reason, in `unexportable.json`) only for a definite reason: its metadata is gone, its date
  is now held, or it became unexportable. A transient state (not marked done, a file still
  growing or copying, no upload time, a date-review file that cannot be used) keeps the last
  published file (`kept`), and so does a record whose `published_at`, `sha256_audio` or duration
  would change only because `info.json` or `media.json` is missing now: a published value is never
  replaced from a missing source. The baseline is the generation `LATEST` names; if `LATEST` is
  lost, the newest generation folder (by its manifest's `created_at`), and the run says so. If the
  published set cannot be known (an unreadable manifest), nothing can be counted as retracted, so
  the run is refused. Dropping at least 2 records and more than 5 or 20% of the last generation,
  or all of them, is refused too (exit 4, `WARN`) unless `--allow-mass-retract`. The manifest's
  `retracted` list names every drop and the generation it happened in, so a corpus that missed a
  generation is not stopped by drops that were already checked. A refused run
  writes only `unexportable.json` (the reason under `refused`); no generation, `LATEST` and
  `sittings.json` stay as they were. A run with nothing new and nothing retracted writes no generation.
  Older generations are kept. Import:
  `node scripts/import-machine-transcripts.js --db=<build copy> --dir=<folder>/$(cat <folder>/LATEST)`.
  Nothing here sends it anywhere. `scripts/publish-media-data.js` runs this export and publishes the
  result each night: [runbook](../../docs/runbooks/publish-media-data.md).
- **Fields.** Senate segments are the named turns in whole milliseconds, labeled
  `SPEAKER_<voice>`; a name only when it is set, is not a role (PRESIDING, SECRETARY, CHAIR,
  CLERK), and, for a guest, only the official spelling `verify_guests.py` verified. A turn longer than 30
  seconds is cut at a sentence end or a pause, never inside a bill number, so a link opens near the words.
  Assembly segments are the words grouped into sentences of at most about 30 seconds, with no speaker and
  never a name (#189). Text over 20,000 characters is cut at spaces. `made_at` is when `asr.json` was written (New York
  time); `pipeline_commit` comes from `PIPELINE_COMMIT` (else null). Duration: the Senate
  `info.json` or the clip's `media.json`, else the metadata's hours; never shorter than the last
  word or turn (speech past a listed length keeps its own speaker). `chunked` is true when
  `asr.json`'s `pieces` count is more than 1 (`LONG_AUDIO=pieces`). A word or turn ending more
  than 60 s (or 2%) past the known length makes the video unexportable (bad times, not a short
  length).
- **Sittings.** Recordings with the same chamber, date, kind and session type are one sitting when
  their title topics are the same words once continuation words and part numbers are dropped
  ("- Continued", "Pt. 2"), or when one's listed topics are among the other's ("Topic
  Health/Medicaid" and "- Health"), so the Senate's and the Assembly's videos of one joint
  hearing share a `sitting_id`, and "Education" and "Higher Education", "Aging" and "Health and
  Aging", "Cities 1" and "Cities 2" stay apart. A title with no topic joins only other such
  titles; on a day whose other sittings have a topic it is listed for a person to decide, unless that same
  recording was published before they came: then it stays (another video with the same title does not). A joint
  meeting of one house's committees ("Joint Senate Standing Committee Meeting") is that house's,
  and always a sitting apart from a meeting of one of those committees alone.
  Published ordinals never change (`<folder>/sittings.json`): a title seen before keeps its
  sitting, a bridging title ("Health/Medicaid") joins one sitting (the closest, else the earliest)
  and never merges two, and a new sitting that day takes the next ordinal. A `sittings.json` that
  is unreadable, the wrong shape, missing a published sitting, or missing once generations exist
  is exit 2; `--rebuild-sittings` builds it again from the last readable generation.
- **Exit codes** (the first that applies). 2 a folder unset, missing, unmarked or empty, or a bad
  `sittings.json`; 4 mass retraction or unknown baseline refused (`WARN`); 5 some finished videos
  unexportable and records retracted (both `WARN` lines); 1 some finished videos unexportable; 3
  records retracted, or every video pending (`WARN`); 0 done.
  `session_type` is the metadata's, else `regular`.
- **Never exported:** the pipeline's id, `clip_dir`, `caption_status`, `date_source`,
  `meta_version`, the metadata's year fields, any path or machine name.

Schedule: where the nightly publisher runs (`launchd/publish-media-data.plist.example`, 3:05 am), it runs this
export itself. Without it, `launchd/machine-transcript-export.plist.example` runs the export alone at 3:45 am, on the
main machine. `--home`/`SENATE_DIARIZE_HOME` and `--audio`/`SENATE_AUDIO_ROOT`
have no default. Copy
`export_transcripts.py`, `pieces.py`, `titles.py` and `pipeline/common/session_clock.py` next to the other scripts.
Tests: `python3 pipeline/audio/test_export_transcripts.py` (the cross-language test runs the Node
importer on the Python export; without `npm ci` it fails, `ALLOW_MISSING_TOOLS=1` skips it).

## Tests and the rehearsal (offline)

    python3 -m unittest discover -s pipeline/audio -p 'test_*.py'     # every test, a minute or two
    python3 pipeline/audio/rehearse.py                                # the scheduler rehearsal alone

`testkit.py` gives each test a scratch "home" with both folders, recording stubs first on `PATH`
for yt-dlp, rsync, git, gh, ssh, curl and notifications (`testkit_stub.py`), tiny generated
audio, a frozen New York clock (`PIPELINE_FAKE_NOW`, test-only) and no inherited credentials.
Inside `scratch.guard()` any write outside the scratch folder, any network connection, and any
real network tool raises an error. That guard covers only the test's own Python process, so every
real wrapper a test runs (`nightly.sh`, `download.py`, ...) runs inside the macOS sandbox
(`sandbox-exec`): it cannot write outside the scratch folder or open a network connection,
whatever it is configured to do. Without that sandbox (not macOS, so CI too) those tests are skipped
with the reason, never run in the open, and `rehearse.py` refuses to start. The tests inject the failures the nightly job has to survive:
a partial listing, a bot check, low disk, an unreadable folder, a failed transfer, an interruption
between steps, and two starts at once.

`rehearse.py` copies the real wrappers (`nightly.sh`, `discover.py`, `download.py`, `run_all.py`,
`dictionary_pr.sh`, ...) into a scratch home with stubbed model steps and runs `nightly.sh` end to
end on a pretend Jan 6, 2027: a first night, the same night again (no duplicates), a listing
timeout, a bot check, and two starts at once. Then the export: the night's videos go through
`export_transcripts.py`, the Node importer takes the generation into a scratch database (twice; the
second is a no-op), and the built MCP's machine-transcript query for `find_video_by_date`
(`dist/machineTranscripts.js`) answers for Jan 6 with "machine transcript" items: the Senate floor
day opening YouTube at the second, the joint hearing from either side, the Assembly clip with its
Granicus link. That query is asked of the built module, not over the MCP protocol, because the full
tool also asks the live API (only `scripts/rehearse-local-mcp.js` fakes it). Without node,
better-sqlite3 or `dist/` (`npm ci && npm run build`) the rehearsal fails; `ALLOW_MISSING_TOOLS=1`
skips those checks and says so (a laptop only, never CI). It prints
PASS or FAIL for each check.

`rehearse_rollover.py` (`npm run rehearse:rollover`, #198) runs the same night job on frozen clocks
around each Jan 1 (2027, 2028, 2029) and each term's first session day, under `TZ=UTC` and
`TZ=America/New_York`, end to end through the export, the import and the MCP's answer, twice (the
second run, with nothing new, must change nothing); then `rehearse.py` under each zone and the MCP
rehearsal. The yearly procedure is `docs/runbooks/legislature-rollover.md`.

`preflight.py` is the other half: checks that can only read one machine's own job settings. It
takes every path as an argument and runs by hand, never in CI (see its header).

`pipeline/common/revision_check.py` (#193) checks that the installed scripts are a reviewed
revision: `check --repo <checkout> --rev <revision> --install <script folder> --files
pipeline/audio/installed-files.txt [--record]` prints PASS or FAIL per file, and `--record` writes
`REVISION.json` when all pass. `nightly.sh` starts its log with `revision: nightly runs <revision>`
(or `UNCHECKED`) and each file's hash. Copy `revision_check.py` next to the other scripts.

## Running it every night

The main machine runs it: discovery, the Senate download (the YouTube login stays there) and
transcription. A helper machine never downloads from YouTube.

1. Pick the two folders and copy the scripts (with `folders.py` and `folders.sh`) into the scripts
   folder on the main machine. Mark each folder once, so a script can tell it is the right one and
   mounted: `echo pipeline > <scripts folder>/.pipeline-folder` and
   `echo audio > <audio folder>/.pipeline-folder`.
   nightly.sh starts the batch with the nightly job's own environment, so the batch settings
   (`ASSEMBLY`, and never `YEARS` or `SEND_TO` here) go in that job.
2. Copy `launchd/audio-nightly.plist.example` to `~/Library/LaunchAgents/<label>.plist`, using
   your own label in place of `org.example.audio-nightly`. In the job, set both folders:
   `SENATE_DIARIZE_HOME` (replace `PIPELINE_DIR`, the scripts folder) and `SENATE_AUDIO_ROOT`
   (replace `AUDIO_DIR`). To download signed in, set `COOKIES` to a cookie file kept outside the
   repo (mode 600); otherwise delete that key. Load it. Keep `AbandonProcessGroup` set: without it launchd stops the
   downloader and the batch when `nightly.sh` exits.
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`
   To look again late in the evening, for videos posted after the first run, also install
   `launchd/second-look.plist.example` (11 pm). `second_look.sh` waits until the evening's run is over, its
   batch too, then starts the same job again, so two runs never overlap. After three hours of waiting, after a
   STOP file ended the batch, or when a sleeping Mac wakes after 3 am, it leaves it: late videos wait for the next evening. It writes `second-look.json`, which the morning status reads as a `record` job.
3. Check the setup: `python3 preflight.py --jobs-dir <launchd folder> --archive-job <archive job>` (add
   `--transcribe-job <batch job>` if a separate batch job is installed). Every line should say PASS.
4. Test it now: `launchctl kickstart gui/$(id -u)/<label>`, then
   read `<SENATE_DIARIZE_HOME>/nightly.log`: one line per step, each with its result.

The dictionary step needs `gh` signed in on that machine. It clones hearings-transcripts to
`<SENATE_DIARIZE_HOME>/hearings-transcripts` on its first run (`HEARINGS_REPO` changes the place).

If YouTube shows a bot check while listing videos, that night's downloads are skipped and the
job exits 3. A listing failure exits 1 and logs `discovery: FAIL`; videos already queued still
download. Other exits: 2 a folder is missing, 5 the dictionary step failed, 6 the Assembly copy failed, 10
another nightly run is in discovery. The downloader and the batch run on after it ends, so their results are
only in `nightly.log`. The
guest-name check uses the floor and hearing transcripts already in `work/steno/` and
`work/hearings/`; refreshing those each night is not automated yet.

## A second machine, on demand

First read "Not solved" under "One finished list for every machine": two machines can still both deliver one
video when one stalls for over a day.

A second Mac can take some years so the batch goes faster. Nothing stays loaded: each step is its
own process, so the models leave memory between videos, and the batch holds nothing once it exits.

1. On the helper, make the scripts folder (`SENATE_DIARIZE_HOME`) with `out/`, `work/` and `models/`, copy the models,
   `work/steno/`, `work/senators.json` and `out/lib_floor.npz` from the main machine, and build the
   Python environment (`mlx-whisper sherpa-onnx soundfile scipy numpy scikit-learn`). The audio
   must be at `<SENATE_AUDIO_ROOT>/<year>/`. Mark both folders as on the main machine
   (`echo pipeline > .pipeline-folder` in the scripts folder, `echo audio > .pipeline-folder` in
   the audio folder).
2. Copy the main machine's `out/*.named.thr0.6.json` and `out/*.failed` to the helper, so it skips
   videos already done.
3. Set `SHARED` on both machines (the same folder): the main machine takes every year, and only
   the shared claims keep the two from working on the same video. A helper will not start
   without it. The main machine takes every year folder. It ignores `YEARS` and `years.txt` and says so in
   its log, so a stale setting can never hide a new year. Only a helper (with `SEND_TO`) uses
   `YEARS`; the years it leaves out are counted in its `unresolved:` line.
4. Install the on-demand job: copy `launchd/transcribe.plist.example` to
   `~/Library/LaunchAgents/<label>.plist` (your own label in place of `org.example.transcribe`),
   set both folders (`PIPELINE_DIR`, `AUDIO_DIR`), fill in `YEARS`, `MAIN_HOST`,
   `MAIN_PIPELINE_DIR` and `SHARED_FOLDER`, and load it once with `launchctl bootstrap gui/$(id -u) <that file>`. It never
   starts by itself.
5. Start it: `launchctl kickstart gui/$(id -u)/<label>`. It copies each
   finished video's `out/<id>.*` files to the main machine, which runs the guest and dictionary
   steps, and exits when its years are done.
6. Stop it early: `touch <SENATE_DIARIZE_HOME>/STOP` finishes the current video and exits.

If the main machine is still downloading those years, run `helper_loop.sh` instead of
`run_all.py` (point the job's `ProgramArguments` at `/bin/zsh helper_loop.sh` and add `MAIN`,
`MAIN_AUDIO_ROOT` and `MAIN_DIARIZE_HOME`, the main machine's folders; all three are required and
have no default, and a missing one stops it with exit 2 and the reason).
Every 15 minutes it copies new audio and the main machine's finished-video markers to the helper,
runs `run_all.py`, and stops once nothing is left and each year's `retry.log` on the main machine
says "<year> list finished". The same `STOP` file stops it.

Long hearings need a lot of memory: on a 16 GB helper, a 10.9-hour budget hearing stopped 40
seconds into transcription, and the next long one pushed free memory down to 7%. The example job sets `MAX_HOURS=8`, so the helper skips anything longer. Skipped videos are
never silent: each is written to `LONG_BACKLOG` (default `out/long-backlog.txt`) with its length
and audio path, for the machine that takes long videos, and counted in the `unresolved:` line.
`preflight.py` fails a job that sets `MAX_HOURS` without naming `LONG_BACKLOG`. A failed step now logs its exit code; "killed by signal 9" usually means the
system ran out of memory.

### What is used again, and what is not (#246)

- `work/<id>.wav.json` says which sound file a converted WAV came from (by content). Another file under
  the same id is converted and transcribed anew. A WAV with no such record is converted again: that takes seconds, and gives the same bytes, so saved pieces still count.
- The converted WAV is only for the steps to read, about 115 MB an hour. `run_all.py` removes it when the video is finished (or at its next start), and makes it
  again if a step needs it. It stays if the original is not there, or is not surely the file it was made from: it may be the only copy left.
  A WAV that does not match its own record (a conversion that was cut off) is made again. The original sound file is never touched. New voiceprints for a finished video are made only if its words name that
  very sound file; words from before this was recorded name none, so then a person starts it with `--redo`.
- `asr.json` names its sound file (`source_sha256`; a file of the same size and time is taken as the same one, not read again); the voiceprints and the named turns name the
  `asr.json` they were made from (`asr_sha256`), and `.seg.json` the `.npy` written with it. The batch
  uses a step's output again only while these fit. An unfinished video whose sound file was replaced is
  transcribed anew.
- A **finished** video whose sound file was replaced is not done again by itself: its published
  transcript, guest check and dictionary candidates belong to the old sound. It is listed as
  `sound_replaced` each night, the batch exits 7, the morning status warns, and the export holds it as
  pending, so what is published stays, until a person either puts the old file back or starts it. To
  start it, on the main machine:

  1. Put the new sound file in place, and for a Senate video its own `<id>.info.json` (the length is read
     there). For an Assembly clip, put the new `audio.mp3` with its own `media.json`: the export compares the
     two, and the command refuses a pair that does not fit.
  2. If a batch is running, let it end: the command does not run next to one. To end it early,
     `touch <SENATE_DIARIZE_HOME>/STOP` and wait. Not when none is running: that file would stop the next one.
  3. In `<SENATE_DIARIZE_HOME>`, with the nightly job's settings (`SENATE_DIARIZE_HOME`,
     `SENATE_AUDIO_ROOT`, `ASSEMBLY`):

         .venv/bin/python run_all.py --redo <id>

  4. If it was cut off, run it again from step 2. When it says "the next batch does it again", it is done.

  It moves the video's files to `out/replaced/<id>-<time>/` and deletes nothing. The next batch makes them
  anew.
- Finished files from before 2027 have no such records. They are taken as they are and never redone for it.
- Voiceprints are compared only with others of the same voice model (`model_sha256` in `.seg.json`,
  `_model` in a voiceprint library). A library made with another model is not used, and `run_all.log`
  says so; `name.py --save-lib` stops rather than mix two. Files with no record count as the TitaNet
  model used until now (`OLD_MODEL` in `name.py`), which made them all.
- An `[unclear]` marker gets no voiceprint. A long one, or one between two voices, is a turn with no voice
  and no name.

To keep a shared machine usable, set `MAX_RSS_GB` (for example `7`). Each step then runs in its
own process group, and if the group uses more memory than that (each process's memory footprint,
which includes GPU memory; RSS does not, #222), the step is stopped and the
video gets a `.toobig` marker. It is not marked as failed and is skipped on later runs, so a
machine with more memory can pick it up. Leave it unset to turn the cap off.

### Long videos in pieces (`LONG_AUDIO=pieces`, #195)

Why the long hearing ran out of memory: Whisper loads the whole file and builds a spectrogram of all
of it before it hears a word. Measured on generated audio (tone and noise, no speech) on a 16 GB
Apple Silicon machine, that first step alone peaks at about **2.4 GB per hour of audio** (1 h: 2.5
GB, 2 h: 4.9 GB), so a 10-hour hearing needs about 24 GB before the model loads. The voiceprint
step also read the whole file (2.4 GB for 10 hours).

With `LONG_AUDIO=pieces`, `asr.py` cuts audio longer than one piece into pieces (`PIECE_MINUTES`,
default 30) that share `OVERLAP_SECONDS` (default 30) with their neighbors, transcribes them one at
a time and joins the words (`pieces.py`):

- **Times** are shifted by each piece's start, so every time counts from the start of the video.
- **Overlap**: a word belongs to the piece whose own stretch holds its middle; the cut is in the
  middle of the overlap. A word both pieces heard is kept once. Where they heard different words, one
  piece's reading is kept whole, the clearer one, else the one on its own side of the cut (#246).
- **Sound but no words**: the piece is tried again from 7 s, then 15 s, earlier; if there is still nothing, it becomes one
  `[unclear]`. A silent piece stays empty.
- **A garbled piece start** (#221): Whisper sometimes garbles the first seconds of a piece (on one
  real hearing: nothing for 28 s, then 10 words at probability 0.000-0.002). Where one piece has
  no confident word (probability 0.05 or more) for 2 s or more of the shared audio and the other
  piece heard it confidently, the confident words win that stretch, and the doubtful ones are
  dropped only when something replaces them. A single doubtful word between confident ones keeps
  the midpoint rule.
- **Loops** (#221): a piece can also come out as a repetition loop at high probability ("roof"
  203 times at 17.7 words a second, or one 224-character "SIIII..." token). The rule
  (`pieces.find_loops`): one word or a phrase of up to 8 words repeated back to back at least 10
  times at 4 or more words a second, or one token that is not a number with more than 30 letters
  and digits or one letter 8 or more times in a row, whatever its probability. Real speech stays:
  in 191 real transcripts, back-to-back repeats reach 8 copies at most, and roll-call ayes come
  with names between them or about one a second.
  - Each loop in a new piece is transcribed again from 7 s, then 15 s, earlier. A retry that
    hears no loop, and words that are not just copies of those around it, replaces it.
  - A loop in one piece's shared audio hands the words run together with it to the other piece.
  - A loop nothing replaces becomes one `[unclear]` word (`"gap": true`) over its time, so the time
    is never dropped and the loop is never kept as text.
  - The output's `pieces.loops` counts loops found, fixed by a retry, and left as gaps.
  - Not covered: Whisper's slow "Thank you." every 30 s or so through long silences (about 0.1
    words a second); that is not a loop by this rule.
- **Speakers**: pieces never number speakers. Voiceprints come from the whole file, one per
  sentence, and `name.py` clusters them all together, so one person keeps one voice number across
  every cut.
- **Resume**: each finished piece is saved in `work/<id>.pieces/`. A run that fails or is stopped
  starts again at the first unsaved piece. Changed settings or a changed file use a new folder.
- **Disk**: one reused `current.wav` for the piece being transcribed.
- `MAX_HOURS` no longer skips anything while `LONG_AUDIO=pieces` is set.

`embed_sentences.py` now reads only each sentence's slice of the audio, whatever `LONG_AUDIO` says
(same samples, same voiceprints).

Measured (generated audio, 2026-12-22): peak memory footprint (macOS `/usr/bin/time -l`)

| Step | Before, 10 h | Pieces, 10 h |
|---|---|---|
| Load + spectrogram (no model) | about 24 GB (2.4 GB/h, measured at 1 h and 2 h) | 1.4 GB (one 30.5-minute piece) |
| Cut and join 20 pieces, model stubbed | - | 0.06 GB, 1.6 s |
| Voiceprints, model stubbed | 2.4 GB | 0.05 GB |
| Clustering in `name.py`, 15,000 sentences | 1.9 GB | 1.9 GB (grows with the square of the sentence count) |
| Whisper large-v3-turbo, real model, 65 minutes in 3 pieces | - | 5.5 GB, 3.8 min |

Measured on a real 8.4-hour hearing (2025 budget hearing, Human Services; 17 pieces), peak memory
footprint:

| Step | MLX cache uncapped | `MLX_CACHE_GB=0` (default now, #222) |
|---|---|---|
| `asr.py` | 12.4 GB, 40.5 min (RSS only 0.85 GB) | 2.8 GB, about 44 min |
| `embed_sentences.py` | 0.48 GB, 3.1 min | 0.50 GB, 3.2 min |
| `name.py` | 0.32 GB, 2 s | 0.32 GB, 2 s |

MLX keeps freed GPU buffers in a cache that RSS does not show; uncapped, it grew to 12.4 GB.
`asr.py` now caps it (`MLX_CACHE_GB`, default 0) and empties it after every Whisper pass: about 8%
slower, same words on a test piece. `MAX_RSS_GB` reads each process's memory footprint, which
includes GPU memory, so a cap of 7 GB is real.

Start it through launchd, not with `nohup` from a terminal or agent shell: a batch started that
way can end with the shell.

## Output

Per video: `out/<id>.asr.json` (words), `out/<id>.titanetsent.*` (voiceprints),
`out/<id>.named.thr0.6.json` (named speaker turns; each turn has `name_source`: `cue` or
`voiceprint`), `out/<id>.guests.json` (guest names: heard, official, source, page, line,
verified) and, for floor sessions, `out/<id>.dict.json` (dictionary candidates).

## Open decisions

- Long videos on a 16 GB machine are cut into pieces (`LONG_AUDIO=pieces`, #195). Hearings of up to 8.4 hours have
  run; a ten-hour one has not yet. To close #246 a person runs one from start to end and checks: it ends
  with every piece saved, memory stays under the limit, the last words fall at the end of the sound, times
  match the video near the start, middle and end, and no `[unclear]` covers speech.
