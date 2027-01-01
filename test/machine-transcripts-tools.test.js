// Machine transcripts in the tools (#199): find_video_by_date and find_bill_video show matching
// machine-transcript evidence, labeled "machine transcript", apart from the official record, with a
// link that opens the video at the second (YouTube) or the clip and its offset (Granicus, which has
// no link to a second). Speaker names only where the export carries a machine guess, shown as one.
// about_data says what is official and what is machine-made. No network: the fixtures are imported
// into a temporary corpus.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-mt-tools-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_SENATE_VIDEO;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const FIX = join(import.meta.dirname, "fixtures", "machine-transcripts");

if (Database) {
  const { importDirectory } = await import("../scripts/lib/machine-transcripts.js");
  const db = new Database(CORPUS);
  const bill = (session, printNo, title) => JSON.stringify({ session, printNo, basePrintNo: printNo, title, actions: { items: [], size: 0 } });
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
    INSERT INTO floor_transcripts VALUES ('2027-01-06T11:00', 2027, 0, '{"dateTime":"2027-01-06T11:00","sessionType":"REGULAR SESSION"}');
  `);
  const ins = db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json, detail_level) VALUES (?, ?, ?, ?, ?, 'summary')");
  ins.run(2027, "S11", "S11", "Synthetic S11", bill(2027, "S11", "Synthetic S11"));
  ins.run(2025, "S11", "S11", "Older S11", bill(2025, "S11", "Older S11"));
  ins.run(2027, "A22", "A22", "Synthetic A22", bill(2027, "A22", "Synthetic A22"));
  const r = importDirectory(db, FIX, { now: new Date("2026-12-20T08:00:00Z") }) // a past date: about_data refuses a date in the future;
  if (r.refused || r.rejected.length) throw new Error(`fixture import failed: ${JSON.stringify(r)}`);
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { timedLink } = await import("../dist/machineTranscripts.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text ?? "";
beforeEach(() => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }));
afterEach(() => mock.restoreAll());
const ids = (p) => (p.machine_transcripts ?? []).map((m) => m.recording.source_id).sort();

test("timedLink: YouTube opens at the second; Granicus gives the clip and its offset and says it cannot open at a second", () => {
  const yt = timedLink("yt:fixtureSen1", "https://www.youtube.com/watch?v=fixtureSen1", 30.9);
  assert.deepEqual(yt, { url: "https://www.youtube.com/watch?v=fixtureSen1&t=30", start_s: 30, offset: "00:00:30", opens_at_second: true });
  const g = timedLink("granicus:970001", "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001", 3725.25);
  assert.equal(g.url, "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001");
  assert.equal(g.offset, "01:02:05");
  assert.equal(g.opens_at_second, false);
  assert.match(g.how, /01:02:05/);
});

test("find_video_by_date, Senate floor day: the machine transcript is listed apart from the official record, labeled, with a timed link", { skip }, async () => {
  const r = await callTool(null, "find_video_by_date", { date: "2027-01-06", chamber: "senate", kind: "floor_session" });
  assert.ok(!r.isError, text(r));
  const p = payload(r);
  assert.equal(p.events.length, 1, "the official floor event is unchanged");
  assert.ok(p.events[0].record.some((x) => x.what === "floor transcript (2027-01-06T11:00)"));
  // The event points at the recording listed below, and never says its video is not linked (4.1.0 test).
  assert.equal(p.events[0].video_status, "see machine_transcripts");
  assert.match(p.events[0].where_video_lives, /machine_transcripts in this answer links Senate video/);
  assert.ok(!/No link to this Senate video/.test(JSON.stringify(p.events)));
  assert.deepEqual(p.events[0].video, [], "machine evidence never mixes into the official event's own links");
  assert.deepEqual(ids(p), ["yt:fixtureSen1"]);
  const m = p.machine_transcripts[0];
  assert.equal(m.label, "machine transcript");
  assert.equal(m.sitting.sitting_id, "senate:2027-01-06:floor:regular:1");
  assert.equal(m.sitting.session_year, 2027);
  assert.equal(m.segments, 6);
  assert.equal(m.opens_at.url, "https://www.youtube.com/watch?v=fixtureSen1&t=0");
  assert.equal(m.opens_at.opens_at_second, true);
  assert.match(p.betanyc.machine_transcripts, /not the official record/);
  assert.match(footer(r), /machine transcript/i);
  assert.match(footer(r), /2026-12-20T03:00:00-05:00/, "the footer says when the machine transcripts were imported");
});

test("find_video_by_date, Assembly floor clip: the Granicus clip link with the offset, said plainly", { skip }, async () => {
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-06", chamber: "assembly" }));
  assert.deepEqual(ids(p), ["granicus:970001"]);
  const m = p.machine_transcripts[0];
  assert.equal(m.opens_at.url, "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=970001");
  assert.equal(m.opens_at.offset, "00:00:02");
  assert.equal(m.opens_at.opens_at_second, false);
  assert.match(m.opens_at.how, /00:00:02/);
});

test("find_video_by_date with no chamber: both chambers' machine transcripts that day", { skip }, async () => {
  assert.deepEqual(ids(payload(await callTool(null, "find_video_by_date", { date: "2027-01-06" }))), ["granicus:970001", "yt:fixtureSen1"]);
});

test("find_video_by_date, joint budget hearing: one sitting, both recordings, found from either chamber; a floor-only question leaves it out", { skip }, async () => {
  for (const chamber of ["senate", "assembly", undefined]) {
    const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-27", ...(chamber ? { chamber } : {}), kind: "public_hearing" }));
    assert.deepEqual(ids(p), ["granicus:970002", "yt:fixtureJnt1"], `chamber ${chamber}`);
    for (const m of p.machine_transcripts) {
      assert.equal(m.sitting.sitting_id, "joint:2027-01-27:hearing:regular:1");
      assert.equal(m.sitting.chamber, "joint");
      assert.deepEqual(m.sitting.chambers, ["senate", "assembly"]);
      assert.equal(m.sitting.fiscal_year, "2027-28");
    }
  }
  const floor = payload(await callTool(null, "find_video_by_date", { date: "2027-01-27", kind: "floor_session" }));
  assert.equal(floor.machine_transcripts, undefined);
});

test("find_video_by_date on a day with no machine transcript: no machine_transcripts field at all", { skip }, async () => {
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-01-08" }));
  assert.equal(p.machine_transcripts, undefined);
});

test("find_bill_video S11 2027: passages that name the bill, each with a link to its second; the speaker's name only as a machine guess", { skip }, async () => {
  const r = await callTool(null, "find_bill_video", { print_no: "S11", session_year: 2027 });
  assert.ok(!r.isError, text(r));
  const p = payload(r);
  assert.deepEqual(ids(p), ["yt:fixtureSen1"]);
  const m = p.machine_transcripts[0];
  assert.equal(m.label, "machine transcript");
  assert.deepEqual(m.passages.map((x) => x.url), ["https://www.youtube.com/watch?v=fixtureSen1&t=14", "https://www.youtube.com/watch?v=fixtureSen1&t=30"]);
  assert.match(m.passages[0].text, /Senate Bill 11/);
  assert.equal(m.passages[0].speaker, undefined, "no name guess: no speaker name shown");
  assert.deepEqual(m.passages[1].speaker, { label: "SPEAKER_02", name_guess: "Sen. Example", name_source: "cue", is_guess: true });
  assert.match(p.betanyc.machine_transcripts, /machine guess/);
});

test("find_bill_video A22 2027: the Assembly clip, with its offset and no speaker names", { skip }, async () => {
  const p = payload(await callTool(null, "find_bill_video", { print_no: "A22", session_year: 2027 }));
  assert.deepEqual(ids(p), ["granicus:970001"]);
  const x = p.machine_transcripts[0].passages[0];
  assert.equal(x.offset, "00:00:09");
  assert.equal(x.opens_at_second, false);
  assert.equal(x.speaker, undefined);
});

test("find_bill_video S11 2025: a machine transcript from the 2027-2028 Legislature is not evidence for the 2025 bill", { skip }, async () => {
  const p = payload(await callTool(null, "find_bill_video", { print_no: "S11", session_year: 2025 }));
  assert.equal(p.machine_transcripts, undefined);
});

test("about_data: the machine transcripts are a source of their own, not official, with their import date", { skip }, async () => {
  const r = await callTool(null, "about_data", { topic: "machine-transcripts" });
  assert.ok(!r.isError, text(r));
  const t = text(r);
  assert.match(t, /machine transcript/i);
  assert.match(t, /BetaNYC produced this\. It is not an official record\./);
  assert.match(t, /2026-12-20T03:00:00-05:00/);
  const all = await callTool(null, "about_data", { topic: "all" });
  assert.match(text(all), /machine-transcripts|Machine transcripts/);
});

test("a committee event points only at a recording of its own committee (4.1.0 re-check)", async () => {
  const { withMachineVideo } = await import("../dist/handlers.js");
  const { SENATE_VIDEO_WHERE, NO_SENATE_VIDEO_LINK } = await import("../dist/videoFinder.js");
  const event = (committee) => ({ date: "2026-01-12", chamber: "senate", kind: "committee_meeting", committee, what_happened: [], record: [], video: [], video_status: "not linked", where_video_lives: SENATE_VIDEO_WHERE, missing: [NO_SENATE_VIDEO_LINK] });
  const items = (title) => [{ sitting: { event_date: "2026-01-12", kind: "committee", chambers: ["senate"] }, recording: { title } }];
  const status = (committee, title) => withMachineVideo(event(committee), items(title)).video_status;
  assert.equal(status("Elections", "Senate Standing Committee on Elections - 01/12/2026"), "see machine_transcripts");
  assert.equal(status("Rules", "Senate Standing Committee on Elections - 01/12/2026"), "not linked");
  assert.equal(status("Education", "Senate Standing Committee on Higher Education - 01/12/2026"), "not linked");
  assert.equal(status("Energy And Telecommunications", "Senate Standing Committee on Energy & Telecommunications - 01/12/2026"), "see machine_transcripts");
  // A joint meeting (#241): every committee its title names, and no other.
  const joint = "Joint Senate Standing Committee on Finance, Transportation and Corporations - 06/03/2026";
  for (const c of ["Finance", "Transportation", "Corporations, Authorities And Commissions"]) assert.equal(status(c, joint), "see machine_transcripts", c);
  assert.equal(status("Rules", joint), "not linked");
  assert.equal(status("Cultural Affairs, Tourism, Parks And Recreation", "Joint Standing Committee on Finance and Cultural Affairs, Tourism, Parks and Recreation - 06/02/26"), "see machine_transcripts");
  assert.equal(status("Veterans, Homeland Security And Military Affairs", "Joint Standing Committee on Finance - Veterans Homeland Security and Military Affairs - 06/02/26"), "see machine_transcripts");
  assert.equal(status("Investigations And Government Operations", "Joint Standing Committee on Finance Investigations and Government Operations - 06/02/26"), "see machine_transcripts");
  assert.equal(status("Higher Education", "Joint Standing Committee on Finance and Higher Education - 06/02/26"), "see machine_transcripts");
  assert.equal(status("Education", "Joint Standing Committee on Finance and Higher Education - 06/02/26"), "not linked");
  assert.equal(status("Finance", "Joint Senate Standing Committee Meeting - 06/10/2025"), "not linked");
  // Words after the list, or inside a longer name, name no committee.
  const { titleNames } = await import("../dist/momentTimes.js");
  const list = "Joint Senate Standing Committee on Finance and Transportation";
  for (const [title, committee, want] of [
    [`${list} \u2013 Health and Safety Briefing`, "Health", false], [`${list} \u2013 Health and Safety Briefing`, "Transportation", true],
    [`${list} - Rules for Public Comment - 06/03/2026`, "Rules", false], [`${list} - Rules for Public Comment - 06/03/2026`, "Finance", true],
    ["Senate Standing Committee on Mental Health and Developmental Disabilities - 01/12/2019", "Disabilities", false],
    ["Senate Standing Committee on Mental Health and Developmental Disabilities - 01/12/2019", "Mental Health", false],
    ["Joint Standing Committee on Finance, Mental Health and Developmental Disabilities - 01/12/2019", "Mental Health And Developmental Disabilities", true],
    ["Senate Standing Committee on Cities 1 - 04/08/2025", "Cities", false], ["Joint Standing Committee on Cities 1 and Finance - 04/08/2025", "Cities 1", true],
    ["Senate Standing Committee on Environmental Conservation- 05/12/2026", "Environmental Conservation", true],
    ["Senate Standing Committee on Housing, Construction, and Community Development - 05/12/2026", "Housing, Construction And Community Development", true],
    ["Senate Standing Committee on Health - January 7, 2027 (part 2)", "Health", true],
    ["Senate Standing Committee on Cities 1-04/08/2025", "Cities 1", true], ["Senate Standing Committee on Cities 1-04/08/2025", "Cities", false],
    ["Senate Standing Committee on Cities 1-04-08-2025", "Cities 1", true], ["Senate Standing Committee on Health Jan. 7th, 2027", "Health", true],
    ["2026 Joint Budget Subcommittee on Health - 03/18/2026", "Health", false],
    ["Senate Standing Committee on Artificial Intelligence - 01/12/2027", "Artificial Intelligence", true],
  ]) assert.equal(titleNames(title, committee), want, `${committee}: ${title}`);
  assert.deepEqual(withMachineVideo(event("Elections"), items("Senate Standing Committee on Elections - 01/12/2026")).missing, []);
});
