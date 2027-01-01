// search_remarks (#126) with no transcript text in the copy: the Senate's search, then the
// matching transcripts read whole (recorded 2026-12-13: transcripts-2025-search-krueger-workers and
// -2026-, trimmed to the transcript saved for the tests; transcript-2025-06-12T13:38-speakers). And
// the keyless answer. The members are constructed.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-remarks-live-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { fixture, serveFixtures } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    INSERT INTO floor_transcripts VALUES ('2025-06-12T13:38', 2025, 0, '{"dateTime":"2025-06-12T13:38"}');
  `);
  db.prepare("INSERT INTO members VALUES (401, 2025, 'SENATE', 'KRUEGER', 28, ?, 'Liz Krueger')").run(JSON.stringify({ memberId: 401, chamber: "SENATE", fullName: "Liz Krueger", shortName: "KRUEGER", districtCode: 28, incumbent: true }));
  db.prepare("INSERT INTO members VALUES (625, 2025, 'ASSEMBLY', 'BARRETT', 106, ?, 'Didi Barrett')").run(JSON.stringify({ memberId: 625, chamber: "ASSEMBLY", fullName: "Didi Barrett", shortName: "BARRETT", districtCode: 106, incumbent: true }));
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

const route = (u) => {
  const p = decodeURIComponent(u.pathname.replace(/^\/api\/3/, ""));
  if (p === "/transcripts/2025/search") return "transcripts-2025-search-krueger-workers";
  if (p === "/transcripts/2026/search") return "transcripts-2026-search-krueger-workers";
  if (p === "/transcripts/2025-06-12T13:38") return "transcript-2025-06-12T13:38-speakers";
  return null;
};

test("live: the search finds the transcripts, the newest are read whole, and only the member's own turns come back", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool("test-key", "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025, topic: "workers", kind: "floor" });
  assert.equal(r.isError, undefined, text(r));
  assert.deepEqual(urls.map((u) => decodeURIComponent(u.pathname)), ["/api/3/transcripts/2026/search", "/api/3/transcripts/2025/search", "/api/3/transcripts/2025-06-12T13:38"]);
  assert.equal(urls[0].searchParams.get("term"), '"SENATOR KRUEGER" AND workers');
  const p = payload(r);
  assert.equal(p.items.length, 1);
  assert.equal(p.items[0].speaker_label, "SENATOR KRUEGER");
  assert.match(p.items[0].passage, /laying off existing workers/);
  assert.equal(p.total, undefined, "live: more transcripts matched than were read, so no total");
  assert.match(p.answered_from.senate_floor, /Open Legislation API/);
  assert.match(footer(r), /Fetched from the source/);
});

test("no session_year: the year hint only when the search worked and found nothing, never after a failure or past the last page", { skip }, async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-06-20T12:00:00-04:00") });
  try {
    const ask = async (more) => footer(await callTool("test-key", "search_remarks", { member_id: 401, chamber: "senate", kind: "floor", topic: "workers", ...more }));
    const HINT = /Try another year/;
    const api = (reply) => mock.method(globalThis, "fetch", async (u) => reply(String(u)));
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
    let m = api(() => json({ success: false, message: "down" }, 503));
    assert.doesNotMatch(await ask({}), HINT, "the search failed");
    m.mock.restore();
    const one = { success: true, total: 1, offsetStart: 1, offsetEnd: 1, limit: 25, result: { size: 1, items: [{ result: { dateTime: "2026-02-02T12:00", sessionType: "Regular Session" } }] } };
    const none = { success: true, total: 0, offsetStart: 0, offsetEnd: 0, limit: 25, result: { size: 0, items: [] } };
    m = api((u) => (/2026\/search/.test(u) ? json(one) : /search/.test(u) ? json(none) : json({ success: false, message: "down" }, 503)));
    assert.doesNotMatch(await ask({}), HINT, "a matching transcript could not be read");
    m.mock.restore();
    const floor = fixture("transcript-2025-06-12T13:38-speakers").body;
    const found = { ...one, result: { size: 1, items: [{ result: { dateTime: "2025-06-12T13:38", sessionType: "Regular Session" } }] } };
    m = api((u) => (/2025\/search/.test(u) ? json(found) : /search/.test(u) ? json(none) : json(floor)));
    assert.match(await ask({}), /all there are/);
    assert.doesNotMatch(await ask({ offset: 50 }), HINT, "past the last page");
    m.mock.restore();
    api(() => json(none));
    assert.match(await ask({}), HINT, "searched, and nothing there");
  } finally {
    mock.timers.reset();
  }
});

test("no key and no transcript text: says why, with no request", { skip }, async () => {
  const urls = serveFixtures(route);
  const p = payload(await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025 }));
  assert.equal(urls.length, 0);
  assert.deepEqual(p.items, []);
  assert.equal(p.answered_from.senate_floor, "not available");
  assert.match(p.betanyc.note, /no transcript text for 2025 and 2026, and there is no API key/);
});

test("an Assembly member with no Assembly transcripts in the copy: says so", { skip }, async () => {
  const p = payload(await callTool("test-key", "search_remarks", { member_id: 625, chamber: "assembly", session_year: 2025, kind: "floor" }));
  assert.equal(p.answered_from.assembly_floor, "not available");
  assert.match(p.betanyc.note, /holds no Assembly transcript text/);
});
