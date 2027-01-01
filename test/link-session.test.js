// Assembly transcript links are checked against the bill's session before they replace anything
// (#202, M5). Pinning test link_session from the 2026-12-22 session review: a 2027 bill page
// linking a file in the 2025 folder must not file the link under 2027 and the file under 2025.
// Mismatches are quarantined, and good links already stored are not wiped. In-memory SQLite; the
// URLs use the www2 file form transcriptFileInfo reads (scripts/assembly/parse/bill.js).
import { test } from "node:test";
import assert from "node:assert/strict";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const { storeAssemblyTranscriptLinks, ensureAssemblyTranscriptTables } = await import("../scripts/assembly/store-transcripts.js");
const URL_OF = (folder, file) => `https://www2.assembly.state.ny.us/write/upload/transcripts/${folder}/${file}.html`;
const READ = "2027-01-07T03:00:00.000Z";

const links = (db) => db.prepare("SELECT print_no, session, file_name FROM assembly_transcript_bills ORDER BY session, file_name").all();
const files = (db) => db.prepare("SELECT session, file_name, date FROM assembly_transcripts ORDER BY session, file_name").all();
const quarantine = (db) => db.prepare("SELECT print_no, session, html_url, reason FROM assembly_transcript_link_quarantine ORDER BY html_url").all();

test("link_session: a 2025-folder file on a 2027 bill page is quarantined, not linked under 2027", { skip }, () => {
  const db = new Database(":memory:");
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2025, "6-4-26") }], READ);
  assert.deepEqual(r, { files: 0, links: 0, quarantined: 1 });
  assert.deepEqual(links(db), []);
  assert.deepEqual(files(db), [], "a mismatched link files nothing");
  const q = quarantine(db);
  assert.equal(q.length, 1);
  assert.equal(q[0].session, 2027);
  assert.match(q[0].reason, /2025 folder.*session 2027/);
});

test("link_session: a file dated outside the bill's Legislature is quarantined even in the right folder", { skip }, () => {
  const db = new Database(":memory:");
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "6-4-26") }], READ);
  assert.equal(r.quarantined, 1);
  assert.match(quarantine(db)[0].reason, /2026-06-04.*2027-2028/);
});

test("link_session: good links already stored are not replaced by a page whose links all mismatch", { skip }, () => {
  const db = new Database(":memory:");
  storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27") }], READ);
  assert.deepEqual(links(db), [{ print_no: "A1", session: 2027, file_name: "1-6-27" }]);
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2025, "6-4-26") }], READ);
  assert.equal(r.quarantined, 1);
  assert.deepEqual(links(db), [{ print_no: "A1", session: 2027, file_name: "1-6-27" }]);
});

test("link_session: a page with good and bad links keeps the good ones and quarantines the rest; a second read changes nothing", { skip }, () => {
  const db = new Database(":memory:");
  const page = [{ htmlUrl: URL_OF(2027, "1-6-27") }, { htmlUrl: URL_OF(2025, "6-4-26") }, { htmlUrl: URL_OF(2027, "3-2-28") }];
  assert.deepEqual(storeAssemblyTranscriptLinks(db, "A1", 2027, page, READ), { files: 2, links: 2, quarantined: 1 });
  assert.deepEqual(storeAssemblyTranscriptLinks(db, "A1", 2027, page, READ), { files: 2, links: 2, quarantined: 1 });
  assert.deepEqual(links(db).map((l) => l.file_name), ["1-6-27", "3-2-28"]);
  assert.equal(quarantine(db).length, 1, "the same mismatch is quarantined once");
});

test("link_session: a page with no links (empty list) still clears the bill's earlier links", { skip }, () => {
  const db = new Database(":memory:");
  ensureAssemblyTranscriptTables(db);
  storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27") }], READ);
  storeAssemblyTranscriptLinks(db, "A1", 2027, [], READ);
  assert.deepEqual(links(db), []);
});

// ── Review round 1 ────────────────────────────────────────────────────────────

test("link_session: a good HTML link paired with a PDF from another session is quarantined whole", { skip }, () => {
  const db = new Database(":memory:");
  const pdf = "http://www2.assembly.state.ny.us/write/upload/transcripts/2025/1-6-27.pdf";
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27"), pdfUrl: pdf }], READ);
  assert.equal(r.quarantined, 1);
  assert.deepEqual(files(db), []);
  assert.match(quarantine(db)[0].reason, /HTML and PDF links name different files/);
});

test("link_session: a link that names no readable file does not wipe good links", { skip }, () => {
  const db = new Database(":memory:");
  storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27") }], READ);
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: "https://www2.assembly.state.ny.us/write/upload/transcripts/2027/notes.html" }], READ);
  assert.equal(r.quarantined, 1);
  assert.deepEqual(links(db).map((l) => l.file_name), ["1-6-27"]);
  assert.match(quarantine(db)[0].reason, /names no transcript file/);
});

test("link_session: a date that does not exist (February 30) is quarantined", { skip }, () => {
  const db = new Database(":memory:");
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "2-30-27") }], READ);
  assert.equal(r.quarantined, 1);
  assert.match(quarantine(db)[0].reason, /not a real date/);
});

test("link_session: a file name with extra text (1-6-27.html.bak) is unreadable, never a replacement", { skip }, () => {
  const db = new Database(":memory:");
  storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27") }], READ);
  const r = storeAssemblyTranscriptLinks(db, "A1", 2027, [{ htmlUrl: URL_OF(2027, "1-6-27") + ".bak" }], READ);
  assert.equal(r.quarantined, 1);
  assert.deepEqual(links(db).map((l) => l.file_name), ["1-6-27"]);
});

// ── Review round 3 ────────────────────────────────────────────────────────────

test("link_session: a page whose transcript links are not .html/.pdf files does not wipe good links", { skip }, async () => {
  const { readFileSync } = await import("node:fs");
  const { parseBillPage } = await import("../scripts/assembly/parse/index.js");
  const db = new Database(":memory:");
  const page = readFileSync(new URL("./fixtures/nyassembly/bill_A11560_vt.html", import.meta.url), "latin1");
  const good = parseBillPage(page).transcripts;
  storeAssemblyTranscriptLinks(db, "A11560", 2025, good, READ);
  const before = links(db).length;
  assert.ok(before > 0);
  const odd = parseBillPage(page.replace(/(\/transcripts\/2025\/[\d-]+)\.(?:html|pdf)/g, "$1.txt")).transcripts;
  const r = storeAssemblyTranscriptLinks(db, "A11560", 2025, odd, READ);
  assert.ok(r.quarantined > 0);
  assert.equal(links(db).length, before);
});

// A guard, not a regression test: main already kept the links here.
test("link_session: a page whose rows hold no recognizable transcript link keeps the bill's links", { skip }, async () => {
  const { readFileSync } = await import("node:fs");
  const { parseBillPage } = await import("../scripts/assembly/parse/index.js");
  const db = new Database(":memory:");
  const page = readFileSync(new URL("./fixtures/nyassembly/bill_A11560_vt.html", import.meta.url), "latin1");
  storeAssemblyTranscriptLinks(db, "A11560", 2025, parseBillPage(page).transcripts, READ);
  const before = links(db).length;
  const moved = parseBillPage(page.replace(/\/transcripts\//g, "/transcript/")).transcripts;
  assert.ok(moved.length > 0);
  storeAssemblyTranscriptLinks(db, "A11560", 2025, moved, READ);
  assert.equal(links(db).length, before);
});

test("link_session: a row with only a .txt transcript link and no video reaches the quarantine, not a parse failure", { skip }, async () => {
  const { readFileSync } = await import("node:fs");
  const { parseBillPage } = await import("../scripts/assembly/parse/index.js");
  const page = readFileSync(new URL("./fixtures/nyassembly/bill_A11560_vt.html", import.meta.url), "latin1");
  const odd = page.replace(/(\/transcripts\/2025\/[\d-]+)\.(?:html|pdf)/g, "$1.txt").replace(/window\.open\('/g, "window.gone('");
  const rows = parseBillPage(odd).transcripts;
  assert.ok(rows.length > 0 && rows.every((r) => r.otherUrl && !r.videoUrl && !r.htmlUrl && !r.pdfUrl), JSON.stringify(rows[0]));
  assert.ok(storeAssemblyTranscriptLinks(new Database(":memory:"), "A11560", 2025, rows, READ).quarantined > 0);
});
