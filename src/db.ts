/**
 * Local SQLite corpus query layer for nys-openlegislation-mcp.
 *
 * If data/corpus.db does not exist, or if better-sqlite3 is unavailable,
 * all functions return null — the MCP server falls back to the live API.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync, statSync } from "fs";
import { fileURLToPath } from "url";
import { basename, dirname, join } from "path";
import { toFts5 } from "./searchTerms.js";
import { addendumRank } from "./committees.js";
import { currentSessionYear, sessionYearOf } from "./sessionClock.js";
import { forSession, memberSummary, midSessionNote, FORMER_MEMBERS_NOTE } from "./members.js";
import {
  DETAIL,
  detailLevelOf,
  committeeListRow,
  agendaListRow,
  calendarListRow,
  type DetailKind,
} from "./detailLevel.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// NYS_CORPUS_DB overrides the corpus location; default is data/corpus.db in the package.
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(__dirname, "..", "data", "corpus.db");

// ─── DB handle ────────────────────────────────────────────────────────────────
//
// The corpus is opened on first use and kept open. scripts/pull-corpus.sh installs a newer one by
// pointing the corpus.db symlink at another file, so before a tool call starts we look (at most
// every `corpusTiming.checkEveryMs`) at which file corpus.db is now, and open the new one (#231).
//  - A tool call reads one file from start to end: `withCorpus` pins it, however many questions
//    the call asks and however long it waits for the API in between.
//  - A new file that will not open, or fails a small check, is logged and left alone; the server
//    goes on with the file it has.
//  - The old file is closed when the last call using it ends, which frees its disk space.
// Changes made inside the same file (scripts/sync.js) show up by themselves, as SQLite does.

type BetterSqlite3 = typeof import("better-sqlite3");
type Database = ReturnType<BetterSqlite3>;
interface Handle {
  db: Database;
  /** Which file this is: real path, device and inode. */
  id: string;
  path: string;
  /** Tool calls reading it now. */
  users: number;
}
/** One tool call. `handle` is unset until its first question; null means "no corpus". */
interface Call {
  handle?: Handle | null;
  done: boolean;
}

/** Tunable for tests only. */
export const corpusTiming = {
  /** How often to look whether corpus.db is another file. */
  checkEveryMs: 2_000,
  /** How long to leave a file that failed its check before trying it again. */
  retryBadMs: 60_000,
};

let DatabaseCtor: BetterSqlite3 | null = null;
let current: Handle | null = null;
let checkedAt = -Infinity;
let bad: { id: string; at: number } | null = null;
const calls = new AsyncLocalStorage<Call>();

async function loadSqlite(): Promise<boolean> {
  if (DatabaseCtor) return true;
  try {
    const mod = await import("better-sqlite3");
    DatabaseCtor = mod.default as unknown as BetterSqlite3;
    return true;
  } catch {
    return false; // better-sqlite3 not installed — pure API mode
  }
}

/** The file corpus.db is right now, or null when there is none. */
function fileNow(): { id: string; path: string } | null {
  try {
    const path = realpathSync(DB_PATH);
    const st = statSync(path, { bigint: true });
    return { id: `${path}:${st.dev}:${st.ino}`, path };
  } catch {
    return null;
  }
}

function open(file: { id: string; path: string }, timeout: number): Handle {
  const db = new (DatabaseCtor as any)(file.path, { readonly: true, fileMustExist: true, timeout }) as Database;
  return { db, id: file.id, path: file.path, users: 0 };
}

/** What every corpus must have, with the columns the queries below read. */
const CORE_TABLES: Record<string, string> = {
  sync_state: "key, value",
  bills: "session_year, print_no, raw_json",
};

/** Whether `table` has a row with the columns we read: null when it cannot be read (no such table
 * or column, or the file is locked or damaged). */
function hasRow(db: Database, table: string): boolean | null {
  try {
    return db.prepare(`SELECT ${CORE_TABLES[table]} FROM ${table} LIMIT 1`).get() !== undefined;
  } catch {
    return null;
  }
}

/** How long a question waits for a file someone is writing: better-sqlite3's own default. */
const BUSY_MS = 5_000;

/** Why `next` should not replace `old`, or null when it looks like a corpus. pull-corpus.sh has
 * already checked the whole file; this catches a file put there some other way. A table may be
 * empty only when the old file plainly has it empty too: not being able to read the old one just
 * now (a sync holds it) is no reason to accept less. Nothing here waits for a lock: better-sqlite3
 * would stop the whole server while it waits, and the old file is fine to go on with. */
function problemWith(next: Database, old: Database): string | null {
  next.prepare("SELECT COUNT(*) FROM sqlite_master").get(); // throws when it is not a readable database
  for (const table of Object.keys(CORE_TABLES)) {
    const has = hasRow(next, table);
    if (has === null) return `its ${table} table is missing, locked or in another shape`;
    if (has) continue;
    old.pragma("busy_timeout = 0");
    const had = hasRow(old, table);
    old.pragma(`busy_timeout = ${BUSY_MS}`);
    if (had !== false) return `its ${table} table is empty`;
  }
  return null;
}

/** Close `h` once it is no longer the current file and no tool call is reading it. */
function closeIfUnused(h: Handle): void {
  if (h === current || h.users > 0 || !h.db.open) return;
  try {
    h.db.close();
  } catch {
    // Nothing to do: the process lets go of it at exit.
  }
}

/** The handle for a question starting now, after a look at which file corpus.db is. No awaits:
 * nothing can swap or close a file between this and the caller's use of it. */
function latest(): Handle | null {
  const now = performance.now();
  if (current && now - checkedAt < corpusTiming.checkEveryMs) return current;
  checkedAt = now;
  const file = fileNow();
  // Gone (someone is moving files about): the open file still reads fine.
  if (!file || file.id === current?.id) return current;
  if (bad?.id === file.id && now - bad.at < corpusTiming.retryBadMs) return current;

  let next: Handle | null = null;
  let problem: string | null;
  try {
    next = open(file, current ? 0 : BUSY_MS);
    problem = current ? problemWith(next.db, current.db) : null;
    next.db.pragma(`busy_timeout = ${BUSY_MS}`);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  if (problem !== null || !next) {
    next?.db.close();
    // Said once for each bad file, on stderr: stdout is the MCP channel.
    if (current && bad?.id !== file.id) {
      console.error(`nys-openlegislation-mcp: did not switch to the new corpus ${basename(file.path)} (${problem}); still using ${basename(current.path)}.`);
    }
    if (current) bad = { id: file.id, at: now };
    return current;
  }
  const old = current;
  current = next;
  bad = null;
  if (old) {
    console.error(`nys-openlegislation-mcp: now using the corpus ${basename(next.path)} (was ${basename(old.path)}).`);
    closeIfUnused(old);
  }
  return current;
}

/** The database for a question: the one this tool call started with, else the latest. */
function pick(): Database | null {
  const call = calls.getStore();
  if (!call || call.done) return latest()?.db ?? null;
  if (call.handle === undefined) {
    call.handle = latest();
    if (call.handle) call.handle.users++;
  }
  return call.handle?.db ?? null;
}

/** Run one tool call against one corpus file: every question `fn` asks reads the same file, even
 * when a newer one is installed meanwhile. */
export async function withCorpus<T>(fn: () => Promise<T>): Promise<T> {
  if (calls.getStore()?.done === false) return fn(); // already inside a call
  const call: Call = { done: false };
  try {
    return await calls.run(call, fn);
  } finally {
    call.done = true;
    if (call.handle) {
      call.handle.users--;
      closeIfUnused(call.handle);
    }
  }
}

/** Returns the configured data directory path. */
export function getDbPath(): string {
  return DB_PATH;
}

/** True if the corpus database exists locally. */
export function hasLocalCorpus(): boolean {
  return existsSync(DB_PATH);
}

// ─── Query helpers ────────────────────────────────────────────────────────────
//
// Every local* lookup is "open the db, run one statement, parse raw_json, and
// return null on any failure so the caller falls through to the live API".
// These three carry that once (issue #19).

type Row = Record<string, any>;
type Rows = { items: Record<string, unknown>[]; size: number };

/** Run `fn` against the corpus; null when there is no corpus or it throws. */
async function query<T>(fn: (db: any) => T): Promise<T | null> {
  if (!(await loadSqlite())) return null;
  const db = pick();
  if (!db) return null;
  try {
    return fn(db);
  } catch {
    return null;
  }
}

/** `query` for modules that read their own tables (assemblySite.ts, #98 #99 #100). */
export function queryCorpus<T>(fn: (db: any) => T): Promise<T | null> {
  return query(fn);
}

/** First row's parsed raw_json, or null. Rows with has_text=0 count as absent. */
function one(sql: string, ...params: unknown[]): Promise<Record<string, unknown> | null> {
  return query((db) => {
    const row = db.prepare(sql).get(...params) as Row | undefined;
    if (!row || ("has_text" in row && !row.has_text)) return null;
    return JSON.parse(row.raw_json);
  });
}

/** Every row's parsed raw_json, as `{ items, size }`. */
function many(sql: string, ...params: unknown[]): Promise<Rows | null> {
  return manyAs((r) => r, sql, ...params);
}

/** Every row's parsed raw_json, each given in the shape `row` makes, as `{ items, size }`. */
function manyAs(row: (rec: Record<string, unknown>) => Record<string, unknown>, sql: string, ...params: unknown[]): Promise<Rows | null> {
  return query((db) => {
    const items = (db.prepare(sql).all(...params) as Row[]).map((r) => row(JSON.parse(r.raw_json)));
    return { items, size: items.length };
  });
}

/** True when `table` has `column`: older corpora lack detail_level. Read each time (a cheap
 * PRAGMA), since the scripts can add the column while the server has the file open. */
function hasColumn(db: any, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

/**
 * The first row's parsed raw_json marked with its detail level (#72, #73): the row's
 * detail_level when the table has one and it is set, else what the record's shape shows
 * (detailLevel.ts). The mark is a symbol, so it never reaches an answer.
 */
function oneDetailed(kind: DetailKind, table: string, where: string, ...params: unknown[]): Promise<Record<string, unknown> | null> {
  return query((db) => {
    const col = hasColumn(db, table, "detail_level");
    const row = db.prepare(`SELECT raw_json${col ? ", detail_level" : ""} FROM ${table} WHERE ${where} LIMIT 1`).get(...params) as Row | undefined;
    if (!row) return null;
    const rec = JSON.parse(row.raw_json);
    // Not enumerable, so a copy ({ ...rec }) or a deep-equal check does not carry it.
    if (rec && typeof rec === "object") {
      Object.defineProperty(rec, DETAIL, { value: detailLevelOf(kind, row.detail_level, rec), enumerable: false });
    }
    return rec;
  });
}

// ─── Sync state ───────────────────────────────────────────────────────────────

export function getSyncState(): Promise<Record<string, string> | null> {
  return query((db) => {
    const rows = db.prepare("SELECT key, value FROM sync_state").all() as Array<{ key: string; value: string }>;
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  });
}

// ─── Bills ────────────────────────────────────────────────────────────────────

/**
 * The session a year falls in: "an even year means the session it falls in, so 2026 means 2025"
 * (API Conventions, "Session years"). The local copy stores the odd year, as the API's answers
 * give it, so a lookup with an even year missed (#62).
 */
export function sessionOf(year: number): number {
  return Number.isInteger(year) ? sessionYearOf(year) : year;
}

/**
 * The print number the local copy keys a bill on (#62). The API reads print numbers without case
 * and returns the whole bill whatever amendment letter is given ("S100A and S100 return the same
 * response", API Conventions, "Bill print numbers"); the copy keys each bill on its base print
 * number (scripts/sync.js). Spaces are removed too: the API answers "S 11" as S11 (recorded).
 * A value that is not a print number is returned upper-cased and otherwise as given.
 */
export function localPrintNo(printNo: string): string {
  const p = printNo.replace(/\s+/g, "").toUpperCase();
  const m = /^([ASLREJKBC]\d{1,5})[A-Z]$/.exec(p);
  return m ? m[1] : p;
}

export function localGetBill(sessionYear: number, printNo: string) {
  return oneDetailed("bill", "bills", "session_year=? AND print_no=?", sessionOf(sessionYear), localPrintNo(printNo));
}

// ─── Assembly votes and memos (nyassembly.gov, #95, #96) ──────────────────────
//
// Read from the tables scripts/fetch-assembly-bills.js writes (scripts/lib/assembly-store.js has
// the schema). The server never reads nyassembly.gov itself.

/** One Assembly vote as stored: the site's own codes, names as the site prints them. */
export type AssemblyVoteRow = {
  kind: "floor" | "committee";
  seq: number;
  committee: string | null;
  chair: string | null;
  vote_date: string | null;
  yeas: number | null;
  nays: number | null;
  action: string | null;
  label: string | null;
  read_at: string;
  source_url: string;
  members: Array<{ name: string; vote: string; remote: boolean; member_id: number | null }>;
};

/** What the corpus holds from a bill's nyassembly.gov page. `read` is null when the page was
 * never read; a read page with no votes means the site showed none. */
export type AssemblyBillData = {
  read: { read_at: string; source_url: string } | null;
  votes: AssemblyVoteRow[];
  memo: { text: string; headings: string[]; read_at: string; source_url: string } | null;
};

/** The Assembly data for a bill, or null when there is no corpus or it has no Assembly tables
 * (a copy built before 4.0.0). */
export function localAssemblyBill(sessionYear: number, printNo: string): Promise<AssemblyBillData | null> {
  const session = sessionOf(sessionYear);
  const p = localPrintNo(printNo);
  return query((db) => {
    const read = db.prepare("SELECT read_at, source_url FROM assembly_bill_reads WHERE session_year=? AND print_no=?").get(session, p) as
      | { read_at: string; source_url: string } | undefined;
    const votes = db.prepare(
      "SELECT kind, seq, committee, chair, vote_date, yeas, nays, action, label, read_at, source_url FROM assembly_votes " +
        "WHERE session_year=? AND print_no=? ORDER BY vote_date, CASE kind WHEN 'committee' THEN 0 ELSE 1 END, seq"
    ).all(session, p) as Omit<AssemblyVoteRow, "members">[];
    const members = db.prepare(
      "SELECT kind, seq, name, vote, remote, member_id FROM assembly_vote_members WHERE session_year=? AND print_no=? ORDER BY kind, seq, position"
    ).all(session, p) as Array<{ kind: string; seq: number; name: string; vote: string; remote: number; member_id: number | null }>;
    const memo = db.prepare("SELECT text, headings_json, read_at, source_url FROM assembly_memos WHERE session_year=? AND print_no=?").get(session, p) as
      | { text: string; headings_json: string; read_at: string; source_url: string } | undefined;
    return {
      read: read ?? null,
      votes: votes.map((v) => ({
        ...v,
        members: members
          .filter((m) => m.kind === v.kind && m.seq === v.seq)
          .map((m) => ({ name: m.name, vote: m.vote, remote: m.remote === 1, member_id: m.member_id })),
      })),
      memo: memo ? { text: memo.text, headings: JSON.parse(memo.headings_json), read_at: memo.read_at, source_url: memo.source_url } : null,
    };
  });
}

/** When the corpus last read a bill page on nyassembly.gov (the latest read_at), or null when it
 * has read none or has no Assembly tables. */
export function assemblyLastReadAt(): Promise<string | null> {
  return query((db) => (db.prepare("SELECT MAX(read_at) AS at FROM assembly_bill_reads").get() as { at: string | null }).at ?? null)
    .then((v) => v ?? null);
}

/** How many bill pages on nyassembly.gov the corpus has read, per session, newest first (#151); empty when
 * it has read none, or has no Assembly tables. */
export function assemblyReadCounts(): Promise<Array<{ session: number; bills: number }>> {
  return query((db) => db.prepare("SELECT session_year AS session, COUNT(*) AS bills FROM assembly_bill_reads GROUP BY session_year ORDER BY session_year DESC").all() as
    Array<{ session: number; bills: number }>).then((v) => v ?? []);
}

/** Why a local search_bills answer reads a term the way it does (#77), for a term with syntax in it. */
export function localSearchNote(fts: string): string {
  return `The local copy's search read this term as ${fts} (SQLite FTS5 over bill titles, summaries and ` +
    "sponsor names, not full text). Each word or quoted phrase is matched as written, so a word with a " +
    "hyphen or other punctuation inside, such as e-commerce, is one phrase; AND, OR, NOT and parentheses " +
    "work as in the Senate's syntax, a leading - means NOT, and word* matches words that start with word.";
}

/** A term with characters or words that are search syntax, so its answer says how it was read. */
const HAS_SYNTAX = /[-:"()*+]|\b(?:AND|OR|NOT)\b/;

export function localSearchBills(
  term: string,
  sessionYear?: number,
  limit = 25,
  offset = 0
): Promise<(Rows & { betanyc?: { note: string } }) | null> {
  // The term is never handed to FTS5 as is (#77): an FTS5 syntax error used to be swallowed here,
  // sending the term to the Senate's search, where a hyphen can mean NOT. toFts5 reads it in the
  // Senate's syntax; null means the local copy cannot answer it (an unindexed field).
  const fts = toFts5(term);
  if (!fts) return Promise.resolve(null);
  return query((db) => {
    const stmt = db.prepare(
      `SELECT b.raw_json, bfts.rank
       FROM bills_fts bfts
       JOIN bills b ON b.rowid = bfts.rowid
       WHERE bills_fts MATCH ?${sessionYear ? " AND b.session_year = ?" : ""}
       ORDER BY bfts.rank
       LIMIT ? OFFSET ?`
    );
    const run = (q: string) =>
      stmt.all(q, ...(sessionYear ? [sessionOf(sessionYear)] : []), limit, offset) as Array<{ raw_json: string; rank: number }>;
    let used = fts.query;
    let rows: Array<{ raw_json: string; rank: number }>;
    try {
      rows = run(used);
    } catch (err) {
      // FTS5 could not parse it (an operator with nothing beside it, an unbalanced parenthesis):
      // the plainer query, every word required. If that fails too, query() returns null.
      if (!fts.fallback) throw err;
      used = fts.fallback;
      rows = run(used);
    }
    // The Senate's own search results carry a `rank` (bills.html, "Search for bills"). This
    // score is BetaNYC's local full-text match (SQLite FTS5; lower is a closer match), so it is
    // kept apart, under `betanyc`, never under the Senate's field name.
    const items = rows.map((r) => ({ result: JSON.parse(r.raw_json), betanyc: { search_score: r.rank } }));
    return HAS_SYNTAX.test(term) || used !== fts.query
      ? { items, size: items.length, betanyc: { note: localSearchNote(used) } }
      : { items, size: items.length };
  });
}

export function localListBills(sessionYear: number, limit = 25, offset = 0) {
  return many("SELECT raw_json FROM bills WHERE session_year=? ORDER BY published_date DESC LIMIT ? OFFSET ?", sessionOf(sessionYear), limit, offset);
}

// ─── Laws ─────────────────────────────────────────────────────────────────────

export async function localListLaws(): Promise<Record<string, unknown>[] | null> {
  return (await many("SELECT raw_json FROM law_trees ORDER BY law_id"))?.items ?? null;
}

export function localGetLawTree(lawId: string): Promise<Record<string, unknown> | null> {
  // raw_json in law_trees holds the law *list item* (id/name/type), not the
  // document tree — returning it here used to serve a stub instead of the
  // actual table of contents. The real tree lives in tree_json (populated by
  // fetch-data.js since 2026-07). If it's absent (older corpus or column
  // missing), return null so the server falls through to the live API.
  return query((db) => {
    const row = db.prepare("SELECT tree_json FROM law_trees WHERE law_id=? LIMIT 1").get(lawId.toUpperCase()) as
      | { tree_json: string | null }
      | undefined;
    return row?.tree_json ? JSON.parse(row.tree_json) : null;
  });
}

export function localGetLawSection(lawId: string, locationId: string) {
  // has_text=0 (synced without --include-law-text) → null, so the text comes from the API.
  return one("SELECT raw_json, has_text FROM law_sections WHERE law_id=? AND location_id=? LIMIT 1", lawId.toUpperCase(), locationId);
}

// ─── Members ──────────────────────────────────────────────────────────────────
//
// Rows are read as of the session asked (members.ts forSession): a full row (#81) already is; an
// older summary row may hold a later session's record, and then says so. List rows are summaries
// (memberSummary). member_sessions (#81, written by scripts/lib/members.js) adds when BetaNYC saw a
// member stop serving; an older corpus without it still answers.

type MemberRow = { raw_json: string; session_year: number; left_observed_at?: string | null; chamber?: string | null; full_name?: string | null };

/** The members table's full_name column, or NULL in an older corpus without it (#17). */
function fullNameCol(db: any, alias = ""): string {
  const cols = (db.prepare("PRAGMA table_info(members)").all() as Array<{ name: string }>).map((c) => c.name);
  return cols.includes("full_name") ? `${alias}full_name` : "NULL AS full_name";
}

/**
 * A member summary with `chamber` and `fullName` filled from the row's own columns when the member
 * record lacks them (an older summary row holds neither; bench 2026-12-23, #125 QA), naming the
 * fields it filled in `betanyc.filled`. The Senate's own fields win.
 */
function filledFromRow(out: Record<string, any>, r: { chamber?: string | null; full_name?: string | null }): Record<string, any> {
  const filled: string[] = [];
  if (out.chamber == null && r.chamber != null) { out.chamber = r.chamber; filled.push("chamber"); }
  if (out.fullName == null && r.full_name != null) { out.fullName = r.full_name; filled.push("fullName"); }
  return filled.length ? { ...out, betanyc: { ...(out.betanyc ?? {}), filled } } : out;
}

function hasTable(db: any, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/** What a member list says when it filled sessions served or lacks an incumbent flag (bench loop 2). */
const SUMMARY_SERVICE_NOTE =
  "A row whose betanyc.filled names sessionYearsServed lists the sessions this server's local copy holds " +
  "for the member (as get_member_profile does); the member may have served earlier ones. A row whose " +
  "betanyc.left_out names incumbent has no such flag in the local record: whether the member still serves " +
  "is not known from it (get_member_profile, or the member's page on nysenate.gov or nyassembly.gov).";

/**
 * A summary row with what an older summary record lacks (bench loop 2): sessionYearsServed filled
 * from the sessions the local copy holds for the member, named in betanyc.filled; a missing
 * incumbent flag said in betanyc.left_out, never guessed. The Senate's own fields win.
 */
function withService(db: any, row: Record<string, any>): Record<string, any> {
  const b: Record<string, any> = { ...(row.betanyc ?? {}) };
  if (!Array.isArray(row.sessionYearsServed) && row.memberId != null && row.chamber != null) {
    const years = (db.prepare("SELECT DISTINCT session_year FROM members WHERE member_id=? AND chamber=? ORDER BY session_year")
      .all(row.memberId, String(row.chamber).toUpperCase()) as Array<{ session_year: number }>).map((r) => r.session_year);
    if (years.length) { row.sessionYearsServed = years; b.filled = [...(b.filled ?? []), "sessionYearsServed"]; }
  }
  if (typeof row.incumbent !== "boolean") b.left_out = "incumbent: this member's record in the local copy has no such flag";
  return Object.keys(b).length ? { ...row, betanyc: b } : row;
}

/** The list note for rows withService changed, joined to `note`. */
function serviceNote(items: Array<Record<string, any>>, note?: string): string | undefined {
  const touched = items.some((i) => i.betanyc?.left_out || i.betanyc?.filled?.includes("sessionYearsServed"));
  return [note, touched ? SUMMARY_SERVICE_NOTE : undefined].filter(Boolean).join(" ") || undefined;
}

function summaryRows(db: any, rows: MemberRow[]): Rows & { betanyc?: { note: string } } {
  const current = currentSession();
  const items = rows.map((r) => {
    const row = withService(db, filledFromRow(memberSummary(JSON.parse(r.raw_json), r.session_year, current), r));
    if (row.incumbent === false && r.left_observed_at) row.betanyc = { ...(row.betanyc ?? {}), left_observed_at: r.left_observed_at };
    return row;
  });
  const former = items.some((i) => i.incumbent === false);
  const note = serviceNote(items, former ? FORMER_MEMBERS_NOTE : undefined);
  return note ? { items, size: items.length, betanyc: { note } } : { items, size: items.length };
}

/** The current session, read at call time by the New York date (a test can fix the clock). */
function currentSession(): number {
  return currentSessionYear(new Date());
}

export function localListMembers(sessionYear: number, chamber: string, limit = 100, offset = 0) {
  return query((db) => {
    const seen = hasTable(db, "member_sessions");
    const rows = db.prepare(
      `SELECT m.raw_json, m.session_year, m.chamber, ${fullNameCol(db, "m.")}, ${seen ? "ms.left_observed_at" : "NULL AS left_observed_at"}
       FROM members m
       ${seen ? "LEFT JOIN member_sessions ms ON ms.member_id=m.member_id AND ms.chamber=m.chamber AND ms.session_year=m.session_year AND ms.district=m.district" : ""}
       WHERE m.session_year=? AND m.chamber=? ORDER BY m.short_name LIMIT ? OFFSET ?`
    ).all(sessionOf(sessionYear), chamber.toUpperCase(), limit, offset) as MemberRow[];
    return summaryRows(db, rows);
  });
}

/**
 * Who held a seat in one session (#82): every member with a row for that chamber, session and
 * district, oldest first (when BetaNYC first saw them, then the API's session record number, which
 * it assigns in order). Two or more rows mean the seat changed hands mid-session, and the answer
 * says so. When no row is marked as serving now, a later session holding the seat is named, so the
 * hint points forward (#82: AD-90's member is filed under 2027).
 */
export function localDistrictMembers(sessionYear: number, chamber: string, district: number) {
  return query((db) => {
    const year = sessionOf(sessionYear);
    const ch = chamber.toUpperCase();
    const seen = hasTable(db, "member_sessions");
    const rows = (seen
      ? db.prepare(
          `SELECT m.raw_json, m.session_year, m.chamber, ${fullNameCol(db, "m.")}, ms.left_observed_at FROM member_sessions ms
           JOIN members m ON m.member_id=ms.member_id AND m.chamber=ms.chamber AND m.session_year=ms.session_year
           WHERE ms.chamber=? AND ms.session_year=? AND ms.district=?
           ORDER BY ms.first_seen_at, ms.session_member_id, m.member_id`
        ).all(ch, year, district)
      : db.prepare(
          `SELECT raw_json, session_year, chamber, ${fullNameCol(db)}, NULL AS left_observed_at FROM members
           WHERE chamber=? AND session_year=? AND district=?
           ORDER BY json_extract(raw_json, '$.sessionMemberId'), member_id`
        ).all(ch, year, district)) as MemberRow[];
    const out: Rows & { betanyc?: Record<string, unknown> } = summaryRows(db, rows);
    const notes: string[] = out.betanyc?.note ? [String(out.betanyc.note)] : [];
    if (rows.length > 1) notes.push(midSessionNote(rows.length, ch, district, year));
    if (year >= currentSession() && !out.items.some((i) => i.incumbent === true)) {
      const later = db.prepare(
        `SELECT session_year, short_name, member_id FROM members WHERE chamber=? AND district=? AND session_year>?
         ORDER BY session_year LIMIT 1`
      ).get(ch, district, year) as { session_year: number; short_name: string; member_id: number } | undefined;
      if (later) {
        notes.push(`No member in this session's rows is marked as serving now. The API files ${later.short_name} ` +
          `(memberId ${later.member_id}) for this seat under session ${later.session_year}: ask with session_year ${later.session_year}.`);
      }
    }
    return notes.length ? { ...out, betanyc: { note: notes.join(" ") } } : out;
  });
}

export function localGetMember(sessionYear: number, chamber: string, memberId: number) {
  return query((db) => {
    const year = sessionOf(sessionYear);
    const row = db.prepare(`SELECT raw_json, chamber, ${fullNameCol(db)} FROM members WHERE session_year=? AND chamber=? AND member_id=? LIMIT 1`)
      .get(year, chamber.toUpperCase(), memberId) as { raw_json: string; chamber: string; full_name: string | null } | undefined;
    if (!row) return null;
    const raw = JSON.parse(row.raw_json);
    const out = filledFromRow(forSession(raw, year, currentSession()), row);
    // A summary row has no contact details or sessions served (#125 QA): say so, never leave it to look complete.
    if (!raw.person && !raw.service) {
      const note = "This member's record in the local copy is a summary: it has no contact details, " +
        "sessions served or session map. get_member_profile gives what BetaNYC has about the member; " +
        "the member's page on nysenate.gov or nyassembly.gov has contact details.";
      out.betanyc = { ...(out.betanyc ?? {}), left_out: note };
    }
    return out;
  });
}

/** The member row's own full_name column (#125 QA): an older summary row's raw record has no
 * fullName or chamber, but the row still carries the name. Null when the copy has none. */
export function localMemberFullName(sessionYear: number, chamber: string, memberId: number): Promise<string | null> {
  return query((db) => {
    const row = db.prepare("SELECT full_name FROM members WHERE session_year=? AND chamber=? AND member_id=? LIMIT 1")
      .get(sessionOf(sessionYear), chamber.toUpperCase(), memberId) as { full_name?: string | null } | undefined;
    return row?.full_name ?? null;
  });
}

/** The sessions the local copy has for a member, newest first (for a hint when the one asked is missing). */
export function localMemberSessions(chamber: string, memberId: number): Promise<number[] | null> {
  return query((db) =>
    (db.prepare("SELECT session_year FROM members WHERE chamber=? AND member_id=? ORDER BY session_year DESC")
      .all(chamber.toUpperCase(), memberId) as Array<{ session_year: number }>).map((r) => r.session_year)
  );
}

/** The newest session after `sessionYear` with a local name match (search_members' forward hint, #82). */
export function localLaterMatch(term: string, sessionYear: number, chamber?: string): Promise<number | null> {
  return query((db) => {
    const cols = (db.prepare("PRAGMA table_info(members)").all() as Array<{ name: string }>).map((c) => c.name);
    const pattern = `%${term.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const nameWhere = cols.includes("full_name")
      ? "(short_name LIKE ? ESCAPE '\\' OR full_name LIKE ? ESCAPE '\\')"
      : "short_name LIKE ? ESCAPE '\\'";
    const params: unknown[] = cols.includes("full_name") ? [pattern, pattern] : [pattern];
    const row = db.prepare(
      `SELECT max(session_year) AS y FROM members WHERE ${nameWhere} AND session_year > ?${chamber ? " AND chamber = ?" : ""}`
    ).get(...params, sessionOf(sessionYear), ...(chamber ? [chamber.toUpperCase()] : [])) as { y: number | null };
    return row?.y ?? null;
  });
}

/**
 * Name search over the local members table (issue #17).
 *
 * A case-insensitive substring match on short_name and, when the corpus has it,
 * full_name (backfilled from bill sponsor blocks by the corpus scripts). Unlike
 * the live API, `chamber` and `sessionYear` are applied here in SQL, so they
 * always filter. Every row carries `chamber` and `fullName` — the two fields a
 * caller needs to tell Kristen Gonzalez (SD 59) from Jessica Gonzalez-Rojas
 * (AD 34) without a follow-up lookup per candidate.
 *
 * This is NOT ElasticSearch: a field query such as `districtCode:20` matches
 * nothing here and, with an API key, falls through to the live search.
 */
export function localSearchMembers(
  term: string,
  sessionYear?: number,
  chamber?: string,
  limit = 25,
  offset = 0
): Promise<Rows | null> {
  return query((db) => {
    const cols = (db.prepare("PRAGMA table_info(members)").all() as Array<{ name: string }>)
      .map((c) => c.name);
    const hasFullName = cols.includes("full_name");
    // Escape LIKE wildcards so a literal % or _ in a name is matched literally.
    const pattern = `%${term.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const where = [
      hasFullName
        ? "(short_name LIKE ? ESCAPE '\\' OR full_name LIKE ? ESCAPE '\\')"
        : "short_name LIKE ? ESCAPE '\\'",
    ];
    const params: unknown[] = hasFullName ? [pattern, pattern] : [pattern];
    if (sessionYear) {
      where.push("session_year = ?");
      params.push(sessionOf(sessionYear));
    }
    if (chamber) {
      where.push("chamber = ?");
      params.push(chamber.toUpperCase());
    }
    const rows = db
      .prepare(
        `SELECT raw_json, session_year, chamber, ${hasFullName ? "full_name" : "NULL AS full_name"}
         FROM members WHERE ${where.join(" AND ")}
         ORDER BY session_year DESC, short_name LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<{ raw_json: string; session_year: number; chamber: string; full_name: string | null }>;
    // Rows are summaries read as of their session (memberSummary), so `incumbent` shows where the
    // API gave it (#82: the answer used to come from a copy without it). The Senate's own fields
    // win. BetaNYC fills `chamber` and `fullName` only when the member record lacks them (fullName
    // from the member's most recent sponsored bill), and names the fields it filled in
    // `betanyc.filled`.
    const current = currentSession();
    const items = rows.map((r) => withService(db, filledFromRow(memberSummary(JSON.parse(r.raw_json), r.session_year, current), r)));
    const former = items.some((i) => i.incumbent === false);
    const note = serviceNote(items, former ? FORMER_MEMBERS_NOTE : undefined);
    return note ? { items, size: items.length, betanyc: { note } } : { items, size: items.length };
  });
}

// ─── Committees ───────────────────────────────────────────────────────────────

/** Committees as the list endpoint gives them (name, session, reference date): rows saved since #72
 * are full records, with every member, far bigger than a list item. */
export function localListCommittees(sessionYear: number, chamber: string, limit = 100, offset = 0) {
  return manyAs(committeeListRow, "SELECT raw_json FROM committees WHERE session_year=? AND chamber=? ORDER BY name LIMIT ? OFFSET ?", sessionOf(sessionYear), chamber.toUpperCase(), limit, offset);
}

export function localGetCommittee(sessionYear: number, chamber: string, name: string) {
  // The API matches a committee name without case (recorded: /committees/2025/senate/finance).
  return oneDetailed("committee", "committees", "session_year=? AND chamber=? AND name=? COLLATE NOCASE", sessionOf(sessionYear), chamber.toUpperCase(), name);
}

// ─── Agendas ──────────────────────────────────────────────────────────────────

/** Agendas as /agendas/{year} gives them: a full row (sync, --detail) loses its committee agendas here. */
export function localListAgendas(year: number, limit = 50, offset = 0) {
  return manyAs(agendaListRow, "SELECT raw_json FROM agendas WHERE year=? ORDER BY agenda_no DESC LIMIT ? OFFSET ?", year, limit, offset);
}

export function localGetAgenda(year: number, agendaNo: number) {
  return oneDetailed("agenda", "agendas", "year=? AND agenda_no=?", year, agendaNo);
}

/**
 * Senate committee meetings in [from, to], from the full agendas in the copy: one per notice (the
 * agenda, or an addendum to it), with the newer notices for that committee. `summaries`: agendas for those weeks the copy has
 * only a summary of, so their meetings cannot be listed. Null with no copy, or none of the agendas in it.
 */
export function localSenateMeetings(from: string, to: string) {
  return queryCorpus((db) => {
    if (!db.prepare("SELECT 1 FROM agendas LIMIT 1").get()) return null;
    // Six months back: an addendum can move a meeting weeks past its agenda's own week.
    const rows = db.prepare(
      "SELECT year, agenda_no, raw_json, week_of BETWEEN date(?, '-6 days') AND ? AS this_week FROM agendas WHERE week_of BETWEEN date(?, '-6 months') AND date(?, '+7 days') ORDER BY year, agenda_no"
    ).all(from, to, from, to) as Array<{ year: number; agenda_no: number; raw_json: string; this_week: number }>;
    const items: Array<Record<string, unknown> & { date: string; kind: string }> = [];
    const summaries: string[] = [];
    for (const r of rows) {
      const committees = JSON.parse(r.raw_json).committeeAgendas?.items;
      if (!Array.isArray(committees)) {
        // A week's meetings are in the seven days from week_of.
        if (r.this_week) summaries.push(`${r.year} no. ${r.agenda_no}`);
        continue;
      }
      for (const c of committees) {
        // Rules can meet every day of a week, each day its own addendum; another committee's addendum can
        // move or postpone the meeting, which only its notes say. So each notice is listed, never merged.
        const notices = ((c.addenda?.items ?? []) as any[])
          .map((a) => ({ a, at: String(a.meeting?.meetingDateTime ?? ""), published: String(a.modifiedDateTime ?? ""), rank: addendumRank(a.addendumId) }))
          // By letter, not by date: the Senate can edit the first agenda after it posts an addendum.
          .sort((x, y) => x.rank[0] - y.rank[0] || (x.rank[1] < y.rank[1] ? -1 : 1));
        notices.forEach(({ a, at, published }, i) => {
          const [date, time] = at.split("T");
          if (!date || date < from || date > to) return;
          const notes = String(a.meeting.notes ?? "").trim();
          const newer = notices.slice(i + 1).map((n) => ({ addendum: n.a.addendumId || null, date: n.at.slice(0, 10) || null }));
          items.push({
            kind: "senate_committee_meeting",
            date,
            time: !time || time.startsWith("00:00") ? null : time.slice(0, 5), // midnight: the agenda gives no time
            committee: c.committeeId?.name ?? null,
            chair: a.meeting.chair || null,
            place: a.meeting.location || null,
            notes: notes.length > 600 ? `${notes.slice(0, 600)}… (get_agenda has the rest)` : notes || null,
            billCount: a.bills?.items?.length ?? 0,
            agendaId: { year: r.year, number: r.agenda_no },
            addendum: a.addendumId || null,
            published: published || null,
            ...(newer.length ? { newerNotices: newer } : {}),
          });
        });
      }
    }
    return { items, summaries };
  });
}

// ─── Calendars ────────────────────────────────────────────────────────────────

/** Calendars as /calendars/{year} gives them: a full row (sync, --detail) loses its entries here. */
export function localListCalendars(year: number, limit = 50, offset = 0) {
  return manyAs(calendarListRow, "SELECT raw_json FROM calendars WHERE year=? ORDER BY calendar_no DESC LIMIT ? OFFSET ?", year, limit, offset);
}

export function localGetCalendar(year: number, calendarNo: number) {
  return oneDetailed("calendar", "calendars", "year=? AND calendar_no=?", year, calendarNo);
}

// ─── Transcripts ──────────────────────────────────────────────────────────────
// Transcript rows synced without text (has_text=0) fall through to the API.

export function localListFloorTranscripts(year: number, limit = 50, offset = 0) {
  return many("SELECT raw_json FROM floor_transcripts WHERE year=? ORDER BY date_time DESC LIMIT ? OFFSET ?", year, limit, offset);
}

export function localGetFloorTranscript(dateTime: string) {
  return one("SELECT raw_json, has_text FROM floor_transcripts WHERE date_time=? LIMIT 1", dateTime);
}

export function localListHearingTranscripts(year: number, limit = 50, offset = 0) {
  // hearing_transcripts has no date column: the hearing's date is in raw_json, but only for a
  // row saved from a full hearing (the sync, or --include-transcript-text). A row from the list
  // has { id, filename } only, so it sorts by id (the API numbers hearings as it adds them).
  // ORDER BY date failed ("no such column"), query() returned null, and the copy's hearings
  // were never listed.
  return many(
    "SELECT raw_json FROM hearing_transcripts WHERE year=? " +
      "ORDER BY json_extract(raw_json, '$.date') DESC, json_extract(raw_json, '$.id') DESC, filename DESC LIMIT ? OFFSET ?",
    year, limit, offset
  );
}

export function localGetHearingTranscript(filename: string) {
  return one("SELECT raw_json, has_text FROM hearing_transcripts WHERE filename=? LIMIT 1", filename);
}

// ─── Districts (#102) ─────────────────────────────────────────────────────────
// The NYS GIS Clearinghouse district layers, saved by scripts/fetch-districts.js into table
// `districts`. A corpus without that table answers null here, as with no corpus at all.

/** One district row without its geometry. */
export type DistrictRow = {
  chamber: string;
  district: number;
  name: string | null;
  party: string | null;
  phone: string | null;
  email: string | null;
  district_phone: string | null;
  address: string | null;
  address2: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  layer_edited_at: string | null;
  fetched_at: string;
  source_url: string;
};

const DISTRICT_COLS =
  "chamber, district, name, party, phone, email, district_phone, address, address2, city, state, zip, layer_edited_at, fetched_at, source_url";

/** Districts whose bounding box holds the point, with their geometry JSON. null: no districts table. */
export function localDistrictCandidates(lon: number, lat: number): Promise<Array<DistrictRow & { geometry_json: string }> | null> {
  return query((db) =>
    db
      .prepare(`SELECT ${DISTRICT_COLS}, geometry_json FROM districts WHERE ? BETWEEN min_lon AND max_lon AND ? BETWEEN min_lat AND max_lat ORDER BY chamber, district`)
      .all(lon, lat)
  );
}

/** Every district row without geometry (213 rows), for matching member rows. null: no table. */
export function localDistrictRows(): Promise<DistrictRow[] | null> {
  return query((db) => db.prepare(`SELECT ${DISTRICT_COLS} FROM districts`).all());
}

/** The members table's rows for one seat in one session (chamber upper-case, as stored). */
export function localSeatMembers(
  sessionYear: number,
  chamber: string,
  district: number
): Promise<Array<{ member_id: number; short_name: string | null; full_name: string | null; raw_json: string }> | null> {
  return query((db) =>
    db
      .prepare("SELECT member_id, short_name, full_name, raw_json FROM members WHERE session_year=? AND chamber=? AND district=? ORDER BY short_name")
      .all(sessionOf(sessionYear), chamber.toUpperCase(), district)
  );
}

// ─── Lobbying (COELIG registrations, #101) ────────────────────────────────────
// Built by scripts/fetch-lobbying.js into lobbying_filings, lobbying_bill_refs and
// lobbying_sessions. Read only here; a copy without those tables answers null.

export interface LobbyingSession {
  session_year: number;
  dataset_id: string;
  reporting_year: string;
  rows_total: number;
  rows_naming_bills: number;
  downloaded_at: string;
  source_updated_at: string | null;
}

export interface LobbyingRow {
  form_submission_id: string;
  dataset_id: string;
  reporting_year: string | null;
  filing_type: string | null;
  principal_lobbyist: string | null;
  contractual_client: string | null;
  beneficial_client: string | null;
  relationship_type: string | null;
  contract_start: string | null;
  contract_end: string | null;
  focus_text: string | null;
  government_body: string | null;
  party_name: string | null;
  print_no: string;
}

/** The sessions the copy holds lobbying registrations for; null when it has none (no table). */
export function localLobbyingSessions(): Promise<LobbyingSession[] | null> {
  return query((db) => db.prepare("SELECT * FROM lobbying_sessions ORDER BY session_year").all() as LobbyingSession[]);
}

/**
 * The registrations that name a bill, any version, in one session: every row of the filings on
 * this page (filings ordered by form submission ID, newest first), and how many filings there
 * are in all. `base` is the base print number (S568, not S568B).
 */
export function localBillLobbying(
  session: number,
  base: string,
  limit: number,
  offset: number
): Promise<{ total: number; rows: LobbyingRow[] } | null> {
  return query((db) => {
    const total = (db.prepare(
      `SELECT COUNT(DISTINCT f.form_submission_id) AS n FROM lobbying_bill_refs r
       JOIN lobbying_filings f ON f.id = r.filing_id
       WHERE r.session_year = ? AND r.base_print_no = ?`
    ).get(session, base) as { n: number }).n;
    const rows = db.prepare(
      `WITH page AS (
         SELECT DISTINCT f.form_submission_id AS id FROM lobbying_bill_refs r
         JOIN lobbying_filings f ON f.id = r.filing_id
         WHERE r.session_year = ? AND r.base_print_no = ?
         ORDER BY CAST(f.form_submission_id AS INTEGER) DESC LIMIT ? OFFSET ?
       )
       SELECT f.form_submission_id, f.dataset_id, f.reporting_year, f.filing_type, f.principal_lobbyist,
              f.contractual_client, f.beneficial_client, f.relationship_type, f.contract_start, f.contract_end,
              f.focus_text, f.government_body, f.party_name, r.print_no
       FROM lobbying_bill_refs r JOIN lobbying_filings f ON f.id = r.filing_id
       WHERE r.session_year = ? AND r.base_print_no = ? AND f.form_submission_id IN (SELECT id FROM page)
       ORDER BY CAST(f.form_submission_id AS INTEGER) DESC, f.id`
    ).all(session, base, limit, offset, session, base) as LobbyingRow[];
    return { total, rows };
  });
}

// ─── Assembly floor transcripts (#97) ─────────────────────────────────────────
// Built by scripts/fetch-assembly-transcripts.js from www2.assembly.state.ny.us; not in the API.
// A copy built before #97 has no such tables: every lookup here then returns null.

/** A file's row as the tools give it (no text). */
export type AssemblyTranscriptRow = {
  session: number;
  date: string;
  fileName: string;
  headerDate: string | null;
  htmlUrl: string;
  pdfUrl: string | null;
  readAt: string | null;
  checkedAt: string | null;
  byteSize: number | null;
  hasText: boolean;
  bills: number;
};

const ASM_COLS = `session, date, file_name, header_date, html_url, pdf_url, fetched_at, checked_at, byte_size, has_text, anchors_json`;

function asmRow(r: Row): AssemblyTranscriptRow {
  let bills = 0;
  try {
    bills = r.anchors_json ? (JSON.parse(r.anchors_json) as unknown[]).length : 0;
  } catch {
    bills = 0;
  }
  return {
    session: r.session, date: r.date, fileName: r.file_name, headerDate: r.header_date ?? null,
    htmlUrl: r.html_url, pdfUrl: r.pdf_url ?? null, readAt: r.fetched_at ?? null, checkedAt: r.checked_at ?? null,
    byteSize: r.byte_size ?? null, hasText: Boolean(r.has_text), bills,
  };
}

/** How many Assembly transcript files the copy has read, and the newest read time; null when the
 * copy has no Assembly transcript table (no copy, or one built before #97). */
export function localAssemblyTranscriptStatus(): Promise<{ files: number; lastRead: string | null } | null> {
  return query((db) => {
    const r = db.prepare("SELECT COUNT(*) AS n, MAX(fetched_at) AS last FROM assembly_transcripts WHERE fetched_at IS NOT NULL").get() as Row;
    return { files: r.n as number, lastRead: (r.last as string) ?? null };
  });
}

/** The files read for a calendar year, newest first. */
export function localListAssemblyTranscripts(year: number, limit = 50, offset = 0): Promise<{ items: AssemblyTranscriptRow[]; size: number } | null> {
  return query((db) => {
    const rows = db.prepare(
      `SELECT ${ASM_COLS} FROM assembly_transcripts WHERE fetched_at IS NOT NULL AND substr(date, 1, 4) = ?
       ORDER BY date DESC, file_name DESC LIMIT ? OFFSET ?`
    ).all(String(year), limit, offset) as Row[];
    const items = rows.map(asmRow);
    return { items, size: items.length };
  });
}

/** One read file by its date (YYYY-MM-DD) or file name (M-D-YY), with its anchors and text. */
export function localGetAssemblyTranscript(key: string): Promise<
  (AssemblyTranscriptRow & { anchors: Array<{ anchor: string; printNo: string | null; textOffset: number | null }>; text: string | null }) | null
> {
  return query((db) => {
    const r = db.prepare(
      `SELECT ${ASM_COLS}, text FROM assembly_transcripts WHERE fetched_at IS NOT NULL AND (date = ? OR file_name = ?)
       ORDER BY session DESC LIMIT 1`
    ).get(key, key) as Row | undefined;
    if (!r) return null;
    let anchors: Array<{ anchor: string; printNo: string | null; textOffset: number | null }> = [];
    try {
      anchors = (JSON.parse(r.anchors_json ?? "[]") as Array<Record<string, unknown>>).map((a) => ({
        anchor: String(a.anchor), printNo: (a.printNo as string) ?? null, textOffset: (a.textOffset as number) ?? null,
      }));
    } catch {
      anchors = [];
    }
    return { ...asmRow(r), anchors, text: r.has_text ? (r.text as string) : null };
  });
}

/** One mention of a bill in an Assembly floor transcript (links only for video). */
export type AssemblyBillMention = {
  date: string;
  fileName: string;
  session: number;
  source: "bill-page" | "transcript-anchor";
  anchor: string | null;
  htmlUrl: string;
  pdfUrl: string | null;
  videoUrl: string | null;
  videoOffset: string | null;
  read: boolean;
  passage: string | null;
};

/** Every mention of a bill (base print number, session) in the Assembly transcripts the copy
 * knows of, from bill-page links and from anchors in files read, oldest first. `passageChars`:
 * how much text after the anchor to give, when the copy keeps the file's text. */
export function localAssemblyBillMentions(printNo: string, session: number, passageChars = 600): Promise<AssemblyBillMention[] | null> {
  return query((db) => {
    const rows = db.prepare(
      `SELECT b.source, b.seq, b.anchor, b.text_offset, b.video_url, b.video_offset,
              t.session, t.date, t.file_name, t.html_url, t.pdf_url, t.fetched_at,
              CASE WHEN t.has_text = 1 AND b.text_offset IS NOT NULL THEN substr(t.text, b.text_offset + 1, ?) END AS passage
       FROM assembly_transcript_bills b
       JOIN assembly_transcripts t ON t.session = b.session AND t.file_name = b.file_name
       WHERE b.print_no = ? AND b.session = ?
       ORDER BY t.date, t.file_name, b.source, b.seq`
    ).all(passageChars, localPrintNo(printNo).replace(/^([A-Z])0+(?=\d)/, "$1"), sessionOf(session)) as Row[];
    return rows.map((r) => ({
      date: r.date, fileName: r.file_name, session: r.session, source: r.source, anchor: r.anchor ?? null,
      htmlUrl: r.html_url, pdfUrl: r.pdf_url ?? null, videoUrl: r.video_url ?? null, videoOffset: r.video_offset ?? null,
      read: r.fetched_at != null, passage: r.passage ?? null,
    }));
  });
}

// ─── Senate transcripts that mention a bill (#103) ────────────────────────────

/** How much of each calendar year the local copy covers for one kind of Senate transcript:
 * `listed`, the transcripts it lists (with or without text), and `withText`, those whose text it
 * holds. A year is covered only when every listed transcript has text (#202): a listing without
 * text, or no listing at all, is a gap the caller fills from the API or names. */
export type YearCoverage = { listed: number; withText: number };

function yearCoverage(db: any, table: string, years: number[]): Record<number, YearCoverage> {
  const st = db.prepare(`SELECT COUNT(*) AS listed, COALESCE(SUM(has_text = 1), 0) AS with_text FROM ${table} WHERE year = ?`);
  const out: Record<number, YearCoverage> = {};
  for (const y of years) {
    const r = st.get(y) as Row;
    out[y] = { listed: Number(r.listed), withText: Number(r.with_text) };
  }
  return out;
}

/** Transcripts with text in the local copy for these calendar years whose text holds `needle`
 * (a plain substring, such as a print number's digits) and that `confirm` accepts, with the
 * coverage of each year. Candidates are read one at a time in a stable order (date, then primary
 * key) and confirmed as they come, until `limit` are confirmed or none are left (#202, H7): a cap
 * on raw candidates could hide a real mention behind unrelated rows holding the same digits.
 * `confirm` returns true (a hit: kept whole, counts toward `limit`), "unconfirmed" (kept in
 * `unconfirmed` without its text; never counts) or false. `scanned`: candidates read;
 * `truncated`: true when it stopped at `limit` with candidates left unread. Null when the copy
 * cannot say. */
export function localTranscriptsContaining(
  kind: "floor" | "hearing",
  years: number[],
  needle: string,
  opts: { confirm?: (rec: Record<string, any>) => boolean | "unconfirmed"; limit?: number } = {}
): Promise<{ withText: number; perYear: Record<number, number>; coverage: Record<number, YearCoverage>; rows: Record<string, unknown>[]; unconfirmed: Record<string, unknown>[]; scanned: number; truncated: boolean } | null> {
  const table = kind === "floor" ? "floor_transcripts" : "hearing_transcripts";
  // The primary key alone (unique, indexed): no sort of whole transcripts before the first row.
  const order = kind === "floor" ? "date_time" : "filename";
  const limit = opts.limit ?? 200;
  const confirm = opts.confirm ?? (() => true);
  return query((db) => {
    const coverage = yearCoverage(db, table, years);
    const perYear = Object.fromEntries(years.map((y) => [y, coverage[y].withText]));
    const withText = years.reduce((n, y) => n + coverage[y].withText, 0);
    if (!withText) return { withText: 0, perYear, coverage, rows: [], unconfirmed: [], scanned: 0, truncated: false };
    const marks = years.map(() => "?").join(", ");
    // One ordered pass (an iterator), not repeated OFFSET pages that rescan the JSON.
    const it = db.prepare(
      `SELECT raw_json FROM ${table} WHERE has_text = 1 AND year IN (${marks}) AND instr(raw_json, ?) > 0 ORDER BY ${order}`
    ).iterate(...years, needle) as IterableIterator<Row>;
    const rows: Record<string, unknown>[] = [];
    const unconfirmed: Record<string, unknown>[] = [];
    let scanned = 0;
    let truncated = false;
    for (const r of it) {
      if (rows.length >= limit) { truncated = true; break; }
      scanned++;
      const rec = JSON.parse(r.raw_json);
      const v = confirm(rec);
      if (v === true) rows.push(rec);
      else if (v === "unconfirmed") { const { text: _t, ...rest } = rec; unconfirmed.push(rest); }
    }
    return { withText, perYear, coverage, rows, unconfirmed, scanned, truncated };
  });
}

// ─── Video finder (#123) ──────────────────────────────────────────────────────

/** Senate floor transcripts the local copy lists for these days (YYYY-MM-DD), and how many it
 * lists for each of `years` (0: the copy cannot say whether a day had one). Null with no copy. */
export function localFloorTranscriptsOn(dates: string[], years: number[]): Promise<{ rows: Array<{ dateTime: string; sessionType: string | null }>; perYear: Record<number, number>; latest: Record<number, string | null> } | null> {
  return query((db) => {
    const perYear: Record<number, number> = {};
    const latest: Record<number, string | null> = {};
    for (const y of years) {
      const r = db.prepare("SELECT COUNT(*) AS n, MAX(date_time) AS latest FROM floor_transcripts WHERE year = ?").get(y) as Row;
      perYear[y] = r.n as number;
      latest[y] = (r.latest as string | null) ?? null;
    }
    const rows: Array<{ dateTime: string; sessionType: string | null }> = [];
    const st = db.prepare("SELECT raw_json FROM floor_transcripts WHERE substr(date_time, 1, 10) = ? ORDER BY date_time");
    for (const d of [...new Set(dates)]) {
      for (const r of st.all(d) as Row[]) {
        const rec = JSON.parse(r.raw_json);
        rows.push({ dateTime: String(rec.dateTime), sessionType: rec.sessionType ?? null });
      }
    }
    return { rows, perYear, latest };
  });
}

/** The floor calendar dates the local copy has for these Senate calendars ({ year, calendarNumber }). */
export function localCalendarDates(cals: Array<{ year: number; calendarNumber: number }>): Promise<Array<{ year: number; calendarNumber: number; date: string }> | null> {
  return query((db) => {
    const st = db.prepare("SELECT cal_date FROM calendars WHERE year = ? AND calendar_no = ?");
    const out: Array<{ year: number; calendarNumber: number; date: string }> = [];
    for (const c of cals) {
      const r = st.get(c.year, c.calendarNumber) as Row | undefined;
      if (r?.cal_date) out.push({ ...c, date: String(r.cal_date).slice(0, 10) });
    }
    return out;
  });
}

/** Senate floor calendars the local copy has dated on one day. */
export function localCalendarsOn(date: string): Promise<Array<{ year: number; calendarNumber: number }> | null> {
  return query((db) => (db.prepare("SELECT year, calendar_no FROM calendars WHERE substr(cal_date, 1, 10) = ? ORDER BY calendar_no").all(date) as Row[])
    .map((r) => ({ year: r.year as number, calendarNumber: r.calendar_no as number })));
}

/** The Assembly floor transcript files the copy knows for one day (read or only linked), with
 * the Granicus links bill pages gave for that file (links only; never fetched). */
export function localAssemblyFloorOn(date: string): Promise<Array<{ session: number; fileName: string; htmlUrl: string; pdfUrl: string | null; read: boolean; videoUrls: string[] }> | null> {
  return query((db) => {
    const files = db.prepare("SELECT session, file_name, html_url, pdf_url, fetched_at FROM assembly_transcripts WHERE date = ? ORDER BY session DESC, file_name").all(date) as Row[];
    const vids = db.prepare("SELECT DISTINCT video_url FROM assembly_transcript_bills WHERE session = ? AND file_name = ? AND video_url IS NOT NULL ORDER BY video_url");
    return files.map((f) => ({
      session: f.session, fileName: f.file_name, htmlUrl: f.html_url, pdfUrl: f.pdf_url ?? null, read: f.fetched_at != null,
      videoUrls: (vids.all(f.session, f.file_name) as Row[]).map((v) => String(v.video_url)),
    }));
  });
}

// ─── A member's bills (#124) ──────────────────────────────────────────────────

/** Bills in a session whose prime sponsor is this member, from the local copy: every row keeps
 * its sponsor, summary or full. Senate and Assembly bills only unless `resolutions`. Ordered by
 * chamber letter, then number. Null when the copy cannot say. */
export function localMemberBills(sessionYear: number, memberId: number, resolutions: boolean, limit: number, offset: number): Promise<{ items: Record<string, unknown>[]; total: number } | null> {
  return query((db) => {
    const where = `session_year = ? AND json_extract(raw_json, '$.sponsor.member.memberId') = ?${resolutions ? "" : " AND substr(print_no, 1, 1) IN ('S', 'A')"}`;
    const session = sessionOf(sessionYear);
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM bills WHERE ${where}`).get(session, memberId) as Row).n as number;
    const rows = db.prepare(
      `SELECT raw_json FROM bills WHERE ${where} ORDER BY substr(print_no, 1, 1), CAST(substr(print_no, 2) AS INTEGER) LIMIT ? OFFSET ?`
    ).all(session, memberId, limit, offset) as Row[];
    return { items: rows.map((r) => JSON.parse(r.raw_json)), total };
  });
}

/** Whether the local copy holds any bill rows for a session (an empty answer means something only then). */
export function localHasBills(sessionYear: number): Promise<boolean | null> {
  return query((db) => Boolean(db.prepare("SELECT 1 FROM bills WHERE session_year = ? LIMIT 1").get(sessionOf(sessionYear))));
}

// ─── Member profile (#125) ────────────────────────────────────────────────────

/** The Senate committees of a session as the local copy keeps them (current versions), only
 * when the rows carry their members (`committeeMembers`); null otherwise. */
export function localCommitteesWithMembers(sessionYear: number, chamber: string): Promise<Record<string, unknown>[] | null> {
  return query((db) => {
    const rows = (db.prepare("SELECT raw_json FROM committees WHERE session_year = ? AND chamber = ? ORDER BY name").all(sessionOf(sessionYear), chamber.toUpperCase()) as Row[])
      .map((r) => JSON.parse(r.raw_json));
    return rows.length && rows.every((c) => c && typeof c === "object" && "committeeMembers" in c) ? rows : null;
  });
}

// ─── Remarks by speaker (#126) ────────────────────────────────────────────────

/** Senate transcripts with text for these calendar years whose raw record holds `needle` (a
 * speaker label in capitals, as transcripts print it), newest first, with how many have text at
 * all and each year's coverage (#202). Null when the copy cannot say. */
export function localTranscriptTexts(kind: "floor" | "hearing", years: number[], needle: string): Promise<{ withText: number; perYear: Record<number, number>; coverage: Record<number, YearCoverage>; rows: Record<string, unknown>[] } | null> {
  const table = kind === "floor" ? "floor_transcripts" : "hearing_transcripts";
  const order = kind === "floor" ? "date_time DESC" : "year DESC, filename DESC";
  return query((db) => {
    const coverage = yearCoverage(db, table, years);
    const perYear = Object.fromEntries(years.map((y) => [y, coverage[y].withText]));
    const withText = years.reduce((n, y) => n + coverage[y].withText, 0);
    if (!withText) return { withText: 0, perYear, coverage, rows: [] };
    const marks = years.map(() => "?").join(", ");
    const rows = (db.prepare(`SELECT raw_json FROM ${table} WHERE has_text = 1 AND year IN (${marks}) AND instr(raw_json, ?) > 0 ORDER BY ${order}`)
      .all(...years, needle) as Row[]).map((r) => JSON.parse(r.raw_json));
    return { withText, perYear, coverage, rows };
  });
}

/** Assembly floor transcripts with text in a session whose text holds `needle`, newest first,
 * and how many files of the session have text. Null when the copy has no Assembly transcripts. */
export function localAssemblyTranscriptTexts(session: number, needle: string): Promise<{ withText: number; rows: Array<{ date: string; fileName: string; htmlUrl: string; text: string }> } | null> {
  return query((db) => {
    const withText = (db.prepare("SELECT COUNT(*) AS n FROM assembly_transcripts WHERE session = ? AND has_text = 1").get(sessionOf(session)) as Row).n as number;
    if (!withText) return { withText: 0, rows: [] };
    const rows = db.prepare("SELECT date, file_name, html_url, text FROM assembly_transcripts WHERE session = ? AND has_text = 1 AND instr(text, ?) > 0 ORDER BY date DESC")
      .all(sessionOf(session), needle) as Row[];
    return { withText, rows: rows.map((r) => ({ date: r.date, fileName: r.file_name, htmlUrl: r.html_url, text: r.text })) };
  });
}
