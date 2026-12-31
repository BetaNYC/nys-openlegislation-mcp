# Speaker data map: who said what, and where we can find it

Written 2026-12-13 for issue #126 (epic #134). It records what transcripts this server can
reach, how cleanly each splits by speaker, how speakers match to members, what is missing, and
how each missing piece could be built. `search_remarks` (src/remarks.ts) is built on the rows
marked **Built**. Last revised 2026-12-31. BetaNYC's [machine transcripts](machine-transcripts.md) (#199)
now cover many of the meetings marked **No official transcript**, but `search_remarks` does not read them:
their speaker names are guesses, and the Assembly's have none.

## Sources

| Source | Where it comes from | Speaker labels | Matching to members | Status |
|---|---|---|---|---|
| Senate floor transcripts | Open Legislation API (`/transcripts`); the local copy when built with `--include-transcript-text` | **Clean.** Every turn starts a numbered line with the speaker in capitals and a colon: `SENATOR KRUEGER:`, `ACTING PRESIDENT MAYER:`, `THE SECRETARY:`. The 2025-06-12 transcript (765,699 characters) has 3,234 turns and 42 distinct labels | **Good.** `SENATOR <shortName>` for the session's members (`O'MARA`, `HOYLMAN-SIGAL`). Same surname: the transcript prints `SENATOR C. RYAN` where the API's shortName is `RYAN C`. Presiding labels name a member too, but their turns are procedural and are left out | **Built** |
| Senate public hearing transcripts | Open Legislation API (`/hearings`); the local copy as above | **Clean.** Same layout. Hearing 330 (2025-11-18) has 933 turns: senators, officials (`SUPERINTENDENT ASROW:`), witnesses by full name | Senators as above. Assemblymembers at joint hearings as `ASSEMBLYMEMBER <NAME>` (local copy only). Witnesses are not members and are never matched | **Built** |
| Assembly floor transcripts | Local copy only (`assembly_transcripts.text`, from www2.assembly.state.ny.us, #97). The API has none | **Clean.** Honorific and surname: `MS. BARRETT:`, `ACTING SPEAKER HUNTER:`, `THE CLERK:` | **Fair.** By surname against the session's Assembly members. When the shortName carries an initial (`BROWN K`, `CARROLL P`), only a label with that initial counts; a bare `MR. BROWN` is counted as unmatched and left out, never guessed | **Built** (when the copy keeps text) |
| Assembly public hearing transcripts | Not published online. The Assembly posts video (Granicus) | none | none | **No official transcript.** The Assembly's own video captions are searched by `find_bill_video` ([captions](assembly-captions.md)); a FOIL request could get transcripts |
| Senate committee meetings | Agendas and votes only (`/agendas`); no transcript | none | votes name members | **No official transcript.** The Senate posts video only. Senate Rule XV limits reuse of the footage |
| Assembly committee meetings | Agendas and votes from BetaNYC's copy of nyassembly.gov; no transcript | none | votes name members | **No official transcript**, and the Assembly's video archive does not have these meetings |

## How search_remarks reads them

1. The member is checked (chamber, session) and their speaker label is built from the session's
   shortName.
2. **Local copy with text:** transcripts whose text holds the label are cut into turns at each
   label line; the member's own turns that hold every topic word are kept. Nothing is fetched.
3. **Live (API key, no local text):** the year-scoped transcript search with the label and the
   topic words (`"SENATOR KRUEGER" AND workers`) finds the transcripts; the newest three are read
   whole and cut into turns, so only turns that are truly the member's come back. The answer says
   how many matched and how to ask for older ones (`until`). The search matches the label in any
   case, so it also finds lines that only mention the member; reading the text removes those.
4. **Assembly floor:** the local copy only.
5. Answers give passages (at most 500 characters), never whole transcripts (#76), each with the
   speaker label as printed and how to open the whole transcript.

## What the published corpus releases have (checked 2026-12-31)

No transcript text (`include_transcript_text = 0`); of the Assembly's floor transcripts, only the list and links.
With one, `search_remarks` uses the live API for senators and says Assembly floor text is missing.

## Next steps

- If turn-cutting on a full copy is slow, add a `transcript_turns` table (with FTS5) built when
  the corpus is built, instead of cutting at query time.
- `find_speakers_on_topic` (#128) groups the same turns by member.
- Search by meaning (#129) would reuse the turns.
