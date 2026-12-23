// get_committee_meetings (#55). It used to call /committees/{session}/{chamber}/{name}/meetings,
// which the API reads as /committees/{session}/{chamber}/{name}/{ISODateTime}, so "meetings" was
// rejected as a date and every call failed. Verified live on 2026-12-09: the API answered
// errorCode 1 with parameterConstraint referenceDateTime, receivedValue "meetings".
//
// The Senate Agenda API lists committee meetings at GET /api/3/agendas/meetings/{from}/{to}
// (https://legislation.nysenate.gov/static/docs/html/agendas.html), all committees, earliest
// first, with no committee filter. The fixture is that endpoint's real, complete response for
// 2025-01-01T00:00:00 to 2025-02-01T00:00:00 (28 meetings), saved 2026-12-09 without the key.
//
// Offline: fetch is mocked and no local corpus is used.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-committee-meetings-test-no-corpus", "corpus.db");
const { callTool } = await import("../dist/handlers.js");
const { getCommitteeMeetings } = await import("../dist/committees.js");
const { timing } = await import("../dist/http.js");

const KEY = "test-key";
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/agenda-meetings-2025-01.json", import.meta.url), "utf8"));
const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

/** Answers each request with the next envelope in `pages` (the last one repeats). */
function mockFetch(...pages) {
  const calls = [];
  mock.method(globalThis, "fetch", async (url) => {
    const env = pages[Math.min(calls.length, pages.length - 1)];
    calls.push(new URL(String(url)));
    return { ok: true, status: 200, headers: new Headers(), json: async () => env };
  });
  return calls;
}

const payload = (r) => JSON.parse(r.content[0].text.slice(0, r.content[0].text.indexOf("\n---")).trim());

test("asks the agenda meetings endpoint for the whole session, never /committees/…/meetings", async () => {
  const calls = mockFetch(FIXTURE);
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "Rules", chamber: "senate", session_year: 2025 });
  assert.notEqual(r.isError, true, r.content[0].text);
  assert.equal(calls.length, 1);
  assert.equal(
    decodeURIComponent(calls[0].pathname),
    "/api/3/agendas/meetings/2025-01-01T00:00:00/2026-12-31T23:59:59"
  );
  assert.equal(calls[0].searchParams.get("limit"), "1000", "the API's largest page");
  assert.equal(calls[0].searchParams.get("offset"), "1", "the API counts from 1");
  assert.ok(!calls.some((u) => u.pathname.includes("/committees/")));
});

test("keeps only the named committee's meetings, matching the name without case", async () => {
  mockFetch(FIXTURE);
  // The endpoint writes "Energy And Telecommunications"; list_committees may not capitalize "and".
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "energy and  telecommunications", chamber: "senate", session_year: 2025 });
  const p = payload(r);
  // Three rows, two meetings: addendum C moved the Jan. 28 meeting to Jan. 27 (bench 2026-12-23).
  assert.equal(p.total, 2);
  assert.equal(p.items.length, 2);
  assert.ok(p.items.every((m) => m.committeeId.name === "Energy And Telecommunications" && m.committeeId.chamber === "SENATE"));
  // Earliest first, as the API orders them.
  const times = p.items.map((m) => m.meeting.meetingDateTime);
  assert.deepEqual(times, [...times].sort());
  assert.match(p.betanyc.note, /get_agenda/);
  assert.match(r.content[0].text, /^Showing results 1–2 of 2: the last page\.$/m);
});

test("limit and offset page through the committee's meetings", async () => {
  mockFetch(FIXTURE);
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "Rules", chamber: "senate", session_year: 2025, limit: 1, offset: 1 });
  const p = payload(r);
  const allRules = FIXTURE.result.items.filter((m) => m.committeeId.name === "Rules");
  assert.equal(p.total, 3);
  assert.deepEqual(p.items, [allRules[1]]);
  assert.match(r.content[0].text, /^Showing results 2–2 of 3\. For the next 1, call again with offset 2\.$/m);
});

test("a limit over 100 is lowered to 100", async () => {
  const calls = mockFetch(FIXTURE);
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "Rules", chamber: "senate", limit: 101 });
  assert.notEqual(r.isError, true);
  assert.equal(calls[0].searchParams.get("limit"), "1000");
  assert.match(r.content[0].text, /limit lowered to 100, the most this tool returns/);
});

test("reads every page of the session until offsetEnd reaches total", async () => {
  // The fixture's 28 real items, split into two API pages.
  const items = FIXTURE.result.items;
  const page = (from, to) => ({
    ...FIXTURE, total: items.length, offsetStart: from + 1, offsetEnd: to, limit: 1000,
    result: { items: items.slice(from, to), size: to - from },
  });
  const calls = mockFetch(page(0, 20), page(20, 28));
  const res = await getCommitteeMeetings(KEY, 2025, "senate", "Rules", 25, 0);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].searchParams.get("offset"), "21", "next page starts at offsetEnd + 1");
  assert.equal(res.total, 3);
});

test("a name with no meetings says so and lists the committees that did meet", async () => {
  mockFetch(FIXTURE);
  const res = await getCommitteeMeetings(KEY, 2025, "senate", "Fiance", 25, 0);
  assert.equal(res.total, 0);
  assert.deepEqual(res.items, []);
  assert.ok(res.betanyc.committeesWithMeetings.includes("Finance"));
});

test("an Assembly committee gets no meetings and a note saying why", async () => {
  mockFetch(FIXTURE);
  const res = await getCommitteeMeetings(KEY, 2025, "assembly", "Rules", 25, 0);
  assert.equal(res.total, 0);
  assert.match(res.betanyc.note, /Senate committees only/);
});
