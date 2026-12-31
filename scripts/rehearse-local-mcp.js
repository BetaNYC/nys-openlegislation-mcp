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
 *  1b. Machine transcripts (#199). import-machine-transcripts.js imports the fixture exports
 *      (test/fixtures/machine-transcripts: a Senate floor day, an Assembly floor clip, a joint
 *      budget hearing with two recordings) into the same explicit scratch database, twice: the
 *      second import must change nothing.
 *  1c. Nightly sync (#177 review). The real scripts/sync.js, on a copy imported on Dec 29, 2026
 *      (session 2025 only), against a fake update feed on frozen clocks: Dec 30, 2026 02:00
 *      (prefiled 2027 bills land under session 2027, never 2025; get_bill answers from the copy),
 *      Jan 1, 2027 00:45 (the window across midnight brings the Dec 31 and Jan 1 bills) and
 *      Jan 6, 2027 23:00 (the first session day's bill action, floor calendar and transcript).
 *      Every window ends 2 minutes before the frozen New York time; the watermark follows.
 *   2. Package. build-release.js turns it into a corpus release (generation = build_id), and
 *      pull-corpus.sh --from-dir installs it as <scratch>/data/corpus.db, the way a host does.
 *      Installing the same release again must change nothing. The freshness check is skipped
 *      (--allow-stale): the fixture holds only a few types, and freshness is not rehearsed here.
 *   3. Ask. The built server (dist/index.js) is started over stdio with NYS_CORPUS_DB pointing
 *      at that corpus, no API key, and a preload that refuses every network request. It is
 *      asked search_bills, get_bill, find_video_by_date, find_bill_video and about_data, on a
 *      frozen clock on Dec 31 and Jan 1 for 2027, 2028 and 2029 (a minute and half an hour either
 *      side of New York midnight) and on Jan 6, 2027 21:00 and Jan 7, 2027 05:00, under TZ=UTC
 *      and TZ=America/New_York. The machine transcripts are asked for the Senate day, the Assembly
 *      clip and the joint hearing from both chambers: labeled "machine transcript", apart from
 *      the official events, with links that open YouTube at the second and give the Granicus
 *      clip with its offset.
 *   4. Reject. A second generation with a bad checksum, then one whose database fails
 *      PRAGMA quick_check, must be refused by pull-corpus.sh, while corpus.db still points at
 *      the first and a server started before the attempt still answers with the first
 *      generation's build_id. A corrupt machine-transcript export generation (a file that no
 *      longer matches its manifest) is refused by the importer with nothing written, while the
 *      running server keeps answering the first generation's machine transcripts.
 *   5. Promote and roll back. A good second generation installs and is read back by build_id,
 *      with its one B-only machine transcript; pointing corpus.db back at the first
 *      (docs/runbooks/corpus-read-back-and-rollback.md) is read back too, and the B-only machine
 *      transcript is gone again.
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
import { dataKey } from "./lib/session-clock.js";
import { contentSha256, exportFileName, writeGenerationManifest } from "./lib/machine-transcripts.js";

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

// No process the rehearsal starts may reach the network. In every node child: fetch, http(s)
// request/get, net and tls connections are logged and refused. For shell steps: curl and wget
// on PATH are replaced by stubs that log and fail.
const NO_NETWORK = scratchPath("preload", "no-network.mjs");
writeFileSync(NO_NETWORK, `
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
const log = (what) => appendFileSync(${JSON.stringify(NET_LOG)}, what + "\\n");
const refuse = (name) => (...a) => { log(name + " " + String(a[0]?.href ?? a[0]?.host ?? a[0])); throw new Error("rehearsal: network refused (" + name + ")"); };
globalThis.fetch = async (url) => { log("fetch " + String(url)); throw new Error("rehearsal: network refused"); };
for (const [mod, name] of [[http, "http"], [https, "https"]]) { mod.request = refuse(name + ".request"); mod.get = refuse(name + ".get"); }
net.connect = net.createConnection = refuse("net.connect");
tls.connect = refuse("tls.connect");
syncBuiltinESMExports();
`);
const STUB_BIN = scratchPath("bin");
mkdirSync(STUB_BIN, { recursive: true });
for (const tool of ["curl", "wget"]) {
  writeFileSync(join(STUB_BIN, tool), `#!/bin/sh\necho "${tool} $*" >> ${JSON.stringify(NET_LOG)}\necho "rehearsal: network refused (${tool})" >&2\nexit 7\n`, { mode: 0o755 });
}

// ─── The fake Open Legislation API for the import (generated replies) ────────

const recorded = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "live", "bills-list-2025.json"), "utf8"));
const OLD_BILL = recorded.body.result.items.find((b) => b.printNo === "S11");
if (!OLD_BILL) usage("test/fixtures/live/bills-list-2025.json no longer holds S11");
const OLD_DATES = [...new Set(OLD_BILL.actions.items.map((a) => a.date))].sort();

/** A synthetic bill in the recorded list shape, with its own actions (never another bill's). */
function synthBill(session, printNo, title, actions) {
  const billId = { basePrintNo: printNo, session, basePrintNoStr: `${printNo}-${session}`, printNo, version: "" };
  return {
    ...OLD_BILL,
    session, printNo, basePrintNo: printNo, basePrintNoStr: `${printNo}-${session}`, year: Number(actions[0][0].slice(0, 4)),
    title,
    summary: "Synthetic record made by scripts/rehearse-local-mcp.js; not a real bill.",
    publishedDateTime: `${actions[0][0]}T10:00:00`,
    substitutedBy: null, reprintOf: null, signed: false, adopted: false, vetoed: false,
    status: { statusType: "IN_SENATE_COMM", statusDesc: "In Senate Committee", actionDate: actions[0][0], committeeName: "Health", billCalNo: null },
    milestones: { items: [], size: 0 },
    actions: { items: actions.map(([date, text], i) => ({ billId, date, chamber: "SENATE", sequenceNo: i + 1, text })), size: actions.length },
  };
}
const NEW_TITLE = "Rehearsal bill (synthetic): the 2027 S11 is a different bill from the 2025 S11";
// The 2027 S11 has an action in 2028, the second year of its term (calendar numbers restart).
const NEW_BILL = synthBill(2027, "S11", NEW_TITLE, [["2027-01-06", "REFERRED TO HEALTH"], ["2028-01-10", "ADVANCED TO THIRD READING CAL.1"]]);
const NEW_DATES = ["2027-01-06", "2028-01-10"];
const BILL_2029_TITLE = "Rehearsal bill (synthetic): the 2029 S11, first day of the 2029-2030 Legislature";
const BILL_2029 = synthBill(2029, "S11", BILL_2029_TITLE, [["2029-01-01", "REFERRED TO RULES"], ["2029-01-09", "ADVANCED TO THIRD READING CAL.2"]]);
const B_ONLY_TITLE = "Rehearsal bill (synthetic): only generation B has S12";
const B_ONLY = synthBill(2027, "S12", B_ONLY_TITLE, [["2027-01-07", "REFERRED TO FINANCE"]]);
const FAKE_API = scratchPath("preload", "fake-api.mjs");
writeFileSync(FAKE_API, `
const GEN_B = process.env.REHEARSAL_GENERATION === "B";
const BILLS = ${JSON.stringify({ 2025: [OLD_BILL], 2027: [NEW_BILL], 2029: [BILL_2029] })};
if (GEN_B) BILLS[2027] = [...BILLS[2027], ${JSON.stringify(B_ONLY)}];
const TRANSCRIPTS = { 2027: [{ dateTime: "2027-01-06T11:00", sessionType: "REGULAR SESSION" }] };
const CALENDARS = { 2028: [{ year: 2028, calendarNumber: 1, calDate: "2028-01-10" }] };
const ok = (items) => ({ ok: true, status: 200, statusText: "OK",
  json: async () => ({ success: true, message: "", total: items.length, offsetStart: items.length ? 1 : 0, offsetEnd: items.length, limit: 1000, result: { items, size: items.length } }) });
globalThis.fetch = async (url) => {
  const p = new URL(String(url)).pathname.replace(/^\\/api\\/3/, "");
  let m;
  // Like the real API, a bill is listed only once it exists: published on or before "now" (New York
  // wall time, the frozen clock). A Dec 29 fetch of session 2027 sees no bill first filed Jan 6.
  if ((m = /^\\/bills\\/(\\d{4})$/.exec(p))) {
    const wall = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium" }).format(new Date()).replace(" ", "T");
    return ok((BILLS[m[1]] ?? []).filter((b) => !b.publishedDateTime || b.publishedDateTime.slice(0, 19) <= wall));
  }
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
    PATH: `${STUB_BIN}:${process.env.PATH}`,
    HOME: scratchPath("home"),
    TMPDIR: scratchPath("tmp"),
    TZ: tz,
    FROZEN_NOW: frozen,
    BETANYC_NOTICES: "off", // the rehearsal is offline; test/notices.test.js covers the notes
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
      // Only the per-run download stamps are left out; the sync watermark (last_synced_at) counts.
      const rows = t === "sync_state"
        ? db.prepare("SELECT key, value FROM sync_state WHERE key NOT LIKE 'fetched\\_at\\_%' ESCAPE '\\' AND key <> 'detail_level_inferred' ORDER BY key").all()
        : db.prepare(`SELECT * FROM "${t}" ORDER BY 1, 2`).all();
      h.update(`${t}\n${JSON.stringify(rows)}\n`);
    }
    return h.digest("hex");
  } finally {
    db.close();
  }
}

const PKG_VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const COMMIT = spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim();
if (!/^[0-9a-f]{40}$/.test(COMMIT)) usage("cannot read this clone's commit (git rev-parse HEAD)");

function importInto(dbPath, frozen, generation = "A") {
  return run(process.execPath, [join(ROOT, "scripts", "fetch-data.js"), "--types=bills,calendars,agendas,transcripts", "--start-year=2025", "--delay-ms=0"],
    childEnv({ frozen, preloads: [NO_NETWORK, FAKE_API], extra: { NYS_CORPUS_DB: scratchPath(dbPath), NYS_LEGISLATION_API_KEY: "rehearsal-offline-no-network", REHEARSAL_GENERATION: generation } }), "import");
}

function buildRelease(dbPath, outDir, frozen) {
  return run(process.execPath, [join(ROOT, "scripts", "build-release.js"), scratchPath(dbPath), scratchPath(outDir), `--commit=${COMMIT}`, "--level=1", `--now=${frozen}`],
    childEnv({ frozen }), "build-release");
}

function pullCorpus(fromDir, frozen) {
  return run("bash", [join(ROOT, "scripts", "pull-corpus.sh"), "--from-dir", scratchPath(fromDir), "--data-dir", scratchPath("data"), "--allow-stale"],
    childEnv({ frozen }), "pull-corpus");
}

/** Machine-transcript import (#199) into an explicit scratch database, from a scratch folder. */
function importMachine(dbPath, fromDir, frozen) {
  return run(process.execPath, [join(ROOT, "scripts", "import-machine-transcripts.js"), `--db=${scratchPath(dbPath)}`, `--dir=${scratchPath(fromDir)}`, `--now=${frozen}`],
    childEnv({ frozen }), "import-machine-transcripts");
}
/** A scratch copy of the fixture exports, plus any extra exports, with a fresh manifest. */
const FIXTURE_EXPORTS = join(ROOT, "test", "fixtures", "machine-transcripts");
function exportFolder(name, generation, extra = []) {
  const dir = scratchPath(name);
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(FIXTURE_EXPORTS).filter((x) => x.endsWith(".machine-transcript.json"))) writeFileSync(join(dir, f), readFileSync(join(FIXTURE_EXPORTS, f)));
  for (const rec of extra) writeFileSync(join(dir, exportFileName(rec.source_id)), JSON.stringify(rec));
  writeGenerationManifest(dir, { generation, now: new Date("2029-01-02T12:00:00-05:00") });
  return name;
}
/** Generation B's one extra recording: a Senate committee meeting on Jan 7, 2027 (synthetic). */
function bOnlyExport() {
  const segments = [{ i: 0, start_s: 3, end_s: 9.5, text: "Generation B only: the committee will come to order.", speaker: { label: "SPEAKER_00", name_guess: null, name_source: null, confidence: null } }];
  const title = "Senate Standing Committee on Health - January 7, 2027 (rehearsal, generation B only)";
  return {
    format: 1, kind_of_text: "machine transcript", label: "machine", source_id: "yt:rehearsalB1",
    sitting_id: "senate:2027-01-07:committee:regular:1",
    data_key: dataKey({ event_date: "2027-01-07", chamber: "senate", kind: "committee", source_id: "yt:rehearsalB1", title }),
    media: { url: "https://www.youtube.com/watch?v=rehearsalB1", duration_s: 60, title, published_at: null, sha256_audio: null },
    asr: { engine: "rehearsal", engine_version: null, pipeline_commit: null, made_at: "2029-01-03T01:00:00-05:00", language: "en", chunked: false },
    segments,
    checks: { segments: 1, chars: [...segments[0].text].length, content_sha256: contentSha256(segments) },
  };
}

const manifestOf = (dir) => JSON.parse(readFileSync(scratchPath(dir, "manifest.json"), "utf8"));
const linkTarget = () => readlinkSync(scratchPath("data", "corpus.db"));
const dataFiles = () => readdirSync(scratchPath("data")).sort().join(",");

async function startServer({ frozen, tz, db = null }) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "index.js")],
    env: childEnv({ frozen, tz, extra: { NYS_CORPUS_DB: db ? scratchPath(db) : scratchPath("data", "corpus.db") } }),
    stderr: "pipe",
    cwd: scratchPath("home"),
  });
  transport.stderr?.on("data", (d) => stderr.push(String(d)));
  const client = new Client({ name: "rehearse-local-mcp", version: "0" });
  await client.connect(transport);
  return {
    stderr,
    version: client.getServerVersion()?.version ?? null,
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

/** The JSON body of a data answer (the text before its source lines), or null. */
function body(answer) {
  try {
    return JSON.parse(answer.text.split("\n\n---")[0]);
  } catch {
    return null;
  }
}
/** A local get_bill that succeeded, for this session, with this title. */
const isBill = (a, session, title) => !a.isError && body(a)?.session === session && body(a)?.title === title;
/** A local answer that succeeded and says the record is not in the copy. */
const isNotFound = (a) => !a.isError && body(a)?.result === "not_found_in_local_corpus";
/** The source ids of an answer's machine transcripts, sorted. */
const machineIds = (a) => (body(a)?.machine_transcripts ?? []).map((m) => m.recording?.source_id).sort().join(",");
/** Every machine transcript in an answer is labeled, and no official event mentions one. */
const labeled = (a) => (body(a)?.machine_transcripts ?? []).every((m) => m.label === "machine transcript") &&
  !/"label"|youtube\.com\/watch|SPEAKER_/.test(JSON.stringify(body(a)?.events ?? [])); // an event may point to machine_transcripts, never hold its text or links
/** The print numbers and sessions a local search returned. */
const hits = (a) => (body(a)?.items ?? []).map((i) => `${i.result?.printNo}-${i.result?.session}`).sort().join(",");

// ─── 1. Import ───────────────────────────────────────────────────────────────

console.log(`rehearse-local-mcp: scratch folder ${SCRATCH}`);
const BUILD_DAY_A = "2029-01-02T12:00:00-05:00";
mkdirSync(scratchPath("build-a"), { recursive: true });
let r = importInto("build-a/corpus.db", BUILD_DAY_A);
check("import: fetch-data.js fills the explicit scratch database from the fake API", r.status === 0, r.out.slice(-800));
const digest1 = tableDigest(scratchPath("build-a", "corpus.db"));
const watermark = () => {
  const db = new Database(scratchPath("build-a", "corpus.db"), { readonly: true });
  try {
    return db.prepare("SELECT value FROM sync_state WHERE key='last_synced_at'").get()?.value ?? null;
  } finally {
    db.close();
  }
};
const watermark1 = watermark();
// An hour later: a repeat import must not move the watermark (that would skip updates in between).
r = importInto("build-a/corpus.db", "2029-01-02T13:00:00-05:00");
check("import: a repeat import an hour later is a no-op (same rows, same sync watermark)",
  r.status === 0 && watermark1 !== null && watermark() === watermark1 && tableDigest(scratchPath("build-a", "corpus.db")) === digest1, `${watermark1} -> ${watermark()}`);
{
  const db = new Database(scratchPath("build-a", "corpus.db"), { readonly: true });
  const s11 = db.prepare("SELECT session_year, title FROM bills WHERE print_no='S11' ORDER BY session_year").all();
  const s12 = db.prepare("SELECT COUNT(*) AS n FROM bills WHERE print_no='S12'").get().n;
  db.close();
  check("import: S11 is three bills (2025, 2027, 2029) under one number; S12 is not in generation A",
    JSON.stringify(s11) === JSON.stringify([{ session_year: 2025, title: OLD_BILL.title }, { session_year: 2027, title: NEW_TITLE }, { session_year: 2029, title: BILL_2029_TITLE }]) && s12 === 0);
}

// ─── 1b. Machine transcripts (#199) ──────────────────────────────────────────

exportFolder("exports-a", "mt-rehearsal-a");
r = importMachine("build-a/corpus.db", "exports-a", BUILD_DAY_A);
check("machine transcripts: the fixture exports go into the explicit scratch database", r.status === 0 && /imported 4, unchanged 0, rejected 0/.test(r.out), r.out.slice(-600));
const digestMachine = tableDigest(scratchPath("build-a", "corpus.db"));
r = importMachine("build-a/corpus.db", "exports-a", "2029-01-02T13:00:00-05:00");
check("machine transcripts: a repeat import is a no-op (same rows, same sync_state)",
  r.status === 0 && /imported 0, unchanged 4, rejected 0/.test(r.out) && tableDigest(scratchPath("build-a", "corpus.db")) === digestMachine, r.out.slice(-400));

// ─── 1c. The nightly sync on frozen clocks around the rollover (#177 review) ─────
//
// The real scripts/sync.js (the nightly job), on a copy imported on Dec 29, 2026 (session 2025
// only), run three times against a fake update feed: Dec 30, 2026 02:00 (prefiled 2027 bills seen
// before Jan 1 must land under session 2027, never 2025), Jan 1, 2027 00:45 (the window across
// midnight brings a bill prefiled late on Dec 31 and one from just after midnight), and Jan 6,
// 2027 23:00 (the first session day: a bill action, floor calendar 1 and the floor transcript).
// Each run's window must end 2 minutes before the frozen New York time and the watermark follow.

const SYNC_LOG = scratchPath("preload", "sync-requests.log");
const prefiled = (printNo, title, day) => synthBill(2027, printNo, `Rehearsal bill (synthetic): ${title}`, [[day, "PREFILED AND REFERRED TO RULES"]]);
// [when it changed upstream (New York wall time), the update, the record the item call returns]
const SYNC_UPDATES = [
  ["2026-12-29T10:00:00", { contentType: "BILL", id: { basePrintNo: "S100", session: 2027 } }, prefiled("S100", "prefiled S100 for 2027", "2026-12-29")],
  ["2026-12-29T11:00:00", { contentType: "BILL", id: { basePrintNo: "S101", session: 2027 } }, prefiled("S101", "prefiled S101 for 2027", "2026-12-29")],
  ["2026-12-31T23:30:00", { contentType: "BILL", id: { basePrintNo: "S102", session: 2027 } }, prefiled("S102", "prefiled late on Dec 31", "2026-12-31")],
  ["2027-01-01T00:30:00", { contentType: "BILL", id: { basePrintNo: "S103", session: 2027 } }, prefiled("S103", "filed just after midnight", "2027-01-01")],
  ["2027-01-06T15:00:00", { contentType: "BILL", id: { basePrintNo: "S100", session: 2027 } },
    synthBill(2027, "S100", "Rehearsal bill (synthetic): prefiled S100 for 2027", [["2026-12-29", "PREFILED AND REFERRED TO RULES"], ["2027-01-06", "REFERRED TO HEALTH"]])],
  ["2027-01-06T16:00:00", { contentType: "CALENDAR", id: { year: 2027, calendarNumber: 1 } }, { year: 2027, calendarNumber: 1, calDate: "2027-01-06" }],
];
const SYNC_FLOOR = [["2027-01-06T17:00:00", { transcriptId: { dateTime: "2027-01-06T11:00", sessionType: "REGULAR SESSION" } },
  { dateTime: "2027-01-06T11:00", sessionType: "REGULAR SESSION", location: "ALBANY, NEW YORK" }]];
const FAKE_SYNC_API = scratchPath("preload", "fake-sync-api.mjs");
writeFileSync(FAKE_SYNC_API, `
import { appendFileSync } from "node:fs";
const UPDATES = ${JSON.stringify(SYNC_UPDATES)};
const FLOOR = ${JSON.stringify(SYNC_FLOOR)};
const reply = (body) => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(),
  json: async () => ({ success: true, message: "", ...body }), text: async () => JSON.stringify({ success: true, message: "", ...body }) });
const page = (items, q) => {
  const offset = Number(q.get("offset") ?? 1), limit = Number(q.get("limit") ?? 1000);
  const part = items.slice(offset - 1, offset - 1 + limit);
  return reply({ total: items.length, offsetStart: part.length ? offset : 0, offsetEnd: offset - 1 + part.length, limit, result: { items: part, size: part.length } });
};
// An update is in the window when from < changed <= to (New York wall times compare as text).
const inWindow = (rows, from, to) => rows.filter(([at]) => at > from.slice(0, 19) && at <= to.slice(0, 19));
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const p = decodeURIComponent(u.pathname.replace(/^\\/api\\/3/, ""));
  appendFileSync(${JSON.stringify(SYNC_LOG)}, p + "\\n");
  let m;
  if ((m = /^\\/updates\\/([^/]+)\\/([^/]+)$/.exec(p))) return page(inWindow(UPDATES, m[1], m[2]).map((r) => r[1]), u.searchParams);
  if ((m = /^\\/transcripts\\/updates\\/([^/]+)\\/([^/]+)$/.exec(p))) return page(inWindow(FLOOR, m[1], m[2]).map((r) => r[1]), u.searchParams);
  if (/^\\/(laws\\/updates|laws\\/tree\\/updates|hearings\\/updates)\\//.test(p)) return page([], u.searchParams);
  if (p === "/laws/repealed") return page([], u.searchParams);
  if ((m = /^\\/bills\\/(\\d{4})\\/([A-Z]\\d+)$/.exec(p))) {
    // the newest record of that bill among the updates already published (it may change later)
    const rows = UPDATES.filter(([, x]) => x.contentType === "BILL" && String(x.id.session) === m[1] && x.id.basePrintNo === m[2]);
    const now = new Date();
    const wall = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/New_York", dateStyle: "short", timeStyle: "medium" }).format(now).replace(" ", "T");
    const seen = rows.filter(([at]) => at <= wall);
    if (seen.length) return reply({ result: seen[seen.length - 1][2] });
  }
  if ((m = /^\\/calendars\\/(\\d{4})\\/(\\d+)$/.exec(p))) {
    const row = UPDATES.find(([, x]) => x.contentType === "CALENDAR" && String(x.id.year) === m[1] && String(x.id.calendarNumber) === m[2]);
    if (row) return reply({ result: row[2] });
  }
  if ((m = /^\\/transcripts\\/([^/]+)\\/([^/]+)$/.exec(p))) {
    const row = FLOOR.find(([, x]) => x.transcriptId.dateTime === m[1] && x.transcriptId.sessionType === m[2]);
    if (row) return reply({ result: row[2] });
  }
  throw new Error("rehearsal fake sync API: unexpected request " + p);
};
`);

function nightlySync(dbPath, frozen, tz) {
  return run(process.execPath, [join(ROOT, "scripts", "sync.js"), "--delay-ms=0"],
    childEnv({ frozen, tz, preloads: [NO_NETWORK, FAKE_SYNC_API],
      extra: { NYS_CORPUS_DB: scratchPath(dbPath), NYS_LEGISLATION_API_KEY: "rehearsal-offline-no-network", NYS_API_MIN_INTERVAL_MS: "0" } }), "sync");
}
function readDb(dbPath, fn) {
  const db = new Database(scratchPath(dbPath), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const billsIn = (dbPath) => readDb(dbPath, (db) => db.prepare("SELECT print_no || '-' || session_year AS b FROM bills ORDER BY session_year, print_no").all().map((x) => x.b).join(","));
const stateOf = (dbPath, key) => readDb(dbPath, (db) => db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key)?.value ?? null);
const updateWindows = () => readFileSync(SYNC_LOG, "utf8").split("\n").filter((l) => l.startsWith("/updates/")).map((l) => l.split("/").slice(2).join("/"));

const SYNC_NIGHTS = [
  // [frozen New York time, the window's end (2 minutes before), what must hold after]
  ["2026-12-30T02:00:00-05:00", "2026-12-30T01:58:00"],
  ["2027-01-01T00:45:00-05:00", "2027-01-01T00:43:00"],
  ["2027-01-06T23:00:00-05:00", "2027-01-06T22:58:00"],
];
const ZONES_SYNC = QUICK ? ["UTC"] : ["UTC", "America/New_York"];
for (const tz of ZONES_SYNC) {
  const dbPath = `sync-${tz.replace("/", "-")}/corpus.db`;
  mkdirSync(scratchPath(dirname(dbPath)), { recursive: true });
  writeFileSync(SYNC_LOG, "");
  // The copy as it stands before the rollover: imported on Dec 29, 2026, session 2025 only.
  r = importInto(dbPath, "2026-12-29T03:00:00-05:00");
  const before = billsIn(dbPath);
  check(`nightly sync TZ=${tz}: the copy imported on Dec 29, 2026 holds session 2025 only`, r.status === 0 && before === "S11-2025", `${before} ${r.out.slice(-400)}`);
  const watermarks = [];
  const ends = [];
  let at = `2026-12-30 TZ=${tz}`;
  r = nightlySync(dbPath, SYNC_NIGHTS[0][0], tz);
  watermarks.push(stateOf(dbPath, "last_synced_at"));
  ends.push(updateWindows().at(-1));
  check(`nightly sync ${at}: prefiled 2027 bills land under session 2027, none under 2025`,
    r.status === 0 && billsIn(dbPath) === "S11-2025,S100-2027,S101-2027", `${billsIn(dbPath)} ${r.out.slice(-600)}`);
  {
    const s = await startServer({ frozen: SYNC_NIGHTS[0][0], tz, db: dbPath });
    try {
      const b27 = await s.call("get_bill", { print_no: "S100", session_year: 2027 });
      const b25 = await s.call("get_bill", { print_no: "S100", session_year: 2025 });
      check(`nightly sync ${at}: get_bill S100 2027 answers from the synced copy; 2025 has no S100`,
        isBill(b27, 2027, "Rehearsal bill (synthetic): prefiled S100 for 2027") && isNotFound(b25), `${b27.text.slice(0, 200)} | ${b25.text.slice(0, 200)}`);
    } finally {
      await s.close();
    }
  }
  at = `2027-01-01 TZ=${tz}`;
  r = nightlySync(dbPath, SYNC_NIGHTS[1][0], tz);
  watermarks.push(stateOf(dbPath, "last_synced_at"));
  ends.push(updateWindows().at(-1));
  check(`nightly sync ${at}: the window from Dec 30 to just after midnight brings the Dec 31 and Jan 1 bills, under 2027`,
    r.status === 0 && billsIn(dbPath) === "S11-2025,S100-2027,S101-2027,S102-2027,S103-2027" && stateOf(dbPath, "fresh_at_bills") === watermarks[1],
    `${billsIn(dbPath)} fresh_at_bills=${stateOf(dbPath, "fresh_at_bills")} ${r.out.slice(-600)}`);
  at = `2027-01-06 TZ=${tz}`;
  r = nightlySync(dbPath, SYNC_NIGHTS[2][0], tz);
  watermarks.push(stateOf(dbPath, "last_synced_at"));
  ends.push(updateWindows().at(-1));
  const day = readDb(dbPath, (db) => ({
    s100: JSON.parse(db.prepare("SELECT raw_json FROM bills WHERE session_year = 2027 AND print_no = 'S100'").get()?.raw_json ?? "{}").actions?.items?.map((a) => a.date).join(","),
    cal: db.prepare("SELECT year, calendar_no, cal_date FROM calendars ORDER BY year, calendar_no").all().map((c) => `${c.year}/${c.calendar_no}/${c.cal_date}`).join(","),
    floor: db.prepare("SELECT date_time, year FROM floor_transcripts ORDER BY date_time").all().map((f) => `${f.date_time}/${f.year}`).join(","),
  }));
  check(`nightly sync ${at}: the first session day's bill action, floor calendar and floor transcript, all 2027`,
    r.status === 0 && billsIn(dbPath) === "S11-2025,S100-2027,S101-2027,S102-2027,S103-2027" && day.s100 === "2026-12-29,2027-01-06"
      && day.cal === "2027/1/2027-01-06" && day.floor === "2027-01-06T11:00/2027",
    `${JSON.stringify(day)} ${r.out.slice(-600)}`);
  const wantEnds = SYNC_NIGHTS.map((n) => n[1]);
  const wantMarks = SYNC_NIGHTS.map((n) => `${n[1]}-05:00`);
  const starts = updateWindows().map((w) => decodeURIComponent(w.split("/")[0]).slice(0, 19));
  check(`nightly sync TZ=${tz}: every window ends 2 minutes before the frozen New York time, and the watermark follows`,
    JSON.stringify(ends.map((e) => decodeURIComponent(e.split("/")[1]).slice(0, 19))) === JSON.stringify(wantEnds)
      && JSON.stringify(watermarks) === JSON.stringify(wantMarks)
      && starts[1] === wantEnds[0] && starts[2] === wantEnds[1],
    `ends ${ends.join(" ")} | watermarks ${watermarks.join(" ")}`);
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
      // The rollover rehearsal's clocks (#198, pipeline/audio/rehearse_rollover.py): the night run
      // half an hour either side of New York midnight (UTC already reads Jan 1 at 23:30 Dec 31), the
      // first session day's night run and the next morning.
      ["2026-12-31T23:30:00-05:00", 2025], ["2027-01-01T00:30:00-05:00", 2027],
      ["2027-01-06T21:00:00-05:00", 2027], ["2027-01-07T05:00:00-05:00", 2027],
      ["2027-12-31T23:30:00-05:00", 2027], ["2028-01-01T00:30:00-05:00", 2027],
      ["2028-12-31T23:30:00-05:00", 2027], ["2029-01-01T00:30:00-05:00", 2029],
    ];
const TITLE_OF = { 2025: OLD_BILL.title, 2027: NEW_TITLE, 2029: BILL_2029_TITLE };
// The finder's events come from floor and committee actions, never from a referral alone. 2027 and
// 2029 have one such action each, so their event days are known exactly.
const VIDEO_EXACT = { 2027: ["2028-01-10"], 2029: ["2029-01-09"] };

for (const tz of ZONES) {
  for (const [frozen, session] of CLOCKS) {
    const s = await startServer({ frozen, tz });
    try {
      const at = `${frozen} TZ=${tz}`;
      const bill = await s.call("get_bill", { print_no: "S11" });
      check(`clock ${at}: get_bill S11 with no year is the session ${session} bill`, isBill(bill, session, TITLE_OF[session]), bill.text.slice(0, 300));
      const video = await s.call("find_bill_video", { print_no: "S11" });
      // The right label is not enough: the events must be that session's bill's own action days.
      const vd = (body(video)?.events ?? []).map((e) => e.date).sort();
      check(`clock ${at}: find_bill_video S11 with no year answers for session ${session}, with only that bill's events`,
        !video.isError && body(video)?.session === session && vd.length > 0 &&
        (VIDEO_EXACT[session] ? JSON.stringify(vd) === JSON.stringify(VIDEO_EXACT[session]) : vd.every((d) => OLD_DATES.includes(d))), `${body(video)?.session} ${vd.join(",")}`);
      const day = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
      // The tool's own answer, not only the query under it (#209): the official event, and beside it the
      // imported machine transcript, labeled, of session year 2027.
      check(`clock ${at}: find_video_by_date 2027-01-06 gives the one Senate floor session and its machine transcript (session year 2027)`,
        !day.isError && body(day)?.events?.length === 1 && machineIds(day) === "yt:fixtureSen1" && labeled(day) &&
        body(day)?.machine_transcripts?.[0]?.sitting?.session_year === 2027, day.text.slice(0, 300));
      const about = await s.call("about_data", { topic: "all" });
      check(`clock ${at}: about_data names generation A; the server reports version ${PKG_VERSION}`, buildIdIn(about.text) === GEN_A && s.version === PKG_VERSION, `${buildIdIn(about.text)} ${s.version}`);
      // search_bills with no year searches every session (its documented contract), whatever the clock.
      const found = await s.call("search_bills", { term: "Rehearsal" });
      const in25 = await s.call("search_bills", { term: "Rehearsal", session_year: 2025 });
      check(`clock ${at}: search_bills "Rehearsal" finds exactly S11-2027 and S11-2029, and nothing in session 2025`,
        !found.isError && hits(found) === "S11-2027,S11-2029" && isNotFound(in25), `${found.text.slice(0, 200)} | ${in25.text.slice(0, 200)}`);
    } finally {
      await s.close();
    }
  }
}

const datesOf = (a) => (body(a)?.events ?? []).map((e) => e.date).sort();
{
  const s = await startServer({ frozen: "2028-02-01T12:00:00-05:00", tz: "UTC" });
  try {
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    const neu = await s.call("get_bill", { print_no: "S11", session_year: 2028 });
    check("bills sharing a number: get_bill S11 2025 is the 2025 bill", isBill(old, 2025, OLD_BILL.title));
    check("bills sharing a number: get_bill S11 with the even year 2028 is the 2027 bill", isBill(neu, 2027, NEW_TITLE));
    const v25 = await s.call("find_bill_video", { print_no: "S11", session_year: 2025 });
    const v27 = await s.call("find_bill_video", { print_no: "S11", session_year: 2027 });
    const d25 = datesOf(v25);
    const d27 = datesOf(v27);
    check("find_bill_video S11 2025: events only from the 2025 bill's own actions, all in 2025-2026",
      !v25.isError && body(v25)?.session === 2025 && d25.length > 0 && d25.every((d) => OLD_DATES.includes(d) && /^202[56]-/.test(d)), d25.join(","));
    check("find_bill_video S11 2027: its 2028 floor action (second year of the term), nothing from 2025-2026",
      !v27.isError && body(v27)?.session === 2027 && d27.includes("2028-01-10") && d27.every((d) => NEW_DATES.includes(d)), d27.join(","));
    const day = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
    check("find_video_by_date 2027-01-06: the Senate floor session from the local transcript list",
      !day.isError && body(day)?.events?.length === 1 && day.text.includes("floor transcript (2027-01-06T11:00)"), day.text.slice(0, 300));
    const cal = await s.call("find_video_by_date", { date: "2028-01-10", chamber: "senate", kind: "floor_session" });
    const calTool = body(cal)?.events?.[0]?.record?.find((x) => x.tool?.name === "get_calendar")?.tool?.arguments;
    check("find_video_by_date 2028-01-10: floor calendar 1 of calendar year 2028 (the 2027 bill's action day)",
      !cal.isError && calTool?.year === 2028 && calTool?.calendar_no === 1, cal.text.slice(0, 300));
    const empty = await s.call("find_video_by_date", { date: "2027-01-07" });
    check("missing date: 2027-01-07 has no events, and the answer says so instead of erroring",
      !empty.isError && body(empty)?.events?.length === 0 && /Nothing found/.test(empty.text), empty.text.slice(0, 300));
    const bad = await s.call("find_video_by_date", { date: "2027-02-30" });
    check("missing date: 2027-02-30 is refused as no such date", bad.isError === true, bad.text.slice(0, 200));
    // Machine transcripts (#199): the Senate day, the Assembly clip, the joint hearing from both chambers.
    const sen = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
    const senM = body(sen)?.machine_transcripts?.[0];
    check("machine transcripts: the Senate floor day has its machine transcript, labeled, apart from the official event, opening YouTube at the second",
      !sen.isError && machineIds(sen) === "yt:fixtureSen1" && labeled(sen) && body(sen)?.events?.length === 1 &&
      senM?.opens_at?.url === "https://www.youtube.com/watch?v=fixtureSen1&t=0" && senM?.opens_at?.opens_at_second === true && /Machine transcripts: made by BetaNYC/.test(sen.text), sen.text.slice(0, 400));
    const asm = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "assembly" });
    const asmM = body(asm)?.machine_transcripts?.[0];
    check("machine transcripts: the Assembly floor clip gives the Granicus clip and its offset, and says it cannot open at a second",
      !asm.isError && machineIds(asm) === "granicus:970001" && labeled(asm) && asmM?.opens_at?.url === "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001" &&
      asmM?.opens_at?.offset === "00:00:02" && asmM?.opens_at?.opens_at_second === false && /no link to a second/.test(asmM?.opens_at?.how ?? ""), asm.text.slice(0, 400));
    for (const chamber of ["senate", "assembly"]) {
      const j = await s.call("find_video_by_date", { date: "2027-01-27", chamber, kind: "public_hearing" });
      const sittings = new Set((body(j)?.machine_transcripts ?? []).map((m) => m.sitting?.sitting_id));
      check(`machine transcripts: the joint budget hearing, asked from the ${chamber} side, is one sitting with both recordings`,
        !j.isError && machineIds(j) === "granicus:970002,yt:fixtureJnt1" && labeled(j) && sittings.size === 1 && sittings.has("joint:2027-01-27:hearing:regular:1"), j.text.slice(0, 400));
    }
    const mb = await s.call("find_bill_video", { print_no: "S11", session_year: 2027 });
    const links = (body(mb)?.machine_transcripts?.[0]?.passages ?? []).map((x) => x.url).join(",");
    check("machine transcripts: find_bill_video S11 2027 gives the passages naming it, each opening at its second",
      !mb.isError && machineIds(mb) === "yt:fixtureSen1" && labeled(mb) && links === "https://www.youtube.com/watch?v=fixtureSen1&t=14,https://www.youtube.com/watch?v=fixtureSen1&t=30", mb.text.slice(0, 400));
    const mOld = await s.call("find_bill_video", { print_no: "S11", session_year: 2025 });
    check("machine transcripts: none for the 2025 S11 (another Legislature)", !mOld.isError && machineIds(mOld) === "", mOld.text.slice(0, 200));
    const about = await s.call("about_data", { topic: "all" });
    check("about_data names generation A", buildIdIn(about.text) === GEN_A, about.text.slice(0, 300));
    const aboutMt = await s.call("about_data", { topic: "machine-transcripts" });
    check("about_data: the machine transcripts are BetaNYC's, not an official record", !aboutMt.isError && /BetaNYC produced this\. It is not an official record\./.test(aboutMt.text), aboutMt.text.slice(0, 300));
  } finally {
    await s.close();
  }
}

// ─── 4. A corrupt generation is refused; the previous one keeps answering ────

const BUILD_DAY_B = "2029-01-03T12:00:00-05:00";
const before = await startServer({ frozen: BUILD_DAY_B, tz: "UTC" });
/** The server started before the attempts: still generation A, and its database already open. */
async function stillA(label) {
  const about = await before.call("about_data", { topic: "all" });
  const bill = await before.call("get_bill", { print_no: "S11", session_year: 2027 });
  const s12 = await before.call("get_bill", { print_no: "S12", session_year: 2027 });
  const day = await before.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
  check(`reject: ${label}: the running server answers with generation A, its machine transcript too`,
    buildIdIn(about.text) === GEN_A && isBill(bill, 2027, NEW_TITLE) && isNotFound(s12) && machineIds(day) === "yt:fixtureSen1", about.text.slice(0, 200));
}
try {
  await stillA("before any attempt (opens the database)");
  mkdirSync(scratchPath("build-b"), { recursive: true });
  r = importInto("build-b/corpus.db", BUILD_DAY_B, "B");
  check("import: generation B (with the B-only S12) into its own scratch database", r.status === 0, r.out.slice(-400));
  exportFolder("exports-b", "mt-rehearsal-b", [bOnlyExport()]);
  r = importMachine("build-b/corpus.db", "exports-b", BUILD_DAY_B);
  check("machine transcripts: generation B's exports (with the B-only committee meeting) import", r.status === 0 && /imported 5, unchanged 0, rejected 0/.test(r.out), r.out.slice(-400));

  // A corrupt export generation: one file changed after its manifest was written.
  const beforeCorrupt = tableDigest(scratchPath("build-b", "corpus.db"));
  exportFolder("exports-bad", "mt-rehearsal-bad");
  const victim = scratchPath("exports-bad", "yt_fixtureSen1.machine-transcript.json");
  writeFileSync(victim, readFileSync(victim, "utf8").replace("Good morning", "Good evening"));
  r = importMachine("build-b/corpus.db", "exports-bad", BUILD_DAY_B);
  check("reject: a corrupt machine-transcript generation is refused whole, nothing written",
    r.status === 3 && /refused, nothing written/.test(r.out) && /SHA-256/.test(r.out) && tableDigest(scratchPath("build-b", "corpus.db")) === beforeCorrupt, r.out.slice(-400));
  await stillA("after the corrupt machine-transcript generation");

  // B1: the compressed file does not match its manifest.
  r = buildRelease("build-b/corpus.db", "release-b1", BUILD_DAY_B);
  const m1 = manifestOf("release-b1");
  const zst1 = scratchPath("release-b1", m1.files.compressed.name);
  const bytes = readFileSync(zst1);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  writeFileSync(zst1, bytes);
  r = pullCorpus("release-b1", BUILD_DAY_B);
  check("reject: a generation whose file fails its SHA-256 is refused for that reason",
    r.status === 1 && /\.db\.zst has SHA-256 [0-9a-f]{64}, the manifest says/.test(r.out) && linkTarget() === `${GEN_A}.db`, r.out.slice(-400));
  await stillA("after the bad checksum");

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
  check("reject: a generation whose database fails PRAGMA quick_check is refused for that reason",
    z.status === 0 && r.status === 1 && /decompressed corpus matches its SHA-256/.test(r.out) && /PRAGMA quick_check failed/.test(r.out) && linkTarget() === `${GEN_A}.db`, r.out.slice(-400));
  await stillA("after the damaged database");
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
    const about = await s.call("about_data", { topic: "all" });
    const neu = await s.call("get_bill", { print_no: "S12", session_year: 2027 });
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    const mtB = await s.call("find_video_by_date", { date: "2027-01-07", chamber: "senate" });
    check("read back: generation B, its B-only record and one historical record",
      buildIdIn(about.text) === GEN_B && isBill(neu, 2027, B_ONLY_TITLE) && isBill(old, 2025, OLD_BILL.title));
    check("read back: generation B's B-only machine transcript answers", machineIds(mtB) === "yt:rehearsalB1" && labeled(mtB), mtB.text.slice(0, 300));
  } finally {
    await s.close();
  }
}
// The runbook's own command. A doubled prefix (corpus-corpus-…) is refused and changes nothing.
const swap = (target) => run(process.execPath, [join(ROOT, "scripts", "lib", "corpus-release.js"), "swap", scratchPath("data", "corpus.db"), target], childEnv({ frozen: BUILD_DAY_B }), "swap");
for (const [what, target] of [["a file that is not there", `corpus-${GEN_A}.db`], ["the link itself", "corpus.db"], ["a folder outside the data folder", "../release-a"],
  ["a path with a folder part", `missing/../${GEN_A}.db`], ["the manifest beside the database", `${GEN_A}.manifest.json`]]) {
  r = swap(target);
  check(`rollback: ${what} is refused, corpus.db unchanged`, r.status === 1 && linkTarget() === `${GEN_B}.db`, r.out.slice(-200));
}
check("rollback: generation A was kept beside B", existsSync(scratchPath("data", `${GEN_A}.db`)));
r = swap(`${GEN_A}.db`);
check("rollback: the runbook's swap command points corpus.db back at generation A", r.status === 0 && linkTarget() === `${GEN_A}.db`, r.out.slice(-200));
{
  const s = await startServer({ frozen: BUILD_DAY_B, tz: "UTC" });
  try {
    const about = await s.call("about_data", { topic: "all" });
    const old = await s.call("get_bill", { print_no: "S11", session_year: 2025 });
    const gone = await s.call("get_bill", { print_no: "S12", session_year: 2027 });
    const mtGone = await s.call("find_video_by_date", { date: "2027-01-07", chamber: "senate" });
    const mtKept = await s.call("find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
    check("rollback: read back generation A; the B-only record is gone again",
      buildIdIn(about.text) === GEN_A && isBill(old, 2025, OLD_BILL.title) && isNotFound(gone));
    check("rollback: generation A's machine transcripts answer; the B-only one is gone", machineIds(mtGone) === "" && machineIds(mtKept) === "yt:fixtureSen1", `${mtGone.text.slice(0, 200)} | ${mtKept.text.slice(0, 200)}`);
  } finally {
    await s.close();
  }
}

// ─── Network ─────────────────────────────────────────────────────────────────

const attempts = readFileSync(NET_LOG, "utf8").split("\n").filter(Boolean);
check("offline: no process asked the network (fetch, http, https, net, tls, curl, wget)", attempts.length === 0, attempts.slice(0, 3).join(", "));

console.log(`rehearse-local-mcp: ${failures === 0 ? "all checks passed" : `${failures} check(s) failed`} (scratch folder ${SCRATCH})`);
process.exit(failures === 0 ? 0 : 1);
