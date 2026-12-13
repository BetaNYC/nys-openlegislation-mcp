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
 */

import { mkdirSync, existsSync } from "fs";
import { START_OFFSET, nextOffset, isLastPage, basePrintNo } from "./lib/api-helpers.js";
import { flattenLawTree } from "./lib/law-tree.js";
import { backfillMemberFullNames, ensureMemberSchema, sessionAt, writeMemberRecords } from "./lib/members.js";
import { initialWatermark, nyStamp, rangeEnd } from "./lib/ny-time.js";
import { createApiClient } from "./lib/api-client.js";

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
const ALL_TYPES = ["bills", "laws", "members", "committees", "agendas", "calendars", "transcripts"];
const TYPES = new Set(getArg("--types=")?.split(",") ?? ALL_TYPES);

const API_KEY = process.env.NYS_LEGISLATION_API_KEY;
if (!API_KEY) {
  console.error("Error: NYS_LEGISLATION_API_KEY environment variable is not set.");
  process.exit(1);
}

// ─── DB setup ─────────────────────────────────────────────────────────────────

if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });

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

function sessionYears() {
  const years = [];
  const current = new Date().getFullYear();
  const currentOdd = current % 2 === 0 ? current - 1 : current;
  for (let y = START_YEAR; y <= currentOdd; y += 2) years.push(y);
  return years;
}

function calendarYears() {
  const years = [];
  for (let y = START_YEAR; y <= new Date().getFullYear(); y++) years.push(y);
  return years;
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

const upsertBill = db.prepare(`
  INSERT INTO bills (session_year, print_no, base_print_no, title, summary, sponsor_name, status_desc, committee, published_date, last_updated, active_version, raw_json)
  VALUES (@session_year, @print_no, @base_print_no, @title, @summary, @sponsor_name, @status_desc, @committee, @published_date, @last_updated, @active_version, @raw_json)
  ON CONFLICT(session_year, print_no) DO UPDATE SET
    title=excluded.title, summary=excluded.summary, sponsor_name=excluded.sponsor_name,
    status_desc=excluded.status_desc, committee=excluded.committee,
    last_updated=excluded.last_updated, active_version=excluded.active_version,
    raw_json=excluded.raw_json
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

const upsertAgenda = db.prepare(`
  INSERT INTO agendas (year, agenda_no, week_of, raw_json)
  VALUES (@year, @agenda_no, @week_of, @raw_json)
  ON CONFLICT(year, agenda_no) DO UPDATE SET week_of=excluded.week_of, raw_json=excluded.raw_json
`);

const upsertCalendar = db.prepare(`
  INSERT INTO calendars (year, calendar_no, cal_date, raw_json)
  VALUES (@year, @calendar_no, @cal_date, @raw_json)
  ON CONFLICT(year, calendar_no) DO UPDATE SET cal_date=excluded.cal_date, raw_json=excluded.raw_json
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

async function fetchBills() {
  console.log("\n📋 Fetching bills…");
  const insertMany = db.transaction((bills) => {
    for (const b of bills) {
      upsertBill.run({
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
      });
    }
  });

  for (const year of sessionYears()) {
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
  const years = sessionYears();
  const next = sessionAt(now) + 2;
  if (now.getFullYear() % 2 === 0 && !years.includes(next)) years.push(next);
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

async function fetchCommittees() {
  console.log("\n🏛️  Fetching committees…");
  for (const year of sessionYears()) {
    for (const chamber of ["senate", "assembly"]) {
      const items = await fetchAllPages(
        `/committees/${year}/${chamber}`, {}, `committees/${year}/${chamber}`
      );
      const insertMany = db.transaction((committees) => {
        for (const c of committees) {
          upsertCommittee.run({
            session_year: year,
            chamber: chamber.toUpperCase(),
            name: c.name,
            raw_json: JSON.stringify(c),
          });
        }
      });
      insertMany(items);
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

// ─── Main ─────────────────────────────────────────────────────────────────────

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
// offset as sync_state.fetched_at_<type> only when the whole download worked. The nightly sync
// refreshes only bills, agendas and calendars, so answers about laws, members, committees and
// transcripts give this date, not the sync time (src/corpusDates.ts). A type with a failed item,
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
// A partial run (the weekly `--types=members --start-year=<current session>`) must not narrow what
// the corpus says it holds, nor switch the sync's law or transcript text off (#81): start_year keeps
// the earliest year loaded, and each text flag is written only by a run that fetched that type.
const existingStart = Number(db.prepare("SELECT value FROM sync_state WHERE key = 'start_year'").get()?.value);
setSyncState.run("start_year", String(existingStart > 0 ? Math.min(existingStart, START_YEAR) : START_YEAR));
if (TYPES.has("laws")) setSyncState.run("include_law_text", INCLUDE_LAW_TEXT ? "1" : "0");
if (TYPES.has("transcripts")) setSyncState.run("include_transcript_text", INCLUDE_TRANSCRIPT_TEXT ? "1" : "0");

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
