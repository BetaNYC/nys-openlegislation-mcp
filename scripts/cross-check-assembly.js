#!/usr/bin/env node
/**
 * scripts/cross-check-assembly.js
 *
 * A dated report comparing recent bills in the corpus (the Senate's Open Legislation API record,
 * as the sync stored it) with their pages on nyassembly.gov (#86). It changes nothing in the
 * corpus; it only reads it.
 *
 * Bills: up to --max (default 25) bills the sync stored in the last --days (default 7) whose API
 * record shows the bill in the Assembly, newest first. A page already read in this job by
 * scripts/fetch-assembly-bills.js --page-cache=<dir> is reused from <dir>; any other is read
 * through scripts/assembly/fetch.js (one at a time, at least 4 s apart, robots.txt obeyed).
 *
 * Usage:
 *   NYS_CORPUS_DB=data/corpus.db node scripts/cross-check-assembly.js --out=<report.md> [options]
 *
 * Options:
 *   --out=<path>           Where to write the markdown report (required).
 *   --days=N               How far back to look for changed bills (default 7).
 *   --max=N                At most N bills (default 25).
 *   --page-cache=<dir>     Reuse pages fetch-assembly-bills.js kept there; no fetch for those.
 *   --summary-json=<path>  Also write { bills, mismatched, mismatches, failures, stopped } as JSON.
 *   --no-fetch             Use only cached pages; a bill with none is listed as not compared.
 *
 * Exit codes: 0 report written (mismatches or not); 1 could not run; 2 stopped by nyassembly.gov
 * (403, 429, CAPTCHA, challenge, robots): the report is still written for the bills done.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssemblyFetcher, AssemblyStopError, AssemblyFetchError } from "./assembly/fetch.js";
import { ContractError, billPageUrl, parseBillPage } from "./assembly/parse/index.js";
import { basePrint, sessionOf, showsAssemblyAction } from "./lib/assembly-store.js";
import { cachedPagePath } from "./lib/assembly-bills.js";
import { compareBill, renderReport } from "./lib/assembly-cross-check.js";
import { nyWallTime } from "./lib/ny-time.js";

const SCRIPT = "cross-check-assembly";
const log = (event, fields = {}) => console.log(JSON.stringify({ script: SCRIPT, event, at: new Date().toISOString(), ...fields }));
const fail = (message) => {
  console.error(`${SCRIPT}: ${message}`);
  process.exit(1);
};

const opts = {};
for (const a of process.argv.slice(2)) {
  if (a === "--no-fetch") { opts.noFetch = true; continue; }
  const m = /^--(out|days|max|page-cache|summary-json)=(.+)$/.exec(a);
  if (!m) fail(`unknown argument ${JSON.stringify(a)}`);
  opts[m[1]] = m[2];
}
if (!opts.out) fail("--out=<report.md> is required");
const num = (name, dflt) => {
  if (opts[name] === undefined) return dflt;
  const n = Number(opts[name]);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} must be a whole number above 0`);
  return n;
};
const DAYS = num("days", 7);
const MAX = num("max", 25);

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  fail("better-sqlite3 is not installed or failed to build on this machine: npm install better-sqlite3");
}
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data", "corpus.db");
if (!existsSync(DB_PATH)) fail(`no corpus at ${DB_PATH}`);
const db = new Database(DB_PATH, { readonly: true });

const now = new Date();
const since = new Date(now.getTime() - DAYS * 86_400_000).toISOString();
const picked = [];
for (const row of db.prepare("SELECT session_year, print_no, raw_json FROM bills WHERE last_updated >= ? ORDER BY last_updated DESC, print_no").iterate(since)) {
  const printNo = basePrint(row.print_no);
  if (!printNo) continue;
  let bill;
  try {
    bill = JSON.parse(row.raw_json);
  } catch {
    continue;
  }
  if (!showsAssemblyAction(bill)) continue;
  picked.push({ printNo, session: sessionOf(row.session_year), bill });
  if (picked.length >= MAX) break;
}
db.close();
log("start", { db: DB_PATH, since, bills: picked.length, max: MAX, page_cache: opts["page-cache"] ?? null });

const fetcher = opts.noFetch ? null : createAssemblyFetcher({ onEvent: (e) => console.log(JSON.stringify(e)) });
const rows = [];
const failures = [];
let reused = 0;
let read = 0;
let stopped = null;
for (const { printNo, session, bill } of picked) {
  const tag = `${printNo}-${session}`;
  let html = null;
  const cached = opts["page-cache"] ? cachedPagePath(opts["page-cache"], session, printNo) : null;
  if (cached && existsSync(cached)) {
    html = readFileSync(cached, "utf8");
    reused++;
  } else if (fetcher && !stopped) {
    try {
      html = (await fetcher.get(billPageUrl(printNo, session, ["summary", "actions", "committeeVotes", "floorVotes"]))).body;
      read++;
    } catch (e) {
      if (e instanceof AssemblyStopError) {
        stopped = e.message;
        failures.push({ bill: tag, why: `stopped: ${e.message}` });
        log("stop", { bill: tag, kind: e.kind, status: e.status });
        continue;
      }
      if (e instanceof AssemblyFetchError) {
        failures.push({ bill: tag, why: `could not read the page (${e.status ?? e.kind})` });
        continue;
      }
      throw e;
    }
  } else {
    failures.push({ bill: tag, why: stopped ? "not read: the step had stopped" : "no page in the cache, and fetching is off" });
    continue;
  }
  let page;
  try {
    page = parseBillPage(html ?? "");
  } catch (e) {
    if (!(e instanceof ContractError)) throw e;
    failures.push({ bill: tag, why: e.message });
    continue;
  }
  rows.push(compareBill(bill, page, printNo));
}

const date = nyWallTime(now).slice(0, 10);
const report = renderReport(rows, {
  date,
  generatedAt: now.toISOString(),
  corpus: DB_PATH.split("/").pop(),
  window: `stored by the sync in the ${DAYS} days before the report`,
  pagesRead: read,
  pagesReused: reused,
  failures,
});
mkdirSync(dirname(opts.out), { recursive: true });
writeFileSync(opts.out, report);
const summary = {
  date,
  bills: rows.length,
  mismatched: rows.filter((r) => r.mismatches > 0).length,
  mismatches: rows.reduce((n, r) => n + r.mismatches, 0),
  failures: failures.length,
  stopped,
  pages_read: read,
  pages_reused: reused,
};
if (opts["summary-json"]) writeFileSync(opts["summary-json"], `${JSON.stringify(summary, null, 2)}\n`);
log("done", { out: opts.out, ...summary });
if (stopped) process.exit(2);
