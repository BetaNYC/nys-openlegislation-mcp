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
  // A day whose video does not have the reading.
  bill.run("S78", "S78", "Trains", JSON.stringify({ basePrintNo: "S78", printNo: "S78", session: 2025, title: "Trains", activeVersion: "", actions: { items: [], size: 0 } }), "summary");
  db.prepare("INSERT INTO floor_transcripts VALUES ('2026-03-03T11:00', 2026, 1, ?)").run(JSON.stringify({ dateTime: "2026-03-03T11:00", sessionType: "Regular Session", text: S77("Lee").replace("77", "78") }));
  const silent = { ...evening, source_id: "yt:silent00001", sitting_id: "senate:2026-03-03:floor:regular:1", event_date: "2026-03-03", url: "https://www.youtube.com/watch?v=silent00001", segments: [[1, 5, "Good morning, the Senate will come to order."]] };
  for (const r of [...recordings, evening, silent]) {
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
  return { p: JSON.parse(r.content[0].text), text };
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
  assert.match(p.notes.join(" "), /opens where the chair calls the bill.*medium when it is called without its house, only its sponsor is said, or it is named without a call/);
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
  assert.deepEqual(at("Today we have S9682, a good one.", "Aye.", "The bill is reported. The next bill is Senate Bill 9682 by Senator Liu."), { second: 20 + 10 * (22 / 71), sure: "high", whole: true });
  // "96.82, Lue": Rules says the number alone.
  assert.deepEqual(at("In favor, opposed, bill is reported, 96.82, Lue."), { second: 0, sure: "medium", whole: true });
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
    assert.deepEqual(at("S8646", ...said, CALL), { second: said.length * 10, sure: "high", whole: true }, said.join(" / "));
  }
  for (const said of ["This costs 1,000 dollars.", "Over 1,000 people signed.", "Under section 1000 of the tax law.", "The next bill costs 1000 dollars."]) assert.equal(at("S1000", said), null, said);
  assert.equal(at("S864", "864 6 by Senator Gonzalez."), null);
  assert.equal(at("S5208", "Second bill is 55208 by Senator Lee."), null, "the end of a longer number");
  assert.equal(at("S1234", "Senate Bill 1234, 5678 by Senator Smith."), null);
  assert.equal(at("S5678", "Senate Bill 1234, 5678 by Senator Smith.").sure, "medium");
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

// ── Review round 2 ────────────────────────────────────────────────────────────

test("a chair's call beats talk of the bill, and another senator's bill is not this one (S441A, S3243A)", () => {
  const seg = (texts) => texts.map((text, i) => ({ start_s: i * 100, end_s: i * 100 + 10, text }));
  const by = (print, sponsor) => [{ ...billNumber(print), bill: { sponsor: { member: { shortName: sponsor } } } }];
  const SENATORS = ["PARKER", "COONEY", "MYRIE", "MAYER", "WEBB", "WEBER"];
  const at = (bills, ...texts) => calledAt(seg(texts), bills, 2025, SENATORS);
  const s441 = "I also want to express our coalition's full support for another bill in the agenda today, which is S44-1A by Senator Mayri, which would add Haitian Creole.";
  assert.deepEqual(at(by("S441", "MYRIE"), s441, "The next bill is Senate Bill 441A by Senator Myrie."), { second: 100, sure: "high", whole: true });
  assert.equal(at(by("S441", "MYRIE"), s441), null, "talk alone gives no time");
  assert.equal(at(by("S3243", "COONEY"), "The bill is reported, 3-2-4-3, Parker.", "The bill is reported, 3243 CUNY.").second, 100);
  assert.equal(at(by("S3243", "COONEY"), "The bill is reported, 3243, Parker."), null, "another senator's name");
  for (const talk of ["I support S1234 for New York families.", "We should pass S1234 by Friday.", "Please move S1234 by Friday."]) {
    assert.equal(at(by("S1234", "MAYER"), talk, "The next bill is Senate Bill 1234 by Senator Mayor.")?.second, 100, talk);
    assert.notEqual(at(by("S1234", "MAYER"), talk)?.sure, "high", talk);
  }
  // A misheard sponsor is still the sponsor; a call taken back is no call; a new sentence is not a name.
  assert.equal(at(by("S2053", "WEBB"), "We now have 2053A by Senator Weber. An act to amend the education law.")?.second, 0);
  assert.equal(at(by("S553", "MAYER"), "The fifth bill is Senate Bill 553. I'm sorry, I missed one.", "Now the fifth bill, Senate Bill 553 by Senator Mayer.")?.second, 100);
  assert.equal(at(by("S5132", "MAYER"), "It is moved. Senate Bill 5132. Did we do that?", "Okay, Senate Bill 5132, sponsored by Senator Mayer. An act to amend the banking law.")?.second, 100);
});

test("a spoken number is read whole: calendar 7 is not in \"twenty seven\" or \"seven thousand\"", () => {
  const text = official("THE SECRETARY:   Calendar Number 7, Senate Print 8646A, by Senator Gonzalez, an act to amend the Election Law.");
  const block = [{ status: "laid aside", calendar_no: 7, print_no: "S8646A", pages: "1:1-1:1" }];
  const read = (cal, print) => timeBlocks(text, block, [heardAt("x", [10, 18, `Calendar number ${cal}, Senate print ${print} by Senator Gonzalez, an act to amend the election law.`])])[0];
  for (const cal of ["twenty seven", "seven thousand", "27", "seventy"]) assert.equal(read(cal, "846 a"), null, cal);
  for (const [cal, print] of [["seven", "846 a"], ["7", "8464"], ["twenty seven", "8646A"], ["27", "86 46"], ["nine", "eight thousand six hundred forty six"]]) assert.ok(read(cal, print), `${cal} ${print}`);
});

test("ends_at: never the vote of another bill read in between, nor a count that is not this vote's (S742, S995)", () => {
  const text = official("THE SECRETARY:   Calendar Number 17, Senate Print 742, by Senator Addabbo, an act to amend the Insurance Law.",
    "ACTING PRESIDENT MAYER:   Read the last section. Call the roll. Announce the results.", "THE SECRETARY:   Ayes, 45.", "ACTING PRESIDENT MAYER:   The bill is passed.");
  const block = [{ status: "voted", calendar_no: 17, print_no: "S742", pages: "1:1-1:4", result: "passed, Ayes 45" }];
  const end = (...then) => timeBlocks(text, block, [heardAt("x", [100, 106, "Calendar number 17, Senate Print 742 by Senator Adabo, an act to amend the insurance law."], ...then)])[0]?.ends_at;
  assert.equal(end([107, 112, "Read the last section. Call the roll. Announce the results. Ayes 45. The bill is passed."]), "00:01:52");
  assert.equal(end([107, 112, "Read the last section. Call the roll. Announce the results. Ayes 52. The bill is passed."]), undefined, "another count");
  const other = [107, 113, "Laid aside. We will come back to that later on today, thank you all very much. Calendar number 18, Senate Print 995 by Senator Lee, an act to amend the tax law."];
  assert.equal(end(other, [114, 119, "Read the last section. Call the roll. Announce the results. The bill is passed."]), undefined, "another reading");
});

test("no note on timed moments when no moment has a time, and the untimed link still names its source", { skip }, async () => {
  const { p, text } = await find("S78");
  assert.match(text, /Machine transcripts: made by BetaNYC/, "the untimed link still names where it came from");
  const day = p.events.find((e) => e.date === "2026-03-03");
  assert.ok(day.moments.length && day.video.length && !day.moments.some((m) => m.video), JSON.stringify(day));
  assert.doesNotMatch(p.notes.join(" "), /moments\.video opens/);
});

// ── Last review round ─────────────────────────────────────────────────────────

const S742 = official("THE SECRETARY:   Calendar Number 17, Senate Print 742, by Senator Addabbo, an act to amend the Insurance Law.",
  "ACTING PRESIDENT MAYER:   Read the last section. Call the roll. Announce the results.", "THE SECRETARY:   Ayes, 45. Nays, 15.", "ACTING PRESIDENT MAYER:   The bill is passed.");
const endOf = (...then) => timeBlocks(S742, [{ status: "voted", calendar_no: 17, print_no: "S742", pages: "1:1-1:4", result: "passed, Ayes 45, Nays 15" }],
  [heardAt("x", [100, 106, "Calendar number 17, Senate Print 742 by Senator Adabo, an act to amend the insurance law."], ...then)])[0]?.ends_at;
const CLOSE = (count) => `Read the last section. Call the roll. Announce the results. ${count} The bill is passed.`;

test("ends_at: ayes are compared with ayes and nays with nays", () => {
  for (const ok of ["Ayes 45, nays 15.", "Eyes 45, days 15.", "Ayes 45, ayes 15.", "Ayes 45."]) assert.ok(endOf([107, 112, CLOSE(ok)]), ok);
  for (const other of ["Ayes 52, nays 15.", "Ayes 15, nays 45.", "Ayes 45, nays 3."]) assert.equal(endOf([107, 112, CLOSE(other)]), undefined, other);
});

test("ends_at: another bill read in between is seen however it is heard, and right after a short item; a nomination's vote is not a bill's", () => {
  for (const next of ["Calendar 18, Senate print 995 by Senator Lee, an act to amend the tax law.", "Center print 995 by Senator Lee, an act to amend the tax law.",
    "Calendar number 18, pardon me, the Senate print 995 by Senator Lee.", "Number 18, assembly number 9951 by Assemblymember Lee."]) {
    assert.equal(endOf([107, 112, `Laid aside. ${next}`], [113, 118, CLOSE("Ayes 45, nays 15.")]), undefined, next);
  }
  assert.ok(endOf([107, 112, "In relation to calendar 17, voting in the negative."], [113, 118, CLOSE("Ayes 45, nays 15.")]), "its own calendar number is no other bill");
  assert.equal(endOf([107, 118, "Read the last section. Call the roll. Announce the results on the nomination. Ayes 45, nays 15. The bill is passed."]), undefined);
});

test("a spoken tens word and a unit are one number, and a stray digit does not make a calendar number", () => {
  const at = (calendar, said, print = "9999") => timeBlocks(official(`THE SECRETARY:   Calendar Number ${calendar}, Senate Print 8646A, by Senator Gonzalez, an act to amend the Election Law.`),
    [{ status: "laid aside", calendar_no: calendar, print_no: "S8646A", pages: "1:1-1:1" }],
    [heardAt("x", [10, 18, `Calendar number ${said}, Senate print ${print} by Senator Gonzalez, an act to amend the election law.`])])[0];
  assert.equal(at(207, "twenty seven"), null);
  assert.equal(at(624, "624 5"), null);
  assert.ok(at(207, "207") && at(27, "twenty seven") && at(1304, "130 4"));
  // S1422A, 2026-06-03: "calendar number 1609 714 22 a by senator Liu".
  assert.ok(at(1609, "1609 714 22 a"));
});

test("talk right after the sponsor is not a call, and coming to the bill beats a sentence that opens with it", () => {
  const seg = (texts) => texts.map((text, i) => ({ start_s: i * 100, end_s: i * 100 + 10, text }));
  const at = (...texts) => calledAt(seg(texts), [billNumber("S441")], 2025);
  const talk = "Senate Bill 441A by Senator Myrie deserves your support.";
  const call = "The next bill is Senate Bill 441A by Senator Myrie.";
  assert.equal(at(talk), null);
  assert.equal(at(talk, call).second, 100);
  assert.equal(at("Senate Bill 441A by Senator Myrie is on page two.", call).second, 100);
  assert.equal(at("Senate Bill 441A by Senator Myrie, an act for the support of schools.").sure, "high", "\"support\" in a title is no talk");
});
