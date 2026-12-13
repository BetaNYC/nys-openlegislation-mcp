#!/usr/bin/env node
/**
 * scripts/load-snapshots.js
 *
 * Load the reviewed roster snapshot into a corpus (#91; epic #79). The corpus build
 * (.github/workflows/corpus-build.yml, "Load the reviewed roster snapshots") runs it before
 * building the release, so a merged review ships with the next daily build, with no version bump.
 *
 * What it loads: from data/snapshots/member-terms.json, the fields a person fills,
 * served_from, served_until and source_url, into the member_sessions table (#81), matched on
 * member_id, chamber, session_year and district. The file is the only writer of those three
 * columns, so every matched row takes the file's values, empty ones included (a person can
 * remove a wrong date). Rows the corpus does not have are counted and skipped.
 *
 * data/snapshots/senate-committees.json is not loaded. It has no fields a person fills that the
 * corpus lacks: its members and titles come from the corpus's own committees table, and every
 * earlier version is in committee_versions (#72). The file exists for the review.
 *
 * Usage:
 *   node scripts/load-snapshots.js --db <corpus.db> [--dir <snapshots dir>] [--now <ISO 8601>]
 *
 * It also writes two sync_state keys: member_terms_loaded_at (New York time with offset) and
 * member_terms_with_dates (rows with a served_from or served_until).
 *
 * Exit codes: 0 loaded, or nothing to load (no file, or a corpus without member_sessions);
 * 1 the snapshot file is not valid (nothing changed); 2 usage error, or the corpus cannot be
 * opened or written.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MEMBER_FILE, parseSnapshot, validateSnapshot } from "./lib/roster-snapshots.js";
import { nyStamp } from "./lib/ny-time.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "Usage: node scripts/load-snapshots.js --db <corpus.db> [--dir <snapshots dir>] [--now <ISO 8601>]";
const log = (s) => console.log(`load-snapshots: ${s}`);
function usage(msg) {
  console.error(`load-snapshots: ${msg}\n${USAGE}`);
  process.exit(2);
}

const opts = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h" || a === "--help") {
    console.log(USAGE);
    process.exit(0);
  }
  const m = /^--(db|dir|now)(?:=(.*))?$/.exec(a);
  if (!m) usage(`unknown argument ${JSON.stringify(a)}`);
  const v = m[2] ?? argv[++i];
  if (v === undefined || v === "") usage(`--${m[1]} needs a value`);
  opts[m[1]] = v;
}
if (!opts.db) usage("--db is required");
if (!existsSync(opts.db)) usage(`no corpus at ${opts.db}`);
const dir = resolve(opts.dir ?? join(ROOT, "data", "snapshots"));
let now = new Date();
if (opts.now) {
  if (Number.isNaN(Date.parse(opts.now))) usage(`--now is not a date: ${opts.now}`);
  now = new Date(opts.now);
}

const path = join(dir, MEMBER_FILE);
if (!existsSync(path)) {
  log(`no ${path}; nothing to load`);
  process.exit(0);
}
let snapshot;
try {
  snapshot = parseSnapshot(readFileSync(path, "utf8"), "member-terms");
  const errors = validateSnapshot(snapshot);
  if (errors.length) throw new Error(`${errors.length} problem(s): ${errors.slice(0, 10).join("; ")}`);
} catch (e) {
  console.error(`load-snapshots: ${path} is not a valid snapshot; nothing changed: ${e.message}`);
  process.exit(1);
}

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  usage("better-sqlite3 is not installed (run npm install)");
}

let db;
try {
  db = new Database(opts.db, { fileMustExist: true });
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'member_sessions'").get()) {
    log("WARNING the corpus has no member_sessions table (made before #81); nothing loaded");
    process.exit(0);
  }
  const cols = db.prepare("PRAGMA table_info(member_sessions)").all().map((c) => c.name);
  for (const c of ["served_from", "served_until", "source_url"]) if (!cols.includes(c)) db.exec(`ALTER TABLE member_sessions ADD COLUMN ${c} TEXT`);
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");

  const update = db.prepare(
    `UPDATE member_sessions SET served_from = @served_from, served_until = @served_until, source_url = @source_url
      WHERE member_id = @member_id AND upper(chamber) = @chamber AND session_year = @session_year AND district = @district`
  );
  const setState = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  let matched = 0;
  let withDates = 0;
  const missing = [];
  db.transaction(() => {
    for (const r of snapshot.rows) {
      const res = update.run({
        member_id: r.member_id,
        chamber: String(r.chamber).toUpperCase(),
        session_year: r.session_year,
        district: r.district,
        served_from: r.served_from ?? null,
        served_until: r.served_until ?? null,
        source_url: r.source_url ?? null,
      });
      if (res.changes) {
        matched++;
        if (r.served_from || r.served_until) withDates++;
      } else missing.push(`${r.chamber} ${r.session_year} district ${r.district} member ${r.member_id}`);
    }
    setState.run("member_terms_loaded_at", nyStamp(now));
    setState.run("member_terms_with_dates", String(withDates));
  })();
  log(`${matched} of ${snapshot.rows.length} rows matched (${withDates} with dates)`);
  if (missing.length) log(`WARNING ${missing.length} rows are not in this corpus and were skipped, e.g. ${missing.slice(0, 5).join("; ")}`);
} catch (e) {
  console.error(`load-snapshots: cannot write ${opts.db}: ${e.message}`);
  process.exitCode = 2;
} finally {
  db?.close();
}
