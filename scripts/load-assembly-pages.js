#!/usr/bin/env node
/**
 * scripts/load-assembly-pages.js
 *
 * Put nyassembly.gov bill pages that were read on another machine into a corpus (#95, #96, #227).
 * For a big one-time backfill: the pages are read elsewhere through scripts/assembly/fetch.js (same
 * pace, same rules), and the corpus build loads the saved pages here. This script asks the site for
 * nothing. Every page goes through readBillPages, so it meets the same parse contract and is written
 * the same way as a page the build reads itself.
 *
 * Usage:
 *   node scripts/load-assembly-pages.js --db=CORPUS.db --dir=FOLDER
 *
 * FOLDER holds two files a page, named <session>-<A or S and 5 digits>:
 *   .html   the page as the site sent it
 *   .json   { printNo, session, url, readAt, apiHash }: apiHash is that of the API's bill record when
 *           the page was read, so a bill that changed since is read again by the nightly build.
 *
 * A page is left out, and counted, when the corpus has no such bill or already holds a read of it
 * that is as new or newer.
 *
 * Exit codes: 0 done; 1 could not run, or a file is not what it should be (nothing is written);
 * 3 more than 5% of the pages (and at least 3) failed the parse contract; the rest were written.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkUrl } from "./assembly/fetch.js";
import { basePrint, ensureAssemblyTables, lastRead, sessionOf, sitePrint } from "./lib/assembly-store.js";
import { readBillPages, tooManyFailures } from "./lib/assembly-bills.js";

const SCRIPT = "load-assembly-pages";
const log = (event, fields = {}) => console.log(JSON.stringify({ script: SCRIPT, event, at: new Date().toISOString(), ...fields }));
const fail = (message) => {
  console.error(`${SCRIPT}: ${message}`);
  process.exit(1);
};

const opts = {};
for (const a of process.argv.slice(2)) {
  const m = /^--(db|dir)=(.+)$/.exec(a);
  if (!m) fail(`unknown argument ${JSON.stringify(a)}`);
  opts[m[1]] = m[2];
}
if (!opts.db || !existsSync(opts.db)) fail("--db must name a corpus that exists");
if (!opts.dir || !existsSync(opts.dir)) fail("--dir must name a folder that exists");

/** One page's facts, checked; throws with the reason when they are not what they should be. */
function readMeta(name) {
  const meta = JSON.parse(readFileSync(join(opts.dir, `${name}.json`), "utf8"));
  const session = Number(meta.session);
  if (!Number.isInteger(session) || sessionOf(session) !== session) throw new Error("session is not the odd year a session starts");
  if (typeof meta.printNo !== "string" || basePrint(meta.printNo) !== meta.printNo) throw new Error("printNo is not a base print number");
  if (name !== `${session}-${sitePrint(meta.printNo)}`) throw new Error("the file name is not the bill's");
  const at = Date.parse(meta.readAt);
  if (typeof meta.readAt !== "string" || !Number.isFinite(at) || at > Date.now() + 5 * 60_000) throw new Error("readAt is not a past time");
  if (!/^[0-9a-f]{64}$/.test(meta.apiHash ?? "")) throw new Error("apiHash is not a SHA-256");
  if (checkUrl(meta.url).hostname !== "nyassembly.gov") throw new Error("url is not on nyassembly.gov");
  if (!existsSync(join(opts.dir, `${name}.html`))) throw new Error("no .html beside it");
  return { name, printNo: meta.printNo, session, url: meta.url, readAt: meta.readAt, apiHash: meta.apiHash, bill: null };
}

const names = readdirSync(opts.dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
if (names.length === 0) fail(`no pages in ${opts.dir}`);
const pages = [];
for (const name of names) {
  try {
    pages.push(readMeta(name));
  } catch (e) {
    fail(`${name}.json: ${e.message}; nothing was written`);
  }
}

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  fail("better-sqlite3 is not installed or failed to build on this machine: npm install better-sqlite3");
}
const db = new Database(opts.db);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");
ensureAssemblyTables(db);

const hasBill = db.prepare("SELECT 1 FROM bills WHERE session_year = ? AND print_no = ?");
let unknown = 0;
let alreadyRead = 0;
const todo = pages.filter((p) => {
  if (!hasBill.get(p.session, p.printNo)) { unknown++; return false; }
  const have = lastRead(db, p.session, p.printNo);
  if (have && Date.parse(have.read_at) >= Date.parse(p.readAt)) { alreadyRead++; return false; }
  return true;
});
log("start", { pages: pages.length, to_load: todo.length, unknown_bills: unknown, already_read: alreadyRead });

// readBillPages asks for each bill's page once, in order; answer from the folder, not the site.
let next = 0;
const fromFolder = {
  async get() {
    const p = todo[next++];
    return { body: readFileSync(join(opts.dir, `${p.name}.html`), "utf8"), fetchedAt: p.readAt, url: p.url };
  },
};
const r = await readBillPages({ db, fetcher: fromFolder, bills: todo, log: (event, fields) => { if (event !== "bill") log(event, fields); } });
db.close();
log("done", { ...r, unknown_bills: unknown, already_read: alreadyRead });
if (tooManyFailures(r)) {
  console.error(`${SCRIPT}: ${r.failed} of ${r.written + r.failed} pages failed the parse contract. Pages that parsed were written.`);
  process.exit(3);
}
