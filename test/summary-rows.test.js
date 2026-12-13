// get_committee, get_bill, get_agenda and get_calendar with summary rows in the local copy (#72,
// #73). A list summary counts as missing when an API key is set, so the answer comes live; with
// no key the summary is answered and says it is one, what it leaves out and how to get the whole
// record. A full row is answered from the copy. Local lists stay list-shaped (#76).
//
// Offline: the corpus is built here from recorded API answers (test/fixtures/live); live calls go
// to a mocked fetch serving recorded answers too.
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — cannot build a fixture corpus";

const tmp = mkdtempSync(join(tmpdir(), "nys-summary-rows-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

const result = (name) => fixture(name).body.result;
const two = result("committees-2025-senate-full-two").items;
const IT_FULL = two.find((c) => c.name === "Internet And Technology");
const FINANCE_FULL = result("committee-2025-senate-Finance");
// Finance as the list without full=true gives it: these four fields (committees-2025-senate.json).
const FINANCE_SUMMARY = (({ chamber, name, sessionYear, referenceDate }) => ({ chamber, name, sessionYear, referenceDate }))(FINANCE_FULL);

if (Database) {
  const db = new Database(CORPUS);
  const j = JSON.stringify;
  db.exec(`
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT,
      status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT,
      PRIMARY KEY (session_year, print_no));
    CREATE TABLE committees (session_year INTEGER, chamber TEXT, name TEXT, raw_json TEXT, PRIMARY KEY (session_year, chamber, name));
    CREATE TABLE agendas (year INTEGER, agenda_no INTEGER, week_of TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, agenda_no));
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, PRIMARY KEY (year, calendar_no));
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, published_date, detail_level) VALUES (2025, 'S11', 'S11', ?, '2025-01-08', 'summary')")
    .run(j(result("bills-list-2025").items[0]));
  // A full bill saved without its text (fetch-data.js --detail --no-text), filed under 2023 here.
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, published_date, detail_level) VALUES (2023, 'S11', 'S11', ?, '2025-01-08', 'full')")
    .run(j(result("bill-S11-2025-no-fulltext")));
  db.prepare("INSERT INTO committees VALUES (2025, 'SENATE', 'Internet And Technology', ?)").run(j(IT_FULL));
  db.prepare("INSERT INTO committees VALUES (2025, 'SENATE', 'Finance', ?)").run(j(FINANCE_SUMMARY));
  db.prepare("INSERT INTO agendas VALUES (2025, 1, NULL, ?, 'summary')").run(j(result("agendas-2025").items[0]));
  db.prepare("INSERT INTO agendas VALUES (2025, 2, NULL, ?, 'full')").run(j({ ...result("agenda-2025-1"), id: { number: 2, year: 2025 } }));
  // calendars here has no detail_level column, as in a corpus from before #73: the shape decides.
  db.prepare("INSERT INTO calendars VALUES (2025, 1, '2025-01-13', ?)").run(j(result("calendars-2025").items[0]));
  db.prepare("INSERT INTO calendars VALUES (2025, 6, '2025-01-28', ?)").run(j(result("calendar-2025-6")));
  db.prepare("INSERT INTO sync_state VALUES ('last_synced_at', '2026-12-12T04:28:05-05:00')").run();
  db.prepare("INSERT INTO sync_state VALUES ('fetched_at_committees', '2026-12-13T01:00:00-05:00')").run();
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { timing } = await import("../dist/http.js");

const KEY = "test-key";
const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

const text = (r) => r.content[0].text;
const payload = (r) => JSON.parse(text(r).slice(0, text(r).indexOf("\n---")).trim());
const noFetch = () => serveFixtures(() => null);

// ── get_committee (#72) ──────────────────────────────────────────────────────

test("get_committee answers a full committee from the copy: chair, members with titles, when and where it meets", { skip }, async () => {
  for (const key of [KEY, null]) {
    const urls = noFetch();
    const r = await callTool(key, "get_committee", { committee_name: "Internet and Technology", chamber: "senate", session_year: 2025 });
    assert.notEqual(r.isError, true, text(r));
    assert.equal(urls.length, 0, "a full row needs no live call");
    const p = payload(r);
    const chair = p.committeeMembers.items.find((m) => m.title === "CHAIR_PERSON");
    assert.equal(chair.fullName, "Kristen Gonzalez");
    assert.equal(p.committeeMembers.items.length, 7);
    assert.ok(p.committeeMembers.items.every((m) => typeof m.title === "string"));
    assert.equal(typeof p.meetDay, "string");
    assert.equal(typeof p.location, "string");
    assert.equal(p.betanyc?.detail_level, undefined, "a full record carries no summary note");
    assert.match(text(r), /2026-12-13/, "the answer is dated by the committees download");
  }
  mock.restoreAll();
});

test("get_committee with a summary row and a key asks the API for the whole committee", { skip }, async () => {
  const urls = serveFixtures(() => "committee-2025-senate-Finance");
  const r = await callTool(KEY, "get_committee", { committee_name: "Finance", chamber: "senate", session_year: 2025 });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(urls.length, 1);
  assert.equal(decodeURIComponent(urls[0].pathname), "/api/3/committees/2025/senate/Finance");
  const p = payload(r);
  assert.equal(p.committeeMembers.items.find((m) => m.title === "CHAIR_PERSON").fullName, "Liz Krueger");
  assert.equal(p.betanyc?.detail_level, undefined);
});

test("get_committee with a summary row and no key says it is a summary and how to get the rest", { skip }, async () => {
  const urls = noFetch();
  const r = await callTool(null, "get_committee", { committee_name: "Finance", chamber: "senate", session_year: 2026 });
  assert.equal(urls.length, 0);
  const p = payload(r);
  assert.equal(p.name, "Finance");
  assert.equal(p.betanyc.detail_level, "summary");
  assert.match(p.betanyc.summary_note, /list summary of this committee, not the whole record/);
  assert.match(p.betanyc.summary_note, /members and their titles \(chair, vice chair\)/);
  assert.match(p.betanyc.summary_note, /NYS_LEGISLATION_API_KEY/);
  assert.match(p.betanyc.summary_note, /node scripts\/fetch-data\.js --types=committees --start-year=2025/, "2026 means the 2025 session");
});

test("list_committees from the copy stays light: list-item fields, never the members", { skip }, async () => {
  noFetch();
  const r = await callTool(null, "list_committees", { chamber: "senate", session_year: 2025 });
  const p = payload(r);
  assert.deepEqual(p.items.map((c) => c.name), ["Finance", "Internet And Technology"]);
  for (const c of p.items) assert.deepEqual(Object.keys(c).sort(), ["chamber", "name", "referenceDate", "sessionYear"]);
});

// ── get_bill, get_agenda, get_calendar (#73) ─────────────────────────────────

test("get_bill with a summary row: live with a key, labeled with none", { skip }, async () => {
  const urls = serveFixtures(() => "bill-S11-2025-default");
  const live = await callTool(KEY, "get_bill", { print_no: "S11", session_year: 2025 });
  assert.equal(urls.length, 1);
  assert.equal(decodeURIComponent(urls[0].pathname), "/api/3/bills/2025/S11");
  assert.ok(payload(live).amendments, "the whole bill");

  mock.restoreAll();
  const none = noFetch();
  const p = payload(await callTool(null, "get_bill", { print_no: "S11", session_year: 2025 }));
  assert.equal(none.length, 0);
  assert.equal(p.printNo, "S11");
  assert.equal(p.betanyc.detail_level, "summary");
  assert.match(p.betanyc.summary_note, /amendment versions \(text, cosponsors, same-as bills\), votes/);
  assert.match(p.betanyc.summary_note, /--detail --session=2025 --types=bills/);
});

test("get_agenda: a summary row goes live with a key; a full row is answered from the copy", { skip }, async () => {
  const urls = serveFixtures(() => "agenda-2025-1");
  // A whole agenda can be over the answer size limit (#76), which cuts its JSON: read the text.
  const live = text(await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 1 }));
  assert.equal(urls.length, 1);
  assert.equal(urls[0].pathname, "/api/3/agendas/2025/1");
  assert.match(live, /"committeeAgendas"/);
  assert.doesNotMatch(live, /local corpus/);

  mock.restoreAll();
  const none = noFetch();
  const full = text(await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 2 }));
  assert.equal(none.length, 0, "a full row needs no live call, even with a key");
  assert.match(full, /"committeeAgendas"/);
  assert.doesNotMatch(full, /"summary_note"/);
  const sum = payload(await callTool(null, "get_agenda", { year: 2025, agenda_no: 1 }));
  assert.equal(sum.betanyc.detail_level, "summary");
  assert.match(sum.betanyc.summary_note, /committee meetings, bills and votes \(it has counts only\)/);
  assert.match(sum.betanyc.summary_note, /--detail --session=2025 --types=agendas/);
});

test("get_calendar on a corpus with no detail_level column: the record's shape decides", { skip }, async () => {
  const urls = serveFixtures(() => "calendar-2025-1");
  const live = text(await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 1 }));
  assert.equal(urls.length, 1);
  assert.equal(urls[0].pathname, "/api/3/calendars/2025/1");
  assert.match(live, /"entriesBySection"/);
  assert.doesNotMatch(live, /local corpus/);

  mock.restoreAll();
  const none = noFetch();
  const full = text(await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 6 }));
  assert.equal(none.length, 0);
  assert.match(full, /"entriesBySection"/);
  assert.doesNotMatch(full, /"summary_note"/);
  const s = payload(await callTool(null, "get_calendar", { year: 2025, calendar_no: 1 }));
  assert.equal(s.betanyc.detail_level, "summary");
  assert.match(s.betanyc.summary_note, /--detail --session=2025 --types=calendars/);
});

test("list_agendas and list_calendars from the copy give list items, without a full row's detail", { skip }, async () => {
  noFetch();
  const agendas = payload(await callTool(null, "list_agendas", { year: 2025 }));
  assert.equal(agendas.items.length, 2);
  for (const a of agendas.items) assert.equal(a.committeeAgendas, undefined);
  const cals = payload(await callTool(null, "list_calendars", { year: 2025 }));
  assert.equal(cals.items.length, 2);
  assert.equal(JSON.stringify(cals.items).includes("entriesBySection"), false);
  assert.equal(cals.items.find((c) => c.calendarNumber === 6).floorCalendar.totalEntries, result("calendar-2025-6").floorCalendar.totalEntries);
});

test("get_bill full_text on a bill saved without text: live with a key, a plain note with none", { skip }, async () => {
  const urls = serveFixtures(() => "bill-S11-2025-default");
  const live = await callTool(KEY, "get_bill", { print_no: "S11", session_year: 2023, full_text: true });
  assert.equal(urls.length, 1, "asked live for the text");
  assert.ok(payload(live).amendments.items[""].fullText.length > 0);

  mock.restoreAll();
  const none = noFetch();
  const p = payload(await callTool(null, "get_bill", { print_no: "S11", session_year: 2023, full_text: true }));
  assert.equal(none.length, 0);
  assert.match(p.betanyc.text_note, /saved the bill without its text/);
  // Without full_text the record is whole enough: answered from the copy, even with a key.
  const rec = payload(await callTool(KEY, "get_bill", { print_no: "S11", session_year: 2023 }));
  assert.equal(none.length, 0);
  assert.equal(rec.betanyc?.text_note, undefined);
});
