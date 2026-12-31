---
title: Hardening test report before the 2027 session
created: 2026-12-09
updated: 2026-12-09
type: report
status: draft
tags: [testing, mcp, nys-openlegislation, hardening]
---

# Hardening test report before the 2027 session

- **Report generated:** 2026-12-09
- **Data current as of:** 2026-12-09, 16:55 to 17:25 EST (all live calls and recordings)
- **Tracking:** epic [#57](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/57)
- **Code tested:** `main` at `d25fa11` (3.0.0), then the fix stack #65 → #66 → #67 → #68 → this PR

## Summary

Every tool was called live, through the server's own handlers, with ordinary and unusual input, for both chambers and for sessions 2023, 2025, 2026 (even) and 2027 (empty). Mocks were built from real recorded answers. Seven bugs were found and fixed in four stacked PRs. The suite went from 169 to 283 offline tests, plus 23 opt-in live contract tests. The mutation score went from **63.84%** to **69.72%**.

The API changed on December 1, 2026 (listing endpoints now return summaries; `full=true` is a 400). This server never sent the removed options, so nothing broke. It did change what the list tools return; the descriptions now say so (#60).

## Sources

- Official docs, read in full on 2026-12-09: API Conventions, API Migration Notes, Getting Started (rate limits), and the Bills, Calendar, Agenda, Committee, Laws, Floor Transcripts, Hearing Transcripts, Members, Aggregate Updates and Search pages under https://legislation.nysenate.gov/static/docs/html/.
- No pacing guide exists for this API in the BetaNYC workspace (`team/reference/` checked). Live calls followed the API's own guidance and the brief: one at a time, one second apart, retry only 429/503.

## Live calls

| Purpose | Calls |
|---|---|
| Recording raw answers (`test/live/record-fixtures.js`) | 187 |
| Tool sweeps through `callTool` (live-only, hybrid with the office corpus read-only, keyless) | 114 |
| Live contract suite, one run | 43 |
| **Total API calls** | **344** |
| Documentation pages (static HTML, not the API) | 19 |

No 429 was received. The API key appears in no file (checked with `grep -F` over `test/`).

## Bugs found, worst first for a staff member during session

| # | Bug | Effect on staff | Fix PR |
|---|---|---|---|
| [#59](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/59) | `search` dropped the year for agendas, calendars, transcripts, hearings and laws | A "2025 hearings about housing" question returned every year (190, not 15), with nothing to say so | [#66](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/66) |
| [#58](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/58) | Identifiers unencoded; empty ones allowed | An empty bill number returned 50 bills as "the bill"; `S11/updates` returned a change feed; `../../laws/EDN` returned a law | [#65](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/65) |
| [#60](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/60) | Assembly committees read as "none"; `list_members` promised names and contact details it does not return | A staff member could report that an Assembly committee does not exist | [#66](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/66) |
| [#61](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/61) | Unreadable or empty answers gave raw JavaScript errors; an empty result became a "bill" holding only a link; 400s were generic | Confusing errors during an outage; one fabricated answer shape | [#67](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/67) |
| [#63](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/63) | Corpus scripts never stored calendars (`calendarNo` vs `calendarNumber`) | Office corpus has 0 calendars; with a key, tools fall back to live, so answers were right | [#68](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/68) |
| [#62](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/62) | Local lookup missed `S1234A`, `S 1234` and even years | Keyless only: "not in the local copy" for a bill that was there | [#68](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/68) |
| [#64](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/64) | Fractional or negative years and IDs were sent | "Nothing at that address" for a typo | [#65](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/65) |

Already open, confirmed, not redone: #55 / PR #56 (`get_committee_meetings` is still a 400 on `main`), #53 (bill answers ~52,000 characters), #50 (two unquoted words match either word).

## Coverage matrix

Key: **L** live through the tool · **R** recorded answer, offline test · **M** hand-built mock (only where no real answer can be recorded: broken bodies, outages) · **s** not called with this tool, but the same shared code (argument parsing, `buildUrl`, `apiFetch`, `errorResult`) is tested through another tool · **—** does not apply · **✗** not tested (see below).

| Tool | valid | empty / blank | path chars | wrong type | fraction / negative | even year | 2027 (empty) | Assembly | nonexistent | paging edges | search syntax | upstream errors | keyless | local copy |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| search_bills | L R | L | — | s | R | s | L | L | — | s | L R | R | s | L |
| get_bill | L R | L R | L R | L | L R | L R | L | L | L | — | — | R M | L | L R |
| list_bills | L R | — | — | s | R | L | L R | — | — | L R | — | R M | L | L |
| get_bill_votes | L R | R | R | s | s | s | s | L | L | — | — | s | L | — |
| get_bill_updates | L R | L R | — | s | — | — | L | — | — | s | — | s | s | — |
| list_laws | L R | — | — | — | — | — | — | — | — | — | — | s | — | L |
| get_law_tree | L R | R | R | s | — | — | — | — | L R | — | — | R | — | L |
| get_law_section | L R | L R | L R | s | — | — | — | — | L R | — | — | R M | — | L |
| list_members | L R | — | — | L | R | L | L | L | — | s | — | s | — | L |
| get_member | L R | — | — | s | L R | — | L | L R | L | — | — | R | — | — |
| search_members | L R | L | — | s | s | — | L | L | L | s | L | L | — | L |
| list_committees | L R | — | — | s | s | — | L | L R | — | s | — | s | — | L |
| get_committee | L R | L R | L R | s | s | R (local) | L | L R | L | — | — | R | — | R |
| get_committee_meetings | ✗ (#56) | R | — | s | s | — | — | — | — | — | — | — | — | — |
| list_calendars | L R | — | — | s | R | L | L | — | — | s | — | s | L | L |
| get_calendar | L R | — | — | s | L R | — | — | — | L | — | — | s | — | — |
| list_agendas | L R | — | — | s | s | L | L | — | — | s | — | s | — | L |
| get_agenda | L R | — | — | s | R | — | — | — | L R | — | — | s | — | — |
| list_floor_transcripts | L R | — | — | s | R | — | L | — | — | s | — | s | — | L |
| get_floor_transcript | L R | L R | — | s | — | — | — | — | L | — | — | s | — | L |
| list_hearing_transcripts | L R | — | — | s | s | — | L | — | — | s | — | s | — | — |
| get_hearing_transcript | L R | R | R | s | — | — | — | — | L | — | — | s | — | — |
| get_updates | L R | R | — | s | — | — | L | — | L (empty window) | L | — | L R | L | — |
| search | L R | — | — | s | R | — | — | — | — | s | L R | M | L | — |
| whats_changed, about_betanyc, about_data | existing tests only: the shared module, tested in the workspace |||||||||||||| |

Paging edges, tested through `list_bills` (live) and the shared `pageOf`/`pagingLine` tests: limit 0 (refused), 1, 500 (max), 501 (lowered), 1.5 (refused); offset −1 (refused), 0, the last item, one past the end ("No results at offset …: there are N"), and 600,000 (past the API's 500,000 window, now said in words). Upstream errors, tested through `get_bill`, `list_bills`, `get_law_section` and `search` (mocked bodies) and recorded 400/401/404 answers: 400 (invalid parameter, search syntax, result window), 401, 404, 429 with and without Retry-After, 502, 503, timeout, network error, HTML body, cut-off JSON, `null`, a bare array, `result: null`, `result: {}`, a list without items.

Dates (`get_updates`, `get_bill_updates`): ISO with and without seconds, date only, `Z` and `-05:00` offsets (the API ignores them, recorded), reversed range (400, now said in words), invalid date `2025-02-30` (400, said in words), leap day `2024-02-29`, a one-second and a zero-length window (empty list), 2009 to 2026 (233,458 updates, paged), the future (empty). Bill identifiers tried live: `S11`, `s11`, `S 11`, ` S11 `, `S0011`, `S-11`, `S11-2025`, `A10051A`, `a10051a`, `A10051Z`, `X1`, `A123456`, resolutions `J`, `K`, `B`, `E`, `L`, `R`, a vetoed bill (A10140-2023), a signed bill (A10031-2023), substituted bills (S12-2025 by A779; A10051A-2023 by S7861), and a bill number reused across sessions (A10051 in 2023 and 2025 are different bills).

## Mutation testing

Stryker 10.1.1 with the command runner (`npm run mutate`, `stryker.config.json`). The suite runs against `dist/`, so Stryker builds once and runs `test/mutation-run.mjs` per mutant. `src/betanyc-tools.ts` is the workspace's shared module and is not mutated here. Two static tests that read `src/*.ts` as text are skipped during mutation only.

| | Code | Mutants | Killed | Timed out | Survived | Score |
|---|---|---|---|---|---|---|
| Before | `main` (3.0.0), 169 tests | 1,684 | 1,064 | 11 | 609 | **63.84%** |
| After | this stack, 283 tests | 1,889 | 1,306 | 11 | 572 | **69.72%** |
| Before, without `tools.ts` | | 1,134 | 834 | 11 | 289 | 74.51% |
| After, without `tools.ts` | | 1,340 | 1,068 | 11 | 261 | 80.52% |

The two runs mutate different code (the fixes add code), so the counts differ. Per file (mutation score, %):

| File | Before | After |
|---|---|---|
| agendas.ts | 40.00 | 100.00 |
| calendars.ts | 40.00 | 100.00 |
| committees.ts | 50.00 | 87.50 |
| api.ts | 62.12 | 77.78 |
| http.ts | 71.43 | 82.20 |
| laws.ts | 64.52 | 77.42 |
| members.ts | 79.49 | 92.31 |
| handlers.ts | 75.64 | 80.82 |
| search.ts | 89.19 | 91.49 |
| db.ts | 83.45 | 83.23 |
| syncTime.ts | 45.45 | 52.27 |
| bills.ts | 95.45 | 90.91 |
| tools.ts | 41.82 | 43.35 |
| index.ts | 56.25 | 56.25 |

`bills.ts` and `db.ts` dip slightly because the fixes added code whose new mutants are partly covered. `index.ts` is the stdio entry point, run only by the stdio tests. Full reports: `reports/mutation/mutation.json` after `npm run mutate` (not committed).

What is left: most survivors are string literals in tool descriptions and messages (`tools.ts` alone had 320 of the 609 before). A test that pins every word of every description would only make wording changes expensive; the descriptions' facts are checked where they matter (Assembly coverage, session year hints, the size budget). `test/routes-and-defaults.test.js` was written from the survivors that mattered: unchecked request paths for eleven tools, the default session year, retry timing, Retry-After parsing, and two small parsers.

## Contract tests

`test/live/contract.test.js`: 23 checks of the shapes this code reads, each naming the code that depends on it. Opt-in: `npm run test:live` (needs the key; never run by `npm test` or CI). It passed in full on 2026-12-09. Run it the week before the session opens. It also prints how much 2027 data exists; on 2026-12-09: 0 bills, 1 Senate member, 1 Assembly member, 0 calendars, 0 agendas.

## Not tested, and why

- **`get_committee_meetings` beyond confirming #55:** PR #56 rewrites it.
- **Live 429s:** deliberately not provoked; the retry path is tested with mocks shaped as the docs describe.
- **Very long strings live:** not sent, to avoid a pointless oversized request. Covered offline by the encoding tests; the API's own answer to a very long term is unknown.
- **A repealed law section:** none found. `repealed:true` matches nothing in law search (the field may not be indexed). The law tree's `repealed` field is passed through unchanged.
- **Leading zeros and hyphens in print numbers:** the API accepts `S0011` and `S-11` live, but the docs do not say so; the local lookup does not normalize them.
- **Transcript text and law text in the local copy** (`--include-*-text`): not built here.
- **Daylight-saving transitions** in update windows, and a system clock stepping backward (the pacing wait is computed from `Date.now()`; a mocked clock in a test showed a large wait).
- **The three shared tools:** covered by the shared module's own tests.

## Decisions (2026-12-09)

The maintainer answered questions 1 to 3 below on 2026-12-09. Done in the follow-up PR on top of this one.

1. **January 1, 2027: add a hint.** An empty list for a year now says to try another year, with an earlier year computed from the one asked (never fixed): "No session_year was given, so this asked the current session, 2027. Try another year, such as 2025." Searches and one committee's meetings get it only when no year was given; the Assembly committee list keeps its own note.
2. **Size budget: raised** from 28,500 to 29,500 characters, with a dated comment in `test/tool-list.test.js`.
3. **`list_members` with `full=true`: left off.** Rows stay summaries, as the description says; `get_member` and `search_members` give full records.

## Open questions for the operator

1. **January 1, 2027.** Tools with no `session_year` switch to the 2027 session that day, which is empty until bills are introduced. The answer is an honest "No results." Should it also say "the 2027 session has no bills yet; the 2025 session is session_year 2025"?
2. **Tool-list size budget.** It is at 28,499 of 28,500 characters after #66. Raise it, or trim elsewhere before the next description change.
3. **`list_members` with `full=true`.** Documented and not deprecated. It would give full names and contact details at about 1.9 KB per member (about 190 KB at the default 100). Worth it?
4. **Merge order.** #65 → #66 → #67 → #68 → this PR, each based on the one before. PR #56 also adds an `Unreleased` WHATS-CHANGED entry and a `[3.0.1] - unreleased` CHANGELOG heading; whichever lands second folds into the first.
5. **Office corpus.** After #68 merges, run `node scripts/fetch-data.js --types=calendars` on the build machine.
6. **Stryker as a dev dependency.** It adds about 2,200 lines to `package-lock.json` and is never shipped. Keep it, or run it with `npx` when needed?
