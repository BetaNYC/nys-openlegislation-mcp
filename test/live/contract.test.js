// Live contract tests: the shapes this server's code reads, checked against the real API (#57).
//
// THIS FILE MAKES REAL CALLS (about 35, one per second, read-only). It lives in test/live/, so
// `npm test` and CI never run it; run it with `npm run test:live` before a session starts or a
// release ships. Each check names the code that depends on the shape, so a failure says what
// will break. A missing key is a failure, not a skip (see search.test.js, #14).
//
// Each shape is the documented one (https://legislation.nysenate.gov/static/docs/html/) and was
// also recorded live on 2026-12-09 (test/fixtures/live/).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { getJson, timing } from "../../dist/http.js";
import { buildUrl } from "../../dist/api.js";

const KEY = process.env.NYS_LEGISLATION_API_KEY;
before(() => {
  assert.ok(KEY, "NYS_LEGISLATION_API_KEY is not set, so the live contract tests cannot run. To run only the offline tests, use `npm test`.");
  timing.minGapMs = 1000; // politer than the API's 0.1 s rule: this is a test, not a user waiting
});

/** The raw envelope for a path (offset counts from 0 here, as in buildUrl). Errors come back too. */
async function raw(path, params = {}) {
  try {
    return { status: 200, body: await getJson(buildUrl(path, KEY, params)) };
  } catch (e) {
    if (e.kind !== "status") throw e;
    return { status: e.status, body: JSON.parse(e.body) };
  }
}
const items = (r) => r.body.result.items;

// ── Envelope and paging (api.ts apiFetch, handlers.ts pagingLine, buildUrl's offset + 1) ──────

test("a list: success, responseType, total/offsetStart/offsetEnd/limit beside result, items in result", async () => {
  const r = await raw("/bills/2025", { limit: 2, offset: 0 });
  assert.equal(r.body.success, true);
  assert.match(r.body.responseType, /list$/);
  for (const k of ["total", "offsetStart", "offsetEnd", "limit"]) assert.equal(typeof r.body[k], "number", k);
  assert.equal(r.body.offsetStart, 1, "offset counts from 1 upstream; buildUrl adds 1 (#36)");
  assert.ok(Array.isArray(items(r)));
});

test("paging: our offset 2 is the API's third item", async () => {
  const a = await raw("/bills/2025", { limit: 3, offset: 0 });
  const b = await raw("/bills/2025", { limit: 1, offset: 2 });
  assert.equal(items(b)[0].basePrintNo, items(a)[2].basePrintNo);
});

test("an empty list is still an envelope with items: [] and total 0", async () => {
  const r = await raw("/bills/2025/search", { term: "zzqqxxnotaword", limit: 1, offset: 0 });
  assert.equal(r.status, 200);
  assert.equal(r.body.total, 0);
  assert.deepEqual(items(r), []);
});

test("limit 1000 is allowed and 1001 is a 400 (every tool's maximum is at or below 500)", async () => {
  assert.equal((await raw("/laws", { limit: 1000, offset: 0 })).status, 200);
  assert.equal((await raw("/laws", { limit: 1001, offset: 0 })).status, 400);
});

// ── Bills (bills.ts, withBillUrl, getBillVotes, sync.js) ───────────────────────────────────────

test("a bill: basePrintNo, session, printNo, billType.chamber; case and amendment letter ignored", async () => {
  const a = await raw("/bills/2025/S12", { view: "info" });
  const b = await raw("/bills/2026/s12a", { view: "info" });
  assert.equal(a.body.result.basePrintNo, "S12");
  assert.equal(a.body.result.session, 2025);
  assert.equal(typeof a.body.result.printNo, "string");
  assert.equal(a.body.result.billType.chamber, "SENATE");
  assert.equal(b.body.result.basePrintNo, "S12", "even year and amendment letter resolve to the same bill (#62)");
  assert.equal(b.body.result.session, 2025);
});

test("view=no_fulltext keeps the votes block: { items: [ { voteType, memberVotes } ], size }", async () => {
  const r = await raw("/bills/2025/S12", { view: "no_fulltext" });
  const v = r.body.result.votes;
  assert.ok(v && Array.isArray(v.items) && typeof v.size === "number");
  if (v.items.length) assert.ok(v.items[0].voteType && v.items[0].memberVotes);
});

test("bill search items are { result: bill, rank }, and the session goes in the path", async () => {
  const r = await raw("/bills/2025/search", { term: "tenant", limit: 1, offset: 0 });
  assert.equal(items(r)[0].result.session, 2025);
  assert.ok("rank" in items(r)[0]);
});

test("a missing bill is a 404; a print number outside the pattern is a 400 naming printNo", async () => {
  assert.equal((await raw("/bills/2025/S99999", { view: "info" })).status, 404);
  const bad = await raw("/bills/2025/X1", { view: "info" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.errorDataType, "invalid-parameter");
  assert.equal(bad.body.errorData.parameterConstraint.name, "printNo"); // handlers.ts badRequestSentence
});

test("bad search syntax is a 400 with errorCode 100 (badRequestSentence)", async () => {
  const r = await raw("/bills/2025/search", { term: "(tenant", limit: 1, offset: 0 });
  assert.equal(r.status, 400);
  assert.equal(r.body.errorCode, 100);
});

test("listing with full=true is refused since 2026-12-01; this server never sends it", async () => {
  const r = await raw("/bills/2025", { limit: 1, offset: 0, full: "true" });
  assert.equal(r.status, 400);
});

// ── Members (members.ts) ────────────────────────────────────────────────────────────────────────

test("member list rows are summaries (no fullName); member search with full=true gives chamber and fullName", async () => {
  const l = await raw("/members/2025/senate", { limit: 1, offset: 0 });
  assert.equal(typeof items(l)[0].memberId, "number");
  assert.equal(items(l)[0].fullName, undefined, "if this starts passing, list_members' description can promise names");
  const s = await raw("/members/2025/search", { term: "(krueger) AND chamber:SENATE", full: "true", limit: 1, offset: 0 });
  assert.equal(items(s)[0].chamber, "SENATE", "member search items are members, not { result, rank } (#17)");
  assert.equal(typeof items(s)[0].fullName, "string");
});

test("a member: chamber at the top level (getMember's chamber check, #17)", async () => {
  const r = await raw("/members/2025/384");
  assert.match(r.body.result.chamber, /^(SENATE|ASSEMBLY)$/);
});

// ── Committees (#60) ────────────────────────────────────────────────────────────────────────────

test("the API still has no Assembly committees (ASSEMBLY_COMMITTEES_NOTE depends on it)", async () => {
  const a = await raw("/committees/2025/assembly", { limit: 1, offset: 0 });
  assert.equal(a.body.total, 0, "Assembly committees appeared: update the note and the descriptions (#60)");
  const s = await raw("/committees/2025/senate", { limit: 1, offset: 0 });
  assert.ok(s.body.total > 0);
  assert.equal((await raw("/committees/2025/senate/finance")).body.result.name, "Finance", "names match without case (db.ts)");
});

// ── Calendars, agendas, transcripts, hearings (sync.js, fetch-data.js, #63) ────────────────────

test("calendars: calendarNumber in a list, a calendar and an update id", async () => {
  const l = await raw("/calendars/2025", { limit: 1, offset: 0 });
  assert.equal(typeof items(l)[0].calendarNumber, "number");
  const u = await raw("/calendars/updates/2025-01-01T00:00:00/2025-02-01T00:00:00", { limit: 1, offset: 0 });
  assert.equal(typeof items(u)[0].id.calendarNumber, "number");
  assert.equal(typeof items(u)[0].id.year, "number");
});

test("agendas: id.number and id.year in a list and an update id", async () => {
  const l = await raw("/agendas/2025", { limit: 1, offset: 0 });
  assert.equal(typeof items(l)[0].id.number, "number");
  const u = await raw("/updates/2025-01-01T00:00:00/2025-02-01T00:00:00", { limit: 1, offset: 0, "content-type": "AGENDA" });
  assert.equal(items(u)[0].contentType, "AGENDA");
  assert.equal(typeof items(u)[0].id.number, "number");
});

test("bill updates: id.basePrintNo and id.session (sync.js)", async () => {
  const u = await raw("/bills/updates/2025-03-04T00:00:00/2025-03-05T00:00:00", { limit: 1, offset: 0 });
  assert.equal(typeof items(u)[0].id.basePrintNo, "string");
  assert.equal(typeof items(u)[0].id.session, "number");
});

test("floor transcripts: list rows have dateTime and sessionType; the dateTime gets the transcript", async () => {
  const l = await raw("/transcripts/2025", { limit: 1, offset: 0 });
  const { dateTime, sessionType } = items(l)[0];
  assert.ok(dateTime && sessionType);
  const t = await raw(`/transcripts/${encodeURIComponent(dateTime)}`);
  assert.equal(t.body.result.dateTime, dateTime);
});

test("hearings: list rows have id and filename; both get the hearing", async () => {
  const l = await raw("/hearings/2025", { limit: 1, offset: 0 });
  const { id, filename } = items(l)[0];
  assert.equal((await raw(`/hearings/${id}`)).body.result.filename, filename);
});

test("year-scoped search routes answer for agendas, calendars, transcripts and hearings (#59)", async () => {
  for (const type of ["agendas", "calendars", "transcripts", "hearings"]) {
    const r = await raw(`/${type}/2025/search`, { term: "*", limit: 1, offset: 0 });
    assert.equal(r.status, 200, type);
  }
});

// ── Laws (laws.ts) ──────────────────────────────────────────────────────────────────────────────

test("laws: the list total fits list_laws' one request of 200; IDs are case-sensitive", async () => {
  const l = await raw("/laws", { limit: 1, offset: 0 });
  assert.ok(l.body.total <= 200, `list_laws asks for 200 and has no paging: there are now ${l.body.total}`);
  assert.equal((await raw("/laws/edn")).status, 404, "get_law_tree upper-cases the ID because of this");
});

test("a law section: lawId, locationId, docType (nysenateLawUrl reads them)", async () => {
  const r = await raw("/laws/EDN/6233");
  assert.equal(r.body.result.lawId, "EDN");
  assert.equal(r.body.result.locationId, "6233");
  assert.equal(r.body.result.docType, "SECTION");
});

// ── Updates and dates ───────────────────────────────────────────────────────────────────────────

test("a reversed range is a 400 naming from, to; an empty window is an empty list", async () => {
  const bad = await raw("/updates/2025-03-05T00:00:00/2025-03-04T00:00:00", { limit: 1, offset: 0 });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.errorData.parameterConstraint.name, "from, to");
  const none = await raw("/updates/2025-03-04T03:00:00/2025-03-04T03:00:01", { limit: 1, offset: 0 });
  assert.equal(none.body.total, 0);
});

// ── The 2027 session (informational) ────────────────────────────────────────────────────────────

test("the 2027 session: how much the API has so far (informational; never fails on counts)", async (t) => {
  const counts = {};
  for (const [label, path] of [["bills", "/bills/2027"], ["senate members", "/members/2027/senate"], ["assembly members", "/members/2027/assembly"], ["calendars", "/calendars/2027"], ["agendas", "/agendas/2027"]]) {
    const r = await raw(path, { limit: 1, offset: 0 });
    assert.equal(r.status, 200, `${path} answers, even when empty`);
    counts[label] = r.body.total;
  }
  t.diagnostic(`2027 so far: ${JSON.stringify(counts)}`);
});

// ── Member lists with full=true (scripts/lib/members.js, members.ts forSession; #81) ─────────

test("member list with full=true still works and carries incumbent and sessionShortNameMap per session", async () => {
  const r = await raw("/members/2025/assembly", { full: "true", limit: 1, offset: 0 });
  assert.equal(r.status, 200, "full=true on the member list is not among the 2026-12-01 removals (migration.html)");
  const m = items(r)[0];
  assert.equal(typeof m.incumbent, "boolean");
  const entry = m.sessionShortNameMap?.["2025"]?.[0];
  assert.ok(entry, "a 2025 member has a 2025 entry");
  for (const k of ["sessionMemberId", "shortName", "sessionYear", "districtCode", "alternate"]) assert.ok(k in entry, k);
});
