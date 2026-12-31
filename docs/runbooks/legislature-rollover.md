# The Legislature rollover: Jan 1 and the first session day

Issue #198 (WS6), with #193 item 4 (the revision check). Use this every January: Jan 1, 2027 (the
2027-2028 Legislature starts), Jan 1, 2028 (its second year), Jan 1, 2029 (the 2029-2030
Legislature), and every term after. It is read-only on the hosts: it starts no deploy, loads or
unloads no scheduled job and posts nothing. Each of those needs the operator's approval first.

## Words

- **Session year**: the data key for a Legislature, always its odd start year. The 2027-2028
  Legislature is session year 2027, from Jan 1, 2027 to Dec 31, 2028, New York time.
- **First year / second year of the term** (`term_year` 1 or 2): 2027 / 2028.
- **Calendar year**: the plain year of a date. Our folders, floor transcripts, calendars and
  agendas use it. Never call it bare "year".
- **Session day**: a day a house is scheduled to sit.
- **Machine transcript**: our speech-to-text output, labeled as such. Never the official record,
  never "transcript" alone.
- **Generation**: one corpus release (`build_id`) or one machine-transcript export folder
  (`mt-<date>-<sha7>`). **Pending ids**: source ids found but not yet searchable.

## What changes on each Jan 1

| Jan 1 of | Session year (default) | `term_year` | First session day | What else |
|---|---|---|---|---|
| 2027 | 2025 → **2027** | 1 | Wed Jan 6, 2027 (published) | Bill numbers restart. Members get new session ids |
| 2028 | stays **2027** | 2 | Wed Jan 5, 2028 (computed: the first Wednesday after the first Monday) | Nothing dies; bills keep their numbers. Calendar and agenda numbers restart (per calendar year). Calendar-year folders roll to 2028 |
| 2029 | 2027 → **2029** | 1 | Wed Jan 3, 2029 (computed) | All 2027-2028 bills died on Dec 31, 2028. Bills prefiled since Nov 15, 2028 already carry session 2029: their session comes from the bill's own field, never from today's date |

Every record keeps the date it happened. A video of Dec 31, 2026 found on Jan 1, 2027 is calendar
year 2026, session year 2025, and is filed under 2026. Nothing moves between folders.

## Before Dec 31: rehearse

On a development checkout of the code that will be running (the reviewed revision):

    npm ci
    npm run rehearse:rollover

It runs, offline and in scratch folders, under `TZ=UTC` and `TZ=America/New_York`:

- the rollover scenarios (`pipeline/audio/rehearse_rollover.py`): the night job on frozen clocks
  half an hour either side of New York midnight on Dec 31, 2026 / Jan 1, 2027, Dec 31, 2027 /
  Jan 1, 2028 and Dec 31, 2028 / Jan 1, 2029, plus Jan 6, 2027 21:00 and Jan 7, 2027 05:00. The
  default session year changes only at New York midnight; a video titled with the day before keeps
  its own calendar and session year; a video titled Jan 6, 2027 already listed on Dec 31 is filed
  under 2027 (never 2025-2026) and the export holds it back until its day. For each term's first session day (Jan 6, 2027; Jan 5, 2028;
  Jan 3, 2029) the Senate floor video and the Assembly floor clip are captured, transcribed
  (stubbed), exported at 05:00, imported and answered by the MCP as "machine transcript" items of
  the right session year; then a second night and morning with nothing new both exit 0 and change
  nothing;
- the scheduler rehearsal (`pipeline/audio/rehearse.py`) under each zone;
- the MCP rehearsal (`scripts/rehearse-local-mcp.js`, full form): import, the nightly bill sync
  (`scripts/sync.js`) on Dec 30, 2026, Jan 1, 2027 and Jan 6, 2027 against a fake update feed
  (prefiled 2027 bills land under session 2027, never 2025), package, install, ask, refuse, roll
  back, on every rollover clock above.

Without node, better-sqlite3 or a built `dist/` the import and MCP checks FAIL; they are never
skipped.

It must end with `0 failed` and exit 0. A FAIL is fixed before Jan 1, or written in the issue with
its reason.

## Before Dec 31: check each machine (preflight and revision check)

On each machine that runs a night job, by hand. These read settings and files; they change
nothing except the revision record when asked to write it.

1. **Audio jobs**: `python3 pipeline/audio/preflight.py --transcribe-job <batch job> --jobs-dir
   <scheduled job folder> --archive-job <archive job>` (see its header; `--role helper` on the
   helper machine). Every line PASS, except `mirror_year`, which fails from Jan 1 until the first
   session day of the new calendar year is archived. That one is expected. With `ASSEMBLY_ARCHIVE`
   set, the nightly job adds that folder by itself the night after.
2. **Assembly archive job**: `python3 pipeline/archive/preflight.py --job <archive job>
   --mirror <the transcriber's copy> --root <archive root> --stage <staging folder>` (`hearing_view`,
   `mirror_year`, `free_space`).
3. **Revision check**: the installed scripts are the reviewed revision, file by file:

       python3 pipeline/common/revision_check.py check --repo <checkout> --rev <reviewed revision> \
           --install <the jobs' script folder> --files pipeline/audio/installed-files.txt --record

   It prints the full revision, then PASS or FAIL per file, and exits 1 on any FAIL. `--record`
   writes `REVISION.json` in the script folder only when every file passes. From then on each
   night's `nightly.log` starts with `revision: nightly runs <revision>` and one line per file,
   marked `CHANGED since the revision check` if someone edits a copy by hand. `UNCHECKED` means
   no record was written yet. The archive job has no such file list.
4. **Morning status**: add the new year's session days to each chamber's list (`session_days` in
   `morning.json`, [how](../../pipeline/status/README.md#session-days)). The check cannot see a day that is on no list.

## Jan 1: the rollover check (read-only)

Do this after the night run that crosses midnight, any time on Jan 1. Two questions, kept apart:

**A. Did our side roll over?** (the resolved default session year)

1. Ask the MCP `get_bill` for a bill number with no session year (for example S1). The answer
   must be for session year 2027 on Jan 1, 2027 (2027 on Jan 1, 2028; 2029 on Jan 1, 2029). It
   may be "not found": that answers question B, not this one. An answer for the old session year
   is a failure of ours.
2. `find_bill_video` with no session year: the answer names the same session year.
3. `about_data`: the release named is the one the nightly refresh should have built (its date is
   last night's).
4. On the main machine, `nightly.log` for the run that crossed midnight: every step logged, no
   FAIL line, and `revision:` lines that match the recorded revision. A video found after midnight
   with an undated title is filed under the new calendar year; one titled Dec 31 stays in the old
   calendar year.

**B. Has the Legislature published anything yet?** (upstream publication)

5. Jan 1 is a holiday. Open Legislation may have no bills, members or calendars for the new
   session year yet, and that is not our failure. For every absent item, write down why it is
   absent: not published upstream yet (say how you checked, for example the Open Legislation
   site shows no bills for the session), held back by our coverage rules (name the rule), or
   unknown (an open question for the first session day). An absence with no explanation is
   treated as a failure until explained.
6. In the second year (Jan 1, 2028) the same bills must still answer, with their 2027 session
   year: nothing dies at the year change. Calendar 1 of 2028 is a new calendar of session year
   2027.

Write the result (pass, or each failure with both the expected and the actual answer) in the
year's rollover issue.

## Before relying on capture: two scheduled runs

Capture is relied on only after **two consecutive scheduled night runs**, the second with nothing
new, both finished, and the second changed nothing. `nightly.sh` exits once its steps are started,
so its exit code is not the night's result: the downloader and the batch run on in the background
and each logs its own result in `nightly.log` when it ends. For each night look for
`download: finished` and `batch: finished` (anything else, such as "some videos still pending or
unresolved" or "FAILED", is not a finished night) and no `FAIL` line. On the second night there are
no new list entries or downloads, the morning export says `nothing new`, and the import says
`imported 0`. The rehearsal
proves this offline; the real nights prove it on the machine. Over the holidays the second run is
usually the quiet one.

## First session day, next morning at 09:00 (Jan 7, 2027; Jan 6, 2028; Jan 4, 2029)

1. **Every scheduled sitting is accounted for.** From the session-day list, the first session day
   has a Senate floor sitting and an Assembly floor sitting. For each, one of:
   saved and transcribed and searchable; saved and still waiting (say which step: download,
   transcription, export, import); or not posted by the house yet (say how you checked). The
   morning status does not say so yet: it fails a listed session day only from the second morning
   after it (Jan 8, 2027), until that chamber's transcript, or the Assembly's captions, are here.
2. **Retrieval is proven for what is available.** `find_video_by_date` for the first session day
   returns the official events and, for each saved recording, a "machine transcript" item of the
   new session year (2027 / 2027 / 2029), labeled as BetaNYC's, not an official record. Open one
   link: the Senate one opens YouTube at the second the speech starts; the Assembly one gives the
   Granicus clip and its offset.
3. **The night's records agree.** The night's `unresolved:` line in `run_all.log` lists nothing
   failed; `unexportable.json` from the morning export lists no first-session-day recording; the
   import line says `rejected 0`.
4. Joint budget hearings come later (February); they are checked the same way when they happen,
   from both chambers.

## February: the audit of late transcripts (read-only)

Once, after the new Legislature is seated, on a copy of the newest corpus:

    NYS_CORPUS_DB=<corpus.db> node scripts/audit-late-transcripts.js

It lists, by session year, each floor day with a recording and no official transcript, and why. It asks no
website anything. The weekly build looks back 194 days by itself. The look back can find only days the copy holds
a floor vote of; the audit marks each day "can find" or "cannot find". When there are older days it can find,
the audit prints the command that asks the Assembly's site for them, and how many pages that is. Run that only
on purpose, and never while a corpus build is running.

After February 15 of 2027, also remove the two seating-window schedule lines from `corpus-build.yml` (README,
"New session (January 2027)").

## On any failure: stop, keep the pending ids, roll back

1. **Stop making it worse.** Do not start another import or corpus install. To pause a scheduled
   job, ask the operator: loading and unloading jobs needs their approval.
2. **Keep the pending ids.** Nothing in this runbook deletes them. They are: each calendar year's
   `urls.txt` (found, not yet downloaded), `attempts.json` (retry counts) and `unresolved.txt`
   (left for a person), `discovery.json`'s `unconfirmed` list, the batch's `out/unresolved.json`,
   and the export's `unexportable.json` and `pending` list. Copy them to a dated folder outside the
   job folders before changing anything.
3. **Roll back the code/data pair** per
   [corpus-read-back-and-rollback.md](corpus-read-back-and-rollback.md): point `corpus.db` back
   at the previous generation and the previous server version together, restart, read back.
   For the night jobs, reinstall the last revision that passed the revision check and run the
   check again with `--record`.
4. **Replay** the pending ids after the fix passes `npm run rehearse:rollover` and the read-back.
5. Write down what failed, with both answers, in the year's rollover issue.

## Next time

Each year, before Dec 31: confirm the first session day from the published session calendar (the
dates for 2028 and 2029 above are computed), run the rehearsal, run the preflights and the
revision check, and keep this runbook's tables current. The rehearsal's clocks and first session
days live in `pipeline/audio/rehearse_rollover.py` (`CLOCKS`, `TERMS`) and
`scripts/rehearse-local-mcp.js` (`CLOCKS`); add the next term there. Adding clocks or checks changes
how many PASS lines each child rehearsal prints: update `EXPECTED_CHECKS` in
`rehearse_rollover.py` in the same change (a child that passes with fewer checks fails on purpose).
Missing node, better-sqlite3 or zstd fails the rehearsals and their tests; `ALLOW_MISSING_TOOLS=1`
makes those a skip on a laptop only.
