# Changelog

All notable changes to `@betanyc/nys-openlegislation-mcp` are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **Governor's news** (#300): the corpus build now reads the full text of items dated before 2027 too, 500 a day, those in
  English first. `search_state_news` says how many items from the dates searched still have only a title and summary.

## [4.5.0] - 2027-01-01

### Added

- **`find_executive_orders`** (#297): governors' executive orders from governor.ny.gov. Search them by words, or read one
  by number with its full text and the orders that extend it. Every order of Governor Hochul; of earlier governors, the
  105 PDFs her site links.
- **`search_state_news`** (#300, #303): the Governor's press releases and statements, and the Assembly's posts, by words,
  source, dates, type and language. The Governor's items have their full text from 2027 on, older ones the title and
  summary; the Assembly's start in July 2026. The Senate's website does not let programs read it: the answer says so
  and links to its news page.
- **`get_state_holidays`** (#298): the Department of Civil Service's holiday calendar for State employees, by year or date,
  with its footnotes. `get_legislature_schedule` names a State holiday in its range as `stateHolidays`.
- `scripts/fetch-state-sites.js` reads those pages into the local copy, gently, and the corpus build runs it every day.
  The freshness watcher reports one that is more than 9 days old; a build does not wait for it. Corpus schema 7.
- **`rules/`: an archive of the Senate and Assembly rules.** Current and past rules of both
  houses as published (Internet Archive captures back to 1995-96 for the Senate and 2001-02 for
  the Assembly), the adopting resolutions and the `CMS`/`CMA` law snapshots from Open Legislation,
  each with a `source.json` giving its provenance. The 2025-26 rules of both houses are converted
  to Markdown for comparison with the 2027-28 rules. Not used by any tool, and not in the npm
  package.

### Fixed

- **A phrase in a law is found when it runs over a line's end** (#299). `search` with type `laws` and `"clean air and water"`
  found nothing, though Article I, section 19 of the State Constitution says it: the Senate's index sticks each line
  break to the next word. Each quoted phrase is now also looked for with a break between its words. A search that
  finds nothing says that this does not show the law does not say it.
- **`AND NOT` leaves out what it should in the local copy.** `search_bills` with a local copy took `tax AND NOT income` as
  both words: it gave the bills the search was to leave out. So did `-"income tax"` and `-(income OR sales)`, and
  `tax OR NOT income` was read as `tax NOT income`, and `tax -income credit` as "tax, but not income with credit".
  `!`, `&&` and `||` are now read as NOT, AND and OR.

### Changed

- `get_law_tree`, `get_law_section` and `search` say that the State Constitution is law_id `CNS` (#299).

## [4.4.1] - 2027-01-01

### Fixed

- **A bill of the last session asked for without a year is pointed to.** From January 1, 2027 a bill number alone asks
  the 2027 session, so S6995 of 2025 was "not found" and had no video. When the local copy has the number in the
  session before and not in the current one, the answer's last block says so and to ask again with `session_year` 2025.
  The older bill is never given in its place.
- **Three more empty answers in a new session name the last one to try.** With no `session_year`, `get_committee` for a
  Senate committee not yet named, `get_committee_meetings` for an Assembly committee with no meetings yet, and
  `search_remarks` with nothing said yet now say they asked the current session, and to try 2025.
- **The first corpus build of a new session downloads only that session's lobbying registrations.** On January 1, 2027
  the new period was missing from the copy, so every period since 2019 was downloaded again, and one server error from
  data.ny.gov stopped the build. Periods that have not changed are now left alone, and an HTTP 500 is asked again like
  the other server errors. In the repository's scripts only, not the package.

### Changed

- **A second look for new videos, late the same evening.** `second_look.sh` waits until the evening's run is over, then
  starts the nightly job again. The morning status counts what both runs found and downloaded, and tells what went
  wrong in either. In the repository's scripts only, not the package.
- **The transcriber clears each converted sound file when its video is finished.** They were kept for no use, about
  100 GB. The original stays, and a step that needs the converted one makes it again. One whose original is missing or
  is another recording is kept, and voiceprints are only made from a converted file that is proven to be the one the
  words came from. In the repository's scripts only.

## [4.4.0] - 2026-12-31

### Changed in the answers

- **Every bill answer links the bill itself.** The last lines of an answer named the source with the link of the
  Open Legislation home page, and an assistant gave that link as the bill's (reported for S7694). Answers about one
  bill, law section or Assembly committee now say `Link to this record:` with that record's own page, above the
  source line, and a list says to use each result's own `url`. `get_bill_votes` gains `url`. Bills answered from
  the local copy had no `url` at all in `get_bill`, `search_bills` and `list_bills`; they have it now.
- **The JSON of a data answer is now alone in its first text block** (#140), so a program can parse it as it is. The
  source lines, which followed it after a `---` line, are the second block, also when the answer is cut to fit the
  size limit. The three shared tools (`whats_changed`, `about_betanyc`, `about_data`) keep their own format. An
  error is plain sentences marked `isError`, not JSON. A notice from BetaNYC, when there is one, is a last block on
  any of them. **If you built on this server: read every text block, not only the first.** The source, the date
  and the paging line are no longer in the first one.
- **Each answer names only what BetaNYC did to that answer** (#52). The source line listed every change BetaNYC may
  make to any answer, so a law section spoke of vote lists. It now says only what applies, such as "links to
  nysenate.gov". `about_data` keeps the full list, and an answer cut to fit says so in its last lines too.
- **The `\n` markers in law text are said to be the Senate's own** (#51): in `get_law_section`'s description, and in
  `betanyc.note` when the text shown has any. The text itself is unchanged.

### Added

- **Assembly floor transcripts that post late are found (#203).** The Assembly posts them a median 15 days after the
  day, and up to 173, often after BetaNYC read the bill's page. The weekly corpus build now looks again, one page for
  each floor day still without a link. `scripts/audit-late-transcripts.js` lists the days with a recording and no
  official transcript, by session year. In the repository's scripts only, not the package.
- **`list_bills` lists the bills now in, or held in, a committee** (#131): give `committee` and `chamber`. It covers both
  houses and every session in the local copy, latest move first, and says as of when. Each bill has its last action,
  and says when this committee held or defeated it.
- **`get_member_bills` gives a member's voting record** (#127): `role: "voter"`, or a `vote` (aye, nay, excused,
  absent, or for senators abstained). Each bill lists every vote the member cast on it, in committee and on the floor. A senator's record is
  complete as far as the Senate's API goes, and needs an API key. An Assemblymember's comes from BetaNYC's copy of
  nyassembly.gov, and the answer says how many roll calls that copy has and which names could not be matched.
  `get_member_profile` links it.
- **`find_bill_video` opens Senate video at the second a bill comes up** (#181, #182, #184), even where the machine
  transcript misheard the bill's number: S8646A's debate of January 12, 2026 now has a link. Each floor moment has its own
  `video`, found by lining up the official transcript with BetaNYC's machine transcript of the same video. A
  committee meeting's link opens where the chair takes up the bill. `sure` says how good the match is, and an unsure time is not
  given. Seven moments checked by a person are now a test, each within 30 seconds (#160). See
  [docs/moment-times.md](docs/moment-times.md).
- `get_legislature_schedule` lists Senate committee meetings, from the Senate's agendas in the local copy, next to
  the session days, hearings and Assembly agendas (BetaNYC/mcp-server#185). Each notice
  has its time, place, chair, notes, bill count and agenda number for `get_agenda`, and names any newer notice, which
  can move or postpone the meeting. When the copy has only a summary of an agenda, the answer names it.

### Documentation

- **The docs match what runs (#204)**: which tools need an API key, that corpus publishing is on, how the machine transcripts and
  captions reach the corpus, the January 2027 steps, and the pipelines' exit codes. `about_data` now says which text is made by a
  machine and not official, that a corpus can be installed from a data release, and how late the Assembly posts its transcripts.

### Security

- **zod 4.6.7** (was 3.25), for a high-severity advisory: a very long list in a tool's input could use up the server's
  memory (GHSA-mrhx-c7xc-m3w5). The tools' inputs and the wording of their errors are the same, but a year
  such as 1.5 now gets its sentence once, not twice. Needs
  `@modelcontextprotocol/sdk` 1.23.0 or newer, the first that works with zod 4.

### Fixed

- **A refusal by the Assembly's site ends its part of the whole corpus build.** After a 403, a 429 or a robot check in
  one step, the later Assembly steps still asked. Now they do not. It stays a warning, and the Senate's data is
  published. In the repository's workflow only, not the package.
- **`get_law_tree` with an enormous `depth` no longer freezes the server.** A depth of 10^16 or more started a count that
  never ended. The depth is now capped at the law's own, and the usual
  size limit applies.
- **The list of misheard words for a person to check holds less noise (#250, #166, #167).** One number written two
  ways ("7158 A" and "Print 7158A"), grammar pairs and phrases cut in the middle are left out. Legislators' names keep
  the hyphens and apostrophes of `terms.csv`. A row a person respelled is not added again, and nothing is added while
  the record of past rows is missing. In the repository's scripts only, not the package.
- **A rollback can no longer point the live copy at the wrong file.** `corpus-release.js swap` took any file beside
  `corpus.db`, such as the manifest, and then no question could be answered. It now opens the
  file first, and takes only a whole corpus. The README gives the right file name, `<build_id>.db`.
- **The January rollover rehearsal fails when a night job fails.** It passed as long as the downloader and the batch
  ended, whatever their result. Each night must now say "finished", the morning export must be clean, and the
  rehearsal asks the server itself for the first session day's machine transcript (#209). In the
  repository's scripts only, not the package.
- **A published recording with a plain title stays public (#209).** A title such as "New York State Senate Public
  Hearing" was taken back when a second hearing, with a subject in its title, was added for the same day.
- **A joint meeting of two or more Senate committees is a Senate meeting (#241).** Its machine transcript was filed
  under both the Senate and the Assembly. Now it is the Senate's, apart from a meeting one of those committees held
  alone that day, and every committee its title names points to the video, not only the first. A joint legislative
  hearing stays under both houses. The 11 recordings already published change with the next export.
- **The count on a Senate floor moment is the one read aloud for that bill** (`result` in `moments`, `find_bill_video`).
  A bill could get the count of the next bill, when the chair read that one or the clerk corrected a reading, or a
  nomination's later that day: S8272 was read out as 60 to 0 on May 13, 2026, and was given as 54 to 6. The clerk's
  corrections now count too: when "Ayes, 61" is followed by "Excuse me. Ayes, 60. Nays, 1", the last count is
  given. In 134 floor transcripts from 2025 and 2026, 43 of 3,853 readings had another bill's count or one the clerk
  corrected, and 13 readings were missing. **The official roll call can still differ** from what was read aloud, and
  the answer now says so: `get_bill_votes` has the official one.
- **Finder fixes from the last review round that never reached this version.**
  - `find_bill_video`: when the Senate's list of a year's transcripts is asked (the local copy lacks one of the bill's
    days), a second sitting on a day the copy has is now added too. When the copy has every day, the list is not asked,
    as before. A sitting whose transcript reads the bill no longer says it is "not known to name the bill".
  - Floor moments: "Senate Print 1-A of 2025" and "Senate Print 1, which we passed in June 2025" are the 2025 bill, not
    this session's; a number read with no house named never takes the house of the next bill's sponsor.
  - `search_remarks`: with `until`, a page of later matches no longer hides an earlier one; a transcript that comes back
    with no text is named as not read; matches left unread after three pages are said.
  - A search that answers one page and then fails names both of its sources, marked partial.
  - A transcript link of an unknown kind on an Assembly bill page is set aside for a person to see, not dropped.
- **Long videos cut into 30-minute pieces join up correctly.** Where two pieces heard the same words
  differently, the join could mix the two ("I cannot vote" could lose its "cannot"), swap words, or keep
  made-up text over clear speech. It now keeps one piece's reading whole, the clearer one, in spoken order. A
  repeated-phrase error counts as fixed only when real words replace it, and what is still missing is marked
  `[unclear]`. A piece with sound but no words is tried again, then marked, never skipped silently. In the
  repository's scripts only, not the package.
- **The morning check no longer calls a night failed when an earlier transcription batch did the work.** A batch
  still running at the nightly's start takes the new videos too. The check now looks at how that batch ended: OK if
  it finished, still running if it holds its lock, a failure if it failed or ended with no end line. A batch
  ended early by a STOP file is now a warning, not OK. In the
  repository's scripts only, not the package.
- **The nightly download no longer loses videos or calls an unfinished night finished.** Discovery saves its new
  videos before listing them, so a crash cannot hide older ones, and it closes a gap of more than 600 videos the same
  night. The downloader reports a list that went missing, a video added while it ran, a saved video without its
  details file, and every video that ran out of tries, whatever stopped it. Stopping it also stops the download it
  started. In the repository's scripts only, not the package.
- **The transcription batch checks that a video is really finished, and says when a night is not.** One good file no
  longer hides missing ones, a saved video without its details file is reported, and a half-finished video marked
  done is repaired. Failed videos and failed name checks are listed the same night, and the batch then ends with its
  own exit code (7) instead of "all done". Two machines can no longer both take over one video, and a helper leaves finished videos alone. The pipeline's
  tests now run in CI. In the repository's scripts only, not the package.
- **A replaced recording is noticed.** The batch used the old sound, words and voices when a video's sound file was
  replaced under the same id. Each step now records what it was made from. An unfinished video is transcribed anew;
  a finished one is reported and not published with the new sound's details, and a person starts it with
  `run_all.py --redo <id>`. Finished videos from before are left as they are. `[unclear]` markers no longer get a voice of their own, and voiceprints of two different voice
  models are never compared. In the repository's scripts only, not the package.
- **The morning check reads the right night.** The end of last night's download no longer hides that tonight's died.
  Each nightly run now marks its log lines with its own id, so an end line is matched to its run. A download hung since
  an earlier night is a failure every morning.
  One long video is a warning while the batch holds its lock, and a failure once the batch wrote nothing for a day. A
  night on which no download worked is a warning. A second start that stopped at
  once no longer leaves a warning, and one bad Assembly clip file no longer stops the day check or the batch. In
  the repository's scripts only, not the package.

## [4.3.0] - 2026-12-29

Moves to BetaNYC's shared module 1.8.0.

### Changed in the answers

- `about_data` with no topic is a short list when the full answer is large, because one AI app showed nothing at all for a large answer. `topic` gives one source in full; `topic: "all"` gives every source in full.
- `whats_changed` with no filter and no limit gives the newest entries that fit in 8 KB. It says how many older ones there are, how many of them are corrections, and how to get them.
- News and new-version notes are shown again on the next answer when the one that had them was over 40,000 bytes. The new-version note says how to update.

### Added

- **Short notes from BetaNYC in copies run on a person's own computer** (BetaNYC/mcp-server#158), from the
  public list [mcp-notices](https://github.com/BetaNYC/mcp-notices). Urgent notes go on every answer, errors
  included, as a last text block. News and new-version notes show once per connection, on the first answer after
  the list has been read, and in `about_betanyc`. `BETANYC_NOTICES` is `all` (the default), `urgent` or `off`;
  `off` makes no request. The list is read in the background, at most once an hour. The data in an answer is
  unchanged.
- **New Assembly videos with no usable captions are transcribed without help** (#242). The nightly job copies
  their sound from the archive on another machine over ssh first (`pipeline/audio/assembly_fetch.py`), so a
  scheduled job needs no access to a network drive. In the repository's scripts only, not the package.
- **The nightly publisher can read an archive on another machine** (#192): `--archive=HOST:/folder` copies the
  captions and index over ssh first, so a scheduled job needs no access to a network drive. In the repository's
  scripts only, not the package.

### Fixed

- **A bill read with only its chamber and number is found in the machine transcripts** (#248). "Assembly 9361,
  calendar number 716" (the Assembly floor, 2011 to 2016) and "Senate 4867A by Senator Fahey" (many Senate
  committees, 2025 and 2026) have no "Bill" or "Number", so `find_bill_video` and `find_bill_discussion` missed
  them. They count now when a calendar number, a Rules Report, a sponsor or "an act" comes right after. "Assembly
  94-51, calendar number 735" is read as A9451.
- **The morning status no longer calls a long Assembly archive run dead** (#178). A backlog run takes days and writes
  its record only at the end, so the 5 am check reported "did not run" while it was saving videos. With `run_log`, a
  run still saving clips is OK; one that is stuck, or restarts without saving, still fails. In the repository's
  scripts only, not the package.
- **Assembly archive: a blocked network drive sends it to the holding folder** (#178). The scheduler
  tested the drive from its shell, but macOS allows network drives per program, so the test passed while the
  archive program hung and every run stopped with exit 7. The program now does the test (`--probe`). In the
  repository's scripts only, not the package.
- **A network drive that drops out can no longer make a video disappear from a captions release** (#192).
  `scripts/export-assembly-captions.js` read "cannot be reached" as "not there" and left the video out; now the
  export stops and nothing is written. A video with no usable audio file gets its length from the video file, and
  one still being saved is judged by the length the Assembly lists. In the repository's scripts only, not the package.

## [4.2.0] - 2026-12-25

### Added

- **Search a bill by its Senate or its Assembly number** (#180). `find_bill_video` and `find_bill_discussion`
  search every number a bill goes by, in both houses, whichever one is given: its "same as" bills and the bill
  substituted for it, followed both ways (`src/billFamily.ts`). A10221 found nothing before; it now finds the
  Senate's votes on S8646A. New `same_bill` field; what comes from another number is marked. Asking by any of a bill's
  numbers gives the same events.
- **The Assembly's own video captions and video index, from 2025 on** (#183). `find_bill_video` gives
  an Assembly floor session a link that opens where the bill is taken up, from the Assembly's index of
  its video, and lists passages of the Assembly's captions that name the bill, hearings included, in a
  new `assembly_captions` field. `find_video_by_date` lists the day's Assembly videos with the bills
  taken up and their times. `scripts/export-assembly-captions.js` and `scripts/import-assembly-captions.js`
  move them from the video archive to the corpus; `corpus-build.yml` loads the newest `cap-*` release.
  New `about_data` topic `assembly-captions`; corpus schema version 5. See `docs/assembly-captions.md`.
- **New machine transcripts and Assembly captions can publish themselves** (#192). `scripts/publish-media-data.js` exports,
  compares with the newest release, packs, tries the import on a scratch database, uploads a draft, checks it, and only
  then makes it public. A dry run is the default, and nothing is scheduled until a person sets it up
  (`docs/runbooks/publish-media-data.md`). The pipeline's morning status has a line for it.
- **More corpus builds on session days** (#232). On days the Legislature sits, `corpus-build.yml` also
  starts every 3 hours from 10:10 am to 10:10 pm New York time. A first step (`scripts/extra-build.js`)
  stops it on other days and when nothing changed. Old releases are now pruned by day (every build of
  the newest 8 days, the last of each of 14 days, the first of each month), as 14 releases can now be
  three days. `manifest.json` has a new key, `session_days`.
- **`scripts/pull-corpus.sh` can take the file from data.beta.nyc** (#232), and falls back to GitHub when
  that site is down, behind or sends a file that fails its checksum. `--source site|github` picks one.
- **A new local corpus is used without a restart** (#231). When `scripts/pull-corpus.sh` swaps in a
  newer file, the server opens it at the next tool call (it looks at most every 2 seconds). A call
  already running finishes on the file it started with, and the old file is closed after its last
  call, so its disk space can be freed. A file that will not open, or has lost its bills or sync
  dates, is refused with one line on stderr, and the server goes on with the file it has.

### Changed

- **`find_bill_video` gathers days the bill was only on a Senate floor calendar** in a new `calendar_only` list
  when there are three or more. They hid the days it came up: S6995 had 23 events, 20 of them such days.
- **`get_bill` says when another print took a bill's place** (#180). A6453B's status is "Assembly Floor Calendar" for good;
  S6953B, the same bill, was signed. The answer now names the bill that went on, and its status when the copy has it.
  1,612 bills of 2025-2026 read as waiting on a calendar or in committee that were signed or vetoed under the other number.
- **`get_bill` points to `find_bill_discussion` and `find_bill_video`** for what was said about a bill. In a test, a
  small assistant read transcripts one by one instead and missed the day S450 was read for A659.
- **`search_bills` and `search` say to put a phrase in double quotes** (#50). A search of the Senate's service with
  two or more plain words now adds a line with the quoted form: `congestion pricing` matches every bill with either word.

### Fixed

- **`get_bill`: a bill too big for one answer keeps its status, notes and memo** (#152). A6453B's answer was cut in the
  middle of a sponsor list. Long sponsor lists and history are now shortened instead, only as far as needed, and
  `betanyc.left_out` names each one (`src/billFit.ts`). New `memo_offset` reads a long sponsor's memo in parts.
- **`about_data` says how far the copy of nyassembly.gov's bill pages has got** (#151): filled by the nightly build,
  never when asked, with the bills read per session. A bill not read yet says so, with its link.
- **One "Official record" link** (#49): `about_data` and the answers from the same source now give the same one.
- **A year near a bill's number blocks the match only when it dates the bill** (#208). "Senate Print 1234, which amends
  the credit enacted in 2019" is a mention again; "Back in 2023, Senator Smith's S1234 passed" is no longer this
  session's S1234. In 287,641 stored passages 38 more mentions are confirmed and none is lost; 37 of the 38 are right.
- **Bill numbers in lists** (#208): "1,234,5,678" is read as 1234 and 5678, and "in 2,027 homes" is not a year.
- **Machine transcripts: a copy that missed a generation is no longer stuck** (#209). The manifest lists what was
  retracted and when, so importer and exporter count a big drop the same way. The exporter checks its work folder's
  marker, and a date set by a person against the title and the upload date.
- **Release lookups read every page**, not only the first 100 (`corpus-build.yml`, `pull-corpus.sh`,
  `pull-machine-transcripts.sh`).
- **A resolution read on the Assembly floor is no longer taken for a bill** (#183). The clerk reads
  resolution K541 as "Assembly number 541"; machine transcripts of Assembly video listed it under A541.

## [4.1.0] - 2026-12-23

### Fixed

- **about_data: machine transcripts start in 2025, not 2027** (#192). `about_data` and `data.json`
  said they start 2027-01-01. The first recording is from January 8, 2025.
- **Nightly build: Assembly bills never on the floor are read again** (#227). Their page has an
  empty Chamber Video/Transcript table, which the parser took for a changed site, so the whole page
  (committee votes, memo) was dropped and the nightly backfill of passed bills was skipped from
  December 15. An empty table now means no links, and earlier links are kept; rows we cannot read
  still fail. "Memo not available" is no longer a memo. A page whose committee votes or transcript
  links we can no longer read now fails, so it never erases the votes and links saved before.
- **Machine transcripts, from the test of 4.1.0 before release** (#192). (1) A speaker's turn of up
  to 22 minutes was one segment, so its link could open minutes before the words (S10642: almost 6).
  The export now cuts turns longer than 30 seconds at the speech engine's own word times, at a
  sentence end or a pause, never inside a bill number (`cut_turn` in
  `pipeline/audio/export_transcripts.py`). (2) `find_bill_video` took vote counts as bill numbers
  ("ayes 59, nays 1", heard as "59, a .s. 1", was S1) and the start of a broken number as the whole
  ("s 46 49" was S46). Counts are no longer matches; broken numbers are possible matches only.
  (3) A Senate event no longer says its video is not linked when `machine_transcripts` in the same
  answer links that day's recording.

### Added

- **Corpus build: load Assembly bill pages read on another machine** (#227).
  `scripts/load-assembly-pages.js` puts saved nyassembly.gov bill pages into the corpus through the
  same parser and writer the nightly build uses, and `corpus-build.yml` takes them from an
  `asm-pages-*` release when run by hand with `assembly_pages`.
- **Assembly archive: hearings and events by default, loud failures, disk headroom, data key**
  (#196, archive half of #191). Views 6, 8 and 7 each run on their own (`VIEWS=8`) and all three
  are the default. An empty listing for a view known to have clips (or one under half as long as
  the last good listing) is exit 5 and is not saved as the listing snapshot; a run where any clip
  fails is exit 6. Each run logs and writes `last-run.json` with found / saved / skipped / failed
  per view. `run_archive.sh` bounds every retry (`MAX_TRIES`, `MAX_BLOCKS`) and still runs the video
  pass when a few clips keep failing. Before each write the archive and the local staging folder
  must keep their floor (`MIN_FREE_GB`, `STAGE_MIN_FREE_GB`) after the next file, sized from the
  clip's listed length. New `media.json` files carry `session_year` (the odd start year of the
  two-year term), `event_date`, `calendar_year`, `chamber` (`joint` for joint legislative
  hearings), `record_kind` and `source_id` (`granicus:<clip>`); old files are not rewritten, and
  `build_index.py` computes the same fields for every folder into one index. A clip whose title
  changes keeps its folder (matched by clip id), in the archive and in `merge_holding.py`. The
  ledger reader only trusts lines for the main archive (`LEDGER_ROOT`), and `seed_ledger.py`
  checks clip ids, files and captions before it seeds any line. `preflight.py` checks a machine's
  own job settings (views, the helper's mirror year, free space) by hand, never in CI. Offline
  Python tests: `python3 -m unittest discover -s pipeline/archive`. Exit 7 when the archive folder
  does not answer; files and `media.json` are written to a temporary name and renamed into place.
- **`pipeline/archive/`: Assembly video library archive** (#178). `granicus_archive.py` saves each
  Assembly clip on Granicus (floor sessions, public hearings, events) to one folder: MP3, MP4,
  captions, timed index points with speaker names, agenda and the player page, with sizes, hashes
  and durations in `media.json`. It fetches through a real Chrome window, one file at a time,
  re-checks captions that are not posted yet, and stops on a 429, a 403 on a page or three
  media 403s in a row (a single media 403 is a file missing from the store, noted and skipped).
  `run_archive.sh` runs the audio pass, then the video pass.
  `start_archive.sh` is the scheduler entry point: one run at a time, and when it cannot write to
  the main archive (a macOS launchd job refused a network share hangs instead of failing) it saves
  to a local holding folder, fetching only what a ledger of saved clips lacks. `merge_holding.py`
  moves held clips into the main archive later. Runs stop below `MIN_FREE_GB` free space.
  Free space comes from `df`: Python's `statvfs` on macOS wraps on a share over 4 TB (8.6 TB
  free read as 60 GB), which stopped a run with a false low-disk exit.
- **The rollover rehearsal and runbook** (#198, WS6). `npm run rehearse:rollover`
  (`pipeline/audio/rehearse_rollover.py`) runs, offline and under `TZ=UTC` and
  `TZ=America/New_York`, the night job on frozen clocks half an hour either side of New York
  midnight on Dec 31 / Jan 1 of 2027, 2028 and 2029 and on Jan 6, 2027 21:00 and Jan 7, 2027
  05:00, then each term's first session day (Jan 6, 2027; Jan 5, 2028; Jan 3, 2029) end to end:
  captured, transcribed (stubbed), exported, imported and answered by the MCP as "machine
  transcript" items of the right session year, and a second night and morning with nothing new
  that exit 0 and change nothing. It then runs `rehearse.py` under each zone and the full MCP
  rehearsal, whose clocks now include the same rollover times.
  `docs/runbooks/legislature-rollover.md`: the Jan 1 check (our resolved default session year,
  kept apart from what upstream has published), two scheduled runs before relying on capture, the
  first-session-day morning check, the preflights, the revision check, and what to do on failure,
  for 2027, 2028 and 2029.
- **`pipeline/common/revision_check.py`: installed night-job files against a reviewed revision**
  (#193). `check` compares the SHA-256 of each installed copy with that revision's blob (never the
  working tree), prints the full revision and PASS or FAIL per file, and with `--record` writes
  `REVISION.json` when all pass. `stamp` gives a job's first log lines: the recorded revision (or
  `UNCHECKED`) and each file's hash, flagged when changed since the check; it never fails the job.
  `nightly.sh` logs it at start. `pipeline/audio/installed-files.txt` lists the audio jobs' files.
- **`pipeline/audio/export_transcripts.py`: the machine-transcript exporter** (#199). Each
  finished, delivered video (done marker, a manifest whose files are all there, whole outputs)
  becomes one export-format-1 file, checked the way the Node importer checks it; finished videos
  that cannot be exported (no event date, an id that is not a YouTube id or a clip, a private
  string) are listed with the reason, never guessed. Each run with something new writes a whole,
  cumulative generation folder (`mt-<date>-<sha7>`) with its `manifest.json`, built in a staging
  folder and renamed into place; unchanged files are linked, not written again. Senate name
  guesses only for set, non-role names and verified guests; Assembly never. The recordings of one
  joint hearing share a `sitting_id`. A cross-language test imports the Python export with
  `scripts/import-machine-transcripts.js` (no rejects, the same hashes). The scheduler rehearsal
  adds an export step: batch, export, import into a scratch database, and the built MCP's
  machine-transcript query for `find_video_by_date` answering for the day.
  `launchd/machine-transcript-export.plist.example` runs it at 3:45 am New York time (example
  only). Only a known event date (title or official) is exported; an upload-date guess, or a date
  after today in New York, waits as pending with its reason; so does a YouTube video dated by a
  source that cannot date it, or a title date more than 30 days before the upload (needs review).
  The newest manifest is the full published set (the importer deletes what is not in it): a
  recording drops out only for a definite reason (metadata gone, date held, now unexportable) and
  is listed as retracted; a transient state (still growing, not re-marked done) keeps the last
  published file. An empty or unreadable `out/`, or a missing folder, is exit 2 with nothing
  written; a mass drop (at least 2 and more than 5 or 20%, or every record) is refused (exit 4)
  unless `--allow-mass-retract`, which the manifest then records. Retractions and an all-pending
  run exit 3 with a `WARN` line. Sittings join across "- Continued" / "Pt. 2" and a joint
  hearing's topic list; ordinals are kept once given (`sittings.json`). One bad turn end no longer
  stretches the duration (unexportable past 60 s or 2%); one ASR piece is not `chunked`. The
  transport (#192) is not built. `datakey.py` stays, pinned to the session clock. Since round 3:
  a lost `LATEST` falls back to the newest readable generation and an unknown published set is
  refused (exit 4); a person's date decision lives in `out/<id>.date-review.json`, which
  `run_all.py` never writes; no upload time, or a title date after the upload, holds a video; the
  audio folder and Assembly roots need their `.pipeline-folder` marker; a missing `info.json` or
  `media.json` never nulls a published field; a bad `sittings.json` is exit 2
  (`--rebuild-sittings`); numbers and "and" keep sittings apart and published ordinals never move;
  unexportable plus retracted is exit 5.
- **Machine transcripts in the local copy, the public corpus and the video tools** (#199). Export
  format 1 (`schema/machine-transcript-export.v1.schema.json`, rules in
  `docs/machine-transcripts.md`): one file per recording with the shared session clock's data key,
  a sitting id separate from the source id (a joint hearing filmed by both chambers is one sitting,
  two recordings), timed segments, the label "machine", and checks with a canonical hash the
  pipeline can reproduce in Python. `scripts/import-machine-transcripts.js` imports a generation
  folder into an explicit `--db` only: a manifest that does not verify refuses the whole
  generation (nothing written); a bad file is rejected whole and reported while the others go on;
  upsert by source id; an unchanged file is a no-op; official transcript tables are never touched.
  Corpus schema 4: `video_sittings`, `video_recordings`, `machine_transcripts`,
  `machine_transcript_segments` and the FTS5 index `machine_transcript_fts`, created empty by
  `fetch-data.js` and `sync.js` so every release ships them (the same bump counts the Assembly
  transcript link quarantine table, #202). `find_video_by_date` and `find_bill_video` list
  matching machine transcripts in their own `machine_transcripts` field, labeled
  "machine transcript", with links that open YouTube at the second and give the Granicus clip with
  its offset; speaker names only as labeled machine guesses, none for the Assembly. `about_data`
  has a new source, `machine-transcripts` (BetaNYC, not official). `npm run rehearse` imports,
  asks, refuses a corrupt export generation and rolls back. How generations reach a host:
  `docs/machine-transcripts-transport.md` (#192). A recording
  must carry its own date's session year (never a prefile's next session or a previous one).
  `find_bill_video` finds a bill number written "S6953", "6953A" or "10,571", lists the newest
  ten recordings first and says how many more name the bill.
- **Machine transcripts reach the hosted corpus** (#192, option A). A generation is published as an
  `mt-YYYY-MM-DD-<sha7>` data release on this repository (`machine-transcripts.tar.gz` and its
  `.sha256`); `corpus-build.yml` runs the new `scripts/pull-machine-transcripts.sh` before it builds
  each `corpus-*` release. Trouble there is a warning, never a failed build: the corpus keeps the
  machine transcripts it had. `find_bill_video` also reads the bill's twin in the other house (its
  same-as bill or substitute), marking such a passage `named_as`: the Senate debated S10642 as
  A11560. When a recording names the bill more than three times, `named_at` gives the times (40 at most).
- **`find_bill_video`: floor moments for Senate floor sessions** (#155, step 1; epic #153). Each
  Senate floor event now carries `moments`: every block of that day's floor transcript where the
  bill, an amendment, its same-as bill or its substitute is read, from "THE SECRETARY: Calendar
  Number N" to the line where its vote is announced (debated and voted blocks: "The bill is
  passed", or the tally line when no outcome follows) or to the next bill read (laid-aside and
  read blocks), with `status` (laid aside, debated, voted, read, substituted), `calendar_no`,
  `print_no`, `substitutes_for` (from the day's substitution), `pages` (`page:line-page:line`),
  `result` ("passed, Ayes 44, Nays 16") and `speakers` (senators with a turn within `pages`). New
  module `src/floorBlocks.ts` (pure functions `blocksFor`, `printsToFind`, `allBlocks`), a port of
  the 2026-12-16 prototype `bill_video_finder.py`, with changes found by comparing their output on
  133 bills: a calendar number or the other chamber's bill with the same digits no longer matches
  (S1169 matched "Calendar Number 1169, Assembly Bill Number 4502B"); every bill the Secretary
  reads in one turn is matched, not only the first; "Lay it aside" in a block that runs on is
  still laid aside; a roll call with no Nays gives its tally when the bill's outcome follows it;
  and a debated or voted block ends at its vote rather than the next bill read. Transcript text
  comes from the local copy, else from `GET /transcripts/{dateTime}` with a key, at most four a
  call. No video time yet; `video_status` is unchanged. Cross-check against the prototype:
  `eval/moments/compare-prototype.mjs`.
- **`pipeline/status/`: the 05:00 morning status line** (#201, first part). `morning.py` reads the
  run records the night jobs already write (`nightly.log`, the batch's `out/unresolved.json` and
  `runs.jsonl`, the Assembly archive's `last-run.json`, or a small generic record) and prints one
  line per job: found / downloaded / transcribed / imported / failed / capped / still waiting /
  unsent. A job that did not run in its window is a failure (the missing-run alarm), a running job
  that has gone quiet or whose lock is free is a failure, each destination disk is checked against
  its floor (and its mount point), and a session day from each chamber's own list stays a failure
  until its floor transcript (Assembly: or usable Granicus captions) exists or a person
  acknowledges it; an upload-date guess never clears a day. Missing, empty, unreadable or
  future-dated records and hung shares give a failure line, never OK or a traceback. Exits 1 on
  any failure. It prints and appends to a local log only; it never posts. Offline tests on a
  frozen clock; launchd file as an example only. The weekly count and the searchable column wait
  for #199. Every check goes through one evidence gate: a record counts only if it parses fully,
  its time is valid, inside the window and not after now, and its result is a known value; step
  lines cut short, unknown results, future files, file names with no real content and records
  that are not regular files are failure lines. Tonight's start is required whatever is still
  running. A malformed config exits 2 with a config error.
- **One session clock and one data key** (#197). `src/sessionClock.ts`, its plain-JavaScript
  copy for the corpus scripts (`scripts/lib/session-clock.js`) and a standard-library Python
  helper for the video pipeline (`pipeline/common/session_clock.py`) give the session year (the
  odd year a two-year Legislature starts), the New York date and calendar year, `term_year`
  (1 or 2, and null outside the term, so a December 2028 prefile for 2029 is never "year 0"),
  and one checked data key per video record (`session_year`, `event_date`, `calendar_year`,
  `chamber`, `kind`, `session_type`, `source_id`, `term_year`, `fiscal_year`). All three read
  one shared fixture, `test/fixtures/session-clock.json`, under UTC and New York hosts. The
  JavaScript copy is generated from the TypeScript (`scripts/gen-session-clock-js.mjs`; a test
  fails when it is stale). The clock also knows the Legislature's first meeting each year, the
  first Wednesday after the first Monday in January (NY Constitution, article XIII, section 4;
  2027: January 6), so an empty answer for the default year before that day says the session
  has not started yet. It claims no "off-season": the regular session's end is the
  Legislature's own calendar. A data key's `session_year` must be the date's own session, the
  next one only for a bill action from Nov 1 to Dec 31 of an even year (a prefile), or the one
  before only for a bill action in January of the next term (a late action; the governor has 30
  days after final adjournment, NY Constitution, article IV, section 7).
- **Local release rehearsal, `npm run rehearse`** (#191, Tier 0). One offline command that
  imports generated data into an explicit scratch database (a repeat import must change no
  row), packages and installs it with `build-release.js` and `pull-corpus.sh --from-dir`, asks
  the built server over stdio on frozen clocks (Dec 31 and Jan 1 of 2027, 2028 and 2029, under
  UTC and New York) with all five tools and the server version, refuses a corrupt generation while the previous one keeps answering, and
  reads back and rolls back by `build_id`. `npm test` runs a quick form. A frozen-clock preload
  for child processes, `scripts/lib/frozen-clock.js`, replaces the clock from outside, so no
  script gained a `--now` flag.
- **Read-back and rollback runbook** for after an approved deploy:
  `docs/runbooks/corpus-read-back-and-rollback.md`.
- **`pipeline/audio/`: Senate video audio scripts** (#172). The batch scripts that download
  Senate YouTube audio, transcribe it locally (mlx-whisper), group voices (TitaNet via
  sherpa-onnx) and name speakers from cues, the official floor transcript and a voiceprint
  library. Runs outside the server; not in the npm package. Saved as they ran on 2026-12-18;
  machine names, the two folders (`SENATE_AUDIO_ROOT`, `SENATE_DIARIZE_HOME`, read through
  `folders.py` / `folders.sh`) and the cookie file (`COOKIES`, no default) come from environment
  settings. `run_all.py` can split
  the work by year with a second machine (`YEARS`, `years.txt`, `SEND_TO`), lets a smaller machine
  skip very long hearings (`MAX_HOURS`), caps the memory each step may use (`MAX_RSS_GB`, which
  stops the step and leaves the video for a bigger machine), logs each failed step's exit code, and stops cleanly on a
  `STOP` file. `helper_loop.sh` keeps a helper pulling new audio while the main machine is still
  downloading.
- **`pipeline/audio/`: Assembly clips** (#189). `run_all.py` takes Assembly clips from the
  Granicus archive (`ASSEMBLY`, `ASSEMBLY_CAPTIONS`), ids `asm-<clip_id>`; `asr.py` reads any audio
  file (`--src`) with a prompt per chamber (`--chamber`). Clips whose captions are missing, pending
  or thin are queued. `caption_offset.py` measures how far captions sit behind the audio and
  whether the gap drifts. Every video adds a line to `out/runs.jsonl` (result, time, failure step
  and reason).
- **`pipeline/audio/`: nightly capture for the 2027-2028 Legislature** (#176, #194, #191).
  `discover.py` replaces the shell discovery in `nightly.sh`: it lists the Senate channel back
  past the last known video (bounded overlap), files each new video under its title's calendar
  year with one shared date parser (`titles.py`; 4- and 2-digit years, "hearing" wins over
  "session"), keeps undated videos and exits non-zero on a failed listing or a missing folder.
  `download.py` (old name `download_retry_v2.sh`) drains every year with pending videos, retries
  transient errors a bounded number of times instead of skipping them for good, and shares one
  lock and cooldown with any other YouTube job on the same login (`youtube_lock.py`).
  `run_all.py` now marks a video done only after its metadata, an atomic manifest and, on a
  helper, a successful copy; retries failed videos a bounded number of times; ends every run with
  an `unresolved:` line and `out/unresolved.json`; takes every year folder on the main machine;
  lists videos over `MAX_HOURS` in `LONG_BACKLOG`; and writes the data key (`session_year`,
  `event_date`, `calendar_year`, `chamber`, `kind`, `source_id`) into each new metadata file
  (`datakey.py`). `asr.py` no longer assumes a year. Offline test kit (`testkit.py`), scheduler
  rehearsal (`rehearse.py`) and a local preflight of a machine's job settings (`preflight.py`). Each
  step output is checked whole before it is certified; a failed discovery page is listed again;
  old done marks and old skip lines are reconciled; the real wrappers run sandboxed in tests.
- **`pipeline/audio/shared_state.py`: one finished list for every machine** (#189). With
  `SHARED` set, `run_all.py` skips videos finished on any machine and never starts one another
  machine is working on (atomic `mkdir` claims; a claim older than 24 hours can be taken over).
  Works over `ssh` or a local path, and falls back to the machine's own list when unreachable.
- **`pipeline/audio/verify_guests.py`: guest names checked against official lists** (#172).
  Nominee and witness names heard in committee video are matched to the floor transcript's
  nomination list and to public hearing speaker labels, by spelling and sound. A match keeps
  the official spelling with its page and line; anything else stays unverified. Each named
  turn now also says where its name came from (`name_source`). Tests in
  `test_verify_guests.py`.
- **`pipeline/audio/nightly.sh`: nightly job** (#172). Adds this year's new Senate channel
  videos to the download list, then starts the paced downloader and the batch if they are
  not running. A launchd example runs it at 9:30 pm. The downloader and batch now handle any
  year, not only 2025 and 2026.
- **`pipeline/audio/dictionary_candidates.py`: civic dictionary candidates** (#172;
  BetaNYC/hearings-transcripts#84). For floor sessions, lists where Whisper's words differ from
  the official transcript, after dropping formatting and wording noise. Each night
  `dictionary_pr.sh` adds new pairs heard at least 3 times (names: State legislators only) to
  hearings-transcripts' `misheard-unchecked.csv` in one pull request for a person to review.
  Tests in `test_dictionary_candidates.py`.
- **`pipeline/audio/pieces.py`: long videos in pieces** (#195). With `LONG_AUDIO=pieces`,
  `asr.py` cuts audio longer than `PIECE_MINUTES` (default 30) into overlapping pieces
  (`OVERLAP_SECONDS`, default 30), transcribes them one at a time and joins the machine transcript
  with absolute times, each word once. A failed run resumes at the first unsaved piece. `MAX_HOURS`
  then skips nothing. Off by default until a real long video passes end to end. On generated
  audio, Whisper's audio loading peaked at about 2.4 GB per hour of audio before; in 30-minute
  pieces, the whole step with the real model peaked at 5.5 GB. `embed_sentences.py` reads one
  sentence's audio at a time instead of the whole file (2.4 GB for 10 hours before). `asr.py` and
  `embed_sentences.py` write their outputs under a temp name first, and read the working folder from `SENATE_DIARIZE_HOME` (`folders.py`). Tests
  in `test_long_audio.py`.

### Fixed

- **Bill numbers as speech recognition writes them** (#192). The exporter puts word pieces back
  together ("11 ,560", "long -term", "S -1242A"). The index and the search join a number broken in
  two after its bill words ("Senate Print 10,000 167", "Assembly number 10 325", "Bill S-91-10"); a short number
  with loose digits behind it is only a possible match. A small retraction of machine transcripts no
  longer fails the release check (`verify-release.js`). "Assembly number 11560" names
  the Assembly's bill, and ayes heard as "I-S-57" are never bill S57.
- **`find_bill_video` left out a bill's last events with no way to ask for them** (#223). S6995 of
  2025 has 23 events and the answer held 22. A bill with more events than one answer holds now says
  which it shows ("Showing events 1–19 of 23") and the new `offset` argument gives the rest.
- **`search_remarks` missed a senator who presides at a hearing** (#223). The 2025 budget hearings
  print Senator Krueger as `CHAIRWOMAN KRUEGER`, and only `SENATOR KRUEGER` was read, so the answer
  was empty. A hearing's `CHAIR`, `CHAIRWOMAN`, `CHAIRMAN` or `CHAIRPERSON` label now counts, matched
  by surname, and a note says the label does not name the house. A label with no initial for a
  surname two members share is counted as unclear, never guessed. With older matching transcripts
  unread, a short list no longer says "all there are".
- **Bench loop 1: agendas and calendars cut into broken JSON, missing member names, meetings
  counted twice, unclear missing-data wording** (#223, bench 2026-12-23). `get_agenda` and
  `get_calendar` were cut at 25,000 bytes into incomplete JSON with no way to get the rest
  (agenda 3 of 2025 was 624,850 bytes, calendar 10 of 2025 854,533). A record that does not fit
  is now given slim (bill summaries, members by who they are, `betanyc.slim`), then with each list
  of bills or votes cut to fit and `betanyc.cut.lists` naming the `committee` or `section` and
  `offset` for the rest; the new `committee`, `section` and `offset` arguments give them, and a
  name the record does not have is refused with the ones it has. The size backstop for every
  other tool keeps the JSON whole: lists keep their first items, then long texts are shortened,
  and `betanyc.cut` names what was left out. `list_members` (with or without `district`) and
  `get_member` filled `fullName` and `chamber` with null for an older summary row in the local
  copy; they now come from the row's own columns, as `search_members` already did, named in
  `betanyc.filled`, and `get_member` says a summary has no contact details. `get_committee_meetings`
  listed each addendum as its own meeting (a rescheduled meeting twice); it now lists one row per
  meeting with the latest addendum's details and the rows it replaced under `earlierAddenda`, and
  `total` counts meetings. `find_video_by_date` says which Assembly sources this server has no copy
  of, and `about_data` no longer says a part of the local copy this server lacks "downloads this
  data when first asked": none does, so it says how one is built. A hearing's page number matching
  S161A was already fixed by #216; a test with the Senate's real highlight keeps it fixed.

- **Bench loop 2: continuations that could not be followed, an agenda cut twice, member rows
  silent about service** (#223, bench 2026-12-23). Each `rest` in `betanyc.cut.lists` of
  `get_calendar` and `get_agenda` left out the record's own arguments (`year` with `calendar_no` or
  `agenda_no`), so a client following it as printed was refused; every `rest` now has them. An
  agenda too big even with one bill per list (agenda 3 of 2025: 12 committees with votes and roll
  calls) went to the size backstop, which replaced `betanyc.cut` with a note giving the wrong count
  kept, cut `betanyc.cut.lists` itself and hid half the committees. Such an agenda now shows every
  committee with its bills, votes and roll calls left out, each named with the call that gives it,
  and `betanyc.cut.committees` names every committee; the backstop keeps a cut a tool already made
  whole, under `betanyc.cut.earlier`. `list_members` (with or without `district`) and
  `search_members` left `sessionYearsServed` and `incumbent` out of an older summary row without a
  word: `sessionYearsServed` now lists the sessions the local copy holds for the member (as
  `get_member_profile` does), named in `betanyc.filled`, and a row with no `incumbent` flag says so
  in `betanyc.left_out`; it is never guessed.

- **The batch rewrote every finished video's manifest on the next night** (#198). The guest-name
  check (and dictionary candidates) run after a video is finished, so the first night's manifest
  left their files out and the next run's reconcile rewrote it. The manifest is now refreshed when
  those steps add a file, so a second run with nothing new changes nothing. Found by the rollover
  rehearsal.
- **Finder coverage per kind, calendar year and day** (#202, H9). `find_bill_discussion`,
  `find_bill_video` and `search_remarks` used the local copy for both calendar years of a
  Legislature as soon as it held any transcript text for either, so one 2027 transcript stopped
  the live search for 2028. Coverage is now judged per kind and per calendar year (a year is
  covered when every transcript the copy lists for it has text; a listing without text is not
  coverage), the live search fills each uncovered year with a key, and the answer names what is
  still missing even when some results exist. `answered_from` gains `local copy and Open
  Legislation API search` and a ` (partial)` suffix; a failed live search is named and the rest of
  the answer kept. `find_video_by_date` and `find_bill_video` ask the Senate's transcript list for
  a floor day the copy does not list, even when it lists other days of that year (one Jan 5 row no
  longer hides Jan 6); without a key the answer says the copy may be behind.
- **Local transcript candidates are paged through confirmation** (#202, H7). The local search read
  at most 200 raw rows holding a print number's digits, so unrelated rows could hide a real mention
  in row 201. It now reads candidates a page at a time in a stable order, confirms each, stops at
  200 confirmed and says when it stopped early.
- **Bill mentions stay in their Legislature and their chamber** (#200, H6). A mention giving
  another Legislature's year ("S1-2025" in a 2027 transcript, "Senate Bill 1 of 2025") and a
  number with no chamber ("Bill Number 1", which could be S1 or A1) are no longer confirmed hits:
  `find_bill_discussion` lists such transcripts under `not_confirmed`, and `find_bill_video` makes
  no event from them. A chamberless mention is still shown as a passage beside a confirmed one.
  Floor moments follow the same rule: a Secretary's reading with no chamber word counts only
  with a sponsor ("by Senator", "by Assemblymember", "by the Committee"), and a print number
  with a year counts only when the year is in the bill's session.
- **Bill mentions: everyday English and years said apart from the number** (#177 review). "it's 5
  o'clock", "there's 10 percent" and "the Senator's 1 amendment" no longer read as S5, S10, S1. A
  year after a comma or "from"/"in" ("Senate Print 1, 2025 version", "Senate Bill 1 from 2025") or
  right before the mention ("the 2025 Senate Bill 1") counts as the mention's year, so it is not
  confirmed for the 2027 bill; a calendar number before the mention is not a year.
- **Joint hearing titles worded differently by each chamber** (#177 review). The Senate's
  transcript of a joint hearing joins the joint record by date and the word "joint" (of several
  joint hearings that day, the one sharing the most subject words), not only on an identical
  title; a same-day title that may be the hearing is shown as a possible transcript, so the answer
  never says "No transcript found" while one may exist.
- **A year the local copy covers carries the copy's date** (#177 review). `answered_from` and each
  year's coverage say `local copy (as of <date>)` (or `(date unknown)`) for a year not over when
  the copy was made, never plain `local copy`.
- **Joint hearings are one record for either chamber** (#200, H8). A hearing that lists both
  chambers was filed under the Assembly, so `find_video_by_date` with `chamber: "senate"` lost its
  notice and video. It is now one event with `chamber: "joint"` and `chambers: ["senate",
  "assembly"]`, found from either side; the Senate's transcript of the same hearing (same title)
  joins it.
- **Two Senate floor sittings on one day stay two** (#202, M4). `find_video_by_date` merged a
  regular and an extraordinary session on the same day into one event. Each sitting is now its own
  event with `sitting` (`date_time`, `session_type`; a missing session type stays null and reads
  "session type not given"). A floor calendar, dated by day, joins the day's one sitting and stays
  apart when there are two. `find_bill_video` does the same for a day with two sittings that
  name the bill; its votes and actions, dated by day, stay on the day's event.
- **A failed live lookup no longer loses the whole answer** (#202, H9). A Senate meeting list,
  hearing search or transcript read that fails is named in the notes; local events stay.
- **Assembly transcript links are checked against the bill's session** (#202, M5).
  `storeAssemblyTranscriptLinks` filed a link under the bill's session even when the file sat in
  another session's folder, so the join lost it. A link whose folder is not the bill's session, or
  whose date falls outside that Legislature's two years, is now kept out and written to the new
  `assembly_transcript_link_quarantine` table with the reason; a page whose links all mismatch
  keeps the bill's earlier links. HTML and PDF links naming different files, a link naming no
  file, and a date that does not exist (February 30) are quarantined too. The return value gains
  `quarantined`.
- **Senate video candidates on the days the clocks change** (#202, M3). The YouTube search window
  took the day's offset at noon and added 24 hours, so on 2027-03-14 and 2027-11-07 it started an
  hour off. Both midnights are now computed on their own (`nyMidnight`).
- **A full bill fetch in an even year also fetches the next session's prefiled bills**, as the
  member fetch already did (#177 review). In Nov-Dec 2026 bills prefiled for 2027 are filed
  under session 2027; the default session stays 2025.
- **`fetch-data.js --start-year` with an even year no longer skips the 2027 session** (#197,
  M1). `--start-year=2026` stepped through 2026, 2028... and never fetched session 2027. The
  session loop now starts at the year's session (2025); agendas, calendars and transcripts,
  which are numbered by calendar year, still start at 2026.
- **The default session and the corpus build's year cutoffs use New York time, not the host's**
  (#197, M2). On a UTC host (such as the GitHub build), 10 p.m. on Dec 31, 2026 in New York
  already counted as 2027, so tools asked with no year, `fetch-data.js --start-year=current`,
  the members download and the lobbying sessions moved to the next Legislature five hours
  early. `currentSessionYear` (`src/api.ts`), the local copy's current session (`src/db.ts`),
  `sessionAt` (`scripts/lib/members.js`), the default calendar year of the calendar, agenda and
  transcript lists, and `fetch-data.js`'s session and calendar-year loops now read the New York
  date.
- **`fetch-data.js` with `NYS_CORPUS_DB` no longer creates the checkout's `data/` folder**; it
  creates the database's own folder.
- **`corpus-release.js swap` refuses a target that is not a corpus file beside the link** (a
  missing file, the link itself, another link or a folder) instead of leaving `corpus.db`
  dangling or looping. The README's rollback command named the file
  `corpus-<build_id>.db`, but the build id already starts with `corpus-`; it is `<build_id>.db`.
- **Tests no longer take their fixture year from the host's clock**, so they pass on a UTC host
  on the evening of Dec 31 in New York.
- **Audio batch: video ids that start with "-" no longer loop forever** (#172). The id was
  read as an option (`-h`), so the naming step printed its help, exited without output, and
  the batch retried the same video. The id now comes after `--`, and a step that writes no
  output counts as failed.
- **Corpus build: the Assembly resolutions calendar no longer fails the nyassembly.gov step**
  (#145). `fetch-assembly-site` rejected floor calendar 903 ("ASSEMBLY RESOLUTIONS Wednesday
  June 3 , 2026") because its cover has no calendar number, and one rejected page fails the
  build. The parser now reads it as a resolutions calendar (`kind: "resolutions"`, section
  "RESOLUTIONS", no calendar number) and a regular calendar as `kind: "calendar"`. Any other
  cover it cannot read still fails the page, as before.
- **Corpus build: a second build on the same day publishes instead of failing** (#148). The
  release tag is `corpus-<New York date>-<sha7>`, so a second run on the same day and commit
  took a tag that already existed, and the publish step failed with "already published;
  nothing to do" while dropping the new data. `build-release.js --taken` now adds the next
  free `-2`, `-3`..., and every tag check (the library, `pull-corpus.sh`, the workflow) accepts
  it and orders `-10` after `-9`. The first build of a day keeps the plain tag, which older
  clones of `pull-corpus.sh` still read. A re-run whose file is already published under its
  tag now passes; a different file under the same tag, or a leftover draft, still fails.

## [4.0.0] - 2026-12-13

Everything merged on epics #79 and #134 since 3.0.1. Answers say what the Senate's Open
Legislation API leaves out for the Assembly, and, from a local copy, fill some of it from
nyassembly.gov. Every answer stays under about 25,000 bytes. Nine new tools (36 in all):
`find_district`, `get_bill_lobbying`, `find_bill_discussion` and `get_legislature_schedule`, then,
from epic #134, `find_bill_video`, `find_video_by_date`, `get_member_bills`, `get_member_profile`
and `search_remarks`. The local copy (corpus schema 3) keeps members per session, whole
committees, laws and transcripts in step with the API, and new tables for the Assembly, district
shapes and lobbying registrations; it can be built in GitHub Actions and published as a `corpus-*`
data release. This was prepared as 3.0.2; it is 4.0.0 because the changes under "Breaking
changes" can break a caller that worked with 3.0.1 (Semantic Versioning). Tracking: epics #79 and
#134.

`corpus-*` data releases are separate from npm releases: they carry only the database, never
move the npm version, are never marked latest, and are off until the repository variable
`CORPUS_AUTO_PUBLISH` is `true`.

### Breaking changes

Each item compares with 3.0.1 and says what a caller must do differently.

- **`get_bill` no longer gives bill text by default (#76, #53).** It asks the API for
  `view=no_fulltext` and, live or local, leaves out every version's `fullText`, `fullTextHtml`
  and `fullTextTemplate`, the memo of every version but the active one, and the member lists in
  `votes` (each vote code keeps its `size`). `betanyc.left_out` says what was left out. *What to
  do:* pass `full_text: true` for the active version's text, and `text_offset` (from
  `betanyc.text_page.next_text_offset`) for each next part; use `get_bill_votes` for who voted
  how.
- **`list_bills` and `search_bills` rows are bill summaries (#76).** Live or local, each row keeps
  only `BILL_ROW_FIELDS` (`basePrintNo`, `session`, `basePrintNoStr`, `printNo`, `billType`,
  `title`, `activeVersion`, `year`, `publishedDateTime`, `substitutedBy`, `sponsor`, `summary`,
  `signed`, `adopted`, `vetoed`, `status`, `programInfo`, `url`); `actions`, `milestones`,
  `publishStatusMap`, `reprintOf`, versions, text and votes are gone, and `betanyc.rows` says so.
  *What to do:* call `get_bill` for a bill's actions, versions or votes.
- **`get_bill_votes` member records are slimmed (#76).** Each member keeps `memberId`,
  `shortName`, `fullName` and `districtCode` (`betanyc.members` says so). *What to do:* look up
  other member fields with `get_member` by `memberId`.
- **`get_bill_votes` can hold Assembly votes (#95).** When the local copy has read the bill's
  nyassembly.gov page, the Assembly's committee and floor votes follow the Senate's, with
  `chamber: "ASSEMBLY"` and the site's own vote codes (`Yes`, `No`, `ER`; `Aye`, `Nay`,
  `Excused`...), not the API's. *What to do:* read each vote's `chamber` before counting votes or
  mapping codes.
- **An answer over 25,000 bytes is shortened (#76).** For every data tool (not `whats_changed`,
  `about_betanyc` or `about_data`), an answer over the budget is sent as JSON without
  indentation; a list keeps the results that fit and its paging line gives the next offset; an
  answer still over is cut, and the JSON before the `---` line is then incomplete, followed by a
  `[Cut: …]` note. *What to do:* page with `offset` (a page can be shorter than `limit`), and
  treat a `[Cut: …]` note as "ask for less", not as parseable JSON.
- **Transcripts and law sections come in parts; law trees are trimmed (#76).**
  `get_floor_transcript`, `get_hearing_transcript` and `get_law_section` give `text` one part at a
  time (up to 20,000 characters, `betanyc.text_page`). `get_law_tree` gives the deepest view that
  fits, with slim nodes (`LAW_NODE_FIELDS`) at the edge and `betanyc.documents_not_shown`. *What
  to do:* pass `text_offset` for the next part; pass `location_id` and `depth` to open a branch
  of a law tree.
- **Member records are read as of the session asked (#81, #82, #74).** The API gives a member's
  latest record whatever session is asked. Live and local, `get_member`, `search_members` and
  `list_members` now take `sessionYear`, `districtCode`, `shortName`, `sessionMemberId` and
  `alternate` from that session's `sessionShortNameMap` entry, leave out `incumbent` for a past
  session, and say in `betanyc.note` when the record is from another session. The local copy
  holds one row per member and session, from full records. *What to do:* do not expect the
  latest district for a past session, or `incumbent` on a past session's record.
- **`list_members` rows, and local `search_members` rows, are new summaries (#82).** Each row is
  `memberId`, `shortName`, `fullName`, `chamber`, `sessionYear`, `districtCode`, `incumbent`
  (current session only) and `sessionYearsServed`; other fields of the API's summary are gone.
  Local `search_members` gave full records in 3.0.1; live `search_members` still does. *What to
  do:* call `get_member` for anything else.
- **For people who keep a local copy:** the corpus is schema 3 (`sync_state.schema_version`).
  `fetch-data.js` and `sync.js` add the new tables and columns to an older copy, and an older
  copy still opens, but its members, committees, laws and transcripts are wrong or stale until
  refetched: run `node scripts/fetch-data.js --types=members,committees,laws,transcripts` once
  (with `--start-year=` as you built it). `sync.js` now exits non-zero when an item or an update
  list fails, and `fetch-data.js` when a year of agendas or calendars fails. `fetch-data.js`
  no longer asks for Assembly committees (the API has none). *What to do:* a scheduled job should
  treat a non-zero exit as "run it again", and should not read a type's date from
  `last_synced_at` alone: use `fresh_at_<type>` or `check-freshness.js`.

Not breaking, but worth knowing: the source line's description of what BetaNYC changed now
mentions the fields left out and the notes about the Assembly; its shape is the same as in
3.0.0.

### Added

- **Assembly votes and sponsor memos from nyassembly.gov (#95, #96; the data half of #80 and #84).**
  `scripts/fetch-assembly-bills.js` reads one nyassembly.gov page per bill through
  `scripts/assembly/fetch.js` (bills the sync stored with action in the Assembly, or
  `--backfill --session=YYYY` for a session's passed bills, resumable, `--limit`,
  `--max-minutes`, `--skip-days`, `--page-cache`, `--dry-run`) and stores the Assembly's committee
  and floor votes and Assembly bills' sponsor memos in new tables `assembly_bill_reads`,
  `assembly_votes`, `assembly_vote_members` and `assembly_memos` (corpus schema 3;
  `scripts/lib/assembly-store.js`), each bill in its own transaction after its page parses. Site
  codes are kept (`ER` is not mapped); `member_id` only on a unique short-name match. Exit 2 on a
  stop by the site keeps every bill written before it. `sync_state.fetched_at_assembly_bills`.
  `get_bill_votes` adds the stored Assembly votes after the API's Senate votes (`chamber:
  "ASSEMBLY"`, each labeled with its source and read date), and the "not in the API" note turns
  off when they are there, or says the page showed none, with its date. With no API key it
  still gives the stored Assembly votes, with `betanyc.senate_votes` saying the Senate's need a
  key (a bill whose page was not read still gets the "needs a key" error). `get_bill` gives an
  Assembly bill's memo in `betanyc.assembly_memo` (2,000 to 8,000 characters, placed first so a
  record too big for one answer is cut after it). `about_data` has a new `nyassembly` source.
  The corpus build runs it daily after the sync (30 + 15 minutes; a stop is a warning, not a
  failed build). The release check no longer judges the Assembly tables' growth.
- **Weekly cross-check against nyassembly.gov (#86).** `scripts/cross-check-assembly.js` compares
  up to 25 recent bills with Assembly action (sponsor, cosponsor count, same-as, action count,
  last action; vote totals recorded) and writes a dated markdown report, reusing pages read in
  the same job. `.github/workflows/cross-check.yml` runs it on Mondays once a corpus release
  exists, keeps the report as an artifact, and opens at most one rollup issue (`data-mismatch`).
- **`find_bill_discussion` (#103).** "What was said about this bill": passages from Senate floor
  and public hearing transcripts that name the bill, from the local copy's transcript text when it
  has some for the bill's two years, else from the API's `/transcripts/{year}/search` and
  `/hearings/{year}/search` (four requests at most). Each passage is checked: one naming the other
  chamber's bill with the same number (Assembly Bill 6953A for S6953) is dropped, and a match whose
  excerpts never show the bill is listed under `not_confirmed`. For the Assembly: each floor day
  from the local copy, with the transcript link at the bill's anchor, the Granicus video links and
  time stamps (links only, never fetched) and a short passage when the copy keeps text; and the line
  that Assembly hearing transcripts are not published online. Passages and links only, cut to fit
  the answer budget. Tool list budget +700 for this tool's 647 characters.
- **One schema 3 for every Assembly part (#95, #97, #98).** The bill-page store stays
  `scripts/lib/assembly-store.js`; the committee and schedule store is
  `scripts/lib/assembly-site-store.js`. `fetch-data.js` and `sync.js` create every new table.
  about_data's `nyassembly`, `assembly-transcripts` and `assembly-site` sources name one upstream
  (nyassembly.gov) and keep their own read dates; `assembly-site`'s date reads only the site's
  parts. The corpus build reads bill pages, then the transcripts they link, then the site's parts
  for the mode (not in `bill-detail`), each a warning when the site refuses.
- **Assembly floor transcripts in the local copy (#97).** New tables `assembly_transcripts` (one
  row per file: `session`, `file_name`, `date` from the file name, `header_date` as printed,
  `html_url`, `pdf_url`, `etag`, `last_modified`, `fetched_at`, `checked_at`, `byte_size`,
  `has_text`, `text`, `anchors_json`, `last_error`) and `assembly_transcript_bills` (one row per
  mention: `print_no`, `session`, `file_name`, `source` `bill-page` or `transcript-anchor`, `seq`,
  `anchor`, `text_offset`, `video_url`, `video_offset`). The bill-page step (#95) records each
  bill page's Chamber Video/Transcript links (asked in the same request) with
  `storeAssemblyTranscriptLinks(db, printNo, session, transcripts, readAt)` from
  `scripts/assembly/store-transcripts.js`; the new
  `scripts/fetch-assembly-transcripts.js` reads each linked file not yet read, and re-checks the
  last 14 days' files with If-None-Match, through the shared Assembly fetcher. Text is kept when
  `sync_state.include_transcript_text` is `1` (flags override). It writes
  `sync_state.fetched_at_assembly_transcripts`. File names come only from bill-page links.
  `corpus-build.yml` runs it after the sync; when the Assembly's site says stop (exit 3) the
  build warns and goes on. `list_floor_transcripts` and `get_floor_transcript` take
  `chamber: "assembly"` (default `senate`, unchanged), answered from the local copy with the line
  "from www2.assembly.state.ny.us, read {date}; collected by BetaNYC"; with no such copy they say
  so. The release check does not judge the transcript tables' growth. DATA-SOURCES.json: new
  source `assembly-transcripts`.
- **Assembly committees, rosters, leadership, agendas, floor calendars, hearings and session days
  from nyassembly.gov (#98, #99, #100, part of #85).** `scripts/fetch-assembly-site.js
  --part=<part>|daily|weekly|monthly` reads them through `scripts/assembly/fetch.js` into new
  corpus tables (`scripts/lib/assembly-site-store.js`) that keep history: a new version only when a
  record's hash changes, a "removed" version for a committee, roster line, leadership post or
  member gone from its page, nothing deleted; agendas, floor calendars and hearings are an
  archive. Each part is all or nothing, dated by `sync_state.fetched_at_assembly_<part>`. Exit 1
  when a part fails (nothing from it written), 3 when the site refuses (every part stops).
  Emails, office addresses and hearing contacts are not kept. `corpus-build.yml` runs `daily`,
  `weekly` or `monthly` with its mode, and treats exit 3 as a warning. Corpus schema version 3
  (`fetch-data.js` and `sync.js` create the empty tables).
- **`get_legislature_schedule` (#99, #100).** From a date (default today) for 1 to 31 days: the
  scheduled session days (`inSession` for one day), public hearings of both chambers from the
  joint hearing calendar and the Assembly committees' hearings pages, and Assembly committee
  agendas and floor calendars (bills as API print numbers), from BetaNYC's copy of nyassembly.gov.
  Tool-list budget raised by 800 characters for it.
- **The roster snapshot report checks the Assembly seats against nyassembly.gov (#91 seam, #98).**
  `scripts/export-snapshots.js` reads the copy of `/mem/` in the corpus (`assembly_members_site`)
  and lists each current-session district where it and the API disagree; with no copy it says
  the seats were not checked.
- **Assembly site reader, shared pieces (#94, part of #85).** `scripts/assembly/fetch.js` reads
  nyassembly.gov and www2.assembly.state.ny.us at build time only: one request at a time, at least
  4 seconds apart across processes (a lock in `NYS_ASSEMBLY_LOCK_DIR`), an honest User-Agent,
  robots.txt obeyed, a stop on 403, 429 or a challenge page, one retry on a 5xx, conditional GET
  for static files, and every other host refused, including the Granicus video host.
  `scripts/assembly/parse/` has a parser with a contract for each page type (bill page sections,
  members, committees, rosters, leadership, agendas, floor calendars, hearings, the session
  calendar and floor transcripts); a failed contract writes nothing. Fixtures saved on 2026-12-12
  in `test/fixtures/nyassembly/` (contact details scrubbed), and `scripts/assembly/canary.js`, a
  manual check of three live pages before a release. No tool changes yet.
- **`find_district` and party on member rows, from the State's district layers (#102).**
  `scripts/fetch-districts.js` (no API key) downloads the NYS GIS Clearinghouse's NYS Senate
  Districts and NYS Assembly Districts layers (ITS GIS Program Office; ArcGIS items
  `789201a43191477dbbc2078864a05bf1` and `bce964dbd79049e6880c6070d54aab80`) as GeoJSON in
  WGS 84, paging with `resultOffset`/`resultRecordCount` and checking the count query, into a new
  `districts` table (chamber, district, name, party, phone, email, district phone, office address,
  bounding box, `geometry_json`, `layer_edited_at` from the layer's `editingInfo.dataLastEditDate`,
  `fetched_at`, `source_url`), plus `sync_state` keys `fetched_at_districts`,
  `districts_senate_edited_at`, `districts_assembly_edited_at` and `districts_<chamber>_fetched_at`.
  Shapes are saved unsimplified (about 21 MB). A layer that does not come back as every district
  once is not saved. The corpus build runs it weekly (and in `bootstrap`); a failure warns and
  keeps the earlier shapes. The new tool `find_district {lat, lon}` (local corpus only,
  `openWorldHint: false`) finds the district shapes holding the point (ray casting, even-odd over
  every ring, so holes and MultiPolygons work) and gives each seat's members from the corpus for
  the current session beside the layer's name, party, office and edit date, with a note when they
  disagree saying which is older. Member answers from the local corpus get `party` (and
  `betanyc.party_from`) only when the layer's district and name match the member in the current
  session; a summary row without a chamber tries both chambers and takes the party only when
  exactly one matches. The layers' terms (`licenseInfo`) are a disclaimer with no limit on
  download or reuse. New `about_data` source `districts`, which gives their date (the corpus
  source's per-type line leaves them out, so the date is not said twice). `check-freshness.js`
  holds them to 9 days (`scripts/lib/freshness.js` and `src/corpusDates.ts`, type `districts`).
  The tool-list budget rises by 700 for the new tool (693 characters).
- **Corpus data releases (#89, #90).** `.github/workflows/corpus-build.yml` builds the local
  corpus in GitHub Actions every day (weekly members and committees, monthly laws; `bootstrap` and
  `bill-detail` by hand), checks it, and publishes it as a `corpus-YYYY-MM-DD-<sha7>` release
  that is never marked latest. Publishing is off until the repository variable
  `CORPUS_AUTO_PUBLISH` is `true`; the build needs the Actions secret `NYS_LEGISLATION_API_KEY`.
  New scripts: `scripts/build-release.js` (`VACUUM INTO`, `journal_mode=DELETE`,
  `integrity_check`, `zstd -19 --long=27`, `manifest.json`), `scripts/verify-release.js`
  (checksums, `quick_check`, row-count floors against the last release), and
  `scripts/pull-corpus.sh`, which installs the newest release on a host with no API key:
  checksums before and after decompressing, `quick_check`, refuses an older or stale build, and
  swaps the `data/corpus.db` symlink in one rename, keeping the previous file and moving older
  ones to `data/.trash/`. README: "Data releases (corpus-*)". CI installs `zstd` if a runner
  lacks it and runs on changes to shell scripts and the new workflow.
- **Who held a seat (#82).** `list_members` takes `district`: every member with a row for that
  chamber, session and district, oldest first. Two or more rows get `betanyc.note` saying the
  seat changed hands mid-session and that exact dates are on nyassembly.gov or nysenate.gov, not
  in the API. With no one marked as serving in the current session, the note names a later
  session that has the seat. Live, it filters the session's full list by each member's
  `sessionShortNameMap` entry.
- **`member_sessions` table (#81, #82).** One row per member, chamber, session and district:
  `session_member_id`, names, `alternate`, `incumbent_as_of_fetch` (current session only),
  `first_seen_at`, `last_seen_at`, and `left_observed_at`, the first fetch that saw `incumbent`
  false: BetaNYC's observation, not an official end date. Upsert only; never deleted.
  `served_from`, `served_until` and `source_url` are left empty for the reviewed roster (#91).
- `fetch-data.js --start-year=current`: the session current that day, so the weekly members and
  committees refresh, `fetch-data.js --types=members,committees --start-year=current`, moves to
  2027 on January 1.
- README "New session (January 2027)": what runs on its own, what a person reviews, and the
  daily members and committees refresh from January 1 to February 15, 2027 (#93).
- **`get_bill_lobbying` (#101).** Who registered to lobby on a bill, from COELIG's
  lobbyist registrations on data.ny.gov (`se5j-cmbb`), 2019 on: one item per filing with the
  lobbyist, clients, people lobbied, contract period, focus as filed and a link to the filing's
  rows. Local copy only (`openWorldHint: false`). New script `scripts/fetch-lobbying.js`
  (`npm run fetch-lobbying`; `--sessions`, `--from-dir`, `--save-dir`, `--force`,
  `--delay-ms`): no key; one metadata request, then, when the dataset changed, one SODA query
  per two-year period for its State Bill rows grouped to distinct rows (386,284 rows for 2019 to
  2026, under 3 minutes, measured 2026-12-13). New tables `lobbying_filings` (raw values),
  `lobbying_bill_refs` (normalized print numbers: `S568-B` is `S568B`, base `S568`) and
  `lobbying_sessions`; `sync_state.fetched_at_lobbying` and `lobbying_source_updated_at`.
  `scripts/lib/lobbying.js` reads bill numbers out of COELIG's free-text focus field and holds a
  streaming CSV reader. The corpus build runs it in every mode, and a failure fails the build.
  New `lobbying` source in `DATA-SOURCES.json` and `data.json`, with an about_data freshness
  hook; `check-freshness.js` holds `fetched_at_lobbying` to 9 days (type `lobbying` in
  `scripts/lib/freshness.js` and `src/corpusDates.ts`, dated in its own about_data source only).
  An empty answer says no filing named the bill number, never that no one lobbied.
  Tool-list budget raised by 1,000 characters for the new tool. The bi-monthly reports
  (`t9kf-dqbc`) and client reports (`qym9-xzj6`) are not downloaded: too large to query (a
  filtered count timed out after 240 s).
- **`find_bill_video` and `find_video_by_date` (#123).** For a bill: every committee meeting,
  floor session and public hearing where it came up, in both chambers, oldest first, each with
  date, time and place where the record gives them, what happened, the official record and the
  video. For a day: every floor session, committee meeting and hearing. Assembly floor video comes
  with its Granicus time stamp (links only, from nyassembly.gov bill pages); Assembly hearings with
  their committee page's video link; everything else says where that chamber's video lives and
  what is missing. Senate events come from the bill record (`committeeAgendas`, `votes`,
  `calendars`, `actions`), `GET /agendas/meetings/{from}/{to}`, the floor transcript list and the
  hearing search by `date:`; keyless, from the local copy. Senate video is not linked: an optional
  YouTube Data API lookup is built **off by default** (`NYS_SENATE_VIDEO=youtube`,
  `YOUTUBE_API_KEY`, `NYS_SENATE_YOUTUBE_CHANNEL_ID`), waiting for BetaNYC's decision.
- **`get_member_bills` (#124).** The bills a member sponsored, co-sponsored or multi-sponsored
  (Assembly) in one session, with status and link, paged. Prime sponsors from the local copy first
  (keyless), else the live search `sponsor.member.memberId:{id}`; co- and multi-sponsors live only
  (`\*.coSponsors.items.memberId`, `\*.multiSponsors.items.memberId`). Resolutions are left out
  unless asked (`billType.resolution:false`). The member is checked for chamber and session first.
- **`get_member_profile` (#125).** One member for a session in one call: seats held (in order),
  sessions served, committees (Senate committee records with titles; Assembly rosters from the
  copy of nyassembly.gov), sponsored and co-sponsored bill counts (from `get_member_bills`) and
  links. Each part names its source; a part with no data says why.
- **`search_remarks` (#126).** What a member said, by speaker: their own turns in Senate floor and
  hearing transcripts, and Assembly floor transcripts in a local copy, optionally on a topic, as
  passages with the transcript to open. Local transcript text first; otherwise the Senate's search
  plus the newest three matching transcripts read whole. Same-surname senators (`SENATOR C. RYAN`
  for shortName `RYAN C`) and Assembly initials are matched exactly; presiding turns are left out.
  The data map is `docs/speaker-data-map.md`.
- `fetchMeetings` in `src/committees.ts`, shared by `get_committee_meetings` and the video finder.

### Changed

- **Corpus build wired to the merged scripts (#93, #73; epic #79).** `weekly` (and `monthly`)
  fetches only the current session's members and committees
  (`fetch-data.js --types=members,committees --start-year=current`). `bill-detail` now runs
  `fetch-data.js --detail --session=<session> --types=bills,agendas,calendars` after the sync,
  keeping bill text unless the new `no_text` input is checked; the fetch stops itself after 240
  minutes and the build publishes what it saved, so a second run goes on from there. Two
  schedule lines, `17 11 1-31 1 *` and `17 11 1-15 2 *`, start a `weekly` build each day from
  January 1 to February 15, 2027 (the plan job tells them from the daily line by
  `github.event.schedule`; they wait for `CORPUS_AUTO_PUBLISH` like the daily run). README "New
  session" says to remove them after February 15, 2027. `test/corpus-build-workflow.test.js`
  keeps the plan job and the cron lines in step.
- Shorter descriptions for `search`, `get_updates`, `get_floor_transcript`, `get_hearing_transcript`
  and `list_floor_transcripts` (same meaning), to make room in the tool-list budget for the
  `chamber` parameter and the new `assembly-transcripts` topic (#97).
- **`list_committees`, `get_committee` and `get_committee_meetings` answer for the Assembly from
  BetaNYC's copy of nyassembly.gov (#98, #99)** when the local copy has it, for the session it was
  read in: the committees with chairs and member counts, a committee's chair and members with the
  roster changes seen, and its archived agendas and public hearings. Each answer names
  nyassembly.gov (New York State Assembly) as the source, says BetaNYC collected and reshaped it,
  gives the date that part was read, and says the site has no party, vice chair or ranking
  member. Otherwise the #60 note stands: the API has no Assembly committees. `about_data` has a
  third source, `assembly-site`.
- **`fetch-data.js --detail --session=YYYY [--types=bills,agendas,calendars]` (#73).** Fetches
  each of a session's summary rows from its own endpoint (`/bills/{session}/{printNo}`,
  `/agendas/{year}/{no}`, `/calendars/{year}/{no}`, as `sync.js` does) and saves it whole. Agendas
  and calendars cover both calendar years of the session; an even year means its session. It saves
  each row as it arrives and skips rows already full, so a stopped run resumes; it exits non-zero
  on any failed item, stops after 10 failures in a row, and on a clean pass writes
  `sync_state.detail_at_<type>_<session>`. Only the client's pacing applies (`--delay-ms` only when
  given). Bills are about 25,000 calls a session. `--no-text` asks each bill with
  `view=no_fulltext` (bills.html), so the copy stays smaller; the default matches `sync.js`, text
  included. The row is still `full`; `get_bill` with `full_text` on such a row (active version's
  `fullTextFormats` is `[]`, recorded) asks the API with a key, and says the copy has no text
  without one (`betanyc.text_note`).
- `start_year` describes the full load: a `fetch-data.js` run with `--types` never writes it, and
  a full run never moves it later, so the weekly members and committees refresh leaves it alone.
- **Roster snapshots reviewed by a person (#91).** `.github/workflows/roster-snapshot.yml`
  (Mondays 10:23 UTC, and by hand) installs the newest corpus release, runs
  `scripts/export-snapshots.js`, and opens a pull request when the rosters changed, listing who
  appeared, who the API now shows as not serving, who changed district or committee, and which
  rows need dates; then it starts CI on the branch with `gh workflow run`. A week where only the
  fetch date changed opens nothing, and before the first corpus release the job stops green.
  Files: `data/snapshots/member-terms.json` (one row per member, chamber, session and district;
  a person fills `served_from`, `served_until`, `source_url`) and
  `data/snapshots/senate-committees.json` (chair, vice chair, members with titles, meeting day,
  time and place), one row per line in a stable order. An export never drops a row or a field a
  person filled, and marks new or changed rows `needs_review`. `scripts/load-snapshots.js` loads
  the reviewed dates and sources into `member_sessions`; the corpus build runs it ("Load the
  reviewed roster snapshots"), and writes `member_terms_loaded_at` and `member_terms_with_dates`
  to `sync_state`. Needs the repository setting "Allow GitHub Actions to create and approve pull
  requests". README: "Roster snapshots".
- **Freshness watcher (#92).** `.github/workflows/freshness-watch.yml` (daily 13:53 UTC) reads the
  newest corpus release's manifest, runs `scripts/check-freshness.js --manifest`, and keeps one
  issue labeled `data-stale` open while a type is over its limit or no release appeared in 36
  hours, commenting daily and closing it when fresh again. It opens nothing while
  `CORPUS_AUTO_PUBLISH` is not `true` or before the first release. The decision is
  `scripts/freshness-watch.js`. README: "Freshness watcher".
- CI can be started by hand (`workflow_dispatch`), so the roster workflow can start it on its
  branch, and runs on changes to `data/snapshots/`.
- `scripts/fetch-data.js` and `scripts/sync.js` send every request through one shared client, `scripts/lib/api-client.js` (#87). It sends one request at a time, at least `NYS_API_MIN_INTERVAL_MS` apart (default 500 ms). On a 429 it waits `Retry-After` plus jitter and retries; on a 502, 503, 504 or network error it backs off exponentially with jitter. It gives up after four retries and never retries a 400 or other 4xx. Before, one 429 or 503 lost the item. The key is removed from every error message and log line.
- `scripts/sync.js` now exits non-zero when an item fails or the updates list cannot be read. It already left the sync time unchanged; now a scheduled job also sees the failure.
- **Tool descriptions match what the API and the local copy give (#78).** `get_member` no longer
  promises contact information and party (live: names, district, chamber, sessions served, and an
  email under `person`; no party or phone); `list_laws` no longer lists the NYC Administrative
  Code, which is not among the API's law bodies; `search_bills` says the local copy searches
  titles, summaries and sponsor names, not full text, and how phrases and hyphens are read;
  `get_bill` says its votes are the Senate's and names the missing Assembly votes and memos;
  `list_bills` gives each source's order (live: earliest published first, the API's default
  `publishedDateTime:ASC`) instead of "in order of introduction"; `get_agenda`'s vote records are
  the Senate committees'. DATA-SOURCES.json and data.json say the same.
- **No answer is larger than about 25,000 bytes (#76, #53).** In the 2026-12-12 QA pass,
  `list_bills` with `limit: 5` from the local copy was 110,769 characters (synced bills are the
  whole `/bills/{session}/{printNo}` record, with every amendment's full text: up to 417,906
  characters for S2026-2025), a `search_bills` answer 55.7 KB, `get_floor_transcript` 912,806
  characters, and `get_law_tree` up to 3 MB (PBA). Claude Code refused the first two inline; it
  documents a 25,000-token ceiling per MCP answer and warns above 10,000 tokens. `ANSWER_BUDGET`
  (`src/limits.ts`) is 25,000 UTF-8 bytes, about 7,000–8,000 tokens of JSON. Measured on real
  records from the local copy, before → after: `list_bills` limit 5, 111,078 → 8,796 bytes;
  `list_bills` default 25, 427,848 → 24,995 (21 rows shown, next offset given); the search above,
  57,272 → 4,650; `get_bill` S2026, 424,021 → 24,534; `get_bill` S1327 (8 votes), 168,070 →
  20,316; the floor transcript, 914,111 → 21,591 per part; PBA's tree, 3,077,347 → 15,540; PBH
  §2807-C, 547,858 → 24,945 per part.
  - `list_bills` and `search_bills` rows keep the bill summary fields that identify a bill and say
    where it stands (`BILL_ROW_FIELDS`: `basePrintNo`, `session`, `basePrintNoStr`, `printNo`,
    `billType`, `title`, `activeVersion`, `year`, `publishedDateTime`, `substitutedBy`, `sponsor`,
    `summary`, `signed`, `adopted`, `vetoed`, `status`, `programInfo`, `url`), live or local; the
    payload's `betanyc.rows` says so. A live row also dropped `actions`, `milestones`,
    `publishStatusMap` and `reprintOf` (a recorded live row was about 5,700 bytes).
  - `get_bill` asks the API for `view=no_fulltext` ("identical to the default response except the
    full text will be omitted", bills.html) and, live or local, leaves out every amendment's
    `fullText`, `fullTextHtml` and `fullTextTemplate`, the memo of each version but the active one,
    and the member lists in `votes` (each vote code keeps its `size`). New parameters:
    `full_text` (default false) gives the bill's identity and the active version's `fullText`
    instead, and `text_offset` (characters, with `full_text` only) pages through it.
    `betanyc.left_out` and `betanyc.text_page` say what was left out and where the next part
    starts.
  - `get_bill_votes` keeps each member's `memberId`, `shortName`, `fullName` and `districtCode`
    (`betanyc.members` says so): S1327-2025's eight votes were 61 KB without indentation.
  - `get_floor_transcript`, `get_hearing_transcript` and `get_law_section` take `text_offset` and
    give the `text` one part at a time (`betanyc.text_page`: `text_offset`, `characters_shown`,
    `characters_total`, `next_text_offset`, `note`). A part is as large as fits the budget
    (up to 20,000 characters).
  - `get_law_tree` takes `location_id` (start at that document, found without case) and `depth`
    (levels to show). By default it shows the deepest view that fits, every field before slim
    nodes at each depth (`LAW_NODE_FIELDS`: `locationId`, `title`, `docType`, `docLevelId`,
    `fromSection`, `toSection`, `repealed`); a document at the edge carries
    `betanyc.documents_not_shown`. A `location_id` not in the tree is an error (keyless) or is
    asked live (with a key).
  - The backstop, for every data tool (not `whats_changed`, `about_betanyc`, `about_data`): an
    answer over the budget is sent as JSON without indentation; a list then keeps the results that
    fit and its paging line says the next offset; anything still over is cut, keeping the source
    lines, with a note giving the original size and how to ask for less (`capAnswer`).
  - DATA-SOURCES.json: both sources add the `fields-removed` step, and their `changes.detail`
    says what is left out; the source line of every answer says so in short. data.json
    regenerated.
- **A date for every type, and a freshness check (#88).** `sync.js` writes
  `sync_state.fresh_at_<type>` for `bills`, `agendas`, `calendars`, `laws`, `floor_transcripts` and
  `hearing_transcripts`: the window's end, only when that type's feed had no failed item and the
  window started no later than the type's previous date (an older copy's undated laws get none
  until `fetch-data.js --types=laws` runs once). A failure in one type no longer holds back the
  others' dates; `last_synced_at` still moves only when every feed worked. Both scripts write
  `schema_version` (`2`, `scripts/lib/corpus-schema.js`). `src/corpusDates.ts`: `CorpusType`
  splits `transcripts` into `floor_transcripts` and `hearing_transcripts`; `SYNCED_TYPES` covers
  every type with a feed; a type's date is the latest of its keys (`scripts/lib/freshness.js`
  holds the same table); `about_data` names the corpus release (`build_id`, `build_created_at`)
  and gives every type's date. New `scripts/check-freshness.js` (`npm run check-freshness`):
  `--db=<path>` or `--manifest=<path>`, `--now`, `--json`; prints type, date, age, limit, ok; exit
  0 fresh, 1 stale or undated, 2 usage or unreadable. Limits: bills, agendas, calendars 2 days;
  laws and transcripts 3; members and committees 9, or 2 from January 1 to February 15 of an odd
  year.
- **`list_members` rows are summaries read as of the session asked (#82)**: ID, short and full
  name, chamber, district, `sessionYearsServed`, and `incumbent` for the current session. Live,
  the list asks for `full=true` and cuts each record back to that.

### Fixed

- **Scripts run through a symlinked folder did nothing.** `scripts/lib/corpus-release.js` (and four other scripts) checked whether it was the script being run by comparing `process.argv[1]` as typed with its own real path. Through a symlinked folder (macOS `/tmp` is `/private/tmp`; a host's service folder may be a link) they printed nothing and exited 0, so `pull-corpus.sh` read an empty build id and refused every release. They now compare real paths (`scripts/lib/is-main.js`). Found in the end-to-end run of epic #79.
- `test/corpus-helpers.test.js` assumed the machine has no local corpus; with a `data/corpus.db` whose bills were downloaded after the last sync it failed. It now accepts either wording.
- **`get_committee` gave a Senate committee's name and date only: no chair, members, or meeting
  day, time and place (#72).** `fetch-data.js` saved the committee list's summaries, and
  `get_committee` answered any row it found. `fetch-data.js` now asks the list with `full=true`
  (documented in committees.html, checked live 2026-12-13: 41 Senate committees for 2025), so each
  row is the whole committee: `committeeMembers` with each member's `title` (`CHAIR_PERSON`,
  `VICE_CHAIR`, `MEMBER`), `meetDay`, `meetTime`, `location`, `referenceDate`, `reformed`. It also
  saves every version from `/committees/{session}/senate/{name}/history?full=true` in a new
  `committee_versions` table (key `session_year, chamber, name, reference_date`; columns
  `reformed`, `raw_json`), and drops a committee that is no longer in the session's current list.
  Senate only: the API has no Assembly committees (#60), so it no longer asks for them. About 42
  calls a session; `node scripts/fetch-data.js --types=committees --start-year=<session>` refreshes
  one session and writes `fetched_at_committees` on a clean run. `list_committees` from the copy
  still gives the four list fields, not the members. The `Committee` type in
  `src/committees.ts` now matches the API (no `chair` field: the chair is the member titled so).
- **`get_bill`, `get_agenda` and `get_calendar` answered list summaries from the local copy as if
  they were whole records (#73).** `bills`, `agendas` and `calendars` gain a `detail_level`
  column, `summary` or `full`: `fetch-data.js`'s list downloads write `summary`; `sync.js` and the
  new `fetch-data.js --detail` write `full`. Rows from before the column are given a level once,
  from their shape (a bill with `amendments`, an agenda with `committeeAgendas`, a calendar with
  its entries; `scripts/lib/detail-level.js`, recorded in `sync_state.detail_level_inferred`); the
  server reads a missing level the same way (`src/detailLevel.ts`). With an API key, a summary row
  counts as missing and the answer comes live. With none, the summary is answered with
  `betanyc.detail_level: "summary"` and `betanyc.summary_note` saying what it leaves out and how to
  get the whole record. The same goes for a committee row without members. Local `list_agendas`
  and `list_calendars` give each row in the list item's shape, so full rows do not swell a list.
- **`get_bill_votes` let an empty list read as "no votes" for the Assembly (#80).** Every vote
  record in the Open Legislation API is a Senate vote (bills.html documents `votes` with a Senate
  example only; checked against the data: no Assembly vote records on 2025 bills, though 1,015
  Assembly bills that session passed the Assembly). For an Assembly bill, or a bill whose status,
  milestones or actions show it in the Assembly, the answer now carries `betanyc.note` saying the
  API has no Assembly votes and linking
  `https://nyassembly.gov/leg/?bn=<A|S + 5 digits>&term=<odd year>&Committee%26nbspVotes=Y&Floor%26nbspVotes=Y`.
  The note turns itself off when the votes include an Assembly vote (`src/assembly.ts`). The bill
  is still read with `view=no_fulltext`; `getBillForVotes` returns the record, `votesOf` its votes.
  The tool description now says "Senate committee and floor votes".
- **`get_bill` said nothing about an Assembly bill's sponsor memo (#84).** bills.html: the memo is
  "Only available for senate bills." An Assembly bill's answer, live or local, now carries
  `betanyc.note` with a link to the memo on nyassembly.gov (`&Memo=Y`), plus the votes note above
  when it applies.
- **`search_bills` sent a term the local search could not parse to the live search, where a hyphen
  means NOT (#77).** `e-commerce` made FTS5 throw ("no such column: commerce"), `query()` in
  `src/db.ts` swallowed it, and the live search returned 21,981 unrelated bills. The term is no
  longer passed to FTS5 as is: `src/searchTerms.ts` reads it in the Senate's syntax and writes an
  FTS5 query in which every word and phrase is an FTS5 string (so punctuation inside a word is
  text), keeping AND, OR, NOT, parentheses, `word*`, `-word` (NOT) and the `title:`, `summary:` and
  `sponsor:` fields; another field goes live. A query FTS5 still cannot parse is retried with every
  word required. A term with syntax in it gets `betanyc.note` saying how it was read. The live
  search gets each hyphenated word, outside quotes, in double quotes, and the answer says so.
- **`get_committee_meetings` for an Assembly committee ended with "Try another year" (#83).** The
  hint is now skipped for the Assembly, as `list_committees` does.
- **Members in past sessions held the member's latest record (#81).** `/members/{year}/{chamber}`
  gives each member's latest session record whatever session is asked, and `fetch-data.js` saved
  it under the year asked, so 1,035 of 1,259 Assembly rows for 2009–2023 held a later record and
  131 the wrong district (Pretlow under AD-89 in 2009; he held AD-87). `fetch-data.js` now asks
  for full records (`full=true`, documented in members.html, verified live 2026-12-13) and writes
  one row per entry in each member's `sessionShortNameMap`, with that entry's `districtCode`,
  `shortName` and `sessionMemberId` (`scripts/lib/members.js`). The stored record is read as of
  its session, and drops `incumbent` for a past session, since the flag is about now. The upsert
  now updates `district`, not only `raw_json`. In an even year the next session is fetched too
  (the API files Frank Jereis, AD-90, under 2027 only). If `full=true` is ever refused (400), it
  falls back to one call per member. `members.detail_level` is `'full'` for these rows.
- **Former members sat beside their successors with nothing to tell them apart (#74).** List and
  search rows now carry `incumbent` for the current session (from the full records), and an
  answer holding a former member says what `incumbent: false` means.
- **`get_member` gave a 2027 record for a 2025 question without a word (#82).** A record from
  another session is now read as of the session asked (from `sessionShortNameMap`), or
  `betanyc.note` says which session it is from and to ask for it. `search_members` and
  `get_member` point forward when only a later session has the member, not back to 2023.
- A members-only `fetch-data.js` run overwrote `start_year` and set `include_law_text` and
  `include_transcript_text` to `0`, which would have stopped the sync fetching law text. Now
  it leaves `start_year` alone, and each text setting is written only by a run that fetched that
  type.
- `fetch-data.js` skipped a failed year of agendas or calendars without a word, still saved that type's download date, and exited 0 (#54). A failed year now counts as a failed item, like the other types: no date for that type, and a non-zero exit. A 400 fails the run. An empty year (or the API's 404) is still fine.
- **Laws and floor transcripts in a local copy were months behind, with no date (#75).** The sync
  read only the aggregate updates feed, so laws and transcripts changed only when `fetch-data.js`
  ran again. `scripts/sync.js` now reads every update list the API has: `/laws/updates/{from}/{to}?detail=true`
  (each changed law's tree is fetched again, and on a copy built with `--include-law-text` each
  changed document with its text), `/laws/tree/updates/{from}/{to}` (that tree again; a row that
  holds a section's text keeps it), `/laws/repealed?fromDate=&toDate=` (sets the new
  `law_sections.repealed_date`; this list filters on the publication date, so the range reaches
  31 days back), `/transcripts/updates/{from}/{to}` and `/hearings/updates/{from}/{to}` (each
  changed transcript fetched again; its text kept only on a copy built with
  `--include-transcript-text`). Paths, parameters and answers checked against laws.html,
  transcripts_floor.html and transcripts_ph.html and once live on 2026-12-13.
- `fetch-data.js` rewrote `include_law_text` and `include_transcript_text` from its own flags on
  every run, so `--types=members` turned a copy with law text into one marked without. It now
  writes each only when that run downloaded laws or transcripts.
- `list_hearing_transcripts` never answered from a local copy: `localListHearingTranscripts`
  sorted by a `date` column that `hearing_transcripts` does not have, the query failed and
  `query()` returned null, so the tool went live (or, with no key, said the copy had none). It
  now sorts by the hearing's `date` in its JSON, then its `id`.

### Tests

- `test/api-client.test.js`: 429 with `Retry-After` (seconds and HTTP date), 503 backoff, 400 and other 4xx not retried, giving up, pacing, one request at a time, and the key never in a message or log.
- `test/fetch-data-dates.test.js`: a failed, 400 or 404 year of agendas and calendars.
- `test/sync-failures.test.js`: `sync.js` exit code and sync time when an item or the updates list fails.
- `test/answer-size.test.js`: oversized bills, transcripts, a law section and a law tree stay under the 25,000-byte budget, with notes; `full_text` and `text_offset` page through text; the backstop cuts and keeps the source lines (#76).
- `test/sync-feeds.test.js`: each new feed, text kept or dropped, a tree that keeps a section's
  text, repeals, a failure in one type withholding only that type's `fresh_at`, the gap rule, and
  `fetch-data.js` leaving the text flags alone.
- `test/check-freshness.test.js`: dates, limits and the seating window, the CLI on a database and
  a manifest, exit codes, and the server's type table matching the script's.
- `test/corpus-dates.test.js`: a date for every type, and the release in `about_data`.
- `test/local-copy.test.js`: the local copy lists its hearings, newest first, from the scripts' own schema.
- `test/fetch-data-members.test.js`, `test/members-seats.test.js`, `test/members-api-answers.test.js`: member rows per session from recorded full lists (Pretlow 2009 AD-87, Brian Miller AD-101 in 2019, AD-36 Mamdani then Moreno, AD-90 and the 2027 hint, 150 Assembly seats with 4 former members), re-runs, the 2027 rollover with a fixed clock, and the `full=true` fallback. `test/live/contract.test.js` checks that `full=true` still works on the member list.

## [3.0.1] - 2026-12-09

Hardening pass before the 2027 session (#57). 3.0.1 also carries the committee meetings fix (#55, PR #56).

### Fixed

- **`get_committee_meetings` failed on every call (#55).** It requested
  `/committees/{session}/{chamber}/{name}/meetings`, an endpoint the Open Legislation API does not
  have. The API matched it to `/committees/{session}/{chamber}/{name}/{ISODateTime}` (a committee
  version at a given time) and rejected `meetings` as a date: errorCode 1, `referenceDateTime`,
  `receivedValue: "meetings"`. The tool now reads `GET /agendas/meetings/{from}/{to}` (Senate
  Agenda API) for the session, January 1 of the session year to December 31 of the next, in pages
  of 1,000, and keeps the meetings of the named committee and chamber, matching the name without
  case. `limit` and `offset` page through that committee's meetings; `total` is its count.
  Results are earliest first, as the API orders them. Each item is the API's own meeting record
  (`agendaId`, `committeeId`, `addendum`, `weekOf`, `meeting`); the old `CommitteeMeeting` type
  described a shape the API never returned. Bills and votes are not in this endpoint: the answer
  points to `get_agenda` with the meeting's `agendaId`. A `betanyc.note` says what was filtered,
  and, when nothing matches, `betanyc.committeesWithMeetings` lists the names that did meet. An
  Assembly committee gets an empty list and a note: the Senate publishes agendas for Senate
  committees only. Docs: https://legislation.nysenate.gov/static/docs/html/agendas.html

- **Identifiers are one path segment and never empty (#58).** `print_no` (get_bill,
  get_bill_votes), `law_id` and `location_id` went into the request path unencoded, so `/`, `?`,
  `#` and `..` changed the endpoint: `get_bill {print_no: "../../laws/EDN"}` returned the Education
  Law tree, `get_law_section {location_id: "6233/updates"}` the section's update feed, and
  `print_no: "S11?view=info"` changed `view`. They are now `encodeURIComponent`ed, like the
  committee, transcript and hearing names already were. An empty identifier still reached a
  listing (`get_bill {print_no: ""}` returned `/bills/2025`, 50 bills; `get_committee` with no
  name the committee list; `get_floor_transcript` with no date every transcript;
  `get_law_section` with no location the whole law; `get_bill_updates` with no dates the last
  seven days). Identifiers and update dates are now trimmed and must not be empty, `.` or `..`
  (a URL reads those as folders even encoded). Recorded live, 2026-12-09.
- **Years and IDs must be whole numbers (#64).** `session_year` and `year` must be whole
  four-digit numbers; `member_id`, `calendar_no` and `agenda_no` whole numbers, 0 or more. A
  fraction or a negative was sent and came back as "nothing at that address" (the API's own
  reply: "No API endpoint matches this path"). Even session years stay valid (API Conventions,
  "Session years").

- **`search` applied `session_year` only to bills (#59).** For agendas, calendars, transcripts
  and hearings it was dropped without a word (recorded: agendas "Finance" 2,501 in all years,
  120 at `/agendas/2025/search`). Those four now use `/{type}/{year}/search` (agendas.html,
  calendars.html, migration.html); there the number is a calendar year, and the parameter's
  description says so. Laws have no year (`/laws/search`, laws.html): a year is refused with a
  `SearchFilterError` instead of being dropped. The old test that sent a year to `/laws/search`
  now expects the refusal.
- **Assembly coverage stated plainly (#60).** committees.html: "Assembly committee data is
  currently not sent to us at this time. chamber must be 'senate'." `list_committees` for the
  Assembly adds `betanyc.note` to its empty list, and `get_committee`'s 404 for the Assembly says
  the API has no Assembly committees instead of "nothing at that address". Descriptions now say
  agendas and floor transcripts are Senate-only, most Assembly hearings are missing
  (transcripts_ph.html), and `list_members` rows are summaries without a full name or contact
  details (members.html: `full` defaults to false). The tool list is 28,499 characters of its
  28,500 budget.

- **An unreadable or empty answer is a plain error (#61).** A 200 whose body is not JSON (a
  maintenance page, a cut-off body) gave `get_bill failed: Unexpected token '<'…`; `result: null`
  gave `Cannot read properties of null`; and `result: {}` came back from `get_bill` as a bill
  holding only `url`. `http.ts` now reports an unparseable 200 as `UpstreamError` kind
  `unreadable`, and `apiFetch` refuses a body that is not the documented envelope, a `result` that
  is missing or empty, and a `… list` without `items` (API Conventions, "Response envelope"),
  with `UnexpectedAnswerError`. Both say there is no data and to try again. Every recorded 200
  answer passes these checks (test).
- **A 400 says why (#61).** `badRequestSentence` reads the API's `errorCode` and `errorData`
  (API Conventions, "Errors"): an `invalid-parameter` names the parameter, the value and its rule
  (`printNo` `([ASLREJKBC])([0-9]{1,5})`, `from, to` "Range start must not exceed range end");
  errorCode 100 is invalid search syntax, or, when `errorData` says so, an offset past the API's
  result window (recorded: 500,000).

- **The local copy finds a bill the way the API does (#62).** `localGetBill` looked up the print
  number and year as typed; the copy keys bills on the base print number and the odd session
  year. It now removes spaces, upper-cases, drops an amendment letter (`localPrintNo`, prefixes
  `ASLREJKBC` per the API's `printNo` constraint) and maps an even year to its session
  (`sessionOf`; API Conventions, "Session years", "Bill print numbers"). The session mapping also
  applies to the local bill search and list, members and committees; a committee name matches
  without case, as the API does (recorded). Without a key, `S1234A`, `S 1234` and 2026 were
  "not in the local copy"; with a key they cost a live call.
- **The corpus scripts store calendars (#63).** `fetch-data.js` read `c.calendarNo` and
  `sync.js` `id.calNo`; the API's field is `calendarNumber` in calendar lists, calendars and
  update ids (calendars.html; recorded). `fetch-data.js` wrote NULL into a NOT NULL column and its
  bare `catch {}` (#54) skipped the year; `sync.js` matched no calendar update. The office corpus
  synced 2026-12-09 had 0 calendars. After updating, run `fetch-data.js --types=calendars`.

### Changed

- **An empty list for a year says to try another year (#57; operator decision 2026-12-09).**
  From January 1, 2027 a tool given no year asks the 2027 session (`currentSessionYear`), which
  has no bills until they are introduced; the answer was only "No results." It now adds, for
  example, "No session_year was given, so this asked the current session, 2027. Try another
  year, such as 2025." (`tryAnotherYear`). The example is computed from the year asked, never
  fixed: the session before for `list_bills`, `list_members`, `list_committees`,
  `search_members` and `get_committee_meetings`; the calendar year before for `list_calendars`,
  `list_agendas`, `list_floor_transcripts` and `list_hearing_transcripts`. A listing given a
  year says "Nothing for {year}." with the same hint. A search or one committee's meetings can be
  empty in a full session, so they add it only when no year was given; the Assembly committee
  list keeps its #60 note instead. Without a key, a default year not in the local copy gets the
  hint too. Not added after a past-the-end offset, which keeps its own line.
- **Tool-list size budget raised from 28,500 to 29,500 characters** (`test/tool-list.test.js`,
  operator decision). It measured 28,499 after #60's coverage notes, so the next description fix
  would have had to cut another. Still a ceiling, with a dated comment saying why.
- **Not changed, by decision:** `list_members` does not ask the API for full member records
  (`full=true`; about 1.9 KB a member). Its description says rows are summaries (#60);
  `get_member` and `search_members` give full records.

### Tests

- Recorded API answers in `test/fixtures/live/` (by `test/live/record-fixtures.js`, key never
  saved) and `test/helpers/fixtures.js`, which serves them as `fetch` replies.
  `test/identifiers.test.js`: 42 tests, 37 of which fail on 3.0.0.
- `test/search-year-and-coverage.test.js`: 13 tests.
- `test/unexpected-answers.test.js`: 18 tests, 15 of which fail before this fix; one runs every recorded 200 answer through the new checks. All recorded answers from the hardening pass are now in `test/fixtures/live/` (149 files, 1.3 MB).
- `test/local-copy.test.js`: 5 tests; runs `fetch-data.js` and `sync.js` against recorded answers. 3 fail before this fix.
- `test/routes-and-defaults.test.js`: 36 tests written from the first mutation run's survivors:
  each tool's request path and parameters, the default session year (including January 2027),
  retry timing and Retry-After, and two small parsers.
- `test/live/contract.test.js`: 23 opt-in live checks of the response shapes the code reads
  (`npm run test:live`; never in CI).
- Mutation testing: `npm run mutate` (Stryker 10.1.1, dev dependency; `stryker.config.json`,
  `test/mutation-run.mjs`). Score 63.84% on 3.0.0; 69.72% after this pass.
- `test/empty-year-hint.test.js`: 12 tests, 9 of which fail before the change (3 guard what
  must not get a hint).
- Report: `docs/testing/2026-12-hardening-report.md`.

## [3.0.0] - 2026-11-19

Adds `about_data`, the third tool BetaNYC is adding to each of its MCP servers, and moves to
shared module 1.5.2. Every answer now says where it came from and how current it is. Fixes the
local copy's sync times and a repeated result in live paging. This release was prepared as
2.7.0; it is 3.0.0 because the changes below under "Breaking changes" can break a caller that
worked with 2.6.0 (Semantic Versioning). Tracking: BetaNYC/betanyc-ai-workspace#1655 and
#1672 (epic #1652); epic #29.

### Breaking changes

Each item compares with 2.6.0 and says what a caller must do differently.

- **The end of every data answer changed.** 2.6.0 ended each answer with a `---` line and
  "Data sourced from the NYS Open Legislation API, maintained by the New York State Senate. …
  Verify critical information at legislation.nysenate.gov." After the same `---` line there
  are now: on a list, a paging line; on a list from the local copy, an order line; the
  source line from the shared `provenance()` (`BetaNYC modified this data: <what BetaNYC
  did>. This copy should not be considered the official record.`, then the fetch time in
  New York time to the minute for a live answer, or `As of <date> …` for the local copy,
  then `Official record: Open Legislation API (New York State Senate),
  https://legislation.nysenate.gov/`); sometimes a note about the local copy's date; and the
  caveat to verify at legislation.nysenate.gov. *What to do:* take the JSON from before the
  first `\n\n---\n`, as before, and do not look for the old "Data sourced from" sentence.
- **Every list tool's `limit` has a maximum, a higher one is lowered, and bad numbers are
  refused.** In 2.6.0 only `search_bills` and `search` (100) and `list_bills` and
  `get_bill_updates` (500) had a maximum, and a higher `limit` was an error. Now a higher
  `limit` is lowered to the maximum, and the paging line says "limit lowered to N". The
  tools that had none now have one: `search_members` and `get_committee_meetings` 100;
  `list_members`, `list_committees`, `list_calendars`, `list_agendas`,
  `list_floor_transcripts` and `list_hearing_transcripts` 200; `get_updates` 500. A `limit`
  under 1, a negative `offset`, or a number that is not whole is now an error. *What to do:*
  ask for the next page with `offset` instead of a bigger `limit`, and send whole numbers.
- **A live `offset` now really counts from 0.** In 2.6.0, `offset: 0` and `offset: 1`
  returned the same first page, and each page started with the last result of the page
  before. *What to do:* if you sent `offset + 1` to get around that, send `0`, `25`, `50` …
  now; otherwise you skip a result.
- **Local `search_bills` results have no `rank`.** The local copy's full-text score was put
  in `rank`, the Senate's own field name. It is now `betanyc.search_score` (lower is a closer
  match). *What to do:* read `betanyc.search_score`; `rank` is only in the Senate's live
  results.
- **Local `search_members` keeps the Senate's `fullName` and `chamber`.** 2.6.0 replaced
  them with values from the local copy. Now they are filled only when the Senate's member
  record lacks them, and `betanyc.filled` lists what was filled. *What to do:* expect the
  Senate's spelling of a name; read `betanyc.filled` to see which values BetaNYC added.
- **The local copy's `source` field reads differently.** In 2.6.0 it was always
  `local corpus (synced <time with no zone>)`. The time now has its zone, and for laws,
  members, committees and transcripts it gives that type's download date, or says that date
  is not recorded (for example `local corpus (laws downloaded <time>; the nightly sync does
  not update laws)`). *What to do:* do not read a date out of `source` with a fixed pattern;
  the source line at the end of the answer says the same in words.
- **Error text changed.** Errors are still `isError: true`, but the text is now a plain
  sentence that says what to try, not `NYS Open Legislation API error <status>: …` or
  `API returned failure: …`, and the API key is never in it. *What to do:* check `isError`,
  not the words.
- **For people who keep a local copy:** `sync_state.last_synced_at` is now stored with its
  New York offset (for example `2026-11-13T16:58:00-05:00`), not as UTC with no zone, and
  `scripts/fetch-data.js` exits with code 1 when any item failed to download, without saving
  that type's date. *What to do:* a script that reads `last_synced_at` must read the offset;
  a scheduled job should treat exit code 1 as "run the command it printed again".

### Added

- `about_data`: where this server's data comes from, answered from the new
  `DATA-SOURCES.json` (the about-data standard). Two topics: `live` (the Senate's
  Open Legislation API, asked when you ask) and `corpus` (the local copy built with
  `scripts/fetch-data.js` and `scripts/sync.js`). A tool name works as a topic too.
  Each answer names the source and its publisher (the New York State Senate), says
  the records are the Senate's official records and that BetaNYC reshapes them, so
  this copy is not the official record (shared module 1.4.0), how current the
  data is on this server, the terms, where to check a record and where to report an
  error, and gives BetaNYC's address for questions, lab@beta.nyc.
- Without `NYS_LEGISLATION_API_KEY`, `about_data` says the live source is not
  available on this server instead of "fetched when you ask"; without a local copy,
  it says the same for `corpus` (`unavailableSources`, shared module 1.3.7 and later). With a
  copy, the `corpus` date is its `last_synced_at`, read from the copy with no
  network call and shown with its time zone (see Fixed).
- `data.json`, a DCAT-US 3.0 catalog built from `DATA-SOURCES.json` by
  `scripts/whats_changed.py about-data catalog` (never edited by hand). Both files
  ship in the npm package.
- The server now sends MCP `instructions`: what it covers, and when to call
  `about_data`, `about_betanyc` and `whats_changed`.
- A test fails when any tool has no source in `DATA-SOURCES.json`
  (`assertEveryToolExplained`), so a new tool cannot ship unexplained.
- CI: an `about-data` job checks `DATA-SOURCES.json` against the server's real tool
  list, checks `data.json` is current, and validates both against the JSON Schema
  and DCAT-US 3.0 with pinned validators. The release workflow runs
  `about-data check --release` before `npm publish`.

### Changed

- 27 tools instead of 26.
- Shared module 1.5.2: `src/betanyc-tools.ts` is BetaNYC's shared module 1.5.2, and
  `scripts/whats_changed.py` and the about-data validator kit
  (`scripts/tests/catalog_validate.py`, `scripts/mcp_shared/data-sources.schema.json`)
  are those of `whats_changed.py` 1.4.1, all copied in unchanged
  (`whats_changed_drift.py scan`: CURRENT). Never edit the copies. 1.5.0 adds helpers
  for a server's own tools and changes none of the three shared tools (#30). 1.5.1
  (canonical commit `17938f2`; the file's own stamp, the sha256 of the file without its
  stamp line, is `e1e15642…`) tightens them: `assertEveryToolAnnotated` requires
  `readOnlyHint: true`, a boolean `openWorldHint` and a title; `annotateTools(tools,
  boolean)` lets a tool's own hint win; `provenance()` gives a live answer's fetch time in
  New York time to the minute and labels a live `asOf` as the data's own date (new fields
  `as_of_kind: "source"` and `retrieved_at`), and refuses links with a username or
  password and names with control characters; `toolError` redacts more encoded forms of
  a secret and ignores secrets under 8 characters. 1.5.2 (canonical commit `bbc1671`;
  raw file sha256 `bcc117e7…`, 125,208 bytes; the file's own stamp, the sha256 without its
  stamp line, is `eb29cbfb…`): `toolError` drops stack-frame lines from the caller's
  message too and caps it at 1,000 characters; new `errorSummary(err, max)` gives the
  first plain line of an unknown error; `provenance()` takes `changedByBetanyc` and then
  says, in `about_data`'s own words, that BetaNYC modified or produced the data.
- Every tool now declares `annotations` (`annotateTools`, #31): `readOnlyHint: true`,
  a `title`, and `openWorldHint` (true for the 24 Open Legislation tools, which may
  call the live API; false for the three shared tools). `test/tool-list.test.js`
  fails on a tool without them.
- `test/tool-list.test.js` also caps the tool list plus the server instructions at
  28,500 characters (`toolListSize`; measured 28,077 on 2026-11-18, #39; 28,362 after
  the session-year hint went back on).
- Requests to the Open Legislation API go through `src/http.ts` (#32), following the
  API's rate-limit rules (per key from December 1, 2026: 10 requests per second, 4 in
  progress): one request at a time, at least 100 ms apart; a 30 s timeout and no
  resend after it; at most two retries, only on 429 and 503, waiting at least
  `Retry-After` (whole seconds) plus jitter, or 1 s then 2 s without it; a
  `Retry-After` over 30 s is reported, not waited out. A User-Agent names the
  package and version. Before, `apiFetch` called `fetch(url)` with none of these.
- Errors (#38): every failure is `isError: true` with a plain sentence and what to try
  (by HTTP status, timeout, network failure, `success: false`, bad arguments), built
  with the shared `toolError`: at most 500 characters of the upstream body, no stack
  lines. Argument errors name the field instead of dumping zod's JSON.
- The API key is redacted from every error (#37), raw and URL-encoded. The API takes it
  only as the `key` query parameter (API Conventions, "Base URL and API key"), so it
  stays there. `test/upstream.test.js` covers all three.
- Every data answer names its source and how current it is (#33, #34): after the JSON,
  a line from the shared `provenance()` (see Breaking changes for its words). It says what
  BetaNYC did to the data, in the words `about_data` uses: for a live answer, that it is
  passed on as the API returns it with additions that change no value (paging totals,
  links to nysenate.gov, an empty vote list for a bill with none); for the local copy,
  that it is a copy BetaNYC saved and indexed, whose search and list order are BetaNYC's
  own. Then the official record, https://legislation.nysenate.gov/, and the fetch time
  (New York time) for a live call. For a local one it gives the date of that type of data
  (`src/corpusDates.ts`): `last_synced_at` for bills, agendas and calendars, the only
  types `scripts/sync.js` refreshes; for laws, members, committees and transcripts, the
  time `scripts/fetch-data.js` last downloaded that type, which it now records as
  `sync_state.fetched_at_<type>`. A copy with no such time says the date is not
  recorded and that the data comes from the last full download, never the sync time
  ("As of: unknown" when there is no readable date). `test/corpus-dates.test.js` covers
  each type, and every single-item tool. `about_data`'s "How current on this server" for
  the local copy says the same per type, not the sync time for everything. A list from the
  local copy also says its order is the copy's own (for example, bills newest published
  first), so its page 1 can differ from the Senate's. It replaces the disclaimer's "Data sourced from"
  sentence; the caveat to verify at legislation.nysenate.gov stays.
- Lists (#35): every list tool's `limit` now has a maximum, stated in its schema
  (`search_bills`, `search_members`, `get_committee_meetings`, `search`: 100;
  `list_members`, `list_committees`, `list_calendars`, `list_agendas`, both transcript
  lists: 200; `list_bills`, `get_bill_updates`, `get_updates`: 500). A whole-number
  `limit` above it is lowered to it, and the paging line says "limit lowered to N, the
  most this tool returns". A `limit` under 1, a negative `offset` and a number that is
  not whole are refused with a plain message. Defaults are unchanged.
  Each list answer says which results it shows, of how many (live answers carry the
  API's `total`), and the `offset` for the next page; the local copy has no total, so a
  full page says more may be available, and a short one says it is all the local copy
  has. `test/answers.test.js` checks it on a
  25,520-bill fixture.
- The server instructions now say once what several tools used to repeat (#42): session
  years, ElasticSearch query syntax, `limit`/`offset` paging, and the source line at the
  end of each answer. The tool descriptions are shorter; the shared about_data paragraph
  is unchanged. Each `session_year` parameter keeps a short "(odd year, e.g. 2025)",
  since some AI apps ignore server instructions.
- An unknown parameter's error is passed on once ("search_bills does not accept 'x'. …"),
  not wrapped as "search_bills failed: search_bills does not accept …" (`ParseArgsError`). `test/tool-list.test.js` fails if a sentence repeats across tools.

### Added (tests)

- `eval/` (#40): 12 realistic questions with known answers, written before scoring, run
  offline against fixtures from the API documentation's example responses
  (`npm run eval`, results in `eval/runs/`; also run by `npm test`).
- `test/stdout.test.js` (#41): starts the server and fails on any stdout line that is not
  a JSON-RPC message, and on any direct stdout write in `src/`.
- The shared tools are dispatched with `callAsync`, because the corpus freshness
  hook reads the local copy asynchronously.

### Fixed

- **`fetch-data.js` saved a download date even when the download failed.** `fetchLaws`
  and `fetchTranscripts` carry on past a failed item; the date was saved anyway, so old
  data claimed the new date. A type's date is now saved only when every item came
  through; otherwise the run exits non-zero and says how many items failed and what to
  run again. `test/fetch-data-dates.test.js` covers laws and transcripts with every,
  some and no request failing.
- A network error with no error code showed the whole cause message, stack lines
  included. It now shows only its first plain line (shared `errorSummary`).

- **Live paging repeated one result (since 1.0.0, #36).** The tools' `offset` counts
  from 0, but the API's counts from 1 (API Conventions, "Paging"), and it was sent
  unchanged: `offset: 0` and `offset: 1` returned the same first page. Paging by 25 sent
  offsets 0, 25, 50 as 1, 25, 50, so the pages were results 1–25, 25–49, 50–74: result
  25 came twice, as the last of page 1 and the first of page 2, and no other result
  repeated. Nothing was skipped; a count made by paging was one too high. Live calls now
  send `offset + 1`. Answers from the local copy were not affected.

- **The local copy's sync missed changes after every sync (since 2.0.0).** The
  Open Legislation API reads every date and time as New York local time with no
  offset, and ignores an offset it is sent (API Conventions, "Dates and times").
  `scripts/sync.js` sent `new Date().toISOString().split(".")[0]`, the UTC time with
  its `Z` cut off, as the end of each update range, and stored it as the next
  range's start; `scripts/fetch-data.js` seeded the watermark the same way, after
  the load. So each range ended four or five hours in the future, and changes the
  Senate processed in that window, and during the first download, were never
  fetched. Now, following "Keeping Up with Changes":
  - each range ends at New York now minus 2 minutes, sent as New York wall time
    (`scripts/lib/ny-time.js`, through `Intl` with `America/New_York`, so daylight
    saving time is handled by the time zone database);
  - `last_synced_at` is stored with its New York offset (for example
    `2026-11-13T16:58:00-05:00`), one exact instant even in the repeated hour in
    November;
  - `fetch-data.js` notes the time before the load, not after, and never moves an
    existing watermark forward (a later `--types=committees` load used to reset it
    and make the next sync skip bill changes);
  - `--from` is read as New York local time, the API's own convention, or converted
    if it carries a zone.
- **Old corpora.** A `last_synced_at` with no zone can only have been written by an
  earlier version, as UTC, so it is read as UTC: the next sync starts from the
  instant the last one really ran, in New York time, and then stores the zoned
  form. Nothing is rewritten in place. Changes missed by earlier syncs are picked up
  by running the sync once with `--from` set to the day the copy was built.
- **Readers.** Local answers' `source: "local corpus (synced …)"` and `about_data`'s
  corpus date showed the stored value with no zone. Both now show it with its zone
  (`src/syncTime.ts`): the stored offset, or `Z` for an old UTC value.

## [2.6.0] - 2026-11-13

Adds the two tools BetaNYC is adding to each of its MCP servers. Tracking:
BetaNYC/betanyc-ai-workspace#1645 (epic #1637).

### Added

- `whats_changed`: what changed in this server, newest first, from
  `WHATS-CHANGED.md` (filters: `since`, `tag`, `limit`). Answers with readable
  text and `structuredContent` matching a declared `outputSchema`.
- `about_betanyc`: who built the server, the repository, where to report a
  problem, and BetaNYC's links.
- `src/betanyc-tools.ts`, copied unchanged from the workspace's
  `scripts/mcp_shared/betanyc-tools.ts` (shared module v1.2.1). Never edit the
  copy; change the canonical file and copy it again. The two tools answer about
  the server, not from Open Legislation data, so their text carries no data
  disclaimer.
- `WHATS-CHANGED.md`, the reader-facing record of changes, backfilled to 1.0.0
  and shipped in the npm package (`files`). `scripts/whats_changed.py` (copied
  unchanged from the workspace) checks it.
- CI: a `whats-changed` job runs `whats_changed.py check --base-ref` (old
  entries are append-only, and a version bump needs an entry). The release
  workflow runs `check --release` before `npm publish`, so a release cannot ship
  while the `WHATS-CHANGED.md` entry still says `Unreleased`.

### Changed

- 26 tools instead of 24.

## [2.5.1] - 2026-11-09

### Added

- **Listing in the official MCP Registry** as
  `io.github.BetaNYC/nys-openlegislation-mcp`. `package.json` now carries
  `mcpName`, which the registry checks on the published npm package, so this
  release exists to ship it. `server.json` describes the listing, and
  `.github/workflows/publish-mcp.yml` publishes it after a successful Release.
- **`glama.json`**, which claims the server on Glama for its maintainers.

### Changed

- The Release workflow checks that `server.json` and `package.json` agree on
  name and version before publishing to npm.

## [2.5.0] - 2026-10-22

### Added

- **`nysenate_url` on law documents**
  ([#18](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/18)).
  `get_law_section` records and `search` results of `type: "laws"` carry a
  citation link for `SECTION` and `ARTICLE` documents, and `null` for any
  other type, so callers never have to build one from a pattern.
- **Live API responses keep `total`, `offsetStart`, `offsetEnd` and `limit`.**
  They sit on the API envelope, beside `result`, and were being dropped, so a
  caller could not tell a full page from the last one. Results served from the
  local corpus do not carry them yet.

### Fixed

- **`serverInfo` reports the real version.** 2.4.0 still said 2.3.0; the
  version is now read from `package.json`.

### Changed

- **`src/db.ts` rewritten around three helpers**
  ([#19](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/19)),
  468 → 266 lines, with a new test pinning every local query's behavior. No
  change to what any local-corpus query returns. `getDbPath`, `hasLocalCorpus` and
  `getSyncState` are kept: they have callers.
- `get_bill_updates` now uses the same code as `get_updates` with
  `content_type: "bills"`; the duplicate `getBillUpdates` is gone (#19).
- Removed `getBill`'s unused `fullText` parameter, which requested the
  no-full-text view when set to true (#19).

## [2.4.0] - 2026-10-11

### Fixed

- **`get_bill_votes` no longer returns 404 for every bill**
  ([#20](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/20)).
  It requested `/bills/{session}/{printNo}/votes`, which is not an Open
  Legislation route. Votes are part of the bill record
  ([docs](https://legislation.nysenate.gov/static/docs/html/bills.html#get-a-single-bill)),
  so the tool now fetches the bill with `view=no_fulltext` and returns its
  `votes` block. A bill with no recorded votes returns an empty list.
- **`session_year` now actually filters `search_bills` and `search` (`type: "bills"`)**
  ([#21](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/21)).
  The year was sent as a `session` query parameter, which the API ignores, so
  results spanned every session. It now goes in the path, `/bills/{sessionYear}/search`,
  as [documented](https://legislation.nysenate.gov/static/docs/html/bills.html#search-for-bills).
  The `search_bills` schema no longer claims a current-session default it never
  applied: omit `session_year` to search all sessions.
- **`get_member` no longer returns a member from the wrong chamber**
  ([#17](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/17)).
  When the local lookup correctly missed, the live fallback ignored `chamber`
  and returned, for example, an Assembly member for a Senate-scoped request.
  A chamber mismatch is now an error that names the member's real chamber.
- **`search_members` can be disambiguated** (#17). `chamber` now filters (it was
  sent as a query parameter the API ignores; it is now an ElasticSearch
  `chamber:` field clause, per the
  [search docs](https://legislation.nysenate.gov/static/docs/html/search_api.html#term)),
  the session year goes in the path (`/members/{sessionYear}/search`), and
  `full=true` is requested, so every row carries `fullName` and `chamber`.
  `session_year` now defaults to the current session, as the schema already said.

### Added

- **`search_members` is served from the local corpus, including without an API key** (#17).
  A case-insensitive name match over short and full names, with chamber and
  session filtered in SQL. Terms that match nothing locally (for example
  ElasticSearch field queries) fall through to the live API when a key is set.
- **`members.full_name` in the corpus**, filled from bill sponsor records the
  corpus already holds, by both `npm run sync` and `fetch-data.js`. No extra API
  calls; existing corpora gain the column on their next sync.

## [2.3.0] - 2026-07-22

### Changed

- **The server now starts without an API key when a local corpus is present**
  ([#13](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/13)).
  Previously a missing `NYS_LEGISLATION_API_KEY` was fatal: `src/index.ts`
  called `process.exit(1)` before a server object existed, so MCP clients showed
  "server failed to start" or simply never listed the tools — and a perfectly
  usable local corpus on disk was thrown away. The key and the corpus are now
  checked independently, and the server refuses to start only when **both** are
  missing, which is the genuinely unusable case. The active mode
  (hybrid / live-only / local-only) is logged to stderr at startup; stdout stays
  reserved for the MCP JSON channel.
- **Locally-served results say what would refresh them when keyless.**
  `annotateLocalResult` already stamped `source: "local corpus (synced <ts>)"`.
  In local-only mode the payload now also carries `freshness`, naming the env
  var to set and the `npm run sync` that refreshes the corpus. A consuming model
  needs to be able to tell the user *why* data may be stale and *what to do*,
  not merely that a sync date exists. Nothing changes when a key is set.

### Fixed

- **An empty local result in keyless mode no longer reads as "does not exist."**
  Empty local results fall through to the live API by design — the corpus may
  not have synced that slice yet. With no key there is nothing to fall through
  to, so returning a bare empty payload would answer a question the server
  cannot actually answer. Keyless empty results now return
  `result: "not_found_in_local_corpus"` with an explanation that existence is
  unconfirmed and a live lookup is what would confirm it.
- **Live-only tools now refuse by name rather than failing opaquely.** The 6 of
  24 tools with no local path (`get_bill_votes`, `get_bill_updates`,
  `search_members`, `get_committee_meetings`, `get_updates`, `search`) return
  `Tool '<name>' requires the live NYS Open Legislation API`, followed by where
  to get a free key and how to set it. The guard lives in `buildUrl`, which
  every live call already routes through, so there is no allowlist of live-only
  tools to keep in sync and tools added later are covered automatically.

## [2.2.0] - unreleased

### Fixed

- **Unknown tool parameters are now rejected instead of silently dropped**
  ([#11](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/11)). zod
  strips unrecognized keys by default, so a call like
  `search_members(term="Gonzalez", chamber="senate", bogus_unknown_param="x")`
  returned real, correctly-sourced member records with nothing signalling that a
  filter had been discarded — a consuming model cannot detect that, and will
  summarize the result as if it answered the question asked. Two layers now
  close it: every advertised `inputSchema` sets `additionalProperties: false`
  (which is what makes the *calling* model aware the parameter is invalid), and
  every argument parse goes through a strict `parseArgs` helper that names both
  the offending key and the parameters the tool does accept. All 24 tools are
  covered; `test/strict-schema.test.js` asserts the schema property across the
  whole tool array, so tools added later are covered too.

### Changed

- Tool definitions moved to `src/tools.ts` (exported as `TOOLS`) and tool
  dispatch to `src/handlers.ts` (exported as `callTool`), leaving `src/index.ts`
  as server wiring only. No tool, parameter, or response shape changed — this
  lets tests exercise tool dispatch without starting a stdio server.

### Changed

- **`npm test` is now offline unconditionally** ([#14](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/14)). The live smoke test moved from `test/search.live.test.js` to `test/live/search.test.js`, outside the default `test/*.test.js` glob, and is run deliberately with the new `npm run test:live`.

  Previously the live test gated itself on `NYS_LEGISLATION_API_KEY` being present. That skipped correctly in CI, which has no key — but on a machine configured to *run* this server the key is exported, so a plain `npm test` quietly made real requests to the NYS Open Legislation API. Key presence was standing in for intent, and those are different things.

  Network access is now a directory boundary rather than an environment check, guarded by `test/offline-by-default.test.js`. `release.yml` runs `npm test --if-present` before publishing, so this also makes the publish path structurally incapable of live calls rather than incidentally offline.

- **`npm run test:live` fails rather than skips when no key is set.** Reaching it means the caller asked for the live suite; a silent skip there reads as a pass. The failure names the key, the registration URL, and the export line.

## [2.1.1] - 2026-07-07

### Fixed

- `fetch-data.js` now walks the full law document tree. `flattenLawTree` recursed
  via a non-existent `node.children` key, so every one of the 137 law bodies
  collapsed to just its root node (137 `law_sections` rows total, and zero
  section text even with `--include-law-text`). Child documents are nested under
  `documents.items` (a `{ items, size }` wrapper), confirmed live against
  `GET /api/3/laws/{lawId}` on 2026-07-07 — Penal Law alone now yields ~900
  section rows. The helper is extracted to `scripts/lib/law-tree.js` with
  hermetic regression tests.
- `LawTreeNode` / `LawTree` types in `src/laws.ts` corrected to the real API
  shape (node fields sit directly on the node; children nest under
  `documents.items`, not a `lawVersion` wrapper + `children` array). Types only —
  no runtime behavior change in the published server.

## [2.1.0] - 2026-07-06

### Fixed

- Transcript endpoints corrected to `/transcripts/{year|dateTime}` and
  `/hearings/{year|filename}` (the old `/transcripts/floor/...` and
  `/transcripts/hearing/...` routes do not exist); `fetch-data.js` no longer
  silently swallows transcript failures, and `--include-transcript-text`
  actually fetches text per item.
- `get_member` uses the documented `/members/{sessionYear}/{memberId}` route;
  `chamber` is retained for local-corpus lookups only.
- Empty local-corpus results (0 items) now fall through to the live API instead
  of shadowing live data; `get_law_tree` serves a real tree from a new
  `tree_json` column instead of a stub.
- `sync.js` pagination uses 1-based offsets and the envelope `total` (no more
  page-size-as-total or one-row overlap per page), and leaves the
  `last_synced_at` watermark untouched when any item fails.
- Amended bills no longer freeze: bills are keyed by `basePrintNo` with the
  amendment letter kept in a new `active_version` column; idempotent
  `ALTER TABLE`s upgrade existing corpora.
- `get_updates` `type` param now correctly selects the timestamp
  (`processed` | `published`) per the API docs.
- Dead committee sync branch removed (the aggregate updates feed never carries
  committee content); documented as a known limitation instead.

### Added

- Local-first results are annotated with
  `"source": "local corpus (synced <date>)"` so staleness is visible.
- `get_updates` gains a `content_type` param (`bills` | `agendas` |
  `calendars` | `laws`) routing to the documented per-content updates
  endpoints.
- `NYS_CORPUS_DB` environment variable overrides the corpus location for both
  the server and the scripts.
- Shared `scripts/lib/api-helpers.js` (1-based pagination math,
  `basePrintNo`) used by both fetch and sync scripts.
- README: Known limitations section; local-corpus setup now documents the git
  clone requirement (scripts are not published to npm) and the Node >= 20
  requirement.

### Changed

- `better-sqlite3` (+ types) moved to `optionalDependencies` so a failed
  native build no longer breaks `npx` installs; both scripts import it
  dynamically with a clear error message, and the server degrades to
  API-only mode.
- Node engines floor raised to `>=20` (better-sqlite3 v12 supports 20.x+).

## [2.0.1] - 2026-07-06

### Fixed

- Search now routes to the per-type `/{type}/search` endpoints; the nonexistent
  aggregate `/search` endpoint is no longer used, restoring working search results.
- `better-sqlite3` reclassified from devDependency to a regular dependency so
  npm installs include it.
- Dependency override pinning `hono` to `>=4.12.25 <5` to resolve
  GHSA-wwfh-h76j-fc44.

### Added

- Live search smoke tests (`test/search.live.test.js`) exercising the per-type
  search routes against the real API; skipped when `NYS_LEGISLATION_API_KEY`
  is not set.
- GitHub Actions CI test gate on the supported Node LTS matrix (#4).
- Tag-triggered release automation: pushing a `v*` tag publishes to npm with
  provenance and creates a GitHub Release.

### Changed

- README: clear API-key subsection (#3); corrected API registration URL to
  `/public`.

## [2.0.0] - 2026-05-26

### Added

- Local SQLite corpus with incremental sync — local-first lookups for bills,
  laws, members, committees, calendars, agendas, and transcripts, with live-API
  fallback (#2).

### Changed

- Node engines floor raised to `>=20` (better-sqlite3 v12 requirement).

## [1.0.2] - 2026-05-22

### Fixed

- Bill URLs now use `www.nysenate.gov` so links open without requiring login.

## [1.0.1] - 2026-05-22

### Added

- `url` field on bill results.

## [1.0.0] - 2026-05-22

### Added

- Initial release: MCP server for New York State legislation via the NYS Open
  Legislation API — bills, laws, members, committees, calendars, agendas,
  transcripts, updates, and search.

[Unreleased]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v1.0.2...v2.0.0
[1.0.2]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/BetaNYC/nys-openlegislation-mcp/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/BetaNYC/nys-openlegislation-mcp/releases/tag/v1.0.0
