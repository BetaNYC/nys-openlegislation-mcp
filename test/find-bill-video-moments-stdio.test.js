// find_bill_video's floor moments (#155) end to end: the built server (dist/index.js) over MCP
// stdio, called with the SDK client the way an AI app calls it. No key, no network: a fixture
// corpus in a temp dir holds S10642's full bill record, its floor calendar and three recorded
// floor transcripts (test/fixtures/transcripts/, the Open Legislation API's own text).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ANSWER_BUDGET } from "../dist/limits.js";
import { MOMENTS_NOTE } from "../dist/videoFinder.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: cannot build a fixture corpus";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = join(ROOT, "test", "fixtures", "transcripts");
const fixture = (name) => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "nys-moments-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
  `);
  const { bill, calendar } = fixture("bill-S10642-2025");
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json, detail_level) VALUES (2025, 'S10642', 'S10642', ?, ?, 'full')")
    .run(bill.title, JSON.stringify(bill));
  db.prepare("INSERT INTO calendars VALUES (?, ?, ?, ?, 'summary')")
    .run(calendar.year, calendar.calendar_no, calendar.cal_date, JSON.stringify({ year: calendar.year, calendarNumber: calendar.calendar_no, calDate: calendar.cal_date }));
  for (const name of ["2026-01-12T1540", "2026-06-04T1351", "2025-06-12T1338"]) {
    const t = fixture(name);
    db.prepare("INSERT INTO floor_transcripts VALUES (?, ?, 1, ?)")
      .run(t.dateTime, Number(t.dateTime.slice(0, 4)), JSON.stringify({ dateTime: t.dateTime, sessionType: t.sessionType, location: t.location, text: t.text }));
  }
  db.prepare("INSERT INTO sync_state VALUES ('last_sync', '2026-12-18T12:00:00Z')").run();
  db.close();
}

async function withServer(fn) {
  const env = { ...process.env, NYS_CORPUS_DB: CORPUS };
  for (const k of ["NYS_LEGISLATION_API_KEY", "NYS_SENATE_VIDEO", "YOUTUBE_API_KEY", "NYS_SENATE_YOUTUBE_CHANNEL_ID"]) delete env[k];
  const client = new Client({ name: "moments-stdio-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "dist", "index.js")], env: { ...env, BETANYC_NOTICES: "off" }, stderr: "ignore" }));
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const body = (r) => JSON.parse(r.content[0].text.split("\n\n---\n")[0]);

test("find_bill_video over stdio, no key: S10642's 2026-06-04 floor session carries its two moments", { skip }, async () => {
  await withServer(async (client) => {
    const { tools } = await client.listTools();
    assert.match(tools.find((t) => t.name === "find_bill_video").description, /moments/);

    const r = await client.callTool({ name: "find_bill_video", arguments: { print_no: "S10642", session_year: 2025 } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    const bytes = Buffer.byteLength(r.content.map((c) => c.text ?? "").join(""), "utf8");
    assert.ok(bytes <= ANSWER_BUDGET, `${bytes} bytes, over ${ANSWER_BUDGET}`);
    const a = body(r);
    const floor = a.events.filter((e) => e.chamber === "senate" && e.kind === "floor_session");
    const day = floor.find((e) => e.date === "2026-06-04");
    assert.ok(day, `floor days: ${floor.map((e) => e.date).join(", ")}`);
    assert.deepEqual(day.moments, [
      { status: "laid aside", calendar_no: 1787, print_no: "A11560", substitutes_for: "S10642", pages: "7763:16-7763:24", speakers: ["LANZA"] },
      { status: "debated", calendar_no: 1787, print_no: "A11560", substitutes_for: "S10642", pages: "7877:13-7938:9", result: "passed, Ayes 44, Nays 16",
        speakers: ["BORRELLO", "FAHY", "GIANARIS", "GONZALEZ", "HELMING", "MATTERA", "MAY", "RIVERA", "STEC", "WALCZYK", "WEBB", "WEBER", "ZELLNER"] },
    ]);
    // Video is unchanged by step 1: no time-stamped link for the Senate.
    assert.equal(day.video_status, "not linked");
    assert.ok(a.notes.includes(MOMENTS_NOTE));
    // Only the floor session with a transcript that reads the bill gets moments.
    assert.deepEqual(floor.filter((e) => e.moments).map((e) => e.date), ["2026-06-04"]);
  });
});

test("find_bill_video over stdio, no key: a bill never read on the floor gets no moments and no error", { skip }, async () => {
  await withServer(async (client) => {
    const r = await client.callTool({ name: "find_bill_video", arguments: { print_no: "S6995", session_year: 2025 } });
    assert.ok(!r.isError, r.content?.[0]?.text);
    const a = body(r);
    assert.ok(a.events.every((e) => !("moments" in e)));
    assert.ok(!a.notes.includes(MOMENTS_NOTE));
  });
});
