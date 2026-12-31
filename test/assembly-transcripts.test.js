// Assembly floor transcripts (#97) and find_bill_discussion from the local copy (#103).
// Offline: the Assembly's pages are the saved fixtures in test/fixtures/nyassembly/
// (bill_A11560_vt.html, tr_6-4-26.html), served to the real fetcher through an injected fetch,
// with a fake clock and a temporary lock directory.
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-asm-transcripts-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load
delete process.env.NYS_LEGISLATION_API_KEY;

import { test } from "node:test";
import assert from "node:assert/strict";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (f) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", f), "latin1");
const { parseBillPage } = await import("../scripts/assembly/parse/index.js");
const { createAssemblyFetcher, AssemblyStopError } = await import("../scripts/assembly/fetch.js");
const store = await import("../scripts/assembly/store-transcripts.js");
const { fetchAssemblyTranscripts, rowValidators } = await import("../scripts/fetch-assembly-transcripts.js");

const TR_0604 = "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html";
const TR_0603 = "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-3-26.html";
const ETAG = '"ec0fd-65aa62b8390d8"';
const ROBOTS = "User-agent: GPTBot\nDisallow: /\n";

function res(status, body = "", headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

/** The real fetcher with an injected site: `answers[url]` is a response or a function of the
 * request's headers. Records each request and its headers. */
let t = 1_000_000; // one fake clock for every run, so a later run reads a later time
function fakeSite(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    if (String(url).endsWith("/robots.txt")) return res(200, ROBOTS);
    const a = answers[String(url)];
    if (!a) throw new Error(`unexpected fetch ${url}`);
    return typeof a === "function" ? a(init?.headers ?? {}) : a;
  };
  const v = rowValidators();
  const fetcher = v.wrap(createAssemblyFetcher({
    fetchImpl, validators: v.store, sleep: async (ms) => { t += ms; }, now: () => t,
    lockDir: mkdtempSync(join(tmp, "lock-")), retryDelayMs: 0,
  }));
  return { fetcher, calls };
}

const html0604 = () => page("tr_6-4-26.html");
const ok0604 = () => res(200, html0604(), { ETag: ETAG, "Last-Modified": "Fri, 04 Sep 2026 11:00:01 GMT", "Content-Type": "text/html; charset=iso-8859-1" });

let db;
function corpus() {
  if (db) return db;
  db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
  `);
  return db;
}

// ── Storing links and files ───────────────────────────────────────────────────

test("bill-page links: each linked file is recorded once, every link row is kept, and a second read changes nothing", { skip }, () => {
  const d = corpus();
  const bill = parseBillPage(page("bill_A11560_vt.html"));
  assert.equal(bill.transcripts.length, 3);
  const r = store.storeAssemblyTranscriptLinks(d, bill.billNo, 2025, bill.transcripts, "2026-12-12T23:50:00.000Z");
  assert.deepEqual(r, { files: 2, links: 3, quarantined: 0 });
  const again = store.storeAssemblyTranscriptLinks(d, "A11560", 2026, bill.transcripts, "2026-12-13T00:00:00.000Z");
  assert.deepEqual(again, { files: 2, links: 3, quarantined: 0 }, "an even year means its session; same rows replaced");
  const files = d.prepare("SELECT session, file_name, date, html_url, pdf_url, fetched_at FROM assembly_transcripts ORDER BY date").all();
  assert.deepEqual(files.map((f) => [f.session, f.file_name, f.date, f.fetched_at]), [[2025, "6-3-26", "2026-06-03", null], [2025, "6-4-26", "2026-06-04", null]]);
  assert.equal(files[1].html_url, TR_0604, "https, no #anchor");
  assert.equal(files[1].pdf_url, "http://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.pdf", "no #search");
  const links = d.prepare("SELECT file_name, seq, anchor, video_url, video_offset FROM assembly_transcript_bills WHERE print_no = 'A11560' AND source = 'bill-page' ORDER BY file_name, seq").all();
  assert.deepEqual(links.map((l) => [l.file_name, l.seq, l.anchor, l.video_offset]), [["6-3-26", 0, "11560", "04:14:02"], ["6-4-26", 0, "11560", "00:53:14"], ["6-4-26", 1, "11560", "01:27:58"]]);
  assert.match(links[0].video_url, /granicus\.com/, "the video link is stored as a link");
});

test("an anchor's bill: the clerk line's other forms (live 2025/6-4-26) and resolutions", () => {
  assert.equal(store.anchorPrintNo({ printNo: null, line: "THE CLERK:  Senate No. S09907, Rules Report No." }), "S9907");
  assert.equal(store.anchorPrintNo({ printNo: null, line: "THE CLERK:  Assembly No. 10207-A, Rules Report" }), "A10207");
  assert.equal(store.anchorPrintNo({ printNo: null, line: "THE CLERK:  ASSEMBLY RESOLUTION NO. 1573, RULES" }), null);
  assert.equal(store.anchorPrintNo({ printNo: "A11560", line: "" }), "A11560");
});

test("basePrintNo: the corpus keys a bill on its letter and number, no padding, no amendment letter", () => {
  assert.equal(store.basePrintNo("A06453"), "A6453");
  assert.equal(store.basePrintNo("a 11560b"), "A11560");
  assert.equal(store.basePrintNo("S06953"), "S6953");
  assert.equal(store.basePrintNo("not a bill"), null);
});

test("reading the files: the file name's date wins over the header, a bill taken up twice is two rows, a 404 is counted and retried", { skip }, async () => {
  const d = corpus();
  const { fetcher, calls } = fakeSite({ [TR_0604]: ok0604, [TR_0603]: () => res(404, "not found") });
  const r = await fetchAssemblyTranscripts({ db: d, fetcher, keepText: true, revalidateDays: 0 });
  assert.deepEqual({ read: r.read, failed: r.failed, broken: r.broken, notModified: r.notModified, stopped: r.stopped }, { read: 1, failed: 1, broken: 0, notModified: 0, stopped: null });
  assert.ok(calls.every((c) => !/granicus/.test(c.url)), "never Granicus");
  assert.ok(calls.filter((c) => !c.url.endsWith("robots.txt")).every((c) => !c.headers["If-None-Match"]), "a file never read is asked for whole");
  const f = d.prepare("SELECT * FROM assembly_transcripts WHERE file_name = '6-4-26'").get();
  assert.equal(f.date, "2026-06-04");
  assert.equal(f.header_date, "THURSDAY, MAY 4, 2026");
  assert.equal(f.etag, ETAG);
  assert.equal(f.has_text, 1);
  assert.match(f.text, /THE CLERK: {2}Assembly No\. A11560, Rules Report/);
  const anchors = JSON.parse(f.anchors_json);
  assert.deepEqual(anchors.map((a) => a.printNo), ["A11559", "A11560", "A11561", "A11560"]);
  for (const a of anchors) assert.match(f.text.slice(a.textOffset, a.textOffset + 60), new RegExp(`Assembly No\\. ${a.printNo}`), "each anchor's offset points at its bill");
  const twice = d.prepare("SELECT seq, text_offset FROM assembly_transcript_bills WHERE print_no = 'A11560' AND file_name = '6-4-26' AND source = 'transcript-anchor' ORDER BY seq").all();
  assert.equal(twice.length, 2);
  assert.notEqual(twice[0].text_offset, twice[1].text_offset);
  const missing = d.prepare("SELECT fetched_at, last_error FROM assembly_transcripts WHERE file_name = '6-3-26'").get();
  assert.equal(missing.fetched_at, null, "tried again next run");
  assert.match(missing.last_error, /404/);
});

test("re-checking a file: If-None-Match with the stored ETag, a 304 changes nothing but the check time", { skip }, async () => {
  const d = corpus();
  const before = d.prepare("SELECT fetched_at, text, anchors_json FROM assembly_transcripts WHERE file_name = '6-4-26'").get();
  const { fetcher, calls } = fakeSite({
    [TR_0604]: (h) => (h["If-None-Match"] === ETAG ? res(304) : ok0604()),
    [TR_0603]: () => res(404, "not found"),
  });
  const r = await fetchAssemblyTranscripts({ db: d, fetcher, keepText: true, revalidateDays: 14, today: "2026-06-10" });
  assert.equal(r.notModified, 1);
  assert.equal(r.read, 0);
  const asked = calls.find((c) => c.url === TR_0604);
  assert.equal(asked.headers["If-None-Match"], ETAG);
  const after = d.prepare("SELECT fetched_at, checked_at, text, anchors_json FROM assembly_transcripts WHERE file_name = '6-4-26'").get();
  assert.equal(after.fetched_at, before.fetched_at);
  assert.equal(after.text, before.text);
  assert.equal(after.anchors_json, before.anchors_json);
  assert.notEqual(after.checked_at, before.fetched_at);
  // Out of the re-check window: not asked at all.
  const quiet = fakeSite({ [TR_0603]: () => res(404, "") });
  await fetchAssemblyTranscripts({ db: d, fetcher: quiet.fetcher, keepText: true, revalidateDays: 14, today: "2026-12-13" });
  assert.ok(!quiet.calls.some((c) => c.url === TR_0604));
});

test("a page that fails its contract writes nothing; a stop ends the run at once", { skip }, async () => {
  const d = new Database(":memory:");
  store.storeAssemblyTranscriptLinks(d, "A11560", 2025, parseBillPage(page("bill_A11560_vt.html")).transcripts, "2026-12-13T00:00:00Z");
  const broken = fakeSite({ [TR_0603]: () => res(200, "<html><body>no transcript here</body></html>"), [TR_0604]: () => res(403, "Forbidden") });
  const r = await fetchAssemblyTranscripts({ db: d, fetcher: broken.fetcher, keepText: false, revalidateDays: 0 });
  assert.equal(r.broken, 1);
  assert.ok(r.stopped instanceof AssemblyStopError);
  assert.equal(r.stopped.kind, "blocked");
  const rows = d.prepare("SELECT file_name, fetched_at, anchors_json, last_error FROM assembly_transcripts ORDER BY date").all();
  assert.equal(rows[0].fetched_at, null);
  assert.equal(rows[0].anchors_json, null);
  assert.match(rows[0].last_error, /contract/);
  assert.equal(rows[1].fetched_at, null);
});

test("without transcript text the file's bills and links are kept, not its text", { skip }, async () => {
  const d = new Database(":memory:");
  store.storeAssemblyTranscriptLinks(d, "A11560", 2025, parseBillPage(page("bill_A11560_vt.html")).transcripts.slice(1), "2026-12-13T00:00:00Z");
  const { fetcher } = fakeSite({ [TR_0604]: ok0604 });
  await fetchAssemblyTranscripts({ db: d, fetcher, keepText: false, revalidateDays: 0 });
  const f = d.prepare("SELECT has_text, text, anchors_json FROM assembly_transcripts").get();
  assert.equal(f.has_text, 0);
  assert.equal(f.text, null);
  assert.equal(JSON.parse(f.anchors_json).length, 4);
});

// ── The tools, from this local copy ───────────────────────────────────────────

const { callTool } = await import("../dist/handlers.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;

test("list_floor_transcripts chamber assembly: the copy's files for the year, labeled with where they came from", { skip }, async () => {
  const r = await callTool(null, "list_floor_transcripts", { chamber: "assembly", year: 2026 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  assert.equal(p.items.length, 1, "only the file read; 6-3-26 was a 404");
  assert.deepEqual([p.items[0].date, p.items[0].headerDate, p.items[0].bills], ["2026-06-04", "THURSDAY, MAY 4, 2026", 4]);
  assert.match(footer(r), /^Assembly floor transcripts: from www2\.assembly\.state\.ny\.us, read \d{4}-\d{2}-\d{2}; collected by BetaNYC\.$/m);
  assert.match(footer(r), /BetaNYC modified this data/);
  assert.doesNotMatch(footer(r), /Open Legislation/);
  const none = await callTool(null, "list_floor_transcripts", { chamber: "assembly", year: 2019 });
  assert.equal(payload(none).items.length, 0);
  assert.match(text(none), /The local copy has 1 Assembly transcripts in all/);
});

test("get_floor_transcript chamber assembly: by date or file name, its bills with anchors, its text in parts", { skip }, async () => {
  const r = await callTool(null, "get_floor_transcript", { chamber: "assembly", date_time: "2026-06-04" });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  assert.equal(p.fileName, "6-4-26");
  assert.deepEqual(p.bills.map((b) => b.printNo), ["A11559", "A11560", "A11561", "A11560"]);
  assert.equal(p.bills[1].link, `${TR_0604}#11560`);
  assert.match(p.text, /THE CLERK/);
  assert.equal(p.betanyc.text_page.text_offset, 0);
  const byFile = payload(await callTool(null, "get_floor_transcript", { chamber: "assembly", date_time: "6-4-26", text_offset: 100 }));
  assert.equal(byFile.betanyc.text_page.text_offset, 100);
  const missing = await callTool(null, "get_floor_transcript", { chamber: "assembly", date_time: "2026-06-03" });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /no Assembly floor transcript for 2026-06-03/);
  const bad = await callTool(null, "get_floor_transcript", { chamber: "assembly", date_time: "yesterday" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /a date such as 2026-06-04/);
});

test("chamber senate is the default, unchanged: an Assembly date is not looked up in the Senate's table", { skip }, async () => {
  const r = await callTool(null, "list_floor_transcripts", { year: 2026 });
  assert.match(text(r), /Open Legislation/);
  assert.doesNotMatch(text(r), /www2\.assembly/);
});

// ── find_bill_discussion from the local copy ──────────────────────────────────

const SENATE_DAY = [
  "5100", "", " 1     NEW YORK STATE SENATE", "",
  "10    999, Senate Print 6953A, by Senator Gounardes,", "",
  "11    an act to amend the real property tax law.", "",
  "17    from the Committee on Cities, Assembly Bill", "",
  "18    Number 6953A, and substitute it.", "",
  "20    Page 6953 of the record.",
].join("\r\n");

test("find_bill_discussion: Senate passages from the copy's text, the other chamber's bill of the same number left out", { skip }, async () => {
  const d = corpus();
  d.prepare("INSERT INTO floor_transcripts VALUES (?, ?, 1, ?)").run("2025-06-04T15:26", 2025, JSON.stringify({ dateTime: "2025-06-04T15:26", sessionType: "Regular Session", location: "ALBANY, NEW YORK", text: SENATE_DAY }));
  d.prepare("INSERT INTO floor_transcripts VALUES (?, ?, 1, ?)").run("2025-06-05T11:00", 2025, JSON.stringify({ dateTime: "2025-06-05T11:00", sessionType: "Regular Session", text: "17    Assembly Bill Number 6953A only." }));
  d.prepare("INSERT INTO hearing_transcripts VALUES (?, ?, 1, ?)").run("Taxes2025.txt", 2025, JSON.stringify({ id: 324, filename: "Taxes2025.txt", title: "JOINT LEGISLATIVE HEARING", date: "2025-02-12", text: "5   We support S-6953 because it is fair." }));
  const r = await callTool(null, "find_bill_discussion", { print_no: "S06953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  // The copy holds 2025 text only: 2026 is a gap, named, not hidden (#202).
  assert.deepEqual(p.senate.answered_from, { floor: "local copy (partial)", hearings: "local copy (partial)" });
  assert.match(p.senate.notes.join(" "), /2026: no floor transcript text in the local copy, so not searched/);
  assert.equal(p.senate.floor.length, 1, "the day naming only Assembly Bill 6953A is not this bill");
  assert.equal(p.senate.floor[0].dateTime, "2025-06-04T15:26");
  assert.equal(p.senate.floor[0].passages.length, 1);
  assert.match(p.senate.floor[0].passages[0], /999, Senate Print 6953A, by Senator Gounardes/);
  assert.doesNotMatch(p.senate.floor[0].passages[0], /\b10 999/, "transcript line numbers removed");
  assert.equal(p.senate.hearings[0].filename, "Taxes2025.txt");
  assert.match(p.senate.hearings[0].passages[0], /S-6953/);
  assert.match(p.assembly.hearings, /^Assembly hearing transcripts are not published online\. Watch the video, or request the transcript from the Assembly Public Information Office \(FOIL\)\.$/);
  assert.match(p.betanyc.video, /Granicus/);
  assert.match(p.betanyc.video, /Rule XV/);
});

test("find_bill_discussion: an Assembly bill's floor days, with the anchor, video links and time stamps, and a passage, never a whole transcript", { skip }, async () => {
  const r = await callTool(null, "find_bill_discussion", { print_no: "A11560", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  const days = p.assembly.floor;
  assert.deepEqual(days.map((x) => x.date), ["2026-06-03", "2026-06-04"]);
  assert.equal(days[0].not_yet_read, true, "6-3-26 is linked but could not be read");
  assert.equal(days[1].transcript, `${TR_0604}#11560`);
  assert.deepEqual(days[1].video.map((v) => v.starts_at), ["00:53:14", "01:27:58"]);
  assert.match(days[1].video[0].url, /granicus\.com/);
  assert.equal(days[1].times_taken_up, 2);
  assert.equal(days[1].passages.length, 2);
  assert.match(days[1].passages[0], /^THE CLERK: Assembly No\. A11560/);
  for (const s of days[1].passages) assert.ok(s.length <= 501, "a passage, not the transcript");
  assert.match(footer(r), /from www2\.assembly\.state\.ny\.us, read/);
  const bad = await callTool(null, "find_bill_discussion", { print_no: "J123" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /not a Senate \(S\) or Assembly \(A\) bill print number/);
});

// ─── revalidation window reads the New York day (#177 review, round 2) ──────

test("revalidation window: 10 p.m. Dec 31 in New York still counts Dec 17 inside 14 days", { skip }, async () => {
  const { mock } = await import("node:test");
  const db = new Database(":memory:");
  store.ensureAssemblyTranscriptTables(db);
  db.prepare(`INSERT INTO assembly_transcripts (session, file_name, date, html_url, fetched_at)
              VALUES (2025, '12-17-26', '2026-12-17', 'https://example.test/12-17-26.html', '2026-12-18T00:00:00Z')`).run();
  // 03:00 UTC on Jan 1, 2027 is 10 p.m. on Dec 31, 2026 in New York.
  mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T03:00:00Z") });
  try {
    const todo = store.transcriptsToRead(db, { revalidateDays: 14 });
    assert.deepEqual(todo.map((f) => f.file_name), ["12-17-26"]);
  } finally {
    mock.timers.reset();
    db.close();
  }
});

test("revalidation window: the run's own clock (now) picks the New York day, not the UTC one", { skip }, async () => {
  const db = new Database(":memory:");
  store.ensureAssemblyTranscriptTables(db);
  db.prepare(`INSERT INTO assembly_transcripts (session, file_name, date, html_url, fetched_at)
              VALUES (2025, '12-1-26', '2026-12-01', 'https://example.test/12-1-26.html', '2026-12-02T00:00:00Z')`).run();
  const asked = [];
  const fetcher = { async get(url) { asked.push(url); throw new AssemblyStopError("stop here in this test", { url, kind: "blocked" }); } };
  await fetchAssemblyTranscripts({ db, fetcher, keepText: false, revalidateDays: 14, now: () => new Date("2026-12-16T03:00:00Z") }); // 10 p.m. Dec 15 in New York
  db.close();
  assert.deepEqual(asked, ["https://example.test/12-1-26.html"]);
});

test("a page with rows but no usable transcript link keeps the links saved before (#228 review)", { skip }, () => {
  const db = new Database(":memory:");
  store.ensureAssemblyTranscriptTables(db);
  const save = (rows) => store.storeAssemblyTranscriptLinks(db, "A163", 2025, rows, "2026-12-23T22:00:00-05:00");
  const count = () => db.prepare("SELECT COUNT(*) n FROM assembly_transcript_bills").get().n;
  save([{ day: "6-4-26", htmlUrl: "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html#163", pdfUrl: null }]);
  const before = count();
  assert.ok(before > 0);
  save([{ day: "6-4-26", htmlUrl: null, pdfUrl: null, videoUrl: null }]);
  assert.equal(count(), before);
  db.close();
});
