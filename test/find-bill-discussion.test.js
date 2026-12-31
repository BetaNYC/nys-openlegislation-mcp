// find_bill_discussion (#103) when the local copy holds no Senate transcript text: the Senate's
// year-scoped transcript searches (migration.html), answered here from recorded replies
// (test/fixtures/live/*-search-s6953, -s8583, -empty, read 2026-12-13). Also the Assembly side
// with no Assembly transcripts in the copy, and the no-key answer.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-find-bill-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
if (Database) {
  // A copy with Senate transcript listings but no text, and no Assembly transcript tables (a copy
  // built before #97).
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    INSERT INTO floor_transcripts VALUES ('2025-06-04T15:26', 2025, 0, '{"dateTime":"2025-06-04T15:26","sessionType":"Regular Session"}');
  `);
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { senateSearchTerm, plainPassage, passagesIn, confirmedHighlights, billNumber } = await import("../dist/billDiscussion.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

/** Recorded search replies by path: 2025 floor (S6953), 2025 hearings (S8583), anything else empty. */
const route = (u) =>
  u.pathname === "/api/3/transcripts/2025/search" ? "transcripts-2025-search-s6953"
    : u.pathname === "/api/3/hearings/2025/search" ? "hearings-2025-search-s8583"
      : /^\/api\/3\/(transcripts|hearings)\/2026\/search$/.test(u.pathname) ? "transcripts-2026-search-empty"
        : null;

test("the search term: the number after the words a transcript puts before it, and with any amendment letter", () => {
  assert.equal(senateSearchTerm("S", "6953"), '"Print 6953" OR "Bill 6953" OR "Number 6953" OR "No. 6953" OR "s 6953" OR s6953 OR /6953[a-z]/');
  assert.deepEqual(billNumber("S06953B"), { chamber: "S", number: "6953", base: "S6953" });
  assert.equal(billNumber("J100"), null);
});

test("passages: line numbers out; the other chamber's bill and a calendar number are not this bill", () => {
  assert.equal(plainPassage("THE SECRETARY:   Calendar Number \r\n\r\n10    999, Senate <em>Print 6953A</em>"), "THE SECRETARY: Calendar Number 999, Senate Print 6953A");
  assert.deepEqual(passagesIn("Assembly Bill Number 6953A was discharged.", "S", "6953"), []);
  assert.deepEqual(passagesIn("Calendar Number 6953 was laid aside.", "S", "6953"), []);
  assert.equal(passagesIn("I support A.6953 strongly", "A", "6953").length, 1);
  assert.deepEqual(confirmedHighlights(["Senate Print <em>6953B</em>", "Assembly Bill   18    Number <em>6953A</em>"], "S", "6953"), ["Senate Print 6953B"]);
});

test("Senate floor from the API's search: each day with its passages; the Assembly bill with the same number is left out", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "find_bill_discussion", { print_no: "S6953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.shift().pathname, "/api/3/bills/2025/S6953", "the bill's record first, for its other numbers");
  const asked = urls.map((u) => u.pathname).sort();
  assert.deepEqual(asked, ["/api/3/hearings/2025/search", "/api/3/hearings/2026/search", "/api/3/transcripts/2025/search", "/api/3/transcripts/2026/search"], "four searches, one per kind and calendar year");
  assert.equal(urls[0].searchParams.get("term"), senateSearchTerm("S", "6953"));
  const p = payload(r);
  assert.deepEqual(p.senate.answered_from, { floor: "Open Legislation API search", hearings: "Open Legislation API search" });
  assert.deepEqual(p.senate.floor.map((d) => d.dateTime), ["2025-06-12T13:38", "2025-06-04T15:26"]);
  assert.equal(p.senate.floor[1].passages.length, 1, "2025-06-04: the Senate Print kept, the Assembly Bill dropped");
  assert.match(p.senate.floor[1].passages[0], /Calendar Number 999, Senate Print 6953A$/);
  for (const d of p.senate.floor) {
    for (const s of d.passages) assert.match(s, /Senate Print 6953[AB]/);
    assert.ok(d.passages.every((s) => !/Assembly Bill/.test(s)), "Assembly Bill Number 6953A is A6953, not this bill");
  }
  // The hearings fixture is about S8583, so for S6953 its matches are not confirmed.
  assert.equal(p.senate.hearings.length, 0);
  assert.deepEqual(p.senate.not_confirmed, { hearings: ["11-18-2025 NYS Senate Hearing FINAL dmr-dcc.txt"] });
  assert.match(footer(r), /Fetched from the source for this answer/);
  assert.match(footer(r), /Open Legislation API/);
});

test("Senate hearings from the API's search: 's-8583' and 'bill 8583A' both name S8583", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(KEY, "find_bill_discussion", { print_no: "S8583", session_year: 2025 }));
  assert.equal(p.senate.hearings.length, 1);
  assert.equal(p.senate.hearings[0].id, 330);
  assert.equal(p.senate.hearings[0].passages.length, 2);
  assert.ok(p.senate.hearings[0].passages.some((s) => /s-8583/.test(s)));
  assert.equal(p.senate.floor.length, 0);
});

test("no Assembly transcripts in the copy: the answer says so, and still gives the hearings line", { skip }, async () => {
  serveFixtures(route);
  const r = await callTool(KEY, "find_bill_discussion", { print_no: "A11560", session_year: 2025 });
  const p = payload(r);
  assert.deepEqual(p.assembly.floor, []);
  assert.match(p.assembly.note, /no Assembly floor transcripts/);
  assert.match(p.assembly.hearings, /not published online/);
  assert.doesNotMatch(footer(r), /www2\.assembly/, "nothing from the Assembly's site is in this answer");
  const list = await callTool(KEY, "list_floor_transcripts", { chamber: "assembly", year: 2026 });
  assert.equal(list.isError, undefined);
  assert.match(text(list), /local copy has no Assembly floor transcripts/);
  assert.match(text(await callTool(KEY, "get_floor_transcript", { chamber: "assembly", date_time: "2026-06-04" })), /local copy has no Assembly floor transcripts/);
});

test("no key and no transcript text: the Senate side says why it is empty, with no request", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "find_bill_discussion", { print_no: "S6953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.length, 0);
  const p = payload(r);
  assert.deepEqual(p.senate.answered_from, { floor: "not available", hearings: "not available" });
  assert.match(p.senate.notes[0], /without NYS_LEGISLATION_API_KEY/);
});
