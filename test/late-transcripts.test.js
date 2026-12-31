// Assembly floor transcripts that post late (#203): the weekly look back that finds their links, the
// audit of days with a recording and no official transcript, and a late official transcript beside the
// machine transcript of the same day. Offline: saved pages, served to the real fetcher.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-late-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "server.db");
process.env.NYS_CORPUS_DB = CORPUS; // the server's copy, for the last test
const Database = await import("better-sqlite3").then((m) => m.default, () => null);
const skip = Database ? false : "better-sqlite3 unavailable";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (f) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", f), "latin1");
const { ensureAssemblyTables, selectLateTranscriptBills } = await import("../scripts/lib/assembly-store.js");
const { readBillPages } = await import("../scripts/lib/assembly-bills.js");
const { createAssemblyFetcher } = await import("../scripts/assembly/fetch.js");
const { parseFloorTranscript } = await import("../scripts/assembly/parse/index.js");
const { ensureAssemblyTranscriptTables, storeAssemblyTranscriptFile } = await import("../scripts/assembly/store-transcripts.js");
const { fetchAssemblyTranscripts } = await import("../scripts/fetch-assembly-transcripts.js");
const { auditLateTranscripts } = await import("../scripts/audit-late-transcripts.js");
const { importDirectory } = await import("../scripts/lib/machine-transcripts.js");

beforeEach(() => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }));
afterEach(() => mock.restoreAll());

const FILE = (name, session = 2025) => `https://www2.assembly.state.ny.us/write/upload/transcripts/${session}/${name}.html`;
const DAY = 86_400_000;

function res(status, body = "", headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

/** The real fetcher (its pace, lock and stop rules) on a fake site and clock. */
function site(now, answer) {
  let t = Date.parse(now);
  const calls = [];
  const fetcher = createAssemblyFetcher({
    fetchImpl: async (url) => {
      if (String(url).endsWith("/robots.txt")) return res(200, "User-agent: GPTBot\nDisallow: /\n");
      calls.push({ url: String(url), at: t });
      return answer(String(url));
    },
    sleep: async (ms) => { t += ms; }, now: () => t, lockDir: mkdtempSync(join(tmp, "lock-")), retryDelayMs: 0,
  });
  return { fetcher, calls };
}

/** A corpus whose bills had floor votes: [print number, vote date, when its page was last read]. */
function corpus(name, votes) {
  const db = new Database(join(tmp, name));
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT, last_updated TEXT, PRIMARY KEY (session_year, print_no))");
  ensureAssemblyTables(db);
  ensureAssemblyTranscriptTables(db);
  votes.forEach(([printNo, date, readAt], seq) => {
    const bill = { basePrintNo: printNo, session: 2025, billType: { chamber: printNo[0] === "A" ? "ASSEMBLY" : "SENATE" } };
    db.prepare("INSERT OR IGNORE INTO bills VALUES (2025, ?, ?, '')").run(printNo, JSON.stringify(bill));
    db.prepare("INSERT OR IGNORE INTO assembly_bill_reads (session_year, print_no, read_at, source_url) VALUES (2025, ?, ?, 'x')").run(printNo, readAt);
    db.prepare("INSERT INTO assembly_votes (session_year, print_no, kind, seq, vote_date, read_at, source_url, record_hash) VALUES (2025, ?, 'floor', ?, ?, ?, 'x', 'x')").run(printNo, seq, date, readAt);
  });
  return db;
}
const picked = (db, now, o = {}) => selectLateTranscriptBills(db, { now: new Date(now), ...o }).map((b) => b.printNo);

test("the look back: one page for each floor day with no transcript link, once a week, as far back as files post", { skip }, () => {
  const db = corpus("pick.db", [
    ["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-01", "2026-06-03T08:00:00.000Z"], // one day, two bills
    ["A3", "2026-06-02", "2026-06-03T08:00:00.000Z"], ["A3", "2026-06-03", "2026-06-03T08:00:00.000Z"], // one bill, two days
    ["A4", "2025-11-30", "2025-12-01T08:00:00.000Z"], // too long ago
    ["A5", "2026-05-20", "2026-05-21T08:00:00.000Z"], // its transcript is known
  ]);
  db.prepare("INSERT INTO assembly_transcripts (session, file_name, date, html_url) VALUES (2025, '5-20-26', '2026-05-20', ?)").run(FILE("5-20-26"));
  assert.deepEqual(picked(db, "2026-06-07T08:41:00Z"), [], "every page was read this week: it would have shown the link");
  assert.deepEqual(picked(db, "2026-06-14T08:41:00Z"), ["A1", "A3"]);
  assert.deepEqual(picked(db, "2026-11-20T08:41:00Z"), ["A1", "A3"], "173 days later still looked for");
  assert.deepEqual(picked(db, "2026-12-20T08:41:00Z"), [], "then left to the audit");
  assert.deepEqual(picked(db, "2026-12-20T08:41:00Z", { lookBackDays: 400 }), ["A4", "A1", "A3"]);
  // The day's other bill has its turn the week after.
  db.prepare("UPDATE assembly_bill_reads SET read_at = '2026-06-14T08:42:00.000Z' WHERE print_no IN ('A1', 'A3')").run();
  assert.deepEqual(picked(db, "2026-06-14T11:17:00Z"), [], "a second weekly run that day asks nothing");
  assert.deepEqual(picked(db, "2026-06-21T08:41:00Z"), ["A2", "A3"]);
  db.close();
});

test("a transcript posted after the bill's page was read is found and read; a linked file that failed is tried again", { skip }, async () => {
  const db = corpus("flow.db", [["A11560", "2026-06-03", "2026-06-05T08:00:00.000Z"], ["A11560", "2026-06-04", "2026-06-05T08:00:00.000Z"]]);
  const now = "2026-09-13T08:41:00Z"; // the June 4 file posted September 4
  let june3 = res(404, "not found");
  const answer = (url) => url.includes("bn=A11560") ? res(200, page("bill_A11560_vt.html"), { "content-type": "text/html" })
    : url === FILE("6-4-26") ? res(200, page("tr_6-4-26.html"), { ETag: '"a"' }) : url === FILE("6-3-26") ? june3 : res(500);
  const one = site(now, answer);
  const read = await readBillPages({ db, fetcher: one.fetcher, bills: selectLateTranscriptBills(db, { now: new Date(now) }) });
  assert.equal(read.written, 1);
  const files = await fetchAssemblyTranscripts({ db, fetcher: one.fetcher, keepText: false, now: () => new Date(now) });
  assert.deepEqual([files.read, files.failed], [1, 1]);
  assert.equal(one.calls.length, 3, "one bill page and the two files it links");
  one.calls.slice(1).forEach((c, i) => assert.ok(c.at - one.calls[i].at >= 4000, "the fetcher's own pace"));
  assert.deepEqual(picked(db, "2026-09-20T08:41:00Z"), [], "both days have a link now");
  june3 = res(200, page("tr_6-4-26.html"), { ETag: '"b"' });
  const two = site("2026-09-14T08:41:00Z", answer);
  const again = await fetchAssemblyTranscripts({ db, fetcher: two.fetcher, keepText: false, revalidateDays: 0, now: () => new Date("2026-09-14T08:41:00Z") });
  assert.deepEqual([again.read, two.calls.map((c) => c.url)], [1, [FILE("6-3-26")]]);
  db.close();
});

test("a stop by the site ends the look back at once", { skip }, async () => {
  const db = corpus("stop.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-02", "2026-06-02T08:00:00.000Z"]]);
  const s = site("2026-06-14T08:41:00Z", () => res(403, "no"));
  const r = await readBillPages({ db, fetcher: s.fetcher, bills: selectLateTranscriptBills(db, { now: new Date("2026-06-14T08:41:00Z") }) });
  assert.equal(r.stopped.status, 403);
  assert.equal(s.calls.length, 1);
  db.close();
});

test("the command and the weekly build step", { skip }, () => {
  corpus("cli.db", [["A1", new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10), new Date(Date.now() - 29 * DAY).toISOString()]]).close();
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, "scripts", "fetch-assembly-bills.js"), ...args, "--dry-run"], {
    env: { ...process.env, NYS_CORPUS_DB: join(tmp, "cli.db"), NYS_ASSEMBLY_LOCK_DIR: join(tmp, "cli-lock") }, encoding: "utf8",
  });
  const listed = (r) => r.stdout.split("\n").filter((l) => /^[AS]\d+-\d{4}$/.test(l));
  assert.deepEqual(listed(run("--late-transcripts")), ["A1-2025"]);
  assert.deepEqual(listed(run("--late-transcripts", "--look-back-days=20")), []);
  assert.equal(run("--late-transcripts", "--backfill", "--session=2025").status, 1);
  assert.equal(run("--look-back-days=20").status, 1);
  const wf = readFileSync(join(ROOT, ".github", "workflows", "corpus-build.yml"), "utf8");
  assert.match(wf, /late\(\) \{ case "\$MODE" in weekly \| monthly\) step --late-transcripts --max-minutes=5 ;; esac; \}/, "weekly and monthly builds only");
  assert.match(wf, /if step --max-minutes=30 [^\n]+ && late && \[ "\$MODE" != "session" \]; then/, "after a stop nothing more is asked");
});

test("a late official transcript goes beside the machine transcript, which keeps its source; the audit then drops the day", { skip }, async () => {
  const db = new Database(CORPUS);
  db.exec(`CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, PRIMARY KEY (year, calendar_no));`);
  importDirectory(db, join(ROOT, "test", "fixtures", "machine-transcripts"), { now: new Date("2026-12-20T08:00:00Z") });
  const machine = () => ["video_sittings", "video_recordings", "machine_transcripts", "machine_transcript_segments"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
  const before = machine();
  const missing = () => auditLateTranscripts(db).sessions.map((s) => [s.session, s.sittings, s.missing.map((m) => `${m.date} ${m.chamber} ${m.recordings}: ${m.note}`)]);
  const senate = "2027-01-06 senate yt:fixtureSen1: not in the Senate's list";
  assert.deepEqual(missing(), [[2027, 2, ["2027-01-06 assembly granicus:970001: this copy holds no transcript link of that session", senate]]]);
  assert.equal(auditLateTranscripts(db).hearings, 2);

  // The official file for the same day arrives.
  const url = FILE("1-6-27", 2027);
  const html = page("tr_6-4-26.html");
  ensureAssemblyTranscriptTables(db);
  db.prepare("INSERT INTO assembly_transcripts (session, file_name, date, html_url, last_error) VALUES (2027, '1-6-27', '2027-01-06', ?, '404 from the site')").run(url);
  assert.deepEqual(missing()[0][2], ["2027-01-06 assembly granicus:970001: linked, not read yet (404 from the site)", senate]);
  storeAssemblyTranscriptFile(db, { url, parsed: parseFloorTranscript(html, { url }), html, etag: null, lastModified: null, fetchedAt: "2027-02-20T08:41:00.000Z", keepText: true });
  assert.deepEqual(missing(), [[2027, 2, [senate]]]);
  assert.deepEqual(machine(), before, "no machine row changed");
  db.close();

  const { callTool } = await import("../dist/handlers.js");
  const answer = async (name, args) => JSON.parse((await callTool(null, name, args)).content[0].text.split("\n\n---\n")[0]);
  const day = await answer("find_video_by_date", { date: "2027-01-06", chamber: "assembly" });
  assert.match(JSON.stringify(day.events), /1-6-27\.html/, "the official transcript is in the day's record");
  assert.deepEqual(day.machine_transcripts.map((m) => [m.recording.source_id, m.label, Boolean(m.made.engine && m.made.made_at)]), [["granicus:970001", "machine transcript", true]]);
  const official = await answer("get_floor_transcript", { date_time: "2027-01-06", chamber: "assembly" });
  assert.doesNotMatch(JSON.stringify(official), /machine transcript/i, "the official answer never mixes the two");

  // The audit is read-only and asks nothing of any site.
  const hash = () => createHash("sha256").update(readFileSync(CORPUS)).digest("hex");
  const was = [hash(), readdirSync(tmp).length];
  const r = spawnSync(process.execPath, ["--import", "data:text/javascript,globalThis.fetch=()=>{throw new Error('asked')}", join(ROOT, "scripts", "audit-late-transcripts.js")], { env: { ...process.env, NYS_CORPUS_DB: CORPUS }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Session 2027-2028: 2 floor sittings with a recording, 1 with no official transcript/);
  assert.deepEqual([hash(), readdirSync(tmp).length], was);
  assert.doesNotMatch(readFileSync(join(ROOT, "scripts", "audit-late-transcripts.js"), "utf8"), /^import .*(fetch|https?)/m);
});
