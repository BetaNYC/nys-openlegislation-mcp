// An empty answer for a year says to try another year (#57, operator decision 2026-12-09).
// From January 1, 2027 a tool given no year asks the 2027 session, which has no bills until
// they are introduced; "No results." alone reads as if there were none at all. The hint names
// an earlier year, computed from the year asked (a session two years back, a calendar year one
// back), never a fixed one. Offline: recorded API answers (test/fixtures/live, the *-2027 files).
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-empty-year-test-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

const { callTool, pagingLine } = await import("../dist/handlers.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); mock.timers.reset(); timing.sleep = realSleep; timing.minGapMs = realGap; });

const JAN_2027 = new Date("2027-01-02T12:00:00");

test("January 2027, no session_year: the empty 2027 session says to try another year, such as 2025", async () => {
  mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
  serveFixtures(() => "bills-list-2027");
  const t = text(await callTool(KEY, "list_bills", {}));
  assert.match(t, /No results\./);
  assert.match(t, /No session_year was given, so this asked the current session, 2027\./);
  assert.match(t, /Try another year, such as 2025\./);
});

test("the example year is computed from the year asked, never fixed", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2029-03-01T12:00:00") });
  serveFixtures(() => "bills-list-2027"); // the recorded empty answer; only the year in the hint matters here
  assert.match(text(await callTool(KEY, "list_bills", {})), /current session, 2029\. .*Try another year, such as 2027\./s);
});

test("January 2027, no year: an empty calendar list suggests last calendar year, 2026", async () => {
  mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
  serveFixtures(() => "calendars-2027");
  const t = text(await callTool(KEY, "list_calendars", {}));
  assert.match(t, /No year was given, so this asked this year, 2027\./);
  assert.match(t, /Try another year, such as 2026\./);
});

for (const [tool, args, name, earlier] of [
  ["list_agendas", {}, "agendas-2027", 2026],
  ["list_floor_transcripts", {}, "transcripts-2027", 2026],
  ["list_hearing_transcripts", {}, "hearings-2027", 2026],
]) {
  test(`${tool} with no year in January 2027 says to try ${earlier}`, async () => {
    mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
    serveFixtures(() => name);
    const r = await callTool(KEY, tool, args);
    assert.equal(r.isError, undefined);
    assert.match(text(r), new RegExp(`Try another year, such as ${earlier}\\.`));
  });
}

test("a year given and empty: the listing still says to try another year", async () => {
  serveFixtures(() => "bills-list-2027");
  const t = text(await callTool(KEY, "list_bills", { session_year: 2027 }));
  assert.match(t, /Nothing for 2027\. Try another year, such as 2025\./);
  assert.doesNotMatch(t, /was given/);
});

test("a list with results has no hint", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T12:00:00") });
  serveFixtures(() => "bills-list-2025");
  assert.doesNotMatch(text(await callTool(KEY, "list_bills", { limit: 2 })), /Try another year/);
});

test("past the end of a full list: the offset line, not a year hint", () => {
  const hint = "Try another year, such as 2025.";
  assert.equal(
    pagingLine({ items: [], total: 40 }, { limit: 25, offset: 50 }, false, hint),
    "No results at offset 50: there are 40 in all. Use an offset below 40.",
  );
  assert.equal(pagingLine({ items: [], total: 0 }, { limit: 25, offset: 0 }, false, hint), `No results. ${hint}`);
});

test("an Assembly committee list is empty in every year: no year hint, the Assembly note instead", async () => {
  mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
  serveFixtures(() => "committees-2025-assembly");
  const t = text(await callTool(KEY, "list_committees", { chamber: "assembly" }));
  assert.doesNotMatch(t, /Try another year/);
  assert.match(t, /does not publish Assembly committees/);
});

test("a member search with a year given and no match: no year hint (the session is not empty)", async () => {
  serveFixtures(() => "members-search-2027");
  assert.doesNotMatch(text(await callTool(KEY, "search_members", { term: "krueger", session_year: 2027 })), /Try another year/);
});

test("without a key, a default year not in the local copy says to try another year too", async () => {
  mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
  serveFixtures(() => { throw new Error("no live call without a key"); });
  const t = text(await callTool(undefined, "list_bills", {}));
  assert.match(t, /not_found_in_local_corpus/);
  assert.match(t, /Try another year, such as 2025\./);
});

test("January 2027: a Senate committee not yet named in the new session says to try 2025, with a key or without", async () => {
  mock.timers.enable({ apis: ["Date"], now: JAN_2027 });
  const ask = { committee_name: "Finance", chamber: "senate" };
  assert.match(text(await callTool(undefined, "get_committee", ask)), /not_found_in_local_corpus[^]*current session, 2027\.[^]*such as 2025\./);
  const api = mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ success: false, message: "The requested committee version was not found" }), { status: 404 }));
  assert.match(text(await callTool(KEY, "get_committee", ask)), /no Senate committee named 'Finance' in this session\. .*such as 2025\./);
  assert.doesNotMatch(text(await callTool(KEY, "get_committee", { ...ask, session_year: 2027 })), /Try another year/);
  assert.ok(api.mock.callCount() >= 2);
});

// Review finding C (#177 review): Jan 1-5, 2027 is session year 2027, but the Legislature first
// meets on Jan 6 (the first Wednesday after the first Monday in January). The hint says so, so an
// empty answer is not read as "the session has no bills".
test("January 2, 2027, no session_year: the hint says the 2027 session has not started yet", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T17:00:00Z") });
  serveFixtures(() => "bills-list-2027");
  const t = text(await callTool(KEY, "list_bills", {}));
  assert.match(t, /The 2027-2028 Legislature first meets on 2027-01-06: its session has not started yet\./);
});

test("from the first session day the not-started note is gone", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-06T17:00:00Z") });
  serveFixtures(() => "bills-list-2027");
  assert.doesNotMatch(text(await callTool(KEY, "list_bills", {})), /has not started yet/);
});

test("a session_year given by the caller gets no not-started note", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T17:00:00Z") });
  serveFixtures(() => "bills-list-2027");
  assert.doesNotMatch(text(await callTool(KEY, "list_bills", { session_year: 2027 })), /has not started yet/);
});

test("January 3, 2028, no year: an empty calendar list says this year's first meeting is January 5", async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2028-01-03T17:00:00Z") });
  serveFixtures(() => "calendars-2027");
  assert.match(text(await callTool(KEY, "list_calendars", {})), /The Legislature first meets this year on 2028-01-05\./);
});
