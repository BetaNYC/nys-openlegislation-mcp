// Finder coverage per kind, calendar year and day (#202, H9). Pinning tests discussion_fallback,
// remarks_fallback and day_fallback from the 2026-12-22 session review.
//
// The local copy here holds Senate floor text for calendar year 2027 only, a 2027 hearing listing
// with text and one without, and a 2028 hearing listing without text (metadata only). One year's
// text must not stop the live search for the other year, a listing without text is not coverage,
// and one day's row must not stop the live list for another day. API replies are the recorded
// empty search answer (test/fixtures/live/transcripts-2026-search-empty) and the recorded 2025
// transcript list (transcripts-2025-list) with one item's date changed to 2027-01-06; the
// transcript texts are constructed. No network.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-coverage-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_SENATE_VIDEO;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { fixture, reply } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";

const FLOOR_TEXT = [
  "                                   1",
  " 1                 THE SECRETARY:   Calendar Number",
  " 2    12, Senate Print 1, by Senator Krueger.",
  " 3                 SENATOR KRUEGER:   Thank you, Madam",
  " 4    President. This budget bill funds the transit system.",
].join("\r\n\r\n");
const HEARING_TEXT = "1  SENATOR KRUEGER:  We are here on Senate Bill 1, the budget.";

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
  `);
  const floor = db.prepare("INSERT INTO floor_transcripts VALUES (?, ?, ?, ?)");
  floor.run("2027-01-05T15:00", 2027, 1, JSON.stringify({ dateTime: "2027-01-05T15:00", sessionType: "Regular Session", text: FLOOR_TEXT }));
  const hearing = db.prepare("INSERT INTO hearing_transcripts VALUES (?, ?, ?, ?)");
  hearing.run("h-2027-a.txt", 2027, 1, JSON.stringify({ filename: "h-2027-a.txt", title: "Budget hearing A", date: "2027-01-20", text: HEARING_TEXT }));
  hearing.run("h-2027-b.txt", 2027, 0, JSON.stringify({ filename: "h-2027-b.txt", title: "Budget hearing B", date: "2027-01-27" }));
  hearing.run("h-2028-a.txt", 2028, 0, JSON.stringify({ filename: "h-2028-a.txt", title: "Budget hearing 2028", date: "2028-01-21" }));
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { findSenate } = await import("../dist/billDiscussion.js");
const { findRemarks } = await import("../dist/remarks.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

/** The recorded 2025 list, as if the Senate had posted a 2027-01-06 transcript. */
function list2027() {
  const f = fixture("transcripts-2025-list");
  const body = structuredClone(f.body);
  body.result.items = [{ dateTime: "2027-01-06T12:00", sessionType: "Regular Session" }];
  body.total = 1;
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}
const failed = () => ({ ok: false, status: 500, headers: new Headers(), json: async () => ({}), text: async () => "upstream broke" });

/** Mock fetch with a function from URL to reply; returns the paths asked. */
function serve(fn) {
  const asked = [];
  mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(String(url));
    asked.push(u.pathname.replace(/^\/api\/3/, ""));
    const r = fn(u);
    if (!r) throw new Error(`no reply for ${u}`);
    return typeof r === "string" ? reply(r) : r;
  });
  return asked;
}
const emptySearch = (u) => (/\/search$/.test(u.pathname) ? "transcripts-2026-search-empty" : null);

// ── discussion_fallback ───────────────────────────────────────────────────────

test("discussion_fallback: local floor text for 2027 does not stop the live search for 2028; a year's listing without text is not coverage", { skip }, async () => {
  const asked = serve(emptySearch);
  const found = await findSenate(KEY, "S1", 2027);
  assert.ok(asked.includes("/transcripts/2028/search"), `asked: ${asked.join(", ")}`);
  assert.ok(!asked.includes("/transcripts/2027/search"), "2027 floor is fully covered by the local copy");
  // Hearings: 2027 has one listing with text and one without, 2028 a listing without text.
  assert.ok(asked.includes("/hearings/2027/search"), "a 2027 hearing listing without text is a gap");
  assert.ok(asked.includes("/hearings/2028/search"), "metadata only is not coverage");
  assert.equal(found.floor.hits.length, 1);
  // This copy records no transcript date, so its "complete" 2027 is labeled (#177 review).
  assert.deepEqual(found.floor.coverage, { 2027: "local copy (date unknown)", 2028: "Open Legislation API search" });
  assert.match(found.floor.note, /2027.*local copy/);
  assert.match(found.floor.note, /2028.*Senate's transcript search/);
});

test("discussion_fallback through the tool: mixed coverage is named in answered_from and the notes, with the local hit kept", { skip }, async () => {
  serve(emptySearch);
  const p = payload(await callTool(KEY, "find_bill_discussion", { print_no: "S1", session_year: 2027 }));
  // 2027 from the copy, which records no transcript date (#177 review), 2028 from the live search.
  assert.equal(p.senate.answered_from.floor, "local copy and Open Legislation API search (local copy date unknown)");
  assert.equal(p.senate.floor.length, 1);
  assert.equal(p.senate.floor[0].dateTime, "2027-01-05T15:00");
  assert.match(p.senate.notes.join(" "), /2028/);
});

test("discussion, no key: the local 2027 hit is given, and the answer says 2028 and the 2027 listing without text were not searched", { skip }, async () => {
  const asked = serve(() => null);
  const p = payload(await callTool(null, "find_bill_discussion", { print_no: "S1", session_year: 2027 }));
  assert.equal(asked.length, 0);
  assert.equal(p.senate.floor.length, 1);
  assert.equal(p.senate.answered_from.floor, "local copy (partial)");
  const notes = p.senate.notes.join(" ");
  assert.match(notes, /floor: .*2028.*not searched/);
  assert.match(notes, /hearing: .*1 of the 2 hearing transcripts listed for 2027 have no text/);
  assert.match(notes, /NYS_LEGISLATION_API_KEY/);
});

test("discussion, live failure: the 2028 search fails, the local 2027 hit stays and the failure is said", { skip }, async () => {
  serve((u) => (u.pathname.includes("/2028/") ? failed() : emptySearch(u)));
  const p = payload(await callTool(KEY, "find_bill_discussion", { print_no: "S1", session_year: 2027 }));
  assert.equal(p.senate.floor.length, 1);
  assert.match(p.senate.notes.join(" "), /2028.*did not answer/);
  assert.ok(!/test-key/.test(JSON.stringify(p)));
});

// ── remarks_fallback ──────────────────────────────────────────────────────────

test("remarks_fallback: local floor text for 2027 does not stop the live search for 2028", { skip }, async () => {
  const asked = serve(emptySearch);
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.ok(asked.includes("/transcripts/2028/search"), `asked: ${asked.join(", ")}`);
  assert.ok(!asked.includes("/transcripts/2027/search"));
  assert.equal(found.remarks.length, 1, "the local 2027 turn is kept");
  assert.equal(found.local, true);
  assert.equal(found.live, true);
  assert.match(found.answered_from.senate_floor, /local copy.*Open Legislation API/);
});

test("remarks, no key: the local 2027 turn, and a note that 2028 was not searched", { skip }, async () => {
  const asked = serve(() => null);
  const found = await findRemarks(null, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor", "hearing"] });
  assert.equal(asked.length, 0);
  assert.equal(found.remarks.length, 2);
  const notes = found.notes.join(" ");
  assert.match(notes, /floor.*2028.*not searched/);
  assert.match(notes, /hearing.*1 of the 2 .*2027.*no text/);
});

test("remarks, live failure: the local turn stays and the failed year is said", { skip }, async () => {
  serve((u) => (u.pathname.includes("/2028/") ? failed() : emptySearch(u)));
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.equal(found.remarks.length, 1);
  assert.match(found.notes.join(" "), /2028.*did not answer/);
});

// ── day_fallback ──────────────────────────────────────────────────────────────

test("day_fallback: a Jan 5 row in the copy does not stop the Senate's list for Jan 6", { skip }, async () => {
  const asked = serve((u) => (u.pathname === "/api/3/transcripts/2027" ? list2027() : null));
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" }));
  assert.ok(asked.includes("/transcripts/2027"));
  assert.equal(p.events.length, 1);
  assert.ok(p.events[0].record.some((r) => r.tool?.arguments?.date_time === "2027-01-06T12:00"));
});

test("day, local row for the day: no request for the list", { skip }, async () => {
  const asked = serve(() => null);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-05", chamber: "senate", kind: "floor_session" }));
  assert.equal(asked.length, 0);
  assert.equal(p.events.length, 1);
});

test("day, no key: the copy has 2027 rows but none for Jan 6; the answer says the copy may be behind", { skip }, async () => {
  const asked = serve(() => null);
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" }));
  assert.equal(asked.length, 0);
  assert.match(p.betanyc?.notes?.join?.(" ") ?? JSON.stringify(p), /no floor transcript for 2027-01-06.*latest it lists is 2027-01-05/);
});

test("day, live failure: the list fails and the answer says so instead of saying nothing happened", { skip }, async () => {
  serve(() => failed());
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" }));
  assert.match(JSON.stringify(p), /Senate's transcript list did not answer/);
});

test("bill video, floor days: a day missing from the copy's list is asked of the Senate's list for that year", { skip }, async () => {
  const { findBillVideoFloorRows } = await import("../dist/videoFinder.js");
  const asked = serve((u) => (u.pathname === "/api/3/transcripts/2027" ? list2027() : null));
  const r = await findBillVideoFloorRows(KEY, ["2027-01-05", "2027-01-06"]);
  assert.deepEqual(asked, ["/transcripts/2027"]);
  assert.deepEqual(r.rows.map((x) => x.dateTime).sort(), ["2027-01-05T15:00", "2027-01-06T12:00"]);
  const none = await findBillVideoFloorRows(null, ["2027-01-05", "2027-01-06"]);
  assert.deepEqual(none.rows.map((x) => x.dateTime), ["2027-01-05T15:00"]);
  assert.deepEqual(none.missingDays, ["2027-01-06"]);
});

test("remarks, a matching transcript that fails to load: the others stay, the failure is said", { skip }, async () => {
  const f = fixture("transcripts-2025-search-krueger-workers");
  const body = structuredClone(f.body);
  body.result.items = body.result.items.slice(0, 1).map((it) => ({ ...it, result: { ...it.result, dateTime: "2028-01-10T11:00" } }));
  body.total = 1;
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2028/search") return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
    if (u.pathname.startsWith("/api/3/transcripts/2028-01-10")) return failed();
    return null;
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.equal(found.remarks.length, 1, "the local 2027 turn stays");
  assert.match(found.notes.join(" "), /did not return 1 matching transcript\(s\): 2028-01-10T11:00 \(HTTP 500\)/);
});

// ── Review round 1 ────────────────────────────────────────────────────────────

test("day, every live source failing: the local floor session stays and each failed source is named", { skip }, async () => {
  serve(() => failed());
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-05", chamber: "senate" }));
  assert.equal(p.events.filter((e) => e.kind === "floor_session").length, 1);
  const notes = p.notes.join(" ");
  assert.match(notes, /committee meetings.*did not answer \(HTTP 500\)/);
  assert.match(notes, /hearing.*did not answer \(HTTP 500\)/);
});

test("remarks: a failed whole-transcript read marks that year partial", { skip }, async () => {
  const f = fixture("transcripts-2025-search-krueger-workers");
  const body = structuredClone(f.body);
  body.result.items = body.result.items.slice(0, 1).map((it) => ({ ...it, result: { ...it.result, dateTime: "2028-01-10T11:00" } }));
  body.total = 1;
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2028/search") return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
    if (u.pathname.startsWith("/api/3/transcripts/2028-01-10")) return failed();
    return null;
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.match(found.answered_from.senate_floor, /\(partial\)$/);
  assert.doesNotMatch(found.notes.join(" "), /were read\. For older/);
});

test("discussion, mixed year: when the API's first matches are all transcripts the copy already has, the next page is asked", { skip }, async () => {
  const f = fixture("hearings-2025-search-s8583");
  const mk = (filename, hl, total) => {
    const body = structuredClone(f.body);
    body.result.items = [{ ...body.result.items[0], result: { ...body.result.items[0].result, filename, date: "2027-01-27" }, highlights: { text: [hl] } }];
    body.total = total;
    return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
  };
  const asked = [];
  serve((u) => {
    if (u.pathname === "/api/3/hearings/2027/search") {
      asked.push(u.searchParams.get("offset"));
      return (u.searchParams.get("offset") ?? "1") === "1" ? mk("h-2027-a.txt", "Senate Bill <em>1</em>", 2) : mk("h-2027-b.txt", "on Senate Bill <em>1</em> today", 2);
    }
    return emptySearch(u);
  });
  const found = await findSenate(KEY, "S1", 2027);
  assert.ok(found.hearings.hits.some((h) => h.record.filename === "h-2027-b.txt"), `asked offsets ${asked.join(",")}`);
});

// ── Review round 2 (these change the copy: they run last) ─────────────────────

const ok = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
function searchBody(items, total) {
  const body = structuredClone(fixture("transcripts-2025-search-s6953").body);
  body.result.items = items.map(([dateTime, hl]) => ({ result: { dateTime, sessionType: "Regular Session" }, rank: 1, highlights: { text: [hl] } }));
  body.result.size = items.length;
  body.total = total;
  return ok(body);
}
function transcriptBody(dateTime, text) {
  const body = structuredClone(fixture("transcript-2025-06-12T13:38").body);
  body.result = { ...body.result, dateTime, text };
  return ok(body);
}

test("bill video, a live mention at a sitting the copy does not list: it gets its own sitting, and unread matches are said", { skip }, async () => {
  const db = new Database(CORPUS);
  db.prepare("INSERT INTO floor_transcripts VALUES ('2027-02-01T11:00', 2027, 0, ?)").run(JSON.stringify({ dateTime: "2027-02-01T11:00", sessionType: "Regular Session" }));
  db.close();
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2027/search") return searchBody([["2027-01-05T18:00", "Calendar Number 3, Senate Print <em>1</em>"]], 15);
    if (/\/search$/.test(u.pathname)) return "transcripts-2026-search-empty";
    return failed();
  });
  const p = payload(await callTool(KEY, "find_bill_video", { print_no: "S1", session_year: 2027 }));
  const day = p.events.filter((e) => e.chamber === "senate" && e.kind === "floor_session" && e.date === "2027-01-05");
  const evening = day.find((e) => e.sitting?.date_time === "2027-01-05T18:00");
  assert.ok(evening, JSON.stringify(day.map((e) => e.sitting)));
  assert.ok(evening.what_happened.includes("Named in the floor transcript"));
  assert.match(p.notes.join(" "), /more matches were left unread/);
});

test("remarks, mixed year: past a page of matches the copy holds, and a partial read keeps both sources named", { skip }, async () => {
  const pages = [];
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2027/search") {
      const off = u.searchParams.get("offset") ?? "1";
      pages.push(off);
      return off === "1"
        ? searchBody([["2027-01-05T15:00", "SENATOR KRUEGER"]], 3)
        : searchBody([["2027-02-01T11:00", "SENATOR KRUEGER"], ["2027-02-02T11:00", "SENATOR KRUEGER"]], 3);
    }
    if (decodeURIComponent(u.pathname).startsWith("/api/3/transcripts/2027-02-01T11:00")) return transcriptBody("2027-02-01T11:00", "1  SENATOR KRUEGER:  On the budget, thank you.");
    if (/\/search$/.test(u.pathname)) return "transcripts-2026-search-empty";
    return failed();
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.ok(pages.length >= 2, `pages: ${pages.join(",")}`);
  assert.ok(found.remarks.some((r) => r.date === "2027-02-01T11:00"));
  assert.match(found.answered_from.senate_floor, /^local copy and Open Legislation API.*\(partial\)$/);
});

test("source lines, one live and one local: passages are said to be picked only by the source that gave them", { skip }, async () => {
  const lines = (r) => { const t = r.content.map((c) => c.text).join("\n").split("\n").filter((l) => l.startsWith("BetaNYC modified this data")); return { live: t.find((l) => /as the Senate's Open Legislation API returns it/.test(l)), local: t.find((l) => /saved and indexed on this machine/.test(l)) }; };
  const member = { memberId: 1, shortName: "KRUEGER", fullName: "L Krueger", chamber: "SENATE", sessionYear: 2027, districtCode: 28 };
  const calls = [["search_remarks", { member_id: 1, chamber: "senate", session_year: 2027, kind: "floor", topic: "transit" }], ["find_bill_discussion", { print_no: "S1", session_year: 2027 }]];
  for (const [tool, args] of calls) {
    // The copy has a passage; the live search finds nothing.
    serve((u) => (/\/members\//.test(u.pathname) ? ok({ success: true, message: "", responseType: "member", result: member }) : /\/search$/.test(u.pathname) ? emptySearch(u) : failed()));
    const { live, local } = lines(await callTool(KEY, tool, args));
    assert.ok(live && local, tool);
    assert.match(local, /picked out the passages/, tool);
    assert.doesNotMatch(live, /picked out the passages/, tool);
  }
});

// #177 review (D, LOW): a year the copy covers "fully" is full only as of the copy's date. A year
// not over by then is labeled with that date (or "date unknown"), never plain "local copy".
test("coverage: a fully covered year that was not over when the copy was made carries the copy's as-of date", async () => {
  const { planYears, yearSource, overallSource } = await import("../dist/coverage.js");
  const local = { coverage: { 2025: { listed: 2, withText: 2 }, 2026: { listed: 1, withText: 1 }, 2027: { listed: 1, withText: 1 } } };
  const src = (asOf) => planYears([2025, 2026, 2027], local, null, asOf).map((p) => yearSource(p, false));
  assert.deepEqual(src("2027-01-10"), ["local copy", "local copy", "local copy (as of 2027-01-10)"]);
  assert.deepEqual(src(null), ["local copy (date unknown)", "local copy (date unknown)", "local copy (date unknown)"]);
  assert.equal(overallSource(["local copy", "local copy (as of 2027-01-10)"]), "local copy (as of 2027-01-10)");
  assert.equal(overallSource(["local copy (as of 2027-01-10)", "Open Legislation API search"]), "local copy and Open Legislation API search (local copy as of 2027-01-10)");
  assert.equal(overallSource(["local copy (as of 2027-01-10)", "not searched"]), "local copy (partial)");
  assert.equal(overallSource(["local copy (date unknown)"]), "local copy (date unknown)");
});

test("coverage through the tool: the copy's transcript date labels a year it covers", { skip }, async () => {
  const db = new Database(CORPUS);
  db.prepare("INSERT OR REPLACE INTO sync_state VALUES ('fresh_at_floor_transcripts', '2027-01-10T06:00:00-05:00')").run();
  db.close();
  try {
    // The copy's transcript date, read as a New York date (an earlier test gave 2027 a listing
    // without text, so the year itself is partial here; planYears is checked above).
    const { copyDate } = await import("../dist/coverage.js");
    assert.equal(await copyDate("floor_transcripts"), "2027-01-10");
    assert.equal(await copyDate("hearing_transcripts"), null, "no hearing transcript date recorded");
  } finally {
    const d2 = new Database(CORPUS);
    d2.prepare("DELETE FROM sync_state WHERE key = 'fresh_at_floor_transcripts'").run();
    d2.close();
  }
});

// #177 review round 2 (D, MED): each kind of local evidence reports its own as-of date. A
// hearing copy from Feb 1 is never shown as current through the floor copy's later date.
test("bill video: local floor and hearing evidence each carry their own copy's date", { skip }, async () => {
  const db = new Database(CORPUS);
  db.prepare("INSERT OR REPLACE INTO sync_state VALUES ('fresh_at_floor_transcripts', '2026-12-01T06:00:00-05:00')").run();
  db.prepare("INSERT OR REPLACE INTO sync_state VALUES ('fresh_at_hearing_transcripts', '2026-02-01T06:00:00-05:00')").run();
  db.close();
  try {
    serve(() => null);
    const out = text(await callTool(null, "find_bill_video", { print_no: "S1", session_year: 2027 }));
    const [, footer] = out.split("\n\n---\n");
    const lines = footer.split("\n");
    const hearingLine = lines.find((l) => /hearing transcripts/i.test(l) && /Open Legislation/.test(l));
    const floorLine = lines.find((l) => /floor transcripts/i.test(l) && /Open Legislation/.test(l));
    assert.ok(hearingLine, footer);
    assert.ok(floorLine, footer);
    assert.match(hearingLine, /2026-02-01/);
    assert.doesNotMatch(hearingLine, /2026-12-01/);
    assert.match(floorLine, /2026-12-01/);
  } finally {
    const d2 = new Database(CORPUS);
    d2.prepare("DELETE FROM sync_state WHERE key IN ('fresh_at_floor_transcripts', 'fresh_at_hearing_transcripts')").run();
    d2.close();
  }
});

test("remarks with until: a page of matches after the cutoff does not hide an eligible one on the next page", { skip }, async () => {
  const pages = [];
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2028/search") {
      const off = u.searchParams.get("offset") ?? "1";
      pages.push(off);
      return off === "1"
        ? searchBody([["2028-03-10T11:00", "SENATOR KRUEGER"], ["2028-03-11T11:00", "SENATOR KRUEGER"]], 3)
        : searchBody([["2028-01-12T11:00", "SENATOR KRUEGER"]], 3);
    }
    if (decodeURIComponent(u.pathname).startsWith("/api/3/transcripts/2028-01-12T11:00")) return transcriptBody("2028-01-12T11:00", "1  SENATOR KRUEGER:  On the budget, in January.");
    if (decodeURIComponent(u.pathname).startsWith("/api/3/transcripts/2027-02-01T11:00")) return transcriptBody("2027-02-01T11:00", "");
    if (/\/search$/.test(u.pathname)) return "transcripts-2026-search-empty";
    return failed();
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"], until: "2028-02-28" });
  assert.ok(pages.length >= 2, `pages: ${pages.join(",")}`);
  assert.ok(found.remarks.some((r) => r.date === "2028-01-12T11:00"));
  assert.equal(found.more, false, "the search was read to its end, so nothing is said to be unread");
});

test("remarks: a transcript answer with no text is unread, not a transcript without the member's turns", { skip }, async () => {
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2028/search") return searchBody([["2028-01-20T11:00", "SENATOR KRUEGER"]], 1);
    if (decodeURIComponent(u.pathname).startsWith("/api/3/transcripts/2028-01-20T11:00")) return transcriptBody("2028-01-20T11:00", null);
    if (/\/search$/.test(u.pathname)) return "transcripts-2026-search-empty";
    return failed();
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"] });
  assert.match(found.notes.join(" "), /2028-01-20T11:00 \(no text in the answer\)/);
  assert.match(found.answered_from.senate_floor, /\(partial\)$/);
});

test("bill video floor rows: the Senate's year list fills every asked day, not only the missing one", { skip }, async () => {
  const { findBillVideoFloorRows } = await import("../dist/videoFinder.js");
  serve((u) => {
    if (u.pathname !== "/api/3/transcripts/2027") return null;
    const body = structuredClone(fixture("transcripts-2025-list").body);
    body.result.items = [{ dateTime: "2027-01-06T12:00", sessionType: "Regular Session" }, { dateTime: "2027-01-05T18:00", sessionType: "Extraordinary Session" }];
    body.total = 2;
    return ok(body);
  });
  const r = await findBillVideoFloorRows(KEY, ["2027-01-05", "2027-01-06"]);
  assert.deepEqual(r.rows.map((x) => x.dateTime).sort(), ["2027-01-05T15:00", "2027-01-05T18:00", "2027-01-06T12:00"]);
});

test("discussion: a search that answers its first page and fails its second keeps both sources named", { skip }, async () => {
  const f = fixture("hearings-2025-search-s8583");
  const page1 = structuredClone(f.body);
  page1.result.items = [{ ...page1.result.items[0], result: { ...page1.result.items[0].result, filename: "h-2027-a.txt", date: "2027-01-20" }, highlights: { text: ["Senate Bill <em>1</em>"] } }];
  page1.total = 5;
  serve((u) => {
    if (u.pathname === "/api/3/hearings/2027/search") return (u.searchParams.get("offset") ?? "1") === "1" ? ok(page1) : failed();
    return emptySearch(u);
  });
  const found = await findSenate(KEY, "S1", 2027);
  assert.equal(found.hearings.coverage[2027], "local copy and Open Legislation API search (partial)");
  assert.match(found.hearings.note, /2027: .*stopped answering part way \(HTTP 500\), so more matches from this year may be missing/);
});

test("remarks: matches left after three pages of the Senate's search are said", { skip }, async () => {
  let pages = 0;
  serve((u) => {
    if (u.pathname === "/api/3/transcripts/2028/search") {
      pages++;
      return searchBody([[`2028-03-1${pages}T11:00`, "SENATOR KRUEGER"]], 9); // each page is after `until`
    }
    if (/\/search$/.test(u.pathname)) return "transcripts-2026-search-empty";
    return failed();
  });
  const found = await findRemarks(KEY, { chamber: "senate", shortName: "KRUEGER", session: 2027, kinds: ["floor"], until: "2028-02-28" });
  assert.equal(pages, 3);
  assert.equal(found.more, true);
  assert.match(found.notes.join(" "), /more matches for 2028 were left unread after three pages of the Senate's search/);
});
