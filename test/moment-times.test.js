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
  for (const r of recordings) {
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
const { calledAt, lineUp, timeBlocks } = await import("../dist/momentTimes.js");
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
  const heard = (segments) => {
    const h = { rec: { source_id: r.source_id, url: r.url }, words: [], at: [] };
    for (const [a, , t] of segments) for (const w of t.toLowerCase().match(/[a-z0-9]+/g) ?? []) { h.words.push(w); h.at.push(a); }
    return h;
  };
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
