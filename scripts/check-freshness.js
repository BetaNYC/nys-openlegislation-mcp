#!/usr/bin/env node
/**
 * scripts/check-freshness.js
 *
 * Is every type of data in a corpus fresh enough? (#88) Reads a corpus's sync_state, or the
 * sync_state copied into a corpus release's manifest.json, prints one row per type, and fails
 * when any type is older than its limit or has no date at all.
 *
 * Usage:
 *   node scripts/check-freshness.js --db=<corpus.db>
 *   node scripts/check-freshness.js --manifest=<manifest.json>
 *
 * Options:
 *   --db=<path>          A corpus database (needs better-sqlite3).
 *   --manifest=<path>    A corpus release manifest; its `sync_state` object is read.
 *   --now=<ISO 8601>     The time to judge against (default: now). For tests.
 *   --json               Print { ok, now, source, build_id, rows } as JSON instead of a table.
 *
 * Exit codes: 0 every type is fresh; 1 a type is stale or has no date; 2 usage error, or the
 * database or manifest cannot be read.
 *
 * Limits, in days since a type's date (scripts/lib/freshness.js): bills, agendas and calendars 2;
 * laws, floor transcripts and hearing transcripts 3; members and committees 9, but 2 from
 * January 1 to February 15 of an odd year, while a new Legislature is seated.
 */

import { readFileSync, existsSync } from "node:fs";
import { checkFreshness } from "./lib/freshness.js";

const USAGE = "Usage: node scripts/check-freshness.js (--db=<corpus.db> | --manifest=<manifest.json>) [--now=<ISO 8601>] [--json]";

function usage(message) {
  console.error(`check-freshness: ${message}\n${USAGE}`);
  process.exit(2);
}

// Both --flag=value and --flag value.
const argv = process.argv.slice(2);
const opts = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") { opts.json = true; continue; }
  if (a === "--help" || a === "-h") { console.log(USAGE); process.exit(0); }
  const m = /^--(db|manifest|now)(?:=(.*))?$/.exec(a);
  if (!m) usage(`unknown argument ${JSON.stringify(a)}`);
  const value = m[2] ?? argv[++i];
  if (value === undefined || value === "") usage(`--${m[1]} needs a value`);
  opts[m[1]] = value;
}
if (!opts.db === !opts.manifest) usage("give exactly one of --db or --manifest");

let now = new Date();
if (opts.now) {
  // A time without a zone would be read in this machine's zone; require one, so tests are exact.
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(opts.now) || Number.isNaN(Date.parse(opts.now))) {
    usage(`--now must be ISO 8601 with a zone, such as 2027-01-10T12:00:00-05:00 (got ${JSON.stringify(opts.now)})`);
  }
  now = new Date(opts.now);
}

let state;
let source;
if (opts.manifest) {
  source = opts.manifest;
  try {
    const manifest = JSON.parse(readFileSync(opts.manifest, "utf8"));
    if (!manifest || typeof manifest.sync_state !== "object" || manifest.sync_state === null) {
      throw new Error("it has no sync_state object");
    }
    state = manifest.sync_state;
  } catch (e) {
    console.error(`check-freshness: cannot read the manifest ${opts.manifest}: ${e.message}`);
    process.exit(2);
  }
} else {
  source = opts.db;
  if (!existsSync(opts.db)) {
    console.error(`check-freshness: no database at ${opts.db}`);
    process.exit(2);
  }
  try {
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(opts.db, { readonly: true, fileMustExist: true });
    try {
      state = Object.fromEntries(db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`check-freshness: cannot read sync_state from ${opts.db}: ${e.message}`);
    process.exit(2);
  }
}

const { ok, rows } = checkFreshness(state, now);

if (opts.json) {
  console.log(JSON.stringify({
    ok,
    now: now.toISOString(),
    source,
    build_id: state.build_id ?? null,
    rows: rows.map((r) => ({ ...r, ageDays: r.ageDays === null ? null : Math.round(r.ageDays * 10) / 10 })),
  }, null, 2));
} else {
  const table = [["type", "date", "age (days)", "limit", "ok"]];
  for (const r of rows) {
    table.push([r.label, r.date ?? "not recorded", r.ageDays === null ? "-" : r.ageDays.toFixed(1), String(r.limitDays), r.ok ? "ok" : "STALE"]);
  }
  const widths = table[0].map((_, i) => Math.max(...table.map((row) => row[i].length)));
  console.log(`Corpus freshness: ${source}${state.build_id ? ` (${state.build_id})` : ""}, judged at ${now.toISOString()}`);
  for (const row of table) console.log(row.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd());
  const stale = (watched) => rows.filter((r) => !r.ok && Boolean(r.watched) === watched).map((r) => r.label).join(", ");
  if (!ok) console.log(`\nStale or undated: ${stale(false)}.`);
  if (stale(true)) console.log(`\nStale or undated, and not a reason to stop: ${stale(true)}.`);
  if (rows.every((r) => r.ok)) console.log("\nEvery type is fresh.");
}
process.exitCode = ok ? 0 : 1;
