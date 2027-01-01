// get_member_bills (#124). Live answers are recorded Open Legislation replies (read 2026-12-13):
// bills-search-sponsor-384-2025-nores (139 bills), -page2, -past-end, bills-search-cosponsor-384-2025
// (497), bills-search-multisponsor-625-2025 (3), member-2025-384 and member-2025-999999 (404).
// The local copy below is constructed: two members (one marked as having left) and three bill rows
// in the shape the copy stores (raw_json with sponsor.member.memberId).
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-member-bills-"));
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

// These tests are about session 2025 while it was the current one: the clock is fixed there.
mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-30T12:00:00-05:00") });

const member = (id, chamber, short, full, district, incumbent) => ({
  memberId: id, chamber, incumbent, fullName: full, shortName: short, sessionYear: 2025, districtCode: district,
  sessionShortNameMap: { 2025: [{ shortName: short, sessionYear: 2025, districtCode: district, memberId: id }] },
});
const bill = (printNo, sponsorId, resolution = false) => ({
  basePrintNo: printNo, session: 2025, printNo, title: `Title of ${printNo}`,
  billType: { chamber: printNo[0] === "A" ? "ASSEMBLY" : "SENATE", resolution },
  sponsor: { member: { memberId: sponsorId } },
  status: { statusDesc: "In Senate Committee", actionDate: "2025-01-08", committeeName: "Finance" }, signed: false, vetoed: false,
});

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    INSERT INTO sync_state VALUES ('fresh_at_bills', '2026-12-13T04:28:10-05:00');
  `);
  const m = db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json, full_name) VALUES (?, 2025, ?, ?, ?, ?, ?)");
  m.run(401, "SENATE", "KRUEGER", 28, JSON.stringify(member(401, "SENATE", "KRUEGER", "Liz Krueger", 28, false)), "Liz Krueger");
  m.run(625, "ASSEMBLY", "BARRETT", 106, JSON.stringify(member(625, "ASSEMBLY", "BARRETT", "Didi Barrett", 106, true)), "Didi Barrett");
  const b = db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, detail_level) VALUES (2025, ?, ?, ?, 'summary')");
  for (const [p, r] of [["S1010", false], ["S202", false], ["J5", true]]) b.run(p, p, JSON.stringify(bill(p, 401, r)));
  b.run("S77", "S77", JSON.stringify(bill("S77", 9)));
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const mb = await import("../dist/memberBills.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

const route = (u) => {
  const p = u.pathname.replace(/^\/api\/3/, "");
  if (p === "/members/2025/384") return "member-2025-384";
  if (p === "/members/2025/999999") return "member-2025-999999";
  if (p !== "/bills/2025/search") return null;
  const term = u.searchParams.get("term");
  const off = u.searchParams.get("offset");
  if (term === "sponsor.member.memberId:384 AND billType.resolution:false") {
    return off === "1" ? "bills-search-sponsor-384-2025-nores" : off === "4" ? "bills-search-sponsor-384-2025-page2" : "bills-search-sponsor-384-2025-past-end";
  }
  if (term === "\\*.coSponsors.items.memberId:384 AND billType.resolution:false") return "bills-search-cosponsor-384-2025";
  if (term === "\\*.multiSponsors.items.memberId:625 AND billType.resolution:false") return "bills-search-multisponsor-625-2025";
  return null;
};

test("the search term for each role, with and without resolutions", () => {
  assert.equal(mb.memberBillsTerm(384, "sponsor", false), "sponsor.member.memberId:384 AND billType.resolution:false");
  assert.equal(mb.memberBillsTerm(384, "cosponsor", true), "\\*.coSponsors.items.memberId:384");
  assert.equal(mb.memberBillsTerm(625, "multisponsor", false), "\\*.multiSponsors.items.memberId:625 AND billType.resolution:false");
});

test("prime sponsor from the local copy, keyless: by print number, resolutions left out, a member who left is said so", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "get_member_bills", { member_id: 401, chamber: "senate", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.length, 0);
  const p = payload(r);
  assert.deepEqual(p.member, { memberId: 401, fullName: "Liz Krueger", shortName: "KRUEGER", chamber: "senate", district: 28, incumbent: false });
  assert.deepEqual(p.items.map((i) => i.printNo), ["S202", "S1010"], "S202 before S1010: by number, not as text");
  assert.equal(p.total, 2);
  assert.equal(p.items[0].role, "sponsor");
  assert.equal(p.items[0].url, "https://www.nysenate.gov/legislation/bills/2025/S202");
  assert.equal(p.items[0].committee, "Finance");
  assert.match(p.betanyc.note, /no longer serving/);
  assert.match(p.betanyc.note, /Resolutions are left out/);
  assert.match(footer(r), /local copy's own \(by print number\)/);
  const all = payload(await callTool(null, "get_member_bills", { member_id: 401, chamber: "senate", session_year: 2025, include_resolutions: true }));
  assert.deepEqual(all.items.map((i) => i.printNo), ["J5", "S202", "S1010"]);
});

test("a member with no bills in the copy: an empty list, keyless", { skip }, async () => {
  serveFixtures(route);
  const r = await callTool(null, "get_member_bills", { member_id: 625, chamber: "assembly", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.deepEqual(payload(r).items, []);
  assert.match(footer(r), /No results/);
});

test("prime sponsor, live, for a member not in the copy: the member checked, then the search; paging by offset", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "get_member_bills", { member_id: 384, chamber: "senate", session_year: 2025, limit: 3 });
  assert.equal(r.isError, undefined, text(r));
  assert.deepEqual(urls.map((u) => u.pathname), ["/api/3/members/2025/384", "/api/3/bills/2025/search"]);
  const p = payload(r);
  assert.equal(p.member.fullName, "Joseph P. Addabbo Jr.");
  assert.equal(p.total, 139);
  assert.equal(p.items.length, 3);
  assert.ok(p.items.every((i) => i.role === "sponsor" && /^https:\/\/www\.nysenate\.gov\/legislation\/bills\/2025\//.test(i.url)));
  assert.match(footer(r), /of 139\. For the next 3, call again with offset 3/);
  const next = await callTool(KEY, "get_member_bills", { member_id: 384, chamber: "senate", session_year: 2025, limit: 3, offset: 3 });
  assert.match(footer(next), /Showing results 4–6 of 139/);
  const past = await callTool(KEY, "get_member_bills", { member_id: 384, chamber: "senate", session_year: 2025, limit: 3, offset: 8999 });
  assert.match(footer(past), /No results at offset 8999: there are 139/);
});

test("co-sponsor, live: every amendment version's co-sponsors", { skip }, async () => {
  const urls = serveFixtures(route);
  const p = payload(await callTool(KEY, "get_member_bills", { member_id: 384, chamber: "senate", session_year: 2025, role: "cosponsor", limit: 3 }));
  assert.equal(p.total, 497);
  assert.ok(p.items.every((i) => i.role === "cosponsor"));
  assert.equal(urls.at(-1).searchParams.get("term"), "\\*.coSponsors.items.memberId:384 AND billType.resolution:false");
});

test("multi-sponsor, live, for an Assembly member from the copy, with the Assembly-only note", { skip }, async () => {
  const urls = serveFixtures(route);
  const p = payload(await callTool(KEY, "get_member_bills", { member_id: 625, chamber: "assembly", session_year: 2025, role: "multisponsor", limit: 3 }));
  assert.equal(p.total, 3);
  assert.match(p.betanyc.note, /Assembly bills only/);
  assert.ok(!urls.some((u) => u.pathname.includes("/members/")), "the member came from the copy");
});

test("co-sponsor with no key: a plain refusal, no request", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "get_member_bills", { member_id: 401, chamber: "senate", role: "cosponsor", session_year: 2025 });
  assert.equal(r.isError, true);
  assert.match(text(r), /prime sponsor, not its co-sponsors/);
  assert.equal(urls.length, 0);
});

test("the wrong chamber, an unknown member, and an unknown argument are plain errors", { skip }, async () => {
  serveFixtures(route);
  assert.match(text(await callTool(null, "get_member_bills", { member_id: 625, chamber: "senate", session_year: 2025 })), /is in the ASSEMBLY .* Call again with chamber "assembly"/);
  assert.match(text(await callTool(null, "get_member_bills", { member_id: 7, chamber: "senate", session_year: 2025 })), /local copy has no senate member 7/);
  assert.match(text(await callTool(KEY, "get_member_bills", { member_id: 999999, chamber: "senate", session_year: 2025 })), /has no member 999999/);
  assert.equal((await callTool(KEY, "get_member_bills", { member_id: 1, chamber: "senate", sponsor: true })).isError, true);
});
