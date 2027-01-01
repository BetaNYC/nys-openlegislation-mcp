// search applies the year for every type that has a year-scoped search (#59), and the tools say
// what the API covers for the Assembly (#60). Offline: recorded API answers (test/fixtures/live).
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-search-year-test-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures, fixture } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

const { callTool, ASSEMBLY_COMMITTEES_NOTE } = await import("../dist/handlers.js");
const { TOOLS } = await import("../dist/tools.js");
const { searchPath, YEAR_SCOPED_TYPES } = await import("../dist/search.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

// ── #59 ───────────────────────────────────────────────────────────────────────

const RECORDED = {
  agendas: ["agendas-2025-search", "agendas-search"],
  hearings: ["hearings-2025-search", "hearings-search"],
  calendars: ["calendars-2025-search", null],
  transcripts: ["transcripts-2025-search", null],
};

for (const type of YEAR_SCOPED_TYPES) {
  test(`search ${type} with a year asks /${type}/{year}/search, and the answer's total is that year's`, async () => {
    const [scoped] = RECORDED[type];
    const urls = serveFixtures(() => scoped);
    const r = await callTool(KEY, "search", { term: "x", type, session_year: 2025, limit: 1 });
    assert.equal(urls[0].pathname, `/api/3/${type}/2025/search`);
    assert.equal(r.isError, undefined);
    assert.equal(payload(r).total, fixture(scoped).body.total);
  });
}

test("the year changes the answer: agendas 'Finance' is 2,501 in all years and 120 in 2025 (recorded)", () => {
  assert.equal(fixture("agendas-search").body.total, 2501);
  assert.equal(fixture("agendas-2025-search").body.total, 120);
  assert.equal(fixture("hearings-search").body.total, 190);
  assert.equal(fixture("hearings-2025-search").body.total, 15);
});

test("without a year, each type searches all years, as before", () => {
  for (const type of ["bills", "laws", ...YEAR_SCOPED_TYPES]) assert.equal(searchPath(type), `/${type}/search`);
  assert.equal(searchPath("bills", 2025), "/bills/2025/search");
});

test("search laws with a year is refused with a sentence, not dropped; no request is sent", async () => {
  const urls = serveFixtures(() => "laws-search-chickens");
  const r = await callTool(KEY, "search", { term: "chickens", type: "laws", session_year: 2025 });
  assert.equal(r.isError, true);
  assert.match(text(r), /session_year does not apply to type "laws"\. Laws are not filed by year/);
  assert.doesNotMatch(text(r), /search failed: search:/, "said once, not wrapped");
  assert.equal(urls.length, 0);
  const ok = await callTool(KEY, "search", { term: "chickens", type: "laws" });
  assert.equal(ok.isError, undefined);
  assert.equal(urls[0].pathname, "/api/3/laws/search");
});

test("the search tool says what the year means for each type", () => {
  const d = TOOLS.find((t) => t.name === "search").inputSchema.properties.session_year.description;
  assert.match(d, /Bills: session year/);
  assert.match(d, /calendar year/);
  assert.match(d, /Not for laws/);
});

// ── #60 ───────────────────────────────────────────────────────────────────────

test("list_committees for the Assembly: the empty list says the API has no Assembly committees", async () => {
  serveFixtures(() => "committees-2025-assembly");
  const r = await callTool(KEY, "list_committees", { chamber: "assembly", session_year: 2025 });
  assert.equal(r.isError, undefined);
  const p = payload(r);
  assert.equal(p.items.length, 0);
  assert.equal(p.betanyc.note, ASSEMBLY_COMMITTEES_NOTE);
  assert.match(ASSEMBLY_COMMITTEES_NOTE, /does not publish Assembly committees/);
  assert.match(ASSEMBLY_COMMITTEES_NOTE, /does not mean the Assembly has no such committee/);
});

test("list_committees for the Senate carries no Assembly note", async () => {
  serveFixtures(() => "committees-2025-senate");
  const p = payload(await callTool(KEY, "list_committees", { chamber: "senate", session_year: 2025, limit: 2 }));
  assert.equal(p.items.length, 2);
  assert.equal(p.betanyc, undefined);
});

test("get_committee for the Assembly: the API's 404 becomes 'not published', not 'nothing at that address'", async () => {
  serveFixtures(() => "committee-2025-assembly-Codes");
  const r = await callTool(KEY, "get_committee", { committee_name: "Codes", chamber: "assembly", session_year: 2025 });
  assert.equal(r.isError, true);
  assert.match(text(r), /no Assembly committee named 'Codes'/);
  assert.match(text(r), /does not publish Assembly committees/);
  assert.doesNotMatch(text(r), /nothing at that address/);
});

test("get_committee for a missing Senate committee keeps the plain 404", async () => {
  serveFixtures(() => "committee-2025-assembly-Codes"); // the same recorded 404 body
  const r = await callTool(KEY, "get_committee", { committee_name: "Nope", chamber: "senate", session_year: 2025 });
  assert.match(text(r), /HTTP 404/);
  assert.doesNotMatch(text(r), /Assembly/);
});

test("tool descriptions match what the API returns for each chamber", () => {
  const d = (n) => TOOLS.find((t) => t.name === n).description;
  // The API has no Assembly committees: they come from BetaNYC's copy of nyassembly.gov (#98).
  assert.match(d("list_committees"), /Assembly: current ones, from BetaNYC's copy of nyassembly\.gov/);
  assert.match(d("get_committee"), /Assembly: from BetaNYC's copy of nyassembly\.gov/);
  assert.match(d("get_committee_meetings"), /Assembly: agendas and hearings BetaNYC kept from nyassembly\.gov/);
  assert.match(d("list_agendas"), /Senate committee agendas/);
  assert.match(d("get_agenda"), /Senate committee agenda/);
  assert.match(d("list_hearing_transcripts"), /Most Assembly hearings are not in the API/);
  assert.match(d("list_floor_transcripts"), /Senate, or Assembly from a local copy/);
  // A recorded member list row is a summary: no fullName, no contact details.
  const row = fixture("members-2025-senate").body.result.items[0];
  assert.equal(row.fullName, undefined);
  assert.equal(row.person, undefined);
  assert.match(d("list_members"), /summaries/);
  assert.doesNotMatch(d("list_members"), /contact information/);
});

// ── #299 ──────────────────────────────────────────────────────────────────────

test("#299 a law phrase goes out with its line breaks, and finding nothing is not said to prove anything", async () => {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(url));
    return new Response(JSON.stringify({ success: true, total: 0, offsetStart: 1, offsetEnd: 0, limit: 25, result: { items: [], size: 0 } }), { status: 200 });
  });
  const law = await callTool(KEY, "search", { term: '"clean air"', type: "laws" });
  assert.equal(urls[0].searchParams.get("term"), '("clean air" OR "clean nair")');
  assert.match(payload(law).betanyc.note, /Where it could be done, a quoted phrase was also looked for with a line break between its words.*Finding nothing does not show that the law does not say this/);
  const bill = await callTool(KEY, "search", { term: '"clean air"', type: "bills" });
  assert.equal(urls[1].searchParams.get("term"), '"clean air"');
  assert.equal(payload(bill).betanyc, undefined);
});
