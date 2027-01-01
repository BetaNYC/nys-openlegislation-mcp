# Floor moments: gold set and prototype cross-check

Checks for `find_bill_video`'s Senate floor `moments` (#155, epic #153). None of this ships in
the npm package: the root `package.json` `files` list leaves `eval/` out.

## Files

| File | What it is |
|---|---|
| `known-moments.json` | Moments a person checked against the Senate's captions or a machine transcript, with video times (the gold set, #160). `test/moment-times.test.js` holds `find_bill_video` to them, within 30 seconds, in every test run. When a person checks a new moment, add it here and its recording to `test/fixtures/moments/record.mjs` |
| `prototype-dev.json` | The prototype's floor blocks for the dev set: S8646A, S10642, S6995 and the 32 Internet and Technology bills (35 bills) |
| `prototype-holdout.json` | The same for the holdout set: 98 bills from four other committees, a seeded sample |
| `adjudicated.json` | Every place the server and the prototype differ, other than by rule, with the transcript's words and who is right |
| `build-expected.mjs` | Makes a `prototype-*.json` from the prototype's per-bill JSON |
| `compare-prototype.mjs` | Runs `blocksFor` and `printsToFind` (from `dist/`) on a local corpus and compares, field by field |

The prototype is `bill_video_finder.py` (2026-12-16, in BetaNYC's working notes, not in this
repository). The expected files keep public data only: bill, related prints, transcript date and
time, and per block the calendar number, print read, status, pages, result and speakers.

## Run it

```sh
npm run build
node eval/moments/compare-prototype.mjs <corpus.db> eval/moments/prototype-dev.json
node eval/moments/compare-prototype.mjs <corpus.db> eval/moments/prototype-holdout.json --scan
```

`<corpus.db>` is a local copy built with transcript text for 2025 and 2026
(`scripts/fetch-data.js --include-transcript-text`) and full records for the bills. It is opened
read only; nothing is asked of the API. For bills the copy holds only as summaries,
`--bill-cache <dir>` reads full bill records the prototype saved. Exit code 0 means every bill
matches or every difference is explained.

## Results, 2026-12-18

| Set | Identical | Same but for the rules | All differences explained |
|---|---|---|---|
| dev (35) | 24 | 33 | 35 |
| holdout (98), first run | 61 | 85 | 85 |
| holdout (98), after two fixes | 62 | 85 | 98 |
| dev (35), moments end at the vote | 17 | 33 | 35 |
| holdout (98), moments end at the vote | 52 | 85 | 98 |

The rules, the server's documented changes:

- A roll call with no Nays, followed by "The bill is passed", is a result ("passed, Ayes 60");
  the prototype gives none.
- A debated or voted moment ends at the line where its vote is announced, before the
  prototype's end (the next bill read), and its speakers are the senators with a turn up to
  there (maintainer decision, 2026-12-18; the last two rows). S10642's debate is 7877:13-7938:9 with
  13 speakers, where the prototype gives 7877:13-7977:2 and 22.

Every other difference is in `adjudicated.json`, and in each the
transcript shows the server is right: the prototype matched a bill's number when it was the
calendar number ("Calendar Number 114, Senate Print 1811" for S114) or the other chamber's bill
with the same number, missed a bill read second or third in one turn of the Secretary, and called
one laid-aside bill "read".

The holdout's first run found two bugs in the server, both fixed before the second run, each
with a regression test in `test/floor-blocks.test.js`: a bill read after another in the same turn
of the Secretary was missed (S2280B and S4906; the fix also found S1463A, which the prototype
missed too), and a show of hands on a ruling ("Ayes, 18.") was given as the bill's result.
