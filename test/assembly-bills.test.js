// Assembly votes (#95) and sponsor memos (#96) from nyassembly.gov bill pages, into the corpus and
// out through get_bill_votes and get_bill; and the cross-check report (#86).
//
// Offline. The bill pages are the saved fixtures in test/fixtures/nyassembly/ (read 2026-12-12),
// served to the real fetcher (scripts/assembly/fetch.js) through an injected fetch with no
// sleeping. The Senate's side is recorded API answers (test/fixtures/live/, recorded 2026-12-13):
// S6953-2025, A6453-2025, A3006-2023 and the 2025 Assembly member list.
//
// Golden values (BetaNYC research notes, checked against the site on 2026-12-12):
//   S06953-2025: Assembly floor vote 06/12/2025, 119 yes / 22 no, 9 ER.
//   A06453-2025: committee votes Science and Technology 9/0, Ways and Means 25/9, Rules 21/8; memo.
//   A03006-2023: an older session's floor vote, 05/02/2023, 91/57.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { fixture, serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: the corpus scripts need it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PAGES = join(ROOT, "test", "fixtures", "nyassembly");
const tmp = mkdtempSync(join(tmpdir(), "nys-assembly-bills-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

const store = await import("../scripts/lib/assembly-store.js");
const { readBillPages, tooManyFailures, sectionsFor } = await import("../scripts/lib/assembly-bills.js");
const { compareBill, renderReport } = await import("../scripts/lib/assembly-cross-check.js");
const { createAssemblyFetcher } = await import("../scripts/assembly/fetch.js");
const { parseBillPage } = await import("../scripts/assembly/parse/index.js");
const { compareRowCounts } = await import("../scripts/lib/corpus-release.js");

const page = (name) => readFileSync(join(PAGES, name), "utf8");
const apiBill = (name) => fixture(name).body.result;
const S6953 = apiBill("bill-S6953-2025-assembly-floor");
const A6453 = apiBill("bill-A6453-2025-assembly-committees");
const A3006 = apiBill("bill-A3006-2023-assembly-floor");
// A second passed Senate bill for the backfill tests: S6953's record and page under another print
// number (made here for the test; the shape is the recorded one).
const S7000 = JSON.parse(JSON.stringify(S6953).replaceAll('"S6953', '"S7000'));
const S07000_PAGE = page("bill_S06953.html").replaceAll("S06953", "S07000");

const PAGE_FOR = {
  S06953: page("bill_S06953.html"),
  A06453: page("bill_A06453.html"),
  A03006: page("bill_A03006_2023.html"),
  S07000: S07000_PAGE,
};

// ── a corpus shaped like fetch-data.js makes it ─────────────────────────────

// Emptied in place, never deleted: the server under test keeps one read-only handle on this file.
function makeCorpus() {
  const db = new Database(CORPUS);
  db.exec(`
    DROP TABLE IF EXISTS bills; DROP TABLE IF EXISTS bills_fts; DROP TABLE IF EXISTS members; DROP TABLE IF EXISTS sync_state;
    DROP TABLE IF EXISTS assembly_bill_reads; DROP TABLE IF EXISTS assembly_votes; DROP TABLE IF EXISTS assembly_vote_members;
    DROP TABLE IF EXISTS assembly_memos; DROP TABLE IF EXISTS assembly_transcript_bills; DROP TABLE IF EXISTS assembly_transcripts;
    CREATE TABLE bills (session_year INTEGER NOT NULL, print_no TEXT NOT NULL, base_print_no TEXT NOT NULL, title TEXT,
      summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT,
      active_version TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no));
    CREATE VIRTUAL TABLE bills_fts USING fts5(title, summary, sponsor_name, content='bills', content_rowid='rowid', tokenize='porter ascii');
    CREATE TABLE members (member_id INTEGER NOT NULL, session_year INTEGER NOT NULL, chamber TEXT NOT NULL, short_name TEXT,
      district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
  store.ensureAssemblyTables(db);
  const ins = db.prepare(`INSERT INTO bills (session_year, print_no, base_print_no, title, last_updated, active_version, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const now = new Date().toISOString();
  for (const b of [S6953, A6453, A3006, S7000, apiBill("bill-S12-2025-novotes"), apiBill("bill-A10140-2023-vetoed-novotes")]) {
    ins.run(b.session, b.basePrintNo, b.basePrintNo, b.title, now, b.activeVersion ?? "", JSON.stringify(b));
  }
  const mem = db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json) VALUES (?, 2025, 'ASSEMBLY', ?, ?, ?)");
  for (const m of fixture("members-2025-assembly-all").body.result.items) mem.run(m.memberId, m.shortName, m.districtCode, JSON.stringify(m));
  db.prepare("INSERT INTO sync_state VALUES ('last_synced_at', ?)").run("2026-12-13T03:00:00-05:00");
  return db;
}

// ── the site, served to the real fetcher ────────────────────────────────────

function res(status, body = "", headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

/** A fetcher whose fetch answers bill pages from the fixtures. `answers[bn]` overrides a page. */
function siteFetcher(answers = {}) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(String(url));
    if (u.pathname === "/robots.txt") return res(200, "User-agent: GPTBot\nDisallow: /\n");
    const bn = u.searchParams.get("bn");
    const a = answers[bn];
    if (a) return typeof a === "function" ? a() : a;
    return PAGE_FOR[bn] ? res(200, PAGE_FOR[bn], { "content-type": "text/html; charset=UTF-8" }) : res(404, "not found");
  };
  const fetcher = createAssemblyFetcher({
    fetchImpl, sleep: async () => {}, lockDir: mkdtempSync(join(tmp, "lock-")), retryDelayMs: 0,
  });
  return { fetcher, calls };
}

const pick = (db, opts = {}) => store.selectBills(db, { mode: "changed", since: "2000-01-01T00:00:00.000Z", skipDays: 7, ...opts });
const rows = (db, sql, ...p) => db.prepare(sql).all(...p);

// ── server side ─────────────────────────────────────────────────────────────

const { callTool } = await import("../dist/handlers.js");
const { timing } = await import("../dist/http.js");
const asmTs = await import("../dist/assembly.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

// ─── transcript links (#97) ──────────────────────────────────────────────────

test("a bill page read stores its Chamber Video/Transcript links for the transcript step (#97)", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher, calls } = siteFetcher({ A11560: res(200, page("bill_A11560_vt.html"), { "content-type": "text/html; charset=UTF-8" }) });
  const r = await readBillPages({ db, fetcher, bills: [{ printNo: "A11560", session: 2025, bill: A6453, apiHash: "x" }] });
  assert.equal(r.written, 1);
  assert.ok(r.transcriptLinks > 0);
  // One request for the bill, with the transcript section asked for.
  const billCalls = calls.filter((u) => u.includes("bn=A11560"));
  assert.equal(billCalls.length, 1);
  assert.match(billCalls[0], /Chamber%26nbspVideo%2FTranscript=Y/);
  const links = rows(db, "SELECT file_name, source, anchor FROM assembly_transcript_bills WHERE print_no = 'A11560' AND session = 2025 ORDER BY file_name, seq");
  assert.ok(links.some((l) => l.file_name === "6-3-26" && l.source === "bill-page" && l.anchor === "11560"), JSON.stringify(links));
  const { transcriptsToRead } = await import("../scripts/assembly/store-transcripts.js");
  assert.ok(transcriptsToRead(db).some((f) => f.file_name === "6-3-26" || f.fileName === "6-3-26"), "the transcript step now has the file to read");
  db.close();
});

test("a bill never on the floor has an empty video table: the page is read, and earlier links stay (#227)", { skip }, async () => {
  const db = makeCorpus();
  const html = page("bill_A00163_2027.html");
  const parsed = parseBillPage(html);
  assert.deepEqual([parsed.transcripts, parsed.floorVotes, parsed.committeeVotes], [[], [], []]);
  assert.equal(parsed.memo, null, '"Memo not available" is not a memo');
  const { storeAssemblyTranscriptLinks } = await import("../scripts/assembly/store-transcripts.js");
  storeAssemblyTranscriptLinks(db, "A163", 2027, [{ htmlUrl: "https://www2.assembly.state.ny.us/write/upload/transcripts/2027/1-6-27.html#163" }], "2027-01-07T04:00:00-05:00");
  const { fetcher } = siteFetcher({ A00163: res(200, html) });
  const r = await readBillPages({ db, fetcher, bills: [{ printNo: "A163", session: 2027, bill: A6453, apiHash: "x" }] });
  assert.deepEqual([r.written, r.failed, r.memos], [1, 0, 0]);
  assert.equal(rows(db, "SELECT COUNT(*) n FROM assembly_transcript_bills WHERE print_no = 'A163' AND session = 2027")[0].n, 1);
  // A section we cannot read is still a broken page.
  const table = /(<h3 [^>]*id='jump_to_Chamber[^>]*>[^<]*<\/h3>)\s*<table[^>]*>\s*<\/table>/;
  assert.match(html, table);
  for (const other of ["", "<table><tr><td>new layout</td></tr></table>", "<div>new layout</div>"]) {
    assert.throws(() => parseBillPage(html.replace(table, `$1${other}`)), /has no rows/);
  }
  db.close();
});

// ─── selection ───────────────────────────────────────────────────────────────

test("selection: bills the sync stored that show Assembly action, never one that does not", { skip }, () => {
  const db = makeCorpus();
  const picked = pick(db).map((b) => `${b.printNo}-${b.session}`).sort();
  db.close();
  assert.deepEqual(picked, ["A10140-2023", "A3006-2023", "A6453-2025", "S6953-2025", "S7000-2025"]);
  // S12-2025 is a Senate bill never in the Assembly: no page to read.
});

test("selection agrees with the server's Assembly test on the recorded bills", { skip }, () => {
  for (const b of [S6953, A6453, A3006, apiBill("bill-S12-2025-novotes"), apiBill("bill-S11-2025-default"), apiBill("bill-A10140-2023-vetoed-novotes")]) {
    assert.equal(store.showsAssemblyAction(b), asmTs.isAssemblyBill(b, b.basePrintNo) || asmTs.hasAssemblyAction(b), b.basePrintNo);
  }
});

test("the memo is asked for only on an Assembly bill's page", () => {
  assert.ok(sectionsFor(A6453, "A6453").includes("memo"));
  assert.ok(!sectionsFor(S6953, "S6953").includes("memo"));
  assert.deepEqual(sectionsFor(S6953, "S6953"), ["summary", "actions", "committeeVotes", "floorVotes", "transcripts"]);
});

// ─── parse -> store ──────────────────────────────────────────────────────────

test("golden: S06953-2025 floor vote 119/22 with 9 ER, codes as printed, names matched to members", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher } = siteFetcher();
  const r = await readBillPages({ db, fetcher, bills: pick(db).filter((b) => b.printNo === "S6953") });
  assert.equal(r.written, 1);
  const [v] = rows(db, "SELECT * FROM assembly_votes WHERE print_no='S6953'");
  assert.deepEqual([v.kind, v.vote_date, v.yeas, v.nays, v.label, v.session_year], ["floor", "2025-06-12", 119, 22, "Assembly Vote", 2025]);
  assert.match(v.source_url, /^https:\/\/nyassembly\.gov\/leg\/\?.*bn=S06953&term=2025/);
  const m = rows(db, "SELECT * FROM assembly_vote_members WHERE print_no='S6953' ORDER BY position");
  assert.equal(m.length, 150);
  const count = (code) => m.filter((x) => x.vote === code).length;
  assert.deepEqual([count("Yes"), count("No"), count("ER")], [119, 22, 9], "ER is stored as the site prints it");
  assert.equal(m.filter((x) => x.remote === 1).length, 4, "the site's ‡ is remote");
  const carroll = m.find((x) => x.name === "Carroll P");
  assert.equal(typeof carroll.member_id, "number", "'Carroll P' is the API's CARROLL P");
  assert.ok(m.filter((x) => x.member_id !== null).length > 140, "nearly every name matches one member");
  assert.equal(rows(db, "SELECT * FROM assembly_memos WHERE print_no='S6953'").length, 0, "a Senate bill's memo is in the API");
  db.close();
});

test("golden: A06453-2025 three committee votes and the sponsor's memo", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher } = siteFetcher();
  const r = await readBillPages({ db, fetcher, bills: pick(db).filter((b) => b.printNo === "A6453") });
  assert.equal(r.written, 1);
  const v = rows(db, "SELECT committee, vote_date, yeas, nays, action, chair FROM assembly_votes WHERE print_no='A6453' ORDER BY seq");
  assert.deepEqual(v.map((x) => `${x.committee} ${x.vote_date} ${x.yeas}/${x.nays}`), [
    "SCIENCE AND TECHNOLOGY 2025-05-29 9/0", "RULES 2025-06-12 21/8", "WAYS AND MEANS 2025-06-12 25/9",
  ]);
  assert.equal(v[0].action, "Favorable refer to committee Codes");
  assert.equal(rows(db, "SELECT * FROM assembly_votes WHERE print_no='A6453' AND kind='floor'").length, 0, "substituted: no floor vote");
  const [memo] = rows(db, "SELECT * FROM assembly_memos WHERE print_no='A6453'");
  assert.ok(memo.text.length > 5000);
  assert.ok(JSON.parse(memo.headings_json).includes("PURPOSE OR GENERAL IDEA OF BILL"));
  const [read] = rows(db, "SELECT * FROM assembly_bill_reads WHERE print_no='A6453'");
  assert.equal(read.api_hash, store.apiHash(A6453));
  db.close();
});

test("an older session: A03006-2023 floor vote 91/57; no 2023 members in the copy, so no memberId is guessed", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher } = siteFetcher();
  await readBillPages({ db, fetcher, bills: pick(db).filter((b) => b.printNo === "A3006") });
  const [v] = rows(db, "SELECT * FROM assembly_votes WHERE print_no='A3006'");
  assert.deepEqual([v.session_year, v.vote_date, v.yeas, v.nays], [2023, "2023-05-02", 91, 57]);
  assert.equal(rows(db, "SELECT * FROM assembly_vote_members WHERE print_no='A3006' AND member_id IS NOT NULL").length, 0);
  db.close();
});

test("a name matching two members gets no memberId", { skip }, () => {
  const db = makeCorpus();
  db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name) VALUES (99001, 2025, 'ASSEMBLY', 'ALVAREZ')").run();
  const match = store.memberMatcher(db, 2025);
  assert.equal(match("Alvarez"), null, "two ALVAREZ rows");
  assert.equal(typeof match("Carroll P"), "number");
  db.close();
});

test("re-reading a bill replaces its rows: nothing is duplicated", { skip }, () => {
  const db = makeCorpus();
  const p = parseBillPage(PAGE_FOR.A06453);
  const w = () => store.writeBillPage(db, { printNo: "A6453", session: 2026, url: "https://nyassembly.gov/leg/?bn=A06453&term=2025", readAt: new Date().toISOString(), page: p, apiHash: "x" });
  w();
  const before = ["assembly_votes", "assembly_vote_members", "assembly_memos", "assembly_bill_reads"].map((t) => rows(db, `SELECT COUNT(*) n FROM ${t}`)[0].n);
  w();
  const after = ["assembly_votes", "assembly_vote_members", "assembly_memos", "assembly_bill_reads"].map((t) => rows(db, `SELECT COUNT(*) n FROM ${t}`)[0].n);
  assert.deepEqual(after, before);
  assert.equal(rows(db, "SELECT DISTINCT session_year FROM assembly_votes")[0].session_year, 2025, "2026 means the 2025 session");
  db.close();
});

// ─── stop, failures, time box, resumable backfill ────────────────────────────

test("a 403 stops the step at once and keeps the bills written before it", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher, calls } = siteFetcher({ A06453: res(403, "Forbidden") });
  const bills = ["S6953", "A6453", "A3006"].map((p) => pick(db).find((b) => b.printNo === p));
  const r = await readBillPages({ db, fetcher, bills });
  assert.equal(r.stopped?.kind, "blocked");
  assert.equal(r.written, 1);
  assert.equal(r.left, 2);
  assert.equal(rows(db, "SELECT COUNT(*) n FROM assembly_votes WHERE print_no='S6953'")[0].n, 1, "S6953 kept");
  assert.equal(rows(db, "SELECT COUNT(*) n FROM assembly_bill_reads WHERE print_no IN ('A6453','A3006')")[0].n, 0);
  assert.ok(!calls.some((u) => u.includes("bn=A03006")), "nothing read after the stop");
  db.close();
});

test("a page that fails its contract writes nothing for that bill, is saved, and the rest go on", { skip }, async () => {
  const db = makeCorpus();
  // The floor-vote container removed: the Floor Votes section is asked for but unreadable.
  const broken = PAGE_FOR.S06953.replace(/floor-vote-container/g, "something-else");
  const { fetcher } = siteFetcher({ S06953: res(200, broken) });
  const failedDir = join(tmp, "failed");
  const bills = ["S6953", "A6453"].map((p) => pick(db).find((b) => b.printNo === p));
  const r = await readBillPages({ db, fetcher, bills, failedDir });
  assert.deepEqual([r.written, r.failed], [1, 1]);
  assert.equal(rows(db, "SELECT COUNT(*) n FROM assembly_bill_reads WHERE print_no='S6953'")[0].n, 0);
  assert.ok(existsSync(join(failedDir, "2025-S06953.html")));
  assert.equal(tooManyFailures(r), false, "one failure is under the minimum of three");
  assert.equal(tooManyFailures({ written: 10, failed: 3 }), true);
  db.close();
});

test("a page for another bill fails the contract", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher } = siteFetcher({ S06953: res(200, PAGE_FOR.A06453) });
  const r = await readBillPages({ db, fetcher, bills: pick(db).filter((b) => b.printNo === "S6953") });
  assert.deepEqual([r.written, r.failed], [0, 1]);
  db.close();
});

test("the time box starts no new bill after its minutes", { skip }, async () => {
  const db = makeCorpus();
  const { fetcher } = siteFetcher();
  let t = 0;
  const now = () => (t += 40_000); // each call moves 40 s
  const r = await readBillPages({ db, fetcher, bills: pick(db), maxMinutes: 1, now });
  assert.equal(r.timedOut, true);
  assert.ok(r.left > 0 && r.written < 5);
  db.close();
});

test("backfill: passed bills in print-number order, a part per run, resumable, re-read only when due", { skip }, async () => {
  const db = makeCorpus();
  const sel = (o = {}) => store.selectBills(db, { mode: "backfill", session: 2025, skipDays: 180, ...o });
  assert.deepEqual(sel().map((b) => b.printNo), ["S6953", "S7000"], "A6453 never passed the Assembly");
  const { fetcher } = siteFetcher();
  const first = await readBillPages({ db, fetcher, bills: sel(), limit: 1 });
  assert.equal(first.written, 1);
  assert.deepEqual(sel().map((b) => b.printNo), ["S7000"], "the next run picks up where this one stopped");
  await readBillPages({ db, fetcher, bills: sel(), limit: 1 });
  assert.deepEqual(sel(), [], "done");
  assert.deepEqual(sel({ skipDays: 0, now: new Date(Date.now() + 1000) }).map((b) => b.printNo), ["S6953", "S7000"], "read again once stale");
  // The API record changed: read again at once.
  const changed = { ...S6953, status: { ...S6953.status, statusDesc: "changed" } };
  db.prepare("UPDATE bills SET raw_json=? WHERE print_no='S6953'").run(JSON.stringify(changed));
  assert.deepEqual(sel().map((b) => b.printNo), ["S6953"]);
  db.close();
});

test("fetch-assembly-bills.js --dry-run lists the window's bills and reads nothing", { skip }, () => {
  makeCorpus().close();
  const run = (args) => spawnSync(process.execPath, [join(ROOT, "scripts", "fetch-assembly-bills.js"), ...args], {
    env: { ...process.env, NYS_CORPUS_DB: CORPUS, NYS_ASSEMBLY_LOCK_DIR: join(tmp, "cli-lock") }, encoding: "utf8",
  });
  const r = run(["--dry-run", "--since=2000-01-01T00:00:00Z"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.split("\n").filter((l) => /^[AS]\d+-\d{4}$/.test(l)).sort(), ["A10140-2023", "A3006-2023", "A6453-2025", "S6953-2025", "S7000-2025"]);
  const b = run(["--dry-run", "--backfill", "--session=2025"]);
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(b.stdout.split("\n").filter((l) => /^[AS]\d+-\d{4}$/.test(l)), ["S6953-2025", "S7000-2025"]);
  assert.equal(run(["--backfill"]).status, 1, "--backfill needs --session");
  assert.equal(run(["--since=2026-01-01"]).status, 1, "a time with no zone is refused");
});

// ─── the server: get_bill_votes and get_bill ─────────────────────────────────

async function corpusWithPages(which = ["S6953", "A6453"]) {
  const db = makeCorpus();
  const { fetcher } = siteFetcher();
  await readBillPages({ db, fetcher, bills: pick(db).filter((b) => which.includes(b.printNo)) });
  db.close();
}

const serveApi = (name) => serveFixtures(() => name);
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

test("get_bill_votes S6953-2025: the Senate's votes from the API plus the Assembly's floor vote, each labeled", { skip }, async () => {
  await corpusWithPages();
  serveApi("bill-S6953-2025-assembly-floor");
  const r = await callTool("test-key", "get_bill_votes", { print_no: "S6953B", session_year: 2025 });
  assert.notEqual(r.isError, true, text(r));
  const p = payload(r);
  const senate = p.items.filter((v) => v.chamber !== "ASSEMBLY");
  const assembly = p.items.filter((v) => v.chamber === "ASSEMBLY");
  assert.equal(senate.length, 2, "the API's Rules committee and floor votes");
  assert.ok(senate.every((v) => /Open Legislation API/.test(v.betanyc.source)));
  assert.equal(assembly.length, 1);
  const a = assembly[0];
  assert.deepEqual([a.voteType, a.voteDate, a.caption.YEA, a.caption.NAY], ["FLOOR", "2025-06-12", 119, 22]);
  assert.deepEqual([a.memberVotes.items.Yes.size, a.memberVotes.items.No.size, a.memberVotes.items.ER.size], [119, 22, 9]);
  assert.equal(a.betanyc.source, `from nyassembly.gov, read ${today()}; BetaNYC collected this`);
  assert.equal(p.size, 3);
  assert.equal(p.betanyc.note, undefined, "the 'not in the API' note is off: the Assembly's vote is here");
  assert.match(p.betanyc.assembly, /BetaNYC modified this data/);
  assert.match(p.betanyc.assembly, /ER is\s+not defined on the site/);
  assert.equal(asmTs.voteChamber(a), "ASSEMBLY");
});

test("get_bill_votes A6453-2025: no votes in the API; the Assembly's three committee votes from the copy", { skip }, async () => {
  await corpusWithPages();
  serveApi("bill-A6453-2025-assembly-committees");
  const p = payload(await callTool("test-key", "get_bill_votes", { print_no: "A6453", session_year: 2025 }));
  assert.deepEqual(p.items.map((v) => `${v.voteType} ${v.committee?.name} ${v.caption.AYE}/${v.caption.NAY}`), [
    "COMMITTEE SCIENCE AND TECHNOLOGY 9/0", "COMMITTEE RULES 21/8", "COMMITTEE WAYS AND MEANS 25/9",
  ]);
  assert.equal(p.betanyc.note, undefined);
});

test("get_bill_votes, no votes field in the API's record: an empty list is claimed only when the answer's list is empty", { skip }, async () => {
  const body = structuredClone(fixture("bill-A6453-2025-assembly-committees").body);
  delete body.result.votes;
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) }));
  const said = async () => { const r = await callTool("test-key", "get_bill_votes", { print_no: "A6453", session_year: 2025 }); return [payload(r).items.length, /an empty vote list, as the API gave none/.test(r.content.map((c) => c.text).join("\n"))]; };
  await corpusWithPages();
  assert.deepEqual(await said(), [3, false], "the Assembly's votes are in it");
});

test("get_bill_votes with no API key: the Assembly's votes from the copy, the Senate's said to be missing", { skip }, async () => {
  await corpusWithPages();
  const r = await callTool(null, "get_bill_votes", { print_no: "A6453", session_year: 2025 });
  assert.notEqual(r.isError, true);
  const p = payload(r);
  assert.deepEqual(p.items.map((v) => v.chamber), ["ASSEMBLY", "ASSEMBLY", "ASSEMBLY"]);
  assert.match(p.betanyc.senate_votes, /needs an API key/);
  assert.equal(p.url, "https://www.nysenate.gov/legislation/bills/2025/A6453");
  // Not read: still the usual "needs a key" error, no answer made up.
  await corpusWithPages(["S6953"]);
  assert.equal((await callTool(null, "get_bill_votes", { print_no: "A6453", session_year: 2025 })).isError, true);
});

test("get_bill_votes keeps the note when the copy has not read the bill's page", { skip }, async () => {
  await corpusWithPages(["S6953"]); // A6453 not read
  serveApi("bill-A6453-2025-assembly-committees");
  const p = payload(await callTool("test-key", "get_bill_votes", { print_no: "A6453", session_year: 2025 }));
  assert.equal(p.items.length, 0);
  assert.match(p.betanyc.note, /An empty vote list here does not mean the Assembly did not vote/);
});

test("get_bill_votes says when BetaNYC read the page and it showed no Assembly votes", { skip }, async () => {
  const db = makeCorpus();
  store.writeBillPage(db, {
    printNo: "A10140", session: 2023, url: "https://nyassembly.gov/leg/?bn=A10140&term=2023", readAt: "2026-12-13T06:00:00.000Z",
    page: { sections: ["floorVotes", "committeeVotes"], committeeVotes: [], floorVotes: [], memo: null },
  });
  db.close();
  serveApi("bill-A10140-2023-vetoed-novotes");
  const p = payload(await callTool("test-key", "get_bill_votes", { print_no: "A10140", session_year: 2023 }));
  assert.match(p.betanyc.note, /showed no Assembly votes when BetaNYC read it on 2026-12-13/);
});

// The recorded A6453 record alone is about 33 KB (three versions' cosponsor lists), over the
// 25,000-byte answer budget (#76): the sponsor lists shrink (#152), and the memo comes whole.
test("get_bill A6453-2025 from the copy: the sponsor's memo from nyassembly.gov, labeled, in place of the note", { skip }, async () => {
  await corpusWithPages();
  const r = await callTool("test-key", "get_bill", { print_no: "A6453", session_year: 2025 });
  const bill = payload(r); // valid JSON, not cut
  const b = bill.betanyc;
  const m = b.assembly_memo;
  assert.ok(m.headings.includes("JUSTIFICATION"));
  assert.equal(m.source, `from nyassembly.gov, read ${today()}; BetaNYC collected this`);
  assert.equal(m.characters_total, 6899);
  assert.equal(m.text.length, 6899, "the whole memo");
  assert.equal(m.note, undefined);
  assert.equal(b.cut, undefined, "the size backstop had nothing to cut");
  assert.equal(bill.printNo, "A6453B");
  assert.ok(bill.status && bill.actions.items.length > 0);
  assert.match(m.source_url, /^https:\/\/nyassembly\.gov\/leg\/\?.*bn=A06453&term=2025.*Memo=Y/);
  const p = { betanyc: b };
  assert.doesNotMatch(p.betanyc.note ?? "", /sponsor memos for Senate bills only/);
  assert.match(p.betanyc.note, /get_bill_votes/, "the Assembly's votes are pointed to");
  assert.match(p.betanyc.assembly, /BetaNYC modified this data/);
  assert.ok(Buffer.byteLength(text(r)) <= 25_000);
});

test("get_bill caps a long memo and says where the rest is", { skip }, () => {
  const memo = { text: "x".repeat(20_000), headings: [], read_at: "2026-12-13T06:00:00Z", source_url: "https://nyassembly.gov/leg/?bn=A00001&term=2025&Memo=Y" };
  const out = asmTs.withAssemblyMemo({ basePrintNo: "A1", billType: { chamber: "ASSEMBLY" } }, { read: null, votes: [], memo }, "A1", 20_000);
  assert.equal(out.betanyc.assembly_memo.text.length, asmTs.MEMO_CHARS);
  assert.match(out.betanyc.assembly_memo.note, /call get_bill with memo_offset 8000\. The whole memo is on the page linked/);
  const mid = asmTs.withAssemblyMemo({ basePrintNo: "A1", billType: { chamber: "ASSEMBLY" } }, { read: null, votes: [], memo }, "A1", 3000);
  assert.equal(mid.betanyc.assembly_memo.text.length, 3000, "a smaller size shrinks it");
  const small = asmTs.withAssemblyMemo({ basePrintNo: "A1", billType: { chamber: "ASSEMBLY" } }, { read: null, votes: [], memo }, "A1", 100);
  assert.equal(small.betanyc.assembly_memo.text.length, asmTs.MEMO_MIN_CHARS, "never less than the minimum");
  assert.equal(Object.keys(small)[0], "betanyc", "the memo comes before the record");
  const senate = asmTs.withAssemblyMemo({ basePrintNo: "S1", billType: { chamber: "SENATE" } }, { read: null, votes: [], memo }, "S1", 20_000);
  assert.equal(senate.betanyc, undefined, "never on a Senate bill");
});

test("get_bill with full_text leaves the memo out and keeps the note linking it", { skip }, async () => {
  await corpusWithPages();
  // The copy saved this bill without text (the recorded no_fulltext view), so with a key the text
  // is asked of the API (#73): the recorded record stands in for it.
  serveApi("bill-A6453-2025-assembly-committees");
  const p = payload(await callTool("test-key", "get_bill", { print_no: "A6453", session_year: 2025, full_text: true }));
  assert.equal(p.betanyc.assembly_memo, undefined);
  assert.match(p.betanyc.note, /sponsor memos for Senate bills only/);
});

test("about_data names nyassembly.gov for get_bill_votes and get_bill", { skip }, async () => {
  const r = await callTool("test-key", "about_data", { topic: "nyassembly" });
  assert.notEqual(r.isError, true, text(r));
  assert.match(text(r), /New York State Assembly/);
  assert.match(text(r), /modified/i);
  const ds = JSON.parse(readFileSync(join(ROOT, "DATA-SOURCES.json"), "utf8"));
  const src = ds.sources.find((s) => s.id === "nyassembly");
  assert.deepEqual(src.tools.sort(), ["find_bill_video", "find_video_by_date", "get_bill", "get_bill_votes", "get_member_bills"]); // + the video finder (#123), voting records (#127)
  assert.equal(src.changes.changed, true);
});

// ─── corpus releases ─────────────────────────────────────────────────────────

test("a release may grow the Assembly tables many times over while the backfill runs, never shrink them", () => {
  const prev = { bills: 1000, assembly_vote_members: 3000 };
  assert.deepEqual(compareRowCounts(prev, { bills: 1000, assembly_vote_members: 30_000 }).errors, []);
  assert.equal(compareRowCounts(prev, { bills: 5000, assembly_vote_members: 3000 }).errors.length, 1, "other tables still judged");
  assert.equal(compareRowCounts(prev, { bills: 1000, assembly_vote_members: 2999 }).errors.length, 1);
});

// ─── cross-check (#86) ───────────────────────────────────────────────────────

test("cross-check: the recorded API and the saved pages agree on S6953, A6453 and A3006", () => {
  const s = compareBill(S6953, parseBillPage(PAGE_FOR.S06953), "S6953");
  assert.equal(s.mismatches, 0, JSON.stringify(s.checks));
  assert.ok(s.checks.every((c) => c.result === "match"), JSON.stringify(s.checks));
  assert.deepEqual(s.assemblyVotes, ["2025-06-12 floor 119/22, 9 ER"]);
  const a = compareBill(A6453, parseBillPage(PAGE_FOR.A06453), "A6453");
  assert.equal(a.mismatches, 0, JSON.stringify(a.checks));
  assert.equal(a.assemblyVotes.length, 3);
  const old = compareBill(A3006, parseBillPage(PAGE_FOR.A03006), "A3006");
  assert.equal(old.mismatches, 0);
  assert.equal(old.checks.find((c) => c.field === "sponsor").result, "not-comparable", "that saved page has no Summary");
});

test("cross-check: a dropped cosponsor and a different last action are mismatches in the report", () => {
  const changed = JSON.parse(JSON.stringify(A6453));
  changed.amendments.items[changed.activeVersion].coSponsors.items.pop();
  changed.actions.items.push({ date: "2025-06-13", chamber: "ASSEMBLY", text: "SOMETHING ELSE" });
  const row = compareBill(changed, parseBillPage(PAGE_FOR.A06453), "A6453");
  assert.deepEqual(row.checks.filter((c) => c.result === "mismatch").map((c) => c.field), ["cosponsor count", "action count", "last action"]);
  const md = renderReport([row, compareBill(S6953, parseBillPage(PAGE_FOR.S06953), "S6953")], {
    date: "2026-12-13", generatedAt: "2026-12-13T09:00:00Z", corpus: "corpus.db", window: "test", pagesRead: 0, pagesReused: 2, failures: [],
  });
  assert.match(md, /\*\*1 of 2 bills had a mismatch\.\*\*/);
  assert.match(md, /A6453-2025, cosponsor count: API `46`, site `47`/);
  assert.match(md, /^title: Assembly cross-check 2026-12-13$/m);
});

test("cross-check-assembly.js reuses this run's pages, reads none, and writes the dated report", { skip }, () => {
  makeCorpus().close();
  const cache = join(tmp, "pages");
  mkdirSync(cache, { recursive: true });
  for (const [bn, html] of Object.entries(PAGE_FOR)) {
    const session = bn === "A03006" ? 2023 : 2025;
    writeFileSync(join(cache, `${session}-${bn}.html`), html);
  }
  const out = join(tmp, "report", "cross-check.md");
  const sj = join(tmp, "report", "summary.json");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "cross-check-assembly.js"), `--out=${out}`, `--page-cache=${cache}`, `--summary-json=${sj}`, "--no-fetch"], {
    env: { ...process.env, NYS_CORPUS_DB: CORPUS }, encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(readFileSync(sj, "utf8"));
  assert.equal(s.pages_read, 0);
  assert.equal(s.pages_reused, 4);
  assert.equal(s.bills, 4);
  assert.equal(s.failures, 1, "A10140 has no page in the cache and fetching is off");
  assert.equal(s.mismatched, 0);
  const md = readFileSync(out, "utf8");
  assert.match(md, /# Assembly cross-check, \d{4}-\d{2}-\d{2}/);
  assert.match(md, /S6953-2025 \| match \| match \| match \| match \| match \| 2025-06-12 floor 119\/22, 9 ER/);
});
