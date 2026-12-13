#!/usr/bin/env node
/**
 * scripts/export-snapshots.js
 *
 * Export the member and Senate committee rosters from a corpus into data/snapshots/ for a person
 * to review (#91; epic #79). The weekly workflow .github/workflows/roster-snapshot.yml runs it
 * against the newest corpus release and opens a pull request when the rows changed. The file
 * format and the merge rules are at the top of scripts/lib/roster-snapshots.js.
 *
 * A file is rewritten only when its rows change, so a week with nothing new but the fetch date
 * leaves both files untouched. Rows already in a file are never dropped, and the fields a person
 * fills (served_from, served_until, source_url, needs_review, note) are kept.
 *
 * Usage:
 *   node scripts/export-snapshots.js --db <corpus.db> [--out <dir>] [--from-session <year>]
 *                                    [--now <ISO 8601>] [--report <file.md>] [--summary <file.json>]
 *
 *   --db            The corpus (needs better-sqlite3). Read only.
 *   --out           Folder for the snapshot files (default: data/snapshots in this clone).
 *   --from-session  Export sessions from this odd year on (default: the current session).
 *                   Rows for older sessions already in a file are kept as they are.
 *   --now           The time that decides the current session (default: now). For tests.
 *   --report        Write the pull request body (Markdown) here.
 *   --summary       Write { changed, build_id, files: { <file>: { changed, rows, skipped } } } here.
 *
 * A file is left alone, with a warning, when the corpus cannot give it: no member_sessions table
 * (a corpus made before #81), or Senate committees saved only as list summaries (before #72).
 *
 * Exit codes: 0 done (changed or not); 1 an existing snapshot file is not valid (nothing
 * written); 2 usage error, or the corpus cannot be read.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMMITTEE_FILE,
  MEMBER_FILE,
  committeeRowsFromDb,
  diffCommittees,
  diffMembers,
  memberRowsFromDb,
  mergeCommittees,
  mergeMembers,
  parseSnapshot,
  renderReport,
  rowsChanged,
  serializeSnapshot,
  sessionAt,
  assemblySiteRowsFromDb,
  assemblySiteDisagreements,
  validateSnapshot,
} from "./lib/roster-snapshots.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const USAGE = "Usage: node scripts/export-snapshots.js --db <corpus.db> [--out <dir>] [--from-session <year>] [--now <ISO>] [--report <file>] [--summary <file>]";
const log = (s) => console.log(`export-snapshots: ${s}`);
function usage(msg) {
  console.error(`export-snapshots: ${msg}\n${USAGE}`);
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
  const m = /^--(db|out|from-session|now|report|summary)(?:=(.*))?$/.exec(a);
  if (!m) usage(`unknown argument ${JSON.stringify(a)}`);
  const v = m[2] ?? argv[++i];
  if (v === undefined || v === "") usage(`--${m[1]} needs a value`);
  opts[m[1]] = v;
}
if (!opts.db) usage("--db is required");
const outDir = resolve(opts.out ?? join(ROOT, "data", "snapshots"));
let now = new Date();
if (opts.now) {
  if (Number.isNaN(Date.parse(opts.now))) usage(`--now is not a date: ${opts.now}`);
  now = new Date(opts.now);
}
let fromSession = sessionAt(now);
if (opts["from-session"]) {
  fromSession = Number(opts["from-session"]);
  if (!/^\d{4}$/.test(opts["from-session"]) || fromSession % 2 === 0) usage("--from-session must be an odd year, such as 2025");
}

if (!existsSync(opts.db)) usage(`no corpus at ${opts.db}`);
let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  usage("better-sqlite3 is not installed (run npm install)");
}

let db;
let state;
let members;
let committees;
let assemblySite; // nyassembly.gov's member list (#98), to check the Assembly seats against
try {
  db = new Database(opts.db, { readonly: true, fileMustExist: true });
  const hasState = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_state'").get();
  state = hasState ? Object.fromEntries(db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value])) : {};
  members = memberRowsFromDb(db, { fromSession });
  assemblySite = assemblySiteRowsFromDb(db, state);
  committees = committeeRowsFromDb(db, { fromSession });
} catch (e) {
  console.error(`export-snapshots: cannot read ${opts.db}: ${e.message}`);
  process.exit(2);
} finally {
  db?.close();
}

/** The rows already in a file, or [] when there is none. Exits 1 on a file that is not valid. */
function readExisting(path, snapshot) {
  if (!existsSync(path)) return { rows: [], existed: false };
  try {
    const obj = parseSnapshot(readFileSync(path, "utf8"), snapshot);
    const errors = validateSnapshot(obj);
    if (errors.length) throw new Error(errors.slice(0, 10).join("; "));
    return { rows: obj.rows, existed: true };
  } catch (e) {
    console.error(`export-snapshots: ${path} is not a valid snapshot, so nothing was written: ${e.message}`);
    process.exit(1);
  }
}

/** Write through a temporary file and rename, so a reader never sees half a file. */
function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const buildId = state.build_id ?? null;
const summary = { changed: false, build_id: buildId, from_session: fromSession, files: {} };
const skipped = [];
let memberDiff = null;
let committeeDiff = null;
const pending = [];

{
  const path = join(outDir, MEMBER_FILE);
  if (members === null) {
    const why = "the corpus has no member_sessions table (made before #81); member-terms.json left as it is";
    log(`WARNING ${why}`);
    skipped.push(why);
    summary.files[MEMBER_FILE] = { changed: false, rows: null, skipped: why };
  } else {
    const { rows: oldRows } = readExisting(path, "member-terms");
    const merged = mergeMembers(oldRows, members);
    const changed = rowsChanged(oldRows, merged);
    if (changed) {
      memberDiff = diffMembers(oldRows, merged);
      pending.push([path, serializeSnapshot({ snapshot: "member-terms", build_id: buildId, fetched_at: state.fetched_at_members ?? null, rows: merged })]);
    }
    summary.files[MEMBER_FILE] = { changed, rows: merged.length, skipped: null };
    log(`${MEMBER_FILE}: ${merged.length} rows (${members.length} from sessions ${fromSession} on), ${changed ? "changed" : "no change"}`);
  }
}

{
  const path = join(outDir, COMMITTEE_FILE);
  if (committees.rows === null) {
    const why = committees.summaries.length
      ? `${committees.summaries.length} Senate committees are list summaries with no members (a corpus made before #72), e.g. ${committees.summaries.slice(0, 3).join("; ")}; senate-committees.json left as it is`
      : "the corpus has no committees table; senate-committees.json left as it is";
    log(`WARNING ${why}`);
    skipped.push(why);
    summary.files[COMMITTEE_FILE] = { changed: false, rows: null, skipped: why };
  } else {
    const { rows: oldRows } = readExisting(path, "senate-committees");
    const merged = mergeCommittees(oldRows, committees.rows, { fromSession });
    const changed = rowsChanged(oldRows, merged);
    if (changed) {
      committeeDiff = diffCommittees(oldRows, merged);
      pending.push([path, serializeSnapshot({ snapshot: "senate-committees", build_id: buildId, fetched_at: state.fetched_at_committees ?? null, rows: merged })]);
    }
    summary.files[COMMITTEE_FILE] = { changed, rows: merged.length, skipped: null };
    log(`${COMMITTEE_FILE}: ${merged.length} rows, ${changed ? "changed" : "no change"}`);
  }
}

// Both files were read and checked before either is written.
for (const [path, text] of pending) writeAtomic(path, text);
summary.changed = pending.length > 0;

// The Assembly seats against nyassembly.gov (#98), for the person reviewing; nothing is changed.
const siteCheck = assemblySite && members ? { asOf: assemblySite.asOf, disagreements: assemblySiteDisagreements(members, assemblySite, sessionAt(now)) } : null;
if (siteCheck) log(`nyassembly.gov member list: ${siteCheck.disagreements.length} Assembly seat(s) disagree with the API`);
if (opts.report) writeAtomic(resolve(opts.report), renderReport({ build_id: buildId, members: memberDiff, committees: committeeDiff, skipped, assemblySite: siteCheck }));
if (opts.summary) writeAtomic(resolve(opts.summary), `${JSON.stringify(summary, null, 2)}\n`);
log(summary.changed ? "the rosters changed" : "no change in the rosters (fetch dates do not count)");
