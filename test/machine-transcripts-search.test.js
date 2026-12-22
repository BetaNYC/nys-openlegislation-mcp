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
];
for (let d = 1; d <= 12; d++) recordings.push([`mtLimit${String(d).padStart(4, "0")}`, `2027-03-${String(d).padStart(2, "0")}`, "Senate Bill 11 is read a third time."]);

if (Database) {
  const { dataKey } = await import("../scripts/lib/session-clock.js");
  const lib = await import("../scripts/lib/machine-transcripts.js");
  const dir = join(tmp, "gen");
  mkdirSync(dir);
  for (const [id, date, line] of recordings) {
    const source_id = `yt:${id}`;
    const title = `Senate Session - ${date} (test)`;
    const segments = [
      { i: 0, start_s: 0, end_s: 5, text: "The Senate will come to order.", speaker: { label: "SPEAKER_00", name_guess: null, name_source: null, confidence: null } },
      { i: 1, start_s: 5, end_s: 12, text: line, speaker: { label: "SPEAKER_01", name_guess: null, name_source: null, confidence: null } },
    ];
    const rec = {
      format: 1, kind_of_text: "machine transcript", label: "machine", source_id,
      sitting_id: `senate:${date}:floor:regular:1`,
      data_key: dataKey({ event_date: date, chamber: "senate", kind: "floor", session_type: "regular", source_id, title }),
      media: { url: `https://www.youtube.com/watch?v=${id}`, duration_s: 60, title, published_at: null, sha256_audio: null },
      asr: { engine: "test engine", engine_version: null, pipeline_commit: null, made_at: "2027-03-13T02:00:00-04:00", language: "en", chunked: false },
      segments,
      checks: { segments: 2, chars: segments.reduce((n, s) => n + [...s.text].length, 0), content_sha256: lib.contentSha256(segments) },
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
  assert.deepEqual(idsOf(m), ["yt:mtSearch003"]);
});

test("more than ten recordings: the newest ten first, and the answer says how many more exist", { skip }, async () => {
  const m = await machineBillMentions("S", "11", 2027);
  assert.equal(m.items.length, 10);
  assert.equal(m.items[0].sitting.event_date, "2027-03-12");
  assert.equal(m.items[9].sitting.event_date, "2027-03-03");
  assert.equal(m.more, 2);
  assert.match(machineNote(m.items, m.more), /2 more recordings name this bill/);
});
