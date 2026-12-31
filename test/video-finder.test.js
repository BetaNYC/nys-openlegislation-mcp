// The video finder (#123): find_bill_video and find_video_by_date.
//
// Senate answers come from recorded Open Legislation replies (test/fixtures/live/, read
// 2026-12-13): bill-S6953-2025-no-fulltext, bill-A11560-2025-no-fulltext,
// agenda-meetings-2025-session (trimmed to agenda 21 and ten more), agenda-meetings-2025-06-12,
// agenda-meetings-2025-12-25 (empty), hearings-2025-search-date-*, transcripts-2025-list,
// transcripts-2026-list, and the bill-number searches find_bill_discussion already uses.
// The Assembly side is a local copy filled with the real parsers from the saved nyassembly.gov
// pages (test/fixtures/nyassembly/): A11560's Chamber Video/Transcript links, A06453's committee
// votes, the Science & Technology hearings page (Granicus links) and the 2027 session calendar.
// One Assembly agenda is constructed (the saved agenda pages name no bill) and says so.
// The YouTube reply is the documented shape, not a recording (test/fixtures/youtube/).
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-video-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_SENATE_VIDEO;
delete process.env.YOUTUBE_API_KEY;
delete process.env.NYS_SENATE_YOUTUBE_CHANNEL_ID;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures, reply } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (f) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", f), "latin1");
const AT = "2026-12-13T08:00:00-05:00";

if (Database) {
  const parse = await import("../scripts/assembly/parse/index.js");
  const site = await import("../scripts/lib/assembly-site-store.js");
  const asmStore = await import("../scripts/lib/assembly-store.js");
  const trStore = await import("../scripts/assembly/store-transcripts.js");
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
    INSERT INTO floor_transcripts VALUES ('2025-06-12T13:38', 2025, 0, '{"dateTime":"2025-06-12T13:38","sessionType":"Regular Session"}');
    INSERT INTO floor_transcripts VALUES ('2025-06-04T15:26', 2025, 0, '{"dateTime":"2025-06-04T15:26","sessionType":"Regular Session"}');
    INSERT INTO calendars VALUES (2025, 67, '2025-06-12', '{"year":2025,"calendarNumber":67}', 'summary');
  `);
  // A06453's summary row (actions only), as the local copy keeps most bills: for the keyless test.
  const a6453 = JSON.parse(readFileSync(join(ROOT, "test/fixtures/live/bill-S6953-2025-no-fulltext.json"), "utf8")).body.result;
  const summary = Object.fromEntries(Object.entries(a6453).filter(([k]) => ["basePrintNo", "session", "printNo", "title", "sponsor", "status", "milestones", "actions"].includes(k)));
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, detail_level) VALUES (2025, 'S6953', 'S6953', ?, 'summary')").run(JSON.stringify(summary));
  site.ensureAssemblySchema(db);
  asmStore.ensureAssemblyTables(db);
  trStore.ensureAssemblyTranscriptTables(db);
  const bill = parse.parseBillPage(page("bill_A11560_vt.html"));
  trStore.storeAssemblyTranscriptLinks(db, "A11560", 2025, bill.transcripts, "2026-12-12T23:50:00.000Z");
  const a = parse.parseBillPage(page("bill_A06453.html"));
  asmStore.writeBillPage(db, { printNo: "A6453", session: 2025, url: "https://nyassembly.gov/leg/?bn=A06453&term=2025", readAt: "2026-12-12T20:00:00.000Z", page: a });
  const hearings = parse.parseCommitteeHearings(page("comm159_hear.html"));
  site.storeCommitteeHearings(db, "asm-comm-159", hearings, { observedAt: AT, sourceUrl: "https://nyassembly.gov/comm/?id=159&sec=hearings" });
  // Constructed: an Ways and Means agenda naming A11560 on 2026-06-01 (no saved agenda names a bill).
  site.storeAgendas(db, [{
    entry: { agenda: "1", ano: "1", com: "Ways and Means", committee: "Ways and Means", date: "2026-06-01" },
    agenda: { committee: "Ways and Means", chair: "PRETLOW", time: "10:00 AM", date: "2026-06-01", place: "Room 923 LOB", heading: "constructed for tests", items: [{ text: "A11560 Constructed item", printNo: "A11560" }] },
    url: "https://nyassembly.gov/leg/?sh=agen&agenda=1",
  }], { observedAt: AT });
  site.storeSessionCalendar(db, parse.parseSessionCalendar(page("calendar.html")), { observedAt: AT, sourceUrl: "https://nyassembly.gov/leg/calendar/" });
  const state = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?)");
  for (const p of ["agendas", "hearings", "committee-hearings", "session-calendar", "calendars"]) state.run(site.fetchedAtKey(p), AT);
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const vf = await import("../dist/videoFinder.js");
const sv = await import("../dist/senateVideo.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; sv.clearSenateVideoCache(); });
afterEach(() => {
  mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap;
  delete process.env.NYS_SENATE_VIDEO; delete process.env.YOUTUBE_API_KEY; delete process.env.NYS_SENATE_YOUTUBE_CHANNEL_ID;
});

const route = (u) => {
  const p = u.pathname.replace(/^\/api\/3/, "");
  if (p === "/bills/2025/S6953") return "bill-S6953-2025-no-fulltext";
  if (p === "/bills/2025/A11560") return "bill-A11560-2025-no-fulltext";
  if (p === "/agendas/meetings/2025-01-01T00:00:00/2026-12-31T23:59:59") return "agenda-meetings-2025-session";
  if (p === "/agendas/meetings/2025-06-12T00:00:00/2025-06-12T23:59:59") return "agenda-meetings-2025-06-12";
  if (/^\/agendas\/meetings\/\d{4}-\d\d-\d\dT/.test(p)) return "agenda-meetings-2025-12-25";
  if (p === "/transcripts/2025/search") return "transcripts-2025-search-s6953";
  if (p === "/hearings/2025/search") {
    const term = u.searchParams.get("term") ?? "";
    if (term === "date:2025-11-18") return "hearings-2025-search-date-2025-11-18";
    if (term.startsWith("date:")) return "hearings-2025-search-date-2025-12-25";
    return "hearings-2025-search-s8583";
  }
  if (/^\/(transcripts|hearings)\/20\d\d\/search$/.test(p)) return "transcripts-2026-search-empty";
  if (p === "/transcripts/2025") return "transcripts-2025-list";
  if (p === "/transcripts/2026") return "transcripts-2026-list";
  if (p === "/transcripts/2027") return "transcripts-2027";
  return null;
};
const find = (events, f) => events.find((e) => Object.entries(f).every(([k, v]) => e[k] === v));

// ── Pure parts ────────────────────────────────────────────────────────────────

test("actions: floor actions on their day; REPORTED as a meeting of the committee last referred to; other actions are not events", () => {
  const ev = vf.actionEvents([
    { date: "2026-06-01", chamber: "ASSEMBLY", text: "REFERRED TO WAYS AND MEANS" },
    { date: "2026-06-03", chamber: "ASSEMBLY", text: "REPORTED REFERRED TO RULES" },
    { date: "2026-06-03", chamber: "ASSEMBLY", text: "RULES REPORT CAL.468" },
    { date: "2026-06-03", chamber: "ASSEMBLY", text: "ORDERED TO THIRD READING RULES CAL.468" },
    { date: "2026-06-04", chamber: "ASSEMBLY", text: "PASSED ASSEMBLY" },
    { date: "2026-06-04", chamber: "ASSEMBLY", text: "DELIVERED TO SENATE" },
    { date: "2026-06-04", chamber: "SENATE", text: "SUBSTITUTED FOR S10642" },
    { date: "2026-12-11", chamber: "ASSEMBLY", text: "DELIVERED TO GOVERNOR" },
  ]);
  assert.deepEqual(ev.map((e) => [e.date, e.chamber, e.kind, e.committee ?? null]), [
    ["2026-06-03", "assembly", "committee_meeting", "WAYS AND MEANS"],
    ["2026-06-03", "assembly", "committee_meeting", "Rules"],
    ["2026-06-04", "assembly", "floor_session", null],
    ["2026-06-04", "senate", "floor_session", null],
  ]);
});

test("links built only from data we hold: the bill's Assembly page and a Granicus clip without its time point", () => {
  assert.equal(vf.assemblyBillVideoPage("A11560", 2026), "https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=A11560&term=2025&Chamber%26nbspVideo%2FTranscript=Y");
  assert.equal(vf.assemblyBillVideoPage("S953", 2025), "https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=S00953&term=2025&Chamber%26nbspVideo%2FTranscript=Y");
  assert.equal(vf.wholeClip("http://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=9648&meta_id=284175"), "http://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=9648");
  assert.equal(vf.wholeClip("https://example.com/MediaPlayer.php?clip_id=1"), null);
  assert.equal(vf.wholeClip("not a url"), null);
});

// ── find_bill_video ───────────────────────────────────────────────────────────

test("a Senate bill: Senate committee meeting with time, room and agenda; Senate floor with transcript; Assembly floor from actions; no Senate video, said plainly", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "find_bill_video", { print_no: "S6953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  assert.equal(p.printNo, "S6953");
  const rules = find(p.events, { chamber: "senate", kind: "committee_meeting", date: "2025-06-12" });
  assert.ok(rules, JSON.stringify(p.events, null, 1));
  assert.equal(rules.committee, "Rules");
  assert.equal(rules.place, "332 CAP");
  assert.ok(rules.what_happened.some((w) => /Committee vote/.test(w)));
  assert.ok(rules.what_happened.some((w) => /agenda 21 of 2025, addendum [HI]/.test(w)));
  assert.ok(rules.record.some((x) => x.tool?.name === "get_agenda" && x.tool.arguments.agenda_no === 21));
  assert.equal(rules.video_status, "not linked");
  assert.match(rules.where_video_lives, /nysenate\.gov/);
  assert.ok(rules.missing.includes(vf.NO_COMMITTEE_TRANSCRIPT));
  const floor = find(p.events, { chamber: "senate", kind: "floor_session", date: "2025-06-12" });
  assert.ok(floor.record.some((x) => x.tool?.name === "get_floor_transcript" && x.tool.arguments.date_time === "2025-06-12T13:38"));
  assert.ok(floor.record.some((x) => x.tool?.name === "get_calendar" && x.tool.arguments.calendar_no === 67), "floor calendar 67 from the local copy");
  assert.ok(floor.what_happened.includes("Named in the floor transcript"));
  assert.ok(floor.what_happened.some((w) => /^Floor vote/.test(w)));
  assert.ok(!floor.missing.some((m) => /No transcript/.test(m)));
  // 2025-06-04: the transcript names Senate Print 6953A (and Assembly Bill 6953A, which is not
  // this bill); the Senate Print makes it a floor day, with its transcript.
  const d0604 = find(p.events, { chamber: "senate", kind: "floor_session", date: "2025-06-04" });
  assert.deepEqual(d0604.what_happened, ["Named in the floor transcript"]);
  assert.ok(d0604.record.some((x) => x.tool?.arguments?.date_time === "2025-06-04T15:26"));
  const asmFloor = find(p.events, { chamber: "assembly", kind: "floor_session", date: "2025-06-12" });
  assert.ok(asmFloor.what_happened.includes("Action: PASSED ASSEMBLY"));
  assert.equal(asmFloor.video_status, "not linked");
  assert.match(asmFloor.where_video_lives, /bn=S06953&term=2025&Chamber/);
  assert.ok(asmFloor.missing.some((m) => /No transcript found/.test(m)));
  // Oldest first, and one meeting list read for the whole session.
  assert.deepEqual(p.events.map((e) => e.date), [...p.events.map((e) => e.date)].sort());
  assert.equal(urls.filter((u) => u.pathname.includes("/agendas/meetings/")).length, 1);
  assert.ok(!urls.some((u) => u.pathname === "/api/3/transcripts/2025"), "2025 floor transcripts came from the local list");
  assert.match(footer(r), /Open Legislation API/);
  assert.match(text(r), /this server never fetches it/);
});

test("floor moments (#155) with a key and no transcript text in the copy: each floor day's transcript is read from the API, a failed read is said, the key never shows", { skip }, async () => {
  // The recorded 2025-06-12 transcript is cut to its first 1,500 characters (no bill is read in
  // them), so no moments; 2025-06-04 has no recording, so that read fails.
  const urls = serveFixtures((u) => (decodeURIComponent(u.pathname) === "/api/3/transcripts/2025-06-12T13:38" ? "transcript-2025-06-12T13:38" : route(u)));
  const r = await callTool(KEY, "find_bill_video", { print_no: "S6953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  const reads = urls.filter((u) => /^\/api\/3\/transcripts\/\d{4}-\d\d-\d\dT/.test(u.pathname)).map((u) => decodeURIComponent(u.pathname));
  assert.deepEqual(reads.sort(), ["/api/3/transcripts/2025-06-04T15:26", "/api/3/transcripts/2025-06-12T13:38"]);
  assert.ok(reads.length <= vf.MOMENT_LIVE_READS);
  assert.ok(p.events.every((e) => !e.moments));
  assert.ok(p.notes.includes("Floor moments: the Senate's API did not return 1 transcript(s) (2025-06-04T15:26)."), JSON.stringify(p.notes));
  assert.ok(!text(r).includes(KEY));
});

test("an Assembly bill: time-stamped Granicus links for each floor day, the Assembly committee from its agenda and the actions, the Senate floor day from the Senate's list", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "find_bill_video", { print_no: "A11560", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  const d0604 = find(p.events, { chamber: "assembly", kind: "floor_session", date: "2026-06-04" });
  assert.equal(d0604.video_status, "time-stamped link");
  assert.deepEqual(d0604.video.map((v) => v.starts_at), ["00:53:14", "01:27:58"]);
  assert.ok(d0604.video.every((v) => /granicus\.com\/MediaPlayer\.php/.test(v.url)));
  assert.ok(d0604.record.some((x) => x.url === "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html#11560"));
  assert.ok(d0604.what_happened.includes("Action: PASSED ASSEMBLY"));
  const d0603 = find(p.events, { chamber: "assembly", kind: "floor_session", date: "2026-06-03" });
  assert.deepEqual(d0603.video.map((v) => v.starts_at), ["04:14:02"]);
  const wm = find(p.events, { chamber: "assembly", kind: "committee_meeting", date: "2026-06-01" });
  assert.equal(wm.committee, "Ways and Means");
  assert.equal(wm.place, "Room 923 LOB");
  assert.equal(wm.video_status, "not linked");
  assert.match(wm.where_video_lives, /nyassembly\.gov\/av\//);
  const reported = find(p.events, { chamber: "assembly", kind: "committee_meeting", date: "2026-06-03" });
  assert.ok(reported, "REPORTED REFERRED TO RULES: a Ways and Means meeting on 2026-06-03");
  const senFloor = find(p.events, { chamber: "senate", kind: "floor_session", date: "2026-06-04" });
  assert.ok(senFloor.record.some((x) => x.tool?.arguments?.date_time === "2026-06-04T13:51"), "from GET /transcripts/2026");
  assert.ok(urls.some((u) => u.pathname === "/api/3/transcripts/2026"));
  assert.ok(p.notes.includes(vf.ASSEMBLY_HEARINGS_NOTE));
  assert.match(footer(r), /nyassembly\.gov/);
  assert.match(footer(r), /www2\.assembly\.state\.ny\.us/);
});

test("Assembly committee votes from the copy of the bill page make meetings, with the vote and its page", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "find_bill_video", { print_no: "A6453", session_year: 2025 });
  assert.equal(urls.length, 0);
  const p = payload(r);
  const st = find(p.events, { chamber: "assembly", kind: "committee_meeting", date: "2025-05-29" });
  assert.ok(st, text(r));
  assert.match(st.what_happened.join(" "), /Committee vote \(9 yes, 0 no\): Favorable refer to committee Codes/);
  assert.ok(st.record.some((x) => x.url === "https://nyassembly.gov/leg/?bn=A06453&term=2025"));
  assert.equal(p.events.filter((e) => e.kind === "committee_meeting" && e.date === "2025-06-12").length, 2, "Rules and Ways and Means met the same day: two events");
});

test("no key: the local summary row's actions still give the events, and the answer says what is missing, with no request", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(null, "find_bill_video", { print_no: "S6953", session_year: 2025 });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.length, 0);
  const p = payload(r);
  assert.ok(p.notes.some((n) => /actions only/.test(n)));
  const floor = find(p.events, { chamber: "senate", kind: "floor_session", date: "2025-06-12" });
  assert.ok(floor.what_happened.includes("Action: PASSED SENATE"));
  assert.ok(floor.record.some((x) => x.tool?.name === "get_floor_transcript"), "the local list of floor transcripts works without a key");
  assert.match(footer(r), /local copy|saved/i);
});

test("a bill nothing knows about: an empty list and a plain note", { skip }, async () => {
  serveFixtures((u) => (u.pathname.startsWith("/api/3/bills/") ? null : route(u)));
  const r = await callTool(null, "find_bill_video", { print_no: "S99999", session_year: 2025 });
  const p = payload(r);
  assert.deepEqual(p.events, []);
  assert.ok(p.notes.some((n) => /No committee meeting, floor session or hearing/.test(n)));
});

test("refuses what is not a Senate or Assembly print number, and an unknown argument", { skip }, async () => {
  assert.match(text(await callTool(KEY, "find_bill_video", { print_no: "J100" })), /not a Senate \(S\) or Assembly \(A\)/);
  assert.equal((await callTool(KEY, "find_bill_video", { print_no: "S1", video: true })).isError, true);
});

// ── find_video_by_date ────────────────────────────────────────────────────────

test("a Senate day: floor session with transcript and calendar, committee meetings with room and agenda", { skip }, async () => {
  serveFixtures(route);
  const r = await callTool(KEY, "find_video_by_date", { date: "2025-06-12", chamber: "senate" });
  assert.equal(r.isError, undefined, text(r));
  const p = payload(r);
  const floor = find(p.events, { kind: "floor_session" });
  assert.ok(floor.record.some((x) => x.tool?.arguments?.date_time === "2025-06-12T13:38"));
  assert.ok(floor.record.some((x) => x.tool?.name === "get_calendar"));
  const rules = find(p.events, { kind: "committee_meeting", committee: "Rules" });
  assert.equal(rules.place, "332 CAP");
  assert.equal(rules.what_happened.length, 2, "two addenda of the Rules agenda that day");
  assert.ok(p.events.every((e) => e.chamber === "senate"));
  assert.ok(p.events.every((e) => e.video_status === "not linked" && /nysenate\.gov/.test(e.where_video_lives)));
});

test("a Senate hearing by date, from the Senate's hearing search", { skip }, async () => {
  const urls = serveFixtures(route);
  const r = await callTool(KEY, "find_video_by_date", { date: "2025-11-18", chamber: "senate", kind: "public_hearing" });
  const p = payload(r);
  assert.equal(p.events.length, 1, text(r));
  assert.match(p.events[0].title, /PROPERTY\/CASUALTY/);
  assert.match(p.events[0].place, /250 Broadway/);
  assert.equal(p.events[0].time, "10:00");
  assert.ok(p.events[0].record.some((x) => x.tool?.name === "get_hearing_transcript"));
  assert.deepEqual(urls.map((u) => u.searchParams.get("term")), ["date:2025-11-18"]);
});

test("an Assembly hearing day: the committee page's Granicus video link", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2025-12-17", chamber: "assembly" }));
  const h = find(p.events, { kind: "public_hearing" });
  assert.ok(h, JSON.stringify(p));
  assert.match(h.title, /Artificial Intelligence on New York/);
  assert.equal(h.video_status, "event video");
  assert.equal(h.video[0].url, "http://nystateassembly.granicus.com/MediaPlayer.php?view_id=8&clip_id=9248");
  assert.ok(h.missing.some((m) => /Assembly hearing transcripts are not published online/.test(m)));
});

test("an Assembly hearing with no video yet: still listed, with where the video lives", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2026-12-01", chamber: "assembly", kind: "public_hearing" }));
  assert.equal(p.events.length, 1);
  assert.equal(p.events[0].video_status, "not linked");
  assert.match(p.events[0].where_video_lives, /nyassembly\.gov\/av\//);
});

test("an Assembly floor day: the transcript files and the whole-session Granicus clip (no time point)", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2026-06-04", chamber: "assembly", kind: "floor_session" }));
  const f = p.events[0];
  assert.deepEqual(f.video.map((v) => v.url), ["http://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=9655"]);
  assert.equal(f.video_status, "event video");
  assert.ok(f.record.some((x) => x.url === "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html"));
});

test("a day with nothing: inSession from the session calendar when BetaNYC has that year, and a plain note", { skip }, async () => {
  serveFixtures(route);
  const p = payload(await callTool(KEY, "find_video_by_date", { date: "2027-01-07" }));
  assert.equal(p.inSession, false);
  assert.deepEqual(p.events, []);
  assert.ok(p.notes.some((n) => /does not list it as a session day/.test(n)));
  const q = payload(await callTool(KEY, "find_video_by_date", { date: "2025-12-25" }));
  assert.equal(q.inSession, null, "no session calendar for 2025 in this copy");
});

test("no key: Senate meetings and hearings by date are said to need the key; the local lists still answer", { skip }, async () => {
  const urls = serveFixtures(route);
  const p = payload(await callTool(null, "find_video_by_date", { date: "2025-06-12" }));
  assert.equal(urls.length, 0);
  assert.ok(p.notes.some((n) => /committee meetings come only from the Senate's live API/.test(n)));
  assert.ok(find(p.events, { chamber: "senate", kind: "floor_session" }));
});

test("refuses a date that is not YYYY-MM-DD or does not exist", { skip }, async () => {
  assert.equal((await callTool(KEY, "find_video_by_date", { date: "2025-02-30" })).isError, true);
  assert.equal((await callTool(KEY, "find_video_by_date", { date: "June 12" })).isError, true);
});

// ── The YouTube switch (off by default) ───────────────────────────────────────

test("YouTube: off unless all three settings are set; the request is the documented search.list for the New York day", () => {
  assert.equal(sv.senateVideoEnabled({}), false);
  assert.equal(sv.senateVideoEnabled({ NYS_SENATE_VIDEO: "youtube", YOUTUBE_API_KEY: "k" }), false);
  assert.equal(sv.senateVideoEnabled({ NYS_SENATE_VIDEO: "youtube", YOUTUBE_API_KEY: "k", NYS_SENATE_YOUTUBE_CHANNEL_ID: "c" }), true);
  const u = sv.searchUrl("2025-06-12", "UC_X");
  assert.equal(u.origin + u.pathname, "https://www.googleapis.com/youtube/v3/search");
  assert.equal(u.searchParams.get("publishedAfter"), "2025-06-12T04:00:00.000Z", "midnight in New York (EDT)");
  assert.equal(u.searchParams.get("publishedBefore"), "2025-06-13T04:00:00.000Z");
  assert.equal(sv.searchUrl("2025-01-13", "UC_X").searchParams.get("publishedAfter"), "2025-01-13T05:00:00.000Z", "EST");
  assert.equal(u.searchParams.get("type"), "video");
  assert.equal(u.searchParams.get("channelId"), "UC_X");
  const body = JSON.parse(readFileSync(join(ROOT, "test/fixtures/youtube/search-list-docs-shape.json"), "utf8"));
  assert.deepEqual(sv.candidatesOf(body).map((c) => c.url), ["https://www.youtube.com/watch?v=PLACEHOLDR1", "https://www.youtube.com/watch?v=PLACEHOLDR2"]);
  assert.deepEqual(sv.candidatesOf({}), []);
});

test("YouTube off (default): no request to googleapis.com", { skip }, async () => {
  const urls = serveFixtures(route);
  await callTool(KEY, "find_video_by_date", { date: "2025-06-12", chamber: "senate" });
  assert.ok(!urls.some((u) => u.hostname.includes("googleapis")));
});

test("YouTube on: Senate events get candidate videos, labeled as candidates, with YouTube named; one request per day; the key never shows", { skip }, async () => {
  Object.assign(process.env, { NYS_SENATE_VIDEO: "youtube", YOUTUBE_API_KEY: "yt-secret", NYS_SENATE_YOUTUBE_CHANNEL_ID: "UC_PLACEHOLDER_CHANNEL" });
  const yt = JSON.parse(readFileSync(join(ROOT, "test/fixtures/youtube/search-list-docs-shape.json"), "utf8"));
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(String(url));
    urls.push(u);
    if (u.hostname === "www.googleapis.com") return { ok: true, status: 200, headers: new Headers(), json: async () => yt, text: async () => JSON.stringify(yt) };
    const name = route(u);
    if (!name) throw new Error(`no fixture for ${url}`);
    return reply(name);
  });
  const r = await callTool(KEY, "find_video_by_date", { date: "2025-06-12", chamber: "senate" });
  const p = payload(r);
  for (const e of p.events) {
    assert.equal(e.video_status, "candidate videos");
    assert.equal(e.video.length, 2);
    assert.ok(e.missing.some((m) => /not a confirmed match/.test(m)));
  }
  assert.equal(urls.filter((u) => u.hostname === "www.googleapis.com").length, 1, "one request for the day, shared by its events");
  assert.match(footer(r), /YouTube Data API/);
  assert.doesNotMatch(text(r), /yt-secret/);
});

test("YouTube on but failing: no link, no key or body passed on", { skip }, async () => {
  Object.assign(process.env, { NYS_SENATE_VIDEO: "youtube", YOUTUBE_API_KEY: "yt-secret", NYS_SENATE_YOUTUBE_CHANNEL_ID: "UC_X" });
  mock.method(globalThis, "fetch", async (url) => {
    const u = new URL(String(url));
    if (u.hostname === "www.googleapis.com") return { ok: false, status: 403, headers: new Headers(), json: async () => ({}), text: async () => "quotaExceeded yt-secret" };
    return reply(route(u));
  });
  const r = await callTool(KEY, "find_video_by_date", { date: "2025-06-12", chamber: "senate", kind: "committee_meeting" });
  const p = payload(r);
  assert.equal(p.events[0].video_status, "not linked");
  assert.doesNotMatch(text(r), /yt-secret|quotaExceeded/);
});
