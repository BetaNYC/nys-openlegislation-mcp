# The second a bill comes up in a Senate video

Issues #181 (floor), #182 (committees), #184 (links). Code: `src/momentTimes.ts`. Last revised 2026-12-30.

`find_bill_video` gives each Senate floor moment, and each Senate committee meeting, a link that opens
the video where the bill comes up, when it is sure enough. When it is not, there is no time.

## Where the time comes from

**On the floor.** The official transcript says what was said, but it has no times. BetaNYC's machine transcript
of the same video has times, but it mishears numbers: on 2026-01-12 the debate on S8646A was heard as "Senate
print 846 a", so a search for the number missed it. The two texts are lined up word by word:

1. Runs of six words that are said once in each text are matched, keeping only the matches that go
   forward in both.
2. The gaps between them are matched the same way, with shorter runs, down to three words. So a bill that is read,
   laid aside and read again is matched in the right place.
3. A moment starts where its reading starts ("Calendar Number 7, Senate Print 8646A, by Senator Gonzalez,
   an act to amend the Election Law"). At least 6 of the first 25 words must match, close together in the
   recording. A second inside a machine segment is shared out over the segment's words.

**In a committee.** There is no official transcript. The Senate's record (votes, agendas, actions) says the bill
was before that committee that day. The recording is the one whose title names that committee and day. The
time is the start of the sentence where the bill's number is said: with its sponsor or "an act" if there is such a
place, else as "the next bill", else the first place it is named. The number may be said alone ("96.82, Liu") because
the record already puts the bill there. If the committee has two recordings that day and both fit equally, none is given.

## How sure

| `sure` | Floor | Committee |
|---|---|---|
| `high` | 15 or more of the first 25 words match | the chair calls the bill by house and number |
| `medium` | 6 to 14 match | only the number is said, or the bill is only spoken of |
| no link | fewer | the number is not heard, or two recordings fit equally |

The answer's notes say the method. The official transcript's own words, pages, vote and speakers are not changed.

## No stored table

#184 asked for a bill-moments table. It is not needed: lining up a day takes 14 ms at the median and about 0.2
seconds for the longest day (10 hours), and it is done only for days whose transcript reads the bill. A
corpus release also has no floor transcript text (the server reads it from the Senate's API), so a table built there could not
hold floor times. Nothing new is stored, so any corpus with machine transcripts works. A corpus without them gives no times, as before.

## Measured 2026-12-30

Corpus release `corpus-2026-12-30-18784e6-2`, with the text of all 134 Senate floor transcripts of 2025 and 2026.

- **Known moments** (`eval/moments/known-moments.json`): all 7 within 30 seconds. The farthest is 20 seconds off.
- **Floor:** 132 of the 134 transcripts have a recording. Of their 3,832 bill readings, 2,888 are `high`, 856
  `medium` and 88 have no time.
- **Check on the floor times:** for 60 of the 3,735 readings timed in a first run, the bill's number was heard only somewhere
  else in the recording, or not within 20 seconds. The machine's words at the given time were read for each: in
  every one it was the right bill, with its number misheard.
- **Committees:** bills on 2025-2026 agendas with a recording were looked for 4,519 times: 2,032 `high`, 1,349
  `medium`, 1,138 no time (most in Rules, which reads long lists fast or has poor sound). Bills are
  called in agenda order, so a time out of order may be wrong: that is 15 of 3,381. Of those, the ones read were bills
  really called out of order, or named early when the chair went over the agenda. 45 of the lone-number matches were read; all were right.
- **Size:** S8646A's answer grew from 10,236 to 11,322 bytes, S10642's from 18,574 to 19,298. The limit is 25,000.

## Known limits

- An end time (`ends_at`) is given only when the words that close the vote match, about 6 in 10 votes.
- A bill read with others in one turn of the Secretary gets the start of that turn.
- In a committee the link opens at the call. The vote comes later.
- `find_bill_discussion` does not give times yet; it points to `find_bill_video`.
