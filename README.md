# @betanyc/nys-openlegislation-mcp

An MCP server for the [NYS Open Legislation API](https://legislation.nysenate.gov/static/docs/html/index.html), maintained by the New York State Senate. Gives AI assistants direct access to the full NYS legislative record — bills, laws, members, committees, calendars, agendas, and transcripts — covering 150,000+ bills and resolutions dating back to 2009.

Built by [BetaNYC](https://beta.nyc) as part of a suite of civic data MCP servers for New York.

**[What's changed](WHATS-CHANGED.md):** new tools, corrections and other changes a reader would notice, newest first. Developer detail is in [CHANGELOG.md](CHANGELOG.md).

---

## What it covers

| Resource | Tools |
|---|---|
| **Bills** | Search, get by print number, list by session, get votes, track updates |
| **Laws** | List all law bodies, browse law trees, retrieve section text |
| **Members** | List and search Senate and Assembly members |
| **Districts** | Which Senate and Assembly districts hold a point, from the State's district shapes in the local corpus |
| **Committees** | List Senate committees, get details and meeting history; Assembly committees, rosters, agendas and hearings from BetaNYC's copy of nyassembly.gov (the API has none) |
| **Schedule** | Session days, upcoming public hearings for both chambers, Assembly agendas and floor calendars, from BetaNYC's copy of nyassembly.gov |
| **Floor Calendars** | List and get Senate floor calendars |
| **Agendas** | List and get Senate committee agendas with vote records |
| **Transcripts** | Senate floor session and public hearing transcripts; Assembly floor transcripts from a local copy; what was said about a bill |
| **Updates** | Aggregate change feed across all content types |
| **Search** | Full-text ElasticSearch within a content type (bills, laws, agendas, calendars, transcripts, hearings) |
| **Lobbying** | Who registered to lobby on a bill, from COELIG's lobbyist registrations on data.ny.gov (local copy only) |
| **About this server** | What changed in it, who built it, and where its data comes from |

---

## API key

**A free API key is strongly recommended, and required for live data.** Get one from the NYS Open Legislation portal and set it as the `NYS_LEGISLATION_API_KEY` environment variable:

1. Register at **[legislation.nysenate.gov/public](https://legislation.nysenate.gov/public)**
2. You'll receive an API key by email
3. Set it as `NYS_LEGISLATION_API_KEY` (e.g. `export NYS_LEGISLATION_API_KEY="your-api-key"`), or pass it in your MCP client's `env` block — see [Installation](#installation)

**Without a key**, the server still starts as long as a [local corpus](#local-corpus-optional) exists, and serves it in local-only mode. Results are labelled with the corpus sync date and a note saying what refreshes them. What only the API has needs the key: `get_bill_updates`, `get_updates` and `search`, and the Senate's side of `get_bill_votes`, `get_committee_meetings` and `get_member_bills` (senators' votes; also co- and multi-sponsors). Those return a message naming the key rather than failing opaquely, and a lookup that finds nothing in the corpus says so explicitly — offline, "not in the corpus" and "does not exist" are not the same claim.

The server refuses to start only when **both** the key and the corpus are missing.

Bill URLs returned by this server point to the public [nysenate.gov](https://www.nysenate.gov/legislation) website — no login required.

**How the server talks to the API.** The key is read only from `NYS_LEGISLATION_API_KEY`. The API accepts it only as the `key` query parameter, so it is part of each request URL; the server removes it from every error message it returns. Requests follow the API's [rate-limit guidance](https://legislation.nysenate.gov/static/docs/html/getting_started.html#rate-limits) (limits per key from December 1, 2026): one request at a time, at least 0.1 seconds apart; a 30-second timeout, with no resend of a slow request; at most two retries, only after HTTP 429 or 503, waiting at least as long as `Retry-After` asks. Each request sends a User-Agent naming this package and its version. The server never polls in the background. Errors are a plain sentence saying what went wrong and what to try, with at most 500 characters of the API's own reply (`src/http.ts`, `src/handlers.ts`).

---

## Installation

Requires **Node.js 20 or newer**.

### Use with Claude Desktop (recommended)

**No global install needed.** Add to your Claude Desktop config and `npx` handles the rest.

Edit `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "nys-openlegislation": {
      "command": "npx",
      "args": ["-y", "@betanyc/nys-openlegislation-mcp"],
      "env": {
        "NYS_LEGISLATION_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

Restart Claude Desktop. The server starts automatically.

### Global install

```bash
npm install -g @betanyc/nys-openlegislation-mcp
```

Then in your MCP config:

```json
{
  "mcpServers": {
    "nys-openlegislation": {
      "command": "nys-openlegislation-mcp",
      "env": {
        "NYS_LEGISLATION_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

---

## Notes from BetaNYC

This tool can show short notes from BetaNYC.

Urgent notes tell you when a data source is down, when maintenance is planned, or when there is a newer version. We recommend keeping these on. Without them, you may not know an answer is out of date.

News notes are limited. They share BetaNYC events and calls to take part, like NYC Open Data Week.

To turn off news, set BETANYC_NOTICES to "urgent". To turn off everything, set it to "off". The tool only downloads our list of notes. It never sends us your question.

| `BETANYC_NOTICES` | What shows |
|---|---|
| `all` (normal) | Urgent notes on every answer. News and new-version notes once each time your AI app connects, on an early answer, and in `about_betanyc` |
| `urgent` | The same, without news |
| `off` | Nothing, and the list is never downloaded |

In Claude Desktop, add it beside `command`:

```json
"env": { "BETANYC_NOTICES": "urgent" }
```

The list is public: [BetaNYC/mcp-notices](https://github.com/BetaNYC/mcp-notices). While in use, the server downloads [the file](https://betanyc.github.io/mcp-notices/notices.json) from GitHub at most once an hour, in the background. As with any download, GitHub sees your internet address. A note comes after the data, never inside it, and if the list cannot be read, the server keeps using the last copy it read, or shows nothing.

---

## Local corpus (optional)

By default the server queries the live NYS Open Legislation API on every request. If you run large workloads — bulk research, repeated searches, or offline use — you can build a local SQLite corpus that the server queries first, falling back to the API only on a cache miss.

The corpus is also what makes the server usable **without** an API key: with a corpus present and no key, it starts in local-only mode instead of exiting. Building the corpus in the first place does require a key (`npm run sync` calls the live API), so this is a "borrow a colleague's corpus" or "key expired" path, not a way to skip registration entirely. The corpus location defaults to `data/corpus.db` in the package and can be overridden with `NYS_CORPUS_DB`.

There are two ways to get one: install a data release that GitHub Actions built and checked (see [Data releases (corpus-*)](#data-releases-corpus-) below; no key needed), or build your own with the steps here.

### Requirements

The fetch and sync scripts (`scripts/`) are **not included in the npm package** — building a local corpus requires a git clone:

```bash
git clone https://github.com/BetaNYC/nys-openlegislation-mcp.git
cd nys-openlegislation-mcp
npm install
```

`better-sqlite3` is an optional dependency. The server works without it — it just means every request goes to the live API. If its native build was skipped, install it explicitly with `npm install better-sqlite3`.

### 1. Fetch the initial corpus

```bash
NYS_LEGISLATION_API_KEY=your-key node scripts/fetch-data.js
```

**Options:**

| Flag | Default | Description |
|---|---|---|
| `--start-year=YYYY` | `2009` | Earliest session year to fetch; `current` means the session current today |
| `--types=bills,laws,...` | all types | Comma-separated list: `bills,laws,members,committees,agendas,calendars,transcripts` |
| `--include-law-text` | off | Fetch full text of every law section (large — adds significant download time) |
| `--include-transcript-text` | off | Fetch full text of floor and hearing transcripts (very large) |
| `--delay-ms=N` | `150` | Extra pause after each API call, in ms, on top of the pacing below |
| `--detail --session=YYYY` | off | Instead of the list downloads, fetch each of that session's summary rows whole (see below) |
| `--no-text` | off | With `--detail`: save bills without their text (`view=no_fulltext`) |

The corpus lands in `data/corpus.db` (override the location with the `NYS_CORPUS_DB` environment variable — both the server and the scripts honor it). `fetch-data.js` saves when it downloaded each type, but only when every item of that type came through: if any law, transcript list, year of agendas or calendars, or other item fails, that type keeps its earlier date (or none), and the run ends with a non-zero exit code and a line saying how many items failed and the command to run again. A full fetch without law or transcript text takes **2–6 hours** depending on your start year and network speed. The `--types` flag lets you fetch only what you need.

**Summaries and whole records.** The list endpoints for bills, agendas and calendars give summaries: a bill without its versions, votes or text, an agenda with counts only, a calendar without its bills. `fetch-data.js` saves those, marked `detail_level = 'summary'`; the nightly sync saves each changed item whole (`'full'`). When the server has an API key, it asks the API for any record the copy holds only as a summary; without a key it answers the summary and says what it leaves out. To make one session's rows whole, run:

```bash
NYS_LEGISLATION_API_KEY=your-key node scripts/fetch-data.js --detail --session=2025 --types=bills,agendas,calendars
```

That is one call per row (about 25,000 for a session's bills, so a few hours at the default pacing). Bills are saved as the sync saves them, text included; add `--no-text` to save them without their text (the API's `view=no_fulltext`), which keeps the copy much smaller. `get_bill` with `full_text` then asks the API for the text when a key is set. It saves each row as it arrives and skips rows already whole, so a stopped run carries on where it left off; it exits non-zero if any row failed, and stops after 10 failures in a row.

**Committees** are the Senate's only (the API has no Assembly committees). `fetch-data.js --types=committees` saves each one whole, with its members and their titles, and every earlier version of it from the API's history in the `committee_versions` table. It takes about 42 calls a session, so refreshing the current session weekly is cheap: `node scripts/fetch-data.js --types=committees --start-year=2025`.

### 2. Run incremental sync (nightly)

```bash
NYS_LEGISLATION_API_KEY=your-key node scripts/sync.js
```

**Options:**

| Flag | Default | Description |
|---|---|---|
| `--from=YYYY-MM-DDTHH:MM:SS` | last sync time | Override the start, in New York local time (the API's own convention) |
| `--delay-ms=N` | `150` | Extra pause after each API call, in ms, on top of the pacing below |
| `--dry-run` | off | Print what would be synced without writing |

The Senate's API reads every time as New York local time. Each sync asks for the changes from where the last one ended up to two minutes ago, and saves that end time with its New York offset (for example `2026-11-13T16:58:00-05:00`). A copy last synced by a version before 3.0.0 saved UTC times with no zone, which made each sync skip the changes made in the four or five hours after the previous one; the next sync reads such a value as UTC and starts from the right time. To pick up changes an older version missed, run the sync once with `--from` set to the day you first built the copy. `fetch-data.js` never moves an existing sync time forward, so a partial load such as `--types=committees` does not make the next sync skip anything.

**What the sync reads.** Every update list the API has ([laws](https://legislation.nysenate.gov/static/docs/html/laws.html), [floor transcripts](https://legislation.nysenate.gov/static/docs/html/transcripts_floor.html), [hearings](https://legislation.nysenate.gov/static/docs/html/transcripts_ph.html), and the [aggregate updates](https://legislation.nysenate.gov/static/docs/html/agg_updates.html)):

| Feed | Types | What the sync does |
|---|---|---|
| `/updates` | bills, agendas, calendars | fetches each changed item |
| `/laws/updates?detail=true` | laws | fetches each changed law's tree again; on a copy built with `--include-law-text`, also each changed document with its text |
| `/laws/tree/updates` | laws | fetches that law's tree again (a row that holds a section's text keeps it) |
| `/laws/repealed` | laws | sets `law_sections.repealed_date`. This list filters on the date a repeal was published, so the sync asks for the 31 days before its window too |
| `/transcripts/updates` | floor transcripts | fetches each changed transcript; its text is kept only on a copy built with `--include-transcript-text` |
| `/hearings/updates` | hearing transcripts | the same |

Members and committees have no update list: re-run `fetch-data.js --types=members,committees`. The Senate receives law changes in one batch a week, so laws can trail the official text by up to a week even after a sync.

**Per-type dates in `sync_state`.** Each value is New York time with its offset.

| Key | Written by | Meaning |
|---|---|---|
| `fresh_at_<type>` | `sync.js` | The end of the last window in which that type's feed had no failed item, and that started no later than the type's previous date (so no change can fall in a gap). Types: `bills`, `agendas`, `calendars`, `laws`, `floor_transcripts`, `hearing_transcripts` |
| `fetched_at_<type>` | `fetch-data.js` | When its last complete download of a type began, by its `--types` name (`transcripts` covers both kinds) |
| `fetched_at_districts` | `fetch-districts.js` | When both district layers were last saved (see "District shapes") |
| `fetched_at_lobbying` | `fetch-lobbying.js` | When the lobbying copy last matched COELIG's dataset, downloaded or found unchanged (see "Lobbying registrations") |
| `last_synced_at` | `sync.js` | The next window's start. It moves only when every feed of a window worked |
| `include_law_text`, `include_transcript_text` | `fetch-data.js` | Whether the copy's laws and transcripts hold their text, which tells the sync whether to fetch it. Written only by a run that downloaded that type |
| `schema_version` | both | `6` (4.2.0 and 4.3.0: `5`) (`scripts/lib/corpus-schema.js`) |
| `build_id`, `build_created_at` | corpus release build | Which release a copy came from |

A type's date is the latest of its keys (`scripts/lib/freshness.js`). On a copy built before 4.0.0, laws and transcripts have no date the sync can follow on from, so the sync writes no `fresh_at` for them and says so: run `fetch-data.js --types=laws,transcripts` once, and the sync keeps them current after that.

**Cron example** (nightly at 2am):
```
0 2 * * * NYS_LEGISLATION_API_KEY=your-key node /path/to/scripts/sync.js >> /var/log/nys-sync.log 2>&1
```

### 3. Check freshness

```bash
node scripts/check-freshness.js --db=data/corpus.db
node scripts/check-freshness.js --manifest=manifest.json   # a corpus release's manifest
```

It prints each type's date, its age in days, its limit and whether it is within it. Limits: bills, agendas and calendars 2 days; laws, floor transcripts and hearing transcripts 3; members and committees 9, but 2 from January 1 to February 15 of an odd year, while a new Legislature is seated; district shapes and lobbying registrations 9. A type with no date fails. Exit code 0 means every type is fresh, 1 that one is stale or undated, 2 a usage error or a database or manifest that cannot be read. `--json` prints the same as JSON; `--now=<ISO 8601 with zone>` judges at another time. It needs no API key.

### How the scripts talk to the API

Both scripts send every request through one client, `scripts/lib/api-client.js`, built to the API's rate limits ("Rate limits" in the [getting started guide](https://legislation.nysenate.gov/static/docs/html/getting_started.html): 10 requests per second and 4 in progress per key, from December 1, 2026):

- One request at a time, each started at least 500 ms after the previous one. Set `NYS_API_MIN_INTERVAL_MS` to change the gap; the API asks for at least 100 ms. Every tool on the same key shares its limit, so keep it gentle.
- On HTTP 429 the client waits as long as `Retry-After` says, plus a little jitter, and tries again. On 502, 503, 504 or a network error it backs off (1 s, 2 s, 4 s, 8 s, plus jitter). It gives up after four retries. It never retries a 400 or any other 4xx, or a request that timed out.
- The key travels in the URL, so the client removes it from every error message and log line.

A failure that is left after the retries counts as a failed item. `fetch-data.js` then saves no download date for that type and exits non-zero. A year with no agendas or calendars is not a failure. `sync.js` writes no `fresh_at` for that type, leaves the sync time where it was and exits non-zero, so the next run retries the same window and a scheduled job can see that something failed. The other types' `fresh_at` still move.

| Environment variable | Default | Used by |
|---|---|---|
| `NYS_LEGISLATION_API_KEY` | (required) | both scripts |
| `NYS_CORPUS_DB` | `data/corpus.db` | both scripts and the server |
| `NYS_API_MIN_INTERVAL_MS` | `500` | both scripts: the least time between two requests |

### Assembly site reader (nyassembly.gov)

The API has no Assembly floor or committee votes, Assembly sponsor memos, Assembly committees or Assembly floor transcripts. nyassembly.gov has them, as HTML pages with no API. `scripts/assembly/` reads them at build time, for the corpus build; the server never fetches nyassembly.gov while answering a question. It holds the shared pieces (#94) and the steps that store Assembly votes and sponsor memos (#95, #96) and floor transcripts (#97); `scripts/fetch-assembly-site.js` stores committees, rosters, leadership, members, agendas, floor calendars, hearings and session days (#98, #99, #100), below.

- `scripts/assembly/fetch.js` is the only way these scripts reach the Assembly's sites. Rules:
  - Only `nyassembly.gov` and `www2.assembly.state.ny.us` (transcripts and files). Every other host is refused, and so is `nystateassembly.granicus.com`, the Assembly's video host, whose robots.txt disallows bots: video is linked, never fetched. Redirects are checked the same way.
  - One request at a time, at least 4 seconds apart, across both hosts and across processes: a lock directory and a last-request time in `NYS_ASSEMBLY_LOCK_DIR` (default: a folder in the system temp directory). A lock whose process is gone, or older than five minutes, is taken over.
  - User-Agent `BetaNYC-nys-openlegislation-mcp/<version> (+https://github.com/BetaNYC/nys-openlegislation-mcp)`.
  - robots.txt is read once per run per host and obeyed.
  - On 403, 429, a CAPTCHA or a challenge page it stops the whole Assembly step and changes nothing; there is no retry. On a 5xx, a timeout or a network error it retries once after 60 seconds, then skips that page.
  - Files under `/write/upload/` send `ETag` and `Last-Modified`, so they are fetched with `If-None-Match`; an unchanged file costs a 304 with no body. The PHP pages send neither, so callers hash each parsed record (`recordHash`) and write only what changed.
- `scripts/assembly/parse/` has one parser per page type: the bill page (summary, actions, committee votes, floor votes, memo, text, transcript links), `/mem/`, `/comm/`, a committee's roster and hearings, `/mem/leadership/`, agendas, floor calendars, the hearing calendar, the session calendar, and a floor transcript. Each checks a contract first (the sections asked for are there, vote rows add up to the caption's totals, 150 members, 39 standing committees, and so on) and throws when the page has changed. A failed contract writes nothing.
- Site codes are kept as printed: a floor vote's `ER` is not defined on the page and is not mapped to an API code; `‡` marks a vote by video. A transcript's date comes from its file name, because the header inside can be wrong.
- **Assembly floor transcripts (#97).** `scripts/fetch-assembly-transcripts.js` reads the transcript files linked from bill pages (the bill step records the links with `storeAssemblyTranscriptLinks` in `scripts/assembly/store-transcripts.js`; no file name is ever guessed and no directory listing is read). It reads each linked file not yet read (one that failed is tried again on every run), and re-checks files dated in the last 14 days with `If-None-Match` (`--revalidate-days=N`). Each file's date comes from its file name; the date printed inside is kept as `header_date`. The bills taken up are stored from the file's anchors, once per time a bill is taken up. The text is kept when the copy was built with `--include-transcript-text` (`--include-transcript-text` / `--no-transcript-text` override). Exit 3 means the Assembly's site said stop; the corpus build warns and goes on. `list_floor_transcripts` and `get_floor_transcript` with `chamber: "assembly"` answer from these tables, labeled "from www2.assembly.state.ny.us, read {date}; collected by BetaNYC".
- **Late transcripts (#203).** The Assembly posts a floor transcript a median 15 days after the day, and up to 173, so a bill's page is often read before the link is on it. In the weekly and monthly builds `scripts/fetch-assembly-bills.js --late-transcripts` reads one bill page for each floor vote day of the last 194 days that has no link yet, each day picked at most once a week, also when the page fails (then another of the day's bills is next; a page can show a second day too, which then gets two looks): 8 to 9 pages a week over 2025 and 2026, 24 at the busiest, none when nothing is missing. It can only find a day the copy holds a floor vote of. A vote taken after midnight carries the next day's date, which never gets a file of its own (June 18, 2025), so that date is asked for each week until the 194 days pass. `scripts/audit-late-transcripts.js` lists, by session year, the floor days a copy has a recording of but no official transcript, and which of them the look back can find. It only reads the copy and asks no website.
- Tests read pages saved on 2026-12-12 (`test/fixtures/nyassembly/`, with email addresses and phone numbers replaced). Before a release, a person runs `node scripts/assembly/canary.js`: it reads three live pages through the fetcher and compares them with the saved ones (exit 0 same, 2 data differs, 1 a page no longer parses).

#### Assembly votes and sponsor memos

`scripts/fetch-assembly-bills.js` reads one nyassembly.gov page per bill (the Summary, Actions, Committee Votes and Floor Votes sections, and Memo for an Assembly bill) and stores the Assembly's committee and floor votes and the sponsor's memo in the corpus (#95, #96). `get_bill_votes` then gives the Assembly's votes after the Senate's, and `get_bill` gives an Assembly bill's memo, each labeled "from nyassembly.gov, read {date}; BetaNYC collected this".

```bash
# Bills the sync stored since the last complete run, with action in the Assembly
NYS_CORPUS_DB=data/corpus.db node scripts/fetch-assembly-bills.js --max-minutes=30

# A session's bills that passed the Assembly, a part at a time (resumable)
NYS_CORPUS_DB=data/corpus.db node scripts/fetch-assembly-bills.js --backfill --session=2025 --limit=200

# What would be read, with nothing fetched
NYS_CORPUS_DB=data/corpus.db node scripts/fetch-assembly-bills.js --dry-run
```

- **Which bills.** By default, bills the sync stored since `--since` (default: the start of the last complete run, kept as `sync_state.fetched_at_assembly_bills`; else two days ago) whose API record shows the bill in the Assembly. `--backfill --session=YYYY` reads that session's bills that passed the Assembly, in print-number order (about 1,850 in 2025-26, about two hours at 4 seconds a page); a bill already read is skipped, so nightly runs with `--limit` work through it. A bill read within `--skip-days` (7; 180 with `--backfill`) whose API record has not changed is skipped either way.
- **A big backfill, read on another machine.** `scripts/load-assembly-pages.js --db=CORPUS.db --dir=FOLDER` loads saved bill pages through the same parser and writer, and asks the site for nothing. To use it in the corpus build, publish the pages as an `asm-pages-YYYY-MM-DD` release (`assembly-pages.tar.gz` and its `.sha256`) and give that tag as `assembly_pages` when running `corpus-build.yml` by hand. A page is left out when the corpus already has a read as new or newer.
- **Writes.** A page is parsed whole before anything is written, and each bill is written in its own transaction, replacing that bill's earlier rows. A stop keeps every bill written before it.
- **Tables** (schema 3, `scripts/lib/assembly-store.js`): `assembly_bill_reads` (each page read: when, from where, a hash of the API record it was read for), `assembly_votes` (`kind` floor or committee, committee, chair, date, the caption's `yeas`/`nays`, action, label, `read_at`, `source_url`, `record_hash`), `assembly_vote_members` (name and vote code as the site prints them, `remote`, and `member_id` when exactly one Assembly member of the session has that short name, cut at 15 characters), and `assembly_memos` (text, headings, `read_at`, `source_url`, hash). Print numbers are the API's (`A6453`), sessions the odd year.
- **Exit codes:** 0 done (a time box or `--limit` that left bills for the next run is still 0); 1 could not run; 2 stopped by the site (403, 429, CAPTCHA, robots), bills read before it kept; 3 more than 5% of pages (and at least 3) failed their contract, the rest written. The corpus build treats 2 and 3 as warnings, not failures, so trouble on the Assembly's site never holds back the Senate's data.
- **No freshness limit.** `check-freshness.js` does not judge Assembly data: out of session there is nothing to read for weeks, and each vote and memo carries its own read date in the answer. `about_data`'s `nyassembly` topic gives the latest page read and how many bills have been read for each session.

#### Weekly cross-check

`scripts/cross-check-assembly.js --out=<report.md>` compares up to 25 bills the corpus saw change in the last 7 days, with action in the Assembly, against their nyassembly.gov pages: sponsor, cosponsor count, same-as bills, the bill's own action count and last action (without case), with each chamber's vote totals recorded. It reuses pages `fetch-assembly-bills.js --page-cache=<dir>` kept in the same job (`--page-cache=<dir>`), and writes a dated markdown report (`--summary-json` for counts). `.github/workflows/cross-check.yml` runs it on Mondays once a `corpus-*` release exists, keeps the report as the run's artifact and step summary, and opens one rollup issue (label `data-mismatch`), or comments on the open one, when more than 2 bills mismatch.

#### Committees, agendas, calendars, hearings, session days: `scripts/fetch-assembly-site.js`

The site shows only what is current: today's committees and rosters, the agendas and floor calendars posted now, the hearings coming up. So the script keeps its own history in the corpus (`scripts/lib/assembly-site-store.js`): each row is one version of one record, a new version is written only when the record's hash changes, and nothing is deleted. A committee, roster line, leadership post or member gone from its page gets a "removed" version; agendas, floor calendars and hearings are an archive and stay when the site drops them. Email addresses, office addresses and hearing contact names are not kept.

```bash
node scripts/fetch-assembly-site.js --part=daily     # agendas, calendars, hearings, session-calendar
node scripts/fetch-assembly-site.js --part=weekly    # daily + committees, roster, leadership, members, committee-hearings
node scripts/fetch-assembly-site.js --part=monthly   # weekly + subcommittee-roster
node scripts/fetch-assembly-site.js --part=committees,roster --limit=2   # a short check: 2 roster pages
```

| Part | Pages | Requests per run | Table(s) |
|---|---|---|---|
| `committees` | `/comm/` | 1 | `assembly_committees` |
| `roster` | `/comm/?id=N&sec=membership`, the 39 standing committees | 40 (with `/comm/`) | `assembly_committee_members` |
| `subcommittee-roster` | the same, for the subcommittees | 40 | `assembly_committee_members` |
| `leadership` | `/mem/leadership/` (vacant posts too) | 1 | `assembly_leadership` |
| `members` | `/mem/` (district, name, page) | 1 | `assembly_members_site` |
| `committee-hearings` | `/comm/?id=N&sec=hearings`, the 39 standing committees | 40 | `assembly_hearings` |
| `agendas` | `/leg/?sh=agen` and each agenda not yet stored | 1 + new ones | `assembly_agendas`, `assembly_agenda_items` |
| `calendars` | `/leg/?sh=sked` and each floor calendar version not yet stored or posted again | 1 + new ones | `assembly_floor_calendars`, `assembly_floor_calendar_entries` |
| `hearings` | `/leg/?sh=hear`, the Legislature's joint public hearing calendar | 1 | `assembly_hearings` |
| `session-calendar` | `/leg/calendar/` | 1 | `legislature_session_days` |

`/comm/` is read once per run however many parts need it, and robots.txt adds one request per run. At one request every 4 seconds: **daily** is about 5 pages out of session and up to about 25 in session (under 2 minutes); **weekly** about 85 (about 6 minutes); **monthly** about 125 (about 9 minutes). The corpus build runs the group that matches its mode.

Each part is all or nothing: every page of the part is read and parsed, each against its parser's contract, before anything is written, and then the part is written in one transaction with `sync_state.fetched_at_assembly_<part>` (New York time with its offset). If any page fails, nothing from that part is written and the script exits 1. If the site answers 403, 429 or a robot check, every part stops at once and the script exits 3; the corpus build treats that as a warning, so the Senate's data still publishes and the Assembly data keeps its last good read. `--limit=N` caps the detail pages per part and then leaves the part's date alone; `--refetch` reads every listed agenda and calendar again; `--expected-members=N` lowers the 150-seat check after a known vacancy.

The server reads these tables for the Assembly in `list_committees`, `get_committee` and `get_committee_meetings`, and for `get_legislature_schedule`. Each answer names nyassembly.gov as the source, says BetaNYC collected and reshaped it, and gives the date that part was last read. The committee pages have no party, vice chair or ranking member, and the answers say so.

### How local-first works

When `data/corpus.db` exists and `better-sqlite3` is available, every tool handler queries the local DB first. If the record is found locally, it returns immediately without an API call, annotated with a `source` note so staleness is visible: `"local corpus (synced <date>)"` for the types the sync refreshes, and the date that type was downloaded for members and committees, which it does not (see "Data disclaimer"). If the record is not found — or the local result is **empty** (0 items) — it falls through to the live API transparently; an empty local slice never shadows live data.

Law section text and transcript full text fall back to the API unless `--include-law-text` / `--include-transcript-text` were used during the initial fetch.

### Known limitations

- **Calendars were never saved before 3.0.1.** The scripts read the calendar number under the wrong name (#63). A copy built earlier has no calendars: run `fetch-data.js --types=calendars` once.
- **Committees go stale between full fetches.** The incremental sync consumes the aggregate updates feed, which only carries `AGENDA` / `BILL` / `CALENDAR` / `LAW` content types — committee changes never appear in it. Re-run `fetch-data.js --types=committees --start-year=current` weekly (about 42 calls; `current` is the session current that day) to refresh committee data. A copy built before 4.0.0 holds committee summaries, with no members: run it once.
- **Bills, agendas and calendars from `fetch-data.js` are summaries** until the sync updates them or `fetch-data.js --detail --session=YYYY` fetches them whole. With a key the server asks the API for those records; without one the answer says it is a summary.
- **Laws and transcripts** are synced since 4.0.0; a copy built earlier needs `fetch-data.js --types=laws,transcripts` once first (see "Per-type dates").
- **Members: refresh weekly.** The API has no updates feed for members, so a change (a resignation, a special election) reaches the copy only when members are downloaded again. The weekly refresh is one command, a handful of requests: `node scripts/fetch-data.js --types=members --start-year=current` (`current` is the session current that day; a year such as `--start-year=2025` works too). It fetches the current session's full member records (and, in an even year, the next session's, where the API files some members early) and rewrites every session row those records list, each with that session's own district. Past members not in the current list keep their rows. It does not change `start_year` or the law and transcript text settings.
- **Members before 4.0.0 held the wrong session's record (#81).** The member list endpoint gives each member's latest record whatever session is asked, and older versions saved it under the session asked, so past sessions showed later districts (Pretlow under AD-89 in 2009; he held AD-87). Since 4.0.0 `fetch-data.js` asks for full records (`full=true`) and writes one row per entry in each member's `sessionShortNameMap`, marked `detail_level = 'full'`. To repair an older copy, run `node scripts/fetch-data.js --types=members` once (from 2009; about 20 list requests). Rows it has not rewritten have no `detail_level`, and an answer from one says which session its record is from.
- **Member seats (`member_sessions`).** One row per member, chamber, session and district, with `first_seen_at` and `last_seen_at` (when BetaNYC's fetches saw it), `incumbent_as_of_fetch` (the API's "currently serving" flag, kept for the current session only) and `left_observed_at` (the first fetch that saw the flag false). `left_observed_at` is BetaNYC's observation, not an official end date: the member left on or before it. The API has no start or end dates; `served_from`, `served_until` and `source_url` are empty, kept for a person-reviewed roster (#91). Rows are only ever added or updated, never deleted.
- **Member full names** come from the API's full records, and otherwise from bill sponsor records already in the corpus, filled in by `npm run sync` and `fetch-data.js` (no extra API calls). The API gives one current name per member, so a name change shows in every session. A member who has never prime-sponsored a bill and was downloaded before 4.0.0 has no full name locally.
- **District shapes are a separate download.** `find_district` and the party on member rows need the State's district layers in the corpus; see "District shapes" below.
- **The Governor's pages, State news and State holidays are a separate read.** See [that section](#the-governors-pages-state-news-and-state-holidays-governornygov-nyassemblygovnew-csnygov).
- **Lobbying registrations are a separate download.** `get_bill_lobbying` reads only the copy `scripts/fetch-lobbying.js` builds; see [Lobbying registrations](#lobbying-registrations-coelig).
- **Local results carry no `total`.** Paginated results served from the local corpus return `items` and `size` only; the `total`, `offsetStart`, `offsetEnd` and `limit` fields come from the live API.

### District shapes (find_district)

New York State's Office of Information Technology Services (ITS), GIS Program Office, publishes the Senate and Assembly district boundaries on the NYS GIS Clearinghouse, one shape per district, with the member's name, party, phone, email and office address: [NYS Senate Districts](https://data.gis.ny.gov/datasets/789201a43191477dbbc2078864a05bf1_0) and [NYS Assembly Districts](https://data.gis.ny.gov/datasets/bce964dbd79049e6880c6070d54aab80_0). Save both into the corpus with:

```bash
node scripts/fetch-districts.js
```

No API key; about six requests to the State's public ArcGIS services, one at a time. It writes the `districts` table (one row per chamber and district: name, party, phone, email, office address, bounding box, the shape as GeoJSON, the layer's own edit date) and the `sync_state` keys `fetched_at_districts`, `districts_senate_edited_at` and `districts_assembly_edited_at`. A layer that does not come back whole (every district once) is not saved, and the run exits 1; the copy already there stays. Re-running is safe. `--save-geojson=DIR` also writes each layer to `DIR`. The shapes are saved as the State gives them, not simplified (about 21 MB). The corpus build workflow runs it weekly.

What it is used for:

- **`find_district`** says which Senate and Assembly district shapes hold a latitude and longitude, using a ray-casting test that handles holes and multi-part districts. For each seat it gives the members the corpus has for the current session, and the layer's name, party and office with the layer's edit date.
- **Party on member rows.** `get_member`, `list_members` and `search_members` answers from the local corpus get `party`, with `betanyc.party_from` naming the layer and its edit date, only when the layer's district and name both match that member in the current session. The Senate's API has no party.

The layers' names and parties are edited by hand and run months behind. On 2026-12-12 Assembly District 90 still named Nader Sayegh (nyassembly.gov named Frank Jereis) and Senate District 12 said VACANT. So the shapes are used as they are, but the name and party only after a match, and `find_district` shows both when they disagree and says which is older. The shapes are the current plan only: the Senate layer says it follows the 2022 redistricting, the Assembly layer 2024. There are no past years' maps. There is no address lookup: give a latitude and longitude.

Terms: each layer's metadata (`licenseInfo`, read 2026-12-13) carries a disclaimer only. The State "makes no representations or warranties", the user "accepts the Data provided 'as is'", and "temporal changes may have occurred since this Data was created". It sets no limit on downloading or reusing the data.

### Lobbying registrations (COELIG)

`get_bill_lobbying` answers from COELIG's lobbyist registrations, which the New York State Commission on Ethics and Lobbying in Government publishes on data.ny.gov as [Lobbyist Statement of Registration: Beginning 2019](https://data.ny.gov/d/se5j-cmbb) (`se5j-cmbb`). No API key is needed:

```bash
npm run fetch-lobbying                         # every two-year period from 2019 to now
node scripts/fetch-lobbying.js --sessions=2025 # one period
```

| Flag | What it does |
|---|---|
| `--sessions=2023,2025` | Periods to download, by session year (default: every one from 2019) |
| `--from-dir=DIR` | Load `DIR/se5j-cmbb-<session>.csv` instead of downloading |
| `--save-dir=DIR` | Keep each downloaded CSV there |
| `--force` | Download even when the dataset has not changed |
| `--delay-ms=N` | Pause between requests (default 2000) |

It reads the dataset's metadata first (one request) and downloads only the periods the copy lacks or took from an older version of the dataset: nothing when the dataset has not changed, and only the new period when a new session starts. For those it asks data.ny.gov's SODA API, one period at a time, for the rows whose Type of Lobbying Focus is State Bill, grouped so each filing, focus and party lobbied comes back once. The dataset has a row for every combination of a filing's subjects, lobbyists, focuses and parties, so grouping matters: measured on 2026-12-13, the 2023 - 2024 period's 5,491,560 State Bill rows grouped to 190,626 in 88 seconds, and all four periods to 386,284 rows in under 3 minutes. The script keeps the rows whose focus names a bill number (267,188 of them) in `lobbying_filings`, with every value as COELIG published it, the bill numbers it read in `lobbying_bill_refs` (normalized: `S568-B` is `S568B`, a version of `S568`; `A03351-B` is `A3351B`), and per period how many rows there were and how many name a bill in `lobbying_sessions`. That adds about 84 MB to the corpus. Each period is replaced whole in one transaction, so a re-run never duplicates rows. When every period worked, and no period left out of a `--sessions` run may be from an older version of the dataset, it records `fetched_at_lobbying` in `sync_state` (the time the run started; the copy matched COELIG's dataset then) and `lobbying_source_updated_at` (the dataset's own last-updated time). A failure exits non-zero and leaves `fetched_at_lobbying` as it was. The corpus build runs it every day.

Not downloaded: COELIG's bi-monthly lobbyist reports ([`t9kf-dqbc`](https://data.ny.gov/d/t9kf-dqbc), about 178 million rows) and client semi-annual reports ([`qym9-xzj6`](https://data.ny.gov/d/qym9-xzj6), about 76 million). On 2026-12-13 a count of one year's State Bill rows in the bi-monthly reports timed out after 240 seconds, and one 50,000-row page after 300 seconds, so neither can be downloaded this way.

---

### The Governor's pages, State news and State holidays (governor.ny.gov, nyassembly.gov/new/, cs.ny.gov)

`find_executive_orders`, `search_state_news` and `get_state_holidays` answer from a copy of public web pages. No API key is needed:

```bash
node scripts/fetch-state-sites.js                  # all of it; about 420 requests the first time, 45 minutes
node scripts/fetch-state-sites.js --part=holidays  # one part: holidays, news, assembly-news or orders
node scripts/fetch-state-sites.js --part=older-news --max-pages=500  # 500 more of the Governor's older items, 44 minutes
```

It reads one page at a time, at least 5 seconds apart (4 on the Assembly's site), with an honest User-Agent, obeys `robots.txt` and stops at once on a 403, a 429 or a robot check, with the same reader as the Assembly's site. Each part is saved whole or not at all: a page that changed shape, or a list that does not hold as many orders as the site says it has, writes nothing and the earlier copy stays with its date. The first news read takes every list page; later ones take the newest, with a week of overlap. When the copy would then hold another number of items than the site says it has, or after 30 days, every page is read again. `--max-pages=N` (default 300) caps how many pages each part reads for their full text in one run; the next run goes on from there. The news part reads the text of items dated 2027-01-01 or later; `older-news`, read only when asked for, that of the older ones, those in English first, then the newest (#300). Exit codes: 0 all read, 1 a part failed, 2 usage, 3 a site refused. The corpus build runs it every day.

---

## Data releases (corpus-*)

A workflow, [`.github/workflows/corpus-build.yml`](.github/workflows/corpus-build.yml), builds the local corpus in GitHub Actions and publishes it as a GitHub release tagged `corpus-YYYY-MM-DD-<commit>` (the date is New York's; a second build on the same day and commit adds `-2`, `-3` and so on). A host installs the newest one with `scripts/pull-corpus.sh` instead of running the sync itself, so every host has the same file with the same checksum, and needs no API key for data. The server still needs a key for live calls, and for the text of laws and transcripts, which the published releases leave out.

**Publishing is on** (checked 2026-12-31). The repository variable `CORPUS_AUTO_PUBLISH` (Settings > Secrets and variables > Actions > Variables) is the switch: with any value but `true`, no scheduled build runs, and a hand run (Actions > Corpus build > Run workflow) builds and checks but publishes nothing. Corpus releases are data, not npm releases: they are never marked "latest", and they do not start `release.yml` or `publish-mcp.yml`, which run on `v*` tags only.

### How a build works

Every day at 08:41 UTC, and by hand from the Actions tab (Corpus build > Run workflow; `dry_run` is checked by default). From January 1 to February 15, 2027, while the new Legislature is seated, a second run at 11:17 UTC each day is `weekly`, so members and committees are fetched daily (see "New session" below); that run also reads the full text of 500 of the Governor's older news items a day, for about 25 days (#300). A run by hand with `older_news` checked reads 500 more. On days the Legislature sits there are extra builds at 10:10 am and 1:10, 4:10, 7:10 and 10:10 pm New York time (mode `session`, #232): a first step of under a minute (`scripts/extra-build.js`) stops them on every other day, and when the API's update lists have nothing since the newest release was synced. It takes the session days from that release's manifest; when it cannot tell, it builds. A `session` build is a `daily` one without the backfill of older Assembly bills, so every site is asked at the same pace as at night, one build at a time. Scheduled runs need `CORPUS_AUTO_PUBLISH`, as above.

1. Install the newest `corpus-*` release with `scripts/pull-corpus.sh`, which checks its SHA-256.
2. Run `scripts/sync.js`, then (daily, weekly and monthly) `scripts/fetch-assembly-bills.js` for Assembly votes and memos (30 minutes for changed bills, on Sundays and the 1st up to 5 for floor transcripts posted late, then up to 15 for the next 200 of the session's backfill; a stop by the site is a warning, never a failed build, and ends every Assembly step of that build), the Assembly's floor transcripts (`scripts/fetch-assembly-transcripts.js`) and its agendas, calendars, hearings and session days (`scripts/fetch-assembly-site.js`). On Sundays (`weekly`) also fetch the current session's members and committees again (`fetch-data.js --types=members,committees --start-year=current`), and the State's district shapes (`scripts/fetch-districts.js`; a failure there warns and keeps the earlier shapes); on the 1st of the month (`monthly`) also every law, passing the law and transcript text flags the corpus was built with. Every mode runs `scripts/fetch-lobbying.js`, which downloads COELIG's lobbying registrations only when data.ny.gov's dataset has changed or a new session has started; a server error is asked again up to 3 times, and a failure fails the build. Then load the reviewed roster dates from `data/snapshots/member-terms.json` (`scripts/load-snapshots.js`; see "Roster snapshots" below), the newest `mt-*` release of machine transcripts (`scripts/pull-machine-transcripts.sh`) and the newest `cap-*` release of Assembly captions (`scripts/import-assembly-captions.js`). Trouble with those two is only a warning: the build keeps the ones it had.
3. Run `scripts/check-freshness.js` when this commit has it: a type older than its limit fails the run.
4. `scripts/build-release.js`: `VACUUM INTO` a clean copy, set `journal_mode=DELETE`, write `build_id` and `build_created_at` into its `sync_state`, run `PRAGMA integrity_check`, compress with `zstd -19 --long=27`, and write `manifest.json`.
5. `scripts/verify-release.js`: every checksum, `PRAGMA quick_check`, and row-count floors against the last release's manifest. No table may shrink, and no table of 100 rows or more may grow past four times its size, unless the run's `allow_size_change` input is checked. The Assembly tables are not judged on growth, since the backfill fills them a part each night, and neither are the machine-transcript tables (#199), which may also have fewer segments when a recording is transcribed again, and a few recordings fewer when some are taken back (noted, not failed). The lobbying tables can shrink when COELIG removes or corrects filings; check the dataset before allowing it.
6. A separate publish job, the only one that can write to the repository and the only one without the API key, checks the checksum again, refuses a build no newer than the newest published one, creates a draft release, uploads `manifest.json` and the `.db.zst`, and then publishes it. A failure deletes the draft. It then deletes old corpus releases, by day: it keeps every release of the newest 8 days that have one, the last release of each of the newest 14 days, and the first of each month for a year, and deletes at most 10 a run.

Other modes, by hand only: `bootstrap` builds from nothing with a full `fetch-data.js` (for the first release, or if every recent release is gone or bad; allow 3 to 5 hours, inside the 6-hour job limit), and `bill-detail` (with `session`) saves one session's bills, agendas and calendars whole: after the sync it runs `fetch-data.js --detail --session=<session> --types=bills,agendas,calendars` (see "Summaries and whole records"). Bill text is kept, as the sync keeps it; check `no_text` to save bills without their text (`--no-text`) for a smaller release. A session is tens of thousands of requests, more than one job holds, so the fetch stops itself after 240 minutes and the build publishes what it saved; rows already whole are skipped, so running `bill-detail` again goes on from there. A failed item fails the build, and nothing is published.

The build needs the Actions secret `NYS_LEGISLATION_API_KEY`. Use a second key registered only for this, so builds do not share the live server's limit of four requests in flight.

### The manifest

`manifest.json` (format 1) has these keys: `format`, `build_id`, `created_at` (ISO 8601 with offset), `source_commit`, `schema_version` (from `sync_state`, or `null`), `sync_state` (every row), `row_counts` (rows per table, not counting full-text index tables), `session_days` (the Legislature's scheduled session days by year, since #232; may be missing), and `files.compressed` and `files.raw`, each with `name`, `sha256` and `bytes`. It also says how the file was compressed. To install one by hand, check the `.db.zst` against `files.compressed.sha256`, then `zstd -d --long=27 corpus-….db.zst`, and check the result against `files.raw.sha256`.

### Installing a release on a host

From a clone with `npm install` done (it needs `better-sqlite3`), plus `zstd` and `curl`:

```bash
scripts/pull-corpus.sh                       # newest release into data/
scripts/pull-corpus.sh --data-dir /srv/corpus # another folder; point NYS_CORPUS_DB at /srv/corpus/corpus.db
```

The file is in two places (#232): [data.beta.nyc](https://data.beta.nyc/mcp/nys-corpus/latest.json), once BetaNYC's server posts it there, and this repository's releases. GitHub says which release is newest and what its checksums are; the big file comes from data.beta.nyc when it has that release, and from GitHub when it does not, does not answer, or sends a file that fails its checksum. If GitHub does not answer, data.beta.nyc alone is enough. The checks are the same either way.

It downloads into a staging folder inside the data folder (on the same disk, never `/tmp`), checks the compressed and the decompressed SHA-256, runs `PRAGMA quick_check`, and refuses a build older than the one in place or one that fails the freshness check. It saves the file as `<build_id>.db` (the build id already starts with `corpus-`) with its manifest beside it, and points the `corpus.db` symlink at it in one rename. The first time, a `corpus.db` that is a regular file is moved to `corpus-legacy-<date>.db`. Each corpus file has its own `-wal` and `-shm` names, so a leftover from the old one never meets the new one. A running server picks the new file up by itself within a few seconds, at its next tool call: a call already running finishes on the old file, and a file that will not open or is not shaped like a corpus is refused, with a line on stderr. Versions before that change (4.1.0 and earlier) must be restarted.

| Flag | What it does |
|---|---|
| `--data-dir DIR` | Folder holding `corpus.db` (default `data/` in the clone) |
| `--release TAG` | Install this release instead of the newest (it must still be newer than the one in place) |
| `--from-dir DIR` | Take `manifest.json` and the `.db.zst` from a local folder instead of GitHub |
| `--repo OWNER/NAME` | Read releases from another repository (default `BetaNYC/nys-openlegislation-mcp`) |
| `--source auto\|site\|github` | Where to look: both places (`auto`, the default), only data.beta.nyc, or only GitHub. With `--release` or `--repo`, `auto` is GitHub |
| `--site URL` | Another folder with a `latest.json` like data.beta.nyc's |
| `--dry-run` | Download and check everything, change nothing |
| `--allow-stale` | Install even if the freshness check fails |

Exit codes: `0` installed, already current, or a dry run passed; `1` a check failed; `2` usage error or missing dependency; `3` no release found; `4` older than the corpus in place; `5` failed the freshness check; `6` a download failed; `7` a file operation failed; `8` another pull is running on that folder. On every failure the corpus in place is left as it was.

### Rollback

The previous corpus stays in the data folder; older ones move to `data/.trash/`, which nothing empties for you. Each is about 1.3 GB, so empty `.trash/` when you no longer need those copies. To go back one build, point the symlink back (the same single rename the script uses). The `build_id` already starts with `corpus-`, so the file is `<build_id>.db`; the command refuses a file that is not there or is not a whole corpus:

```bash
node scripts/lib/corpus-release.js swap data/corpus.db <previous build_id>.db   # e.g. corpus-2026-12-21-abc1234.db; restart a server of version 4.1.0 or earlier
```

The next `pull-corpus.sh` moves forward again to the newest release (it reuses the file already there if it matches).

After an approved deploy, read the new release back and, on a mismatch, roll the server version and the corpus back together: [docs/runbooks/corpus-read-back-and-rollback.md](docs/runbooks/corpus-read-back-and-rollback.md). `npm run rehearse` runs the whole path offline first (see [Tests](#tests)).

New machine transcripts and Assembly captions become `mt-*` and `cap-*` data releases with `scripts/publish-media-data.js`, a nightly job on the machine that holds the videos. It is a dry run until a person adds `--publish`: [docs/runbooks/publish-media-data.md](docs/runbooks/publish-media-data.md).

Every January (the new Legislature on Jan 1 of an odd year, its second year on Jan 1 of an even year), follow [docs/runbooks/legislature-rollover.md](docs/runbooks/legislature-rollover.md): the Jan 1 check, two scheduled runs before relying on capture, the first-session-day morning check, the preflights and the revision check (`pipeline/common/revision_check.py`). `npm run rehearse:rollover` rehearses it offline first.

### Roster snapshots (reviewed by a person)

The Senate's API has no updates feed for members or committees and no term dates, so a roster nobody looks at goes stale and mixes former members with current ones. Every Monday at 10:23 UTC, after Sunday's weekly build has fetched members and committees again, [`.github/workflows/roster-snapshot.yml`](.github/workflows/roster-snapshot.yml) installs the newest corpus release, exports the rosters into `data/snapshots/`, and opens a pull request when they changed. A week where nothing but the fetch date changed opens nothing. Until the first corpus release exists, the job says so and stops.

| File | One row per | From the API | Filled in by a person |
|---|---|---|---|
| `data/snapshots/member-terms.json` | member, chamber, session and district (both chambers) | `member_id`, `chamber`, `session_year`, `district`, `short_name`, `full_name`, `incumbent_as_of_fetch`, `left_observed_at` | `served_from`, `served_until` (YYYY-MM-DD), `source_url` (https), `needs_review`, `note` |
| `data/snapshots/senate-committees.json` | Senate committee and session | `reference_date`, `chair`, `vice_chair`, `members` (with titles), `meet_day`, `meet_time`, `meet_alt_week`, `meet_alt_week_text`, `location`, `listed` | `source_url`, `needs_review`, `note` |

Each file is one JSON object with one row per line, in a stable order, so a diff shows one line per changed row. An export never drops a row and never changes a field a person filled; it sets `needs_review` to `true` on a new row, on a member the API now shows as not serving, and on a committee whose chair, vice chair or members changed. A committee no longer in the API's list is kept with `listed: false`. Assembly committees are not in the API and not in these files yet (#85).

To review: check each change in the pull request body against nysenate.gov and nyassembly.gov, fill in the dates and a source, set `needs_review` to `false` on each row you checked, and merge. CI checks the files (dates, an end date after a start date, https sources). The next corpus build loads `served_from`, `served_until` and `source_url` into the corpus's `member_sessions` table (`scripts/load-snapshots.js`), so a merge ships with no version bump. The committee file is for review only: its members and titles are already in the corpus. If a roster pull request is still open the next Monday, the job adds a commit to it and keeps what was filled in there.

By hand:

```bash
node scripts/export-snapshots.js --db data/corpus.db --report /tmp/roster.md   # writes data/snapshots/
node scripts/load-snapshots.js --db data/corpus.db                             # loads the reviewed dates
```

`export-snapshots.js` exports sessions from the current one on (`--from-session` for another odd year); rows for older sessions already in a file stay as they are. It leaves a file alone, with a warning, when the corpus cannot give it (a corpus made before `member_sessions` or full committee records). The report also checks the current session's Assembly seats against nyassembly.gov's member list, from the copy in the corpus (`assembly_members_site`, filled by `scripts/fetch-assembly-site.js`, #98), and lists each district where the two disagree (a seat one lists and the other does not, or two different names) for the person reviewing; it changes nothing.

The job needs the repository setting **"Allow GitHub Actions to create and approve pull requests"** (Settings > Actions > General > Workflow permissions). Without it the job pushes the branch and fails when it opens the pull request. Because a pull request opened with the workflow's token starts no other workflows, the job starts CI on the branch itself (`gh workflow run ci.yml`).

### Freshness watcher

Every day at 13:53 UTC, [`.github/workflows/freshness-watch.yml`](.github/workflows/freshness-watch.yml) reads the newest corpus release's `manifest.json` (no API key) and runs `scripts/check-freshness.js --manifest` on it. If a type is over its limit, or no corpus release was published in the last 36 hours, it opens one issue labeled `data-stale` (creating the label the first time), or comments on the one already open. When the data is fresh again, it comments and closes the issue. The decision is made by `scripts/freshness-watch.js`, which the tests cover.

It stays quiet, opening no issue, while the repository variable `CORPUS_AUTO_PUBLISH` is not `true` and until the first corpus release is published. GitHub turns off scheduled workflows on a public repository after 60 days with no activity; a watcher outside this repository is what notices that.

---

## Tools

39 tools, listed below by kind.

Every tool rejects parameters it does not declare, rather than ignoring them.
Passing an undeclared key returns an error naming both the offending key and the
parameters that tool accepts. This is deliberate: silently dropping a filter
returns real, correctly-sourced data that answers a *different* question, and
nothing in the response would signal it.

Identifiers (a print number, law ID, section, committee name, transcript date or
filename, update dates) must not be empty, and each is sent as one encoded part of
the request path, so a `/`, `?` or `#` in it cannot reach a different endpoint. Years
are whole four-digit numbers and IDs whole numbers; an even session year, such as
2026, means the session it falls in, as the API reads it.

Every tool is marked read-only (`readOnlyHint: true`); none changes anything. The
Open Legislation tools are also marked `openWorldHint: true`, since they may call
the live API; `find_district`, `get_bill_lobbying`, `find_executive_orders`, `search_state_news`
and `get_state_holidays` read only the local copy, and the
three tools under "About this server" read only this package's own files.

### Bills

| Tool | Description |
|---|---|
| `search_bills` | Bill search with ElasticSearch syntax, optional session year filter (omit it to search all sessions; all sessions in the local corpus, when it answers). The Senate's search matches any of several unquoted words, so put a phrase in double quotes (`"congestion pricing"`); a live answer to an unquoted term suggests that form. A word with a hyphen inside, such as `e-commerce`, is searched as one phrase; a leading `-` means NOT. The local corpus, when present, answers first and searches bill titles, summaries and sponsor names only, not full text; the Senate's live search covers whole bill records. An answer says how a term with search syntax in it was read (`betanyc.note`) |
| `get_bill` | Get a specific bill by print number (e.g. `S1234`) and session year. By default the record without text, the active version's memo, and vote counts; `full_text: true` gives the active version's text instead, in parts (`text_offset`). The API has no Assembly sponsor memos: when the local copy has read the bill's nyassembly.gov page, an Assembly bill's memo is in `betanyc.assembly_memo` (its first 2,000 to 8,000 characters), labeled with its source and read date; otherwise `betanyc.note` says the memo is not in the API and links it. The same note covers Assembly votes, or points to `get_bill_votes` when the copy has them, and says when the copy has not read the bill's page yet. `memo_offset` gives only the sponsor's memo, in parts. A record too big for one answer lists fewer sponsors and less history, each named in `betanyc.left_out`; it is never cut mid-record |
| `list_bills` | List the bills in a session year (live: earliest published first, the API's order; local corpus: newest published first; each row a bill summary, without text, actions or votes). With `committee` and `chamber`: the bills now in that committee, latest move first, from the local copy (the live search for a session it lacks), each with sponsor, status date and `last_action`, and `held_or_defeated` when this committee held or defeated the bill at any time this session (`held_for_consideration` and `defeated_in_committee` count those bills, from the local copy only). A bill amended in committee stays; one reported out is not listed; one sent back is under the committee it was sent back to |
| `get_bill_votes` | Get the Senate committee and floor votes on a bill (the `votes` block of the bill record, asked of the API each time), each member by `memberId`, `shortName`, `fullName` and `districtCode`. Then the Assembly's committee and floor votes, which the API lacks, when the local copy has read the bill's nyassembly.gov page: each has `chamber: "ASSEMBLY"`, the caption's totals, members grouped by the site's own codes (`Yes`, `No`, `ER` on the floor, where `ER` is undefined; `Aye`, `Nay`, `Excused`... in committee) by `name` as printed, with `memberId` where it matches one member and `remote: true` for a vote by video, and `betanyc.source` "from nyassembly.gov, read {date}; BetaNYC collected this". Without them, `betanyc.note` says the Assembly's votes are not here and links them, or that the page showed none when BetaNYC read it, so an empty list is not read as "no votes". With no API key it gives only the stored Assembly votes, and `betanyc.senate_votes` says the Senate's need a key |
| `get_bill_updates` | Feed of bill changes within a date range |

### Laws

| Tool | Description |
|---|---|
| `list_laws` | List the law bodies in the API: the Consolidated Laws (Education Law, Labor Law, etc.), unconsolidated laws, court acts, the Senate and Assembly rules, and the State Constitution. New York City's Administrative Code is not among them |
| `get_law_tree` | Get table of contents for a law body: as many levels as fit one answer, or `depth` levels, from the top or from a `location_id` |
| `get_law_section` | Get text of a specific law section, in parts for a long one (`text_offset`) |

**Citation links.** Law records from `get_law_section`, and `search` results of
`type: "laws"`, carry a `nysenate_url` field: a link a person can open on
nysenate.gov. It is populated **only for `SECTION` and `ARTICLE` documents**,
the two shapes checked in a browser on 2026-08-02 (`…/laws/EDN/6233`, `…/laws/EDN/A125`).
It is `null` for every other type, including `CHAPTER` and `TITLE`, because
their URL shape has not been verified, and a wrong link is worse than none. If
the field is populated, use it. If it is null, cite the law and section in
plain text. Note that `www.nysenate.gov` returns 403 to `curl`, so check a
new doc type in a browser before adding it.

### Members

| Tool | Description |
|---|---|
| `list_members` | List Senate or Assembly members for a session year, or with `district`, everyone who held that seat in the session, oldest first, with a note when it changed hands mid-session. Rows are summaries: ID, short and full name, chamber, district, `sessionYearsServed` (for an older summary row, the sessions the local copy holds, named in `betanyc.filled`), and `incumbent` for the current session (`false`: no longer serving; a row whose record has no such flag says so in `betanyc.left_out`) |
| `get_member` | Get a specific legislator by member ID; errors if the member sits in the other chamber from `chamber`. Full and short name, district, chamber, sessions served, and an email address under `person`; the API has no party, phone or office address. The record is read as of the session asked; when the API has only another session's record, `betanyc.note` says which (a corpus downloaded before 4.0.0 may have only the short name and district) |
| `search_members` | Search legislators by name; every row carries `chamber`, and `fullName` where known (a locally served member who has never prime-sponsored a bill has none). Defaults to the current session. Served from the local corpus when present (works without a key), as summaries like `list_members` rows; live rows are full records read as of the session asked |
| `get_member_bills` | Bills a member sponsored (`role: "sponsor"`, the default), co-sponsored (`"cosponsor"`) or multi-sponsored (`"multisponsor"`, Assembly bills only) in one session: print number, title, status and its date, committee, signed or vetoed, the member's role, and the nysenate.gov link; paged (`limit` default 25, max 100; `offset`). With `role: "voter"` (or a `vote`: aye, nay, excused, absent, or for senators abstained), how the member voted: each bill with every vote they cast on it, in committee and on the floor, and `bills_by_vote` counts (`limit` default 10, max 25). Senators: from the live API, every bill whose roll call names them. Assemblymembers: from BetaNYC's copy of nyassembly.gov, which has nearly every floor vote and only some committee votes; `coverage` counts both, and `not_matched` lists votes under a name that could not be matched to one member. Resolutions are left out unless `include_resolutions: true`. Prime sponsors come from the local copy when it has the session (works without a key), otherwise from the live bill search (`sponsor.member.memberId:{id}`); co- and multi-sponsors only from the live search (`\*.coSponsors.items.memberId:{id}`), since the local copy keeps each bill's sponsor but not its co-sponsors. The member is checked first: the wrong chamber or an unknown ID is an error, and a member who left is noted |
| `get_member_profile` | One member for a session in one call: names, the seat or seats held that session (in order), sessions served, incumbent; committees (Senate: from the committee records, with the member's title, the local copy when its rows carry members, else one live request; Assembly: the current rosters in BetaNYC's copy of nyassembly.gov); counts of bills sponsored and co-sponsored (resolutions not counted, via `get_member_bills`); and links (the nyassembly.gov member page from the copy; tool calls for the rest; no guessed URLs). Each part names its source, and a part with no data says why |

### Districts

| Tool | Description |
|---|---|
| `find_district` | Which Senate and Assembly districts hold a point (`lat`, `lon`; no address lookup), from the State's district shapes in the local corpus (current plan only; see "District shapes"). For each seat: the members the corpus has for the current session, and the State layer's name, party, phone, email and office with the layer's edit date; `party` on a member only when the layer's name matches; a note when they disagree, saying which is older. Errors if the corpus has no district shapes |

### Committees

| Tool | Description |
|---|---|
| `list_committees` | List a chamber's committees. Senate: from the API. Assembly (the API has none): the current committees, chairs and member counts from BetaNYC's copy of nyassembly.gov, "current per nyassembly.gov as of" the date it was read; for an earlier session, or with no copy, the answer says the API has no Assembly committees |
| `get_committee` | Get committee details. Senate: members with their titles (chair, vice chair, member), meeting day, time and place. Assembly: chair and members (each with the date BetaNYC first saw them there) and the roster changes BetaNYC has seen, from its copy of nyassembly.gov; the site gives no party, vice chair or ranking member |
| `get_committee_meetings` | Get a committee's meetings in a session, earliest first. Senate: from the API (bills and votes: `get_agenda`). Assembly: the committee agendas BetaNYC kept while the site posted them, and the committee's public hearings |

### Schedule

| Tool | Description |
|---|---|
| `get_legislature_schedule` | What is on the Legislature's schedule from `date` (default today) for `days` days (default 14, at most 31): the scheduled session days, public hearings for both chambers (the joint hearing calendar and the Assembly committees' hearings pages; the API has a hearing only once its transcript is out), Senate committee meetings (from the Senate's agendas, one entry per notice, with newer notices named), and Assembly committee agendas and floor calendars. With `days: 1`, `inSession` answers "is the Legislature in session that day?" (null for a year with no session calendar in the copy). From BetaNYC's copies of nyassembly.gov and the Senate's agendas |

### Calendars & Agendas

| Tool | Description |
|---|---|
| `list_calendars` | List Senate floor calendars for a year |
| `get_calendar` | Get a specific floor calendar with bill lists. `section` (such as `THIRD_READING`, or `active_list`) and `offset` give one section and the rest of a list that did not fit |
| `list_agendas` | List committee agendas for a year |
| `get_agenda` | Get a specific agenda with vote records. `committee` and `offset` give one committee and the rest of a list that did not fit |

### Transcripts

| Tool | Description |
|---|---|
| `list_floor_transcripts` | List floor session transcripts for a year; `chamber: "assembly"` lists the Assembly's from the local copy |
| `get_floor_transcript` | Get one floor session transcript, in parts (`text_offset`); for the Assembly, by date, with the bills taken up |
| `list_hearing_transcripts` | List public hearing transcripts |
| `get_hearing_transcript` | Get a specific hearing transcript, in parts (`text_offset`) |
| `search_remarks` | What a member said, by speaker: their own turns in Senate floor and hearing transcripts (and Assembly floor transcripts in a local copy), optionally holding every word of `topic`, newest first, as passages of at most 500 characters with the speaker label as printed and the transcript to open. `kind` (`floor` or `hearing`), `until` (last day), `limit` (default 10, max 25), `offset`. Per kind and per calendar year of the session (#202): from the local copy's transcript text for a year whose listed transcripts all have text; for the other years, with an API key, the Senate's search finds the transcripts and the newest three are read whole, so every passage is the member's own turn. `answered_from` and the notes say which years were not searched or could not be read. Presiding officers' turns are left out; an Assembly member whose short name has an initial is matched only with that initial. What can and cannot be searched: [docs/speaker-data-map.md](docs/speaker-data-map.md) |
| `find_bill_discussion` | What was said about a bill: passages from Senate floor and hearing transcripts that name it, and the Assembly floor days where it came up, with transcript and video links |

`find_bill_discussion` returns passages and links, never whole transcripts. The Senate side is
answered per kind and per calendar year of the bill's Legislature: from the local copy's transcript
text for a year whose listed transcripts all have text, and, with an API key, from the API's
year-scoped transcript and hearing searches for each year the copy does not cover, whole or in part
(one request per kind and year, up to three when the first pages are transcripts the copy already
holds: twelve at most; unread matches are said). One year's local text never stops the search for the other year;
`answered_from` says `local copy`, `Open Legislation API search`, `local copy and Open Legislation
API search`, any of those with ` (partial)` when a year or part of one was not searched or the
search failed, or `not available`, and the notes say which year is missing and why. A year the copy
alone answers that was not over when the copy was made adds the copy's date (`local copy (as of
2027-01-10)`, or `(date unknown)`): it is complete only as of then. A hit must name
this bill with its chamber ("Senate Print 1", "S1", "s-8583"), never the other chamber's bill with
the same number; a number with no chamber ("Bill Number 1") or with another Legislature's year
("S1-2025", "Senate Print 1, 2025 version", "S1 from 2025", "the 2025 Senate Bill 1" in a 2027
transcript) is listed under `not_confirmed`, never as a hit. An S right after a letter or an
apostrophe ("it's 5", "Senator's 1") is never read as a Senate bill. The local copy's
candidates are read and confirmed page by page, so unrelated transcripts holding the same digits
cannot crowd out a real mention. The Assembly side comes from the local copy (below). Video is linked, never fetched: the Assembly's video host (Granicus)
disallows robots, and Senate Rule XV limits reuse of floor and committee footage. Assembly hearing
transcripts are not published online; the answer says so.

### Video

| Tool | Description |
|---|---|
| `find_bill_video` | Where a bill came up, with video: the committee meetings, floor sessions and public hearings BetaNYC finds in the Senate's and the Assembly's records, oldest first, each with date, place, what happened, the official record (transcript, agenda, calendar, vote) and the video link (time-stamped where one is known), or where that chamber's video lives and what is missing. An event no record names is not found. Too many events for one answer: the notes give the `offset` for the next ones |
| `find_video_by_date` | One day's floor sessions, committee meetings and hearings in both chambers (`chamber` and `kind` narrow it), each with its record and video link, and whether the day was a session day |

What each event can link:

| Event | Record | Video |
|---|---|---|
| Assembly floor | www2 transcript (anchor, PDF), from the local copy | Granicus link with a time stamp, from the bill's nyassembly.gov page or the Assembly's index of the video (for one day: the whole session's clip) |
| Assembly committee meeting | agenda and committee vote, from the copy of nyassembly.gov | not linked: the Assembly's video page, nyassembly.gov/av/ |
| Assembly public hearing | notice on nyassembly.gov | Granicus link from the committee's hearings page, when it has one |
| Joint hearing (both chambers) | one event, `chamber: "joint"`, `chambers: ["senate", "assembly"]`, found whether you ask for either chamber; notice on nyassembly.gov and the Senate's transcript when its title matches | Granicus link from the Assembly committee's hearings page, when it has one |
| Senate floor, committee meeting, hearing | transcript, agenda (with time and room), floor calendar, vote | Where BetaNYC has made a machine transcript of the video: a YouTube link at the second the bill comes up, on each floor moment and committee meeting it is sure of (below), and the links in `machine_transcripts` |

Senate video is linked only where BetaNYC has made a machine transcript of it: the link opens where
that part of the text starts, up to about half a minute before the words (a moment's own `video` opens within seconds). For any other Senate event
the answer says there is no link. The Open Legislation API has no video, and nysenate.gov answers a
script with a bot challenge, so its pages are not read. An optional lookup of candidate videos from
the YouTube Data API is built but **off by default**; it runs only when `NYS_SENATE_VIDEO=youtube`,
`YOUTUBE_API_KEY` and `NYS_SENATE_YOUTUBE_CHANNEL_ID` are all set, and BetaNYC has not turned it on
([#123](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/123)). It gives links only, never
captions, one request per day asked: from that New York day's midnight to the next, each computed
on its own, so the days the clocks change are 23 and 25 hours long.

Events come from the bill record (committee agendas, votes, floor calendars and actions), the
Senate's committee meeting list, the transcripts that name the bill (as `find_bill_discussion`
finds them), and the local copy's Assembly tables. Without an API key, Senate events come from the
local copy: the bill's actions (dates only), its floor transcript list and floor calendars.
Committee meetings have no official transcripts in either chamber; each answer says what is missing.
A Senate floor day the local copy does not list is asked of the Senate's transcript list (with a
key), even when the copy lists other days of that year; without a key the answer says the copy may
be behind. In both video tools each Senate floor sitting on a day with more than one is its own event with `sitting`
(`date_time`, `session_type`, null when the record gives none), so a regular and an extraordinary
session on one day stay two; a floor calendar, dated by day, joins the day's one sitting and stays
apart when there are two (so do a bill's votes and actions, which are dated by day). A failed
live lookup (meetings, hearings, transcript list) is named in the notes and the rest of the answer
kept.

A bill has one number in the Senate and another in the Assembly, and `find_bill_video` and
`find_bill_discussion` search every number it goes by, from whichever one you give
([#180](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/180)). A10221 alone was never taken up; its
Senate twin S8646A was voted on in two committees and passed the Senate, and asking for either finds that. The other
numbers come only from the Legislature's own record: a bill listed as "same as", or substituted for this one, followed
in both directions. `same_bill` lists them, and what comes from another number says so (`as S8646`, or
`named_as`). With no API key and only a summary of the bill in the local copy, a substitution is still known
but a "same as" may not be, and the answer says so.

Days when the bill was only listed on the Senate's floor calendar are gathered in `calendar_only` when there
are three or more, so `events` holds the days it came up.

Each Senate floor session also lists `moments`: where the bill was read in that day's transcript
([#155](https://github.com/BetaNYC/nys-openlegislation-mcp/issues/155)). A moment starts at "THE
SECRETARY: Calendar Number N". A debated or voted one ends at the line where its vote is announced
("The bill is passed", or the "Ayes, N. Nays, M." line when no outcome follows); a laid-aside or
read one runs to the next bill read. Each gives its `status` (laid aside, debated,
voted, read, substituted), `calendar_no`, the `print_no` read (often the same-as bill: S10642 was
debated as A11560), `substitutes_for` when that day's transcript records the substitution, `pages`
as the transcript's own `page:line-page:line`, the `result` read aloud (the official roll call can differ, and `get_bill_votes` has it) and the senators who spoke
within those pages. The bill, its amendments and its other numbers (below) are all looked for. Transcript text comes
from the local copy, else, with a key, from the API, at most four transcripts a call.
A moment's `video` opens the Senate's video at that second (`url`, `starts_at`, `ends_at` where the vote is
announced, and `sure`: high or medium). The official transcript has no times, so BetaNYC lines up its words with
its machine transcript of the same video; a moment whose words do not match well enough has no `video`. A Senate
committee meeting's video link opens where the chair takes up the bill, with `sure` too. How it works and how well:
[docs/moment-times.md](docs/moment-times.md). `eval/moments/` checks these moments against the prototype they were ported from (its
README has the 2026-12-18 results).

#### Machine transcripts (#199)

Where the local copy holds BetaNYC's machine transcripts (speech recognition of the Senate's and
the Assembly's video), `find_video_by_date` and `find_bill_video` add a `machine_transcripts` list
beside `events`, never inside them: each item is labeled `"machine transcript"`, names its sitting
(a joint hearing filmed by both chambers is one sitting with two recordings, found from either
chamber) and its recording, and links to the moment. YouTube links open at the second
(`&t=<s>`); the Assembly's Granicus player cannot, so a Granicus moment gives the clip link and the
offset (HH:MM:SS) and says so. `find_bill_video` gives up to three
passages a recording that name the bill in its own session, by its own number or its twin's in the
other house (then marked `named_as`: S10642 was debated as A11560), and `named_at` lists the times
(40 at most) when there are more. Speaker names appear only where the pipeline made a guess, shown as a guess; Assembly
recordings have none. Machine transcripts are not official records; `about_data` lists them as
their own source (`machine-transcripts`), published by BetaNYC. Format, import and rules:
[docs/machine-transcripts.md](docs/machine-transcripts.md); how they reach a host:
[docs/machine-transcripts-transport.md](docs/machine-transcripts-transport.md).

#### The Assembly's video captions (#183)

Where the local copy holds them, `find_bill_video` and `find_video_by_date` add an
`assembly_captions` list: the Assembly's own live captions and its index of each video, from 2025 on.
For a bill, each item is a video whose captions name it, with up to two passages; a passage's link
opens the video at `opens_at`, a point in the Assembly's index, and the words are at `offset`. For a
day, each item is an Assembly video with the bills its index lists and their times. The index also
gives Assembly floor `events` their time-stamped links. Captions are not an official transcript.
`about_data` lists them as `assembly-captions`, published by the Assembly. What was checked, the rules
and how they reach the corpus: [docs/assembly-captions.md](docs/assembly-captions.md).

### Updates & Search

| Tool | Description |
|---|---|
| `get_updates` | Aggregate change feed for a date range. `type` selects the timestamp the range filters on (`processed` or `published`); `content_type` restricts to `bills`, `agendas`, `calendars`, or `laws` |
| `search` | Full-text search within one content type — `bills` (default), `laws`, `agendas`, `calendars`, `transcripts`, `hearings`. One type per call; the upstream API has no unified search endpoint. Search resolutions via `type: "bills"`. Unquoted words match any of them; put a phrase in double quotes. `session_year` is the session year for bills and the calendar year for agendas, calendars, transcripts and hearings; laws take none. |

### Lobbying

| Tool | Description |
|---|---|
| `get_bill_lobbying` | Who registered to lobby on a bill (`print_no`, any version; `session_year`, default the current session; `limit` default 20, max 50; `offset`), from COELIG's lobbyist registrations on data.ny.gov (`se5j-cmbb`), 2019 on: one item per filing with the lobbyist, contractual and beneficial clients, each person or body the filing named to be lobbied, the contract period, the focus as filed, the bill numbers BetaNYC read from it, and a link to the filing's rows on data.ny.gov. Local copy only ([Lobbying registrations](#lobbying-registrations-coelig)); without one it says so. Every answer cites COELIG and the dataset and says BetaNYC normalized the bill numbers. A registration says what lobbying the filer expected to do. Filings that describe their focus in words are not found, so an empty answer says no filing named the bill number, not that no one lobbied on it |

### The Governor, State news and State holidays

| Tool | Description |
|---|---|
| `find_executive_orders` | Governors' executive orders from [governor.ny.gov](https://www.governor.ny.gov/executiveorders). With `term` (words that must all be there, or a phrase in quotes), `governor`, `from` and `to`: a list, those with the words in their title or summary first, newest first (`limit` default 20, max 50; `offset`). With `number` (such as `65.3`): that order with its full text (`text_offset` for the next part) and its family, 65, 65.1, 65.2 and so on, oldest first. Numbers start over with each governor, so a number two of them used lists both. Of earlier governors, only the orders the Governor's site lists are here, with a title and a PDF link and no text. No answer says an order is in force: only the order's own words can |
| `search_state_news` | The Governor's press releases and statements ([governor.ny.gov](https://www.governor.ny.gov/news)) and the Assembly's posts ([nyassembly.gov/new/](https://nyassembly.gov/new/): the Speaker's press, committees, hearing notices, Grants Action News), newest first: by `term`, `source` (`governor`, `assembly`; both by default), `from`, `to`, `type` (such as `Press Release` or `Committee`) and `language` (`en`, `es`), `limit` default 20, max 50, `offset`; or one item by `url`, with its text. The full text of the Governor's items dated before 2027 is being added in early 2027; one without it has the title and summary only; the Assembly keeps no archive, so its posts start in July 2026. These are each office's own account, and the answer says so. The Senate's website does not let programs read it: with `source: "senate"` the answer says so and links to [its news page](https://www.nysenate.gov/news-and-issues) |
| `get_state_holidays` | State holidays for a `year` (default this one), or whether a `date` is one, from the [Department of Civil Service's calendar](https://www.cs.ny.gov/attendance_leave/), with its footnotes. The calendar is for State employees of the Executive Branch, not for the Legislature, the courts, New York City or schools. A year with no page yet is "not posted", never "no holidays" |

### About this server

| Tool | Description |
|---|---|
| `whats_changed` | What changed in this server, newest first, from [WHATS-CHANGED.md](WHATS-CHANGED.md), which ships with the package: new tools and corrections, with what to re-check if you used an old answer. Optional `since` (`YYYY-MM-DD`), `tag` (`Site`, `Data`, `MCP` or `Correction`) and `limit` (1 to 50) |
| `about_betanyc` | Who built the server (BetaNYC, a project of the Fund for the City of New York), its version and repository, where to report a bug in this server or ask for a new feature, and BetaNYC's links. No parameters |
| `about_data` | Where the data comes from, from [DATA-SOURCES.json](DATA-SOURCES.json), which ships with the package: each source and its publisher, whether it is an official record or made by BetaNYC (the machine transcripts), how current it is on this server, the terms, where to check a record and where to report an error, and BetaNYC's address for questions, lab@beta.nyc. Optional `topic`: `live` (the API), `corpus` (the local copy), `districts` (the State's district shapes), `lobbying` (COELIG's registrations), `nyassembly` (Assembly votes and memos), `assembly-transcripts`, `assembly-site` (its committees, agendas, calendars and hearings), `assembly-captions`, `machine-transcripts`, or a tool name |

These three need no API key and never call the network. Without a key, `about_data` says the live API is not available on this server; without a local copy, it says the same for the copy, and with one it gives the copy's last sync time. BetaNYC is adding them to each of its MCP servers; `src/betanyc-tools.ts` is a copy of the canonical file in BetaNYC's workspace, so never edit the copy.

The same list of sources is published as a [DCAT-US 3.0](https://resources.data.gov/resources/dcat-us3/) data catalog, [data.json](data.json). It is built from `DATA-SOURCES.json` with `python3 scripts/whats_changed.py about-data catalog DATA-SOURCES.json`; never edit it by hand. CI checks that it is current, and that every tool has a source.

---

## Example queries

Once connected to Claude Desktop, you can ask:

- *"Find NYS bills about congestion pricing introduced in the 2025 session"*
- *"Get the vote record for Senate bill S1234 in the 2025 session"*
- *"What committees does the NYS Senate Finance Committee oversee?"*
- *"Show me the text of Section 701 of the Education Law"*
- *"What NYS legislation changed this week?"*
- *"What is the Governor's latest executive order on measles?"*
- *"What did the Governor announce this week?"*
- *"What did the Assembly announce this month?"*
- *"Is July 5, 2027 a State holiday?"*
- *"What does the State Constitution say about clean air and water?"*
- *"Search for bills sponsored by Krueger about climate"*
- *"Which bills did Senator Addabbo co-sponsor in the 2025 session?"*
- *"What has Senator Krueger said on the floor about workers this session?"*
- *"What was said on the floor about S6953 in the 2025 session?"*
- *"Where is the video of the Assembly debate on A11560?"*
- *"Which committees met in the Senate on June 12, 2025, and where is the video?"*

---

## Session years

NYS legislative sessions run in two-year cycles beginning in odd-numbered years. Session **2025** covers 2025–2026, and session **2027** covers 2027–2028, from January 1, 2027. When no session year is specified, tools default to the current session.

"Current" is read from the New York date, never the host's time zone (#197): on a server set to UTC, 10 p.m. on December 31, 2026 in New York is still session 2025. The rule lives in one helper per language, all checked against one fixture of dates ([`test/fixtures/session-clock.json`](test/fixtures/session-clock.json)): [`src/sessionClock.ts`](src/sessionClock.ts) for the server, [`scripts/lib/session-clock.js`](scripts/lib/session-clock.js) for the corpus scripts, and [`pipeline/common/session_clock.py`](pipeline/common/session_clock.py) for the video pipeline. Each also builds one data key for a video record: `session_year` (odd), `event_date` (New York date), `calendar_year`, `chamber` (`senate`, `assembly` or `joint`), `kind` (`floor`, `committee`, `hearing` or `event`), `session_type`, `source_id` (`yt:<id>` or `granicus:<clip>`), `term_year` (1 or 2, and none outside the term) and, for budget hearings, `fiscal_year`. Agendas, calendars and floor transcripts are numbered by calendar year: a 2028 calendar lists 2027 bills.

### New session (January 2027)

On January 1, 2027 the current session becomes 2027 by itself: every tool asked without a year asks for 2027, and `fetch-data.js` adds 2027 to the sessions it fetches. Nothing deletes 2025 rows; they stay as history. A bill number asked for without a year that only the session before has gets a note naming that session (from the local copy); the older bill is never given in its place.

What runs on its own:

- The nightly bill sync picks up 2027 bills as the Legislature introduces them.
- The weekly members and committees refresh in the corpus workflow (`.github/workflows/corpus-build.yml`), `fetch-data.js --types=members,committees --start-year=current`, fetches 2027 from January 1: `current` is the session current on the day it runs.
- From January 1 to February 15, 2027 the corpus workflow runs that refresh daily as well: two extra schedule lines, `cron: "17 11 1-31 1 *"` and `cron: "17 11 1-15 2 *"` (UTC), start a `weekly` build each day. Like the daily build, they run only when `CORPUS_AUTO_PUBLISH` is `true`. The freshness check holds members and committees to 2 days in the same window.

What does not happen on its own:

- **The 2027 roster arrives when the API publishes it, and the docs do not say when.** On 2026-12-12 the API had one 2027 Assembly member (Frank Jereis, AD-90) and a 2027 entry for Senator Kawas. Until the roster is in the copy, a member tool asked without a year finds no 2027 members and says to try 2025; with an API key it asks the API.
- **Remove the two seating-window schedule lines after February 15, 2027** (#93): `cron: "17 11 1-31 1 *"` and `cron: "17 11 1-15 2 *"` in `.github/workflows/corpus-build.yml`, with the comment above them. Left in, they run again in January 2028, when no new Legislature is seated. Remove the step "Older Governor's news, 500 pages a day" and the `older_news` input with them, and add `older-news` to both `PARTS` lines of the step before it: the daily build then gets what is left, and the text of older items the Governor's office changes (#300). Without the workflow, run `node scripts/fetch-data.js --types=members,committees --start-year=current` by hand each morning in that window.

What a person reviews:

- Who is current. In the copy, "current" is the API's `incumbent` flag at the last fetch, for the current session only. A 2025 member who did not return has no 2027 row; their 2025 rows keep the last values seen in 2026. When the person-reviewed roster (#91) exists, a reviewer sets `served_until` on the 2025 rows that end and `served_from` on the new 2027 rows, checked against nyassembly.gov and nysenate.gov.
- Seats that changed hands mid-session. Two members for one seat in one session is how the API shows it; it gives no dates.

---

## Senate and Assembly rules archive

[`rules/`](rules/README.md) keeps the governing rules of the Senate and the Assembly, current and
past, as published, with provenance for every file (`source.json`). The 2025-26 rules of both
houses are also in Markdown (`rules/senate/2025-2026/rules.md`,
`rules/assembly/2025-2026/rules.md`) so they can be compared with the 2027-28 rules. The tools do
not read this folder yet, and it is not in the npm package.

---

## Data disclaimer

Results are sourced from the NYS Open Legislation API, maintained by the New York State Senate. Bill text, status, vote records, and law content reflect official legislative data but may be subject to correction or amendment. Verify critical information at [legislation.nysenate.gov](https://legislation.nysenate.gov).

A data answer comes in two text blocks. The first is the data as JSON and nothing else, so a program can parse it as it is. The second is the source lines, for people. When a bill asked for with no `session_year` is not found in the current session and the session before has one with its number, one more block says so. A notice from BetaNYC, when there is one, is the last block. An error is plain sentences, marked `isError`, not JSON. (`whats_changed`, `about_betanyc` and `about_data` keep their own format.)

The source lines are always the same few: for a list, which results it shows, of how many when the API says, and the `offset` for the next page; then, where the record has a public page, `Link to this record:` with that page; then a source line saying what BetaNYC did to the data, how current the data is, and the official record: the Open Legislation API of the New York State Senate, with a link to [legislation.nysenate.gov](https://legislation.nysenate.gov/); then the caveat above. The source line names only what BetaNYC did to that answer; `about_data` has the full list. A live law section reads "BetaNYC modified this data: passed on as the Senate's Open Legislation API returns it; BetaNYC added links to nysenate.gov and notes under betanyc, which change no value. … Fetched from the source for this answer at 2026-11-18 13:05 EST (New York time). Official record: …". An answer from the local copy says it is a copy BetaNYC saved and indexed, and a list or search says its order is BetaNYC's own. The `\n` markers in a law section's text are the Senate's own, passed on as sent. A list from the local copy also says its order is the copy's own (for example, bills newest published first), so its page 1 may not be the Senate's page 1. Local `search_bills` results carry BetaNYC's match score as `betanyc.search_score`, never under the Senate's `rank`. Local `search_members` keeps the Senate's own fields; it fills a missing `chamber` or `fullName` only when the Senate's record lacks it, and names what it filled in `betanyc.filled`. `offset` counts from 0 (the number of results to skip) in every tool, live or local. Each list tool has a default `limit` and a maximum, stated in the description of its `limit` parameter (for example "Max results (default 100, max 200)"). A larger whole-number `limit` is lowered to the maximum, and the paging line says so ("limit lowered to 200, the most this tool returns"). A `limit` under 1, a negative `offset`, or a number that is not whole is refused with a short message saying what is allowed. A short list from the local copy says it is "all the local copy has", since the copy may lack records the Senate has.

**How big is an answer?** At most 25,000 bytes of text (#76), about 7,000 to 8,000 tokens: Claude Code warns above 10,000 tokens for one tool answer, and a chat client may refuse a large one outright. To fit, `list_bills` and `search_bills` rows are bill summaries (identity, sponsor, summary, current status; `get_bill` has the rest); `get_bill` leaves out the text unless `full_text` is true, gives the active version's memo only, and gives the count for each vote code (`get_bill_votes` lists each member, by `memberId`, `shortName`, `fullName` and `districtCode`); bill text, transcripts and law sections come in parts, with `betanyc.text_page` giving `next_text_offset` to pass as `text_offset`; `get_law_tree` shows as many levels as fit, with slim documents when the full ones do not, and `betanyc.documents_not_shown` on a document with more inside. An answer over the budget is first sent as JSON without indentation; a list then keeps the results that fit and says the next `offset`. `get_agenda` and `get_calendar` give a record that does not fit as bill summaries, with each member in an attendance list or vote by `memberId`, `shortName`, `fullName` and `districtCode` (`betanyc.slim`); if that is still too big, each list of bills or votes keeps the items that fit, and `betanyc.cut.lists` names each cut list with its `rest`: the call, with the record's own `year` and `agenda_no` or `calendar_no` and the `committee` or `section` and `offset`, that gives the rest. An agenda too big even then shows every committee with its lists left out, and `betanyc.cut.committees` names them all; the backstop below never cuts a note like this again. Anything else still over keeps its JSON whole: each list keeps its first items (then, only if needed, each long text is shortened), and `betanyc.cut` says from how many bytes, which lists lost items (shown of total) and how to ask for less. Each answer's `betanyc` notes say what was left out.

**How current is it?** A live answer gives the time it was fetched, in New York time. An answer from the local copy gives the date of that kind of data:

- **Bills, agendas, calendars, laws, floor transcripts and hearing transcripts:** the nightly sync (`scripts/sync.js`) keeps these current from the API's update lists, so the answer gives the end of the last sync that brought that type up to date (`fresh_at_<type>`), or its last download if that is later. On a copy synced before 4.0.0, bills, agendas and calendars give the last sync time.
- **Members and committees:** the API has no update list for these. They change in the copy only when `scripts/fetch-data.js` downloads them again, so the answer gives the time that download started (`fetched_at_<type>`), and says the sync does not update them.
- A copy downloaded before a type's date was recorded has none: the answer then says the date is not recorded and that the data comes from the last full download. It never shows another type's date and never guesses one: not in a data answer, and not in `about_data`, whose "How current on this server" for the local copy names the corpus release it came from (when it came from one), the last sync, and each type's own date, or "not recorded".

---

## Tests

Two suites, split so that network access is a deliberate choice rather than a side effect of your environment.

```bash
npm test        # offline, always — safe to run reflexively
npm run test:live   # real calls to the NYS Open Legislation API; needs a key
```

`npm test` covers everything under `test/`. It never touches the network, **regardless of whether `NYS_LEGISLATION_API_KEY` is set** — that is enforced by a directory boundary (`test/live/` is outside the default glob) and guarded by `test/offline-by-default.test.js`.

`npm run test:live` runs the tests in `test/live/`: one read-only GET per searchable type, and the contract suite (`test/live/contract.test.js`, about 45 calls, one per second), which checks that the API still returns the shapes this code reads and says how much data the newest session has. Run it before a session opens or a release ships. Without a key it fails with setup instructions rather than skipping, because reaching it means you asked for it.

Offline tests use real API answers recorded in `test/fixtures/live/` (by `node test/live/record-fixtures.js plan.json`, which never saves the key) and served by `test/helpers/fixtures.js`. `npm run mutate` runs mutation testing with Stryker (`stryker.config.json`; about 20 minutes; report in `reports/mutation/`). The 2026 hardening pass, with its coverage matrix and scores, is in [docs/testing/2026-12-hardening-report.md](docs/testing/2026-12-hardening-report.md).

`npm run eval` runs the evaluation set in `eval/questions.json`: 12 questions a person would ask (who sponsored a bill, how a member voted, the second page of a listing, which link to cite for a law article), each with a known answer, written before scoring. It runs offline: each answer comes from a fixture copied from the example responses in the API's own documentation, so it checks that each tool sends the documented request path and parameters, passes through the fields the question asks about (a sponsor, a status, a vote) from the fixture, and ends with the right paging line and source line, and that bad requests fail with the right error. It does not check a fact against the live service, and it does not test a model's choice of tool. Results go to `eval/runs/`. `npm test` runs the same set (`test/eval.test.js`), and `test/stdout.test.js` checks that the server writes only protocol messages to stdout.

`npm run rehearse` is the local release rehearsal (#191): offline, inside a new scratch folder, it imports generated data into an explicit scratch database (twice, to show a repeat import changes nothing), packages it with `build-release.js`, installs it with `pull-corpus.sh --from-dir`, starts the built server over stdio with `NYS_CORPUS_DB` pointing at it, and asks all five of `search_bills`, `get_bill`, `find_video_by_date`, `find_bill_video` (with no session, so the default is tested) and `about_data`, plus the server's reported version, on a frozen clock on December 31 and January 1 of 2027, 2028 and 2029, under `TZ=UTC` and `TZ=America/New_York`. A repeat import an hour later must leave every row and the sync watermark as they were. Three bills share the number S11 (the recorded 2025 bill and synthetic 2027 and 2029 bills, each with its own actions; the 2027 one has an action in 2028). It then offers two corrupt generations (a bad checksum; a damaged database with good checksums), which must be refused for that reason while a server started earlier keeps answering with the first, and finally installs a good second generation with a record only it has, reads it back by `build_id`, and rolls back with the runbook's command (a missing file, the link itself or a folder is refused). Machine transcripts (#199) are imported from `test/fixtures/machine-transcripts/` into the same scratch database (twice: the second changes nothing) and asked for the Senate floor day, the Assembly clip and the joint budget hearing from both chambers, checking the "machine transcript" label and the timed links; a corrupt export generation is refused with nothing written while the running server keeps answering, and generation B's one extra machine transcript is read back and gone after the rollback. It runs one server version, so it rehearses a data rollback, not a code rollback. The bills are list summaries, as the bill list gives them, so the link from a bill to the calendars and agendas that list it is not rehearsed here; the shared clock fixture checks that a 2028 calendar or agenda belongs to session 2027. In every child, `fetch`, `http`/`https` requests and `net`/`tls` connections are refused and counted, and `curl` and `wget` on its PATH are stubs that do the same. `npm test` runs a quick form of it (`test/rehearse-local-mcp.test.js`; needs `zstd`).

`npm run rehearse:rollover` (#198) runs both rehearsals around the Legislature rollover: the video pipeline's night job (`pipeline/audio/rehearse_rollover.py`) on frozen clocks half an hour either side of New York midnight on Dec 31 / Jan 1 of 2027, 2028 and 2029 and on the first session day's night and morning, under `TZ=UTC` and `TZ=America/New_York`, with each term's first session day captured, exported, imported and answered as a machine transcript of the right session year and a second, quiet run that changes nothing; then `pipeline/audio/rehearse.py` under each zone and the full MCP rehearsal above. It needs `python3`, a built `dist/` and `zstd`; it is not part of `npm test` (the Python tests run with `python3 -m unittest discover -s pipeline/audio -p 'test_*.py'` and `-s pipeline/common`).

This split exists because the previous arrangement gated the live test on the API key being present, which meant a machine configured to *run* this server also made live requests on a plain `npm test`. Having a key is not the same as intending to use it.

---

## Releases

Releases are automated by [`.github/workflows/release.yml`](.github/workflows/release.yml):

1. Bump `version` in `package.json`, `package-lock.json` and `server.json` (both `version` fields) in a PR, with a `CHANGELOG.md` entry headed `## [X.Y.Z] - Unreleased`. For a release that changes what the server returns or which tools it has, add a [WHATS-CHANGED.md](WHATS-CHANGED.md) entry headed `## Unreleased: Title`, tagged MCP, whose MCP version line links to `CHANGELOG.md` with no anchor. CI's What's changed check fails a version bump without one; a metadata-only release instead carries a `No-whats-changed: <reason>` line in a commit message. Merge to main.
2. On release day, one commit on `main`, with the New York date (`TZ=America/New_York date +%F`):
   - `## Unreleased: Title` becomes `## YYYY-MM-DD: Title` in WHATS-CHANGED.md. The title must stay the same; the check rejects a changed one.
   - `## [X.Y.Z] - Unreleased` becomes `## [X.Y.Z] - YYYY-MM-DD` in CHANGELOG.md.
   - The entry's MCP version link gains the new CHANGELOG.md anchor. Compute it, never type it: `python3 -c "import sys; sys.path.insert(0, 'scripts'); import whats_changed as w; print(w.github_slug('[X.Y.Z] - YYYY-MM-DD'))"` (for `[2.6.0] - 2026-11-13` it prints `260---2026-11-13`).
   - Check: `python3 scripts/whats_changed.py check WHATS-CHANGED.md --release` must pass. It is the same gate the workflow runs before `npm publish`.
3. Tag that commit `v<version>` (e.g. `git tag v2.6.0 && git push origin v2.6.0`).
4. The workflow runs the test suite, verifies the tag matches `package.json`, checks that no WHATS-CHANGED.md entry is left Unreleased, publishes to npm with provenance, and creates a GitHub Release with generated notes.
5. A successful Release triggers [`.github/workflows/publish-mcp.yml`](.github/workflows/publish-mcp.yml), which lists that version in the [official MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.BetaNYC/nys-openlegislation-mcp` (from `server.json`; keep its versions in step with `package.json`).

See [CHANGELOG.md](CHANGELOG.md) for version history. Publishing requires the `NPM_TOKEN` org secret (an npm token with publish rights to the `@betanyc` scope).

---

## About BetaNYC

This project is built and maintained by [BetaNYC](https://beta.nyc), New York's
civic technology and open-data community. We work to improve lives in New York
through civic design, technology, data, and public-interest technology.

**Come do civic tech with us.** We run public events, meetups, and hands-on
data classes throughout the year — including [NYC School of Data](https://www.schoolofdata.nyc/)
and [CityCamp NYC](https://citycamp.nyc), and we host frequent civic-tech gatherings. See what's coming up on our
[events calendar](https://www.beta.nyc/events/).

**Sustain this work.** These MCP servers are free and open source. To help keep this work going and find BetaNYC's
tools, please consider [donating and becoming a Beta
Builder](https://beta.nyc/donate).

## Building on this? Tell us!

If you build something with this project, we'd love to hear about it. We can help other New Yorkers find it. BetaNYC publishes a weekly newsletter,
*This Week in NYC's Civic Technology and Open Data*.

- **[Subscribe to the newsletter](https://beta.nyc/newsletter)** to keep up with
  NYC civic tech, open data, and public-interest technology.
- **Built something, or found a story worth sharing?** [Submit a link for the
  newsletter](https://www.beta.nyc/newsletter-inbox/) and we'll consider it for
  an upcoming issue.

## Related BetaNYC MCP servers

BetaNYC maintains a suite of open-source MCP servers for NYC and NYS civic data.
See the full directory, with install details for each, at
**[beta.nyc/ai-tools](https://beta.nyc/ai-tools)**.

This server pairs directly with:

- **[nyc-council-mcp](https://github.com/BetaNYC/nyc-council-mcp)**: compare New York State legislation with its New York City legislative counterpart.

---

## Support our work

Freedom isn't free. [Support BetaNYC](https://beta.nyc/donate/).

## License

MIT © [BetaNYC](https://beta.nyc)
