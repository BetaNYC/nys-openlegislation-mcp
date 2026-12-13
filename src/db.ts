/**
 * Local SQLite corpus query layer for nys-openlegislation-mcp.
 *
 * If data/corpus.db does not exist, or if better-sqlite3 is unavailable,
 * all functions return null — the MCP server falls back to the live API.
 */

import { existsSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { toFts5 } from "./searchTerms.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
// NYS_CORPUS_DB overrides the corpus location; default is data/corpus.db in the package.
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(__dirname, "..", "data", "corpus.db");

// ─── DB handle (lazy singleton) ───────────────────────────────────────────────

type BetterSqlite3 = typeof import("better-sqlite3");
let DatabaseCtor: BetterSqlite3 | null = null;
let _db: ReturnType<BetterSqlite3> | null = null;

async function getDb(): Promise<ReturnType<BetterSqlite3> | null> {
  if (_db) return _db;
  if (!existsSync(DB_PATH)) return null;
  if (!DatabaseCtor) {
    try {
      const mod = await import("better-sqlite3");
      DatabaseCtor = mod.default as unknown as BetterSqlite3;
    } catch {
      return null; // better-sqlite3 not installed — pure API mode
    }
  }
  try {
    _db = new (DatabaseCtor as any)(DB_PATH, { readonly: true }) as ReturnType<BetterSqlite3>;
    return _db;
  } catch {
    return null;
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
  const db = await getDb();
  if (!db) return null;
  try {
    return fn(db);
  } catch {
    return null;
  }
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
  return query((db) => {
    const items = (db.prepare(sql).all(...params) as Row[]).map((r) => JSON.parse(r.raw_json));
    return { items, size: items.length };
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
  return year % 2 === 0 ? year - 1 : year;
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
  return one("SELECT raw_json FROM bills WHERE session_year=? AND print_no=? LIMIT 1", sessionOf(sessionYear), localPrintNo(printNo));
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
 * (a copy built before 3.0.2). */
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

export function localListMembers(sessionYear: number, chamber: string, limit = 100, offset = 0) {
  return many("SELECT raw_json FROM members WHERE session_year=? AND chamber=? ORDER BY short_name LIMIT ? OFFSET ?", sessionOf(sessionYear), chamber.toUpperCase(), limit, offset);
}

export function localGetMember(sessionYear: number, chamber: string, memberId: number) {
  return one("SELECT raw_json FROM members WHERE session_year=? AND chamber=? AND member_id=? LIMIT 1", sessionOf(sessionYear), chamber.toUpperCase(), memberId);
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
        `SELECT raw_json, chamber, ${hasFullName ? "full_name" : "NULL AS full_name"}
         FROM members WHERE ${where.join(" AND ")}
         ORDER BY session_year DESC, short_name LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<{ raw_json: string; chamber: string; full_name: string | null }>;
    // The Senate's own fields win. BetaNYC fills `chamber` and `fullName` only when the member
    // record lacks them (fullName from the member's most recent sponsored bill), and names the
    // fields it filled in `betanyc.filled`.
    const items = rows.map((r) => {
      const m = JSON.parse(r.raw_json);
      const filled: string[] = [];
      const out = { ...m };
      if (m.chamber == null && r.chamber != null) { out.chamber = r.chamber; filled.push("chamber"); }
      if (m.fullName == null && r.full_name != null) { out.fullName = r.full_name; filled.push("fullName"); }
      if (out.fullName === undefined) out.fullName = null;
      return filled.length ? { ...out, betanyc: { ...(m.betanyc ?? {}), filled } } : out;
    });
    return { items, size: items.length };
  });
}

// ─── Committees ───────────────────────────────────────────────────────────────

export function localListCommittees(sessionYear: number, chamber: string, limit = 100, offset = 0) {
  return many("SELECT raw_json FROM committees WHERE session_year=? AND chamber=? ORDER BY name LIMIT ? OFFSET ?", sessionOf(sessionYear), chamber.toUpperCase(), limit, offset);
}

export function localGetCommittee(sessionYear: number, chamber: string, name: string) {
  // The API matches a committee name without case (recorded: /committees/2025/senate/finance).
  return one("SELECT raw_json FROM committees WHERE session_year=? AND chamber=? AND name=? COLLATE NOCASE LIMIT 1", sessionOf(sessionYear), chamber.toUpperCase(), name);
}

// ─── Agendas ──────────────────────────────────────────────────────────────────

export function localListAgendas(year: number, limit = 50, offset = 0) {
  return many("SELECT raw_json FROM agendas WHERE year=? ORDER BY agenda_no DESC LIMIT ? OFFSET ?", year, limit, offset);
}

export function localGetAgenda(year: number, agendaNo: number) {
  return one("SELECT raw_json FROM agendas WHERE year=? AND agenda_no=? LIMIT 1", year, agendaNo);
}

// ─── Calendars ────────────────────────────────────────────────────────────────

export function localListCalendars(year: number, limit = 50, offset = 0) {
  return many("SELECT raw_json FROM calendars WHERE year=? ORDER BY calendar_no DESC LIMIT ? OFFSET ?", year, limit, offset);
}

export function localGetCalendar(year: number, calendarNo: number) {
  return one("SELECT raw_json FROM calendars WHERE year=? AND calendar_no=? LIMIT 1", year, calendarNo);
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
