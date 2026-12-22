# Senate video audio: download, transcribe, name the speakers

Report generated 2026-12-18. Last revised 2026-12-19 (nightly job added).

A batch job that runs **outside** the MCP server. It downloads NY State Senate YouTube
audio, writes a local transcript with word times, groups the voices, and puts names on
them. The MCP server will only read its output (a later PR). Part of #153; this is the
groundwork for #155 step 2 (video times for each floor-transcript moment).

These are the working scripts as they ran on 2026-12-18, saved here so nothing is lost.
Machine names and the cookie file come from environment settings (see each script's header).
The two folders do too, read through `folders.py` (and `folders.sh` for the shell scripts):
`SENATE_AUDIO_ROOT` (downloaded audio, one folder per calendar year) and `SENATE_DIARIZE_HOME`
(the scripts, `out/`, `work/` and logs). Set both in the scheduled job: the shell scripts have no
default (since 2026-12-22) and stop with exit 2, saying why on stderr (and in `nightly.log` when
that folder is usable), when a folder is unset, missing or empty. An older job that relied on a
default must add both. In Python (`folders.py`) an unset folder falls back to a neutral
placeholder (`~/legislature-audio`, `~/legislature-pipeline`) only so that modules import; each
step then reports the folder missing. YouTube sign-in is used only when
`COOKIES` names a cookie file; there is no default. The scripts are not packaged or tested in CI yet. Nothing here is in the npm package.

## Why

BetaNYC is a nonprofit, and this is educational, non-commercial use of the Senate's public
proceedings. The official floor transcript has names but no video times. Committee
meetings have no transcript at all. Local transcription gives both.

## The steps

| Step | Script | What it does |
|---|---|---|
| 1. Download | `get_2025.sh`, `download_retry_v2.sh` | yt-dlp, audio only (`m4a`), one video at a time, random 5-10 min gap, stop at the first "confirm you're not a bot" and back off |
| 2. Words | `asr.py` | mlx-whisper `whisper-large-v3-turbo` on the Apple GPU, word timestamps |
| 2a. Assembly clips | `assembly.py`, `caption_offset.py` | Granicus archive audio instead of YouTube; queues clips with no usable captions; measures caption-to-audio offset (see "Assembly clips") |
| 3. Voiceprints | `embed_sentences.py` | one TitaNet voiceprint per spoken sentence (sherpa-onnx) |
| 4. Names | `name.py` | groups voices, then names them from (a) cues like "Thank you, Senator X", (b) the official floor transcript, aligned word by word, (c) a voiceprint library |
| 5. Guest names | `verify_guests.py` | checks each guest name (nominee, witness) against official lists; keeps the official spelling and its page and line, or marks the name unverified |
| 6. Dictionary candidates | `dictionary_candidates.py`, `export_dictionary.py`, `dictionary_pr.sh` | floor sessions: where Whisper's words differ from the official transcript, lists "heard X, record says Y" pairs; new repeated pairs go to a pull request on [hearings-transcripts](https://github.com/BetaNYC/hearings-transcripts) |
| Batch | `run_all.py` | runs 2-5 on every downloaded video: floor sessions first, newest first; uses the floor transcript when one exists for that date |
| Nightly | `nightly.sh` + `launchd/audio-nightly.plist.example` | 9:30 pm each night: adds this year's new channel videos to `<year>/urls.txt` (one page, no login), then starts the downloader and the batch if they are not already running. Log: `<SENATE_DIARIZE_HOME>/nightly.log` |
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
their guests stay unverified. The MCP should show only verified guest names; the rest as
"Witness" or "Nominee". Tests: `python3 pipeline/audio/test_verify_guests.py`.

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

Every video `run_all.py` finishes, fails or caps adds one line: id, chamber, kind, date, hours of
audio, minutes taken, result (`ok`, `failed`, `toobig`) and, on a failure, the step and the reason.
It is the record to learn from: which kinds of video fail, how long each kind takes per hour of
audio, and what to fix next.

## One finished list for every machine (`SHARED`)

On 2026-12-21 one machine re-transcribed about 61 videos another had already finished: each knew
only its own `out/` folder. Now `run_all.py` can share two lists through a folder every machine
reaches, such as the NAS (`SHARED=host:/path`, or a local path):

- `done/<id>`: finished on some machine. Each machine keeps a copy in `out/done/` and swaps new
  entries both ways before each video, so it skips anything finished anywhere. At start it adds
  everything it has already finished.
- `claims/<id>/<machine>`: a machine is working on it. The folder is made with `mkdir`, which only
  one machine can win. A machine that restarts picks its own claim back up; a claim older than
  24 hours (a machine that crashed or was turned off) can be taken over.

If the shared folder cannot be reached, the machine says so once in the log and keeps working
from its own copy. It uses plain `ssh` and `sh`, not `rsync`: a NAS's rsync service may refuse
connections. Tests: `python3 pipeline/audio/test_shared_state.py`.

## Running it every night

1. Pick the two folders and copy the scripts (with `folders.py` and `folders.sh`) into the
   scripts folder on the transcription machine.
2. Copy `launchd/audio-nightly.plist.example` to `~/Library/LaunchAgents/<label>.plist`, using
   your own label in place of `org.example.audio-nightly`. In the job, set both folders:
   `SENATE_DIARIZE_HOME` (replace `PIPELINE_DIR`, the scripts folder) and `SENATE_AUDIO_ROOT`
   (replace `AUDIO_DIR`). To download signed in, also add `COOKIES` with the path of a cookie
   file kept outside the repo (mode 600); without it the downloader runs with no sign-in and its
   log says so. Load it:
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`
3. Test it now: `launchctl kickstart gui/$(id -u)/<label>`, then read
   `<SENATE_DIARIZE_HOME>/nightly.log`.

The dictionary step needs `gh` signed in on that machine. It clones hearings-transcripts to
`<SENATE_DIARIZE_HOME>/hearings-transcripts` on its first run (`HEARINGS_REPO` changes the place).

If YouTube shows a bot check while listing videos, that night's downloads are skipped. The
guest-name check uses the floor and hearing transcripts already in `work/steno/` and
`work/hearings/`; refreshing those each night is not automated yet.

## A second machine, on demand

A second Mac can take some years so the batch goes faster. Nothing stays loaded: each step is its
own process, so the models leave memory between videos, and the batch holds nothing once it exits.

1. On the helper, make the scripts folder (`SENATE_DIARIZE_HOME`) with `out/`, `work/` and `models/`, copy the models,
   `work/steno/`, `work/members.json` and `out/lib_floor.npz` from the main machine, and build the
   Python environment (`mlx-whisper sherpa-onnx soundfile scipy numpy scikit-learn`). The audio
   must be at `<SENATE_AUDIO_ROOT>/<year>/`.
2. Copy the main machine's `out/*.named.thr0.6.json` and `out/*.failed` to the helper, so it skips
   videos already done.
3. On the main machine, put the years it keeps in `<SENATE_DIARIZE_HOME>/years.txt` (for example `2026`)
   and restart `run_all.py`.
4. Install the on-demand job: copy `launchd/transcribe.plist.example` to
   `~/Library/LaunchAgents/<label>.plist` (your own label in place of `org.example.transcribe`),
   set both folders (`PIPELINE_DIR`, `AUDIO_DIR`) and fill in `YEARS`, `MAIN_HOST` and
   `MAIN_PIPELINE_DIR`, and load it once with `launchctl bootstrap gui/$(id -u) <that file>`. It never
   starts by itself.
5. Start it: `launchctl kickstart gui/$(id -u)/<label>`. It copies each
   finished video's `out/<id>.*` files to the main machine, which runs the guest and dictionary
   steps, and exits when its years are done.
6. Stop it early: `touch <SENATE_DIARIZE_HOME>/STOP` finishes the current video and exits.

If the main machine is still downloading those years, run `helper_loop.sh` instead of
`run_all.py` (point the job's `ProgramArguments` at `/bin/zsh helper_loop.sh` and add `MAIN`; `MAIN_AUDIO_ROOT` and `MAIN_DIARIZE_HOME` name the main machine's folders
when they differ from the helper's).
Every 15 minutes it copies new audio and the main machine's finished-video markers to the helper,
runs `run_all.py`, and stops once nothing is left and each year's `retry.log` on the main machine
says "<year> list finished". The same `STOP` file stops it.

Long hearings need a lot of memory: on a 16 GB helper, a 10.9-hour budget hearing stopped 40
seconds into transcription, and the next long one pushed free memory down to 7%. The example job sets `MAX_HOURS=8`, so the helper skips anything longer and the main
machine picks it up. A failed step now logs its exit code; "killed by signal 9" usually means the
system ran out of memory.

To keep a shared machine usable, set `MAX_RSS_GB` (for example `7`). Each step then runs in its
own process group, and if the group uses more memory than that, the step is stopped and the
video gets a `.toobig` marker. It is not marked as failed and is skipped on later runs, so a
machine with more memory can pick it up. Leave it unset to turn the cap off.

Start it through launchd, not with `nohup` from a terminal or agent shell: a batch started that
way can end with the shell.

## Output

Per video: `out/<id>.asr.json` (words), `out/<id>.titanetsent.*` (voiceprints),
`out/<id>.named.thr0.6.json` (named speaker turns; each turn has `name_source`: `cue` or
`voiceprint`), `out/<id>.guests.json` (guest names: heard, official, source, page, line,
verified) and, for floor sessions, `out/<id>.dict.json` (dictionary candidates). Planned table for the MCP:
`video_turns(video_id, start_s, end_s, name, name_source, confidence, text)`.

## Open decisions

- Plan (2026-12-18, to confirm when the MCP read side is built): show guest names only when verified (step 5).
- Paths, packaging and tests before this becomes a scheduled job.
