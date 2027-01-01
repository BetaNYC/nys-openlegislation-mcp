// get_member_profile (#125). Live answers are recorded Open Legislation replies (2026-12-13):
// member-2025-401, committees-2025-senate-full-all (trimmed to five committees, three of them
// member 401's), bills-search-sponsor-401-2025-count (149) and -cosponsor-401-2025-count (364).
// The Assembly side is a copy filled with the real parsers from the saved nyassembly.gov pages
// (comm.html, comm159_mem.html, mem.html). The local members and bills are constructed.
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-member-profile-"));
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
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (f) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", f), "latin1");
const AT = "2026-12-13T08:00:00-05:00";

if (Database) {
  const parse = await import("../scripts/assembly/parse/index.js");
  const site = await import("../scripts/lib/assembly-site-store.js");
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE committees (session_year INTEGER, chamber TEXT, name TEXT, raw_json TEXT, PRIMARY KEY (session_year, chamber, name));
    INSERT INTO committees VALUES (2025, 'SENATE', 'Aging', '{"chamber":"SENATE","name":"Aging","sessionYear":2025}');
  `);
  const m = db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json, full_name) VALUES (?, 2025, ?, ?, ?, ?, ?)");
  // Constructed: an Assembly member for District 73 (on Science & Technology in the saved roster).
  m.run(9073, "ASSEMBLY", "BORES", 73, JSON.stringify({ memberId: 9073, chamber: "ASSEMBLY", incumbent: true, fullName: "Alex Bores", shortName: "BORES", districtCode: 73,
    sessionShortNameMap: { 2025: [{ shortName: "BORES", districtCode: 73, memberId: 9073 }] } }), "Alex Bores");
  // Constructed: a senator who moved seats mid-session and left.
  m.run(500, "SENATE", "MOVER", 12, JSON.stringify({ memberId: 500, chamber: "SENATE", incumbent: false, fullName: "Pat Mover", shortName: "MOVER", districtCode: 12,
    service: { sessionYearsServed: [2023, 2025] },
    sessionShortNameMap: { 2025: [{ shortName: "MOVER", districtCode: 11, memberId: 500 }, { shortName: "MOVER", districtCode: 12, memberId: 500 }] } }), "Pat Mover");
  // Constructed: an older summary row (no fullName, chamber or service in raw_json), as a corpus
  // built before #81 holds; the name is only in the full_name column (QA, 2026-12-13).
  for (const y of [2023, 2025]) db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json, full_name) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(438, y, "SENATE", "HOYLMAN-SIGAL", 47, JSON.stringify({ sessionMemberId: 2364, shortName: "HOYLMAN-SIGAL", sessionYear: 2025, districtCode: 47, alternate: false, memberId: 438 }), "Brad Hoylman-Sigal");
  const b = db.prepare("INSERT INTO bills VALUES (2025, ?, ?, ?, 'summary')");
  for (const p of ["S10", "S11", "J3"]) b.run(p, p, JSON.stringify({ basePrintNo: p, printNo: p, session: 2025, sponsor: { member: { memberId: 500 } } }));
  site.ensureAssemblySchema(db);
  const committees = parse.parseCommitteeIndex(page("comm.html"));
  site.storeCommittees(db, committees, { observedAt: AT, sourceUrl: "https://nyassembly.gov/comm/" });
  site.storeRoster(db, "asm-comm-159", parse.parseCommitteeRoster(page("comm159_mem.html"), {}), { observedAt: AT, sourceUrl: "https://nyassembly.gov/comm/?id=159&sec=membership" });
  site.storeMembersSite(db, parse.parseMemberList(page("mem.html"), {}), { observedAt: AT, sourceUrl: "https://nyassembly.gov/mem/" });
  const st = db.prepare("INSERT INTO sync_state VALUES (?, ?)");
  for (const p of ["committees", "roster", "members"]) st.run(site.fetchedAtKey(p), AT);
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const mp = await import("../dist/memberProfile.js");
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
  if (p === "/members/2025/401") return "member-2025-401";
  if (p === "/committees/2025/senate" && u.searchParams.get("full") === "true") return "committees-2025-senate-full-all";
  if (p === "/bills/2025/search") {
    const t = u.searchParams.get("term");
    if (t === "sponsor.member.memberId:401 AND billType.resolution:false") return "bills-search-sponsor-401-2025-count";
    if (t === "\\*.coSponsors.items.memberId:401 AND billType.resolution:false") return "bills-search-cosponsor-401-2025-count";
    if (t === "\\*.coSponsors.items.memberId:500 AND billType.resolution:false") return "bills-search-sponsor-999999-2025";
  }
  return null;
};

test("seats in a session, and a member's committees in committee records", () => {
  assert.deepEqual(mp.seatsIn({ sessionShortNameMap: { 2025: [{ districtCode: 11, shortName: "X" }, { districtCode: 12, shortName: "X" }] } }, 2025),
    [{ district: 11, shortName: "X" }, { district: 12, shortName: "X" }]);
  assert.deepEqual(mp.seatsIn({ districtCode: 4, shortName: "Y" }, 2025), [{ district: 4, shortName: "Y" }]);
  assert.deepEqual(mp.committeesOf([{ name: "A", committeeMembers: { items: [{ memberId: 1, title: "CHAIR_PERSON" }] } }, { name: "B", committeeMembers: { items: [] } }], 1), [{ name: "A", title: "CHAIR_PERSON" }]);
});

test("a Senate member, live: committees with titles from one committee request, bill counts, links", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "get_member_profile", { member_id: 401, chamber: "senate", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  assert.equal(p.member.fullName, "Liz Krueger");
  assert.equal(p.member.from, "Open Legislation API");
  assert.ok(Array.isArray(p.member.sessionsServed));
  assert.deepEqual(p.committees.value.map((c) => c.name), ["Budget And Revenue", "Finance", "Rules"]);
  assert.equal(p.committees.value.find((c) => c.name === "Finance").title, "CHAIR_PERSON");
  assert.equal(p.bills.sponsored.value, 149);
  assert.equal(p.bills.cosponsored.value, 364);
  assert.deepEqual(p.links.bills, { tool: "get_member_bills", arguments: { member_id: 401, chamber: "senate", session_year: 2025 } });
  assert.equal(urls.filter((u) => u.pathname === "/api/3/committees/2025/senate").length, 1, "the local committee rows carry no members, so one live request");
  assert.match(footer(r), /Fetched from the source/);
});

test("an Assembly member from the copy: committees from the nyassembly.gov roster, the member page, keyless parts said plainly", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "get_member_profile", { member_id: 9073, chamber: "assembly", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.length, 0);
  const p = payload(r);
  assert.deepEqual(p.committees.value.map((c) => [c.name, c.role]), [["Science & Technology", "member"]]);
  assert.equal(p.committees.value[0].url, "https://nyassembly.gov/comm/?id=159");
  assert.match(p.committees.note, /Current rosters/);
  assert.equal(p.links.nyassembly_member_page, "https://nyassembly.gov/mem/Alex-Bores");
  assert.equal(p.bills.sponsored.value, 0);
  assert.equal(p.bills.cosponsored.value, null);
  assert.match(p.bills.cosponsored.note, /live API/);
  assert.match(footer(r), /nyassembly\.gov/);
});

test("a senator who moved seats and left, keyless: both seats, the note, local bill count without resolutions, committees not available", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(null, "get_member_profile", { member_id: 500, chamber: "senate", session_year: 2025 }));
  assert.deepEqual(p.member.seats.map((s) => s.district), [11, 12]);
  assert.equal(p.member.incumbent, false);
  assert.match(p.betanyc.note, /held 2 seats/);
  assert.match(p.betanyc.note, /no longer serving/);
  assert.equal(p.bills.sponsored.value, 2, "J3 is a resolution");
  assert.equal(p.committees.value, null);
  assert.match(p.committees.note, /no API key/);
});

test("the wrong chamber and an unknown member are plain errors", { skip }, async () => {
  assert.match(text(await callTool(null, "get_member_profile", { member_id: 9073, chamber: "senate", session_year: 2025 })), /is in the ASSEMBLY/);
  assert.equal((await callTool(null, "get_member_profile", { member_id: 1, chamber: "senate", session_year: 2025 })).isError, true);
});

test("an older summary row still gives the member's name, chamber and the sessions the copy holds (QA 2026-12-13)", async () => {
  const r = await callTool(null, "get_member_profile", { member_id: 438, chamber: "senate", session_year: 2025 });
  const p = payload(r);
  assert.equal(p.member.fullName, "Brad Hoylman-Sigal");
  assert.equal(p.member.chamber, "senate");
  assert.equal(p.member.district, 47);
  assert.deepEqual(p.member.sessionsServed, [2023, 2025]);
  assert.match(JSON.stringify(p), /sessions this server's local copy holds/);
});
