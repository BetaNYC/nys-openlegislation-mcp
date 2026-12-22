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

import { test } from "node:test";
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
// Long turns naming S12 in many recordings: an answer over the size budget (#177 review, round 2).
const LONG = (k) => `Turn ${k}. ` + "The sponsor spoke at length about the measure and its history. ".repeat(6) + "Senate Bill 12 is the subject. " + "Members asked about costs, the timeline and the agencies involved. ".repeat(6);
for (let d = 1; d <= 14; d++) recordings.push([`mtBig${String(d).padStart(6, "0")}`, `2027-04-${String(d).padStart(2, "0")}`, LONG(1), LONG(0), [LONG(2), LONG(3), LONG(4)]]);
for (let d = 1; d <= 12; d++) recordings.push([`mtLimit${String(d).padStart(4, "0")}`, `2027-03-${String(d).padStart(2, "0")}`, "Senate Bill 11 is read a third time."]);

if (Database) {
  const { dataKey } = await import("../scripts/lib/session-clock.js");
  const lib = await import("../scripts/lib/machine-transcripts.js");
  const dir = join(tmp, "gen");
  mkdirSync(dir);
  for (const [id, date, line, before, more = []] of recordings) {
    const source_id = `yt:${id}`;
    const title = `Senate Session - ${date} (test)`;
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
  const out = (await callTool(null, "find_bill_video", { print_no: "S12", session_year: 2027 })).content[0].text;
  assert.ok(Buffer.byteLength(out, "utf8") <= ANSWER_BUDGET, `answer is ${Buffer.byteLength(out, "utf8")} bytes`);
  assert.match(out, /4 more recordings name this bill/);
  assert.doesNotMatch(out, /\[Cut: this answer was/, "cut by trimming passages, not by chopping the JSON");
});

test("find_bill_video with only machine-transcript matches never says nothing was found anywhere", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const out = (await callTool(null, "find_bill_video", { print_no: "S6953", session_year: 2027 })).content[0].text;
  const body = JSON.parse(out.split("\n\n---\n")[0]);
  assert.ok(body.machine_transcripts.length > 0);
  assert.doesNotMatch(out, /was found in any source this server has/);
  assert.match(body.notes.join(" "), /machine transcripts/i);
});

test("find_video_by_date with only a machine transcript that day never says nothing was found", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const out = (await callTool(null, "find_video_by_date", { date: "2027-02-01" })).content[0].text;
  const body = JSON.parse(out.split("\n\n---\n")[0]);
  assert.equal(body.machine_transcripts.length, 1);
  assert.doesNotMatch(body.notes.join(" "), /^Nothing found/m);
  assert.match(body.notes.join(" "), /machine transcripts/i);
});
