# What's changed

This page lists the changes to nys-openlegislation-mcp that a reader would notice: new tools, tools that started working, and corrections when the server gave a wrong answer. Newest first. Dates are New York dates; CHANGELOG.md gives some releases the next day's date, in UTC.

- **History begins:** 2026-05-21, the first release. Corrections made before this date may be missing.
- **Data refresh:** The server asks the New York State Senate's Open Legislation API each time. If you keep a local copy of the data, its bills, agendas and calendars are as current as your last sync, and its laws, members, committees and transcripts as the last time you downloaded them. Answers from it say which date applies, or that it was not recorded.

To report a bug in this server or ask for a new feature, [open an issue on GitHub](https://github.com/BetaNYC/nys-openlegislation-mcp/issues).

## Unreleased: Answers that say what the Senate's service leaves out

- **Tags:** MCP, Correction
- **What changed:** The New York State Senate's service carries the Senate's votes only, never the Assembly's, but the votes tool said it gave every recorded vote. So for a bill that passed the Assembly 128 to 0, your AI assistant got an empty list and could say the Assembly never voted. For an Assembly bill, or a Senate bill that has been in the Assembly, the answer now says the Assembly's votes are not in the Senate's service and links the bill's votes on nyassembly.gov. Asking for an Assembly bill now also says that its sponsor's memo is published only by the Assembly, with a link to it there. A bill search for a word with a hyphen, such as e-commerce, found nothing about e-commerce: the Senate's search read the hyphen as "not", and returned 21,981 bills on other subjects. A word with a hyphen inside is now searched as one phrase, and a local copy of the data finds it too. Asking for an Assembly committee's meetings no longer suggests trying another year, since the Senate's service has none for any year. The tool descriptions now say what each tool can give: a member's record has a name, district and email address, but no party or phone number; the list of laws does not include New York City's Administrative Code; and a search of a local copy covers bill titles, summaries and sponsors, not their full text.
- **If you used the old numbers:** If your AI assistant told you an Assembly bill had no votes, or showed only the Senate's vote, check the bill on nyassembly.gov: the Assembly may have voted. If you searched for a word with a hyphen, the results were bills without that word; search again.
- **MCP version:** [nys-openlegislation-mcp 3.0.2](CHANGELOG.md)
- **More detail:** [The Assembly votes issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/80) · [The sponsor memo issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/84) · [The search issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/77) · [The tool descriptions issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/78) · [The committee meetings hint issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/83)

## 2026-12-09: Clearer answers to unusual questions, before the 2027 session

- **Tags:** MCP, Correction
- **What changed:** Asking for a New York State Senate committee's meetings failed every time, so your AI assistant had to look elsewhere. It now lists the committee's meetings in a session, earliest first, with the date and time, room, chair and notes; for the bills and votes at a meeting, your AI assistant can then ask for that meeting's agenda. The Senate publishes meeting agendas only for Senate committees, so Assembly committees still have none. Ahead of the 2027 session, every tool was tested against the New York State Senate's service with unusual input. A bill number, law section, committee, transcript or date that was empty, or that held a character such as `/` or `?`, could make the server ask the Senate's service for something else and return it as the answer: an empty bill number returned a list of 50 bills, and a law section number with `/updates` added returned that section's change history. These are now refused with a sentence saying what to give, or sent as written so the Senate's service can say the bill or section does not exist. A year or ID with a fraction or a minus sign, such as session 2025.5, was sent too and came back as "nothing at that address"; it is now refused with a sentence saying a year is four whole digits. An even session year, such as 2026, still works: it means the session that started the year before. A search of committee agendas, calendars, floor transcripts or hearings ignored the year you gave and searched every year: agendas mentioning "Finance" came back as 2,501 results instead of 2025's 120. The year now limits those searches; for them it is the calendar year. A law search with a year is refused, because laws are not filed by year. Asking for an Assembly committee said "no results" or "nothing at that address", which reads as if the committee does not exist; the Senate's service does not publish Assembly committees at all, and the answer now says so. The tool descriptions now say that agendas and floor transcripts are the Senate's only, that most Assembly hearings are missing, and that a list of members gives short names, not full names or contact details. If the Senate's service sent back something the server could not read, such as a maintenance page, your AI assistant got a programming error message; and one kind of empty answer came back as a bill with nothing in it but a link. Both now give a plain error saying there is no data and to try again. When the Senate's service refuses a request, the answer now says why in words: which value it did not accept and what it must look like, or that a search term is not valid search syntax. Two fixes for people who keep a local copy of the data: a bill asked for with its amendment letter (such as S1234A), with a space, or with the even year of a session was reported as not in the copy, though it was there; and the scripts that build and update the copy never saved any floor calendars, because they looked for the calendar number under the wrong name. From January 1, 2027, a tool asked for bills, members, committees, calendars, agendas or transcripts without a year uses the new 2027 session or year, which has nothing in it until the Legislature starts work. An empty answer now says which year it used and to try another year, such as 2025.
- **If you used the old numbers:** If your AI assistant answered a question about a bill, a law section, a committee or a transcript with a list, or with a change history, the tool had been sent an empty or unusual identifier. Ask again; you will now get the record or a clear error. If you keep a local copy, it has no floor calendars: after updating, run `node scripts/fetch-data.js --types=calendars` once to add them. Without an API key, a bill the copy said it did not have may have been there; ask again. If you searched agendas, calendars, transcripts or hearings with a year, the results covered every year: search again with the current version. If you were told an Assembly committee had no record, that was the Senate's service having no Assembly committees, not the committee being missing; check nyassembly.gov.
- **MCP version:** [nys-openlegislation-mcp 3.0.1](CHANGELOG.md)
- **More detail:** [The committee meetings issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/55) · [The identifier issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/58) · [The number issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/64) · [The search year issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/59) · [The Assembly coverage issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/60) · [The unreadable answer issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/61) · [The local bill lookup issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/62) · [The local calendars issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/63) · [The hardening pass](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/57)

## 2026-11-19: Where the data comes from; local copies missed changes after each sync

- **Tags:** MCP, Correction
- **What changed:** A new tool lets your AI assistant answer "where does this data come from?" It names the source, the New York State Senate's Open Legislation service, says the bills, votes and laws are the Senate's official records, that BetaNYC reshapes them so this copy is not the official record, and links to the Senate's own, says how current the data is on this server, and where to check a record on the Senate's website or report an error in it. It also gives BetaNYC's email address for questions and error reports, lab@beta.nyc. The same list of sources is published as a data catalog. This release also fixes the scripts that keep a local copy of the data up to date. From May 26, 2026 until this release, each sync told the Senate's service the time in UTC, but the service reads every time as New York time. So each sync asked for changes up to four or five hours in the future, and the next sync started from that point: changes the Senate made in the four or five hours after each sync, and during the first download, never reached the copy. The time shown as "synced" was UTC too, without saying so. The scripts now use New York time and save the time with its time zone, and answers show the sync time with its zone. Every tool now tells your AI app that it only reads and never changes anything, so an app that asks before running a tool that might make changes can skip that question. When the Senate's service is slow or busy, the server now waits a set time and then says so in plain words, rather than leaving your AI assistant waiting, and it follows the service's limits on how often to ask, which start on December 1, 2026. Every answer now ends by naming its source with a link and saying how current it is, and a list says which results it shows, of how many, and how to ask for the next ones. If you ask a list for more results than it gives at once, you get the most it gives, and the answer says so. An answer from a local copy now gives the right date for its kind of data: the nightly sync updates bills, agendas and calendars, but laws, members, committees and transcripts change only when the full download is run again, so their answers give the date of that download, or say the date was not recorded. Every answer also says what BetaNYC did to the data and links to the official record on the Senate's website: a live answer is passed on as the Senate's service gives it, with links and totals added; an answer from a local copy comes from a copy BetaNYC saved and indexed, and a list from it says its order is the copy's own, so its first page may not match the Senate's. Paging through a long list from the live service showed one result twice: the last result of the first page came back as the first result of the second page. That is fixed.
- **If you used the old numbers:** This affects only answers from a local copy, the ones that say "local corpus (synced …)". A bill's status, an agenda, a calendar or a law from a copy synced before this release may be missing a change. Check anything you used on legislation.nysenate.gov, or ask again with an API key set, which asks the Senate's service directly. To repair a copy, update the server and run the sync once from the day you first built the copy, for example `node scripts/sync.js --from=2026-06-01T00:00:00`, which fetches every change since then again; committees are not part of the sync, so re-run `node scripts/fetch-data.js --types=committees` too. A sync time shown without a zone was UTC: "synced 2026-10-22T04:00:00" meant midnight in New York. An answer about laws, members, committees or transcripts from a local copy said it was as current as the last sync, but those are only as current as the last full download; to refresh them, run `node scripts/fetch-data.js --types=laws` (or `members`, `committees`, `transcripts`). Separately, if you counted results by paging through a live list, your count was one too high: one result, the last of the first page, was counted twice. Nothing was left out.
- **Who it affects:** People who built a local copy of the data with the repository's scripts; answers from the Senate's live service were not affected by the sync problem. The paging fix affects anyone who paged through a list from the live service.
- **MCP version:** [nys-openlegislation-mcp 3.0.0](CHANGELOG.md#300---2026-11-19)
- **More detail:** [Where the data comes from](DATA-SOURCES.json) · [Data catalog](data.json) · [Release notes](CHANGELOG.md#300---2026-11-19)

## 2026-11-13: Two tools that explain the server and list what changed

- **Tags:** MCP
- **What changed:** Two new tools let your AI assistant answer "what changed in this server?" from this page, and "who built this?" with links to BetaNYC and to the place to report a bug in this server or ask for a new feature. This page is new too. It lists the changes a reader would notice, back to the first release.
- **MCP version:** [nys-openlegislation-mcp 2.6.0](CHANGELOG.md#260---2026-11-13)
- **More detail:** [Release notes](CHANGELOG.md#260---2026-11-13)

## 2026-10-22: Links to law sections on the Senate's website, and result totals

- **Tags:** MCP
- **What changed:** A law section or article from the server now comes with a link to its page on nysenate.gov, so your AI assistant does not have to guess one. Live search and list answers now say how many results there are in all, so you can tell a full page from the last one.
- **MCP version:** [nys-openlegislation-mcp 2.5.0](CHANGELOG.md#250---2026-10-22)
- **More detail:** [Release notes](CHANGELOG.md#250---2026-10-22) · [The issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/18) · [The pull request](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/23)

## 2026-10-11: Searches ignored the session year, and member lookups could cross chambers

- **Tags:** MCP, Correction
- **What changed:** Until October 11, 2026, a bill search for one session returned bills from every session: a search for "lobbying" in the 2025 session returned bills from 2009, 2011 and 2013. Looking up a member in the Senate could return an Assembly member with no error, and a member search ignored the chamber. Version 2.4.0 searches only the session you ask for and reports a chamber mismatch as an error naming the member's real chamber.
- **If you used the old numbers:** If you searched bills for a session year before October 11, 2026, or searched without a year expecting the current session, check the session of each bill you used, or run the search again with the year. The report that found this had a search for "lobbying" in the 2025 session return 616 bills, where the 2025 session has 95. A search without a year still covers every session. If you looked up a legislator by chamber, check that the member's chamber is the one you asked for.
- **MCP version:** [nys-openlegislation-mcp 2.4.0](CHANGELOG.md#240---2026-10-11)
- **More detail:** [The session year issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/21) · [The member issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/17) · [The fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/22)

## 2026-10-11: Vote lookups work, and member search works without an API key

- **Tags:** MCP
- **What changed:** The tool for a bill's votes failed for every bill until this release; it now returns the votes recorded on the bill. Member search can now answer from a local copy of the data, including without an API key, and each result gives the member's full name and chamber.
- **MCP version:** [nys-openlegislation-mcp 2.4.0](CHANGELOG.md#240---2026-10-11)
- **More detail:** [The votes issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/20) · [Release notes](CHANGELOG.md#240---2026-10-11)

## 2026-07-21: The server starts without an API key when it has a local copy of the data

- **Tags:** MCP
- **What changed:** Without an API key, the server used to stop at startup even when a local copy of the data was on disk. Now it serves that copy, says how old it is and what would refresh it, and says so when something is not in the copy rather than saying it does not exist. Tools that need the live API say they need a key. CHANGELOG.md dates this release July 22, in UTC.
- **MCP version:** [nys-openlegislation-mcp 2.3.0](CHANGELOG.md#230---2026-07-22)
- **More detail:** [The issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/13) · [Release notes](CHANGELOG.md#230---2026-07-22)

## 2026-07-21: Tools ignored settings they did not have, without saying so

- **Tags:** MCP, Correction
- **What changed:** From May 21 to July 21, 2026, when an AI assistant passed a setting a tool does not have, the tool dropped it without saying so. The answer looked right but could answer a different question. Version 2.3.0 refuses the call and names the settings the tool does accept.
- **If you used the old numbers:** We know of no wrong answer this caused. If you asked a question then that named something a tool could not filter on, ask it again with the current version.
- **MCP version:** [nys-openlegislation-mcp 2.3.0](CHANGELOG.md#230---2026-07-22)
- **More detail:** [The issue](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/11) · [The fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/12)

## 2026-07-07: A local copy had no law sections, and law contents came back as a placeholder

- **Tags:** MCP, Data, Correction
- **What changed:** Until July 6, 2026, asking for a law's table of contents from a local copy returned a placeholder with the law's name instead of its contents; version 2.1.0 reads the real table of contents, and asks the live API when the copy does not have it. Until July 7, the repository's script for building a local copy kept only the top entry of each of the 137 laws, with no sections and no section text, even when asked for the text. Version 2.1.1 fixes the script.
- **If you used the old numbers:** This affected only people who kept a local copy of the data. If you built yours before July 7, 2026, rebuild its laws with node scripts/fetch-data.js --types=laws, adding --include-law-text if you want section text; the regular sync does not update laws. If you used a law's table of contents or a law section from a local copy before then, check it on nysenate.gov.
- **Who it affects:** People who built a local copy of the data with the repository's scripts.
- **MCP version:** [nys-openlegislation-mcp 2.1.1](CHANGELOG.md#211---2026-07-07)
- **More detail:** [The script fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/9) · [Release notes for 2.1.1](CHANGELOG.md#211---2026-07-07) · [Release notes for 2.1.0](CHANGELOG.md#210---2026-07-06)

## 2026-07-06: A local copy could hide newer data and keep an old version of an amended bill

- **Tags:** MCP, Data, Correction
- **What changed:** From May 26 to July 6, 2026, when the local copy of the data had no results for a question, the server answered with nothing instead of asking the live API. When a bill was amended, the local copy kept the bill's old version under its original number. Version 2.1.0 asks the live API when the local copy has nothing, keeps amended bills current, and labels every answer from the local copy with the date of its last sync.
- **If you used the old numbers:** This affected only people who kept a local copy of the data. If you got an empty answer in that period, ask again with the current version. For a bill that had been amended, check its current amendment letter and text on nysenate.gov. A sync does not clear what the old version left behind: it refreshes a bill under its original number only when the bill changes again, and keeps any row saved under the amended number, such as S1234A. To clear them, build a new local copy: move data/corpus.db aside (or the file NYS_CORPUS_DB names, if you set it) and run node scripts/fetch-data.js.
- **Who it affects:** People who built a local copy of the data with the repository's scripts.
- **MCP version:** [nys-openlegislation-mcp 2.1.0](CHANGELOG.md#210---2026-07-06)
- **More detail:** [The fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/6) · [Release notes](CHANGELOG.md#210---2026-07-06)

## 2026-07-06: Search, transcripts and member lookups work

- **Tags:** MCP
- **What changed:** Until July 6, 2026, the search tool failed on every query, and the transcript tools and the member lookup asked the API for addresses that do not exist. Versions 2.0.1 and 2.1.0, released that day, use the routes in the Open Legislation documentation. The tool for recent changes can now be limited to bills, agendas, calendars or laws.
- **MCP version:** [nys-openlegislation-mcp 2.1.0](CHANGELOG.md#210---2026-07-06)
- **More detail:** [The search fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/7) · [The transcript and member fix](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/6) · [Release notes](CHANGELOG.md#201---2026-07-06)

## 2026-05-26: An optional local copy of the data

- **Tags:** MCP, Data
- **What changed:** You can keep a copy of bills, laws, members, committees, calendars, agendas and transcripts on your own computer and refresh it with a nightly sync. The server answers from that copy first and asks the live API for anything it does not have.
- **MCP version:** [nys-openlegislation-mcp 2.0.0](CHANGELOG.md#200---2026-05-26)
- **More detail:** [How to set it up](README.md#local-corpus-optional) · [The pull request](https://github.com/BetaNYC/nys-openlegislation-mcp/pull/2)

## 2026-05-21: First release: bills, laws, members and more from the State Legislature

- **Tags:** MCP
- **What changed:** The first version on npm gave AI assistants tools for New York State bills, laws, members, committees, floor calendars, committee agendas, transcripts, recent changes and search, from the Senate's Open Legislation API. The next day, versions 1.0.1 and 1.0.2 added a link to each bill's page on nysenate.gov. It reached npm on the evening of May 21 in New York; CHANGELOG.md lists it as 2026-05-22, the date in UTC.
- **MCP version:** [nys-openlegislation-mcp 1.0.0](CHANGELOG.md#100---2026-05-22)
- **More detail:** [Release notes](CHANGELOG.md#100---2026-05-22) · [The package on npm](https://www.npmjs.com/package/@betanyc/nys-openlegislation-mcp)
