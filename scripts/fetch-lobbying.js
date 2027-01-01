#!/usr/bin/env node
/**
 * scripts/fetch-lobbying.js
 *
 * Downloads COELIG's lobbyist registrations that name a State Bill into the local corpus, for
 * get_bill_lobbying (#101). No API key: the data is open data on data.ny.gov.
 *
 * Source: "Lobbyist Statement of Registration: Beginning 2019" (se5j-cmbb,
 * https://data.ny.gov/d/se5j-cmbb), published by the New York State Commission on Ethics and
 * Lobbying in Government. For each session (biennial period) it asks data.ny.gov's SODA 2.1
 * endpoint for the rows whose "Type of Lobbying Focus" is "State Bill", grouped to distinct rows
 * (scripts/lib/lobbying.js, sessionQuery): one request per session, one at a time. Measured
 * 2026-12-13: 2023 grouped 5,491,560 rows to 190,626 in 88 s (1.8 MB sent compressed); 2025
 * 327,651 rows to 49,689 in 39 s.
 *
 * Before downloading it reads the dataset's metadata (one request) and downloads only the
 * sessions the copy lacks or took from an older version of the dataset: none when nothing
 * changed, and only the new one when a new session starts (--force downloads every one).
 *
 * Usage:
 *   node scripts/fetch-lobbying.js [options]
 *
 * Options:
 *   --sessions=2023,2025   Sessions to download (default: every session from 2019 to now)
 *   --from-dir=DIR         Load DIR/se5j-cmbb-<session>.csv instead of downloading (no network)
 *   --save-dir=DIR         Keep each downloaded CSV there as se5j-cmbb-<session>.csv
 *   --force                Download even when the dataset has not changed
 *   --delay-ms=N           Pause between requests (default 2000)
 *
 * Writes, per session, every row whose focus names at least one bill print number into
 * lobbying_filings (raw values as COELIG published them) and lobbying_bill_refs (the print
 * numbers BetaNYC read from the focus text, normalized: S568-B → S568B, base S568, version B),
 * and a summary row in lobbying_sessions (rows in the session, and how many name a bill). Each
 * session is replaced whole in one transaction, so a re-run never duplicates rows. When every
 * session worked it records sync_state.fetched_at_lobbying (New York time, the time this run
 * started: the copy matched COELIG's dataset then) and lobbying_source_updated_at (the
 * dataset's own last-updated time). A failure exits non-zero and leaves fetched_at_lobbying as
 * it was.
 */

import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  REGISTRATIONS_ID, METADATA_URL, RESOURCE_CSV, COLUMNS, QUERY_LIMIT,
  sessionQuery, sessionsThrough, sessionFromReportingYear, bienniumLabel, extractPrintNumbers, csvReader,
} from "./lib/lobbying.js";
import { nyStamp } from "./lib/ny-time.js";
import { parseRetryAfter } from "./lib/api-client.js";

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  console.error("Error: better-sqlite3 is not installed or failed to build on this machine.\nThe corpus scripts require it: npm install better-sqlite3");
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const { version } = createRequire(import.meta.url)("../package.json");
const USER_AGENT = `BetaNYC-nys-openlegislation-mcp/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)`;
const DATA_DIR = join(__dirname, "..", "data");
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(DATA_DIR, "corpus.db");

// ─── CLI ──────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const getArg = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const known = new Set(["sessions", "from-dir", "save-dir", "force", "delay-ms"]);
for (const a of args) {
  const name = a.replace(/^--/, "").split("=")[0];
  if (!a.startsWith("--") || !known.has(name)) {
    console.error(`Error: unknown option ${a}. Options: --sessions=, --from-dir=, --save-dir=, --force, --delay-ms=`);
    process.exit(2);
  }
}
const FROM_DIR = getArg("from-dir");
const SAVE_DIR = getArg("save-dir");
const FORCE = args.includes("--force");
const DELAY_MS = Number(getArg("delay-ms") ?? 2000);
const SESSIONS = getArg("sessions")
  ? getArg("sessions").split(",").map((s) => Number(s.trim()))
  : sessionsThrough();
for (const s of SESSIONS) {
  if (!Number.isInteger(s) || s < 2019 || s % 2 === 0) {
    console.error(`Error: --sessions takes odd session years from 2019, such as 2023,2025 (got ${s}).`);
    process.exit(2);
  }
}
if (!Number.isInteger(DELAY_MS) || DELAY_MS < 0) {
  console.error("Error: --delay-ms takes a whole number of milliseconds, 0 or more.");
  process.exit(2);
}

// ─── DB ───────────────────────────────────────────────────────────────────────

if (!FROM_DIR && !existsSync(dirname(DB_PATH))) mkdirSync(dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS lobbying_filings (
    id                 INTEGER PRIMARY KEY,
    dataset_id         TEXT NOT NULL,
    session_year       INTEGER NOT NULL,
    form_submission_id TEXT NOT NULL,
    reporting_year     TEXT,
    filing_type        TEXT,
    principal_lobbyist TEXT,
    contractual_client TEXT,
    beneficial_client  TEXT,
    relationship_type  TEXT,
    contract_start     TEXT,
    contract_end       TEXT,
    focus_text         TEXT,
    government_body    TEXT,
    party_name         TEXT
  );
  CREATE INDEX IF NOT EXISTS lobbying_filings_session ON lobbying_filings (session_year);

  CREATE TABLE IF NOT EXISTS lobbying_bill_refs (
    session_year  INTEGER NOT NULL,
    base_print_no TEXT NOT NULL,
    print_no      TEXT NOT NULL,
    version       TEXT NOT NULL,
    filing_id     INTEGER NOT NULL,
    PRIMARY KEY (session_year, base_print_no, print_no, filing_id)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS lobbying_sessions (
    session_year      INTEGER PRIMARY KEY,
    dataset_id        TEXT NOT NULL,
    reporting_year    TEXT NOT NULL,
    rows_total        INTEGER NOT NULL,
    rows_naming_bills INTEGER NOT NULL,
    downloaded_at     TEXT NOT NULL,
    source_updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS sync_state (
    key   TEXT PRIMARY KEY,
    value TEXT
  );
`);
const setSyncState = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");

// ─── HTTP: one request at a time, honest User-Agent, 429 and 5xx retried ──────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RETRIES = 3;
const TIMEOUT_MS = 10 * 60_000;
let lastRequest = 0;

async function get(url) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastRequest + DELAY_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequest = Date.now();
    let res;
    try {
      res = await fetch(url, { headers: { "User-Agent": USER_AGENT, "Accept-Encoding": "gzip" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      if (e?.name === "TimeoutError") throw new Error(`no answer from data.ny.gov within ${TIMEOUT_MS / 60_000} minutes`);
      if (attempt >= RETRIES) throw new Error(`data.ny.gov could not be reached: ${e?.message ?? e}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    await res.body?.cancel();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= RETRIES) throw new Error(`data.ny.gov answered HTTP ${res.status} ${res.statusText}`);
    const after = res.status === 429 ? parseRetryAfter(res.headers.get("retry-after")) : null;
    await sleep(Math.min(after ?? 1000 * 2 ** attempt, 5 * 60_000));
  }
}

// ─── Load one session's CSV ───────────────────────────────────────────────────

const insertFiling = db.prepare(`
  INSERT INTO lobbying_filings (dataset_id, session_year, form_submission_id, reporting_year, filing_type,
    principal_lobbyist, contractual_client, beneficial_client, relationship_type, contract_start, contract_end,
    focus_text, government_body, party_name)
  VALUES (@dataset_id, @session_year, @form_submission_id, @reporting_year, @filing_type, @principal_lobbyist,
    @contractual_client, @beneficial_client, @relationship_type, @contract_start, @contract_end, @focus_text,
    @government_body, @party_name)
`);
const insertRef = db.prepare(`
  INSERT OR IGNORE INTO lobbying_bill_refs (session_year, base_print_no, print_no, version, filing_id)
  VALUES (?, ?, ?, ?, ?)
`);
const upsertSession = db.prepare(`
  INSERT INTO lobbying_sessions (session_year, dataset_id, reporting_year, rows_total, rows_naming_bills, downloaded_at, source_updated_at)
  VALUES (@session_year, @dataset_id, @reporting_year, @rows_total, @rows_naming_bills, @downloaded_at, @source_updated_at)
  ON CONFLICT(session_year) DO UPDATE SET dataset_id=excluded.dataset_id, reporting_year=excluded.reporting_year,
    rows_total=excluded.rows_total, rows_naming_bills=excluded.rows_naming_bills,
    downloaded_at=excluded.downloaded_at, source_updated_at=excluded.source_updated_at
`);

/** Read a session's CSV file into memory as row objects, checking its header and periods. */
async function readSessionCsv(path, session) {
  const rows = [];
  let header = null;
  let problem = null;
  const reader = csvReader((r) => {
    if (problem) return;
    if (!header) {
      header = r;
      if (header.join(",") !== COLUMNS.join(",")) problem = `unexpected columns: ${header.join(",")}`;
      return;
    }
    if (r.length !== COLUMNS.length) { problem = `a row has ${r.length} fields, not ${COLUMNS.length}`; return; }
    const o = Object.fromEntries(COLUMNS.map((c, i) => [c, r[i]]));
    if (sessionFromReportingYear(o.reporting_year) !== session) {
      problem = `a row's Biennial Period is "${o.reporting_year}", not "${bienniumLabel(session)}"`;
      return;
    }
    rows.push(o);
  });
  const stream = createReadStream(path, { encoding: "utf8" });
  for await (const chunk of stream) reader.push(chunk);
  reader.end();
  // An answer with nothing in it, not even the header: a period with no filings yet (such as a new
  // session in its first days). Loaded as no rows, and said.
  if (!header) console.warn(`  · ${bienniumLabel(session)}: data.ny.gov sent no rows, not even a header; loaded as none`);
  if (problem) throw new Error(`${path}: ${problem}`);
  if (rows.length >= QUERY_LIMIT) throw new Error(`${path}: ${rows.length} rows fill the query limit, so some may be missing`);
  return rows;
}

const loadSession = db.transaction((session, rows, downloadedAt, sourceUpdatedAt) => {
  db.prepare("DELETE FROM lobbying_bill_refs WHERE session_year = ?").run(session);
  db.prepare("DELETE FROM lobbying_filings WHERE session_year = ?").run(session);
  let naming = 0;
  for (const o of rows) {
    const refs = extractPrintNumbers(o.focus_identifying_number);
    if (!refs.length) continue;
    naming++;
    const { lastInsertRowid } = insertFiling.run({
      dataset_id: REGISTRATIONS_ID,
      session_year: session,
      form_submission_id: o.form_submission_id,
      reporting_year: o.reporting_year,
      filing_type: o.filing_type || null,
      principal_lobbyist: o.principal_lobbyist_name || null,
      contractual_client: o.contractual_client_name || null,
      beneficial_client: o.beneficial_client_name || null,
      relationship_type: o.type_of_lobbying_relationship || null,
      contract_start: o.contract_start_date || null,
      contract_end: o.contract_end_date || null,
      focus_text: o.focus_identifying_number,
      government_body: o.government_body || null,
      party_name: o.party_name || null,
    });
    for (const r of refs) insertRef.run(session, r.base_print_no, r.print_no, r.version, lastInsertRowid);
  }
  upsertSession.run({
    session_year: session,
    dataset_id: REGISTRATIONS_ID,
    reporting_year: bienniumLabel(session),
    rows_total: rows.length,
    rows_naming_bills: naming,
    downloaded_at: downloadedAt,
    source_updated_at: sourceUpdatedAt,
  });
  return naming;
});

// ─── Main ─────────────────────────────────────────────────────────────────────

const started = nyStamp(new Date());
const t0 = Date.now();
console.log("COELIG lobbying registrations: download");
console.log(`  Dataset:  ${REGISTRATIONS_ID} (https://data.ny.gov/d/${REGISTRATIONS_ID})`);
console.log(`  Sessions: ${SESSIONS.join(", ")}`);
console.log(`  From:     ${FROM_DIR ? `files in ${FROM_DIR}` : "data.ny.gov"}`);
console.log(`  DB:       ${DB_PATH}`);

let sourceUpdatedAt = null;
let failed = 0;
let todo = SESSIONS;
/** The copy's one date covers every session in it, so a run of some sessions (--sessions) leaves it
 * alone unless every other one is known to be from the same version of the dataset. */
function recordDate() {
  const older = db.prepare("SELECT session_year, source_updated_at AS v FROM lobbying_sessions").all()
    .filter((r) => !SESSIONS.includes(r.session_year) && (sourceUpdatedAt === null || r.v !== sourceUpdatedAt)).map((r) => r.session_year);
  if (older.length) {
    console.log(`  fetched_at_lobbying was not changed: ${older.join(", ")} in the copy may be from an older version of the dataset. Run again without --sessions.`);
    return;
  }
  setSyncState.run("fetched_at_lobbying", started);
  if (sourceUpdatedAt) setSyncState.run("lobbying_source_updated_at", sourceUpdatedAt);
}
try {
  if (!FROM_DIR) {
    const meta = await (await get(METADATA_URL(REGISTRATIONS_ID))).json();
    if (Number.isFinite(meta?.rowsUpdatedAt)) sourceUpdatedAt = new Date(meta.rowsUpdatedAt * 1000).toISOString();
    console.log(`  Dataset last updated: ${sourceUpdatedAt ?? "not given"}`);
    if (!FORCE && sourceUpdatedAt !== null) {
      const current = new Set(db.prepare("SELECT session_year FROM lobbying_sessions WHERE source_updated_at = ?").pluck().all(sourceUpdatedAt));
      todo = SESSIONS.filter((s) => !current.has(s));
      if (todo.length && todo.length < SESSIONS.length) console.log(`  To download: ${todo.join(", ")} (the others have not changed)`);
    }
    if (!todo.length) {
      console.log("\nThe dataset has not changed since the last download: nothing to download (--force downloads anyway).");
      recordDate();
      db.close();
      process.exit(0);
    }
  }

  const tmp = SAVE_DIR ?? (FROM_DIR ? null : mkdtempSync(join(tmpdir(), "nys-lobbying-")));
  if (SAVE_DIR) mkdirSync(SAVE_DIR, { recursive: true });
  for (const session of todo) {
    const name = `${REGISTRATIONS_ID}-${session}.csv`;
    const ts = Date.now();
    try {
      let path;
      if (FROM_DIR) {
        path = join(FROM_DIR, name);
        if (!existsSync(path)) throw new Error(`${path} does not exist`);
      } else {
        path = join(tmp, name);
        const res = await get(`${RESOURCE_CSV(REGISTRATIONS_ID)}?${sessionQuery(session)}`);
        await pipeline(Readable.fromWeb(res.body), createWriteStream(path));
      }
      const rows = await readSessionCsv(path, session);
      const naming = loadSession(session, rows, nyStamp(new Date()), sourceUpdatedAt);
      console.log(`  ${bienniumLabel(session)}: ${rows.length} rows, ${naming} name a bill (${Math.round((Date.now() - ts) / 1000)} s)`);
      if (!SAVE_DIR && !FROM_DIR) rmSync(path, { force: true });
    } catch (e) {
      failed++;
      console.error(`  ✖ ${bienniumLabel(session)}: ${e?.message ?? e}`);
    }
  }
  if (tmp && !SAVE_DIR) rmSync(tmp, { recursive: true, force: true });
} catch (e) {
  failed++;
  console.error(`  ✖ ${e?.message ?? e}`);
}

const elapsed = Math.round((Date.now() - t0) / 1000);
if (failed) {
  console.error(`\n✖ ${failed} part(s) of the lobbying download failed after ${elapsed} s. fetched_at_lobbying was not changed, ` +
    "so answers keep the earlier date. Sessions that loaded were replaced whole; the others keep their earlier rows. Run again.");
  db.close();
  process.exitCode = 1;
} else {
  recordDate();
  const n = db.prepare("SELECT COUNT(*) AS n FROM lobbying_filings").get().n;
  const refs = db.prepare("SELECT COUNT(*) AS n FROM lobbying_bill_refs").get().n;
  db.close();
  console.log(`\n✅ Done in ${elapsed} s: ${n} filing rows naming a bill, ${refs} bill references.`);
}
