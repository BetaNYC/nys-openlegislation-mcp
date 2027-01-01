# Machine transcripts: export format 1, import, and how answers show them

Issue #199 (WS7). Last revised 2026-12-31.

A **machine transcript** is text made by BetaNYC's speech recognition from a video of the
Legislature. It is never the official record. Every file, row and answer says "machine transcript"
(never just "transcript"), and answers keep it apart from the official transcripts and records.

## The export (format 1)

One JSON file per recording, written by the video pipeline (`pipeline/audio/export_transcripts.py`,
see its README section "Machine transcripts: the export"), named
`<source_id with ":" replaced by "_">.machine-transcript.json` (`yt_AbCdEfGhIjK.machine-transcript.json`,
`granicus_9648.machine-transcript.json`), UTF-8, written to a temporary name and renamed.

The schema: [`schema/machine-transcript-export.v1.schema.json`](../schema/machine-transcript-export.v1.schema.json).
Fixtures: [`test/fixtures/machine-transcripts/`](../test/fixtures/machine-transcripts/) (a Senate floor day on
YouTube, an Assembly floor clip on Granicus, a joint budget hearing with two recordings of one sitting;
`make-fixtures.mjs` makes them).

| Field | What it holds |
|---|---|
| `format` | `1` |
| `kind_of_text` | `"machine transcript"` |
| `label` | `"machine"`; anything else is rejected |
| `source_id` | `yt:<11-character id>` or `granicus:<clip id>`, the stable source id (`sourceIdOf`) |
| `sitting_id` | `<chamber>:<event_date>:<kind>:<session_type>:<ordinal>`, e.g. `joint:2027-01-27:hearing:regular:1`. The sitting is separate from the recording: a joint hearing filmed by both chambers is one sitting with two recordings |
| `data_key` | exactly what the shared session clock's `dataKey()` builds (`src/sessionClock.ts`, `scripts/lib/session-clock.js`, `pipeline/common/session_clock.py`) from its own fields and `media.title`: `session_year` (odd, and always the session of `event_date` itself: a recording is never filed under a prefile's next session or a previous one), `event_date` (New York date), `calendar_year`, `chamber`, `chambers`, `kind`, `session_type`, `source_id`, `term_year`, `fiscal_year` |
| `media` | `url` (YouTube: `https://www.youtube.com/watch?v=<id>`; Granicus: `https://nystateassembly.granicus.com/MediaPlayer.php?view_id=<n>&clip_id=<clip>`, no `meta_id`), `duration_s`, `title`, `published_at` (ISO with offset, or null), `sha256_audio` (or null) |
| `asr` | `engine`, `engine_version` (or null), `pipeline_commit` (40 hex, or null), `made_at` (ISO with offset), `language` (`"en"`), `chunked` |
| `segments` | `[{ i, start_s, end_s, text, speaker: { label, name_guess, name_source, confidence } }]` |
| `checks` | `segments` (count), `chars` (Unicode code points of all text), `content_sha256` |

Rules the importer checks beyond the schema (`scripts/lib/machine-transcripts.js` `validateExport`):

- `data_key` equals `dataKey()` of its own fields; `sitting_id` agrees with it (chamber, date, kind,
  session type). A sitting two recordings share must have the same data key in both files.
- Segments are numbered 0, 1, 2... in order; each ends after it starts; none starts before the one
  before it ends (no overlap); none ends after `duration_s`.
- Times, `duration_s` and `confidence` are whole milliseconds (multiples of 0.001).
- `speaker.label` is `SPEAKER_<n>` or null. `name_guess` and `name_source` come together or not at
  all; `name_source` is `cue`, `voiceprint` or `official-transcript-alignment`. An Assembly
  recording (`granicus:`) carries no name guesses until an Assembly voiceprint library exists (#189).
- No field the schema does not name, at any level. No field other than segment text may hold a
  file path, an email address, a file URL or a login word: the corpus is public.
- `checks` match the segments.

### The canonical segments and `content_sha256`

`content_sha256` is the SHA-256 (hex) of this UTF-8 text: a JSON array with one array per segment,
`[i, start_ms, end_ms, text, label, name_guess, name_source, confidence_thousandths]`, times and
confidence as integers (`round(x * 1000)`), nulls as `null`, no spaces. In Python:

```python
import hashlib, json
rows = [[s["i"], round(s["start_s"] * 1000), round(s["end_s"] * 1000), s["text"],
         s["speaker"]["label"], s["speaker"]["name_guess"], s["speaker"]["name_source"],
         None if s["speaker"]["confidence"] is None else round(s["speaker"]["confidence"] * 1000)]
        for s in segments]
content_sha256 = hashlib.sha256(json.dumps(rows, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()
chars = sum(len(s["text"]) for s in segments)   # code points, as JavaScript's [...text].length
```

Because times are whole milliseconds, both languages round the same way.

## The generation manifest

A folder handed to the importer is one **generation**: the export files and a `manifest.json`:

```json
{ "format": 1, "kind": "machine-transcript-export", "generation": "mt-2027-01-07-a1b2c3d",
  "created_at": "2027-01-07T03:10:00-05:00",
  "files": [{ "name": "yt_….machine-transcript.json", "sha256": "…", "bytes": 12345, "segments": 412 }],
  "counts": { "files": 1, "segments": 412 } }
```

`node scripts/import-machine-transcripts.js manifest --dir=<folder> --generation=<id>` writes one
(the exporter can do the same in Python). Two more keys are allowed: `"allow_mass_retract": true`,
only when a mass retraction is meant (see Import), and `"retracted"`, a list of
`{ "source_id", "generation" }`: what earlier generations and this one dropped (absent when nothing
was), with `"retracted_from"`, how many recordings the generation before held, when this one dropped
any. An importer older than 4.2.0 refuses a manifest with these keys and keeps what it has, so run the
import from 4.2.0 or later ([transport, "Retraction"](machine-transcripts-transport.md#retraction-the-newest-manifest-is-the-published-set)). How a generation travels to a host is in
[machine-transcripts-transport.md](machine-transcripts-transport.md).

## Import

```bash
node scripts/import-machine-transcripts.js --db=<corpus.db> --dir=<generation folder>
```

- `--db` is required and must exist. There is no default and `NYS_CORPUS_DB` is ignored, so an
  import never writes into the copy a server is reading. Import into the build copy, then
  `build-release.js`, `verify-release.js`, `pull-corpus.sh`.
- The manifest must list exactly the folder's export files with matching SHA-256, sizes and
  segment counts; otherwise the **whole generation is refused** and nothing is written (exit 3).
- Each file is then checked; a bad file is **rejected whole** and reported, its earlier rows (if
  any) kept, and the others imported (exit 1).
- Upsert by `source_id`. A file identical to what is stored is a no-op; a repeat import writes
  nothing. Changed details with the same segments update the recording only; changed segments
  replace that recording's segments and their search index.
- A generation is cumulative, so a recording stored earlier and **not listed** in this
  generation was retracted: its segments, index entries, recording and (when empty) sitting are
  removed, and each is reported as `retracted <source_id>: <reason>` (the reason from the
  exporter's `unexportable.json` beside the generation folder, else "not in generation <id>").
  A listed file that is rejected keeps its earlier rows. A generation made before the one
  already imported (`created_at`) is refused whole (exit 3): it would retract newer records. One
  made at the same time is refused when it would retract anything (a repeat import is fine). When
  recordings are stored but that date was lost, the stored rows (`made_at`, and the day in the
  generation's name) say how old a generation may be.
- A **mass retraction** is refused whole (exit 3, nothing deleted), the exporter's own rule: an
  empty generation after stored recordings, or one dropping 2 or more recordings AND (more than 5
  or more than 20% of the stored ones). The exporter writes `"allow_mass_retract": true` in the
  manifest only when the operator meant it (`--allow-mass-retract`); then it is imported. One
  recording dropping never needs the flag. A drop that the manifest's `retracted` list puts in an
  earlier generation is not counted: the exporter's guard already passed it there, and this corpus
  only missed that generation. What this generation itself dropped is measured against
  `retracted_from`, not against what this corpus happens to hold.
- Official tables (`floor_transcripts`, `hearing_transcripts`, `assembly_transcripts`) are never
  read or written.

Tables (since schema version 4): `video_sittings`, `video_recordings`, `machine_transcripts` (label
`machine`, enforced by a CHECK), `machine_transcript_segments`, and the FTS5 index
`machine_transcript_fts` on the segments' `text_index`: the text with bill numbers joined at the
thousands ("S10,571" -> "S10571"), so a search for S10571 finds it and one for S10 does not; the
query side normalizes the same way. `sync_state` gets `machine_transcripts_imported_at`,
`_generation`, `_created_at` (the generation's own date) and `_count`, written only when
something changed, except that a newer generation's `_generation` and `_created_at` are always
saved (so an older one after it is still refused). A database made with this branch's earlier
table shape (no `text_index`, index on `text`) is migrated when the tables are ensured: the
column is added and filled, and the index rebuilt. `fetch-data.js` and `sync.js` create the tables
empty, so every corpus release ships them; `verify-release.js` treats them as growing by design,
and a smaller segment count (a re-transcribed recording) as a note.

## In answers

- `find_video_by_date` and `find_bill_video` add a `machine_transcripts` list beside `events`
  (never inside them), only when there is one. Each item: `label: "machine transcript"`, its
  `sitting` (id, date, session year, chamber and chambers, kind, session type, fiscal year), the
  `recording` (source id, title, URL, duration) and `made` (engine, when, generation).
- `find_video_by_date`: every recording that day; a joint sitting is found from either chamber;
  `opens_at` links to where speech starts.
- `find_bill_video`: passages (at most 3 per recording, with `named_at` listing up to 40 times when there
  are more; the newest 10 recordings; the note says how many more name the bill) whose segment names
  the bill, or its twin in the other house (`named_as`), in its own session, confirmed the way
  `find_bill_discussion` confirms a mention (the chamber said; another Legislature's year never
  counts), with the segments around it as context. The search finds the number as speech
  recognition writes it ("S6953", "6953A", "10,571"); a passage shows "10,571" as "10571".
  A mention split across two segments is missed. A year in the segment before or after blocks a
  mention only when it attaches right at it ("let us recall the 2025" + "Senate Bill 10571").
- `find_bill_video` also lists `machine_transcripts_possible`: recordings whose mention is not
  confirmed (a number without its chamber, or with another session's year), same limits. With
  only possible matches, the answer never says nothing was found; it points to them.
- The footer always has a count line for machine transcripts ("N recordings name this bill" or
  "N recordings of this day", how many are listed, how many more are not), and one for possible
  matches, so an answer cut to the size budget still says how many there are.
- Links: YouTube opens at the second (`…watch?v=<id>&t=<s>`). The Assembly's Granicus player has
  no link to a second: its bill pages point at a bookmark (`meta_id`) and print the offset beside
  it ("(@ 04:14:02)"), and a machine-transcript moment has no bookmark. So a Granicus moment gives
  the clip link, `offset` (HH:MM:SS), `opens_at_second: false` and a sentence saying to go to the
  offset.
- Speaker names: only where the export carries a guess, shown as
  `{ label, name_guess, name_source, is_guess: true }`; otherwise no name. Assembly: never.
- The answer's source lines add one for machine transcripts, with the import date; `about_data`
  has a source of its own, `machine-transcripts`, published by BetaNYC, not official.
- Not yet: `search_remarks` and `find_bill_discussion` do not include machine-transcript passages
  (follow-up; their answers are about official transcripts and the speaker labels they print).

## Open questions (BetaNYC to decide)

- Should the public corpus carry `name_guess` (plan risk 7)? Today it does, labeled as a guess.
- The sitting ordinal when two sittings share a chamber, day and kind (M4): today the exporter groups
  recordings whose title topics are the same words once continuation words and part numbers are
  dropped ("- Continued", "Pt. 2"), or whose listed topics hold the other's ("Health/Medicaid" and
  "Health"; never "Education" and "Higher Education", "Aging" and "Health and Aging", or "Cities 1"
  and "Cities 2"), and lists a title with no topic on a day whose other sittings have one for a
  person to decide. A published ordinal never changes (the exporter's `sittings.json`; a bridging
  title joins one sitting, never merges two); a new sitting that day takes the next one.
