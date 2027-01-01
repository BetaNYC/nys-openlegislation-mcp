// Every tool asks the documented route with the documented parameters; defaults, retries and
// small parsers behave as their comments say. Written from the survivors of the first mutation
// run (#57): each block names the code a mutant could change without a test noticing.
// Offline: recorded API answers (test/fixtures/live).
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-routes-test-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures, fixture } from "./helpers/fixtures.js";
import { timing, getJson, retryAfterSeconds } from "../dist/http.js";

const { callTool } = await import("../dist/handlers.js");
const { currentSessionYear, withBillUrl, apiFetch } = await import("../dist/api.js");
const { syncedAtWithZone } = await import("../dist/syncTime.js");
const { isEmptyLocalResult } = await import("../dist/localResult.js");
const { search } = await import("../dist/search.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
let sleeps;
beforeEach(() => { mock.restoreAll(); sleeps = []; timing.sleep = async (ms) => { sleeps.push(ms); }; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); mock.timers.reset(); timing.sleep = realSleep; timing.minGapMs = realGap; });

// ── Routes (agendas.ts, calendars.ts, committees.ts, members.ts, laws.ts) ──────────────────────

const ROUTES = [
  // [tool, args, recorded answer, path, params that must be sent]
  ["list_agendas", { year: 2025, limit: 2 }, "agendas-2025", "/api/3/agendas/2025", { limit: "2", offset: "1" }],
  ["get_agenda", { year: 2025, agenda_no: 999 }, "agenda-2025-999", "/api/3/agendas/2025/999", {}],
  ["list_calendars", { year: 2025, limit: 2 }, "calendars-2025", "/api/3/calendars/2025", { limit: "2", offset: "1" }],
  ["get_calendar", { year: 2025, calendar_no: 1 }, "calendar-2025-1", "/api/3/calendars/2025/1", {}],
  ["list_committees", { chamber: "senate", session_year: 2025, limit: 2 }, "committees-2025-senate", "/api/3/committees/2025/senate", { limit: "2", offset: "1" }],
  ["get_committee", { committee_name: "Finance", chamber: "senate", session_year: 2025 }, "committee-2025-senate-Finance", "/api/3/committees/2025/senate/Finance", {}],
  ["list_members", { chamber: "assembly", session_year: 2025, limit: 2 }, "members-2025-assembly", "/api/3/members/2025/assembly", { limit: "2", offset: "1" }],
  ["get_member", { member_id: 384, chamber: "senate", session_year: 2025 }, "member-2025-384", "/api/3/members/2025/384", {}],
  ["search_members", { term: "krueger", chamber: "senate", session_year: 2025 }, "members-search-2025-krueger", "/api/3/members/2025/search", { term: "(krueger) AND chamber:SENATE", full: "true" }],
  ["list_laws", {}, "laws-list-200", "/api/3/laws", { limit: "200" }],
  ["get_law_tree", { law_id: "xyz" }, "law-tree-XYZ", "/api/3/laws/XYZ", {}],
  ["list_floor_transcripts", { year: 2025, limit: 2 }, "transcripts-2025", "/api/3/transcripts/2025", { limit: "2", offset: "1" }],
  ["list_hearing_transcripts", { year: 2025, limit: 2 }, "hearings-2025", "/api/3/hearings/2025", { limit: "2", offset: "1" }],
  ["get_hearing_transcript", { filename: "324" }, "hearing-by-id-324", "/api/3/hearings/324", {}],
  ["list_bills", { session_year: 2025, limit: 2, offset: 3 }, "bills-list-2025", "/api/3/bills/2025", { limit: "2", offset: "4" }],
  ["search_bills", { term: "tenant", session_year: 2025, limit: 2 }, "bills-search-2025", "/api/3/bills/2025/search", { term: "tenant" }],
  ["get_bill_votes", { print_no: "S12", session_year: 2025 }, "bill-S12-2025-novotes", "/api/3/bills/2025/S12", { view: "no_fulltext" }],
  ["get_updates", { from: "2025-01-01T00:00:00", to: "2025-02-01T00:00:00", content_type: "calendars", type: "published" }, "updates-calendars", "/api/3/calendars/updates/2025-01-01T00%3A00%3A00/2025-02-01T00%3A00%3A00", { type: "published", order: "desc" }],
  ["get_bill_updates", { from: "2025-03-04", to: "2025-03-05" }, "updates-bills", "/api/3/bills/updates/2025-03-04/2025-03-05", { limit: "50" }],
];

for (const [tool, args, name, path, params] of ROUTES) {
  test(`${tool} asks ${path}`, async () => {
    const urls = serveFixtures(() => name);
    const r = await callTool(KEY, tool, args);
    assert.equal(urls.length, 1, text(r).slice(0, 200));
    assert.equal(urls[0].pathname, path);
    for (const [k, v] of Object.entries(params)) assert.equal(urls[0].searchParams.get(k), v, `${tool} ${k}`);
    assert.equal(urls[0].searchParams.get("key"), KEY);
  });
}

test("a live list carries the envelope's paging fields up to the answer (api.ts)", async () => {
  serveFixtures(() => "agendas-2025");
  const p = payload(await callTool(KEY, "list_agendas", { year: 2025, limit: 2 }));
  const env = fixture("agendas-2025").body;
  for (const k of ["total", "offsetStart", "offsetEnd", "limit"]) assert.equal(p[k], env[k], k);
});

test("a single record has no paging fields added", async () => {
  serveFixtures(() => "member-2025-384");
  const p = payload(await callTool(KEY, "get_member", { member_id: 384, chamber: "senate", session_year: 2025 }));
  assert.equal(p.total, undefined);
  assert.equal(p.memberId, 384);
});

test("get_member across chambers: the error names the member, both chambers and the fix", async () => {
  serveFixtures(() => "member-2025-384");
  const r = await callTool(KEY, "get_member", { member_id: 384, chamber: "assembly", session_year: 2025 });
  assert.equal(r.isError, true);
  assert.match(text(r), /Member 384 \(Joseph P\. Addabbo Jr\.\) is in the SENATE, not the ASSEMBLY\. Re-run with chamber: "senate" if that is the member you meant\./);
});

test("search laws: each hit gets nysenate_url; a hit without an object result is left alone", async () => {
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({
    success: true, message: "", responseType: "search-results list", total: 2,
    result: { items: [fixture("laws-search-chickens").body.result.items[0], { result: null, rank: 1 }], size: 2 } }) }));
  const r = await search(KEY, "chickens", "laws");
  assert.equal(typeof r.items[0].result.nysenate_url === "string" || r.items[0].result.nysenate_url === null, true);
  assert.ok("nysenate_url" in r.items[0].result);
  assert.deepEqual(r.items[1], { result: null, rank: 1 });
});

// ── Defaults: the session and year when none is given ──────────────────────────────────────────

test("the default session is the odd year: 2026 → 2025, and from January 1, 2027 → 2027", () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T12:00:00") });
  assert.equal(currentSessionYear(), 2025);
  mock.timers.setTime(new Date("2027-01-02T12:00:00").getTime());
  assert.equal(currentSessionYear(), 2027);
});

test("tools without a session year ask the current session; calendar tools the current year", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T12:00:00") });
  const urls = serveFixtures((u) => (u.pathname.includes("/members/") ? "members-2026-senate" : u.pathname.includes("/calendars/") ? "calendars-2026" : "bills-list-2026"));
  await callTool(KEY, "list_members", { chamber: "senate", limit: 1 });
  await callTool(KEY, "list_bills", { limit: 1 });
  await callTool(KEY, "list_calendars", { limit: 1 });
  assert.deepEqual(urls.map((u) => u.pathname), ["/api/3/members/2025/senate", "/api/3/bills/2025", "/api/3/calendars/2026"]);
});

test("in January 2027 the default session is 2027, and an empty session says No results, not an error", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T12:00:00") });
  const urls = serveFixtures(() => "bills-list-2027");
  const r = await callTool(KEY, "list_bills", {});
  assert.equal(urls[0].pathname, "/api/3/bills/2027");
  assert.equal(r.isError, undefined);
  assert.match(text(r), /No results\./);
});

test("a bill link uses the bill's own session, then the one asked, then the current one", () => {
  assert.equal(withBillUrl({ basePrintNo: "S12", session: 2025 }, 2026).url, "https://www.nysenate.gov/legislation/bills/2025/S12");
  assert.equal(withBillUrl({ printNo: "S12A" }, 2023).url, "https://www.nysenate.gov/legislation/bills/2023/S12A");
});

// ── http.ts: retries and Retry-After ────────────────────────────────────────────────────────────

test("Retry-After is whole seconds only", () => {
  assert.equal(retryAfterSeconds("5"), 5);
  assert.equal(retryAfterSeconds(" 5 "), 5);
  for (const v of ["5s", "x5", "1.5", "", null, undefined, "Wed, 21 Oct 2026 07:28:00 GMT"]) assert.equal(retryAfterSeconds(v), null, String(v));
});

const busy = (status, headers = {}) => ({ ok: false, status, headers: new Headers(headers), text: async () => "busy" });
const fine = { ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, result: { a: 1 } }) };

test("without Retry-After, a 503 backs off 1 s then 2 s (plus under 250 ms of jitter)", async () => {
  let n = 0;
  mock.method(globalThis, "fetch", async () => (++n <= 2 ? busy(503) : fine));
  await getJson("https://example.test/x");
  // Only the backoff waits: an earlier test that moves the clock can leave one spacing wait.
  const waits = sleeps.filter((ms) => ms >= 500 && ms < 5000);
  assert.equal(waits.length, 2);
  assert.ok(waits[0] >= 1000 && waits[0] < 1250, String(waits[0]));
  assert.ok(waits[1] >= 2000 && waits[1] < 2250, String(waits[1]));
});

test("a Retry-After of exactly 30 seconds is waited out; 31 is not", async () => {
  let n = 0;
  mock.method(globalThis, "fetch", async () => (++n === 1 ? busy(429, { "Retry-After": "30" }) : fine));
  await getJson("https://example.test/x");
  assert.ok(sleeps.some((ms) => ms >= 30000 && ms < 30250));
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => busy(429, { "Retry-After": "31" }));
  await assert.rejects(getJson("https://example.test/x"), (e) => e.status === 429 && e.retryAfterSec === 31);
});

test("a 400 carries no retryAfterSec; the request asks for JSON", async () => {
  let init;
  mock.method(globalThis, "fetch", async (_u, i) => { init = i; return busy(400); });
  await assert.rejects(getJson("https://example.test/x"), (e) => e.status === 400 && e.retryAfterSec === undefined);
  assert.equal(init.headers.Accept, "application/json");
});

test("a timeout names the timeout in seconds; a network error names its code", async () => {
  mock.method(globalThis, "fetch", async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; });
  await assert.rejects(getJson("https://example.test/x"), (e) => e.kind === "timeout" && /30 seconds/.test(e.message));
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => { const e = new TypeError("fetch failed"); e.cause = { code: "ECONNRESET" }; throw e; });
  await assert.rejects(getJson("https://example.test/x"), (e) => e.kind === "network" && e.message === "ECONNRESET");
});

test("requests are spaced: a second request waits out the gap", async () => {
  timing.minGapMs = 100;
  mock.method(globalThis, "fetch", async () => fine);
  await getJson("https://example.test/a");
  await getJson("https://example.test/b");
  assert.ok(sleeps.some((ms) => ms > 0 && ms <= 100));
});

test("apiFetch passes the API's failure message on, or says there was none", async () => {
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: false, message: "" }) }));
  await assert.rejects(apiFetch("https://example.test/x"), /no message/);
  mock.restoreAll();
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: false, message: "Bad thing" }) }));
  await assert.rejects(apiFetch("https://example.test/x"), /^ApiFailureError: Bad thing$|Bad thing/);
});

// ── Small parsers ───────────────────────────────────────────────────────────────────────────────

test("syncedAtWithZone: zoned kept, old UTC given its Z, anything else unchanged", () => {
  assert.equal(syncedAtWithZone("2026-11-13T16:58:00-05:00"), "2026-11-13T16:58:00-05:00");
  assert.equal(syncedAtWithZone("2026-11-13T16:58:00.123Z"), "2026-11-13T16:58:00.123Z");
  assert.equal(syncedAtWithZone("2026-10-22T04:00:00"), "2026-10-22T04:00:00Z");
  assert.equal(syncedAtWithZone("2026-10-22 04:00:00"), "2026-10-22T04:00:00Z");
  for (const v of ["x2026-10-22T04:00:00", "2026-10-22T04:00:00x", "26-10-22T04:00:00", "2026-1-22T04:00:00", "2026-10-22T4:00:00", "2026-10-22T04:00:00+5", "2026-10-22T04:00:00.Z", "garbage"]) {
    assert.equal(syncedAtWithZone(v), v, v);
  }
  assert.equal(syncedAtWithZone(""), null);
  assert.equal(syncedAtWithZone(null), null);
});

test("isEmptyLocalResult: null, [], { items: [] } are empty; rows and plain objects are not", () => {
  for (const v of [null, undefined, [], { items: [] }]) assert.equal(isEmptyLocalResult(v), true, JSON.stringify(v));
  for (const v of [[1], { items: [1] }, { basePrintNo: "S1" }, "x", 0]) assert.equal(isEmptyLocalResult(v), false, JSON.stringify(v));
});
