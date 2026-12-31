// The second a bill comes up in a Senate video (#181, #182, #184), held to the moments a person checked
// (eval/moments/known-moments.json, #160). Offline: a temporary corpus with the recorded official
// transcripts (test/fixtures/transcripts/) and the machine transcripts of the same videos
// (test/fixtures/moments/).
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
const tmp = mkdtempSync(join(tmpdir(), "nys-moment-times-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
process.env.NYS_CORPUS_DB = join(tmp, "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { ensureMachineTranscriptTables, normalizeBillNumbers } from "../scripts/lib/machine-transcripts.js";
import { ANSWER_BUDGET } from "../dist/limits.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: cannot build a fixture corpus";
const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const GOLD = read("../eval/moments/known-moments.json");
const { bills, recordings } = read("./fixtures/moments/recordings.json");
const DAYS = ["2026-01-12T1540", "2026-06-04T1351"].map((n) => read(`./fixtures/transcripts/${n}.json`));

if (Database) {
  const db = new Database(process.env.NYS_CORPUS_DB);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
  `);
  ensureMachineTranscriptTables(db);
  const bill = db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json, detail_level) VALUES (2025, ?, ?, ?, ?, ?)");
  for (const b of [...bills, read("./fixtures/transcripts/bill-S10642-2025.json").bill]) bill.run(b.basePrintNo, b.basePrintNo, b.title, JSON.stringify(b), b.amendments ? "full" : "summary");
  for (const t of DAYS) db.prepare("INSERT INTO floor_transcripts VALUES (?, 2026, 1, ?)").run(t.dateTime, JSON.stringify({ dateTime: t.dateTime, sessionType: t.sessionType, text: t.text }));
  // One day, two sittings that both read S77, and a video of the evening one only.
  const S77 = (sponsor) => ` 1                 THE SECRETARY:   Calendar Number 5, Senate Print 77, by Senator ${sponsor},\n 2   an act to amend the Education Law, in relation to school buses.`;
  bill.run("S77", "S77", "Buses", JSON.stringify({ basePrintNo: "S77", printNo: "S77", session: 2025, title: "Buses", activeVersion: "", actions: { items: [], size: 0 } }), "summary");
  for (const [dt, text] of [["2026-03-02T11:00", ` 1                 THE SECRETARY:   Calendar Number 9, Senate Print 77, is restored.`], ["2026-03-02T18:00", S77("Krueger")]]) {
    db.prepare("INSERT INTO floor_transcripts VALUES (?, 2026, 1, ?)").run(dt, JSON.stringify({ dateTime: dt, sessionType: "Regular Session", text }));
  }
  const evening = { source_id: "yt:evening0001", sitting_id: "senate:2026-03-02:floor:regular:1", event_date: "2026-03-02", kind: "floor", title: "New York State Senate Session - 03/02/2026", url: "https://www.youtube.com/watch?v=evening0001", duration_s: 60,
    segments: [[20, 28, "Calendar number 5, Senate Print 77 by Senator Krueger, an act to amend the education law in relation to school buses."]] };
  for (const r of [...recordings, evening]) {
    db.prepare("INSERT INTO video_sittings VALUES (?, 2025, ?, ?, 'senate', 'senate', ?, 'regular', 1, 2025, NULL)").run(r.sitting_id, r.event_date, Number(r.event_date.slice(0, 4)), r.kind);
    db.prepare("INSERT INTO video_recordings VALUES (?, ?, ?, ?, NULL, ?, NULL)").run(r.source_id, r.sitting_id, r.url, r.duration_s, r.title);
    db.prepare(`INSERT INTO machine_transcripts (source_id, label, kind_of_text, engine, language, chunked, segments, chars, content_sha256, record_sha256, made_at) VALUES (?, 'machine', 'machine transcript', 'test', 'en', 0, ?, 1, ?, 'x', '2026-12-01T00:00:00-05:00')`)
      .run(r.source_id, r.segments.length, r.source_id);
    const seg = db.prepare("INSERT INTO machine_transcript_segments (source_id, i, start_s, end_s, text, text_index) VALUES (?, ?, ?, ?, ?, ?)");
    r.segments.forEach(([a, b, t], i) => seg.run(r.source_id, i, a, b, t, normalizeBillNumbers(t)));
  }
  db.close();
}

// After the corpus path is set: these read it when they load.
const { blocksFor } = await import("../dist/floorBlocks.js");
const { callTool } = await import("../dist/handlers.js");
const { calledAt, heardWords, lineUp, timeBlocks } = await import("../dist/momentTimes.js");
const { billNumber } = await import("../dist/billDiscussion.js");
beforeEach(() => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }));
afterEach(() => mock.restoreAll());

const find = async (print_no) => {
  const r = await callTool(null, "find_bill_video", { print_no, session_year: 2025 });
  const text = r.content.map((c) => c.text).join("\n");
  assert.ok(Buffer.byteLength(text) <= ANSWER_BUDGET, `${print_no}: ${Buffer.byteLength(text)} bytes`);
  return { p: JSON.parse(r.content[0].text.split("\n\n---\n")[0]), text };
};
const seconds = (url) => Number(/[?&]t=(\d+)/.exec(url)?.[1]);
const clock = (s) => s.split(":").reduce((a, x) => a * 60 + Number(x), 0);
const KIND = { "floor-laid-aside": "laid aside", "floor-debate": "debated" };

for (const m of GOLD.moments) {
  test(`known moment: ${m.bill} ${m.date} ${m.kind} opens within ${GOLD.tolerance_seconds} seconds of ${m.start_seconds}`, { skip }, async () => {
    const { p } = await find(m.bill);
    const day = p.events.filter((e) => e.chamber === "senate" && e.date === m.date);
    const links = m.kind === "committee"
      ? day.filter((e) => e.kind === "committee_meeting").flatMap((e) => e.video)
      : day.flatMap((e) => e.moments ?? []).filter((x) => x.status === KIND[m.kind]).map((x) => x.video);
    const hit = links.filter((v) => v?.url.includes(m.youtube_id) && v.starts_at);
    assert.equal(hit.length, 1, JSON.stringify(day));
    assert.ok(Math.abs(seconds(hit[0].url) - m.start_seconds) <= GOLD.tolerance_seconds, `${hit[0].url}, known ${m.start_seconds}`);
    assert.equal(clock(hit[0].starts_at), seconds(hit[0].url));
    assert.match(hit[0].sure, /^(high|medium)$/);
    if (m.end_seconds) assert.ok(Math.abs(clock(hit[0].ends_at) - m.end_seconds) <= GOLD.tolerance_seconds, `${hit[0].ends_at}, known ${m.end_seconds}`);
  });
}

test("known misses (Rules never says these bills' numbers) get no time, never a wrong one", { skip }, async () => {
  const rules = (await find("S8646A")).p.events.filter((e) => e.chamber === "senate" && e.committee === "Rules");
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].video, []);
  const miss = GOLD.known_misses.find((m) => m.bill === "S10642");
  const segments = recordings.find((r) => r.source_id === `yt:${miss.youtube_id}`).segments.map(([start_s, end_s, text]) => ({ start_s, end_s, text }));
  assert.equal(calledAt(segments, [billNumber("S10642"), billNumber("A11560")], 2025), null);
});

test("S8646A: the debate has a link though its number was misheard there; the method is said; the transcript's words are untouched", { skip }, async () => {
  const { p, text } = await find("S8646A");
  const floor = p.events.find((e) => e.kind === "floor_session" && e.moments);
  assert.equal(floor.video_status, "time-stamped link");
  assert.equal(floor.where_video_lives, undefined);
  assert.ok(!floor.missing.some((x) => /No link/.test(x)));
  assert.deepEqual(floor.moments.map(({ video, ...m }) => m), blocksFor(DAYS[0].text, ["S8646A", "A10221"], 2025));
  assert.match(p.notes.join(" "), /BetaNYC lined up its words with its machine transcript.*sure is high when/);
  assert.match(text, /^Machine transcripts: made by BetaNYC/m);
});

test("a reading missing from the video gets no time; the same bill's later reading keeps its own", () => {
  const text = DAYS[0].text;
  const blocks = blocksFor(text, ["S8646A"], 2025);
  const r = recordings.find((x) => x.source_id === "yt:reAMCg8QWtw");
  const heard = (segments) => heardWords({ source_id: r.source_id, url: r.url }, segments.map(([start_s, end_s, text]) => ({ start_s, end_s, text })));
  const [first, debate] = timeBlocks(text, blocks, [heard(r.segments.filter(([a]) => a > 700))]);
  assert.equal(first, null);
  assert.ok(Math.abs(seconds(debate.url) - 2738) <= 30, debate.url);
  assert.deepEqual(timeBlocks(text, blocks, [heard([[0, 9, "Good afternoon. The Senate will come to order."]])]), [null, null]);
  assert.deepEqual(timeBlocks(text, blocks, []), [null, null]);
});

test("lineUp: words match in order only, and a sentence said twice is matched only where the gap tells which", () => {
  const w = (s) => s.split(" ");
  const twice = "lay the bill aside please";
  const a = w(`one two three four five six ${twice} seven eight nine ten eleven twelve ${twice}`);
  const b = w(`one two three four five six seven eight nine ten eleven twelve ${twice}`);
  const map = lineUp(a, b);
  assert.equal(map.get(6), undefined, "the first saying is not in b");
  assert.equal(map.get(17), 12);
  assert.equal(lineUp(w("a b c d"), w("e f g h")).size, 0);
});

test("a committee's call of the bill, not talk of it: the sentence that calls it, by its number even alone", () => {
  const bill = [billNumber("S9682")];
  const seg = (...texts) => texts.map((text, i) => ({ start_s: i * 10, end_s: i * 10 + 10, text }));
  const at = (...texts) => calledAt(seg(...texts), bill, 2025);
  // The agenda gone over first, then the call.
  assert.deepEqual(at("Today we have S9682, a good one.", "Aye.", "The bill is reported. The next bill is Senate Bill 9682 by Senator Liu."), { second: 20 + 10 * (22 / 71), sure: "high" });
  // "96.82, Lue": Rules says the number alone.
  assert.deepEqual(at("In favor, opposed, bill is reported, 96.82, Lue."), { second: 0, sure: "medium" });
  assert.equal(at("In favor, opposed, bill is reported, 96.54, Murray."), null);
  // Not this bill: money, a longer number, the Assembly's bill, a year, a count.
  for (const t of ["It costs $9,682 a year.", "Call 19682 now.", "Bill 96823 by Senator Liu.", "Assembly Bill 9682 by Mr. Smith.", "A9682 is the same."]) assert.equal(at(t), null, t);
  assert.equal(calledAt(seg("We passed it in 2026, by a lot."), [billNumber("S2026")], 2025), null);
  assert.equal(calledAt(seg("All 420 members were there."), [billNumber("S420")], 2025), null);
  assert.equal(calledAt(seg("Our second bill right now, 420 by Senator Liu."), [billNumber("S420")], 2025).sure, "medium");
});

// ── Review round 1 ────────────────────────────────────────────────────────────

/** An official transcript from lines, numbered as the Senate prints them. */
const official = (...lines) => lines.map((l, i) => `${String(i + 1).padStart(2)}                 ${l}`).join("\n");
const REC = (id) => ({ source_id: `yt:${id}`, url: `https://www.youtube.com/watch?v=${id}` });
const heardAt = (id, ...segs) => heardWords(REC(id), segs.map(([start_s, end_s, text]) => ({ start_s, end_s, text })));
const MONEY = official("THE SECRETARY:   Calendar Number 624, Assembly Bill Number 7635, by Assemblymember Pretlow,",
  "an act making appropriations for the support of government.", "ACTING PRESIDENT COONEY:   There is a message of necessity", "and appropriation at the desk.");
const A7635 = [{ status: "read", calendar_no: 624, print_no: "A7635", pages: "1:1-1:4" }];
const money = (cal, print, t = 100) => [[t, t + 7, `Calendar number ${cal}, Assembly number ${print} by Assemblymember Pretlow, an act making appropriations for the support of government.`], [t + 8, t + 12, "There is a message of necessity and appropriation at the desk."]];

test("another bill read in the same words is not this bill: its numbers say so (A7635, 2025-04-03)", () => {
  assert.deepEqual(timeBlocks(MONEY, A7635, [heardAt("other", ...money(625, 7695))]), [null]);
  const [v] = timeBlocks(MONEY, A7635, [heardAt("other", ...money(625, 7695)), heardAt("right", ...money(624, "76 35", 732))]);
  assert.equal(v.url, "https://www.youtube.com/watch?v=right&t=732");
  // One of the two numbers is enough, however it is written; none, or a small number later on, is not.
  for (const [cal, print] of [[624, 7695], ["six twenty four", "7,695"], [625, 7635], [1, "7000 635"]]) assert.ok(timeBlocks(MONEY, A7635, [heardAt("x", ...money(cal, print))])[0], `${cal} ${print}`);
  assert.deepEqual(timeBlocks(MONEY, A7635, [heardAt("x", ...money("", ""))]), [null]);
});

test("a time never steps back over a silence, and a printed speaker's label is not a spoken word (S4552A, A136)", () => {
  const text = official("ACTING PRESIDENT MAYER:   Thank you.", "The Secretary will read.",
    "THE SECRETARY:   Calendar Number 1809, Senate Print 4552A, by Senator Fahy, an act to amend the Public Health Law.");
  const block = [{ status: "laid aside", calendar_no: 1809, print_no: "S4552A", pages: "1:3-1:3" }];
  const [v] = timeBlocks(text, block, [heardAt("x", [7901, 7902, "Thank you. The secretary will read."], [7959.7, 7966, "Calendar number 1809, Senate Print 4552A by Senator Fahey, an act to amend the public health law."])]);
  assert.equal(v.starts_at, "02:12:39");
  // Its first words misheard: still not across the silence.
  const [w] = timeBlocks(text, block, [heardAt("x", [7901, 7902, "Thank you."], [7959.7, 7966, "1809, Senate Print 4552A by Senator Fahey, an act to amend the public health law."])]);
  assert.equal(w.starts_at, "02:12:39");
});

test("ends_at only where a vote is announced: none with no vote (A1515, 2025-06-13), and never after the pause that follows one (S742)", () => {
  const text = official("THE SECRETARY:   Calendar Number 17, Senate Print 742, by Senator Addabbo, an act to amend the Insurance Law.",
    "ACTING PRESIDENT MAYER:   Read the last section. Call the roll. Announce the results.", "THE SECRETARY:   Ayes, 45.", "ACTING PRESIDENT MAYER:   The bill is passed.");
  const block = { status: "voted", calendar_no: 17, print_no: "S742", pages: "1:1-1:4" };
  const rec = heardAt("x", [143, 147, "Calendar number 17, Senate Print 742 by Senator Adabo, an act to amend the insurance law."],
    [148, 159, "Read the last section. Call the roll. Announce the results."], [159.5, 161, "Ayes 45. The bill is passed."], [187, 188, "There's a substitute."]);
  assert.equal(timeBlocks(text, [{ ...block, result: "passed, Ayes 45" }], [rec])[0].ends_at, "00:02:41");
  assert.equal(timeBlocks(text, [block], [rec])[0].ends_at, undefined, "the transcript has no vote result");
  const gone = heardAt("x", [143, 147, "Calendar number 17, Senate Print 742 by Senator Adabo, an act to amend the insurance law."],
    [148, 159, "Read the last section. Call the roll. Announce the results."]);
  assert.equal(timeBlocks(text, [{ ...block, result: "passed, Ayes 45" }], [gone])[0].ends_at, undefined, "the vote itself is not heard");
});

test("what is not a call of this bill gets no time, or the later true call", () => {
  const seg = (texts) => texts.map((text, i) => ({ start_s: i * 10, end_s: i * 10 + 10, text }));
  const at = (print, ...texts) => calledAt(seg(texts), [billNumber(print)], 2025);
  const CALL = "The next bill is Senate Bill 8646 by Senator Gonzalez.";
  for (const said of [["Senate Bill 8646 of 2023."], ["We have 8646 people."], ["Assembly Bill", "8646 by Smith."], ["864 6."],
    ["Senate Bill 8646 is by far the most important bill."], ["The 2023", "Senate Bill 8646 by Senator Gonzalez."]]) {
    assert.equal(at("S8646", ...said), null, said.join(" / "));
    assert.deepEqual(at("S8646", ...said, CALL), { second: said.length * 10, sure: "high" }, said.join(" / "));
  }
  for (const said of ["This costs 1,000 dollars.", "Over 1,000 people signed.", "Under section 1000 of the tax law.", "The next bill costs 1000 dollars."]) assert.equal(at("S1000", said), null, said);
  assert.equal(at("S864", "864 6 by Senator Gonzalez."), null);
  assert.equal(at("S5208", "Second bill is 55208 by Senator Lee."), null, "the end of a longer number");
  assert.equal(at("S1234", "Senate Bill 1234, 5678 by Senator Smith."), null);
  assert.deepEqual(at("S5678", "Senate Bill 1234, 5678 by Senator Smith."), { second: 0, sure: "medium" });
  // True calls by the number alone.
  for (const [print, said] of [["S1004", "In favor, opposed, bill is reported, 1004 Brooke."], ["S1169", "All in favor or opposed, the bill's report at 1169 Gonzales."], ["S9682", "Bill is reported, 9682, Liu."],
    ["S1105", "Bill number 1105, sponsor Senator Matera, an act directing."], ["S2011", "Next. Bill number 2011, sponsor Senator Parker."], ["S2355", "Next bill, 2355 by yours truly."]]) {
    assert.deepEqual(at(print, said)?.sure, "medium", said);
  }
});

test("two sittings, one recording: only the sitting whose moment is in it gets the video", { skip }, async () => {
  const day = (await find("S77")).p.events.filter((e) => e.date === "2026-03-02" && e.sitting);
  assert.deepEqual(day.map((e) => [e.sitting.date_time, e.moments?.length, e.video.length]), [["2026-03-02T11:00", 1, 0], ["2026-03-02T18:00", 1, 1]]);
  assert.equal(day[0].video_status === "time-stamped link", false);
});
