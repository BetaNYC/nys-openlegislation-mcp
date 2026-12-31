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
   recording. A printed label ("THE SECRETARY:") is left out, as nobody says it. A second inside a machine
   segment is shared out over the segment's words, and a time never steps over a silence of more than 2.5 seconds.
4. The bill's calendar number or its print number must be said at that place. Many bills are read in the same
   words (every appropriation bill is), so words alone are not enough. One of the two numbers will do,
   because the other is often misheard. A number is read whole: calendar 7 is not in "twenty seven". If neither
   is there, no time is given.
5. `ends_at` is given only when the transcript has a vote result and the words that close the vote match. If a count
   is heard there it must be this vote's, ayes with ayes and nays with nays; if none is heard, "passed" must be. If
   another bill was read in between, however its number was heard, or the closing words are about a nomination,
   there is no `ends_at`.

**In a committee.** There is no official transcript. The Senate's record (votes, agendas, actions) says the bill
was before that committee that day. The recording is the one whose title names that committee and day. The
time is the start of the sentence where the chair calls the bill. The best place is a whole call: words that come
to the bill and words that read it out ("The next bill is Senate Bill 441A by Senator Myrie"). Next is a place that
only reads it out ("Senate Bill 441A, an act to"), then half a call, only before the number or only after it. Last is a place that names it by house and number and is not talk.
A speaker's words about a bill ("our support for another bill in the agenda") are not a call. The number may be
said alone ("96.82, Liu"), but then only in a call, and not digit by digit ("3-2-4-3"). If the sponsor's name said there
is plainly another senator's, the place is left out; a misheard name ("Mayor" for Mayer) is fine. Another house's
or another session's bill, a count ("1,000 people"), a cost, a section of law and part of a longer number are
left out too. If the committee has two recordings that day and both fit equally, none is given.

## How sure

| `sure` | Floor | Committee |
|---|---|---|
| `high` | 15 or more of the first 25 words match | the chair comes to the bill, or reads it out, by house and number |
| `medium` | 6 to 14 match | it is called without its house, only its sponsor is said, or it is named without a call |
| no link | fewer, or neither of its numbers is said there | the number is not heard in such a place, or two recordings fit equally |

The answer's notes say the method. The official transcript's own words, pages, vote and speakers are not changed.

## No stored table

#184 asked for a bill-moments table. It is not needed: lining up a day takes 14 ms at the median and about 0.2
seconds for the longest day (10 hours), and it is done only for days whose transcript reads the bill. A
corpus release also has no floor transcript text (the server reads it from the Senate's API), so a table built there could not
hold floor times. Nothing new is stored, so any corpus with machine transcripts works. A corpus without them gives no times, as before.

## Measured 2026-12-30

Corpus release `corpus-2026-12-30-18784e6-2`, with the text of all 134 Senate floor transcripts of 2025 and 2026.

- **Known moments** (`eval/moments/known-moments.json`): all 7 within 30 seconds. The farthest is 20 seconds off.
- **Floor:** 132 of the 134 transcripts have a recording. Of all 3,859 bill readings, 3,437 are `high`, 356
  `medium` and 66 have no time. Every time given has the bill's calendar or print number said there. 2,684 have `ends_at`.
- **Committees:** bills on 2025-2026 agendas were looked for on days with a committee recording: 3,345 have a time
  (2,210 `high`, 1,135 `medium`). Bills with no recording of their own committee, and most Rules bills (long lists read
  fast, or poor sound), have none.
- **Read by hand** after each review: every floor or committee time that moved by more than 25 seconds (15 in the second), and the
  words at every committee time that was newly given or withdrawn. The new times were right.
- **Size:** S8646A's answer grew from 10,236 to 11,393 bytes, S10642's from 18,574 to 19,358. The limit is 25,000.

## Known limits

- An end time (`ends_at`) is missing for about 2 in 10 votes.
- On a day with two sittings and one recording, a bill read in the same words at both could get the same time in both.
- In a committee the link opens at the call. The vote comes later.
- `find_bill_discussion` does not give times yet; it points to `find_bill_video`.
