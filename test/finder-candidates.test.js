// The local candidate query pages through confirmation (#202, H7). Pinning test candidate_cap
// from the 2026-12-22 session review: the first 200 rows holding the digit "1" can all be
// unrelated, and a real mention of S1 in row 201 must still be found, for floor and hearing
// transcripts both. Constructed texts in a scratch copy; no network.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-candidates-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const REAL = "THE SECRETARY: Calendar Number 7, Senate Bill Number 1, an act relating to the budget.";
const day = (i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10);

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
  `);
  const floor = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  const hearing = db.prepare("INSERT INTO hearing_transcripts VALUES (?, 2027, 1, ?)");
  for (let i = 0; i < 201; i++) {
    const text = i === 200 ? REAL : `Bill Number 1 was read; page 1 of 21, item ${i}: unrelated business`;
    floor.run(`${day(i)}T11:00`, JSON.stringify({ dateTime: `${day(i)}T11:00`, sessionType: "Regular Session", text }));
    const fn = `hearing-${String(i).padStart(3, "0")}.txt`;
    hearing.run(fn, JSON.stringify({ filename: fn, title: `Hearing ${i}`, date: day(i), text }));
  }
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { localTranscriptsContaining } = await import("../dist/db.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

test("candidate_cap: a real S1 mention in row 201 is found, floor and hearing", { skip }, async () => {
  mock.method(globalThis, "fetch", async () => { throw new Error("no network in tests"); });
  const p = payload(await callTool(null, "find_bill_discussion", { print_no: "S1", session_year: 2027 }));
  assert.deepEqual(p.senate.floor.map((h) => h.dateTime), [`${day(200)}T11:00`]);
  assert.deepEqual(p.senate.hearings.map((h) => h.filename), ["hearing-200.txt"]);
});

test("candidate paging: confirmation runs page by page in a stable order until enough are confirmed", { skip }, async () => {
  for (const kind of ["floor", "hearing"]) {
    const r = await localTranscriptsContaining(kind, [2027, 2028], "1", { confirm: (rec) => rec.text.includes("Senate Bill"), limit: 5 });
    assert.equal(r.rows.length, 1, kind);
    assert.ok(r.rows[0].text.includes("Senate Bill"), kind);
    assert.equal(r.scanned, 201, kind);
    assert.equal(r.truncated, false, kind);
  }
});

test("candidate paging: stopping at the limit says so (truncated), and the order is stable", { skip }, async () => {
  const a = await localTranscriptsContaining("floor", [2027], "1", { limit: 3 });
  const b = await localTranscriptsContaining("floor", [2027], "1", { limit: 3 });
  assert.equal(a.rows.length, 3);
  assert.equal(a.truncated, true);
  assert.deepEqual(a.rows.map((r) => r.dateTime), b.rows.map((r) => r.dateTime));
  assert.deepEqual(a.rows.map((r) => r.dateTime), [`${day(0)}T11:00`, `${day(1)}T11:00`, `${day(2)}T11:00`]);
});

test("candidate paging: the answer says when the local search stopped early", { skip }, async () => {
  const { findSenate } = await import("../dist/billDiscussion.js");
  const found = await findSenate(null, "S1", 2027, { localLimit: 0 });
  assert.match(found.floor.note, /stopped after 0 confirmed transcripts/);
});

test("candidate_cap, chamberless crowd: 200 'Bill Number 1' transcripts before a real S1 do not use up the limit", { skip }, async () => {
  const { findSenate } = await import("../dist/billDiscussion.js");
  const found = await findSenate(null, "S1", 2027, { localLimit: 5 });
  assert.deepEqual(found.floor.hits.map((h) => h.record.dateTime), [`${day(200)}T11:00`]);
});
