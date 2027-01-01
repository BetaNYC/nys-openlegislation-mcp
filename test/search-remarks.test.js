// search_remarks (#126) from a local copy with transcript text. The Senate texts are recorded
// Open Legislation answers, trimmed (test/fixtures/live/transcript-2025-06-12T13:38-speakers.json,
// hearing-330-speakers.json, read 2026-12-13); the Assembly text is the saved www2 transcript
// (test/fixtures/nyassembly/tr_6-4-26.html, through the real text extractor). The members, and one
// short Assembly text for the same-surname case, are constructed.
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-remarks-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const live = (n) => JSON.parse(readFileSync(join(ROOT, "test/fixtures/live", `${n}.json`), "utf8")).body.result;
const FLOOR = live("transcript-2025-06-12T13:38-speakers");
const HEARING = live("hearing-330-speakers");

if (Database) {
  const tr = await import("../scripts/assembly/store-transcripts.js");
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
  `);
  const m = db.prepare("INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json, full_name) VALUES (?, 2025, ?, ?, ?, ?, ?)");
  const rec = (id, ch, short, full, d) => JSON.stringify({ memberId: id, chamber: ch, incumbent: true, fullName: full, shortName: short, districtCode: d, sessionShortNameMap: { 2025: [{ shortName: short, districtCode: d, memberId: id }] } });
  for (const [id, ch, short, full, d] of [
    [401, "SENATE", "KRUEGER", "Liz Krueger", 28], [9050, "SENATE", "RYAN C", "Christopher Ryan", 50], [9061, "SENATE", "RYAN S", "Sean Ryan", 61],
    [1140, "SENATE", "KAVANAGH", "Brian Kavanagh", 27], [625, "ASSEMBLY", "BARRETT", "Didi Barrett", 106], [9101, "ASSEMBLY", "BROWN K", "Keith Brown", 12],
    [9102, "SENATE", "NOSPEAK", "Never Spoke", 1],
  ]) m.run(id, ch, short, d, rec(id, ch, short, full, d), full);
  db.prepare("INSERT INTO floor_transcripts VALUES (?, 2025, 1, ?)").run(FLOOR.dateTime, JSON.stringify(FLOOR));
  db.prepare("INSERT INTO hearing_transcripts VALUES (?, 2025, 1, ?)").run(HEARING.filename, JSON.stringify(HEARING));
  tr.ensureAssemblyTranscriptTables(db);
  const text = tr.transcriptText(readFileSync(join(ROOT, "test/fixtures/nyassembly/tr_6-4-26.html"), "latin1")).text;
  const ins = db.prepare("INSERT INTO assembly_transcripts (session, file_name, date, html_url, fetched_at, has_text, text) VALUES (2025, ?, ?, ?, '2026-12-13T09:00:00.000Z', 1, ?)");
  ins.run("6-4-26", "2026-06-04", "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html", text);
  ins.run("6-5-26", "2026-06-05", "https://example.invalid/constructed.html",
    "             MR. BROWN:  A turn by a Brown with no initial.\n             MR. K. BROWN:  A turn about budgets by K. Brown.\n             MR. E. BROWN:  A turn by another Brown.\n");
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const rm = await import("../dist/remarks.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text;
beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

test("speaker turns: Senate floor (line numbers, page breaks), hearing, and Assembly layouts", () => {
  const turns = rm.splitTurns(FLOOR.text);
  const labels = new Set(turns.map((t) => t.label));
  for (const l of ["SENATOR KRUEGER", "SENATOR BORRELLO", "ACTING PRESIDENT COONEY", "SENATOR C. RYAN"]) assert.ok(labels.has(l), l);
  const k = turns.find((t) => t.label === "SENATOR KRUEGER" && /laying off/.test(t.text));
  assert.match(k.text, /^Through you, Mr\. President, I do not\. Again, we are not going to be laying off existing workers\./);
  assert.doesNotMatch(k.text, /\b6224\b|\s{2}/, "no page number, no line numbers, single spaces");
  assert.ok(rm.splitTurns(HEARING.text).some((t) => t.label === "SENATOR KAVANAGH" && /welcome to this joint public hearing/.test(t.text)));
  assert.deepEqual(rm.splitTurns("             MS. BARRETT:  Thank you, Madam Speaker.\nmore words\n             THE CLERK:  Next.").map((t) => [t.label, t.text]),
    [["MS. BARRETT", "Thank you, Madam Speaker. more words"], ["THE CLERK", "Next."]]);
});

test("matching a speaker to a member: same-surname senators, presiding officers, Assembly honorifics and initials", () => {
  assert.equal(rm.senateLabel("RYAN C"), "SENATOR C. RYAN");
  assert.equal(rm.senateLabel("O'MARA"), "SENATOR O'MARA");
  const s = rm.speakerMatcher("senate", "MAYER");
  assert.equal(s.test("SENATOR MAYER"), "yes");
  assert.equal(s.test("ACTING PRESIDENT MAYER"), "no", "presiding is procedural, not the member's remarks");
  const a = rm.speakerMatcher("assembly", "BARRETT");
  assert.equal(a.test("MS. BARRETT"), "yes");
  assert.equal(a.test("ASSEMBLYMEMBER BARRETT"), "yes");
  assert.equal(a.test("MS. K. BARRETT"), "no");
  const b = rm.speakerMatcher("assembly", "BROWN K");
  assert.equal(b.test("MR. K. BROWN"), "yes");
  assert.equal(b.test("MR. E. BROWN"), "no");
  assert.equal(b.test("MR. BROWN"), "ambiguous");
  assert.deepEqual(rm.topicTerms('jobs "labor standards" and'), ["jobs", "labor standards"]);
});

test("a senator's floor turns on a topic, from the copy's text: passages, newest first, the transcript to open", { skip }, async () => {
  const urls = serveFixtures(() => null);
  const r = await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025, topic: "workers" });
  assert.equal(r.isError, undefined, text(r));
  assert.equal(urls.length, 0);
  const p = payload(r);
  // The copy holds 2025 text only: 2026 is a gap, named, not hidden (#202).
  assert.equal(p.answered_from.senate_floor, "local copy (partial)");
  assert.match(p.betanyc.note, /2026: no floor transcript text in the local copy, so not searched/);
  assert.equal(p.items.length, 1, "only the turn that holds 'workers'");
  assert.equal(p.items[0].speaker_label, "SENATOR KRUEGER");
  assert.equal(p.items[0].kind, "senate_floor");
  assert.deepEqual(p.items[0].record, { tool: { name: "get_floor_transcript", arguments: { date_time: "2025-06-12T13:38" } } });
  assert.equal(p.total, 1);
  assert.match(p.betanyc.note, /committee meetings have no transcripts/);
  assert.match(footer(r), /Showing results 1–1/);
  const all = payload(await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025, kind: "floor" }));
  assert.ok(all.items.length >= 3, "every Krueger turn without a topic");
  assert.ok(all.items.every((i) => i.speaker_label === "SENATOR KRUEGER"));
});

test("same surname: C. Ryan's turn is his, S. Ryan has none", { skip }, async () => {
  const c = payload(await callTool(null, "search_remarks", { member_id: 9050, chamber: "senate", session_year: 2025 }));
  assert.equal(c.items.length, 1);
  assert.match(c.items[0].passage, /close a very dangerous/);
  assert.deepEqual(payload(await callTool(null, "search_remarks", { member_id: 9061, chamber: "senate", session_year: 2025 })).items, []);
});

test("a senator at a hearing: the hearing's title and the transcript to open", { skip }, async () => {
  const p = payload(await callTool(null, "search_remarks", { member_id: 1140, chamber: "senate", session_year: 2025, kind: "hearing" }));
  assert.ok(p.items.length >= 1);
  assert.equal(p.items[0].kind, "senate_hearing");
  assert.match(p.items[0].title, /JOINT PUBLIC HEARING/);
  assert.equal(p.items[0].date, "2025-11-18");
  assert.equal(p.items[0].record.tool.name, "get_hearing_transcript");
});

test("an Assembly member on the Assembly floor, from the copy; links to the www2 transcript", { skip }, async () => {
  const r = await callTool(null, "search_remarks", { member_id: 625, chamber: "assembly", session_year: 2025, kind: "floor" });
  const p = payload(r);
  assert.equal(p.items.length, 1, text(r));
  assert.equal(p.items[0].speaker_label, "MS. BARRETT");
  assert.equal(p.items[0].record.url, "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html");
  assert.match(p.betanyc.note, /Assembly hearings and committee meetings have no published transcripts/);
  assert.match(footer(r), /www2\.assembly\.state\.ny\.us/);
});

test("an Assembly member with an initial: only the turn with that initial; a bare surname is counted, not guessed", { skip }, async () => {
  const p = payload(await callTool(null, "search_remarks", { member_id: 9101, chamber: "assembly", session_year: 2025, kind: "floor" }));
  assert.deepEqual(p.items.map((i) => i.speaker_label), ["MR. K. BROWN"]);
  assert.match(p.betanyc.note, /1 turns were by a speaker with this surname but no initial/);
});

test("January 2027, no session_year: an empty list says to try 2025", { skip }, async () => {
  const db = new Database(CORPUS);
  db.exec("INSERT INTO members SELECT member_id, 2027, chamber, short_name, district, replace(raw_json, '\"2025\"', '\"2027\"'), full_name FROM members WHERE member_id = 401");
  db.close();
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T12:00:00-05:00") });
  try {
    const ask = async (more) => text(await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", ...more }));
    assert.match(await ask({}), /No results\. No session_year was given, so this asked the current session, 2027\..*such as 2025\./);
    assert.doesNotMatch(await ask({ session_year: 2025 }), /Try another year/);
    assert.doesNotMatch(await ask({ session_year: 2027 }), /Try another year/);
  } finally {
    mock.timers.reset();
  }
});

test("nobody said it: an empty list; until leaves later transcripts out; bad input refused", { skip }, async () => {
  assert.deepEqual(payload(await callTool(null, "search_remarks", { member_id: 9102, chamber: "senate", session_year: 2025 })).items, []);
  assert.deepEqual(payload(await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025, until: "2025-06-11" })).items, []);
  assert.equal((await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", until: "June" })).isError, true);
  assert.equal((await callTool(null, "search_remarks", { member_id: 401, chamber: "assembly", session_year: 2025 })).isError, true, "wrong chamber");
});

test("a presiding chair's label at a hearing is the member's own (bench loop 3)", () => {
  // The 2025 budget hearings print Liz Krueger, who chairs Senate Finance, as CHAIRWOMAN KRUEGER.
  const s = rm.speakerMatcher("senate", "KRUEGER");
  for (const l of ["CHAIRWOMAN KRUEGER", "CHAIR KRUEGER", "CHAIRPERSON KRUEGER", "SENATOR KRUEGER"]) assert.equal(s.test(l, "senate_hearing"), "yes", l);
  assert.equal(s.test("CHAIRWOMAN KRUEGER", "senate_floor"), "no", "hearings only");
  assert.equal(s.test("CHAIRMAN PRETLOW", "senate_hearing"), "no");
  const c = rm.speakerMatcher("senate", "RYAN C");
  assert.equal(c.test("CHAIRMAN C. RYAN", "senate_hearing"), "yes");
  assert.equal(c.test("CHAIRMAN S. RYAN", "senate_hearing"), "no");
  assert.equal(c.test("CHAIRMAN RYAN", "senate_hearing"), "ambiguous", "two Ryans: counted, never guessed");
  assert.equal(rm.speakerMatcher("assembly", "PRETLOW").test("CHAIRMAN PRETLOW", "senate_hearing"), "yes");
  const src = { kind: "senate_hearing", date: "2025-02-27", record: {}, text: " 1        CHAIRWOMAN KRUEGER:  Good morning. This is the taxes hearing.\n 2        SENATOR LIU:  Thank you.\n" };
  const got = rm.remarksIn([src], s, []);
  assert.equal(got.remarks.length, 1);
  assert.equal(got.remarks[0].speaker_label, "CHAIRWOMAN KRUEGER");
});

test("a chair who is never labeled SENATOR is found in the local copy, and the answer says what CHAIR leaves out", { skip }, async () => {
  const db = new Database(CORPUS);
  const h = { filename: "constructed-chair.txt", id: 9999, date: "2025-02-27", title: "CONSTRUCTED BUDGET HEARING", text: " 1        CHAIRWOMAN KRUEGER:  Good morning. This is the zoning-of-taxes hearing.\n 2        SENATOR LIU:  Thank you.\n" };
  db.prepare("INSERT INTO hearing_transcripts VALUES (?, 2025, 1, ?)").run(h.filename, JSON.stringify(h));
  try {
    const p = payload(await callTool(null, "search_remarks", { member_id: 401, chamber: "senate", session_year: 2025, kind: "hearing", topic: "zoning-of-taxes" }));
    assert.equal(p.items.length, 1);
    assert.match(p.betanyc.note, /CHAIR.* does not say Senate or Assembly/);
  } finally {
    db.prepare("DELETE FROM hearing_transcripts WHERE filename = ?").run(h.filename);
    db.close();
  }
});
