#!/usr/bin/env node
/**
 * scripts/fetch-data.js
 *
 * Initial bulk fetch for the nys-openlegislation-mcp local corpus.
 * Run once (or to rebuild from scratch).
 *
 * Usage:
 *   NYS_LEGISLATION_API_KEY=your-key node scripts/fetch-data.js [options]
 *
 * Options:
 *   --start-year=YYYY          First session year to fetch (default: 2009); "current" means the
 *                              session current today (for the weekly members refresh)
 *   --include-law-text         Fetch and store full law section text (~+1.2 GB)
 *   --include-transcript-text  Fetch and store full transcript text (~+600 MB)
 *   --delay-ms=N               Extra pause after each API page in ms (default: 150). Requests
 *                              are also paced by scripts/lib/api-client.js: one at a time, at
 *                              least NYS_API_MIN_INTERVAL_MS apart (default 500)
 *   --types=bills,laws,...     Comma-separated list of types to fetch
 *                              (default: bills,laws,members,committees,agendas,calendars,transcripts)
 *
 * List downloads save each item as the list endpoint gives it: a summary (detail_level
 * 'summary'). Committees are the exception: their list takes full=true, so each Senate
 * committee is saved whole, with its members, plus every version from its /history (#72). A
 * cheap weekly refresh of the current session's committees:
 *   node scripts/fetch-data.js --types=committees --start-year=2025
 *
 * Detail backfill (#73): upgrade one session's summary rows to full records, one call per item.
 *   node scripts/fetch-data.js --detail --session=YYYY [--types=bills,agendas,calendars]
 *   --detail                   Fetch each summary row of the session on its own and save it whole
 *                              (detail_level 'full'). Nothing else is downloaded. Resumable: rows
 *                              already full are skipped, and each row is saved as it arrives, so a
 *                              stopped run loses nothing. Bills: about 25,000 calls a session.
 *   --no-text                  Bills only: fetch each bill with view=no_fulltext (bills.html: "Identical
 *                              to the default response except the full text will be omitted"), to keep
 *                              the copy smaller. The default matches scripts/sync.js, which saves the
 *                              default view, text included.
 *   --session=YYYY             The session (an even year means the session it falls in). Agendas
 *                              and calendars cover both of its calendar years.
 *   Requests are paced by scripts/lib/api-client.js only (NYS_API_MIN_INTERVAL_MS, default 500
 *   ms); --delay-ms adds a pause after each item only when given. Exits non-zero if any item
 *   failed, and stops early after 10 failures in a row.
 */

import { mkdirSync, existsSync } from "fs";
import { START_OFFSET, nextOffset, isLastPage, basePrintNo } from "./lib/api-helpers.js";
import { flattenLawTree } from "./lib/law-tree.js";
import { backfillMemberFullNames, ensureMemberSchema, sessionAt, writeMemberRecords } from "./lib/members.js";
import { calendarYearsThrough, nyCalendarYear, sessionYearOf, sessionYearsThrough } from "./lib/session-clock.js";
import { initialWatermark, nyStamp, rangeEnd } from "./lib/ny-time.js";
import { createApiClient } from "./lib/api-client.js";
import { ensureDetailLevel } from "./lib/detail-level.js";
import { SCHEMA_VERSION } from "./lib/corpus-schema.js";
import { ensureAssemblyTables } from "./lib/assembly-store.js";
import { ensureAssemblyTranscriptTables } from "./assembly/store-transcripts.js";
import { ensureAssemblySchema } from "./lib/assembly-site-store.js";
import { ensureMachineTranscriptTables } from "./lib/machine-transcripts.js";
import { ensureAssemblyCaptionTables } from "./lib/assembly-captions.js";

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  console.error(
    "Error: better-sqlite3 is not installed or failed to build on this machine.\n" +
      "The corpus scripts require it: npm install better-sqlite3"
  );
  process.exit(1);
}
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", "data");
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(DATA_DIR, "corpus.db");

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const getArg = (prefix) => args.find((a) => a.startsWith(prefix))?.split("=")[1];

// --start-year=current: the session current when the script runs, so a scheduled weekly refresh
// (`--types=members --start-year=current`) moves to the new session on January 1 by itself (#93).
const START_ARG = getArg("--start-year=") ?? "2009";
const START_YEAR = START_ARG === "current" ? sessionAt(new Date()) : parseInt(START_ARG);
if (!Number.isInteger(START_YEAR)) {
  console.error(`Error: --start-year must be a year, such as 2025, or "current" (got "${START_ARG}").`);
  process.exit(1);
}
const INCLUDE_LAW_TEXT = args.includes("--include-law-text");
const INCLUDE_TRANSCRIPT_TEXT = args.includes("--include-transcript-text");
const DELAY_MS = parseInt(getArg("--delay-ms=") ?? "150");
const DELAY_GIVEN = getArg("--delay-ms=") !== undefined;
const ALL_TYPES = ["bills", "laws", "members", "committees", "agendas", "calendars", "transcripts"];
const TYPES_GIVEN = getArg("--types=")?.split(",");
const DETAIL = args.includes("--detail");
const DETAIL_TYPES = ["bills", "agendas", "calendars"];
const TYPES = new Set(TYPES_GIVEN ?? (DETAIL ? DETAIL_TYPES : ALL_TYPES));
const SESSION_ARG = getArg("--session=");
const NO_TEXT = args.includes("--no-text");

// --detail and --session go together, and --detail covers only the types with a list summary.
let DETAIL_SESSION = null;
if (NO_TEXT && !DETAIL) {
  console.error("Error: --no-text works only with --detail (node scripts/fetch-data.js --detail --session=YYYY --types=bills --no-text).");
  process.exit(2);
}
if (DETAIL || SESSION_ARG !== undefined) {
  if (!DETAIL) {
    console.error("Error: --session works only with --detail (node scripts/fetch-data.js --detail --session=YYYY).");
    process.exit(2);
  }
  if (!/^\d{4}$/.test(SESSION_ARG ?? "")) {
    console.error("Error: --detail needs --session=YYYY, such as --session=2025.");
    process.exit(2);
  }
  const y = Number(SESSION_ARG);
  DETAIL_SESSION = sessionYearOf(y); // an even year means the session it falls in
  const other = [...TYPES].filter((t) => !DETAIL_TYPES.includes(t));
  if (other.length) {
    console.error(`Error: --detail covers ${DETAIL_TYPES.join(", ")} only, not ${other.join(", ")}.`);
    process.exit(2);
  }
}

const API_KEY = process.env.NYS_LEGISLATION_API_KEY;
if (!API_KEY) {
  console.error("Error: NYS_LEGISLATION_API_KEY environment variable is not set.");
  process.exit(1);
}

// ─── DB setup ─────────────────────────────────────────────────────────────────

// The database's own folder: with NYS_CORPUS_DB set, nothing is created in this checkout's data/.
if (!existsSync(dirname(DB_PATH))) mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.pragma("cache_size = -64000"); // 64 MB cache

db.exec(`
  CREATE TABLE IF NOT EXISTS bills (
    session_year   INTEGER NOT NULL,
    print_no       TEXT NOT NULL,
    base_print_no  TEXT NOT NULL,
    title          TEXT,
    summary        TEXT,
    sponsor_name   TEXT,
    status_desc    TEXT,
    committee      TEXT,
    published_date TEXT,
    last_updated   TEXT,
    active_version TEXT,
    raw_json       TEXT,
    PRIMARY KEY (session_year, print_no)
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS bills_fts USING fts5(
    title, summary, sponsor_name,
    content='bills',
    content_rowid='rowid',
    tokenize='porter ascii'
  );

  CREATE TABLE IF NOT EXISTS law_trees (
    law_id    TEXT PRIMARY KEY,
    name      TEXT,
    law_type  TEXT,
    raw_json  TEXT,
    tree_json TEXT
  );

  CREATE TABLE IF NOT EXISTS law_sections (
    law_id      TEXT NOT NULL,
    location_id TEXT NOT NULL,
    title       TEXT,
    doc_type    TEXT,
    has_text    INTEGER DEFAULT 0,
    raw_json    TEXT,
    repealed_date TEXT,
    PRIMARY KEY (law_id, location_id)
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS law_sections_fts USING fts5(
    title, text,
    content='law_sections',
    content_rowid='rowid',
    tokenize='porter ascii'
  );

  CREATE TABLE IF NOT EXISTS members (
    member_id    INTEGER NOT NULL,
    session_year INTEGER NOT NULL,
    chamber      TEXT NOT NULL,
    short_name   TEXT,
    district     INTEGER,
    raw_json     TEXT,
    full_name    TEXT,
    PRIMARY KEY (member_id, session_year, chamber)
  );

  CREATE TABLE IF NOT EXISTS committees (
    session_year INTEGER NOT NULL,
    chamber      TEXT NOT NULL,
    name         TEXT NOT NULL,
    raw_json     TEXT,
    PRIMARY KEY (session_year, chamber, name)
  );

  -- Every version of a Senate committee: one row per set of members, from
  -- /committees/{session}/senate/{name}/history?full=true (committees.html). reformed is NULL for
  -- the current version. The committees table holds the current version only.
  CREATE TABLE IF NOT EXISTS committee_versions (
    session_year   INTEGER NOT NULL,
    chamber        TEXT NOT NULL,
    name           TEXT NOT NULL,
    reference_date TEXT NOT NULL,
    reformed       TEXT,
    raw_json       TEXT,
    PRIMARY KEY (session_year, chamber, name, reference_date)
  );

  CREATE TABLE IF NOT EXISTS agendas (
    year       INTEGER NOT NULL,
    agenda_no  INTEGER NOT NULL,
    week_of    TEXT,
    raw_json   TEXT,
    PRIMARY KEY (year, agenda_no)
  );

  CREATE TABLE IF NOT EXISTS calendars (
    year        INTEGER NOT NULL,
    calendar_no INTEGER NOT NULL,
    cal_date    TEXT,
    raw_json    TEXT,
    PRIMARY KEY (year, calendar_no)
  );

  CREATE TABLE IF NOT EXISTS floor_transcripts (
    date_time  TEXT PRIMARY KEY,
    year       INTEGER,
    has_text   INTEGER DEFAULT 0,
    raw_json   TEXT
  );

  CREATE TABLE IF NOT EXISTS hearing_transcripts (
    filename   TEXT PRIMARY KEY,
    year       INTEGER,
    has_text   INTEGER DEFAULT 0,
    raw_json   TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);

// Ensure schema additions exist on corpora created before these columns (idempotent).
function ensureColumn(table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
ensureColumn("bills", "active_version", "TEXT");
ensureColumn("law_trees", "tree_json", "TEXT");
ensureColumn("law_sections", "repealed_date", "TEXT"); // set by sync.js from /laws/repealed
// detail_level on bills, agendas and calendars (#73), filled once for older rows from their shape.
{
  const { inferred, skipped } = ensureDetailLevel(db);
  if (!skipped && Object.values(inferred).some((n) => n > 0)) {
    console.log(`  detail_level set from each record's shape: ${Object.entries(inferred).map(([t, n]) => `${t} ${n}`).join(", ")}`);
  }
}
ensureAssemblyTables(db); // schema 3: filled by scripts/fetch-assembly-bills.js
ensureAssemblyTranscriptTables(db); // schema 3: filled by scripts/fetch-assembly-transcripts.js (#97)
ensureAssemblySchema(db); // schema 3: the nyassembly.gov tables, filled by fetch-assembly-site.js
ensureMachineTranscriptTables(db); // schema 4: machine transcripts, filled only by import-machine-transcripts.js (#199)
ensureAssemblyCaptionTables(db); // schema 5: the Assembly's video captions and index, filled only by import-assembly-captions.js (#183)

// ─── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every request goes through the shared client (#87): one at a time, paced, 429/503 retried,
// the key kept out of every message. It throws ApiError, as apiFetch always threw on a non-2xx
// answer or a body with success: false.
const api = createApiClient({ apiKey: API_KEY });

async function apiFetch(path, params = {}) {
  const data = await api.get(path, params);
  // Surface top-level `total` alongside result so fetchAllPages can paginate correctly.
  // result.size is the current page size, not the total count.
  return { result: data.result, total: data.total ?? null };
}

async function fetchAllPages(path, params = {}, label = path) {
  const items = [];
  let offset = START_OFFSET; // API offsets are 1-based (offsetStart): starting from 0 fetched the first page's last row again
  const limit = 1000;
  while (true) {
    const { result, total } = await apiFetch(path, { ...params, limit, offset });
    const page = Array.isArray(result) ? result : (result.items ?? []);
    items.push(...page);
    process.stdout.write(`\r  ${label}: ${items.length}${total ? `/${total}` : ""} fetched…`);
    if (isLastPage(page.length, limit, items.length, total)) break;
    offset = nextOffset(offset, page.length);
    await sleep(DELAY_MS);
  }
  console.log(`\r  ${label}: ${items.length} fetched ✓`);
  return items;
}

// Both read the New York date, never the host's zone (#197 M2). Session ids are odd: an even
// --start-year (2026) is normalized to its session (2025) for the session loop only, so 2027 is
// not skipped (M1); the calendar-year types (agendas, calendars, transcripts) still start at 2026.
function sessionYears() {
  return sessionYearsThrough(START_YEAR, new Date());
}

function calendarYears() {
  return calendarYearsThrough(START_YEAR, new Date());
}

// ─── FTS triggers (keep index in sync on upsert) ─────────────────────────────

db.exec(`
  CREATE TRIGGER IF NOT EXISTS bills_fts_insert AFTER INSERT ON bills BEGIN
    INSERT INTO bills_fts(rowid, title, summary, sponsor_name)
    VALUES (new.rowid, new.title, new.summary, new.sponsor_name);
  END;
  CREATE TRIGGER IF NOT EXISTS bills_fts_delete AFTER DELETE ON bills BEGIN
    INSERT INTO bills_fts(bills_fts, rowid, title, summary, sponsor_name)
    VALUES ('delete', old.rowid, old.title, old.summary, old.sponsor_name);
  END;
  CREATE TRIGGER IF NOT EXISTS bills_fts_update AFTER UPDATE ON bills BEGIN
    INSERT INTO bills_fts(bills_fts, rowid, title, summary, sponsor_name)
    VALUES ('delete', old.rowid, old.title, old.summary, old.sponsor_name);
    INSERT INTO bills_fts(rowid, title, summary, sponsor_name)
    VALUES (new.rowid, new.title, new.summary, new.sponsor_name);
  END;
`);

// ─── Upsert helpers ───────────────────────────────────────────────────────────

// A list download writes detail_level 'summary' over whatever the row held, a full record
// included: the list is the newer copy, and a row must never claim more detail than it has.
// `--detail` (or the daily sync) makes it full again.
const upsertBill = db.prepare(`
  INSERT INTO bills (session_year, print_no, base_print_no, title, summary, sponsor_name, status_desc, committee, published_date, last_updated, active_version, raw_json, detail_level)
  VALUES (@session_year, @print_no, @base_print_no, @title, @summary, @sponsor_name, @status_desc, @committee, @published_date, @last_updated, @active_version, @raw_json, @detail_level)
  ON CONFLICT(session_year, print_no) DO UPDATE SET
    title=excluded.title, summary=excluded.summary, sponsor_name=excluded.sponsor_name,
    status_desc=excluded.status_desc, committee=excluded.committee,
    last_updated=excluded.last_updated, active_version=excluded.active_version,
    raw_json=excluded.raw_json, detail_level=excluded.detail_level
`);

const upsertLawTree = db.prepare(`
  INSERT INTO law_trees (law_id, name, law_type, raw_json)
  VALUES (@law_id, @name, @law_type, @raw_json)
  ON CONFLICT(law_id) DO UPDATE SET name=excluded.name, raw_json=excluded.raw_json
`);

const setLawTreeJson = db.prepare(`
  UPDATE law_trees SET tree_json=@tree_json WHERE law_id=@law_id
`);

const upsertLawSection = db.prepare(`
  INSERT INTO law_sections (law_id, location_id, title, doc_type, has_text, raw_json)
  VALUES (@law_id, @location_id, @title, @doc_type, @has_text, @raw_json)
  ON CONFLICT(law_id, location_id) DO UPDATE SET
    title=excluded.title, has_text=excluded.has_text, raw_json=excluded.raw_json
`);

// Older corpora predate members.full_name (issue #17), detail_level and member_sessions (#81).
// Members are written by writeMemberRecords (scripts/lib/members.js).
ensureMemberSchema(db);

const upsertCommittee = db.prepare(`
  INSERT INTO committees (session_year, chamber, name, raw_json)
  VALUES (@session_year, @chamber, @name, @raw_json)
  ON CONFLICT(session_year, chamber, name) DO UPDATE SET raw_json=excluded.raw_json
`);

const upsertCommitteeVersion = db.prepare(`
  INSERT INTO committee_versions (session_year, chamber, name, reference_date, reformed, raw_json)
  VALUES (@session_year, @chamber, @name, @reference_date, @reformed, @raw_json)
  ON CONFLICT(session_year, chamber, name, reference_date) DO UPDATE SET
    reformed=excluded.reformed, raw_json=excluded.raw_json
`);

const upsertAgenda = db.prepare(`
  INSERT INTO agendas (year, agenda_no, week_of, raw_json, detail_level)
  VALUES (@year, @agenda_no, @week_of, @raw_json, @detail_level)
  ON CONFLICT(year, agenda_no) DO UPDATE SET week_of=excluded.week_of, raw_json=excluded.raw_json,
    detail_level=excluded.detail_level
`);

const upsertCalendar = db.prepare(`
  INSERT INTO calendars (year, calendar_no, cal_date, raw_json, detail_level)
  VALUES (@year, @calendar_no, @cal_date, @raw_json, @detail_level)
  ON CONFLICT(year, calendar_no) DO UPDATE SET cal_date=excluded.cal_date, raw_json=excluded.raw_json,
    detail_level=excluded.detail_level
`);

const upsertFloorTranscript = db.prepare(`
  INSERT INTO floor_transcripts (date_time, year, has_text, raw_json)
  VALUES (@date_time, @year, @has_text, @raw_json)
  ON CONFLICT(date_time) DO UPDATE SET has_text=excluded.has_text, raw_json=excluded.raw_json
`);

const upsertHearingTranscript = db.prepare(`
  INSERT INTO hearing_transcripts (filename, year, has_text, raw_json)
  VALUES (@filename, @year, @has_text, @raw_json)
  ON CONFLICT(filename) DO UPDATE SET has_text=excluded.has_text, raw_json=excluded.raw_json
`);

const setSyncState = db.prepare(`
  INSERT INTO sync_state (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value
`);

// ─── Fetchers ─────────────────────────────────────────────────────────────────

/** A bills row from a bill record: a list item ('summary') or the whole bill ('full'). */
function billRow(b, detailLevel) {
  return {
    session_year: b.session,
    // Key rows by the BASE print number so amendment updates (S1234A)
    // land on the same row later synced by sync.js.
    print_no: basePrintNo(b.basePrintNo ?? b.printNo),
    base_print_no: b.basePrintNo,
    active_version: b.activeVersion ?? null,
    title: b.title ?? null,
    summary: b.summary ?? null,
    sponsor_name: b.sponsor?.member?.fullName ?? null,
    status_desc: b.status?.statusDesc ?? null,
    committee: b.status?.committeeName ?? null,
    published_date: b.publishedDateTime ?? null,
    last_updated: b.amendedDate ?? null,
    raw_json: JSON.stringify(b),
    detail_level: detailLevel,
  };
}

async function fetchBills() {
  console.log("\n📋 Fetching bills…");
  const insertMany = db.transaction((bills) => {
    for (const b of bills) upsertBill.run(billRow(b, "summary"));
  });

  for (const year of withNextSessionInEvenYear(sessionYears())) {
    const bills = await fetchAllPages(`/bills/${year}`, {}, `bills/${year}`);
    insertMany(bills);
    await sleep(DELAY_MS);
  }
}

// Items the current type's download could not fetch (fetchType). fetchLaws, fetchTranscripts,
// fetchAgendas and fetchCalendars carry on past a failed item so one bad law or year does not
// stop the rest; they count it here, and a type with any failure gets no download date.
let failedItems = 0;

// A year with nothing in it is not a failure. The API answers an empty year with HTTP 200 and an
// empty list (recorded 2026-12-09: /agendas/2027 and /calendars/2027, responseType "empty list"),
// which needs no special case. A 404 ("not found") is also read as an empty year, as #54 asks;
// every other failure, a 400 included, counts as a failed item (#54).
function yearFailed(label, e) {
  if (e?.status === 404) {
    console.warn(`\n  · ${label}: the API has nothing for this year (HTTP 404)`);
    return;
  }
  failedItems++;
  console.warn(`\n  ⚠ ${label}: ${e?.message ?? e}`);
}

async function fetchLaws() {
  console.log("\n📜 Fetching laws…");
  const { result: lawList } = await apiFetch("/laws", { limit: 500 });
  const laws = lawList.items ?? [];
  console.log(`  Found ${laws.length} law bodies`);

  for (const law of laws) {
    upsertLawTree.run({
      law_id: law.lawId,
      name: law.name,
      law_type: law.lawType,
      raw_json: JSON.stringify(law),
    });

    // Fetch tree structure (no full text here)
    try {
      const { result: tree } = await apiFetch(`/laws/${law.lawId}`);
      // Store the actual document tree — raw_json only holds the law LIST
      // item, which is not a tree; serving it from the corpus returned a stub.
      setLawTreeJson.run({ law_id: law.lawId, tree_json: JSON.stringify(tree) });
      // Extract sections from the tree and store metadata
      const sections = flattenLawTree(tree.documents, law.lawId);
      const insertSections = db.transaction((secs) => {
        for (const sec of secs) {
          upsertLawSection.run({
            law_id: law.lawId,
            location_id: sec.locationId,
            title: sec.title ?? null,
            doc_type: sec.docType ?? null,
            has_text: 0,
            raw_json: JSON.stringify(sec),
          });
        }
      });
      insertSections(sections);

      if (INCLUDE_LAW_TEXT) {
        // Fetch full text for each section
        for (const sec of sections) {
          if (sec.docType !== "SECTION") continue;
          try {
            const { result: fullSec } = await apiFetch(`/laws/${law.lawId}/${sec.locationId}`);
            upsertLawSection.run({
              law_id: law.lawId,
              location_id: sec.locationId,
              title: fullSec.title ?? sec.title ?? null,
              doc_type: fullSec.docType ?? sec.docType ?? null,
              has_text: 1,
              raw_json: JSON.stringify(fullSec),
            });
            await sleep(DELAY_MS);
          } catch (e) {
            failedItems++;
            console.warn(`\n  ⚠ ${law.lawId} ${sec.locationId}: ${e.message}`);
          }
        }
      }

      process.stdout.write(`\r  ${law.lawId}: ${sections.length} sections ✓`);
    } catch (e) {
      failedItems++;
      console.warn(`\n  ⚠ ${law.lawId}: skipped (${e.message})`);
    }
    await sleep(DELAY_MS);
  }
  console.log();
}

// Members (#81): full records, so each member gets one row per session in its sessionShortNameMap,
// with that session's district, never the list year's guess (scripts/lib/members.js). The list of
// a session still decides WHO is fetched; a member's rows for other sessions come from their map.
// In an even year the next session is fetched too: the API files some members there before it
// starts (recorded 2026-12-13: /members/2027/assembly holds Frank Jereis, memberId 1579, only).
function memberSessionYears(now = new Date()) {
  return withNextSessionInEvenYear(sessionYears(), now);
}

// The session years plus, in an even New York year, the next session: the API files prefiled
// bills (Nov-Dec of an even year) and some members there before it starts. The default session
// does not change; an empty next session is one empty list (#177 review).
function withNextSessionInEvenYear(years, now = new Date()) {
  const next = sessionAt(now) + 2;
  if (nyCalendarYear(now) % 2 === 0 && !years.includes(next)) years.push(next);
  return years;
}

async function fetchMemberRecords(year, chamber) {
  const label = `members/${year}/${chamber}`;
  try {
    return await fetchAllPages(`/members/${year}/${chamber}`, { full: "true" }, label);
  } catch (e) {
    // members.html documents `full` on this list, and migration.html does not list it among the
    // removed options. If it is ever refused (400), fetch the summary list, then each member's
    // record (/members/{sessionYear}/{memberId}, which is a full record).
    if (e?.status !== 400) throw e;
    console.warn(`\n  · ${label}: full=true was refused (HTTP 400); fetching each member instead`);
    const summaries = await fetchAllPages(`/members/${year}/${chamber}`, {}, `${label} (summary)`);
    const full = [];
    for (const s of summaries) {
      try {
        const { result } = await apiFetch(`/members/${year}/${s.memberId}`);
        full.push(result);
      } catch (err) {
        failedItems++;
        console.warn(`\n  ⚠ ${label} member ${s.memberId}: ${err.message}`);
      }
      await sleep(DELAY_MS);
    }
    return full;
  }
}

async function fetchMembers() {
  console.log("\n👤 Fetching members…");
  const now = new Date();
  const currentSession = sessionAt(now);
  const fetchedAt = nyStamp(now);
  for (const year of memberSessionYears(now)) {
    for (const chamber of ["senate", "assembly"]) {
      let items;
      try {
        items = await fetchMemberRecords(year, chamber);
      } catch (e) {
        // A session not started has nothing yet; a 404 for it is not a failure (as yearFailed).
        if (year > currentSession && e?.status === 404) continue;
        yearFailed(`members ${year} ${chamber}`, e);
        continue;
      }
      const { members, sessions, skipped } = writeMemberRecords(db, items, { chamber, fetchedAt, currentSession });
      if (skipped) {
        failedItems += skipped;
        console.warn(`\n  ⚠ members ${year} ${chamber}: ${skipped} record(s) had no sessionShortNameMap and were not saved`);
      }
      console.log(`  members ${year} ${chamber}: ${members} session rows, ${sessions} seat rows`);
      await sleep(DELAY_MS);
    }
  }
}

// Senate only: "Assembly committee data is currently not sent to us at this time. chamber must
// be 'senate'." (committees.html). Answers say so for the Assembly (#60).
//
// For each session: the current committees with full=true, so each is saved whole (members with
// their titles, where and when it meets; committees.html documents `full` on this list, and it
// still worked when checked on 2026-12-13), then each committee's /history, also full, into
// committee_versions. About 42 calls a session. A current committee missing from a session's
// fresh list is no longer current, so its row goes; its versions stay.
async function fetchCommittees() {
  console.log("\n🏛️  Fetching committees (Senate)…");
  for (const year of sessionYears()) {
    const items = await fetchAllPages(`/committees/${year}/senate`, { full: true }, `committees/${year}/senate`);
    db.transaction(() => {
      for (const c of items) {
        upsertCommittee.run({ session_year: year, chamber: "SENATE", name: c.name, raw_json: JSON.stringify(c) });
      }
      if (items.length) {
        const names = items.map((c) => c.name);
        db.prepare(
          `DELETE FROM committees WHERE session_year = ? AND chamber = 'SENATE' AND name NOT IN (${names.map(() => "?").join(",")})`
        ).run(year, ...names);
      }
    })();
    await sleep(DELAY_MS);

    for (const c of items) {
      try {
        const versions = await fetchAllPages(
          `/committees/${year}/senate/${encodeURIComponent(c.name)}/history`, { full: true }, `  ${c.name} history`
        );
        db.transaction(() => {
          for (const v of versions) {
            upsertCommitteeVersion.run({
              session_year: year,
              chamber: "SENATE",
              name: v.name ?? c.name,
              reference_date: v.referenceDate,
              reformed: v.reformed ?? null,
              raw_json: JSON.stringify(v),
            });
          }
        })();
      } catch (e) {
        failedItems++;
        console.warn(`\n  ⚠ committees ${year} ${c.name} history: ${e.message}`);
      }
      await sleep(DELAY_MS);
    }
  }
}

async function fetchAgendas() {
  console.log("\n📅 Fetching agendas…");
  for (const year of calendarYears()) {
    try {
      const items = await fetchAllPages(`/agendas/${year}`, {}, `agendas/${year}`);
      const insertMany = db.transaction((agendas) => {
        for (const a of agendas) {
          upsertAgenda.run({
            year,
            agenda_no: a.id?.number ?? a.agendaNo,
            week_of: a.weekOf ?? null,
            raw_json: JSON.stringify(a),
            detail_level: "summary",
          });
        }
      });
      insertMany(items);
    } catch (e) {
      yearFailed(`agendas ${year}`, e);
    }
    await sleep(DELAY_MS);
  }
}

async function fetchCalendars() {
  console.log("\n📆 Fetching calendars…");
  for (const year of calendarYears()) {
    try {
      const items = await fetchAllPages(`/calendars/${year}`, {}, `calendars/${year}`);
      const insertMany = db.transaction((calendars) => {
        for (const c of calendars) {
          upsertCalendar.run({
            year,
            // The API's field is calendarNumber (calendars.html; recorded 2026-12-09). Reading
            // calendarNo saved NULL into a NOT NULL column, so no calendar was ever stored (#63).
            calendar_no: c.calendarNumber,
            cal_date: c.calDate ?? null,
            raw_json: JSON.stringify(c),
            detail_level: "summary",
          });
        }
      });
      insertMany(items);
    } catch (e) {
      yearFailed(`calendars ${year}`, e);
    }
    await sleep(DELAY_MS);
  }
}

async function fetchTranscripts() {
  console.log("\n🎙️  Fetching transcripts…");
  // Documented endpoints (verified live 2026-07-06):
  //   floor list:   /transcripts/{year}     floor get:   /transcripts/{dateTime}
  //   hearing list: /hearings/{year}        hearing get: /hearings/{filename}
  // The old /transcripts/floor/{year} and /transcripts/hearing/{year} paths
  // 400, and a bare catch{} used to swallow those failures silently.
  for (const year of calendarYears()) {
    // Floor transcripts
    try {
      let items = await fetchAllPages(`/transcripts/${year}`, {}, `floor/${year}`);
      if (INCLUDE_TRANSCRIPT_TEXT) {
        const full = [];
        for (const t of items) {
          try {
            const { result } = await apiFetch(`/transcripts/${encodeURIComponent(t.dateTime)}`);
            full.push(result);
          } catch (e) {
            failedItems++;
            console.warn(`\n  ⚠ floor/${year} ${t.dateTime}: ${e.message}`);
            full.push(t);
          }
          await sleep(DELAY_MS);
        }
        items = full;
      }
      const insertMany = db.transaction((transcripts) => {
        for (const t of transcripts) {
          const hasText = INCLUDE_TRANSCRIPT_TEXT && !!t.text;
          upsertFloorTranscript.run({
            date_time: t.dateTime,
            year,
            has_text: hasText ? 1 : 0,
            raw_json: JSON.stringify(
              INCLUDE_TRANSCRIPT_TEXT ? t : { ...t, text: undefined }
            ),
          });
        }
      });
      insertMany(items);
    } catch (e) {
      failedItems++;
      console.warn(`\n  ⚠ floor transcripts ${year}: ${e.message}`);
    }

    // Hearing transcripts
    try {
      let items = await fetchAllPages(`/hearings/${year}`, {}, `hearing/${year}`);
      if (INCLUDE_TRANSCRIPT_TEXT) {
        const full = [];
        for (const t of items) {
          try {
            const { result } = await apiFetch(`/hearings/${encodeURIComponent(t.filename)}`);
            full.push(result);
          } catch (e) {
            failedItems++;
            console.warn(`\n  ⚠ hearing/${year} ${t.filename}: ${e.message}`);
            full.push(t);
          }
          await sleep(DELAY_MS);
        }
        items = full;
      }
      const insertMany = db.transaction((transcripts) => {
        for (const t of transcripts) {
          const hasText = INCLUDE_TRANSCRIPT_TEXT && !!t.text;
          upsertHearingTranscript.run({
            filename: t.filename,
            year,
            has_text: hasText ? 1 : 0,
            raw_json: JSON.stringify(
              INCLUDE_TRANSCRIPT_TEXT ? t : { ...t, text: undefined }
            ),
          });
        }
      });
      insertMany(items);
    } catch (e) {
      failedItems++;
      console.warn(`\n  ⚠ hearing transcripts ${year}: ${e.message}`);
    }

    await sleep(DELAY_MS);
  }
}

// ─── Detail backfill (--detail --session=YYYY, #73) ───────────────────────────

/** Stop a --detail run after this many failures in a row: the API, or the key, is not answering. */
const MAX_FAILURES_IN_A_ROW = 10;

// For each type: the rows of a session still short of a full record, the item's own endpoint, and
// how to save what it returns (the same endpoints and fields as scripts/sync.js).
const DETAIL_SPECS = {
  bills: {
    pending: (session) =>
      db.prepare("SELECT session_year, print_no FROM bills WHERE session_year = ? AND detail_level IS NOT 'full' ORDER BY print_no")
        .all(session),
    path: (r) => `/bills/${r.session_year}/${encodeURIComponent(r.print_no)}`,
    // --no-text: the whole bill but its text (bills.html, view=no_fulltext). Still 'full': it has
    // its amendments, votes and actions; get_bill's full_text then asks the live API.
    params: () => (NO_TEXT ? { view: "no_fulltext" } : {}),
    label: (r) => `${r.print_no}-${r.session_year}`,
    save: (_r, bill) => upsertBill.run(billRow(bill, "full")),
  },
  agendas: {
    pending: (session) =>
      db.prepare("SELECT year, agenda_no FROM agendas WHERE year IN (?, ?) AND detail_level IS NOT 'full' ORDER BY year, agenda_no")
        .all(session, session + 1),
    path: (r) => `/agendas/${r.year}/${r.agenda_no}`,
    label: (r) => `agenda ${r.year} #${r.agenda_no}`,
    save: (r, a) => upsertAgenda.run({ year: r.year, agenda_no: r.agenda_no, week_of: a.weekOf ?? null, raw_json: JSON.stringify(a), detail_level: "full" }),
  },
  calendars: {
    pending: (session) =>
      db.prepare("SELECT year, calendar_no FROM calendars WHERE year IN (?, ?) AND detail_level IS NOT 'full' ORDER BY year, calendar_no")
        .all(session, session + 1),
    path: (r) => `/calendars/${r.year}/${r.calendar_no}`,
    label: (r) => `calendar ${r.year} #${r.calendar_no}`,
    save: (r, c) => upsertCalendar.run({ year: r.year, calendar_no: r.calendar_no, cal_date: c.calDate ?? null, raw_json: JSON.stringify(c), detail_level: "full" }),
  },
};

/**
 * Fetch each of a session's summary rows of one type on its own and save it whole. Each row is
 * saved as it arrives (its own statement, so its own commit): a stopped run keeps what it got,
 * and the next run asks only for rows still short. Counts failed items in failedItems; throws
 * after MAX_FAILURES_IN_A_ROW failures in a row.
 */
async function fetchDetail(type, session) {
  const spec = DETAIL_SPECS[type];
  const rows = spec.pending(session);
  console.log(`\n🔎 ${type}, session ${session}: ${rows.length} summary row(s) to fetch whole`);
  let saved = 0;
  let inARow = 0;
  for (const r of rows) {
    try {
      const { result } = await apiFetch(spec.path(r), spec.params?.() ?? {});
      spec.save(r, result);
      saved++;
      inARow = 0;
    } catch (e) {
      failedItems++;
      inARow++;
      console.warn(`\n  ⚠ ${spec.label(r)}: ${e?.message ?? e}`);
      if (inARow >= MAX_FAILURES_IN_A_ROW) {
        throw new Error(`${inARow} failures in a row; stopped after ${saved} of ${rows.length} (rows saved so far are kept)`);
      }
    }
    if (saved > 0 && saved % 100 === 0) process.stdout.write(`\r  ${type}: ${saved}/${rows.length} saved…`);
    if (DELAY_GIVEN) await sleep(DELAY_MS);
  }
  console.log(`\r  ${type}: ${saved}/${rows.length} saved ✓`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

if (DETAIL) {
  // Only the backfill: no list download, no change to the sync watermark or the corpus settings.
  console.log("NYS Open Legislation — detail backfill");
  console.log(`  Session: ${DETAIL_SESSION}`);
  console.log(`  Types:   ${[...TYPES].join(", ")}`);
  if (NO_TEXT) console.log("  Bills:   without text (view=no_fulltext)");
  console.log(`  DB:      ${DB_PATH}`);
  const started = Date.now();
  const failed = [];
  let stopped = false;
  for (const type of DETAIL_TYPES.filter((t) => TYPES.has(t))) {
    const stamp = nyStamp(new Date());
    failedItems = 0;
    try {
      await fetchDetail(type, DETAIL_SESSION);
    } catch (e) {
      failedItems = Math.max(failedItems, 1);
      stopped = true;
      console.warn(`\n  ⚠ ${type}: ${e.message}`);
    }
    // When every row of the session was full at the end of a clean pass (sync_state.detail_at_<type>_<session>).
    if (failedItems === 0) setSyncState.run(`detail_at_${type}_${DETAIL_SESSION}`, stamp);
    else failed.push({ type, count: failedItems });
    // A run stopped by failures in a row stops the other types too: the API is not answering.
    if (stopped) break;
  }
  db.close();
  const secs = Math.round((Date.now() - started) / 1000);
  if (failed.length) {
    console.error(
      `\n✖ ${failed.map((f) => `${f.type}: ${f.count}`).join(", ")} item(s) failed after ${Math.floor(secs / 60)}m ${secs % 60}s. ` +
        "Rows already saved are kept. Run the same command again to fetch the rest: " +
        `node scripts/fetch-data.js --detail --session=${DETAIL_SESSION} --types=${[...TYPES].join(",")}${NO_TEXT ? " --no-text" : ""}`
    );
    process.exit(1);
  }
  console.log(`\n✅ Detail backfill done in ${Math.floor(secs / 60)}m ${secs % 60}s`);
  process.exit(0);
}

console.log("NYS Open Legislation — bulk fetch");
console.log(`  Start year:        ${START_YEAR}`);
console.log(`  Include law text:  ${INCLUDE_LAW_TEXT}`);
console.log(`  Include xscr text: ${INCLUDE_TRANSCRIPT_TEXT}`);
console.log(`  Delay between pages: ${DELAY_MS}ms`);
console.log(`  Types: ${[...TYPES].join(", ")}`);
console.log(`  DB: ${DB_PATH}`);
console.log();

const startTime = Date.now();
// Noted before loading anything: New York now minus 2 minutes (keeping_up.html).
const LOAD_START = rangeEnd(new Date(startTime));

// When each type was downloaded: the time noted before its download, saved with its New York
// offset as sync_state.fetched_at_<type> only when the whole download worked. Members and
// committees have no update feed, so this is their only date; for the other types, the later of
// this and the sync's fresh_at_<type> counts (scripts/lib/freshness.js). A type with a failed item,
// or whose download stopped with an error, keeps its earlier date (or none), and the run ends
// with a non-zero exit code saying how many items failed.
const failedTypes = [];
async function fetchType(type, fetchAll) {
  if (!TYPES.has(type)) return;
  const started = nyStamp(new Date());
  failedItems = 0;
  try {
    await fetchAll();
  } catch (e) {
    failedItems++;
    console.warn(`\n  ⚠ ${type}: the download stopped: ${e.message}`);
  }
  if (failedItems === 0) setSyncState.run(`fetched_at_${type}`, started);
  else failedTypes.push({ type, count: failedItems });
}

await fetchType("bills", fetchBills);
await fetchType("laws", fetchLaws);
await fetchType("members", fetchMembers);
await fetchType("committees", fetchCommittees);
await fetchType("agendas", fetchAgendas);
await fetchType("calendars", fetchCalendars);
await fetchType("transcripts", fetchTranscripts);

// Member full names come from bill sponsor blocks already in the corpus, so
// this runs after bills and members are both in place. No network calls.
if (TYPES.has("bills") || TYPES.has("members")) {
  const { filled, missing } = backfillMemberFullNames(db);
  console.log(`\n👤 Member full names: ${filled} filled, ${missing} without a sponsored bill`);
}

// Persist config to sync_state. The watermark is the time noted before the load started, so
// the first sync picks up anything that changed during it (keeping_up.html, "The initial
// load"); a later, often partial, load keeps an existing watermark (scripts/lib/ny-time.js).
const existingWatermark = db.prepare("SELECT value FROM sync_state WHERE key = 'last_synced_at'").get()?.value;
setSyncState.run("last_synced_at", initialWatermark(existingWatermark, LOAD_START));
// A run limited by --types (the weekly `--types=members,committees --start-year=current`) leaves
// the settings of the types it did not fetch alone (#81, #72). start_year describes the full load:
// a partial run never writes it (--types=committees --start-year=2025 must not make a copy that
// holds bills since 2009 claim it starts in 2025), and a full run never moves it later, since it
// deletes nothing older. include_law_text and include_transcript_text are written only for a type
// this run downloaded: a later run of other types must not turn a copy with law text into one the
// sync treats as without.
if (!TYPES_GIVEN) {
  const existingStart = Number(db.prepare("SELECT value FROM sync_state WHERE key = 'start_year'").get()?.value);
  setSyncState.run("start_year", String(existingStart > 0 ? Math.min(existingStart, START_YEAR) : START_YEAR));
}
if (TYPES.has("laws")) setSyncState.run("include_law_text", INCLUDE_LAW_TEXT ? "1" : "0");
if (TYPES.has("transcripts")) setSyncState.run("include_transcript_text", INCLUDE_TRANSCRIPT_TEXT ? "1" : "0");
setSyncState.run("schema_version", String(SCHEMA_VERSION)); // scripts/lib/corpus-schema.js

db.close();

const elapsed = Math.round((Date.now() - startTime) / 1000);
if (failedTypes.length) {
  const total = failedTypes.reduce((n, f) => n + f.count, 0);
  console.error(
    `\n✖ ${total} item(s) could not be downloaded (${failedTypes.map((f) => `${f.type}: ${f.count}`).join(", ")}), ` +
      `after ${Math.floor(elapsed / 60)}m ${elapsed % 60}s. The download date of ${failedTypes.map((f) => f.type).join(", ")} ` +
      "was not saved, so answers keep the earlier date, or say it is not recorded. Run again for those types: " +
      `node scripts/fetch-data.js --types=${failedTypes.map((f) => f.type).join(",")}`
  );
  process.exitCode = 1;
} else {
  console.log(`\n✅ Done in ${Math.floor(elapsed / 60)}m ${elapsed % 60}s`);
  console.log(`   DB: ${DB_PATH}`);
}
