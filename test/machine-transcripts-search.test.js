// Machine-transcript bill search (#177 review, lane G). Speech recognition writes bill numbers many
// ways: "S6953", "6953A", "10,571". The full-text search must find all of them (the index splits
// "10,571" into two words and keeps "s6953" and "6953a" whole), and the answer lists the newest
// recordings first and says how many more name the bill. Every id, number and word is made up.
// No network: a generation is built in a temporary folder and imported.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-mt-search-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test, mock } from "node:test";
import assert from "node:assert/strict";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";

const recordings = [
  ["mtSearch001", "2027-02-01", "We now take up S6953 on the calendar."],
  ["mtSearch002", "2027-02-02", "Senate Bill 6953A, as amended, is before the house."],
  ["mtSearch003", "2027-02-03", "Senate Bill 10,571 is before us."],
  ["mtSearch004", "2027-02-04", "Senate Bill 69530 is a different bill."],
  ["mtSearch005", "2027-02-05", "We passed S10,571 yesterday."],
  ["mtSearch006", "2027-02-06", "Senate Bill 10,571A is before us."],
  // The year is said in the segment before: this is the 2025 bill, not S10571 of 2027.
  ["mtSearch007", "2027-02-07", "Senate Bill 10571 was vetoed.", "Let us recall the 2025"],
];
// #177 review round 3 (G, MED): only a year attached to the mention blocks it, in the segment or
// across the boundary right at the mention.
recordings.push(
  ["mtYear00001", "2027-02-08", "Senate Print 1234 is before the house.", "We closed the budget in 2025"],
  ["mtYear00002", "2027-02-09", "Senate Print 2345, by Senator Krueger, an act to amend Chapter 56 of the Laws of 2019."],
  ["mtYear00003", "2027-02-10", "Senate Print 3456 takes effect in 2029."],
  // Possible, not confirmed: another session's year said with it, and a chamberless number.
  ["mtPoss00001", "2027-02-11", "Senate Bill 4321 of 2025 was discussed again. The sponsor did not answer the question."],
  ["mtPoss00002", "2027-02-12", "Bill Number 5432 was read."],
  ["mtTwin00001", "2027-02-13", "Calendar number 1787, Assembly number 7,777 by Assemblymember Barrett, an act to amend the law."],
  ["mtBroke0001", "2027-02-17", "Senate print 41 36 20 by Senator Ortt. Assembly number 13 325 is substituted. Senate bill 43 3rd reading. Senate Print 70-53 by Senator Webb. Assembly number 17 ,0006C, Budget Bill. Senate Bill 44-2027."],
  ["mtAyes00001", "2027-02-15", "Voting in the negative, Senator Weik. I-S-57, A-S-1. I.S. 58."],
  ["mtTally0001", "2027-02-18", "Voting in the negative, Senator Walczyk. I ask 59, a .s. 1. The bill is passed. I .s. 39, Ne .s. 23. Ayes 41, a .s 14. I-36 and A-16. I-37, A-22. It is a once-in-a-40-year dynamic."],
  ["mtBroke0002", "2027-02-19", "Next bill s 46 49 a by Chair Kavanagh. Bill number S-7-8-4-3. A1-98-Brisport. Then S 47 3rd reading, S48-2027 and Bill S .49 by Senator Skoufis. Senate Bill 52. 80B by Senator Krueger. Senate Bill 53. 10 members spoke."],
  ["mtMany00001", "2027-02-16", "Senate Print 9999 is taken up.", undefined, ["Senate Print 9999 is debated.", "Senate Print 9999 again.", "Read Senate Print 9999.", "Senate Print 9999 is passed."]],
  // #248: a bill read with only its chamber and number.
  ["mtBare00001", "2027-02-20", "Assembly 9361, calendar number 716, Mr. Otis, an act to amend the tax law. Assembly 94-51, calendar number 735. The Assembly 150 members strong."],
  ["mtBare00002", "2027-02-21", "Next bill on the agenda, Senate 4867A by Senator Fahey, an act to amend the insurance law."],
  ["mtTwin00002", "2027-02-14", "Bill Number 7777 was read."],
);
// Many recordings on one day: a by-date answer over the size budget (#177 review, round 3).
for (let k = 1; k <= 60; k++) recordings.push([`mtDay${String(k).padStart(6, "0")}`, "2027-05-03", "The Senate is in session.", undefined, [], `Senate Session - 2027-05-03 part ${k} of a very long day, with a long descriptive title for the test`]);
// Long turns naming S12 in many recordings: an answer over the size budget (#177 review, round 2).
const LONG = (k) => `Turn ${k}. ` + "The sponsor spoke at length about the measure and its history. ".repeat(6) + "Senate Bill 12 is the subject. " + "Members asked about costs, the timeline and the agencies involved. ".repeat(6);
for (let d = 1; d <= 14; d++) recordings.push([`mtBig${String(d).padStart(6, "0")}`, `2027-04-${String(d).padStart(2, "0")}`, LONG(1), LONG(0), [LONG(2), LONG(3), LONG(4)]]);
for (let d = 1; d <= 12; d++) recordings.push([`mtLimit${String(d).padStart(4, "0")}`, `2027-03-${String(d).padStart(2, "0")}`, "Senate Bill 11 is read a third time."]);

if (Database) {
  const { dataKey } = await import("../scripts/lib/session-clock.js");
  const lib = await import("../scripts/lib/machine-transcripts.js");
  const dir = join(tmp, "gen");
  mkdirSync(dir);
  for (const [id, date, line, before, more = [], longTitle] of recordings) {
    const source_id = `yt:${id}`;
    const title = longTitle ?? `Senate Session - ${date} (test)`;
    const segments = [
      { i: 0, start_s: 0, end_s: 5, text: before ?? "The Senate will come to order.", speaker: { label: "SPEAKER_00", name_guess: null, name_source: null, confidence: null } },
      { i: 1, start_s: 5, end_s: 12, text: line, speaker: { label: "SPEAKER_01", name_guess: null, name_source: null, confidence: null } },
      ...more.map((text, k) => ({ i: 2 + k, start_s: 12 + 7 * k, end_s: 19 + 7 * k, text, speaker: { label: "SPEAKER_01", name_guess: null, name_source: null, confidence: null } })),
    ];
    const rec = {
      format: 1, kind_of_text: "machine transcript", label: "machine", source_id,
      sitting_id: `senate:${date}:floor:regular:1`,
      data_key: dataKey({ event_date: date, chamber: "senate", kind: "floor", session_type: "regular", source_id, title }),
      media: { url: `https://www.youtube.com/watch?v=${id}`, duration_s: 60, title, published_at: null, sha256_audio: null },
      asr: { engine: "test engine", engine_version: null, pipeline_commit: null, made_at: "2027-03-13T02:00:00-04:00", language: "en", chunked: false },
      segments,
      checks: { segments: segments.length, chars: segments.reduce((n, s) => n + [...s.text].length, 0), content_sha256: lib.contentSha256(segments) },
    };
    writeFileSync(join(dir, lib.exportFileName(source_id)), JSON.stringify(rec));
  }
  lib.writeGenerationManifest(dir, { generation: "mt-test-search", now: new Date("2027-03-13T07:00:00Z") });
  const db = new Database(CORPUS);
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const r = lib.importDirectory(db, dir, { now: new Date("2027-03-13T08:00:00Z") });
  if (r.refused || r.rejected.length) throw new Error(`import failed: ${JSON.stringify(r)}`);
  db.close();
}

const { machineBillMentions, machineNote } = await import("../dist/machineTranscripts.js");
const idsOf = (m) => m.items.map((i) => i.recording.source_id);

test("S6953 is found written S6953 and 6953A, never as 69530", { skip }, async () => {
  const m = await machineBillMentions("S", "6953", 2027);
  assert.deepEqual(idsOf(m).sort(), ["yt:mtSearch001", "yt:mtSearch002"]);
  assert.equal(m.more, 0);
});

test("S10571 is found written 10,571", { skip }, async () => {
  const m = await machineBillMentions("S", "10571", 2027);
  assert.deepEqual(idsOf(m), ["yt:mtSearch006", "yt:mtSearch005", "yt:mtSearch003"]);
});

// #177 review round 2 (G, MED): "S10,571" and "10,571A" are S10571, never S10.
// #177 review round 2 (G, MED): the year rule reads across the segment boundary.
test("a year said at the end of the segment before blocks the match", { skip }, async () => {
  const m = await machineBillMentions("S", "10571", 2027);
  assert.ok(!idsOf(m).includes("yt:mtSearch007"), JSON.stringify(idsOf(m)));
});

test("S10,571 and Senate Bill 10,571A are S10571, never S10", { skip }, async () => {
  const m = await machineBillMentions("S", "10", 2027);
  assert.deepEqual(idsOf(m), []);
});

test("the index holds bill numbers joined at the thousands, so S10,571 is one word", { skip }, () => {
  const db = new Database(CORPUS, { readonly: true });
  try {
    const n = (q) => db.prepare("SELECT COUNT(*) n FROM machine_transcript_fts WHERE machine_transcript_fts MATCH ?").get(q).n;
    assert.equal(n('"s10571"'), 1);
    assert.equal(n('"10571a"'), 1);
    assert.equal(n('"s10"'), 0);
  } finally {
    db.close();
  }
});

test("the query and the index normalize bill numbers the same way", async () => {
  const { normalizeBillNumbers: ts } = await import("../dist/machineTranscripts.js");
  const { normalizeBillNumbers: js } = await import("../scripts/lib/machine-transcripts.js");
  for (const t of ["S10,571", "Senate Bill 10,571A", "10,571", "1,234,567 dollars", "S1, 234 others", "A9,999-B"]) {
    assert.equal(ts(t), js(t), t);
  }
  assert.equal(js("S10,571 and 10,571A"), "S10571 and 10571A");
  assert.equal(js("1,234,567 dollars"), "1,234,567 dollars", "a number with two separators is not a bill");
  assert.equal(js("S1, 234 others"), "S1, 234 others", "a comma and a space is a list");
});

// #177 review round 3 (G, HIGH): a comma after the thousands group ends the number.
test("a number followed by a comma is still joined: 'Senate Print 10,571, by Senator Smith' is S10571", async () => {
  const { normalizeBillNumbers: ts } = await import("../dist/machineTranscripts.js");
  const { normalizeBillNumbers: js } = await import("../scripts/lib/machine-transcripts.js");
  for (const f of [ts, js]) {
    assert.equal(f("Senate Print 10,571, by Senator Smith"), "Senate Print 10571, by Senator Smith");
    assert.equal(f("Senate Print 1,234, by Senator Smith"), "Senate Print 1234, by Senator Smith");
    assert.equal(f("S10,571,A"), "S10571,A", "a comma then a letter ends the number");
    assert.equal(f("S10,571,12 more"), "S10571,12 more", "a comma then two digits is not a thousands group");
    assert.equal(f("1,234,567 dollars"), "1,234,567 dollars", "two thousands groups: not a bill");
    assert.equal(f("1,234,5678"), "1234,5678", "four digits after the second comma are not a thousands group");
  }
});

test("more than ten recordings: the newest ten first, and the answer says how many more exist", { skip }, async () => {
  const m = await machineBillMentions("S", "11", 2027);
  assert.equal(m.items.length, 10);
  assert.equal(m.items[0].sitting.event_date, "2027-03-12");
  assert.equal(m.items[9].sitting.event_date, "2027-03-03");
  assert.equal(m.more, 2);
  assert.match(machineNote(m.items, m.more), /2 more recordings name this bill/);
});

// #177 review round 2 (G): the answer size cut never removes the "N more recordings" note, and
// machine-only matches never sit beside a sentence saying nothing was found.
test("find_bill_video over the size budget keeps the 'more recordings' note (passages are cut first)", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const { ANSWER_BUDGET } = await import("../dist/limits.js");
  const out = (await callTool(null, "find_bill_video", { print_no: "S12", session_year: 2027 })).content.map((c) => c.text).join("\n\n---\n");
  assert.ok(Buffer.byteLength(out, "utf8") <= ANSWER_BUDGET, `answer is ${Buffer.byteLength(out, "utf8")} bytes`);
  assert.match(out, /4 more recordings name this bill/);
  assert.doesNotMatch(out, /\[Cut: this answer was/, "cut by trimming passages, not by chopping the JSON");
});

test("find_bill_video with only machine-transcript matches never says nothing was found anywhere", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const out = (await callTool(null, "find_bill_video", { print_no: "S6953", session_year: 2027 })).content.map((c) => c.text).join("\n\n---\n");
  const body = JSON.parse(out.split("\n\n---\n")[0]);
  assert.ok(body.machine_transcripts.length > 0);
  assert.doesNotMatch(out, /was found in any source this server has/);
  assert.match(body.notes.join(" "), /machine transcripts/i);
});

test("find_video_by_date with only a machine transcript that day never says nothing was found", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const out = (await callTool(null, "find_video_by_date", { date: "2027-02-01" })).content.map((c) => c.text).join("\n\n---\n");
  const body = JSON.parse(out.split("\n\n---\n")[0]);
  assert.equal(body.machine_transcripts.length, 1);
  assert.doesNotMatch(body.notes.join(" "), /^Nothing found/m);
  assert.match(body.notes.join(" "), /machine transcripts/i);
});

// #177 review round 3 (G, MED): the year rule in the machine path is the finder's: attached only.
test("machine path: a year in the segment before blocks only when it attaches to the mention", { skip }, async () => {
  assert.deepEqual(idsOf(await machineBillMentions("S", "1234", 2027)), ["yt:mtYear00001"], "'...budget in 2025' then 'Senate Print 1234' is S1234");
  assert.deepEqual(idsOf(await machineBillMentions("S", "2345", 2027)), ["yt:mtYear00002"], "the Laws of 2019 do not date the bill");
  assert.deepEqual(idsOf(await machineBillMentions("S", "3456", 2027)), ["yt:mtYear00003"], "an effective date does not date the bill");
  assert.deepEqual(idsOf(await machineBillMentions("S", "10571", 2027)).includes("yt:mtSearch007"), false, "'the 2025' then 'Senate Bill 10571' is the 2025 bill");
});

// #177 review round 3 (G, MED): unconfirmed machine hits are listed as possible, never dropped.
test("machine path: an unconfirmed hit is a possible match, and the answer never says nothing was found", { skip }, async () => {
  const m = await machineBillMentions("S", "4321", 2027);
  assert.deepEqual(idsOf(m), []);
  assert.deepEqual(m.possible.map((i) => i.recording.source_id), ["yt:mtPoss00001"]);
  assert.match(m.possible[0].passages[0].text, /Senate Bill 4321 of 2025/);
  const c = await machineBillMentions("S", "5432", 2027);
  assert.deepEqual(c.possible.map((i) => i.recording.source_id), ["yt:mtPoss00002"]);
  const { callTool } = await import("../dist/handlers.js");
  const out = (await callTool(null, "find_bill_video", { print_no: "S4321", session_year: 2027 })).content.map((c) => c.text).join("\n\n---\n");
  const body = JSON.parse(out.split("\n\n---\n")[0]);
  assert.equal(body.machine_transcripts_possible.length, 1);
  assert.doesNotMatch(out, /was found in any source this server has/);
  assert.match(body.notes.join(" "), /possible/i);
  assert.match(out, /Possible machine-transcript matches/);
  // A possible match is not a find: with no year given, the 2025 bill of that number is still pointed to.
  const db = new Database(CORPUS);
  db.exec("CREATE TABLE IF NOT EXISTS bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no))");
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json) VALUES (2025, 'S4321', 'S4321', 'Old', '{}')").run();
  db.close();
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-04-01T12:00:00-05:00") });
  try {
    const r = await callTool(null, "find_bill_video", { print_no: "S4321" });
    const possible = JSON.parse(r.content[0].text).machine_transcripts_possible;
    assert.equal(possible.length, 1);
    assert.match(possible[0].passages[0].text, /The sponsor did not answer the question/, "a speaker's words are not a failed search (#292)");
    assert.match(r.content.at(-1).text, /asked the current session, 2027\..*session_year 2025\./);
  } finally {
    mock.timers.reset();
    const d = new Database(CORPUS); d.exec("DELETE FROM bills WHERE print_no = 'S4321'"); d.close();
  }
});

// #177 review round 3 (G, LOW): a by-date answer says "this day", never "name this bill"; the
// count note is always there.
test("find_video_by_date over the size budget: recordings of this day, with a count note, never 'name this bill'", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const { ANSWER_BUDGET } = await import("../dist/limits.js");
  const out = (await callTool(null, "find_video_by_date", { date: "2027-05-03" })).content.map((c) => c.text).join("\n\n---\n");
  assert.ok(Buffer.byteLength(out, "utf8") <= ANSWER_BUDGET, `answer is ${Buffer.byteLength(out, "utf8")} bytes`);
  assert.doesNotMatch(out, /name this bill/);
  assert.match(out, /Machine transcripts: 60 recordings of this day; \d+ listed in machine_transcripts, \d+ more not listed in this answer\./);
});

test("every answer with machine transcripts carries their count in the footer", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const day = (await callTool(null, "find_video_by_date", { date: "2027-02-01" })).content.map((c) => c.text).join("\n\n---\n");
  assert.match(day.split("\n\n---\n")[1], /Machine transcripts: 1 recording of this day; 1 listed in machine_transcripts\./);
  const bill = (await callTool(null, "find_bill_video", { print_no: "S6953", session_year: 2027 })).content.map((c) => c.text).join("\n\n---\n");
  assert.match(bill.split("\n\n---\n")[1], /Machine transcripts: 2 recordings name this bill; 2 listed in machine_transcripts\./);
});

// 4.1.0: the Senate debated S10642 as A11560, and speech recognition wrote it "Assembly number 11 ,560".
test("a passage that names the bill's twin in the other house is found, and says which number it used", { skip }, async () => {
  const twins = [{ chamber: "A", number: "7777" }];
  assert.deepEqual(idsOf(await machineBillMentions("S", "8888", 2027)), [], "not without the twin");
  const m = await machineBillMentions("S", "8888", 2027, twins);
  assert.deepEqual(idsOf(m), ["yt:mtTwin00001"], "the chamberless 'Bill Number 7777' of mtTwin00002 is not enough");
  assert.deepEqual(m.possible, []);
  assert.equal(m.items[0].passages[0].named_as, "A7777");
  assert.deepEqual(m.floorDays, m.items.filter((i) => i.sitting.kind === "floor").map((i) => i.sitting.event_date), "its day never counts as quiet");
  assert.match(machineNote(m.items), /named_as says another number of the same bill \(A7777\)/);
  const own = await machineBillMentions("A", "7777", 2027);
  assert.equal(own.items[0].passages[0].named_as, undefined, "asked for by its own number, nothing to explain");
});

test("numbers speech recognition breaks in two after the bill words are joined, and only there", async () => {
  const { normalizeBillNumbers: ts } = await import("../dist/machineTranscripts.js");
  const { normalizeBillNumbers: js } = await import("../scripts/lib/machine-transcripts.js");
  for (const f of [ts, js]) {
    assert.equal(f("Senate Print 10,000 167 by Senator Serrano"), "Senate Print 10167 by Senator Serrano");
    assert.equal(f("Assembly number 11,000 225 a by"), "Assembly number 11225 a by");
    assert.equal(f("Assembly Bill Number 94 36 and"), "Assembly Bill Number 9436 and");
    assert.equal(f("Assembly number 10 325. Next"), "Assembly number 10325. Next");
    assert.equal(f("Senate bill 10 012 third"), "Senate bill 10012 third");
    assert.equal(f("Senate Print 77, 66 by"), "Senate Print 7766 by");
    assert.equal(f("Senate bill 77 71 30 encounter"), "Senate bill 7771 30 encounter");
    assert.equal(f("Senate bill 10,000 75 a third"), "Senate bill 10075 a third");
    assert.equal(f("Senate Print 70-53 by Senator Webb"), "Senate Print 7053 by Senator Webb");
    assert.equal(f("Senate Bill 1-2025"), "Senate Bill 1-2025", "a year");
    assert.equal(f("Bill S-91-10, S10-210 and S44-1A"), "Bill S9110, S10210 and S441A");
    for (const same of ["the Senate 40 22 on that vote", "Calendar number 11 56", "Senate Bill 12 34 56", "Senate bill 88 30 encounter 9", "ayes 38 22", "Senate Print 94 365", "S1-2025", "I-S-57, A-S-1.", "S-7-8-4-3"]) assert.equal(f(same), same);
    assert.equal(f("we spent 10,000 167 times"), "we spent 10000 167 times");
  }
});

test("ayes heard as I-S-57 are a vote count, never bill S57", { skip }, async () => {
  for (const n of ["57", "58", "1"]) assert.deepEqual(idsOf(await machineBillMentions("S", n, 2027)), [], n);
});

test("a recording that names a bill more often than its passages show gives every time", { skip }, async () => {
  const m = await machineBillMentions("S", "9999", 2027);
  assert.equal(m.items[0].passages.length, 3);
  assert.deepEqual(m.items[0].named_at, ["00:00:05", "00:00:12", "00:00:19", "00:00:26", "00:00:33"]);
  assert.match(machineNote(m.items), /named_at gives the times/);
});

test("the first piece of a broken-up number never confirms a short bill number", { skip }, async () => {
  const s41 = await machineBillMentions("S", "41", 2027);
  assert.deepEqual([idsOf(s41), s41.possible.length], [[], 1], "possible, not confirmed");
  for (const [c, n] of [["A", "13"], ["A", "17"], ["S", "70"]]) assert.deepEqual(idsOf(await machineBillMentions(c, n, 2027)), [], c + n);
  assert.deepEqual(idsOf(await machineBillMentions("S", "7053", 2027)), ["yt:mtBroke0001"]);
  assert.deepEqual(idsOf(await machineBillMentions("S", "44", 2027)), ["yt:mtBroke0001"], "a year behind it is not a loose piece");
  assert.deepEqual(idsOf(await machineBillMentions("A", "13325", 2027)), ["yt:mtBroke0001"]);
  assert.deepEqual(idsOf(await machineBillMentions("S", "43", 2027)), ["yt:mtBroke0001"], "third reading follows the whole number");
});

test("vote counts are never bill numbers, however they are heard (4.1.0 test: S1 was found in 'ayes 59, nays 1')", { skip }, async () => {
  for (const [c, n] of [["S", "1"], ["S", "39"], ["S", "23"], ["S", "14"], ["A", "16"], ["A", "22"], ["A", "40"]]) {
    const m = await machineBillMentions(c, n, 2027);
    assert.ok(![...m.items, ...m.possible].some((i) => i.recording.source_id === "yt:mtTally0001"), c + n);
  }
});

test("the first piece of a number broken up after a bare S or A never confirms a bill", { skip }, async () => {
  for (const [c, n] of [["S", "46"], ["S", "7"], ["A", "1"]]) {
    const m = await machineBillMentions(c, n, 2027);
    assert.deepEqual([idsOf(m), m.possible.map((i) => i.recording.source_id)], [[], ["yt:mtBroke0002"]], c + n);
  }
  assert.deepEqual(idsOf(await machineBillMentions("S", "52", 2027)), [], "Senate Bill 52. 80B is S5280B");
  for (const n of ["47", "48", "49", "53"]) assert.deepEqual(idsOf(await machineBillMentions("S", n, 2027)), ["yt:mtBroke0002"], n);
});

// #248: the clerk of 2011 to 2016 says no "Number", and neither do many Senate committee chairs.
test("a bill read with only its chamber and number is found when the words after it are a bill's", { skip }, async () => {
  assert.deepEqual(idsOf(await machineBillMentions("A", "9361", 2027)), ["yt:mtBare00001"]);
  assert.deepEqual(idsOf(await machineBillMentions("A", "9451", 2027)), ["yt:mtBare00001"], "94-51 is 9451, in the index too");
  assert.deepEqual(idsOf(await machineBillMentions("S", "4867", 2027)), ["yt:mtBare00002"]);
  for (const [c, n] of [["A", "150"], ["A", "716"], ["S", "9361"], ["A", "4867"]]) {
    const m = await machineBillMentions(c, n, 2027);
    assert.deepEqual([...m.items, ...m.possible], [], c + n);
  }
});

test("bare numbers: what names a bill, and what does not", async () => {
  const { segmentMention } = await import("../dist/billDiscussion.js");
  const { normalizeBillNumbers: ts } = await import("../dist/machineTranscripts.js");
  const { normalizeBillNumbers: js } = await import("../scripts/lib/machine-transcripts.js");
  const at = (t, c, n) => segmentMention("", ts(t), "", c, n, 2027);
  for (const [t, c, n] of [
    ["Assembly 409B, calendar 29, Mr. Dinowitz, an act to amend the civil service law.", "A", "409"],
    ["Assembly 197, rules report number 6, Mr. Braunstein, an act to amend the law.", "A", "197"],
    ["Senate 4697, rules report 663, Committee on Rules, an act to amend the tax law.", "S", "4697"],
    ["Assembly 954, Ms. Wallace, an act to amend the state technology law.", "A", "954"],
    ["Calendar number 878, Senate 10,103 by Senator Serrano, an act making appropriations.", "S", "10103"],
    ["Today is Senate 2157 by myself.", "S", "2157"],
    ["Calendar 87, Assembly 914 by Assemblymember Clark, an act.", "A", "914"],
    ["The next bill is Senate 5048 also by Senator Bailey.", "S", "5048"],
    ["ASSEMBLY 9361, CALENDAR NUMBER 716.", "A", "9361"],
    ["Senate 4867-A by Senator Fahey.", "S", "4867"],
  ]) assert.equal(at(t, c, n), "confirmed", t);
  for (const [t, c, n] of [
    ["The Assembly 150 members strong.", "A", "150"],
    ["In the Senate 63 senators voted.", "S", "63"],
    ["The Senate 2027 calendar is long.", "S", "2027"],
    ["Assembly 2027, Mr. Speaker, was a good year.", "A", "2027"],
    ["Senate 43, 46, rules report 546, Senator Little, an act to amend the tax law.", "S", "43"],
    ["Senate 48671 by Senator Fahey.", "S", "4867"],
    ["Senate 541 by Senator Fahey, a legislative resolution memorializing the Governor.", "S", "541"],
    ["Assembly 541, calendar number 716, legislative resolution memorializing the Governor.", "A", "541"],
    ["The bill passed the Senate 42-19, by Senator Smith's count.", "S", "4219"],
  ]) assert.equal(at(t, c, n), null, t);
  // A later number's resolution does not hide this bill, and the words may be in the next segment.
  assert.equal(at("Senate 541 by Senator Fahey. Assembly 77, legislative resolution memorializing.", "S", "541"), "confirmed");
  assert.equal(at("Senate 541 by Senator Fahey, an act to repeal the legislative resolution law.", "S", "541"), "confirmed");
  const cut = (cur, next, n = "10134") => segmentMention("", cur, next, "S", n, 2027);
  assert.equal(cut("in the town law Senate 10134", "by Senator Weber an act authorizing"), "confirmed");
  assert.equal(cut("Senate 10134", "members spoke."), null);
  assert.equal(cut("Senate 10134", "by Senator Weber, a legislative resolution memorializing"), null);
  assert.equal(cut("The Senate", "10134 by Senator Weber"), null, "the next segment's own mention is its own");
  assert.equal(cut("Senate 10134", "by Senator Weber. Senate 77 by Senator May", "77"), null);
  assert.equal(at("Senate 4867 of 2025, by Senator Fahey.", "S", "4867"), null);
  for (const f of [ts, js]) {
    assert.equal(f("Assembly 94-51, calendar number 735"), "Assembly 9451, calendar number 735");
    assert.equal(f("Senate 4-867A, rules report 12"), "Senate 4867A, rules report 12");
    for (const same of ["The bill passed the Senate 42-19, by Senator Smith's count.", "Assembly 94-51 was the vote", "Senate 349-17, by Senator Scott", "Senate 4-5, 4-8 by Senator Stavisky"]) assert.equal(f(same), same);
  }
});
