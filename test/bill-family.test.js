// One bill, every number it goes by (#180): find_bill_video and find_bill_discussion answer the same
// from any of them. The records are constructed in the shape of the Open Legislation API's, after two
// real cases of 2025-2026: S8646A / A10221 (only the Senate acted, so the Assembly number alone found
// nothing) and S450 / A659 / S9650 (neither Senate record names the other).
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
const tmp = mkdtempSync(join(tmpdir(), "nys-family-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test } from "node:test";
import assert from "node:assert/strict";
let Database = null;
try { ({ default: Database } = await import("better-sqlite3")); } catch { Database = null; }
const skip = Database ? false : "better-sqlite3 unavailable";

const act = (date, chamber, text) => ({ date, chamber, text });
const full = (no, sameAs, extra = {}) => {
  const base = /^[SA]\d+/.exec(no)[0];
  const ids = sameAs.map((p) => (typeof p === "string" ? { printNo: p, basePrintNo: /^[SA]\d+/.exec(p)[0], session: 2025 } : p));
  return { basePrintNo: base, session: 2025, printNo: no, title: "A bill", amendments: { items: { "": { printNo: no, sameAs: { items: ids, size: ids.length } } } }, actions: { items: [] }, ...extra };
};
const summary = (no, extra = {}) => ({ basePrintNo: no, session: 2025, printNo: no, title: "A bill", actions: { items: [] }, ...extra });
const by = (p) => ({ substitutedBy: { basePrintNo: p, session: 2025 } });

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
  `);
  const put = (rec, level) => db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, detail_level) VALUES (?, ?, ?, ?, ?)")
    .run(rec.session, rec.basePrintNo, rec.basePrintNo, JSON.stringify(rec), level);
  // The Senate passed S8646A; nothing ever happened to A10221, whose own record is a summary.
  put(full("S8646", ["A10221"], { actions: { items: [act("2026-01-12", "SENATE", "PASSED SENATE")] }, calendars: { items: [1, 2, 3, 4, 5].map((n) => ({ year: 2026, calendarNumber: n })) } }), "full");
  put(summary("A10221"), "summary");
  // A659 names S9650 (same as) and S450 (substituted); S450 names nobody.
  put(full("A659", ["S9650"], { ...by("S450"), actions: { items: [act("2026-05-05", "ASSEMBLY", "PASSED ASSEMBLY")] } }), "full");
  put(summary("S450", { actions: { items: [act("2025-05-13", "SENATE", "PASSED SENATE")] } }), "summary");
  put(summary("S9650", { ...by("A659"), actions: { items: [act("2026-05-28", "SENATE", "SUBSTITUTED BY A659")] } }), "summary");
  // No twin on record; one from another session; one tied to a resolution.
  put(full("S70", []), "full");
  put(summary("S71"), "summary");
  put(full("S72", [{ printNo: "A72", basePrintNo: "A72", session: 2023 }]), "full");
  put(summary("S73", { substitutedBy: { basePrintNo: "C99", session: 2025 } }), "summary");
  // The same numbers two years earlier are other bills.
  put({ ...full("S8646", [{ printNo: "A1", basePrintNo: "A1", session: 2023 }]), session: 2023 }, "full");
  // More numbers than the search follows.
  put(full("S80", ["A81", "A82", "A83", "A84", "A85", "A86", "A87"]), "full");
  const cal = db.prepare("INSERT INTO calendars VALUES (2026, ?, ?, ?, 'summary')");
  ["2026-01-12", "2026-01-13", "2026-01-14", "2026-01-15", "2026-01-20"].forEach((d, i) => cal.run(i + 1, d, JSON.stringify({ year: 2026, calendarNumber: i + 1 })));
  const said = db.prepare("INSERT INTO floor_transcripts VALUES (?, ?, 1, ?)");
  const floor = (dt, text) => said.run(dt, Number(dt.slice(0, 4)), JSON.stringify({ dateTime: dt, sessionType: "Regular Session", text }));
  floor("2025-05-13T15:43", "THE SECRETARY: Calendar Number 467, Senate Print 450, by Senator One, an act to amend the Real Property Law. Read the last section.");
  floor("2026-01-12T15:43", "THE SECRETARY: Calendar Number 7, Senate Print 8646A, by Senator Two, an act to amend the Election Law. Read the last section.");
  floor("2026-05-28T13:01", "Senator Three moves to discharge Assembly Bill Number 659 and substitute it for the identical Senate Bill 9650, Third Reading Calendar 723.");
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { billFamily, localTwins, FAMILY_MAX } = await import("../dist/billFamily.js");
const { shareOut } = await import("../dist/billDiscussion.js");
const ask = async (tool, print_no) => {
  const r = await callTool(null, tool, { print_no, session_year: 2025 });
  assert.equal(r.isError, undefined, r.content[0].text);
  return JSON.parse(r.content[0].text.split("\n\n---\n")[0]);
};
const names = async (p, session = 2025) => (await billFamily(null, p, session)).map((m) => m.base);

test("the family is the same from every number, even when a record names none of the others", { skip }, async () => {
  assert.deepEqual(await names("S8646A"), ["S8646", "A10221"]);
  assert.deepEqual(await names("A10221"), ["A10221", "S8646"]);
  for (const p of ["S450", "A659", "S9650"]) {
    const f = await names(p);
    assert.equal(f[0], p, "the number asked for comes first");
    assert.deepEqual([...f].sort(), ["A659", "S450", "S9650"]);
  }
});

test("never a guess: no twin on record, another session's twin, and a resolution tie nothing", { skip }, async () => {
  assert.deepEqual(await names("S70"), ["S70"]);
  assert.deepEqual(await names("S73"), ["S73"]);
  assert.deepEqual(await localTwins("A72", 2025), [], "a 2023 bill is not a 2025 bill's twin");
  assert.deepEqual(await names("S72"), ["S72"]);
  assert.deepEqual(await names("S8646", 2023), ["S8646", "A1"], "S8646 of 2023 has its own twin");
  assert.deepEqual(await names("S99999"), ["S99999"], "a bill the copy does not have");
});

test("a bill with many numbers stops at the limit", { skip }, async () => {
  assert.equal((await names("S80")).length, FAMILY_MAX);
});

test("find_bill_video: the Assembly number finds what the Senate did with its twin, and says which number", { skip }, async () => {
  const a = await ask("find_bill_video", "A10221");
  assert.deepEqual(a.same_bill, ["S8646"]);
  const day = a.events.find((e) => e.date === "2026-01-12" && e.chamber === "senate");
  assert.ok(day.what_happened.includes("Action: PASSED SENATE (as S8646)"));
  assert.ok(day.what_happened.includes("Named in the floor transcript (as S8646)"));
  const s = await ask("find_bill_video", "S8646A");
  assert.deepEqual(s.same_bill, ["A10221"]);
  assert.deepEqual(s.events.map((e) => [e.date, e.chamber, e.kind]), a.events.map((e) => [e.date, e.chamber, e.kind]), "the same events from either number");
  assert.ok(s.events[0].what_happened.includes("Action: PASSED SENATE"), "its own number is not marked");
  assert.match(s.notes.join(" "), /same bill under different numbers/);
});

test("find_bill_video: all three numbers give the same events", { skip }, async () => {
  const days = async (p) => (await ask("find_bill_video", p)).events.map((e) => `${e.date} ${e.chamber}`);
  const first = await days("S450");
  assert.deepEqual(first, ["2025-05-13 senate", "2026-05-05 assembly", "2026-05-28 senate"]);
  assert.deepEqual(await days("A659"), first);
  assert.deepEqual(await days("S9650"), first);
});

test("find_bill_video: days the bill only sat on a calendar are one list, not events", { skip }, async () => {
  const a = await ask("find_bill_video", "S8646");
  assert.deepEqual(a.calendar_only, ["2026-01-13", "2026-01-14", "2026-01-15", "2026-01-20"]);
  assert.deepEqual(a.events.map((e) => e.date), ["2026-01-12"]);
  assert.match(a.notes.join(" "), /calendar_only:/);
  assert.equal((await ask("find_bill_video", "S450")).calendar_only, undefined);
});

test("find_bill_discussion: the passages of every number, each saying its own", { skip }, async () => {
  const a = await ask("find_bill_discussion", "A10221");
  assert.deepEqual(a.same_bill, ["S8646"]);
  assert.deepEqual(a.senate.floor.map((f) => [f.dateTime, f.named_as]), [["2026-01-12T15:43", "S8646"]]);
  assert.match(a.senate.floor[0].passages[0], /Senate Print 8646A/);
  const s = await ask("find_bill_discussion", "S450");
  assert.deepEqual(s.senate.floor.map((f) => [f.dateTime.slice(0, 10), f.named_as]).sort(), [["2025-05-13", undefined], ["2026-05-28", "A659"], ["2026-05-28", "S9650"]]);
  assert.equal(s.senate.notes.filter((n) => /^floor: 2025/.test(n)).length, 1, "how it searched is said once");
});

test("a summary with no twin says the other number may exist; a full record with none does not", { skip }, async () => {
  assert.match((await ask("find_bill_discussion", "S71")).betanyc.same_bill, /may have another number/);
  assert.match((await ask("find_bill_video", "S71")).notes.join(" "), /may have another number/);
  const full = await ask("find_bill_discussion", "S70");
  assert.equal(full.betanyc.same_bill, undefined);
  assert.equal(full.same_bill, undefined);
  assert.doesNotMatch((await ask("find_bill_video", "S70")).notes.join(" "), /another number/);
});

test("shareOut: each number gets its part, and what one leaves goes to the others", () => {
  assert.deepEqual(shareOut([10, 10], 8), [4, 4]);
  assert.deepEqual(shareOut([10, 1], 8), [7, 1]);
  assert.deepEqual(shareOut([0, 3], 8), [0, 3]);
  assert.deepEqual(shareOut([5, 5, 5], 4), [2, 1, 1]);
  assert.deepEqual(shareOut([], 4), []);
});
