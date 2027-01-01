# nyassembly.gov fixtures

Pages from nyassembly.gov and www2.assembly.state.ny.us, saved for the offline tests of
`scripts/assembly/parse/` (#94). All but one were read on 2026-12-12 with the User-Agent in
`scripts/assembly/fetch.js`. `tr_6-4-26.html` was read on 2026-12-13 through the fetcher and
trimmed to a few passages; its first line says what was kept.

Email addresses and phone numbers are replaced (`node scripts/assembly/scrub.js in.html out.html`),
and hearing contact names read "Committee staff". Nothing else is changed, so the parsers read these
files as they read the live pages. `test/assembly-parse.test.js` checks that every file here is
already scrubbed.

| File | Page |
|---|---|
| `mem.html` | `/mem/` (150 members) |
| `comm.html` | `/comm/` (committee index) |
| `comm159_mem.html` | `/comm/?id=159&sec=membership` (Science & Technology roster) |
| `comm144_mem.html` | `/comm/?id=144&sec=membership` (a subcommittee with no members; read 2026-12-13 through the fetcher) |
| `comm159_hear.html` | `/comm/?id=159&sec=hearings` |
| `leadership.html` | `/mem/leadership/` |
| `bill_A06453.html` | A06453-2025: summary, actions, committee votes, floor votes (none), memo |
| `bill_S06953.html` | S06953-2025: the Assembly floor vote on a Senate bill |
| `bill_A03006_2023.html` | A03006-2023: actions and floor vote, an older session |
| `bill_A11560_vt.html` | A11560-2025: Chamber Video/Transcript links |
| `bill_A00163_2027.html` | A00163-2027: never on the floor, so an empty Chamber Video/Transcript table (read 2026-12-23 through the fetcher; #227) |
| `agen.html`, `agen2.html` | `/leg/?sh=agen` and one agenda |
| `sked.html`, `sked2.html` | `/leg/?sh=sked` and floor calendar No. 63 C |
| `sked2_903.html` | floor calendar 903, the resolutions calendar for June 3, 2026 (read 2026-12-13 through the fetcher; #145) |
| `hear.html` | `/leg/?sh=hear` (hearing calendar, with its leaked PHP) |
| `calendar.html` | `/leg/calendar/` (2027 session days) |
| `tr_6-4-26.html` | `www2.../transcripts/2025/6-4-26.html`, trimmed |
