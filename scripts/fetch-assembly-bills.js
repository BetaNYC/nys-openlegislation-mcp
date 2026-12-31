#!/usr/bin/env node
/**
 * scripts/fetch-assembly-bills.js
 *
 * Assembly floor and committee votes (#95) and Assembly sponsor memos (#96) from nyassembly.gov
 * bill pages, into the local corpus. The Senate's Open Legislation API has neither. Build time
 * only: the MCP server never reads nyassembly.gov; it reads what this script stored.
 *
 * Which bills:
 *   (default)            bills the sync stored since --since (bills.last_updated) whose API record
 *                        shows the bill in the Assembly (an Assembly bill, or an Assembly status,
 *                        milestone or action).
 *   --backfill --session=YYYY
 *                        that session's bills that passed the Assembly, in print-number order.
 *                        Resumable: a bill already read is skipped, so nightly runs with --limit
 *                        work through the session (about 1,850 bills in 2025-26) a part at a time.
 *   --late-transcripts   one bill for each floor vote day of the last 194 days with no floor transcript
 *                        link yet (#203): the Assembly posts a transcript a median 15 days late, and up to
 *                        173, after the bill's page was read. The page's links are stored as always, and
 *                        scripts/fetch-assembly-transcripts.js then reads the file (it also tries every
 *                        linked file it could not read again, each run). A day is asked for once a week,
 *                        with another of its bills after a page that failed.
 * In the first two a bill read within --skip-days whose API record has not changed since is skipped.
 *
 * Usage:
 *   NYS_CORPUS_DB=data/corpus.db node scripts/fetch-assembly-bills.js [options]
 *
 * Options:
 *   --since=<ISO 8601>     Start of the window (default: sync_state.fetched_at_assembly_bills, the
 *                          start of the last complete run; else 2 days ago). Needs a zone.
 *   --backfill             Read passed bills of --session instead of the window.
 *   --late-transcripts     Read the pages that can show a late transcript instead of the window.
 *   --look-back-days=N     How far back --late-transcripts looks (default 194).
 *   --session=YYYY         The session for --backfill (an even year means the session it is in).
 *   --limit=N              Read at most N bills this run.
 *   --max-minutes=N        Start no new bill after N minutes (time box); the rest wait for the
 *                          next run.
 *   --skip-days=N          Skip a bill read within N days whose API record has not changed
 *                          (default 7; 180 with --backfill).
 *   --page-cache=<dir>     Keep each page read in <dir>, for scripts/cross-check-assembly.js in
 *                          the same job, so no page is read twice.
 *   --failed-dir=<dir>     Save a page that failed its parse contract here (default: --page-cache
 *                          /failed, else none).
 *   --dry-run              List the bills that would be read; read nothing.
 *
 * Every request goes through scripts/assembly/fetch.js: one at a time, at least 4 s apart across
 * processes (NYS_ASSEMBLY_LOCK_DIR), robots.txt obeyed, an honest User-Agent.
 *
 * Exit codes:
 *   0  done (a time box or --limit that left bills for the next run is still 0)
 *   1  could not run (bad argument, no corpus, a bug)
 *   2  stopped: nyassembly.gov answered 403, 429, a CAPTCHA or a challenge, or robots.txt said no.
 *      Every bill read before the stop is kept; nothing more was read.
 *   3  more than 5% of the pages read failed (and at least 3): the site may have changed.
 *      Every bill that parsed was written.
 *
 * sync_state.fetched_at_assembly_bills (New York time with offset) is set to the start of a
 * window run that read every bill it picked with no stop and no time box.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssemblyFetcher, USER_AGENT } from "./assembly/fetch.js";
import { ensureAssemblyTables, selectBills, selectLateTranscriptBills, sessionOf, LATE_TRANSCRIPT_DAYS } from "./lib/assembly-store.js";
import { ensureAssemblyTranscriptTables } from "./assembly/store-transcripts.js";
import { readBillPages, tooManyFailures } from "./lib/assembly-bills.js";
import { nyStamp, parseStoredSyncTime } from "./lib/ny-time.js";

const SCRIPT = "fetch-assembly-bills";
const log = (event, fields = {}) => console.log(JSON.stringify({ script: SCRIPT, event, at: new Date().toISOString(), ...fields }));
const fail = (message) => {
  console.error(`${SCRIPT}: ${message}`);
  process.exit(1);
};

const argv = process.argv.slice(2);
const opts = {};
for (const a of argv) {
  if (a === "--backfill" || a === "--late-transcripts" || a === "--dry-run") { opts[a.slice(2)] = true; continue; }
  const m = /^--(since|session|limit|max-minutes|skip-days|look-back-days|page-cache|failed-dir)=(.+)$/.exec(a);
  if (!m) fail(`unknown argument ${JSON.stringify(a)}`);
  opts[m[1]] = m[2];
}
const int = (name) => {
  if (opts[name] === undefined) return null;
  const n = Number(opts[name]);
  if (!Number.isInteger(n) || n < 0) fail(`--${name} must be a whole number`);
  return n;
};
const LIMIT = int("limit");
const MAX_MINUTES = int("max-minutes");
const SKIP_DAYS = int("skip-days") ?? (opts.backfill ? 180 : 7);
const SESSION = int("session");
const LOOK_BACK = int("look-back-days");
if (opts.backfill && opts["late-transcripts"]) fail("--backfill and --late-transcripts are two different runs");
for (const o of ["since", "session", "skip-days"]) if (opts["late-transcripts"] && opts[o] !== undefined) fail(`--${o} does not go with --late-transcripts`);
if (LOOK_BACK !== null && !opts["late-transcripts"]) fail("--look-back-days goes with --late-transcripts");
if (opts.backfill && !SESSION) fail("--backfill needs --session=YYYY");
if (opts.since && (!/(?:Z|[+-]\d{2}:\d{2})$/.test(opts.since) || Number.isNaN(Date.parse(opts.since)))) {
  fail(`--since must be ISO 8601 with a zone, such as 2026-06-01T00:00:00-04:00 (got ${JSON.stringify(opts.since)})`);
}

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  fail("better-sqlite3 is not installed or failed to build on this machine: npm install better-sqlite3");
}
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data", "corpus.db");
if (!existsSync(DB_PATH)) fail(`no corpus at ${DB_PATH}; build one first (scripts/fetch-data.js)`);

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
ensureAssemblyTables(db);
ensureAssemblyTranscriptTables(db);

const runStart = new Date();
const state = Object.fromEntries(db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));
const since = opts.since
  ? new Date(opts.since)
  : parseStoredSyncTime(state.fetched_at_assembly_bills) ?? new Date(runStart.getTime() - 2 * 86_400_000);

const mode = opts.backfill ? "backfill" : opts["late-transcripts"] ? "late-transcripts" : "changed";
// bills.last_updated is written by sync.js as UTC ISO (new Date().toISOString()), so the window
// start is compared in the same form.
const lookBackDays = LOOK_BACK ?? LATE_TRANSCRIPT_DAYS;
const bills = mode === "late-transcripts"
  ? selectLateTranscriptBills(db, { now: runStart, lookBackDays })
  : selectBills(db, { mode, since: since.toISOString(), session: SESSION, now: runStart, skipDays: SKIP_DAYS });
log("start", {
  mode, db: DB_PATH, ...(mode === "changed" ? { since: since.toISOString() } : mode === "backfill" ? { session: sessionOf(SESSION) } : { look_back_days: lookBackDays }),
  bills: bills.length, limit: LIMIT, max_minutes: MAX_MINUTES, ...(mode === "late-transcripts" ? {} : { skip_days: SKIP_DAYS }), user_agent: USER_AGENT,
});

if (opts["dry-run"]) {
  for (const b of bills.slice(0, LIMIT ?? bills.length)) console.log(`${b.printNo}-${b.session}`);
  db.close();
  process.exit(0);
}

const fetcher = createAssemblyFetcher({ onEvent: (e) => console.log(JSON.stringify(e)) });
let r;
try {
  r = await readBillPages({
    db, fetcher, bills, limit: LIMIT, maxMinutes: MAX_MINUTES,
    pageCache: opts["page-cache"] ?? null,
    failedDir: opts["failed-dir"] ?? (opts["page-cache"] ? join(opts["page-cache"], "failed") : null),
    log,
  });
} catch (e) {
  db.close();
  fail(`stopped by an unexpected error: ${e?.stack ?? e}`);
}

const complete = !r.stopped && !r.timedOut && (LIMIT === null || bills.length <= LIMIT);
if (mode === "changed" && complete && !tooManyFailures(r)) {
  db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run("fetched_at_assembly_bills", nyStamp(runStart));
}
db.close();

log("done", { ...r, requests: fetcher.stats.requests, picked: bills.length });
if (r.stopped) {
  console.error(`${SCRIPT}: stopped: ${r.stopped.message}. ${r.written} bill(s) written before the stop are kept; ${r.left} left.`);
  process.exit(2);
}
if (tooManyFailures(r)) {
  console.error(`${SCRIPT}: ${r.failed} of ${r.written + r.failed} pages failed; the site may have changed. Pages that parsed were written.`);
  process.exit(3);
}
