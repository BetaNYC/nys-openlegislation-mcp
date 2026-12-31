// Identifiers are one path segment and never empty (#58); years and IDs are whole numbers (#64).
// Offline: fetch answers with recorded API replies (test/fixtures/live, see helpers/fixtures.js).
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-identifiers-test-no-corpus", "corpus.db"); // no local copy

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

const { callTool } = await import("../dist/handlers.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const realSleep = timing.sleep;
const realGap = timing.minGapMs;

beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

/** Refused before any request: an error naming `param`, and fetch never called. */
async function refused(tool, args, param, pattern) {
  const urls = serveFixtures(() => null);
  const r = await callTool(KEY, tool, args);
  assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)} should be refused`);
  assert.match(text(r), new RegExp(`${param}: `), `${tool}: names ${param}`);
  if (pattern) assert.match(text(r), pattern);
  assert.equal(urls.length, 0, `${tool}: no request sent`);
}

// ── Empty and blank identifiers (#58) ─────────────────────────────────────────

const EMPTY_CASES = [
  ["get_bill", { print_no: "" }, "print_no"],
  ["get_bill", { print_no: "   " }, "print_no"],
  ["get_bill_votes", { print_no: "" }, "print_no"],
  ["get_law_tree", { law_id: "" }, "law_id"],
  ["get_law_section", { law_id: "EDN", location_id: "" }, "location_id"],
  ["get_law_section", { law_id: " ", location_id: "6233" }, "law_id"],
  ["get_committee", { committee_name: "", chamber: "senate" }, "committee_name"],
  ["get_committee_meetings", { committee_name: "", chamber: "senate" }, "committee_name"],
  ["get_floor_transcript", { date_time: "" }, "date_time"],
  ["get_hearing_transcript", { filename: "" }, "filename"],
  ["get_updates", { from: "", to: "2025-01-02" }, "from"],
  ["get_updates", { from: "2025-01-01", to: "" }, "to"],
  ["get_bill_updates", { from: "", to: "" }, "from"],
];

for (const [tool, args, param] of EMPTY_CASES) {
  test(`${tool}: an empty ${param} is refused, not sent (it answered a list or a different feed)`, async () => {
    await refused(tool, args, param, /must not be empty: give /);
  });
}

test('"." and ".." are refused: a URL reads them as a folder even when encoded', async () => {
  await refused("get_bill", { print_no: ".." }, "print_no", /must not be "\." or "\.\."/);
  await refused("get_law_section", { law_id: "EDN", location_id: "." }, "location_id");
  await refused("get_hearing_transcript", { filename: ".." }, "filename");
});

// ── Path characters stay inside their segment (#58) ───────────────────────────

test("get_bill: '../../laws/EDN' is one encoded segment, and the API's 400 comes back as an error, not a law", async () => {
  const urls = serveFixtures(() => "bill-X1-2025"); // the API's real answer to a print number outside its pattern
  const r = await callTool(KEY, "get_bill", { print_no: "../../laws/EDN", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/bills/2025/..%2F..%2Flaws%2FEDN");
  assert.equal(r.isError, true);
  assert.doesNotMatch(text(r), /lawVersion/);
});

test("get_bill: '?' and '#' cannot add a query or cut the path", async () => {
  const urls = serveFixtures(() => "bill-X1-2025");
  await callTool(KEY, "get_bill", { print_no: "S11?view=info", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/bills/2025/S11%3Fview%3Dinfo");
  // get_bill asks for view=no_fulltext itself (#53); nothing from the print number is added.
  assert.deepEqual(urls[0].searchParams.getAll("view"), ["no_fulltext"], "no view smuggled in");
  await callTool(KEY, "get_bill", { print_no: "S11#x", session_year: 2025 });
  assert.equal(urls[1].pathname, "/api/3/bills/2025/S11%23x");
});

test("get_bill_votes: 'S11/updates' does not reach the update feed", async () => {
  const urls = serveFixtures(() => "bill-X1-2025");
  const r = await callTool(KEY, "get_bill_votes", { print_no: "S11/updates", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/bills/2025/S11%2Fupdates");
  assert.equal(r.isError, true);
});

test("get_law_section: '6233/updates' does not reach the update feed; the API's 404 is the answer", async () => {
  const urls = serveFixtures(() => "law-EDN-99999");
  const r = await callTool(KEY, "get_law_section", { law_id: "EDN", location_id: "6233/updates" });
  assert.equal(urls[0].pathname, "/api/3/laws/EDN/6233%2Fupdates");
  assert.equal(r.isError, true);
  assert.match(text(r), /HTTP 404/);
});

test("get_law_tree: a '/' in the law ID stays in its segment", async () => {
  const urls = serveFixtures(() => "law-EDN-99999");
  await callTool(KEY, "get_law_tree", { law_id: "EDN/6233" });
  assert.equal(urls[0].pathname, "/api/3/laws/EDN%2F6233");
});

test("identifiers are trimmed: ' S11 ' asks for S11 and gets the recorded bill", async () => {
  const urls = serveFixtures(() => "bill-S11-2025-default");
  const r = await callTool(KEY, "get_bill", { print_no: " S11 ", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/bills/2025/S11");
  assert.equal(r.isError, undefined);
  assert.equal(JSON.parse(r.content[0].text).basePrintNo, "S11");
});

test("a committee name with spaces and a comma is still one segment", async () => {
  const urls = serveFixtures(() => "committee-2025-senate-Finance");
  await callTool(KEY, "get_committee", { committee_name: "Cultural Affairs, Tourism, Parks and Recreation", chamber: "senate", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/committees/2025/senate/Cultural%20Affairs%2C%20Tourism%2C%20Parks%20and%20Recreation");
});

test("valid identifiers still work: a law section and a floor transcript by its listed date and time", async () => {
  let urls = serveFixtures(() => "law-EDN-6233");
  let r = await callTool(KEY, "get_law_section", { law_id: "edn", location_id: "6233" });
  assert.equal(urls[0].pathname, "/api/3/laws/EDN/6233", "the law ID is upper-cased: the API's law IDs are case-sensitive (recorded: /laws/edn is a 404)");
  assert.equal(r.isError, undefined);
  mock.restoreAll();
  urls = serveFixtures(() => "transcript-2025-06-12T13:38");
  r = await callTool(KEY, "get_floor_transcript", { date_time: "2025-06-12T13:38" });
  assert.equal(urls[0].pathname, "/api/3/transcripts/2025-06-12T13%3A38");
  assert.equal(r.isError, undefined);
});

// ── Whole numbers (#64) ───────────────────────────────────────────────────────

const NUMBER_CASES = [
  ["get_bill", { print_no: "S11", session_year: 2025.5 }, "session_year", /whole four-digit year/],
  ["get_bill", { print_no: "S11", session_year: -1 }, "session_year", /whole four-digit year/],
  ["get_bill", { print_no: "S11", session_year: 99999 }, "session_year", /whole four-digit year/],
  ["get_bill", { print_no: "S11", session_year: 25 }, "session_year", /whole four-digit year/],
  ["get_bill", { print_no: "S11", session_year: "2025" }, "session_year", /whole four-digit year/],
  ["list_bills", { session_year: 2025.1 }, "session_year", /whole four-digit year/],
  ["search_bills", { term: "x", session_year: 0 }, "session_year", /whole four-digit year/],
  ["list_calendars", { year: 2025.5 }, "year", /whole four-digit year/],
  ["get_calendar", { year: 2025, calendar_no: -1 }, "calendar_no", /whole number, 0 or more/],
  ["get_calendar", { year: 2025, calendar_no: 1.5 }, "calendar_no", /whole number, 0 or more/],
  ["get_agenda", { year: 2025, agenda_no: 1.5 }, "agenda_no", /whole number, 0 or more/],
  ["get_agenda", { year: -2025, agenda_no: 1 }, "year", /whole four-digit year/],
  ["get_member", { member_id: 384.5, chamber: "senate" }, "member_id", /whole number, 0 or more/],
  ["get_member", { member_id: -5, chamber: "senate" }, "member_id", /whole number, 0 or more/],
  ["list_members", { chamber: "senate", session_year: 1e10 }, "session_year", /whole four-digit year/],
  ["list_floor_transcripts", { year: 2025.5 }, "year", /whole four-digit year/],
  ["search", { term: "x", session_year: 20.25 }, "session_year", /whole four-digit year/],
];

for (const [tool, args, param, pattern] of NUMBER_CASES) {
  test(`${tool}: ${param} ${JSON.stringify(args[param])} is refused with a sentence, not sent`, async () => {
    await refused(tool, args, param, pattern);
  });
}

test("an even session year is still allowed: the API reads 2026 as the 2025 session", async () => {
  const urls = serveFixtures(() => "bill-S11-2025-default");
  const r = await callTool(KEY, "get_bill", { print_no: "S11", session_year: 2026 });
  assert.equal(urls[0].pathname, "/api/3/bills/2026/S11");
  assert.equal(r.isError, undefined);
});

test("the old failure, for the record: the API's own answer to a fractional year is 'No API endpoint matches this path'", async () => {
  // Recorded live 2026-12-09 (bill-S1-session-frac.json). This is what a 2025.5 used to reach.
  const { fixture } = await import("./helpers/fixtures.js");
  const f = fixture("bill-S1-session-frac");
  assert.equal(f.status, 404);
  assert.match(f.body.message, /No API endpoint matches this path/);
});

test("member 0 and calendar 0 are whole numbers and go to the API, which answers for itself", async () => {
  const urls = serveFixtures(() => "member-2025-384");
  await callTool(KEY, "get_member", { member_id: 0, chamber: "senate", session_year: 2025 });
  assert.equal(urls[0].pathname, "/api/3/members/2025/0");
});
