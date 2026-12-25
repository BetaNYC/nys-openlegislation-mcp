# The Assembly's video captions and video index

Issue #183. Last revised 2026-12-25.

The New York State Assembly publishes two things with each video on its video host (Granicus):

- **Captions** (`captions.vtt`): the words, typed while people speak. Not an official transcript.
- **An index** (`index.json` in our archive): titled points with a second each, such as `A11570` at
  381, or a speaker's name.

They are the Assembly's own. They are kept apart from BetaNYC's
[machine transcripts](machine-transcripts.md) in the tables, in the answers and in `about_data`
(topic `assembly-captions`).

## What was checked (2025 and 2026, on 2026-12-25)

| Check | Result |
|---|---|
| Videos | 288: 270 with captions, 8 with captions for only part, 10 with an index only |
| Index points against the time-stamped links on nyassembly.gov's bill pages | 480 of 480 links have the same point id and second |
| Floor bills in the index | 2,834; 2,354 of them had no link in the corpus before |
| Bill numbers the captions got right, of those the index lists | about 80% (2,245 of 2,807) |
| Videos dated by their title, not the day they were posted | 11 |

So on the floor the index is the better source, and the captions add the words. For hearings the
captions are the only source: the index names speakers there, not bills.

An index point's id is the `meta_id` of the bill pages' links, so
`MediaPlayer.php?view_id=6&clip_id=9656&meta_id=284985` opens the video where A11570 is taken up.

## From the archive to the corpus

```bash
# 1. On a computer that can read the archive (pipeline/archive/): one file. It only reads the archive.
node scripts/export-assembly-captions.js --archive=<archive root> --out=<new folder> \
  --generation=cap-YYYY-MM-DD-<commit, 7 characters> --from-year=2025
# 2. Try it on a copy of a corpus, never on the one a server is reading.
node scripts/import-assembly-captions.js --db=<copy of corpus.db> --dir=<that folder>
# 3. Publish the two files as a data release. This is public: a maintainer decides.
gh release create cap-YYYY-MM-DD-<commit> <folder>/assembly-captions.ndjson.gz{,.sha256} --latest=false \
  --title "Assembly video captions YYYY-MM-DD" --notes "<how many videos, from when to when>"
```

`scripts/publish-media-data.js` does all three by itself each night, once a person turns it on
([runbook](runbooks/publish-media-data.md)).

`corpus-build.yml` loads the newest `cap-*` release in every build. When that fails it warns and the
corpus keeps the captions it had. `--from-year=2005` takes in every year; nothing else changes.

The file is gzip, one JSON object a line: a header (`format`, `kind`, `generation`, `created_at`,
`counts`, `content_sha256`), then one line per video (`scripts/lib/assembly-captions.js` `readClip`).
It is always the whole set. An import checks every video first, then replaces everything in one
transaction, or changes nothing. It refuses a file older than the one imported, and one that drops
many videos, or more than 20% of the passages or index points, unless it was exported with `--allow-mass-retract` (the machine transcripts' rule).

## Rules

- **Date.** The host lists some videos by the day they were posted. The date in the title is used when
  it is the same day or up to 30 days earlier; otherwise the listed date stands ("12-18-16" on a 2026
  video is a typing mistake).
- **Passages.** Caption lines are joined into passages of about half a minute that end where a sentence
  does, so "ASSEMBLY" and "7442" on two lines are read together.
- **Naming a bill.** The chamber must be said with the number: "ASSEMBLY NUMBER 7442", "ASSEMBLY
  7442, CALENDAR 97", "S1234". The number belongs to the video's own two-year session.
- **Resolutions.** The clerk reads a resolution as "ASSEMBLY 541, … LEGISLATIVE RESOLUTION". That is
  K541, not bill A541. Without this rule about 600 of 2,395 floor matches were wrong.
- **Short numbers on the floor** (one or two digits) count only when the index lists the bill too: most
  are the start of a longer number the caption broke off.
- **Older bills.** Numbers start over every two years. A video from more than a week before a bill was
  introduced names an older bill with its number, and is left out; so is "2023 we supported Senate Bill
  154" in a 2025 video.
- **Times.** `offset` is the second of the caption line that has the number, not the passage's first. Against the index (599 bills): 2 seconds after it, mostly within 7.
- A few wrong matches remain, such as "A.165 decrease". Every answer says to check the video.
