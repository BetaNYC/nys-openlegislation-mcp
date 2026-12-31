// Bench loop 1 (2026-12-23): what two AI testers found on the test hub, checked against the code.
//
// - get_agenda and get_calendar were cut at ANSWER_BUDGET into broken JSON, with no way to get
//   the rest (agenda 3 of 2025 was 624,850 bytes, calendar 10 of 2025 854,533). Now: the record
//   whole when it fits, else slim (bill summaries, members by who they are), else each list of
//   bills or votes cut to fit, with betanyc.cut naming the committee or section and offset for
//   the rest. The backstop for every other tool keeps the JSON whole too.
// - list_members and get_member gave fullName and chamber null for an older summary row, though
//   the row's own columns hold both (search_members already filled them).
// - A Senate hearing's page number ("There's no \f 161") matched S161A. Fixed on main by #216
//   before this branch; the test below keeps it fixed, with the Senate's real highlight.
// - get_committee_meetings listed each addendum (a rescheduled or postponed meeting) as its own
//   meeting.
// - find_video_by_date said nothing about Assembly sources this server has no copy of, and
//   about_data said a part the copy lacks "downloads this data when first asked", which none does.
//
// Hermetic: recorded API answers (test/fixtures/live, test/fixtures/agenda-meetings-2025-01.json)
// with fetch mocked, and a constructed corpus in a temp dir.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: cannot build a fixture corpus";

const tmp = mkdtempSync(join(tmpdir(), "nys-bench-loop1-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO sync_state VALUES ('synced_at', '2026-12-20T03:00:00Z');
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
  `);
  // Constructed: an older summary row, as the testers saw for memberId 1229 and 1226: no fullName,
  // chamber, service or person in raw_json; the name only in the full_name column.
  const m = db.prepare("INSERT INTO members VALUES (?, 2025, 'SENATE', ?, ?, ?, ?)");
  m.run(1229, "GOUNARDES", 26, JSON.stringify({ sessionMemberId: 2361, shortName: "GOUNARDES", sessionYear: 2025, districtCode: 26, alternate: false, memberId: 1229 }), "Andrew Gounardes");
  // Constructed: a full row, whose own fields win.
  m.run(384, "ADDABBO", 15, JSON.stringify({ memberId: 384, chamber: "SENATE", incumbent: true, fullName: "Joseph P. Addabbo Jr.", shortName: "ADDABBO", sessionYear: 2025, districtCode: 15,
    service: { sessionYearsServed: [2025] }, person: { fullName: "Joseph P. Addabbo Jr.", email: "addabbo@senate.state.ny.us" } }), "Someone Else");
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const limits = await import("../dist/limits.js");
const bd = await import("../dist/billDiscussion.js");
const { timing } = await import("../dist/http.js");
const { ANSWER_BUDGET } = limits;

const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const bytes = (r) => Buffer.byteLength(r.content.map((c) => c.text).join(""), "utf8");
const json = (r) => JSON.parse(r.content[0].text);
const clone = (o) => JSON.parse(JSON.stringify(o));

/** Mock fetch with one envelope for every request. */
function serveBody(body) {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(String(url)));
    const t = JSON.stringify(body);
    return { ok: true, status: 200, headers: new Headers(), json: async () => JSON.parse(t), text: async () => t };
  });
  return urls;
}

// ── get_agenda ───────────────────────────────────────────────────────────────────

const AGENDA = fixture("agenda-2025-1").body; // 133 KB: Rules, 30 bills of full bill records

/** A big agenda from the recorded one: three committees, each with `n` bills (agenda 3 of 2025 has 12 committees, 99 bills). */
function bigAgenda(n) {
  const env = clone(AGENDA);
  const ca = env.result.committeeAgendas.items[0];
  const bills = ca.addenda.items[0].bills.items;
  env.result.committeeAgendas.items = ["Rules", "Judiciary", "Codes"].map((name) => {
    const c = clone(ca);
    c.committeeId.name = name;
    const ad = c.addenda.items[0];
    ad.committeeId.name = name;
    ad.bills.items = Array.from({ length: n }, (_, i) => {
      const b = clone(bills[i % bills.length]);
      b.billId.basePrintNo = b.billInfo.basePrintNo = `S${name.length}${String(i).padStart(3, "0")}`;
      return b;
    });
    ad.bills.size = n;
    return c;
  });
  env.result.committeeAgendas.size = 3;
  return env;
}

test("get_agenda: a big agenda is valid JSON under the budget, slim, and says how to get the rest", async () => {
  serveBody(bigAgenda(60));
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 3 });
  assert.notEqual(r.isError, true, text(r));
  assert.ok(bytes(r) <= ANSWER_BUDGET, `${bytes(r)} bytes`);
  const a = json(r); // throws on broken JSON
  assert.doesNotMatch(text(r), /\[Cut:/);
  assert.match(a.betanyc.slim, /each bill is a summary/);
  const bill = a.committeeAgendas.items[0].addenda.items[0].bills.items[0];
  assert.equal(bill.billInfo.actions, undefined, "actions left out of a slim bill");
  assert.ok(bill.billInfo.title, "the bill's title is kept");
  const member = a.committeeAgendas.items[0].addenda.items[0].voteInfo.attendanceList.items[0].member;
  assert.deepEqual(Object.keys(member).sort(), ["districtCode", "fullName", "memberId", "shortName"]);
  const cut = a.betanyc.cut;
  assert.match(cut.note, /call get_agenda with the arguments its rest gives \(the committee and offset\)/);
  assert.equal(cut.lists.length, 3, "every committee's bills were cut");
  const judiciary = cut.lists.find((l) => l.list.startsWith("Judiciary"));
  assert.equal(judiciary.total, 60);
  assert.deepEqual(judiciary.rest, { tool: "get_agenda", arguments: { year: 2025, agenda_no: 3, committee: "Judiciary", offset: judiciary.shown } });
  assert.equal(a.committeeAgendas.items.length, 3, "every committee is still listed");
});

test("get_agenda: committee and offset give the rest of one committee's bills, in order", async () => {
  const env = bigAgenda(60);
  serveBody(env);
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 3, committee: "judiciary", offset: 20 });
  assert.notEqual(r.isError, true, text(r));
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  const a = json(r);
  assert.deepEqual(a.committeeAgendas.items.map((c) => c.committeeId.name), ["Judiciary"]);
  const bills = a.committeeAgendas.items[0].addenda.items[0].bills.items;
  assert.equal(bills[0].billId.basePrintNo, env.result.committeeAgendas.items[1].addenda.items[0].bills.items[20].billId.basePrintNo);
  assert.match(a.betanyc.shown, /Only the Judiciary committee is shown, as asked; the agenda has 3: Rules, Judiciary, Codes\./);
  assert.match(a.betanyc.shown, /offset 20/);
  if (a.betanyc.cut) assert.equal(a.betanyc.cut.lists[0].rest.arguments.offset, 20 + a.betanyc.cut.lists[0].shown);
});

test("get_agenda: a committee the agenda does not have is refused, naming the ones it has", async () => {
  serveBody(bigAgenda(2));
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 3, committee: "Finance" });
  assert.equal(r.isError, true);
  assert.match(text(r), /This agenda has no committee named 'Finance'\. Its committees: Rules, Judiciary, Codes\./);
});

test("get_agenda: an agenda that fits is answered whole, as before", async () => {
  const env = clone(AGENDA);
  env.result.committeeAgendas.items[0].addenda.items[0].bills.items.splice(2);
  serveBody(env);
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 1 });
  const a = json(r);
  assert.equal(a.betanyc?.slim, undefined);
  assert.equal(a.betanyc?.cut, undefined);
  assert.ok(a.committeeAgendas.items[0].addenda.items[0].bills.items[0].billInfo.actions, "the full bill record");
});

test("get_agenda: the recorded agenda (133 KB) is valid slim JSON, and the rest is one call away", async () => {
  serveFixtures(() => "agenda-2025-1");
  let r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 1 });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  let a = json(r);
  const shown = a.committeeAgendas.items[0].addenda.items[0].bills.items.length;
  const [list] = a.betanyc.cut.lists;
  assert.deepEqual([list.list, list.shown, list.total], ["Rules: bills", shown, 30]);
  r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 1, ...list.rest.arguments });
  a = json(r);
  assert.equal(a.committeeAgendas.items[0].addenda.items[0].bills.items.length, 30 - shown, "the rest, in one more call");
  assert.equal(a.betanyc.cut, undefined);
});

// ── get_calendar ─────────────────────────────────────────────────────────────────

test("get_calendar: the recorded calendar (326 KB) is valid JSON under the budget with the section and offset for the rest", async () => {
  serveFixtures(() => "calendar-2025-6");
  const r = await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 6 });
  assert.notEqual(r.isError, true, text(r));
  assert.ok(bytes(r) <= ANSWER_BUDGET, `${bytes(r)} bytes`);
  const c = json(r);
  assert.match(c.betanyc.slim, /each calendar entry is a bill summary/);
  const entry = c.floorCalendar.entriesBySection.items.THIRD_READING.items[0];
  assert.equal(entry.actions, undefined);
  assert.equal(entry.billCalNo, 11);
  assert.equal(entry.sectionType, "THIRD_READING");
  if (c.betanyc.cut) {
    for (const l of c.betanyc.cut.lists) {
      assert.equal(l.rest.tool, "get_calendar");
      assert.ok(l.rest.arguments.section);
      assert.equal(l.rest.arguments.offset, l.shown);
    }
  }
  // Every section and the active list are still in the answer.
  assert.deepEqual(Object.keys(c.floorCalendar.entriesBySection.items).sort(), ["ORDER_OF_THE_FIRST_REPORT", "ORDER_OF_THE_SECOND_REPORT", "THIRD_READING"]);
  assert.ok(c.activeLists.items["0"].entries.items.length > 0);
});

test("get_calendar: a 177-entry calendar is cut to fit, and section with offset pages through one section", async () => {
  const env = clone(fixture("calendar-2025-6").body);
  const sec = env.result.floorCalendar.entriesBySection.items.THIRD_READING;
  const seed = sec.items;
  sec.items = Array.from({ length: 177 }, (_, i) => ({ ...clone(seed[i % seed.length]), billCalNo: i + 1 }));
  sec.size = 177;
  serveBody(env);
  let r = await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 10 });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  let c = json(r);
  const third = c.betanyc.cut.lists.find((l) => l.list === "floor calendar, THIRD_READING");
  assert.equal(third.total, 177);
  assert.deepEqual(third.rest.arguments, { year: 2025, calendar_no: 10, section: "THIRD_READING", offset: third.shown });

  r = await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 10, section: "third reading", offset: third.shown });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  c = json(r);
  assert.deepEqual(Object.keys(c.floorCalendar.entriesBySection.items), ["THIRD_READING"]);
  assert.equal(c.floorCalendar.entriesBySection.items.THIRD_READING.items[0].billCalNo, third.shown + 1);
  assert.deepEqual(c.activeLists.items, {}, "the active lists are left out when one section is asked");
  assert.match(c.betanyc.shown, /Only THIRD_READING is shown, as asked/);
});

test("get_calendar: a section the calendar does not have is refused, naming the ones it has", async () => {
  serveFixtures(() => "calendar-2025-6");
  const r = await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 6, section: "RESOLUTIONS" });
  assert.equal(r.isError, true);
  assert.match(text(r), /This calendar has no section 'RESOLUTIONS'\. Its sections: .*THIRD_READING.*active_list/);
});

// ── The backstop for every other tool ────────────────────────────────────────────

test("capAnswer keeps the JSON whole: lists cut to fit, each named with shown and total", () => {
  const items = Array.from({ length: 400 }, (_, i) => ({ id: i, title: `Item ${i} `.repeat(10) }));
  const body = JSON.stringify({ items, size: 400 }, null, 2);
  const r = limits.capAnswer("get_committee", { content: [{ type: "text", text: body }, { type: "text", text: "Source line" }] });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  const out = json(r);
  assert.ok(out.items.length > 50 && out.items.length < 400);
  assert.deepEqual(out.betanyc.cut.lists, [{ path: "items", shown: out.items.length, total: 400 }]);
  assert.match(out.betanyc.cut.note, /the JSON is complete, but what is listed under lists was left out/);
  assert.match(text(r), /\n\n---\nBetaNYC cut this answer to fit: [^\n]+\nSource line$/);
});

// ── Members ──────────────────────────────────────────────────────────────────────

test("list_members fills fullName and chamber from the row when the record lacks them, and says so", { skip }, async () => {
  const r = await callTool(null, "list_members", { chamber: "senate", session_year: 2025 });
  const rows = json(r).items;
  const g = rows.find((m) => m.memberId === 1229);
  assert.equal(g.fullName, "Andrew Gounardes");
  assert.equal(g.chamber, "SENATE");
  assert.deepEqual(g.betanyc.filled, ["chamber", "fullName", "sessionYearsServed"], "sessions from the local copy too (bench loop 2)");
  const a = rows.find((m) => m.memberId === 384);
  assert.equal(a.fullName, "Joseph P. Addabbo Jr.", "the Senate's own field wins");
  assert.equal(a.betanyc?.filled, undefined);
});

test("list_members with district fills the same fields", { skip }, async () => {
  const r = await callTool(null, "list_members", { chamber: "senate", session_year: 2025, district: 26 });
  const [g] = json(r).items;
  assert.equal(g.fullName, "Andrew Gounardes");
  assert.equal(g.chamber, "SENATE");
});

test("get_member fills fullName and chamber, and says a summary record has no contact details", { skip }, async () => {
  const r = await callTool(null, "get_member", { member_id: 1229, chamber: "senate", session_year: 2025 });
  const m = json(r);
  assert.equal(m.fullName, "Andrew Gounardes");
  assert.equal(m.chamber, "SENATE");
  assert.deepEqual(m.betanyc.filled, ["chamber", "fullName"]);
  assert.match(m.betanyc.left_out, /a summary: it has no contact details, sessions served or session map/);
  const full = json(await callTool(null, "get_member", { member_id: 384, chamber: "senate", session_year: 2025 }));
  assert.equal(full.betanyc?.left_out, undefined, "a full record says nothing is left out");
});

// ── Hearing transcripts: a page number is not a bill ────────────────────────────

test("a hearing's page number never names S161A (the Senate's real highlight, Housing2025.txt)", () => {
  // Recorded 2026-12-23 from /hearings/2025/search for the term senateSearchTerm("S", "161").
  const fragment = "There's <em>no \r\n\r\n\r\n\f                                                                   161</em>\r\n\r\n 1";
  assert.deepEqual(bd.confirmedHighlights([fragment], "S", "161", 3, 2025), []);
  assert.deepEqual(bd.passagesIn(`MS. Y: There's no \r\n\r\n\r\n\f        161\r\n\r\n 1    MR. Z: The housing budget.`, "S", "161", { session: 2025 }), []);
  // A real mention still counts.
  assert.equal(bd.confirmedHighlights(["Senate Bill <em>161</em> would forgive loans"], "S", "161", 3, 2025).length, 1);
});

// ── get_committee_meetings ───────────────────────────────────────────────────────

const MEETINGS = JSON.parse(readFileSync(new URL("./fixtures/agenda-meetings-2025-01.json", import.meta.url), "utf8"));

test("get_committee_meetings counts a rescheduled meeting once, with the row it replaced", async () => {
  serveBody(MEETINGS);
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "Judiciary", chamber: "senate", session_year: 2025 });
  const p = json(r);
  const jan27 = p.items.filter((m) => m.meeting.meetingDateTime.startsWith("2025-01-27"));
  assert.equal(jan27.length, 1, "one meeting, not two rows");
  assert.equal(jan27[0].meeting.meetingDateTime, "2025-01-27T12:00:00", "the latest addendum's time");
  assert.equal(jan27[0].addendum, "C");
  assert.deepEqual(jan27[0].earlierAddenda.map((e) => [e.addendum, e.meeting.meetingDateTime]), [["", "2025-01-27T12:30:00"]]);
  assert.equal(p.total, p.items.length);
  assert.match(p.betanyc.note, /one row per meeting/);
});

test("get_committee_meetings: a postponement is the meeting's latest row; a meeting with one row is unchanged", async () => {
  serveBody(MEETINGS);
  let p = json(await callTool(KEY, "get_committee_meetings", { committee_name: "Banks", chamber: "senate", session_year: 2025 }));
  const banks = p.items.filter((m) => m.agendaId.number === 3);
  assert.equal(banks.length, 1);
  assert.match(banks[0].meeting.notes, /postponed/);
  serveBody(MEETINGS);
  p = json(await callTool(KEY, "get_committee_meetings", { committee_name: "Rules", chamber: "senate", session_year: 2025 }));
  assert.ok(p.items.every((m) => m.earlierAddenda === undefined || m.earlierAddenda.length > 0));
  assert.equal(p.items[0].earlierAddenda, undefined);
});

// ── Assembly sources this server lacks ───────────────────────────────────────────

test("find_video_by_date says when the Assembly sources are not on this server", { skip }, async () => {
  const r = await callTool(null, "find_video_by_date", { chamber: "assembly", date: "2025-05-13" });
  assert.notEqual(r.isError, true, text(r));
  const p = json(r);
  const notes = p.notes.join(" ");
  assert.match(notes, /Assembly floor: this server has no copy of the Assembly's floor transcripts or floor calendars/);
  assert.match(notes, /Assembly committee meetings: this server has no copy/);
  assert.match(notes, /Public hearings: this server has no copy of nyassembly\.gov's hearing calendar/);
  assert.match(notes, /Nothing found for this day in the sources this server has; the notes above name what it could not check\./);
  assert.doesNotMatch(notes, /in any source this server has/);
});

test("about_data never says a part the local copy lacks is downloaded when first asked", { skip }, async () => {
  const r = await callTool(null, "about_data", { topic: "all" });
  const all = text(r);
  assert.doesNotMatch(all, /downloads this data when first asked/);
  const sources = r.structuredContent.sources;
  for (const topic of ["districts", "lobbying", "assembly-site"]) {
    const s = sources.find((x) => x.topic === topic);
    assert.equal(s.as_of_status, "unavailable", topic);
    assert.match(s.as_of, /its local copy does not have this data .*never downloaded when asked/, topic);
  }
  assert.match(all, /How current on this server: not available on this server: its local copy does not have this data \(the district shapes/);
});
