// The bills now in a committee (list_bills with committee, #131) and a member's voting record
// (get_member_bills with role voter, #127). No network: a small local copy, and a pretend API.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
const tmp = mkdtempSync(join(tmpdir(), "nys-committee-votes-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
process.env.NYS_CORPUS_DB = join(tmp, "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
let Database = null;
try { ({ default: Database } = await import("better-sqlite3")); } catch { Database = null; }
const skip = Database ? false : "better-sqlite3 unavailable";

// These tests are about session 2025 while it was the current one: the clock is fixed there.
mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-30T12:00:00-05:00") });

const act = (date, chamber, text) => ({ date, chamber, text });
const bill = (print, status, committee, actions, more = {}) => ({
  basePrintNo: print, printNo: print, session: 2025, title: `Title of ${print}`, sponsor: { member: { shortName: "LIU" } }, billType: { chamber: print[0] === "A" ? "ASSEMBLY" : "SENATE" },
  status: { statusType: status, statusDesc: { IN_SENATE_COMM: "In Senate Committee", IN_ASSEMBLY_COMM: "In Assembly Committee", SENATE_FLOOR: "Senate Floor Calendar" }[status] ?? "Passed Assembly", actionDate: actions.at(-1).date, committeeName: committee },
  actions: { items: actions, size: actions.length }, ...more,
});
const BILLS = [
  bill("S1", "IN_SENATE_COMM", "Codes", [act("2025-01-10", "SENATE", "REFERRED TO CODES")]),
  // Amended in committee: still there.
  bill("S2", "IN_SENATE_COMM", "Codes", [act("2025-01-10", "SENATE", "REFERRED TO CODES"), act("2025-03-01", "SENATE", "AMEND AND RECOMMIT TO CODES")]),
  // Reported to the floor, then sent to Rules: only under Rules.
  bill("S3", "IN_SENATE_COMM", "Rules", [act("2025-01-10", "SENATE", "REFERRED TO CODES"), act("2025-02-01", "SENATE", "1ST REPORT CAL.12"), act("2025-06-13", "SENATE", "COMMITTED TO RULES")]),
  // On the floor calendar: in no committee.
  bill("S4", "SENATE_FLOOR", null, [act("2025-01-10", "SENATE", "REFERRED TO CODES"), act("2025-02-01", "SENATE", "1ST REPORT CAL.13")]),
  // The other house has a Codes committee too.
  bill("A5", "IN_ASSEMBLY_COMM", "Codes", [act("2025-01-10", "ASSEMBLY", "REFERRED TO CODES"), act("2026-05-05", "ASSEMBLY", "HELD FOR CONSIDERATION IN CODES")]),
  bill("S6", "IN_SENATE_COMM", "Codes", [act("2025-01-10", "SENATE", "REFERRED TO CODES"), act("2025-04-01", "SENATE", "DEFEATED IN CODES")], { substitutedBy: { basePrintNo: "A6", session: 2025 } }),
  bill("A7", "IN_ASSEMBLY_COMM", "Rules 77a", [act("2025-06-01", "ASSEMBLY", "REPORTED REFERRED TO RULES")]),
  bill("A10", "IN_ASSEMBLY_COMM", "Economic Development", [act("2025-01-10", "ASSEMBLY", "REFERRED TO ECONOMIC DEVELOPMENT")]),
  bill("A8", "PASSED_ASSEMBLY", null, [act("2025-05-01", "ASSEMBLY", "REPORTED"), act("2025-05-20", "ASSEMBLY", "PASSED ASSEMBLY")]),
  bill("A9", "PASSED_ASSEMBLY", null, [act("2025-05-01", "ASSEMBLY", "REPORTED"), act("2025-05-21", "ASSEMBLY", "PASSED ASSEMBLY")]),
];
if (Database) {
  const db = new Database(process.env.NYS_CORPUS_DB);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO sync_state VALUES ('fresh_at_bills', '2026-12-30T19:31:17-05:00');
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE committees (session_year INTEGER, chamber TEXT, name TEXT, raw_json TEXT, PRIMARY KEY (session_year, chamber, name));
    INSERT INTO committees VALUES (2025, 'SENATE', 'Women''s Issues', '{}');
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, detail_level TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE assembly_votes (session_year INTEGER, print_no TEXT, kind TEXT, seq INTEGER, committee TEXT, chair TEXT, vote_date TEXT, yeas INTEGER, nays INTEGER, action TEXT, label TEXT, read_at TEXT, source_url TEXT, record_hash TEXT, PRIMARY KEY (session_year, print_no, kind, seq));
    CREATE TABLE assembly_vote_members (session_year INTEGER, print_no TEXT, kind TEXT, seq INTEGER, position INTEGER, name TEXT, vote TEXT, remote INTEGER DEFAULT 0, member_id INTEGER, PRIMARY KEY (session_year, print_no, kind, seq, position));
    CREATE TABLE assembly_leadership (key TEXT, version INTEGER, removed INTEGER DEFAULT 0, title TEXT, name TEXT, observed_at TEXT);
    CREATE TABLE assembly_committees (key TEXT, version INTEGER, removed INTEGER DEFAULT 0, grp TEXT, name TEXT, observed_at TEXT);
    INSERT INTO assembly_committees VALUES ('a', 1, 0, 'Standing Committees', 'Economic Development, Job Creation, Commerce and Industry', '2026-12-13T22:27:35-05:00'), ('b', 1, 0, 'Standing Committees', 'Ethics and Guidance', '2026-12-13T22:27:35-05:00'), ('c', 1, 0, 'Standing Committees', 'Tourism, Parks, Arts and Sports Development', '2026-12-13T22:27:35-05:00'), ('d', 1, 0, 'Task Forces and Other Entities', 'Women''s Issues', '2026-12-13T22:27:35-05:00');
    INSERT INTO assembly_leadership VALUES ('majority|Speaker', 1, 0, 'Speaker', 'Carl E. Heastie, Jr.', '2026-12-13T22:27:35-05:00');
  `);
  const ins = db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, status_desc, committee, raw_json, detail_level) VALUES (2025, ?, ?, ?, ?, ?, ?, 'summary')");
  for (const b of BILLS) ins.run(b.printNo, b.basePrintNo, b.title, b.status.statusDesc, b.status.committeeName, JSON.stringify(b));
  const mem = db.prepare("INSERT INTO members VALUES (?, 2025, ?, ?, 1, ?, ?, 'full')");
  for (const [id, chamber, short, full] of [[1, "ASSEMBLY", "CARROLL R", "Robert Carroll"], [2, "ASSEMBLY", "CARROLL P", "Patrick Carroll"], [3, "ASSEMBLY", "HEASTIE", "Carl Heastie"], [4, "ASSEMBLY", "ZACCARO", "John Zaccaro"], [5, "ASSEMBLY", "SMITH R", "Rae Smith"], [6, "ASSEMBLY", "SMITH RA", "Ray Smith"], [9, "SENATE", "MYRIE", "Zellnor Myrie"]]) {
    mem.run(id, chamber, short, JSON.stringify({ memberId: id, chamber, shortName: short, fullName: full, sessionYear: 2025, districtCode: 1 }), full);
  }
  const vote = db.prepare("INSERT INTO assembly_votes (session_year, print_no, kind, seq, committee, vote_date, read_at, source_url, record_hash) VALUES (2025, ?, ?, 0, ?, ?, '2026-12-24T08:00:00Z', 'u', 'h')");
  const cast = db.prepare("INSERT INTO assembly_vote_members (session_year, print_no, kind, seq, position, name, vote, member_id) VALUES (2025, ?, ?, 0, ?, ?, ?, ?)");
  vote.run("A8", "floor", null, "2025-05-20");
  [["Carroll RC", "Yes", null], ["Carroll P", "No", 2], ["Mr. Speaker", "Yes", null], ["Zaccaro", "Yes", 4], ["Smith RA", "No", null]].forEach(([n, v, id], i) => cast.run("A8", "floor", i, n, v, id));
  vote.run("A8", "committee", "CODES", "2025-05-01");
  [["Carroll", "Aye", null], ["Heastie", "Excused", 3], ["Zaccaro", "Aye", 4]].forEach(([n, v, id], i) => cast.run("A8", "committee", i, n, v, id));
  vote.run("A5", "committee", "CODES", "2026-05-05");
  [["Carroll P", "Aye", 2], ["Zaccaro", "Nay", 4]].forEach(([n, v, id], i) => cast.run("A5", "committee", i, n, v, id));
  vote.run("A5", "floor", null, "2026-05-06");
  cast.run("A5", "floor", 0, "Zaccaro", "No", 4);
  db.close();
}
const { callTool } = await import("../dist/handlers.js");
const { timing } = await import("../dist/http.js");
const gap = timing.minGapMs;
beforeEach(() => { timing.minGapMs = 0; mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }); });
afterEach(() => { mock.restoreAll(); timing.minGapMs = gap; });
const run = async (tool, args, key = null) => {
  const r = await callTool(key, tool, { session_year: 2025, ...args });
  assert.notEqual(r.isError, true, r.content[0].text);
  return { p: JSON.parse(r.content[0].text), foot: r.content[1].text };
};
const refused = async (tool, args, key = null) => { const r = await callTool(key, tool, { session_year: 2025, ...args }); assert.equal(r.isError, true); return r.content[0].text; };

test("list_bills with a committee: only bills whose latest place is that committee, in that house, latest move first", { skip }, async () => {
  const { p, foot } = await run("list_bills", { committee: "codes", chamber: "senate" });
  assert.deepEqual(p.items.map((b) => b.printNo), ["S6", "S2", "S1"]);
  assert.deepEqual([p.committee, p.total, p.held_for_consideration, p.defeated_in_committee], ["Codes", 3, 0, 1]);
  assert.deepEqual(p.items[0].last_action, { date: "2025-04-01", text: "DEFEATED IN CODES" });
  assert.equal(p.items[0].substitutedBy, "A6");
  assert.match(p.betanyc.note, /amended in committee stays.*sent back is under the committee it was sent back to.*substitutedBy/);
  assert.match(foot, /As of 2026-12-30T19:31:17-05:00/);
  assert.match(foot, /picked out the bills now in one committee/);
  const asm = (await run("list_bills", { committee: "Codes", chamber: "assembly" })).p;
  assert.deepEqual([asm.items.map((b) => b.printNo), asm.held_for_consideration], [["A5"], 1]);
  assert.deepEqual((await run("list_bills", { committee: "Rules", chamber: "senate" })).p.items.map((b) => b.printNo), ["S3"]);
  // "Rules 77a" is how some records name Rules.
  assert.deepEqual((await run("list_bills", { committee: "Rules", chamber: "assembly" })).p.items.map((b) => b.printNo), ["A7"]);
});

test("list_bills with a committee: pages, an empty committee, a wrong name and a missing house", { skip }, async () => {
  const { p, foot } = await run("list_bills", { committee: "Codes", chamber: "senate", limit: 1, offset: 1 });
  assert.deepEqual(p.items.map((b) => b.printNo), ["S2"]);
  assert.match(foot, /Showing results 2–2 of 3\. For the next 1, call again with offset 2\./);
  assert.equal((await run("list_bills", { committee: "Women's Issues", chamber: "senate" })).p.total, 0);
  assert.match(await refused("list_bills", { committee: "Cookies", chamber: "senate" }), /no senate committee is named 'Cookies'.*Codes; Rules; Women's Issues/);
  assert.match(await refused("list_bills", { committee: "Codes" }), /committee and chamber go together/);
  assert.equal((await run("list_bills", {})).p.items.length, BILLS.length, "without them, every bill");
});

test("list_bills with a committee, a session the copy lacks: the live search, scoped by status and committee", { skip }, async () => {
  let asked;
  mock.method(globalThis, "fetch", async (u) => { asked ??= new URL(String(u)); return { ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "bill-info list", total: 7, result: { items: [{ result: BILLS[0], rank: 1 }], size: 1 } }) }; });
  const { p } = await run("list_bills", { committee: "Codes", chamber: "senate", session_year: 2023, limit: 1 }, "k");
  assert.equal(asked.pathname, "/api/3/bills/2023/search");
  assert.equal(asked.searchParams.get("term"), 'status.statusType:"IN_SENATE_COMM" AND status.committeeName.keyword:("Codes" OR "Codes")');
  // Hundreds of bills share a date: the print number settles the order, so pages never repeat or skip one.
  assert.equal(asked.searchParams.get("sort"), "status.actionDate:DESC,basePrintNo.keyword:ASC");
  assert.deepEqual([p.total, p.items[0].printNo], [7, "S1"]);
  assert.match(p.betanyc.note, /That Legislature is over/);
});

test("an Assemblymember's votes: coverage and unmatched names are said, and an odd spelling is matched only when it can be no one else", { skip }, async () => {
  const { p, foot } = await run("get_member_bills", { member_id: 1, chamber: "assembly", role: "voter" });
  assert.deepEqual(p.coverage, { floor: { bills: 2, with_votes: 1 }, committee: { bills: 4, with_votes: 2 } });
  assert.deepEqual(p.items.map((b) => [b.printNo, b.votes]), [["A8", [{ date: "2025-05-20", where: "floor", vote: "aye", code: "Yes" }]]]);
  assert.deepEqual(p.not_matched, [{ name: "Carroll", votes: 1 }], "the plain surname could be either Carroll");
  assert.match(p.betanyc.note, /^NOT COMPLETE: BetaNYC has the roll call of 1 of the 2 bills with an Assembly floor result/);
  assert.match(p.betanyc.note, /prints as Carroll RC are counted as this member's/);
  assert.match(foot, /Official record: nyassembly\.gov/);
  const other = (await run("get_member_bills", { member_id: 2, chamber: "assembly", role: "voter" })).p;
  assert.deepEqual(other.items.map((b) => b.printNo), ["A5", "A8"]);
  assert.deepEqual(other.bills_by_vote, { aye: 1, nay: 1, excused: 0, absent: 0 });
  assert.doesNotMatch(other.betanyc.note, /Carroll RC/);
  assert.deepEqual((await run("get_member_bills", { member_id: 2, chamber: "assembly", vote: "nay" })).p.items.map((b) => b.printNo), ["A8"]);
});

test("bills_by_vote counts a bill once under a vote, however the floor and the committee word it, and equals the filtered total", { skip }, async () => {
  const { bills_by_vote: by, total } = (await run("get_member_bills", { member_id: 4, chamber: "assembly", role: "voter" })).p;
  assert.deepEqual([by, total], [{ aye: 1, nay: 1, excused: 0, absent: 0 }, 2]); // A8: Yes and Aye; A5: No and Nay
  for (const vote of ["aye", "nay", "excused", "absent"]) assert.equal((await run("get_member_bills", { member_id: 4, chamber: "assembly", vote })).p.total, by[vote], vote);
});

test("the Speaker's floor votes, printed as Mr. Speaker, are named and not counted; no votes found is not \"did not vote\"", { skip }, async () => {
  const { p } = await run("get_member_bills", { member_id: 3, chamber: "assembly", role: "voter" });
  assert.deepEqual(p.not_matched, [{ name: "Mr. Speaker", votes: 1 }]);
  assert.match(p.betanyc.note, /prints the Speaker's floor votes as Mr\. Speaker/);
  assert.match((await run("get_member_bills", { member_id: 3, chamber: "assembly", vote: "nay" })).foot, /No results\. This does not mean the member did not vote: see coverage and not_matched/);
});

const roll = (voteType, voteDate, committee, votes) => ({ voteType, voteDate, ...(committee ? { committee: { name: committee } } : {}), memberVotes: { items: Object.fromEntries(Object.entries(votes).map(([c, ids]) => [c, { items: ids.map((memberId) => ({ memberId })), size: ids.length }])) } });
test("a senator's votes: found by the live search, read from each bill, and a bill that cannot be read is named", { skip }, async () => {
  const terms = [];
  mock.method(globalThis, "fetch", async (u) => {
    const url = new URL(String(u));
    const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "x", ...body }) });
    if (/search$/.test(url.pathname)) {
      terms.push(url.searchParams.get("term"));
      return ok({ total: url.searchParams.get("limit") === "1" ? 5 : 2, result: { items: [BILLS[0], BILLS[1]].map((result) => ({ result, rank: 1 })), size: 2 } });
    }
    if (/\/S1$/.test(url.pathname)) return ok({ result: { ...BILLS[0], votes: { items: [roll("FLOOR", "2025-05-01", null, { AYE: [8], NAY: [9] }), roll("COMMITTEE", "2025-02-01", "Codes", { AYEWR: [9], NAY: [8] })], size: 2 } } });
    return { ok: false, status: 404, headers: new Headers(), text: async () => "{}", json: async () => ({}) };
  });
  const { p, foot } = await run("get_member_bills", { member_id: 9, chamber: "senate", role: "voter" }, "k");
  assert.equal(terms[0], "(votes.items.memberVotes.items.\\*.items.memberId:9) AND billType.resolution:false");
  assert.deepEqual(p.items[0].votes, [{ date: "2025-02-01", where: "committee", committee: "Codes", vote: "aye", code: "AYEWR" }, { date: "2025-05-01", where: "floor", vote: "nay", code: "NAY" }]);
  assert.deepEqual(p.bills_by_vote, { aye: 5, nay: 5, excused: 5, absent: 5, abstained: 5 });
  assert.deepEqual(p.items[1].votes, []);
  assert.match(p.betanyc.note, /The votes on S2 \(HTTP 404\) could not be read just now/);
  assert.match(foot, /picked this member's votes out of each bill's roll calls/);
  terms.length = 0;
  await run("get_member_bills", { member_id: 9, chamber: "senate", vote: "aye" }, "k");
  assert.deepEqual(terms, ["(votes.items.memberVotes.items.AYE.items.memberId:9 OR votes.items.memberVotes.items.AYEWR.items.memberId:9) AND billType.resolution:false"]);
});

test("a senator's votes without a key: refused, never a partial record; and vote goes only with voter", { skip }, async () => {
  assert.match(await refused("get_member_bills", { member_id: 9, chamber: "senate", role: "voter" }), /needs an API key.*would be misleading/);
  assert.match(await refused("get_member_bills", { member_id: 9, chamber: "senate", role: "sponsor", vote: "nay" }), /vote goes with role 'voter'/);
});

// ── Review round 1 ────────────────────────────────────────────────────────────

test("a printed name that fits two members is given to neither (SMITH R and SMITH RA)", { skip }, async () => {
  for (const member_id of [5, 6]) {
    const { p } = await run("get_member_bills", { member_id, chamber: "assembly", role: "voter" });
    assert.deepEqual([p.total, p.not_matched], [0, [{ name: "Smith RA", votes: 1 }]], String(member_id));
    assert.doesNotMatch(p.betanyc.note, /counted as this member's/);
  }
});

const okBody = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "x", ...body }) });
const broken = { ok: false, status: 500, headers: new Headers(), text: async () => "{}", json: async () => ({}) };
/** A pretend API with one bill on the page; `count(term)` gives a count's total, or null for a failure. */
const votesApi = (rolls, count) => mock.method(globalThis, "fetch", async (u) => {
  const url = new URL(String(u));
  const term = url.searchParams.get("term") ?? "";
  if (!/search$/.test(url.pathname)) return okBody({ result: { ...BILLS[0], votes: { items: rolls, size: rolls.length } } });
  const total = /items\.\\\*\./.test(term) ? 1 : count(term);
  return total === null ? broken : okBody({ total, result: { items: [{ result: BILLS[0], rank: 1 }], size: 1 } });
});

test("abstained is its own vote, never absent; nyassembly.gov has none", { skip }, async () => {
  votesApi([roll("COMMITTEE", "2026-06-03", "Rules", { ABS: [8], ABD: [9] })], (t) => (/\.ABD\./.test(t) ? 1 : 0));
  const { p } = await run("get_member_bills", { member_id: 9, chamber: "senate", role: "voter" }, "k");
  assert.deepEqual(p.items[0].votes, [{ date: "2026-06-03", where: "committee", committee: "Rules", vote: "abstained", code: "ABD" }]);
  assert.deepEqual([p.bills_by_vote.absent, p.bills_by_vote.abstained], [0, 1]);
  assert.match(await refused("get_member_bills", { member_id: 2, chamber: "assembly", vote: "abstained" }), /no code for abstaining/);
});

test("a count that fails keeps the page that was read, and is never given as zero; a failed page is a plain error", { skip }, async () => {
  timing.sleep = async () => {};
  votesApi([roll("FLOOR", "2025-05-01", null, { NAY: [9] })], (t) => (/\.EXC\./.test(t) ? null : 3));
  const { p } = await run("get_member_bills", { member_id: 9, chamber: "senate", role: "voter" }, "k");
  assert.equal(p.items[0].votes[0].vote, "nay");
  assert.deepEqual(p.bills_by_vote, { aye: 3, nay: 3, absent: 3, abstained: 3 });
  assert.match(p.betanyc.note, /How many bills for excused could not be read just now.*that is not zero/);
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => broken);
  for (const [tool, args] of [["get_member_bills", { member_id: 9, chamber: "senate", role: "voter" }], ["get_member_bills", { member_id: 9, chamber: "senate", role: "cosponsor" }], ["list_bills", { committee: "Codes", chamber: "senate", session_year: 2023 }]]) {
    assert.match(await refused(tool, args, "k"), /had a problem on its side \(HTTP 500\)/, tool);
  }
});

test("committee names: the Assembly roster's longer name, a record's odd one, and a committee with no bills", { skip }, async () => {
  const of = async (committee) => { const { p } = await run("list_bills", { committee, chamber: "assembly" }); return [p.committee, p.total]; };
  assert.deepEqual(await of("Economic Development, Job Creation, Commerce and Industry"), ["Economic Development", 1]);
  assert.deepEqual(await of("Rules 9307c"), ["Rules", 1]);
  assert.deepEqual(await of("Ethics and Guidance"), ["Ethics and Guidance", 0]);
});

test("a committee the live search does not know by that exact name: the near names, not another committee's bills", { skip }, async () => {
  mock.method(globalThis, "fetch", async (u) => okBody(/keyword:/.test(new URL(String(u)).searchParams.get("term"))
    ? { total: 0, result: { items: [], size: 0 } }
    : { total: 1, result: { items: [{ result: { ...BILLS[0], status: { ...BILLS[0].status, committeeName: "Higher Education" } } }], size: 1 } }));
  assert.match(await refused("list_bills", { committee: "Educations", chamber: "senate", session_year: 2023 }, "k"), /named exactly 'Educations'\. Did you mean: Higher Education\?/);
});

test("coverage is counted again after a sync writes into the open copy", { skip }, async () => {
  const floor = async () => (await run("get_member_bills", { member_id: 2, chamber: "assembly", role: "voter" })).p.coverage.floor;
  assert.deepEqual(await floor(), { bills: 2, with_votes: 1 });
  const db = new Database(process.env.NYS_CORPUS_DB);
  db.prepare("INSERT INTO assembly_votes (session_year, print_no, kind, seq, vote_date, read_at, source_url, record_hash) VALUES (2025, 'A9', 'floor', 0, '2025-05-21', '2026-12-31T08:00:00Z', 'u', 'h')").run();
  db.close();
  assert.deepEqual(await floor(), { bills: 2, with_votes: 2 });
});

// ── Review round 1, the second reader ─────────────────────────────────────────

/** Another session's data in the same copy, put in for one test. */
const add = (fill) => { const db = new Database(process.env.NYS_CORPUS_DB); try { fill(db); } finally { db.close(); } };
const seat = (db, year, id, short, full) => db.prepare("INSERT INTO members VALUES (?, ?, 'ASSEMBLY', ?, 1, ?, ?, 'full')").run(id, year, short, JSON.stringify({ memberId: id, chamber: "ASSEMBLY", shortName: short, fullName: full, sessionYear: year, districtCode: 1, incumbent: false }), full);
const floorVote = (db, year, names) => {
  db.prepare("INSERT INTO assembly_votes (session_year, print_no, kind, seq, vote_date, read_at, source_url, record_hash) VALUES (?, 'A1', 'floor', 0, ?, ?, 'u', 'h')").run(year, `${year}-05-20`, `${year}-06-01T08:00:00Z`);
  names.forEach((n, i) => db.prepare("INSERT INTO assembly_vote_members (session_year, print_no, kind, seq, position, name, vote) VALUES (?, 'A1', 'floor', 0, ?, ?, 'Yes')").run(year, i, n));
};
const voter = async (year, member_id) => (await run("get_member_bills", { member_id, chamber: "assembly", role: "voter", session_year: year })).p;

test("held and defeated count a bill this committee stopped at any time this session, and the bill shows it", { skip }, async () => {
  add((db) => {
    const ins = db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, status_desc, committee, raw_json, detail_level) VALUES (2019, ?, ?, 't', 'In Assembly Committee', 'Women''s Issues', ?, 'summary')");
    const back = act("2020-01-08", "ASSEMBLY", "REFERRED TO WOMEN'S ISSUES");
    for (const [p, ...acts] of [
      ["A1", act("2019-05-05", "ASSEMBLY", "HELD FOR CONSIDERATION IN WOMEN'S ISSUES"), back], // held in year one, referred again in year two
      ["A2", act("2019-05-05", "ASSEMBLY", "DEFEATED IN WOMEN'S ISSUES"), back],
      ["A3", act("2019-05-05", "ASSEMBLY", "HELD FOR CONSIDERATION IN CODES"), back], // another committee held it
      ["A4", back],
    ]) ins.run(p, p, JSON.stringify({ ...bill(p, "IN_ASSEMBLY_COMM", "Women's Issues", acts), session: 2019 }));
  });
  const { p } = await run("list_bills", { committee: "Womens Issues", chamber: "assembly", session_year: 2019 });
  assert.deepEqual([p.total, p.held_for_consideration, p.defeated_in_committee], [4, 1, 1]);
  const row = (n) => p.items.find((b) => b.printNo === n);
  assert.deepEqual(row("A1").held_or_defeated, [{ date: "2019-05-05", text: "HELD FOR CONSIDERATION IN WOMEN'S ISSUES" }]);
  assert.equal(row("A1").last_action.text, "REFERRED TO WOMEN'S ISSUES");
  assert.deepEqual([row("A3").held_or_defeated, row("A4").held_or_defeated], [undefined, undefined]);
  assert.match(p.betanyc.note, /held_for_consideration and defeated_in_committee, when given, count those bills in the whole list/);
});

test("printed names: RIVERA J and RIVERA JD, a surname listed alone, and initials that fit no one are listed, never dropped", { skip }, async () => {
  add((db) => {
    for (const [id, short, full] of [[530, "RIVERA J", "Jose Rivera"], [1488, "RIVERA JD", "Jonathan Rivera"], [21, "SMITH", "John Smith"], [22, "GREEN", "Ann Green"], [23, "GREEN R", "Roy Green"], [24, "STONE", "Amy Stone"]]) seat(db, 2021, id, short, full);
    floorVote(db, 2021, ["Rivera JD", "Smith AB", "Green RA", "Stone AB"]);
  });
  const of = async (id) => { const p = await voter(2021, id); return [p.total, (p.not_matched ?? []).map((n) => n.name)]; };
  assert.deepEqual(await of(530), [0, ["Rivera JD"]]);
  assert.deepEqual(await of(1488), [0, ["Rivera JD"]]);
  assert.deepEqual(await of(21), [0, ["Smith AB"]], "John Smith is not surely Smith AB");
  assert.deepEqual(await of(22), [0, ["Green RA"]]);
  assert.deepEqual(await of(23), [0, ["Green RA"]], "GREEN, listed by surname alone, could be meant too");
  assert.deepEqual(await of(24), [1, []], "the only Stone, and the initial fits");
});

test("the Speaker: the leadership page as it was that session, the whole name, and not confirmed when it was not read then", { skip }, async () => {
  add((db) => {
    for (const year of [2023, 2027]) {
      seat(db, year, 3, "HEASTIE", "Carl Heastie"); seat(db, year, 31, "STONE A", "Amy Stone"); seat(db, year, 32, "STONE B", "Bea Stone");
      floorVote(db, year, ["Mr. Speaker"]);
    }
  });
  const speaker = async (year, id) => { const p = await voter(year, id); return [(p.not_matched ?? []).map((n) => n.name), /has not confirmed who was Speaker/.test(p.betanyc.note)]; };
  // Read in 2026 only: it says nothing of 2023 or 2027.
  for (const year of [2023, 2027]) for (const id of [3, 31]) assert.deepEqual(await speaker(year, id), [["Mr. Speaker"], true], `${year} ${id}`);
  // The new Legislature chooses another: the seat's newest version counts there, the old one still in 2025.
  add((db) => db.prepare("INSERT INTO assembly_leadership VALUES ('majority|Speaker', 2, 0, 'Speaker', 'Bea Stone', '2027-01-10T03:00:00-05:00')").run());
  assert.deepEqual(await speaker(2027, 32), [["Mr. Speaker"], false]);
  assert.deepEqual(await speaker(2027, 31), [[], false], "the same surname is not the same person");
  assert.deepEqual(await speaker(2027, 3), [[], false]);
  assert.deepEqual((await voter(2025, 3)).not_matched, [{ name: "Mr. Speaker", votes: 1 }]);
  // The seat then stands empty: the version before it is not used.
  add((db) => db.prepare("INSERT INTO assembly_leadership VALUES ('majority|Speaker', 3, 1, 'Speaker', 'Bea Stone', '2027-03-10T03:00:00-05:00')").run());
  assert.deepEqual(await speaker(2027, 32), [["Mr. Speaker"], true]);
});

test("a committee's name as people write it, in the live search too", { skip }, async () => {
  const terms = [];
  const row = (committeeName) => ({ result: { ...BILLS[5], status: { ...BILLS[5].status, committeeName } } });
  mock.method(globalThis, "fetch", async (u) => {
    const q = new URL(String(u)).searchParams;
    terms.push([q.get("term").replace(/^.* AND status\./, ""), q.get("sort")]);
    if (!/keyword:/.test(q.get("term"))) return okBody({ total: 2, result: { items: [row("Women's Issues"), row("Other Issues")], size: 2 } });
    const hit = /"(Codes|Ways And Means|Women's Issues)"/.exec(q.get("term"));
    return okBody({ total: hit ? 1 : 0, result: { items: hit ? [row(hit[1])] : [], size: hit ? 1 : 0 } });
  });
  const of = async (committee) => (await run("list_bills", { committee, chamber: "senate", session_year: 2023 }, "k")).p;
  const codes = await of("Committee on Codes");
  assert.equal(codes.committee, "Codes");
  assert.deepEqual(codes.items[0].held_or_defeated, [{ date: "2025-04-01", text: "DEFEATED IN CODES" }]);
  assert.equal((await of("Ways & Means")).committee, "Ways And Means");
  terms.length = 0;
  const women = await of("Womens Issues");
  assert.deepEqual([women.committee, women.total], ["Women's Issues", 1]);
  assert.deepEqual(terms[1], ["committeeName:(womens issues)", null], "closest name first, not latest move first");
});

test("a member who left is said to have left, in the voting record too; and the committee error does not say they all have bills", { skip }, async () => {
  add((db) => { seat(db, 2025, 40, "GONE", "Pat Gone"); });
  assert.match((await voter(2025, 40)).betanyc.note, /no longer serving; the votes they cast this session are still listed/);
  assert.match(await refused("list_bills", { committee: "Cookies", chamber: "senate" }), /no senate committee is named 'Cookies' in session 2025\. The senate's committees: /);
});

// ── Review round 2 ────────────────────────────────────────────────────────────

test("initials that conflict are listed, never counted: Rivera JA is not RIVERA JD", { skip }, async () => {
  add((db) => { seat(db, 2017, 1488, "RIVERA JD", "Jonathan Rivera"); floorVote(db, 2017, ["Rivera JA"]); });
  const p = await voter(2017, 1488);
  assert.deepEqual([p.total, p.not_matched], [0, [{ name: "Rivera JA", votes: 1 }]]);
});

test("today's Assembly committees are not used for an older session: its own names are given, not 0 bills", { skip }, async () => {
  const committee = "Tourism, Parks, Arts and Sports Development";
  add((db) => db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, status_desc, committee, raw_json, detail_level) VALUES (2009, 'A1', 'A1', 't', 'In Assembly Committee', 'Tourism, Arts And Sports Development', ?, 'summary')")
    .run(JSON.stringify(bill("A1", "IN_ASSEMBLY_COMM", "Tourism, Arts And Sports Development", [act("2009-01-10", "ASSEMBLY", "REFERRED TO TOURISM, ARTS AND SPORTS DEVELOPMENT")]))));
  assert.match(await refused("list_bills", { committee, chamber: "assembly", session_year: 2009 }), /no bill of session 2009 is in an assembly committee named 'Tourism, Parks.*'\. The assembly committees this copy knows of in that session: Tourism, Arts And Sports Development\./);
  assert.equal((await run("list_bills", { committee, chamber: "assembly" })).p.total, 0, "the session it was read in");
});

// ── Review round 2, the second reader ─────────────────────────────────────────

test("an Assembly task force is not a committee that bills go to: an error, with every standing committee named", { skip }, async () => {
  const said = await refused("list_bills", { committee: "Women's Issues", chamber: "assembly" });
  assert.match(said, /no bill of session 2025 is in an assembly committee named 'Women's Issues'/);
  // Ethics and Guidance has no bills; Economic Development is given once, as the bills write it.
  assert.match(said, /knows of in that session: Codes; Economic Development; Ethics and Guidance; Tourism, Parks, Arts and Sports Development\.$/);
  // With no bills, by the name on the Assembly's list.
  add((db) => db.exec("UPDATE bills SET committee = 'Codes' WHERE print_no = 'A10'"));
  try {
    assert.match(await refused("list_bills", { committee: "Women's Issues", chamber: "assembly" }), /session: Codes; Economic Development, Job Creation, Commerce and Industry; Ethics and Guidance; /);
  } finally {
    add((db) => db.exec("UPDATE bills SET committee = 'Economic Development' WHERE print_no = 'A10'"));
  }
});

test("the live search is never sent an empty name, or NOT and AND as commands", { skip }, async () => {
  const terms = [];
  mock.method(globalThis, "fetch", async (u) => { terms.push(new URL(String(u)).searchParams.get("term")); return okBody({ total: 0, result: { items: [], size: 0 } }); });
  const ask = (committee) => refused("list_bills", { committee, chamber: "senate", session_year: 2023 }, "k");
  assert.match(await ask("---"), /named exactly '---'\. Check the name/);
  for (const empty of ["&", "Committee on &", "&'"]) await ask(empty);
  assert.equal(terms.length, 0);
  await ask("NOT Codes AND");
  assert.match(terms.at(-1), /committeeName:\(not codes and\)$/);
});

test("a committee's name with its house before it", { skip }, async () => {
  for (const [committee, chamber] of [["Senate Committee on Codes", "senate"], ["Senate Standing Committee on Codes", "senate"], ["Assembly Committee on Codes", "assembly"]]) {
    assert.equal((await run("list_bills", { committee, chamber })).p.committee, "Codes", committee);
  }
  let term;
  mock.method(globalThis, "fetch", async (u) => { term ??= new URL(String(u)).searchParams.get("term"); return okBody({ total: 1, result: { items: [{ result: BILLS[0] }], size: 1 } }); });
  assert.equal((await run("list_bills", { committee: "Senate Committee on Codes", chamber: "senate", session_year: 2023 }, "k")).p.committee, "Codes");
  assert.match(term, /keyword:\("Codes" OR "Codes"\)/);
});
