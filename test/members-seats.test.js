// Members from the local copy (#81, #82, #74, #93): each session's own district, who held a seat,
// former members flagged, hints that point forward, and the January 2027 rollover. The copy is
// built offline by scripts/lib/members.js from recorded full member lists (test/fixtures/live/,
// recorded 2026-12-13), as `fetch-data.js --types=members` would on 2026-12-13. The clock is fixed.

import { test, afterEach, mock } from "node:test";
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
const skip = Database ? false : "better-sqlite3 unavailable";

const tmp = mkdtempSync(join(tmpdir(), "nys-members-seats-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const DB = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = DB;

const DEC_2026 = new Date("2026-12-13T12:00:00-05:00");
const JAN_2027 = new Date("2027-01-05T12:00:00-05:00");
const FETCHED = "2026-12-13T00:42:09-05:00";

if (Database) {
  const { writeMemberRecords } = await import("../scripts/lib/members.js");
  const c = new Database(DB);
  c.exec(`CREATE TABLE members (member_id INTEGER NOT NULL, session_year INTEGER NOT NULL, chamber TEXT NOT NULL,
    short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);`);
  for (const [name, chamber] of [["members-2025-assembly-full-all", "assembly"], ["members-2025-senate-full-all", "senate"],
    ["members-2027-assembly-full-all", "assembly"], ["members-2027-senate-full-all", "senate"]]) {
    writeMemberRecords(c, fixture(name).body.result.items, { chamber, fetchedAt: FETCHED, currentSession: 2025 });
  }
  c.prepare("INSERT INTO sync_state VALUES ('fetched_at_members', ?)").run(FETCHED);
  c.close();
}

const { callTool } = await import("../dist/handlers.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
// Every row of a list, page by page: a list over the answer budget gives the rows that fit (#76).
async function allRows(args) {
  const items = [];
  for (let guard = 0; guard < 20; guard++) {
    const r = await callTool(null, "list_members", { ...args, offset: items.length });
    // Past the last row the answer is a plain "no results" message, not JSON.
    if (r.isError || !text(r).startsWith("{")) return { items };
    const p = payload(r);
    if (!p.items?.length) return { items };
    items.push(...p.items);
  }
  throw new Error("list_members paging did not end");
}
const at = (now) => mock.timers.enable({ apis: ["Date"], now });
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test("Pretlow in 2009: district 87, his 2009 entry, not his latest record", { skip }, async () => {
  at(DEC_2026);
  const m = payload(await callTool(null, "get_member", { member_id: 539, chamber: "assembly", session_year: 2009 }));
  assert.equal(m.sessionYear, 2009);
  assert.equal(m.districtCode, 87);
  assert.equal("incumbent" in m, false);
  const seat = payload(await callTool(null, "list_members", { chamber: "assembly", session_year: 2009, district: 87 }));
  assert.deepEqual(seat.items.map((i) => i.shortName), ["PRETLOW"]);
});

test("who held AD-101 in 2019: Brian Miller (AD-122 from 2023)", { skip }, async () => {
  at(DEC_2026);
  const seat = payload(await callTool(null, "list_members", { chamber: "assembly", session_year: 2019, district: 101 }));
  assert.deepEqual(seat.items.map((i) => [i.fullName, i.districtCode]), [["Brian D. Miller", 101]]);
  const now = payload(await callTool(null, "list_members", { chamber: "assembly", session_year: 2025, district: 122 }));
  assert.deepEqual(now.items.map((i) => i.memberId), [1125]);
});

test("AD-36 in 2025: Mamdani then Moreno, with the mid-session note and where the dates are", { skip }, async () => {
  at(DEC_2026);
  const r = await callTool(null, "list_members", { chamber: "assembly", session_year: 2025, district: 36 });
  const p = payload(r);
  assert.deepEqual(p.items.map((i) => [i.shortName, i.incumbent]), [["MAMDANI", false], ["MORENO", true]]);
  assert.equal(p.items[0].betanyc.left_observed_at, FETCHED);
  assert.match(p.betanyc.note, /2 members held AD-36 in the 2025 session: the seat changed hands mid-session/);
  assert.match(p.betanyc.note, /exact dates are on nyassembly\.gov, not in the API/);
  assert.match(p.betanyc.note, /BetaNYC's observation, not an official end date/);
});

test("SD-12 in 2025: Gianaris (former) then Kawas; the note names nysenate.gov", { skip }, async () => {
  at(DEC_2026);
  const p = payload(await callTool(null, "list_members", { chamber: "senate", district: 12 }));
  assert.deepEqual(p.items.map((i) => [i.shortName, i.incumbent]), [["GIANARIS", false], ["KAWAS", true]]);
  assert.match(p.betanyc.note, /SD-12 .* on nysenate\.gov/);
});

test("AD-90, current session: Sayegh flagged former, and the hint points forward to 2027 (Jereis)", { skip }, async () => {
  at(DEC_2026);
  const p = payload(await callTool(null, "list_members", { chamber: "assembly", district: 90 }));
  assert.deepEqual(p.items.map((i) => [i.shortName, i.incumbent]), [["SAYEGH", false]]);
  assert.match(p.betanyc.note, /JEREIS \(memberId 1579\) for this seat under session 2027: ask with session_year 2027/);
  const later = payload(await callTool(null, "list_members", { chamber: "assembly", session_year: 2027, district: 90 }));
  assert.deepEqual(later.items.map((i) => [i.shortName, i.incumbent]), [["JEREIS", true]]);
});

test("Assembly 2025 now: 153 rows, 150 seats, 149 serving, the 4 former members flagged", { skip }, async () => {
  at(DEC_2026);
  const p = payload(await callTool(null, "list_members", { chamber: "assembly", limit: 200 }));
  assert.ok(p.items.length < 153, "153 summaries are over the answer budget, so the first page is cut");
  p.items = (await allRows({ chamber: "assembly", limit: 200 })).items;
  assert.equal(p.items.length, 153);
  assert.equal(new Set(p.items.map((i) => i.districtCode)).size, 150);
  assert.equal(p.items.filter((i) => i.incumbent === true).length, 149);
  assert.deepEqual(p.items.filter((i) => i.incumbent === false).map((i) => i.shortName).sort(), ["EPSTEIN", "JONES", "MAMDANI", "SAYEGH"]);
  assert.match(p.betanyc.note, /incumbent: false marks a member who no longer serves/);
  // Rows stay summaries: no contact details, no session map.
  assert.equal(p.items[0].person, undefined);
  assert.equal(p.items[0].sessionShortNameMap, undefined);
  assert.ok(Array.isArray(p.items[0].sessionYearsServed));
});

test("search_members shows the incumbent flag from the copy (Sayegh: false)", { skip }, async () => {
  at(DEC_2026);
  const p = payload(await callTool(null, "search_members", { term: "Sayegh", chamber: "assembly" }));
  assert.deepEqual(p.items.map((i) => [i.fullName, i.incumbent]), [["Nader Sayegh", false]]);
});

test("search_members and get_member point forward when only a later session has the member", { skip }, async () => {
  at(DEC_2026);
  const s = text(await callTool(null, "search_members", { term: "Jereis" }));
  assert.match(s, /current session, 2025\. The name is in session 2027: ask with session_year 2027\./);
  assert.doesNotMatch(s, /such as 2023/);
  const g = text(await callTool(null, "get_member", { member_id: 1579, chamber: "assembly" }));
  assert.match(g, /The local copy has this member for session 2027: ask with session_year 2027\./);
});

test("January 2027 with no 2027 roster yet: a sensible hint, and 2025 kept as history", { skip }, async () => {
  at(JAN_2027);
  // The copy has only the two 2027 members the API had in December; Senate has Kawas only.
  const cur = payload(await callTool(null, "list_members", { chamber: "senate" }));
  assert.deepEqual(cur.items.map((i) => [i.shortName, i.sessionYear, i.incumbent]), [["KAWAS", 2027, true]]);
  const old = await allRows({ chamber: "assembly", session_year: 2025, limit: 200 });
  assert.equal(old.items.length, 153);
  assert.equal(old.items.some((i) => "incumbent" in i), false, "a past session's rows make no claim about who serves now");
  const seat = payload(await callTool(null, "list_members", { chamber: "assembly", session_year: 2025, district: 36 }));
  assert.deepEqual(seat.items.map((i) => i.shortName), ["MAMDANI", "MORENO"]);
  assert.match(seat.betanyc.note, /mid-session/);
  // A district the copy has no 2027 row for: the hint names the session asked and the one before.
  const none = text(await callTool(null, "list_members", { chamber: "assembly", district: 36 }));
  // Before Jan 6 the hint also says the session has not started yet (#177 review).
  assert.match(none, /No session_year was given, so this asked the current session, 2027\. The 2027-2028 Legislature first meets on 2027-01-06: its session has not started yet\. Try another year, such as 2025\./);
});

test("live get_member: a 2027 record for a 2025 question says so and points forward", { skip }, async () => {
  at(DEC_2026);
  serveFixtures(() => "member-2025-1579");
  const r = await callTool("test-key", "get_member", { member_id: 1579, chamber: "assembly", session_year: 2025 });
  const m = payload(r);
  assert.equal(m.sessionYear, 2027);
  assert.match(m.betanyc.note, /This is the member's session 2027 record, not session 2025's: the API has no 2025 entry for this member\. Ask with session_year 2027/);
});
