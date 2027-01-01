// Bench loop 2 (2026-12-23): what the testers found when they retried loop 1, checked against the code.
//
// - get_calendar and get_agenda: each list's `rest` continuation left out the record's own
//   identity (year with calendar_no or agenda_no), which the tools require, so a client following
//   it as printed was refused.
// - get_agenda with no committee (agenda 3 of 2025: 12 committees, with votes and attendance) did
//   not fit even with one bill per list, so the size backstop cut it again: it replaced
//   betanyc.cut with its own note (wrong count kept, "6" for lists of 1), cut betanyc.cut.lists
//   and hid half the committees. Now the agenda drops to an outline that fits (every committee,
//   each list named with the call for it), and a second cut never rewrites the first.
// - list_members promised sessions served and incumbent but left both out of an older summary row
//   without a word. Now sessionYearsServed is filled from the local copy (as get_member_profile
//   does) and named in betanyc.filled, and a missing incumbent flag is said, never guessed.
//
// Hermetic: recorded API answers (test/fixtures/live) with fetch mocked, and a constructed corpus.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: cannot build a fixture corpus";

// These tests are about session 2025 while it was the current one: the clock is fixed there.
mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-30T12:00:00-05:00") });

const tmp = mkdtempSync(join(tmpdir(), "nys-bench-loop2-"));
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
  const m = db.prepare("INSERT INTO members VALUES (?, ?, 'SENATE', ?, ?, ?, ?)");
  // Constructed: an older summary row for each session the copy holds, as the testers saw for 1226.
  for (const y of [2019, 2021, 2023, 2025]) {
    m.run(1226, y, "RAMOS", 13, JSON.stringify({ sessionMemberId: 2000 + y, shortName: "RAMOS", sessionYear: y, districtCode: 13, alternate: false, memberId: 1226 }), "Jessica Ramos");
  }
  // Constructed: a full row, whose own fields win.
  m.run(384, 2025, "ADDABBO", 15, JSON.stringify({ memberId: 384, chamber: "SENATE", incumbent: true, fullName: "Joseph P. Addabbo Jr.", shortName: "ADDABBO", sessionYear: 2025, districtCode: 15,
    service: { sessionYearsServed: [2023, 2025] }, person: { fullName: "Joseph P. Addabbo Jr." } }), "Joseph P. Addabbo Jr.");
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const limits = await import("../dist/limits.js");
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

function serveBody(body) {
  mock.method(globalThis, "fetch", async () => {
    const t = JSON.stringify(body);
    return { ok: true, status: 200, headers: new Headers(), json: async () => JSON.parse(t), text: async () => t };
  });
}

// ── The rest calls work as printed ───────────────────────────────────────────────

function bigCalendar() {
  const env = clone(fixture("calendar-2025-6").body);
  const sec = env.result.floorCalendar.entriesBySection.items.THIRD_READING;
  const seed = sec.items;
  sec.items = Array.from({ length: 177 }, (_, i) => ({ ...clone(seed[i % seed.length]), billCalNo: i + 1 }));
  sec.size = 177;
  return env;
}

test("get_calendar: every rest names the calendar (year, calendar_no), and following it as printed works", async () => {
  serveBody(bigCalendar());
  const r = await callTool(KEY, "get_calendar", { year: 2025, calendar_no: 10 });
  const c = json(r);
  assert.ok(c.betanyc.cut.lists.length > 0);
  for (const l of c.betanyc.cut.lists) {
    assert.equal(l.rest.arguments.year, 2025, l.list);
    assert.equal(l.rest.arguments.calendar_no, 10, l.list);
  }
  const third = c.betanyc.cut.lists.find((l) => l.list === "floor calendar, THIRD_READING");
  const next = await callTool(KEY, third.rest.tool, third.rest.arguments);
  assert.notEqual(next.isError, true, text(next));
  assert.equal(json(next).floorCalendar.entriesBySection.items.THIRD_READING.items[0].billCalNo, third.shown + 1);
});

const AGENDA = fixture("agenda-2025-1").body;

test("get_agenda: every rest names the agenda (year, agenda_no), and following it as printed works", async () => {
  serveBody(AGENDA);
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 1 });
  const [list] = json(r).betanyc.cut.lists;
  assert.deepEqual(list.rest, { tool: "get_agenda", arguments: { year: 2025, agenda_no: 1, committee: "Rules", offset: list.shown } });
  const next = await callTool(KEY, list.rest.tool, list.rest.arguments);
  assert.notEqual(next.isError, true, text(next));
  assert.equal(json(next).committeeAgendas.items[0].addenda.items[0].bills.items.length, 30 - list.shown);
});

// ── A big agenda with no committee is cut once, and says so rightly ─────────────

const NAMES = ["Rules", "Judiciary", "Codes", "Finance", "Health", "Education", "Housing", "Labor", "Transportation", "Insurance", "Environmental Conservation", "Banks"];

/** Like agenda 3 of 2025: 12 committees, each with bills, a roll call of 21 and a vote on each bill. */
function twelveCommittees(nBills = 8) {
  const env = clone(AGENDA);
  const ca = env.result.committeeAgendas.items[0];
  const seedBills = ca.addenda.items[0].bills.items;
  const roll = ca.addenda.items[0].voteInfo.attendanceList.items;
  env.result.committeeAgendas.items = NAMES.map((name, ci) => {
    const c = clone(ca);
    c.committeeId.name = name;
    const ad = c.addenda.items[0];
    ad.committeeId.name = name;
    ad.bills.items = Array.from({ length: nBills }, (_, i) => {
      const b = clone(seedBills[(ci * nBills + i) % seedBills.length]);
      b.billId.basePrintNo = b.billInfo.basePrintNo = `S${ci}${String(i).padStart(3, "0")}`;
      return b;
    });
    ad.bills.size = nBills;
    ad.voteInfo.votesList = {
      items: ad.bills.items.map((b) => ({
        bill: b.billId, action: "REPORTED", referCommittee: null, withAmendment: false,
        vote: { voteType: "COMMITTEE", committee: c.committeeId, voteDate: "2025-01-14",
          memberVotes: { items: { AYE: { items: roll.map((x) => x.member), size: roll.length } }, size: 1 } },
      })),
      size: nBills,
    };
    return c;
  });
  env.result.committeeAgendas.size = NAMES.length;
  return env;
}

test("get_agenda: a 12-committee agenda that will not fit with one bill per list is cut once, to an outline naming every committee", async () => {
  serveBody(twelveCommittees());
  const r = await callTool(KEY, "get_agenda", { year: 2025, agenda_no: 3 });
  assert.notEqual(r.isError, true, text(r));
  assert.ok(bytes(r) <= ANSWER_BUDGET, `${bytes(r)} bytes`);
  const a = json(r);
  const cut = a.betanyc.cut;
  assert.doesNotMatch(cut.note, /This answer was [\d,]+ bytes/, "the backstop did not cut it a second time");
  assert.ok(!cut.lists.some((l) => String(l.path ?? l.list).startsWith("betanyc")), "the cut note itself was not cut");
  assert.deepEqual(cut.committees, NAMES, "every committee is named");
  assert.deepEqual(a.committeeAgendas.items.map((c) => c.committeeId.name), NAMES, "every committee is still listed");
  // Every count in the note is what the answer holds.
  for (const ca of a.committeeAgendas.items) {
    const ad = ca.addenda.items[0];
    const name = ca.committeeId.name;
    const listed = (suffix) => cut.lists.find((l) => l.list === `${name}${ad.addendumId ? `, addendum ${ad.addendumId}` : ""}: ${suffix}`);
    const bills = listed("bills");
    assert.ok(bills, `${name}'s bills are named`);
    assert.equal(bills.shown, ad.bills.items.length);
    assert.equal(bills.total, 8);
    assert.deepEqual(bills.rest.arguments, { year: 2025, agenda_no: 3, committee: name, offset: bills.shown });
    const votes = listed("votes");
    assert.equal(votes.shown, ad.voteInfo.votesList.items.length);
    assert.equal(votes.total, 8);
  }
  assert.match(cut.note, /call get_agenda with the arguments its rest gives/);
  // The rest of one committee is one call away, as printed.
  const one = cut.lists.find((l) => l.list.startsWith("Housing"));
  const next = await callTool(KEY, one.rest.tool, one.rest.arguments);
  assert.notEqual(next.isError, true, text(next));
  assert.ok(bytes(next) <= ANSWER_BUDGET);
  assert.deepEqual(json(next).committeeAgendas.items.map((c) => c.committeeId.name), ["Housing"]);
});

test("capAnswer never rewrites a cut note the tool already wrote: it is kept whole, and the second cut is said", () => {
  const first = { note: "First cut.", lists: Array.from({ length: 30 }, (_, i) => ({ list: `L${i}`, shown: 1, total: 9 })) };
  const items = Array.from({ length: 400 }, (_, i) => ({ id: i, title: `Item ${i} `.repeat(10) }));
  const body = JSON.stringify({ items, betanyc: { cut: first } });
  const r = limits.capAnswer("get_agenda", { content: [{ type: "text", text: body }, { type: "text", text: "Source line" }] });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  const out = json(r);
  assert.deepEqual(out.betanyc.cut.earlier, first, "the tool's own cut note, whole");
  assert.ok(!out.betanyc.cut.lists.some((l) => l.path.startsWith("betanyc")));
  assert.ok(out.betanyc.cut.lists.some((l) => l.path === "items"));
});

// ── list_members: sessions served and incumbent ─────────────────────────────────

test("list_members fills sessionYearsServed from the local copy for a summary row, and says incumbent is not in it", { skip }, async () => {
  const r = await callTool(null, "list_members", { chamber: "senate", session_year: 2025 });
  const body = json(r);
  const ramos = body.items.find((m) => m.memberId === 1226);
  assert.deepEqual(ramos.sessionYearsServed, [2019, 2021, 2023, 2025]);
  assert.ok(ramos.betanyc.filled.includes("sessionYearsServed"));
  assert.equal(ramos.incumbent, undefined, "never guessed");
  assert.match(ramos.betanyc.left_out, /incumbent/);
  assert.match(body.betanyc.note, /sessionYearsServed.*local copy holds/);
  assert.match(body.betanyc.note, /incumbent/);
  const addabbo = body.items.find((m) => m.memberId === 384);
  assert.deepEqual(addabbo.sessionYearsServed, [2023, 2025], "the Senate's own field wins");
  assert.equal(addabbo.incumbent, true);
  assert.equal(addabbo.betanyc, undefined);
});

test("list_members with district says the same", { skip }, async () => {
  const r = await callTool(null, "list_members", { chamber: "senate", district: 13, session_year: 2025 });
  const body = json(r);
  const [ramos] = body.items;
  assert.deepEqual(ramos.sessionYearsServed, [2019, 2021, 2023, 2025]);
  assert.match(ramos.betanyc.left_out, /incumbent/);
  assert.match(body.betanyc.note, /incumbent/);
});

test("a list of full rows says nothing new", { skip }, async () => {
  const r = await callTool(null, "list_members", { chamber: "senate", district: 15, session_year: 2025 });
  const body = json(r);
  assert.equal(body.items[0].betanyc, undefined);
  assert.equal(body.betanyc, undefined);
});
