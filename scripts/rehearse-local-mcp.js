#!/usr/bin/env node
/**
 * scripts/rehearse-local-mcp.js
 *
 * Tier 0 local MCP rehearsal (#191). One command, offline, inside one scratch folder:
 *
 *   1. Import. fetch-data.js fills an explicit scratch database from a fake Open Legislation API
 *      (generated replies; no network). Two bills share the number S11: session 2025 and a
 *      synthetic session 2027 copy. One 2027 floor transcript, one 2028 floor calendar. A second
 *      identical import must leave every table's rows the same (a repeat import is a no-op).
 *   2. Package. build-release.js turns it into a corpus release (generation = build_id), and
 *      pull-corpus.sh --from-dir installs it as <scratch>/data/corpus.db, the way a host does.
 *      Installing the same release again must change nothing. The freshness check is skipped
 *      (--allow-stale): the fixture holds only a few types, and freshness is not rehearsed here.
 *   3. Ask. The built server (dist/index.js) is started over stdio with NYS_CORPUS_DB pointing
 *      at that corpus, no API key, and a preload that refuses every network request. It is
 *      asked search_bills, get_bill, find_video_by_date, find_bill_video and about_data, on a
 *      frozen clock on Dec 31 and Jan 1 for 2027, 2028 and 2029, under TZ=UTC and
 *      TZ=America/New_York.
 *   4. Reject. A second generation with a bad checksum, then one whose database fails
 *      PRAGMA quick_check, must be refused by pull-corpus.sh, while corpus.db still points at
 *      the first and a server started before the attempt still answers with the first
 *      generation's build_id.
 *   5. Promote and roll back. A good second generation installs and is read back by build_id;
 *      pointing corpus.db back at the first (docs/runbooks/corpus-read-back-and-rollback.md) is
 *      read back too.
 *
 * Adding a machine-transcript import later (#199): add a step between 1 and 2 that writes into
 * the same explicit scratch database (never a default path; `scratchPath` refuses anything
 * outside the scratch folder), run it twice and compare `tableDigest` (a repeat import must be
 * a no-op), and let step 4's corrupt-generation checks cover its tables.
 *
 * Usage:
 *   node scripts/rehearse-local-mcp.js [--scratch=<new empty folder>] [--quick]
 *     --scratch  Where everything is written (default: a new folder under the system temp
 *                folder). It must not exist yet, or be empty. Nothing outside it is written,
 *                and nothing is deleted.
 *     --quick    One host zone (UTC) and the two boundary days of 2027 only (tests use it).
 *   npm run rehearse   (builds first)
 *
 * Needs: a built dist/ (npm run build), better-sqlite3, zstd, bash.
 * Exit codes: 0 every check passed; 1 a check failed; 2 usage error or a missing dependency.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frozenClockPreload, importFlag } from "./lib/frozen-clock.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const QUICK = args.includes("--quick");

function usage(msg) {
  console.error(`rehearse-local-mcp: ${msg}`);
  console.error("usage: node scripts/rehearse-local-mcp.js [--scratch=<new empty folder>] [--quick]");
  process.exit(2);
}

// A step that throws (a server that will not start, a missing file) is a failed rehearsal, said
// in one line, never a stack trace that reads like a passing run cut short.
for (const event of ["uncaughtException", "unhandledRejection"]) {
  process.on(event, (err) => {
    console.log(`FAIL rehearsal stopped: ${err?.message ?? err}`);
    process.exit(1);
  });
}

// ─── Scratch folder: every path must resolve inside it ───────────────────────

const scratchArg = flag("scratch");
let SCRATCH;
if (scratchArg) {
  SCRATCH = resolve(scratchArg);
  if (existsSync(SCRATCH) && readdirSync(SCRATCH).length > 0) usage(`--scratch must be a new or empty folder: ${SCRATCH}`);
  mkdirSync(SCRATCH, { recursive: true });
} else {
  SCRATCH = mkdtempSync(join(tmpdir(), "nys-rehearsal-"));
}
SCRATCH = realpathSync(SCRATCH);

/** A path inside the scratch folder; anything that resolves outside it is an error. */
export function scratchPath(...parts) {
  const p = resolve(SCRATCH, ...parts);
  // Resolve the folders, not the last name: data/corpus.db is itself a symlink and must stay one.
  let probe = dirname(p);
  while (!existsSync(probe)) probe = dirname(probe);
  const real = join(realpathSync(probe), relative(probe, p));
  const rel = relative(SCRATCH, real);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`refusing a path outside the scratch folder: ${p}`);
  return real;
}

for (const dep of [["zstd", ["--version"]], ["bash", ["--version"]]]) {
  if (spawnSync(dep[0], dep[1], { stdio: "ignore" }).status !== 0) usage(`${dep[0]} is not installed`);
}
let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  usage("better-sqlite3 is not installed (npm install)");
}
if (!existsSync(join(ROOT, "dist", "index.js"))) usage("no dist/index.js: run npm run build first");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");

mkdirSync(scratchPath("home"), { recursive: true });
mkdirSync(scratchPath("tmp"), { recursive: true });
mkdirSync(scratchPath("preload"), { recursive: true });
const CLOCK = frozenClockPreload(scratchPath("preload"));
const NET_LOG = scratchPath("network-attempts.log");
writeFileSync(NET_LOG, "");

// No process the rehearsal starts may reach the network: every fetch is logged and refused.
const NO_NETWORK = scratchPath("preload", "no-network.mjs");
writeFileSync(NO_NETWORK, `
import { appendFileSync } from "node:fs";
globalThis.fetch = async (url) => {
  appendFileSync(${JSON.stringify(NET_LOG)}, String(url) + "\\n");
  throw new Error("rehearsal: network refused");
};
`);

// ─── The fake Open Legislation API for the import (generated replies) ────────

const recorded = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "live", "bills-list-2025.json"), "utf8"));
const OLD_BILL = recorded.body.result.items.find((b) => b.printNo === "S11");
if (!OLD_BILL) usage("test/fixtures/live/bills-list-2025.json no longer holds S11");
const NEW_TITLE = "Rehearsal bill (synthetic): the 2027 S11 is a different bill from the 2025 S11";
const NEW_BILL = {
  ...OLD_BILL,
  session: 2027,
  printNo: "S11",
  basePrintNo: "S11",
  basePrintNoStr: "S11-2027",
  title: NEW_TITLE,
  summary: "Synthetic record made by scripts/rehearse-local-mcp.js; not a real bill.",
  publishedDateTime: "2027-01-06T10:00:00",
};
const FAKE_API = scratchPath("preload", "fake-api.mjs");
writeFileSync(FAKE_API, `
const BILLS = ${JSON.stringify({ 2025: [OLD_BILL], 2027: [NEW_BILL] })};
const TRANSCRIPTS = { 2027: [{ dateTime: "2027-01-06T11:00", sessionType: "REGULAR SESSION" }] };
const CALENDARS = { 2028: [{ year: 2028, calendarNumber: 1, calDate: "2028-01-10" }] };
const ok = (items) => ({ ok: true, status: 200, statusText: "OK",
  json: async () => ({ success: true, message: "", total: items.length, offsetStart: items.length ? 1 : 0, offsetEnd: items.length, limit: 1000, result: { items, size: items.length } }) });
globalThis.fetch = async (url) => {
  const p = new URL(String(url)).pathname.replace(/^\\/api\\/3/, "");
  let m;
  if ((m = /^\\/bills\\/(\\d{4})$/.exec(p))) return ok(BILLS[m[1]] ?? []);
  if ((m = /^\\/transcripts\\/(\\d{4})$/.exec(p))) return ok(TRANSCRIPTS[m[1]] ?? []);
  if ((m = /^\\/calendars\\/(\\d{4})$/.exec(p))) return ok(CALENDARS[m[1]] ?? []);
  if (/^\\/(agendas|hearings)\\/\\d{4}$/.test(p)) return ok([]);
  throw new Error("rehearsal fake API: unexpected request " + p);
};
`);

// ─── Checks and child processes ──────────────────────────────────────────────

let failures = 0;
function check(name, ok, detail = "") {
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

/** The environment of every child: scratch HOME and TMPDIR, a frozen clock, no credentials. */
function childEnv({ frozen, tz = "America/New_York", preloads = [NO_NETWORK], extra = {} }) {
  return {
    PATH: process.env.PATH,
    HOME: scratchPath("home"),
    TMPDIR: scratchPath("tmp"),
    TZ: tz,
    FROZEN_NOW: frozen,
    NODE_OPTIONS: [CLOCK, ...preloads].map(importFlag).join(" "),
    ...extra,
  };
}

function run(cmd, argv, env, label) {
  const r = spawnSync(cmd, argv, { cwd: ROOT, env, encoding: "utf8", timeout: 120_000 });
  if (r.error) throw r.error;
  return { status: r.status, out: `${r.stdout}\n${r.stderr}`, label };
}

/** Rows of every ordinary table, hashed, leaving out sync_state's run times. */
function tableDigest(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name").all().map((r) => r.name);
    const h = createHash("sha256");
    for (const t of tables) {
      const rows = t === "sync_state"
        ? db.prepare("SELECT key, value FROM sync_state WHERE key NOT LIKE '%_at%' AND key NOT LIKE 'fetched_%' ORDER BY key").all()
        : db.prepare(`SELECT * FROM "${t}" ORDER BY 1, 2`).all();
      h.update(`${t}\n${JSON.stringify(rows)}\n`);
    }
    return h.digest("hex");
  } finally {
    db.close();
  }
}

const COMMIT = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(COMMIT)) usage("cannot read this clone's commit (git rev-parse HEAD)");

function importInto(dbPath, frozen) {
  return run(process.execPath, [join(ROOT, "scripts", "fetch-data.js"), "--types=bills,calendars,agendas,transcripts", "--start-year=2025", "--delay-ms=0"],
    childEnv({ frozen, preloads: [FAKE_API], extra: { NYS_CORPUS_DB: scratchPath(dbPath), NYS_LEGISLATION_API_KEY: "rehearsal-offline-no-network" } }), "import");
}

function buildRelease(dbPath, outDir, frozen) {
  return run(process.execPath, [join(ROOT, "scripts", "build-release.js"), scratchPath(dbPath), scratchPath(outDir), `--commit=${COMMIT}`, "--level=1", `--now=${frozen}`],
    childEnv({ frozen }), "build-release");
}

function pullCorpus(fromDir, frozen) {
  return run("bash", [join(ROOT, "scripts", "pull-corpus.sh"), "--from-dir", scratchPath(fromDir), "--data-dir", scratchPath("data"), "--allow-stale"],
    childEnv({ frozen }), "pull-corpus");
}

const manifestOf = (dir) => JSON.parse(readFileSync(scratchPath(dir, "manifest.json"), "utf8"));
const linkTarget = () => readlinkSync(scratchPath("data", "corpus.db"));
const dataFiles = () => readdirSync(scratchPath("data")).sort().join(",");

async function startServer({ frozen, tz }) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "index.js")],
    env: childEnv({ frozen, tz, extra: { NYS_CORPUS_DB: scratchPath("data", "corpus.db") } }),
    stderr: "pipe",
    cwd: scratchPath("home"),
  });
  transport.stderr?.on("data", (d) => stderr.push(String(d)));
  const client = new Client({ name: "rehearse-local-mcp", version: "0" });
  await client.connect(transport);
  return {
    stderr,
    async call(name, a = {}) {
      const r = await client.callTool({ name, arguments: a });
      const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
      return { ...r, text, data: r.structuredContent ?? null };
    },
    close: () => client.close(),
  };
}

function buildIdIn(text) {
  return /release (corpus-\d{4}-\d{2}-\d{2}-[0-9a-f]{7}(?:-\d+)?)/.exec(text)?.[1] ?? null;
}

// ─── 1. Import ───────────────────────────────────────────────────────────────

console.log(`rehearse-local-mcp: scratch folder ${SCRATCH}`);
const BUILD_DAY_A = "2028-02-01T12:00:00-05:00";
mkdirSync(scratchPath("build-a"), { recursive: true });
let r = importInto("build-a/corpus.db", BUILD_DAY_A);
check("import: fetch-data.js fills the explicit scratch database from the fake API", r.status === 0, r.out.slice(-800));
const digest1 = tableDigest(scratchPath("build-a", "corpus.db"));
r = importInto("build-a/corpus.db", BUILD_DAY_A);
check("import: a repeat import is a no-op (same rows in every table)", r.status === 0 && tableDigest(scratchPath("build-a", "corpus.db")) === digest1);
{
  const db = new Database(scratchPath("build-a", "corpus.db"), { readonly: true });
  const s11 = db.prepare("SELECT session_year, title FROM bills WHERE print_no='S11' ORDER BY session_year").all();
  db.close();
  check("import: S11 is two bills, 2025 and 2027, under one number", s11.length === 2 && s11[0].session_year === 2025 && s11[1].session_year === 2027 && s11[1].title === NEW_TITLE);
}

// ─── 2. Package and install generation A ─────────────────────────────────────

r = buildRelease("build-a/corpus.db", "release-a", BUILD_DAY_A);
check("package: build-release.js makes generation A", r.status === 0, r.out.slice(-800));
const GEN_A = manifestOf("release-a").build_id;
mkdirSync(scratchPath("data"), { recursive: true });
r = pullCorpus("release-a", BUILD_DAY_A);
check("install: pull-corpus.sh installs generation A", r.status === 0 && linkTarget() === `${GEN_A}.db`, r.out.slice(-800));
const filesAfterA = dataFiles();
r = pullCorpus("release-a", BUILD_DAY_A);
check("install: installing generation A again changes nothing", r.status === 0 && linkTarget() === `${GEN_A}.db` && dataFiles() === filesAfterA, r.out.slice(-400));

// ─── 3. Ask the server, on frozen clocks under both host zones ───────────────

const ZONES = QUICK ? ["UTC"] : ["UTC", "America/New_York"];
// [frozen instant, the session a question with no year must use]
const CLOCKS = QUICK
  ? [["2026-12-31T23:59:00-05:00", 2025], ["2027-01-01T00:01:00-05:00", 2027]]
  : [
      ["2026-12-31T23:59:00-05:00", 2025], ["2027-01-01T00:01:00-05:00", 2027],
      ["2027-12-31T23:59:00-05:00", 2027], ["2028-01-01T00:01:00-05:00", 2027],
      ["2028-12-31T23:59:00-05:00", 2027], ["2029-01-01T00:01:00-05:00", 2029],
    ];

for (const tz of ZONES) {
  for (const [frozen, session] of CLOCKS) {
    const s = await startServer({ frozen, tz });
    try {
      const at = `${frozen} TZ=${tz}`;
      const bill = await s.call("get_bill", { print_no: "S11" });
      const want = session === 2025 ? OLD_BILL.title : session === 2027 ? NEW_TITLE : null;
      check(`clock ${at}: get_bill S11 with no year answers from session ${session}`,
        want ? !bill.isError && bill.text.includes(want) : !bill.text.includes(OLD_BILL.title) && !bill.text.includes(NEW_TITLE), bill.text.slice(0, 300));
      // search_bills with no year searches every session (its documented contract), whatever the clock.
      const found = await s.call("search_bills", { term: "Rehearsal" });
      const in25 = await s.call("search_bills", { term: "Rehearsal", session_year: 2025 });
      check(`clock ${at}: search_bills finds the 2027 S11 with no year, and not in session 2025`,
        found.text.includes(NEW_TITLE) && !in25.text.includes(NEW_TITLE), found.text.slice(0, 300));
    } finally {
      await s.close();
    }
  }
}

{
  const s = await startServer({ frozen: "2028-02-01T12:00:00-05:00", tz: "UTC" });
  try {
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    const neu = await s.call("get_bill", { print_no: "S11", session_year: 2028 });
    check("bills sharing a number: get_bill S11 2025 is the 2025 bill", old.text.includes(OLD_BILL.title) && !old.text.includes(NEW_TITLE));
    check("bills sharing a number: get_bill S11 with the even year 2028 is the 2027 bill", neu.text.includes(NEW_TITLE) && !neu.text.includes(OLD_BILL.title));
    const v25 = await s.call("find_bill_video", { print_no: "S11", session_year: 2025 });
    const v27 = await s.call("find_bill_video", { print_no: "S11", session_year: 2027 });
    check("find_bill_video S11 2025 and 2027 answer for their own session", !v25.isError && !v27.isError && v25.text !== v27.text && !v27.text.includes("2025-01"), `${v25.text.slice(0, 200)} | ${v27.text.slice(0, 200)}`);
    const day = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
    check("find_video_by_date 2027-01-06: the Senate floor session from the local transcript list", !day.isError && day.text.includes("2027-01-06T11:00"), day.text.slice(0, 300));
    const cal = await s.call("find_video_by_date", { date: "2028-01-10", chamber: "senate", kind: "floor_session" });
    check("find_video_by_date 2028-01-10: floor calendar 1 of 2028 (second year of the 2027 term)", !cal.isError && /calendar 1\b/.test(cal.text), cal.text.slice(0, 300));
    const empty = await s.call("find_video_by_date", { date: "2027-01-07" });
    check("missing date: 2027-01-07 has nothing, and the answer says so instead of erroring", !empty.isError && /Nothing found/.test(empty.text), empty.text.slice(0, 300));
    const bad = await s.call("find_video_by_date", { date: "2027-02-30" });
    check("missing date: 2027-02-30 is refused as no such date", bad.isError === true, bad.text.slice(0, 200));
    const about = await s.call("about_data");
    check("about_data names generation A", buildIdIn(about.text) === GEN_A, about.text.slice(0, 300));
  } finally {
    await s.close();
  }
}

// ─── 4. A corrupt generation is refused; the previous one keeps answering ────

const BUILD_DAY_B = "2028-02-02T12:00:00-05:00";
const before = await startServer({ frozen: BUILD_DAY_B, tz: "UTC" });
try {
  mkdirSync(scratchPath("build-b"), { recursive: true });
  r = importInto("build-b/corpus.db", BUILD_DAY_B);
  check("import: generation B into its own scratch database", r.status === 0, r.out.slice(-400));

  // B1: the compressed file does not match its manifest.
  r = buildRelease("build-b/corpus.db", "release-b1", BUILD_DAY_B);
  const m1 = manifestOf("release-b1");
  const zst1 = scratchPath("release-b1", m1.files.compressed.name);
  const bytes = readFileSync(zst1);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(zst1, bytes);
  r = pullCorpus("release-b1", BUILD_DAY_B);
  check("reject: a generation whose file fails its SHA-256 is refused", r.status === 1 && linkTarget() === `${GEN_A}.db`, r.out.slice(-400));

  // B2: checksums match, but the database inside is damaged.
  r = buildRelease("build-b/corpus.db", "release-b2", BUILD_DAY_B);
  const m2 = manifestOf("release-b2");
  const raw2 = scratchPath("release-b2", m2.files.raw.name);
  const db2 = readFileSync(raw2);
  const page = 4096;
  for (let i = page; i < Math.min(db2.length, page * 3); i++) db2[i] = 0x5a; // overwrite pages 2-3
  writeFileSync(raw2, db2);
  const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
  const zst2 = scratchPath("release-b2", m2.files.compressed.name);
  const z = run("zstd", ["-q", "-f", "-1", "--long=27", raw2, "-o", zst2], childEnv({ frozen: BUILD_DAY_B }), "zstd");
  m2.files.raw.sha256 = sha(raw2);
  m2.files.raw.bytes = readFileSync(raw2).length;
  m2.files.compressed.sha256 = sha(zst2);
  m2.files.compressed.bytes = readFileSync(zst2).length;
  writeFileSync(scratchPath("release-b2", "manifest.json"), JSON.stringify(m2, null, 2));
  r = pullCorpus("release-b2", BUILD_DAY_B);
  check("reject: a generation whose database fails PRAGMA quick_check is refused", z.status === 0 && r.status === 1 && linkTarget() === `${GEN_A}.db`, r.out.slice(-400));

  const still = await before.call("about_data");
  const stillBill = await before.call("get_bill", { print_no: "S11", session_year: 2027 });
  check("reject: the server started before still answers with generation A", buildIdIn(still.text) === GEN_A && stillBill.text.includes(NEW_TITLE));
} finally {
  await before.close();
}

// ─── 5. A good generation installs; rolling back is read back too ────────────

r = buildRelease("build-b/corpus.db", "release-b", BUILD_DAY_B);
const GEN_B = manifestOf("release-b").build_id;
r = pullCorpus("release-b", BUILD_DAY_B);
check("promote: a good generation B installs", r.status === 0 && GEN_B !== GEN_A && linkTarget() === `${GEN_B}.db`, r.out.slice(-400));
{
  const s = await startServer({ frozen: BUILD_DAY_B, tz: "UTC" });
  try {
    const about = await s.call("about_data");
    const neu = await s.call("get_bill", { print_no: "S11", session_year: 2027 });
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    check("read back: generation B, one new and one historical record", buildIdIn(about.text) === GEN_B && neu.text.includes(NEW_TITLE) && old.text.includes(OLD_BILL.title));
  } finally {
    await s.close();
  }
}
const { swapSymlink } = await import("./lib/corpus-release.js");
const previous = `${GEN_A}.db`;
check("rollback: generation A was kept beside B", existsSync(scratchPath("data", previous)));
swapSymlink(scratchPath("data", "corpus.db"), previous);
{
  const s = await startServer({ frozen: BUILD_DAY_B, tz: "UTC" });
  try {
    const about = await s.call("about_data");
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    check("rollback: read back generation A after pointing corpus.db back", buildIdIn(about.text) === GEN_A && old.text.includes(OLD_BILL.title));
  } finally {
    await s.close();
  }
}

// ─── Network ─────────────────────────────────────────────────────────────────

const attempts = readFileSync(NET_LOG, "utf8").split("\n").filter(Boolean);
check("offline: no process asked the network", attempts.length === 0, attempts.slice(0, 3).join(", "));

console.log(`rehearse-local-mcp: ${failures === 0 ? "all checks passed" : `${failures} check(s) failed`} (scratch folder ${SCRATCH})`);
process.exit(failures === 0 ? 0 : 1);
