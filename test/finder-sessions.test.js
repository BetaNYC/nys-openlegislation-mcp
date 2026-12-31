// Bill mentions keep to their Legislature, a chamberless mention is not a confirmed hit, a joint
// hearing is one record for either chamber (#200: H6, H8), and two sittings on one day stay two
// (#202: M4). Pinning tests historical_S1, ambiguous_bill, joint_hearing and distinct_sessions
// from the 2026-12-22 session review.
//
// Transcript texts and the joint budget hearing are constructed (the saved hearing calendar has
// no hearing with the Senate); they use the parsed shapes of scripts/assembly/parse. The Senate
// hearing search reply is the recorded hearings-2025-search-date-2025-11-18 with its title and
// date changed. No network.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-sessions-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_SENATE_VIDEO;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const AT = "2027-01-20T08:00:00-05:00";
const JOINT_TITLE = "Joint Legislative Budget Hearing: Transportation";
const VIDEO = "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=8&clip_id=9999";

if (Database) {
  const site = await import("../scripts/lib/assembly-site-store.js");
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
    INSERT INTO calendars VALUES (2027, 3, '2027-01-15', '{"year":2027,"calendarNumber":3}', 'summary');
    INSERT INTO calendars VALUES (2027, 4, '2027-02-03', '{"year":2027,"calendarNumber":4}', 'summary');
  `);
  const floor = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  const f = (dateTime, sessionType, text) => floor.run(dateTime, JSON.stringify({ dateTime, ...(sessionType ? { sessionType } : {}), text }));
  f("2027-01-13T11:00", "Regular Session", "SENATOR GIANARIS: We discussed S1-2025 last session, and Senate Bill 1 of 2025 before that.");
  f("2027-01-14T11:00", "Regular Session", "THE SECRETARY: Bill Number 1 was read.");
  f("2027-01-15T11:00", "Regular Session", "THE SECRETARY: Calendar Number 9, Senate Print 1, by Senator Krueger.");
  f("2027-01-06T10:00", "Regular Session", "Opening.");
  f("2027-01-06T18:00", "Extraordinary Session", "Extraordinary session.");
  f("2027-02-03T10:00", null, "No session type given.");
  f("2027-02-03T16:00", "Regular Session", "Second sitting.");
  site.ensureAssemblySchema(db);
  // The joint calendar lists both chambers; the Assembly committee page has the video (same story).
  site.storeHearingCalendar(db, { released: "2027-01-15", hearings: [{
    id: "hrg-9001", dateLabel: "Jan. 26", date: "2027-01-26",
    committees: ["Senate Finance Committee", "Assembly Standing Committee on Ways and Means"],
    chairs: [], joint: true, title: JOINT_TITLE, noticeUrl: "https://nyassembly.gov/comm/?id=1&sec=story&story=900001",
    storyId: 900001, place: "Hearing Room B, Legislative Office Building", time: "9:30 A.M.", invitationOnly: true,
  }, {
    id: "hrg-9002", dateLabel: "Jan. 27", date: "2027-01-27",
    committees: ["Senate Committee on Insurance", "Assembly Standing Committee on Insurance"],
    chairs: [], joint: true, title: "Joint Public Hearing: Housing Discrimination in Insurance", noticeUrl: "https://nyassembly.gov/comm/?id=2&sec=story&story=900002",
    storyId: 900002, place: "Hearing Room A, Legislative Office Building", time: "10:00 A.M.", invitationOnly: false,
  }] }, { observedAt: AT, sourceUrl: "https://nyassembly.gov/leg/?sh=hear" });
  site.storeCommitteeHearings(db, "asm-comm-1", [{
    subject: JOINT_TITLE, date: "2027-01-26", dateText: "January 26, 2027",
    noticeUrl: "https://nyassembly.gov/comm/?id=1&sec=story&story=900001", storyId: 900001, videoUrl: VIDEO,
  }], { observedAt: AT, sourceUrl: "https://nyassembly.gov/comm/?id=1&sec=hearings" });
  const state = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?)");
  for (const p of ["agendas", "hearings", "committee-hearings", "session-calendar", "calendars"]) state.run(site.fetchedAtKey(p), AT);
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const vfBill = await import("../dist/billDiscussion.js");
const { passagesIn, mentionsLoosely } = vfBill;
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });
const noNetwork = () => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); });

// ── H6: historical_S1, ambiguous_bill ─────────────────────────────────────────

test("historical_S1: a mention naming another Legislature's year is not this session's bill", () => {
  assert.deepEqual(passagesIn("We discussed S1-2025 last session.", "S", "1", { session: 2027 }), []);
  assert.deepEqual(passagesIn("We discussed S1-2025 last session.", "S", "1"), [], "an explicit year with no session given is not confirmed");
  assert.deepEqual(passagesIn("Senate Bill 1 of 2025 was signed.", "S", "1", { session: 2027 }), []);
  assert.equal(passagesIn("We take up S1-2027 today.", "S", "1", { session: 2027 }).length, 1);
  assert.equal(passagesIn("Carried over: S1-2026.", "S", "1", { session: 2025 }).length, 1, "2026 is the second year of the 2025-2026 Legislature");
  assert.equal(passagesIn("Senate Print 1, and S1-2025 before it.", "S", "1", { session: 2027 }).length, 1, "the plain mention still counts");
});

// #177 review (D, MED): a year said anywhere next to the number, not only glued after it.
test("historical_S1: a year after a comma, after 'from', or before the mention is not this session's bill", () => {
  for (const t of [
    "Senate Print 1, 2025 version, was different.",
    "Senate Bill 1 from 2025 was signed.",
    "Senate Bill 1 from the 2025 session was signed.",
    "We passed the 2025 Senate Bill 1 last term.",
    "We passed 2025's Senate Bill 1 last term.",
    "S1 in 2025 was vetoed.",
  ]) assert.deepEqual(passagesIn(t, "S", "1", { session: 2027 }), [], t);
  assert.equal(passagesIn("Senate Print 1, 2027 version, today.", "S", "1", { session: 2027 }).length, 1, "the bill's own session still counts");
  assert.equal(passagesIn("The 2027 Senate Bill 1 is before us.", "S", "1", { session: 2027 }).length, 1);
  assert.equal(passagesIn("Senate Print 1, by Senator Smith.", "S", "1", { session: 2027 }).length, 1, "a comma with no year is no year");
  assert.equal(passagesIn("Calendar Number 2025 Senate Print 1, by Senator Smith.", "S", "1", { session: 2027 }).length, 1, "a calendar number is not a year");
});

// #177 review round 2 (D, MED): session ranges, parenthesized years, any other-session year near.
test("historical_S1: a session range, a parenthesized year, or any other-session year near the mention blocks confirmation", () => {
  for (const t of [
    "The 2025-26 Senate Bill 1 was signed.",
    "The 2025-2026 Senate Bill 1 was signed.",
    "The 2025\u201326 session's Senate Bill 1 was signed.",
    "Senate Bill 1 (from 2025) was signed.",
    "Senate Bill 1 (2025-26) was signed.",
    "Senate Bill 1 (the 2025 version) was signed.",
    "Senate Bill 1, which we passed in June 2025, was signed.",
    "Back in 2025 Senator Smith carried Senate Bill 1 too.",
  ]) assert.deepEqual(passagesIn(t, "S", "1", { session: 2027 }), [], t);
  for (const t of [
    "The 2027-28 Senate Bill 1 is before us.",
    "Senate Bill 1 (2027) is before us.",
    "Senate Bill 1 (from 2028) is before us.",
    "Calendar Number 2025 Senate Print 1, by Senator Smith.",
    "Senate Bill 2025 and Senate Bill 1 are before us.",
    "In 2025 we tried. Today Senate Bill 1 is before us.",
  ]) assert.equal(passagesIn(t, "S", "1", { session: 2027 }).length, 1, t);
});

// #177 review round 3 (D, MED): only a year that attaches to the mention blocks it; any other
// year in the clause (a law cited, an effective date, a count) does not.
test("a year blocks only when it attaches to the mention, not when it is elsewhere in the clause", () => {
  for (const t of [
    "Senate Print 1234, by Senator Krueger, an act to amend Chapter 56 of the Laws of 2019.",
    "Senate Print 1234 takes effect in 2029.",
    "Senate Print 1234 extends the program through 2030.",
    "Since 1999 the state has waited, and Senate Print 1234 is before us.",
    "Senate Print 1234 funds 2025 units of housing.",
    "The budget in 2025 was late, and Senate Print 1234 is before the house.",
    "We closed the budget in 2025 Senate Print 1234 is before the house.",
  ]) assert.equal(passagesIn(t, "S", "1234", { session: 2027 }).length, 1, t);
  for (const t of [
    "The 2025 Senate Bill 1234 was signed.",
    "Senate Bill 1234 of 2025 was signed.",
    "Senate Bill 1234 from 2025 was signed.",
    "Senate Bill 1234 (from 2025) was signed.",
    "2025-26 Senate Bill 1234 was signed.",
    "Senate Print 1234, 2025 version, was signed.",
    "Senate Bill 1234, which we passed in June 2025, was signed.",
    "Back in 2025 Senator Smith carried Senate Bill 1234 too.",
  ]) assert.deepEqual(passagesIn(t, "S", "1234", { session: 2027 }), [], t);
});

// #177 review round 3 (D, MED): an initial or a one-letter word before S is not "U.S.".
test("an S after a one-letter sentence end or an initial is a Senate bill; U.S. 1 is not", () => {
  for (const [t, n] of [["The bill by Senator A. S. 1234 is before us.", "1234"], ["Sponsored by Liz K. S. 1234 today.", "1234"], ["We have Plan B. S1234 is next.", "1234"], ["A bill, e.g. S1234, is next.", "1234"]]) {
    assert.equal(passagesIn(t, "S", n, { session: 2027 }).length, 1, t);
  }
  assert.deepEqual(passagesIn("U.S. 1 is a highway.", "S", "1", { session: 2027 }), []);
});

// #177 review round 3 (D, HIGH): a dotted abbreviation glued to S or A ("P.S. 234", a school;
// "L.A. 2028") is never a chamber letter. One after a space ("A. S. 1234", "e.g. S1234") still is.
test("dotted abbreviations (P.S. 234, I.S. 318, L.A. 2028) are never bills", () => {
  for (const [t, c, n] of [["The children at P.S. 234 in Tribeca.", "S", "234"], ["I.S. 318 won again.", "S", "318"],
    ["M.S. 51 is closed.", "S", "51"], ["J.H.S. 123 students came.", "S", "123"], ["H.S. 560 is new.", "S", "560"],
    ["The L.A. 2028 Olympics.", "A", "2028"], ["She has an M.A. 10 years ago.", "A", "10"], ["The D.A. 5 times said no.", "A", "5"]]) {
    assert.deepEqual(passagesIn(t, c, n, { session: 2027 }), [], t);
  }
  for (const t of ["The bill by Senator A. S. 1234 is before us.", "A bill, e.g. S1234, is next.", "We have Plan B. S1234 is next."]) {
    assert.equal(passagesIn(t, "S", "1234", { session: 2027 }).length, 1, t);
  }
});

// #177 review round 2 (D, LOW): a quoted bill is a bill; "U.S. 1" is a highway.
test("a quoted S1 is a mention; U.S. 1 is not", () => {
  for (const t of ["We support 'S1' today.", "We support \u2018S1\u2019 today.", "We support \"S1\" today."]) {
    assert.equal(passagesIn(t, "S", "1", { session: 2027 }).length, 1, t);
  }
  for (const t of ["U.S. 1 is a highway.", "U. S. 1 is a highway.", "Route U.S.1 north."]) {
    assert.deepEqual(passagesIn(t, "S", "1", { session: 2027 }), [], t);
    assert.equal(mentionsLoosely(t, "S", "1"), false, t);
  }
});

// #177 review (D, MED): a letter, a space and a number is English as often as a bill ("it's 5").
test("everyday English with an S before a number is never a Senate bill", () => {
  for (const [t, n] of [["It's 5 o'clock already.", "5"], ["there's 10 percent left", "10"], ["the Senator's 1 amendment", "1"], ["It\u2019s 5 o'clock.", "5"], ["that's 1 vote short", "1"]]) {
    assert.deepEqual(passagesIn(t, "S", n, { session: 2027 }), [], t);
    assert.equal(mentionsLoosely(t, "S", n), false, t);
  }
  assert.equal(passagesIn("We take up S 5 today.", "S", "5", { session: 2027 }).length, 1, "a standalone S 5 still counts");
  assert.equal(passagesIn("We take up S5 today.", "S", "5", { session: 2027 }).length, 1);
});

test("ambiguous_bill: a bill number with no chamber is not a confirmed mention of S1 or A1", () => {
  assert.deepEqual(passagesIn("Bill Number 1 was read.", "S", "1"), []);
  assert.deepEqual(passagesIn("Bill Number 1 was read.", "A", "1"), []);
  assert.equal(passagesIn("Senate Bill Number 1 was read.", "S", "1").length, 1);
  assert.deepEqual(passagesIn("Senate Bill Number 1 was read.", "A", "1"), []);
});

test("find_bill_video: a 2027 transcript citing S1-2025, or a chamberless Bill Number 1, makes no confirmed Senate floor event", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_bill_video", { print_no: "S1", session_year: 2027 }));
  const named = p.events.filter((e) => e.chamber === "senate" && e.kind === "floor_session" && e.what_happened.includes("Named in the floor transcript"));
  assert.deepEqual(named.map((e) => e.date), ["2027-01-15"]);
});

test("find_bill_discussion: chamberless-only and other-session-only transcripts are listed as not confirmed, not as hits", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_bill_discussion", { print_no: "S1", session_year: 2027 }));
  assert.deepEqual(p.senate.floor.map((h) => h.dateTime), ["2027-01-15T11:00"]);
  assert.deepEqual(p.senate.not_confirmed?.floor, ["2027-01-13T11:00", "2027-01-14T11:00"]);
});

// ── H8: joint_hearing ─────────────────────────────────────────────────────────

test("joint_hearing: a joint hearing listing both chambers is found from either side as one record, chamber joint, with its video", { skip }, async () => {
  noNetwork();
  for (const chamber of ["senate", "assembly", undefined]) {
    const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-26", ...(chamber ? { chamber } : {}), kind: "public_hearing" }));
    assert.equal(p.events.length, 1, `chamber ${chamber}`);
    const e = p.events[0];
    assert.equal(e.chamber, "joint");
    assert.deepEqual(e.chambers, ["senate", "assembly"]);
    assert.equal(e.title, JOINT_TITLE);
    assert.deepEqual(e.video.map((v) => v.url), [VIDEO]);
    assert.equal(e.video_status, "event video");
  }
});

test("joint_hearing with a key: the Senate's transcript of the same hearing joins the joint record", { skip }, async () => {
  const f = fixture("hearings-2025-search-date-2025-11-18");
  const body = structuredClone(f.body);
  body.result.items = body.result.items.slice(0, 1).map((it) => ({ ...it, result: { ...it.result, title: JOINT_TITLE.toUpperCase(), date: "2027-01-26", filename: "01-26-27 Joint Budget Transportation.txt" } }));
  body.total = 1;
  mock.method(globalThis, "fetch", async (u) => {
    const url = new URL(String(u));
    if (url.pathname === "/api/3/hearings/2027/search") return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
    throw new Error(`no fixture for ${url}`);
  });
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "senate", kind: "public_hearing" }));
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].chamber, "joint");
  assert.ok(p.events[0].record.some((r) => r.tool?.name === "get_hearing_transcript"));
  assert.ok(p.events[0].record.some((r) => r.url?.includes("nyassembly.gov")));
});

// ── M4: distinct_sessions ─────────────────────────────────────────────────────

test("distinct_sessions: a regular and an extraordinary sitting on one day stay two events", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" }));
  assert.equal(p.events.length, 2);
  assert.deepEqual(p.events.map((e) => e.sitting), [
    { date_time: "2027-01-06T10:00", session_type: "Regular Session" },
    { date_time: "2027-01-06T18:00", session_type: "Extraordinary Session" },
  ]);
  for (const e of p.events) assert.equal(e.record.filter((r) => r.tool?.name === "get_floor_transcript").length, 1);
});

test("distinct_sessions: an unknown session type stays unknown, and a day's calendar is not pinned to one of two sittings", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-02-03", chamber: "senate", kind: "floor_session" }));
  const sittings = p.events.filter((e) => e.sitting);
  assert.equal(sittings.length, 2);
  assert.equal(sittings[0].sitting.session_type, null);
  assert.match(sittings[0].what_happened.join(" "), /session type not given/);
  assert.ok(sittings.every((e) => !e.record.some((r) => r.tool?.name === "get_calendar")));
  const day = p.events.find((e) => !e.sitting);
  assert.ok(day.record.some((r) => r.tool?.name === "get_calendar"));
  assert.match(day.what_happened.join(" "), /does not say which sitting/);
});

test("one sitting: the day's calendar joins it", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-15", chamber: "senate", kind: "floor_session" }));
  assert.equal(p.events.length, 1);
  assert.ok(p.events[0].record.some((r) => r.tool?.name === "get_calendar"));
});

// ── Review round 1 ────────────────────────────────────────────────────────────

test("H6 edge cases: an article is not a bill, dashes and brackets give a year, a budget bill keeps its chamber", () => {
  assert.deepEqual(passagesIn("A 1 percent increase in the budget.", "A", "1"), [], "'A 1' alone is not A1");
  assert.deepEqual(passagesIn("We passed S1–2025 last year.", "S", "1", { session: 2027 }), [], "en dash");
  assert.deepEqual(passagesIn("We passed S1—2025 last year.", "S", "1", { session: 2027 }), [], "em dash");
  assert.deepEqual(passagesIn("Senate Bill 1 (2025) was signed.", "S", "1", { session: 2027 }), [], "year in brackets");
  assert.equal(passagesIn("Assembly Budget Bill 2400A, by Ms. Weinstein.", "A", "2400").length, 1, "budget bill named");
  assert.deepEqual(passagesIn("Assembly Budget Bill 2400A, by Ms. Weinstein.", "S", "2400"), [], "budget bill is the Assembly's");
  assert.equal(passagesIn("We support S-8583 and S.8583.", "S", "8583").length, 1);
});

test("M4 in find_bill_video: two sittings that both name the bill are two events, each with its own transcript", { skip }, async () => {
  const db = new Database(CORPUS);
  const ins = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  for (const [t, type] of [["10:00", "Regular Session"], ["18:00", "Extraordinary Session"]]) {
    ins.run(`2027-03-01T${t}`, JSON.stringify({ dateTime: `2027-03-01T${t}`, sessionType: type, text: "THE SECRETARY: Calendar Number 30, Senate Print 1, by Senator Krueger." }));
  }
  db.close();
  noNetwork();
  const p = payload(await callTool(null, "find_bill_video", { print_no: "S1", session_year: 2027 }));
  const day = p.events.filter((e) => e.chamber === "senate" && e.kind === "floor_session" && e.date === "2027-03-01");
  assert.deepEqual(day.map((e) => e.sitting?.date_time), ["2027-03-01T10:00", "2027-03-01T18:00"]);
  for (const e of day) {
    assert.equal(e.record.filter((r) => r.tool?.name === "get_floor_transcript").length, 1);
    assert.ok(e.what_happened.includes("Named in the floor transcript"));
  }
});

test("H8, Assembly side with a key: the Senate's transcript of the joint hearing is looked for too", { skip }, async () => {
  const f = fixture("hearings-2025-search-date-2025-11-18");
  const body = structuredClone(f.body);
  body.result.items = body.result.items.slice(0, 1).map((it) => ({ ...it, result: { ...it.result, title: JOINT_TITLE, date: "2027-01-26", filename: "01-26-27 Joint.txt" } }));
  body.total = 1;
  mock.method(globalThis, "fetch", async (u) => {
    const url = new URL(String(u));
    if (url.pathname === "/api/3/hearings/2027/search") return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
    throw new Error(`no fixture for ${url}`);
  });
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
  assert.equal(p.events.length, 1);
  assert.ok(p.events[0].record.some((r) => r.tool?.name === "get_hearing_transcript"));
});

// #177 review (D, MED): the Senate words a joint hearing's title its own way. A differently worded
// title that day is joined by date and the word "joint", or shown as a possible match; never a
// false "No transcript found".
function senateHearingsAnswer(titles, date = "2027-01-26") {
  const f = fixture("hearings-2025-search-date-2025-11-18");
  const body = structuredClone(f.body);
  const one = body.result.items[0];
  body.result.items = titles.map((title, i) => ({ ...one, result: { ...one.result, title, date, filename: `${date.slice(5)}-${date.slice(2, 4)} Hearing ${i}.txt` } }));
  body.total = titles.length;
  mock.method(globalThis, "fetch", async (u) => {
    const url = new URL(String(u));
    if (url.pathname === "/api/3/hearings/2027/search") return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
    throw new Error(`no fixture for ${url}`);
  });
}

for (const chamber of ["assembly", "senate"]) {
  test(`joint_hearing, ${chamber} side: a differently worded joint title that day joins the joint record`, { skip }, async () => {
    senateHearingsAnswer(["JOINT LEGISLATIVE PUBLIC HEARING ON THE 2027-2028 EXECUTIVE BUDGET PROPOSAL: TRANSPORTATION"]);
    const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber, kind: "public_hearing" }));
    assert.equal(p.events.length, 1);
    const e = p.events[0];
    assert.equal(e.chamber, "joint");
    assert.ok(e.record.some((r) => r.tool?.name === "get_hearing_transcript"));
    assert.doesNotMatch(e.missing.join(" "), /No transcript found/);
  });
}

test("joint_hearing, Assembly side: a same-day Senate title without 'joint' but on the same subject is a possible match, not an absence", { skip }, async () => {
  senateHearingsAnswer(["PUBLIC HEARING: TRANSPORTATION BUDGET"]);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
  assert.equal(p.events.length, 1);
  const e = p.events[0];
  assert.ok(e.record.some((r) => /possible/i.test(r.what) && r.tool?.name === "get_hearing_transcript"));
  assert.doesNotMatch(e.missing.join(" "), /No transcript found/);
  assert.match(e.missing.join(" "), /title differs/);
});

test("joint_hearing, Assembly side: a 'joint' Senate title on another subject is a possible match, never joined", { skip }, async () => {
  senateHearingsAnswer(["JOINT SENATE TASK FORCE ON OPIOID ADDICTION"]);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
  const e = p.events[0];
  assert.equal(e.record.some((r) => r.what === "hearing transcript"), false);
  assert.ok(e.record.some((r) => /possible/i.test(r.what)));
});

// #177 review round 2 (D, MED): any Senate hearing transcript the same day as a joint hearing may
// be its transcript under another name. It is never joined, and never lets the answer say "No
// transcript found"; it is listed as possible. (Round 1 asserted the absence line here.)
test("joint_hearing, Assembly side: an unrelated-looking Senate hearing that day is possible, never joined, never an absence", { skip }, async () => {
  senateHearingsAnswer(["PUBLIC HEARING: ELDER ABUSE PREVENTION"]);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].record.some((r) => r.what === "hearing transcript"), false);
  assert.ok(p.events[0].record.some((r) => /possible/i.test(r.what) && r.tool?.name === "get_hearing_transcript"));
  assert.doesNotMatch(p.events[0].missing.join(" "), /No transcript found/);
});

test("joint_hearing: weak title evidence never confirms; it is a possible match", { skip }, async () => {
  for (const title of [
    "JOINT SENATE TASK FORCE ON TRANSPORTATION SAFETY", // shares "transportation", adds its own subject
    "JOINT BUDGET HEARING", // generic words only
    "JOINT LEGISLATIVE PUBLIC HEARING", // generic words only
  ]) {
    senateHearingsAnswer([title]);
    const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
    mock.restoreAll();
    assert.equal(p.events.length, 1, title);
    const e = p.events[0];
    assert.equal(e.record.some((r) => r.what === "hearing transcript"), false, `${title}: confirmed on weak evidence`);
    assert.ok(e.record.some((r) => /possible/i.test(r.what) && r.tool?.name === "get_hearing_transcript"), title);
    assert.doesNotMatch(e.missing.join(" "), /No transcript found/, title);
  }
});

// #177 review round 3 (D, LOW): a short Senate title that names one subject word of a longer
// joint title is not the same hearing; the joint title's own subject words must be mostly covered.
test("joint_hearing: a Senate title covering only part of the joint title's subject is possible, not confirmed", { skip }, async () => {
  senateHearingsAnswer(["JOINT HEARING: HOUSING"], "2027-01-27");
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-27", chamber: "assembly", kind: "public_hearing" }));
  const e = p.events.find((x) => x.chamber === "joint");
  assert.ok(e, JSON.stringify(p.events));
  assert.equal(e.record.some((r) => r.what === "hearing transcript"), false, "confirmed on a subset title");
  assert.ok(e.record.some((r) => /possible/i.test(r.what) && r.tool?.name === "get_hearing_transcript"));
  mock.restoreAll();
  senateHearingsAnswer(["JOINT LEGISLATIVE HEARING ON HOUSING DISCRIMINATION IN INSURANCE"], "2027-01-27");
  const q = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-27", chamber: "assembly", kind: "public_hearing" }));
  assert.ok(q.events.find((x) => x.chamber === "joint").record.some((r) => r.what === "hearing transcript"), "a title covering the joint subject still confirms");
});

test("joint_hearing: a same-day hearing in other words (no shared subject word) is possible, never 'No transcript found'", { skip }, async () => {
  senateHearingsAnswer(["PUBLIC HEARING: TRANSIT AND HIGHWAYS"]);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-26", chamber: "assembly", kind: "public_hearing" }));
  const e = p.events[0];
  assert.ok(e.record.some((r) => /possible/i.test(r.what)));
  assert.doesNotMatch(e.missing.join(" "), /No transcript found/);
});

test("H8, no key: a joint hearing says the Senate's transcripts were not searched, not that none exists", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-26", kind: "public_hearing" }));
  assert.match(p.events[0].missing.join(" "), /Senate's hearing transcripts were not searched/);
});

test("M4: a day's calendar event beside two sittings does not claim the day has no transcript", { skip }, async () => {
  noNetwork();
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-02-03", chamber: "senate", kind: "floor_session" }));
  const day = p.events.find((e) => !e.sitting);
  assert.doesNotMatch(day.missing.join(" "), /No transcript found/);
  assert.match(day.missing.join(" "), /under its sittings/);
});

test("floor moments: a Secretary's reading that gives a year is a citation, not a reading of this session's bill", async () => {
  const { blocksFor } = await import("../dist/floorBlocks.js");
  const t = (item) => ` 1                 THE SECRETARY:   Calendar Number 12, ${item}, by Senator Krueger.\n 2                 ACTING PRESIDENT MAYER:   Read the last section.`;
  assert.equal(blocksFor(t("Senate Print 1-2025"), ["S1"]).length, 0);
  assert.equal(blocksFor(t("Senate Print 1"), ["S1"]).length, 1);
});

// ── Review round 2 ────────────────────────────────────────────────────────────

test("floor moments: a chamberless reading needs a sponsor; a year must be in the session", async () => {
  const { blocksFor } = await import("../dist/floorBlocks.js");
  const t = (item, by = "by Senator Krueger") => ` 1                 THE SECRETARY:   Calendar Number 12, ${item}, ${by}.\n 2                 ACTING PRESIDENT MAYER:   Read the last section.`;
  assert.equal(blocksFor(t("Bill Number 1", "an act"), ["S1"], 2027).length, 0, "no chamber, no sponsor");
  assert.equal(blocksFor(t("Print 1"), ["S1"], 2027).length, 1, "no chamber, a senator sponsors it");
  assert.equal(blocksFor(t("Senate Bill 1 of 2025"), ["S1"], 2027).length, 0);
  assert.equal(blocksFor(t("Senate Print 1-2027"), ["S1"], 2027).length, 1, "this session's year");
});

test("H6: a confirmed passage comes first, and spaced Senate numbers count", () => {
  const { confirmedHighlights } = vfBill;
  assert.deepEqual(confirmedHighlights(["A 1 percent increase", "Senate Print 1"], "S", "1", 1), ["Senate Print 1"]);
  assert.match(passagesIn("A 1 percent increase. " + "x".repeat(900) + " Senate Print 1 today.", "S", "1", { max: 1, before: 10, after: 10 })[0], /Senate Print 1/);
  assert.equal(passagesIn("We support S 8583 this year.", "S", "8583").length, 1);
  assert.deepEqual(passagesIn("A 1 percent increase.", "A", "1"), []);
});

test("M4 in find_bill_video: a sitting that does not name the bill says so", { skip }, async () => {
  const db = new Database(CORPUS);
  const ins = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  ins.run("2027-04-01T10:00", JSON.stringify({ dateTime: "2027-04-01T10:00", sessionType: "Regular Session", text: "THE SECRETARY: Calendar Number 40, Senate Print 1, by Senator Krueger." }));
  ins.run("2027-04-01T18:00", JSON.stringify({ dateTime: "2027-04-01T18:00", sessionType: "Extraordinary Session", text: "Other business." }));
  db.close();
  noNetwork();
  const p = payload(await callTool(null, "find_bill_video", { print_no: "S1", session_year: 2027 }));
  const day = p.events.filter((e) => e.date === "2027-04-01" && e.chamber === "senate");
  assert.deepEqual(day.map((e) => e.sitting?.date_time), ["2027-04-01T10:00", "2027-04-01T18:00"]);
  assert.ok(day[0].what_happened.includes("Named in the floor transcript"));
  assert.match(day[1].what_happened.join(" "), /not known to name the bill/);
});

// 4.1.0 QA, 2026-12-23: S6995 of 2025 had 23 events and one answer held 22, with no way to the last.
test("find_bill_video: a bill with more events than one answer holds is paged by offset, every event once", { skip }, async () => {
  const { ANSWER_BUDGET } = await import("../dist/limits.js");
  const db = new Database(CORPUS);
  const ins = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  const days = [];
  for (let k = 0; k < 60; k++) {
    const day = new Date(Date.UTC(2027, 5, 1 + k)).toISOString().slice(0, 10);
    days.push(day);
    ins.run(`${day}T11:00`, JSON.stringify({ dateTime: `${day}T11:00`, sessionType: "Regular Session", text: "THE SECRETARY: Calendar Number 77, Senate Print 777, by Senator Krueger." }));
  }
  db.close();
  noNetwork();
  const seen = [];
  let offset = 0;
  let calls = 0;
  for (;;) {
    assert.ok(++calls < 20, "paging ends");
    const r = await callTool(null, "find_bill_video", { print_no: "S777", session_year: 2027, ...(offset ? { offset } : {}) });
    assert.ok(Buffer.byteLength(r.content.map((c) => c.text).join(""), "utf8") <= ANSWER_BUDGET);
    const p = payload(r);
    assert.equal(p.betanyc.cut, undefined, "never cut by the backstop");
    seen.push(...p.events.map((e) => e.date));
    const next = /again with offset (\d+)/.exec(p.notes[0] ?? "");
    if (!next) break;
    assert.equal(Number(next[1]), seen.length);
    offset = Number(next[1]);
  }
  assert.ok(calls > 1, "more than one answer");
  assert.deepEqual(seen, days);
  const past = payload(await callTool(null, "find_bill_video", { print_no: "S777", session_year: 2027, offset: 500 }));
  assert.deepEqual(past.events, []);
  assert.match(past.notes[0], /No events at offset 500: there are 60 in all/);
});

// ── Review round 3 ────────────────────────────────────────────────────────────

test("H6: a hyphenated amendment letter does not hide another session's year", async () => {
  assert.deepEqual(passagesIn("We take up Senate Print 1-A of 2025 today.", "S", "1", { session: 2027 }), []);
  assert.equal(passagesIn("We take up Senate Print 1-A today.", "S", "1", { session: 2027 }).length, 1);
  const { blocksFor } = await import("../dist/floorBlocks.js");
  const t = (item) => ` 1                 THE SECRETARY:   Calendar Number 12, ${item}, by Senator Krueger.\n 2                 ACTING PRESIDENT MAYER:   Read the last section.`;
  assert.equal(blocksFor(t("Senate Print 1-A of 2025"), ["S1"], 2027).length, 0);
  assert.equal(blocksFor(t("Senate Print 1-A"), ["S1"], 2027)[0].print_no, "S1A");
});

test("floor moments: a chamberless item never borrows the next item's sponsor", async () => {
  const { blocksFor } = await import("../dist/floorBlocks.js");
  const t = " 1                 THE SECRETARY:   Calendar Number 12, Bill Number 1, an act; Calendar Number 13, Senate Print 5, by Senator Krueger.\n 2                 ACTING PRESIDENT MAYER:   Read the last section.";
  assert.deepEqual(blocksFor(t, ["S1"], 2027), []);
  assert.equal(blocksFor(t, ["S5"], 2027).length, 1);
});



test("H6: a year dates the bill it is said with, not a later bill in the sentence", async () => {
  assert.equal(passagesIn("In 2025, we passed S2, and today we are debating S1.", "S", "1", { session: 2027 }).length, 1);
  assert.deepEqual(passagesIn("In 2025, we passed S2, and today we are debating S1.", "S", "2", { session: 2027 }), []);
  const { blocksFor } = await import("../dist/floorBlocks.js");
  const t = " 1                 THE SECRETARY:   Calendar Number 12, Senate Print 1, which we passed in June 2025, by Senator Krueger.\n 2                 ACTING PRESIDENT MAYER:   Read the last section.";
  assert.deepEqual(blocksFor(t, ["S1"], 2027), []);
});

test("M4: a sitting whose transcript reads the bill (floor moments) is not called 'not known to name the bill'", { skip }, async () => {
  const db = new Database(CORPUS);
  const ins = db.prepare("INSERT INTO floor_transcripts VALUES (?, 2027, 1, ?)");
  ins.run("2027-05-03T10:00", JSON.stringify({ dateTime: "2027-05-03T10:00", sessionType: "Regular Session", text: "THE SECRETARY: Calendar Number 50, Senate Print 1, by Senator Krueger." }));
  ins.run("2027-05-03T18:00", JSON.stringify({ dateTime: "2027-05-03T18:00", sessionType: "Extraordinary Session", text: " 1                 THE SECRETARY:   Calendar Number 51, Print 1, by Senator Krueger.\n 2                 ACTING PRESIDENT MAYER:   Read the last section." }));
  db.close();
  noNetwork();
  const p = payload(await callTool(null, "find_bill_video", { print_no: "S1", session_year: 2027 }));
  const evening = p.events.find((e) => e.sitting?.date_time === "2027-05-03T18:00");
  assert.ok(evening?.moments?.length, JSON.stringify(evening));
  assert.doesNotMatch(evening.what_happened.join(" "), /not known to name the bill/);
});
