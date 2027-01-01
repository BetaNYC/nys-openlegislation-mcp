// The Assembly's own video captions and video index (#183): reading the archive, the file, the
// import, and the answers. No network: a tiny archive is made in a temporary folder. The caption
// lines are shaped like real ones from the 2025 and 2026 videos.

import { tmpdir } from "node:os";
import { join } from "node:path";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";

const tmp = mkdtempSync(join(tmpdir(), "nys-cap-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_SENATE_VIDEO;

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const ROOT = join(import.meta.dirname, "..");
const lib = await import("../scripts/lib/assembly-captions.js");
const { compareRowCounts } = await import("../scripts/lib/corpus-release.js");

const stamp = (s) => `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${(s % 60).toFixed(3).padStart(6, "0")}`;
const vtt = (cues) => `WEBVTT\n\n${cues.map(([a, b, t]) => `${stamp(a)} --> ${stamp(b)}\n${t}\n`).join("\n")}`;
function clip(root, kind, { id, date, name, cues, index = [], captions = "yes", view = "6", seconds = 600 }) {
  const dir = join(root, kind, date.slice(0, 4), `${date}-x-c${id}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "media.json"), JSON.stringify({ kind, view_id: view, clip_id: id, name, date, captions, files: { mp3: { seconds } } }));
  if (cues) writeFileSync(join(dir, "captions.vtt"), vtt(cues));
  writeFileSync(join(dir, "index.json"), JSON.stringify(index.map(([time, pid, title]) => ({ time, type: "Agenda", id: pid, title }))));
}

const ARCHIVE = join(tmp, "archive");
for (const k of ["sessions", "hearings", "events"]) mkdirSync(join(ARCHIVE, k, "2027"), { recursive: true });
clip(ARCHIVE, "sessions", {
  id: "9001", date: "2027-02-03", name: "2-3-27 Session",
  cues: [
    [10, 14, ">> Clerk: ASSEMBLY NUMBER 541, MS. RAJKUMAR, LEGISLATIVE"], [14, 13, "RESOLUTION MEMORIALIZING GOVERNOR KATHY HOCHUL."],
    [60, 64, ">> Clerk: ASSEMBLY NUMBER 45, MS. >>"], [64, 70, "AYES 1 A45 NOS 0."],
    [100, 104, ">> Clerk: ASSEMBLY"], [104, 109, "7442, CALENDAR 97, MR. KIM, AN ACT TO AMEND THE TAX LAW."], [109, 140, ">> Speaker: AN EXPLANATION IS REQUESTED."],
    [200, 204, ">> THIS IS THE SAME AS SENATE BILL 10,571 &amp; I SUPPORT IT."],
    [300, 330, ">> Clerk: ASSEMBLY 7442, CALENDAR 97, WAS LAID ASIDE."], [400, 430, ">> BACK TO ASSEMBLY BILL 7442."],
    [500, 560, `>> ${"WORDS SPOKEN ON THE FLOOR ".repeat(70)}.`],
  ],
  index: [[5, "70", "1. Prayer and Pledge of Allegiance"], [10, "71", "K00541"], [102, "72", "A07442B"], [350, "73", "S00022"], [380, "74", "Assembly Member Ron Kim"]],
});
clip(ARCHIVE, "sessions", { id: "9002", date: "2027-02-03", name: "2-3-27 Session Part 2", captions: "pending", index: [[30, "80", "A07442B"]] });
clip(ARCHIVE, "hearings", {
  // Posted two days after it was held; the host's list gives the day it was posted.
  id: "9003", date: "2027-02-11", name: "2-9-27 Joint Legislative Budget Hearing - Housing", view: "8", seconds: 3600,
  cues: [[20, 25, ">> WE SUPPORT A-7442B BY MR. KIM. MY A29-YEAR-OLD SON WOULD BE HELPED."],
    [100, 104, ">> 2023 WE SUPPORTED SENATE BILL 154 ON BATTERY SAFETY."], [140, 144, ">> D.O.T.'S 8400 PLUS EMPLOYEES."], [180, 184, ">> THE AGENDA FOR JUSTICE S 167 1-A 5355 WOULD HELP."], [220, 224, ">> PASS ASSEMBLY BILL 10140."],
    [260, 264, ">> WE REPRESENT 8303 PEOPLE."], [264, 268, "THEY ALL CAME."], [280, 284, "WE SUPPORT ASSEMBLY BILL 8303, AND SENATE BILL 9999."],
    [320, 324, ">> WE SERVE 10,000, 20,000 AND 30,000 PEOPLE. WE SUPPORT ASSEMBLY BILL"], [338, 340, "8304."], [380, 384, ">> WE SUPPORT A 5356-S 1672."]],
  index: [[2, "90", "Opening Statements"]],
});
clip(ARCHIVE, "events", { id: "9005", date: "2027-03-17", name: "3-17-27 Budget Conference Sub-Committee Meeting: Housing", view: "7", captions: "pending", index: [[1, "95", "Opening"]] });
clip(ARCHIVE, "events", { id: "9004", date: "2027-03-01", name: "3-1-27 Revenue Forecasting Conference", captions: "pending", view: "7" });

const exportTo = (out, generation, extra = [], archive = ARCHIVE) =>
  spawnSync(process.execPath, [join(ROOT, "scripts/export-assembly-captions.js"), `--archive=${archive}`, `--out=${out}`, `--generation=${generation}`, "--from-year=2027", "--now=2026-12-20T08:00:00Z", ...extra], { encoding: "utf8" });
const importFrom = (db, dir) => spawnSync(process.execPath, [join(ROOT, "scripts/import-assembly-captions.js"), `--db=${db}`, `--dir=${dir}`], { encoding: "utf8" });
const OUT = join(tmp, "out");
const exported = exportTo(OUT, "cap-2026-12-20-aaaaaaa");
const read = (dir) => lib.decodeCaptions(readFileSync(join(dir, lib.CAPTIONS_FILE)));

if (Database) {
  const db = new Database(CORPUS);
  const bill = (printNo, extra = {}) => JSON.stringify({ session: 2027, printNo, basePrintNo: printNo, title: printNo, actions: { items: [], size: 0 }, ...extra });
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, calendar_no));
  `);
  for (const p of ["A541", "A45", "A7442", "S10571", "S22", "A29", "S154", "S8400", "S167", "S1671", "A5355", "A5356", "S1672", "A8303", "A8304", "A10140"]) db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json, detail_level) VALUES (2027, ?, ?, ?, ?, 'summary')").run(p, p, p, bill(p));
  // A10140 of this session was put in a year after the hearing that names an older A10140.
  db.exec("UPDATE bills SET published_date = CASE print_no WHEN 'A10140' THEN '2028-02-08T23:08:40' ELSE '2027-01-06T10:00:00' END");
  db.close();
}

const { callTool } = await import("../dist/handlers.js");
const { hideResolutions } = await import("../dist/machineTranscripts.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const footer = (r) => r.content[1]?.text ?? "";
beforeEach(() => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }));
afterEach(() => mock.restoreAll());
const ask = async (print_no, session_year = 2027) => callTool(null, "find_bill_video", { print_no, session_year });

// ─── Reading ─────────────────────────────────────────────────────────────────

test("clipDate: the title's date, when the video was posted up to 30 days later; a mistyped one is not believed", () => {
  assert.equal(lib.clipDate("2025-10-02", "9-30-25 Assembly Public Hearing"), "2025-09-30");
  assert.equal(lib.clipDate("2026-06-05", "6-5-26 Session"), "2026-06-05");
  assert.equal(lib.clipDate("2026-12-18", "12-18-16 Assembly Public Hearing"), "2026-12-18", "a wrong year");
  assert.equal(lib.clipDate("2026-03-01", "3-9-26 Session"), "2026-03-01", "after it was posted");
  assert.equal(lib.clipDate("2026-03-01", "Session"), "2026-03-01");
  assert.equal(lib.clipDate("2026-03-01", "2-30-26 Session"), "2026-03-01", "no such day");
});

test("passagesFromCues: lines are joined to a sentence's end, and never overlap or run backward", () => {
  const p = lib.passagesFromCues([[0, 2, "ONE"], [2, 1, "TWO."], [40, 45, "THREE"], [44, 46, "FOUR."], [80, 81, "FIVE"]]);
  assert.deepEqual(p.map((x) => x[2]), ["ONE TWO.", "THREE FOUR.", "FIVE"]);
  assert.deepEqual(p[1][3], [0, 40, 6, 45], "where each line starts, and when");
  for (const [i, [a, b]] of p.entries()) assert.ok(b >= a && (i === 0 || a >= p[i - 1][1]), `passage ${i}`);
  const long = lib.passagesFromCues(Array.from({ length: 200 }, (_, i) => [i, i + 1, "NO FULL STOP HERE"]));
  assert.ok(long.every((x) => x[2].length < 1300), "text with no full stop is still cut");
});

test("billOfPoint: prints only, never a resolution or a heading", () => {
  assert.equal(lib.billOfPoint("A07442B"), "A7442");
  assert.equal(lib.billOfPoint("S00022"), "S22");
  for (const t of ["K00541", "6. Bills", "Assembly Member Ron Kim", "A00000"]) assert.equal(lib.billOfPoint(t), null, t);
});

test("export: every video with captions or an index, dated by its title, checked by the importer's rules", () => {
  assert.equal(exported.status, 0, exported.stderr);
  const { header, clips } = read(OUT);
  assert.deepEqual(clips.map((c) => [c.source_id, c.event_date, c.chamber, c.kind, c.captions]), [
    ["granicus:9001", "2027-02-03", "assembly", "floor", "yes"],
    ["granicus:9002", "2027-02-03", "assembly", "floor", "none"],
    ["granicus:9003", "2027-02-09", "joint", "hearing", "partial"],
    ["granicus:9005", "2027-03-17", "joint", "committee", "none"],
  ]);
  assert.equal(header.counts.clips, 4);
  assert.doesNotMatch(JSON.stringify(clips), new RegExp(tmp), "no path of the machine it ran on");
});

test("export: a missing folder, or captions that should be there and are not, write nothing", () => {
  const half = join(tmp, "half");
  mkdirSync(join(half, "sessions", "2027"), { recursive: true });
  assert.equal(exportTo(join(tmp, "o1"), "cap-x", [], half).status, 1, "an unmounted drive is not an empty archive");
  mkdirSync(join(half, "hearings", "2027"), { recursive: true });
  mkdirSync(join(half, "events", "2027"), { recursive: true });
  clip(half, "sessions", { id: "1", date: "2027-02-03", name: "2-3-27 Session", index: [[1, "1", "A1"]] });
  const r = exportTo(join(tmp, "o2"), "cap-x", [], half);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /captions\.vtt is not there/);
  const media = join(half, "sessions", "2027", "2027-02-03-x-c1", "media.json");
  writeFileSync(media, JSON.stringify({ ...JSON.parse(readFileSync(media, "utf8")), captions: "pending", index_points: 1 }));
  rmSync(join(media, "..", "index.json"));
  assert.match(exportTo(join(tmp, "o3"), "cap-x", [], half).stderr, /index\.json is not there/);
  writeFileSync(join(media, "..", "index.json"), JSON.stringify([{ time: 1, id: "1", title: "Opening" }]));
  writeFileSync(media, JSON.stringify({ ...JSON.parse(readFileSync(media, "utf8")), index_points: 2 }));
  assert.match(exportTo(join(tmp, "o4"), "cap-x", [], half).stderr, /2 index points, but index\.json has 1/);
});

test("export: a clip folder that cannot be read stops the export; it is never left out", () => {
  const drive = join(tmp, "drive");
  for (const k of ["sessions", "hearings", "events"]) mkdirSync(join(drive, k, "2027"), { recursive: true });
  for (const id of ["1", "2"]) clip(drive, "events", { id, date: "2027-02-03", name: `2-3-27 Event ${id}`, captions: "pending", index: [[1, id, "Opening"]] });
  mkdirSync(join(drive, "events", "2027", "2027-02-04-x-c3")); // just started: no media.json yet
  writeFileSync(join(drive, "events", "2027", "notes.txt"), "not a clip");
  assert.equal(exportTo(join(tmp, "d1"), "cap-x", [], drive).status, 0);
  assert.equal(read(join(tmp, "d1")).clips.length, 2);
  // The drive went away after the year was listed: the folder's name is there and nothing is behind it.
  symlinkSync(join(tmp, "nowhere"), join(drive, "events", "2027", "2027-02-05-x-c4"));
  const gone = exportTo(join(tmp, "d2"), "cap-x", [], drive);
  assert.equal(gone.status, 1, gone.stdout);
  assert.match(gone.stderr, /could not be read whole, nothing written/);
  rmSync(join(drive, "events", "2027", "2027-02-05-x-c4"));
  if (process.getuid?.() === 0) return; // root reads everything
  const locked = join(drive, "events", "2027", "2027-02-03-x-c2");
  chmodSync(locked, 0o000);
  const r = exportTo(join(tmp, "d3"), "cap-x", [], drive);
  chmodSync(locked, 0o755);
  assert.equal(r.status, 1, r.stdout);
});

test("readClip: a clip still being saved, or with audio that did not work, is judged by the length it has", () => {
  const dir = join(tmp, "len");
  clip(dir, "sessions", { id: "7", date: "2027-02-03", name: "2-3-27 Session", cues: [[0, 360, ">> A FEW WORDS ONLY, THOUGH ENOUGH FOR SIX MINUTES. " + "WORD ".repeat(400)]] });
  const folder = join(dir, "sessions", "2027", "2027-02-03-x-c7");
  const media = join(folder, "media.json");
  const as = (over) => {
    writeFileSync(media, JSON.stringify({ ...JSON.parse(readFileSync(media, "utf8")), ...over }));
    const c = lib.readClip(folder, "sessions");
    return [c.duration_s, c.captions];
  };
  assert.deepEqual(as({ files: {} }), [null, "yes"]);
  assert.deepEqual(as({ files: {}, listed_duration: "02h 00m" }), [null, "partial"]);
  assert.deepEqual(as({ files: {}, listed_duration: "00h 00m" }), [null, "yes"]);
  writeFileSync(join(folder, "captions.vtt"), vtt([[0, 360, ">> VERY FEW WORDS."]]));
  assert.deepEqual(as({ files: {}, listed_duration: "00h 00m" }), [null, "partial"], "no listed length: the captions' own");
  assert.deepEqual(as({ files: { mp3: { seconds: null }, mp4: { seconds: 7200 } } }), [7200, "partial"]);
});

test("decodeCaptions refuses a changed file, a wrong count, and a bad clip", () => {
  const { clips } = read(OUT);
  const opts = { generation: "cap-t", now: new Date("2026-12-20T08:00:00Z") };
  assert.throws(() => lib.decodeCaptions(Buffer.from("not gzip")), /not gzip/);
  for (const [bad, why] of [
    [{ ...clips[0], url: "https://example.com/" }, /public page/], [{ ...clips[0], event_date: "2027-02-30" }, /not a date/],
    [{ ...clips[0], captions: "none" }, /does not agree/], [{ ...clips[0], passages: [[5, 9, "A"]] }, /not \[start/], [{ ...clips[0], title: "/Users/x/clip" }, /file path/],
    [{ ...clips[0], passages: [[5, 9, "A", [0, 5]], [3, 4, "B", [0, 3]]] }, /out of order/],
  ]) assert.throws(() => lib.decodeCaptions(lib.encodeCaptions([bad], opts)), why);
  assert.throws(() => lib.decodeCaptions(lib.encodeCaptions([clips[0], clips[0]], opts)), /twice/);
});

// ─── Import ──────────────────────────────────────────────────────────────────

test("import: loads, then the same file changes nothing; an older one and a big drop are refused", { skip }, () => {
  const first = importFrom(CORPUS, OUT);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /imported, 4 videos/);
  assert.match(importFrom(CORPUS, OUT).stdout, /unchanged/);
  const db = new Database(CORPUS);
  try {
    const { header, clips } = read(OUT);
    const count = () => db.prepare("SELECT COUNT(*) n FROM assembly_clips").get().n;
    const file = (list, over = {}) => ({ header: { ...header, content_sha256: "0".repeat(64), counts: {}, ...over }, clips: list });
    assert.throws(() => lib.importCaptions(db, file(clips, { created_at: "2026-12-01T00:00:00-05:00" })), /older/);
    assert.throws(() => lib.importCaptions(db, file(clips.slice(0, 1))), /would remove 3 of 4/);
    assert.throws(() => lib.importCaptions(db, file(clips.map((c) => ({ ...c, index: [] })))), /cut the index points from 8 to 0/, "every video there, its links gone");
    const other = Array.from({ length: 4 }, (_, i) => [i, `9${i}`, "Roll call"]);
    assert.throws(() => lib.importCaptions(db, file(clips.map((c) => ({ ...c, index: [...c.index.filter((p) => !lib.billOfPoint(p[2])), ...other] })))), /cut the index points that name a bill from 3 to 0/, "as many points, none a bill's");
    assert.equal(count(), 4, "nothing written");
    db.exec("BEGIN");
    lib.importCaptions(db, file(clips.slice(0, 1), { allow_mass_retract: true }));
    assert.equal(count(), 1, "meant, so done");
    assert.equal(db.prepare("SELECT COUNT(*) n FROM assembly_caption_fts WHERE assembly_caption_fts MATCH 'housing OR 7442b'").get().n, 0, "the removed video is out of the search too");
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
});

test("import: a file that does not match its SHA-256 is refused; --db and one source are required", { skip }, () => {
  const bad = join(tmp, "bad");
  mkdirSync(bad);
  writeFileSync(join(bad, lib.CAPTIONS_FILE), "x");
  writeFileSync(join(bad, `${lib.CAPTIONS_FILE}.sha256`), readFileSync(join(OUT, `${lib.CAPTIONS_FILE}.sha256`)));
  assert.equal(importFrom(CORPUS, bad).status, 3);
  assert.equal(importFrom(join(tmp, "none.db"), OUT).status, 2);
  assert.equal(spawnSync(process.execPath, [join(ROOT, "scripts/import-assembly-captions.js"), `--db=${CORPUS}`]).status, 2);
});

test("import --latest: finds a captions release past the first page of releases", { skip }, () => {
  // The real script with GitHub's answers put in: 100 corpus releases, then the captions one.
  const file = readFileSync(join(OUT, lib.CAPTIONS_FILE)).toString("base64");
  const sum = readFileSync(join(OUT, `${lib.CAPTIONS_FILE}.sha256`), "utf8");
  const release = (tag_name) => ({ tag_name, draft: false, prerelease: false, published_at: "2026-12-20T08:00:00Z", assets: [lib.CAPTIONS_FILE, `${lib.CAPTIONS_FILE}.sha256`].map((name) => ({ name, browser_download_url: `https://files.test/${name}` })) });
  const pages = [Array.from({ length: 100 }, (_, i) => release(`corpus-${i}`)), [release("cap-2026-12-20-aaaaaaa")]];
  const mockFetch = join(tmp, "mock-fetch.mjs");
  writeFileSync(mockFetch, `const pages = ${JSON.stringify(pages)};
globalThis.fetch = async (u) => new Response(u.includes("/releases?") ? JSON.stringify(pages[Number(new URL(u).searchParams.get("page") ?? 1) - 1] ?? []) : u.endsWith(".sha256") ? ${JSON.stringify(sum)} : Buffer.from("${file}", "base64"));`);
  const db = join(tmp, "latest.db");
  new Database(db).close();
  const r = spawnSync(process.execPath, ["--import", mockFetch, join(ROOT, "scripts/import-assembly-captions.js"), `--db=${db}`, "--latest"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /cap-2026-12-20-aaaaaaa: imported, 4 videos/);
});

test("fetch-data.js and sync.js create the tables, the nightly build loads them, and older years may be added", () => {
  for (const f of ["fetch-data.js", "sync.js"]) assert.match(readFileSync(join(ROOT, "scripts", f), "utf8"), /ensureAssemblyCaptionTables\(db\)/, f);
  assert.match(readFileSync(join(ROOT, ".github/workflows/corpus-build.yml"), "utf8"), /import-assembly-captions\.js --db="\$NYS_CORPUS_DB" --latest/);
  assert.deepEqual(compareRowCounts({ assembly_clips: 288, assembly_caption_segments: 58_000 }, { assembly_clips: 2780, assembly_caption_segments: 580_000 }).errors, []);
  assert.equal(compareRowCounts({ assembly_clips: 288 }, { assembly_clips: 100 }).errors.length, 1);
});

// ─── Answers ─────────────────────────────────────────────────────────────────

test("find_bill_video: the floor event gets the index's exact link, in both parts of the day", { skip }, async () => {
  const p = payload(await ask("A7442"));
  const e = p.events.find((x) => x.chamber === "assembly" && x.date === "2027-02-03");
  assert.equal(e.video_status, "time-stamped link");
  assert.deepEqual(e.video, [
    { url: "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=6&clip_id=9001&meta_id=72", starts_at: "00:01:42", title: "A07442B" },
    { url: "https://nystateassembly.granicus.com/MediaPlayer.php?view_id=6&clip_id=9002&meta_id=80", starts_at: "00:00:30", title: "A07442B" },
  ]);
  assert.ok(!/No link to this floor video/.test(JSON.stringify(e)));
});

test("find_bill_video: caption passages, apart from the events and never called a machine transcript", { skip }, async () => {
  const r = await ask("A7442");
  const p = payload(r);
  assert.deepEqual(p.assembly_captions.map((c) => [c.date, c.source_id, c.captions]), [["2027-02-09", "granicus:9003", "partial"], ["2027-02-03", "granicus:9001", "yes"]], "newest first");
  const floor = p.assembly_captions[1];
  assert.equal(floor.label, "Assembly captions");
  assert.deepEqual([floor.passages[0].opens_at, floor.passages[0].offset], ["00:01:42", "00:01:44"], "the bill's own point, and its own line's second");
  assert.match(floor.passages[0].url, /&meta_id=72$/);
  assert.match(floor.passages[0].text, /ASSEMBLY 7442, CALENDAR 97/, "the caption's own words, though split over two lines");
  assert.doesNotMatch(text(r), /nUmBeR/);
  assert.equal(floor.passages.length, 2);
  assert.deepEqual(floor.named_at, ["00:01:44", "00:05:00", "00:06:40"]);
  assert.equal(p.machine_transcripts, undefined);
  assert.equal(p.betanyc.machine_transcripts, undefined);
  assert.match(p.betanyc.assembly_captions, /not an official transcript/);
  assert.match(footer(r), /published by the New York State Assembly with its video/);
  assert.match(footer(r), /^Assembly captions: 2 videos name this bill/m);
});

test("find_bill_video: a bill only the Assembly's video names was found: no word of an older bill with its number", { skip }, async () => {
  const sql = (q) => { const db = new Database(CORPUS); db.exec(q); db.close(); };
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-04-01T12:00:00-05:00") });
  sql("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json) VALUES (2025, 'S9999', 'S9999', 'Old', '{}'); INSERT INTO assembly_index_points (source_id, time_s, point_id, title, bill) VALUES ('granicus:9003', 280, '99', 'S9999', 'S9999')");
  try {
    const r = await callTool(null, "find_bill_video", { print_no: "S9999" });
    assert.equal(payload(r).assembly_captions?.length, 1, text(r));
    assert.equal(payload(r).events.length, 0);
    assert.doesNotMatch(text(r), /asked the current session/);
  } finally {
    sql("DELETE FROM bills WHERE print_no = 'S9999'; DELETE FROM assembly_index_points WHERE bill = 'S9999'");
    mock.timers.reset();
  }
});

test("find_bill_video: a Senate print said on the Assembly floor is found, its comma joined", { skip }, async () => {
  const p = payload(await ask("S10571"));
  assert.match(p.assembly_captions[0].passages[0].text, /SENATE BILL 10571 & I SUPPORT IT/);
  assert.match(p.notes.join(" "), /the Assembly's video captions \(not an official transcript\) name it/);
  assert.equal(payload(await ask("S22")).events[0].video[0].starts_at, "00:05:50", "the index lists Senate prints too");
});

test("find_bill_video: a resolution, a vote count and an age are never a bill", { skip }, async () => {
  for (const no of ["A541", "A45", "A29"]) assert.equal(payload(await ask(no)).assembly_captions, undefined, no);
  assert.equal(payload(await ask("A7442", 2025)).assembly_captions, undefined, "another session's A7442");
  for (const no of ["S154", "S8400", "S167", "A10140"]) assert.equal(payload(await ask(no)).assembly_captions, undefined, no);
  assert.equal(payload(await ask("S1671")).assembly_captions[0].passages[0].offset, "00:03:00", "a number broken in two is joined");
  assert.equal(payload(await ask("A5355")).assembly_captions[0].passages[0].offset, "00:03:00", "and so is its companion print");
  assert.equal(payload(await ask("A8303")).assembly_captions[0].passages[0].offset, "00:04:40", "the bill's line, not the 8303 people's");
  assert.equal(payload(await ask("A8304")).assembly_captions[0].passages[0].offset, "00:05:38", "commas taken out before it do not move its line");
  for (const no of ["A5356", "S1672"]) assert.equal(payload(await ask(no)).assembly_captions[0].passages[0].offset, "00:06:20", `${no}: a pair with the Assembly's print first`);
  assert.equal(payload(await ask("S9999")).assembly_captions, undefined, "not in this copy, so its date is unknown, and no index lists it");
});

test("hideResolutions: only the number the clerk reads for a resolution, even when the word is in the next passage", () => {
  assert.equal(hideResolutions("ASSEMBLY NUMBER 541, MS. RAJKUMAR, LEGISLATIVE RESOLUTION"), "ASSEMBLY NUMBER #, MS. RAJKUMAR, LEGISLATIVE RESOLUTION");
  assert.equal(hideResolutions("Assembly 541, Ms. Rajkumar,", "Legislative Resolution"), "Assembly #, Ms. Rajkumar,");
  const bill = "ASSEMBLY 541, RULES REPORT 9, AN ACT TO AMEND THE TAX LAW. >> Speaker: RESOLUTIONS, PAGE 3";
  assert.equal(hideResolutions(bill), bill);
});

test("find_video_by_date: the day's videos with the bills in their index; the floor event links its video", { skip }, async () => {
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-02-03" }));
  assert.deepEqual(p.assembly_captions.map((c) => c.bills), [["A07442B at 00:01:42", "S00022 at 00:05:50"], ["A07442B at 00:00:30"]]);
  const e = p.events.find((x) => x.chamber === "assembly");
  assert.equal(e.video_status, "event video");
  assert.equal(e.video.length, 2);
});

test("find_video_by_date: a joint hearing is found on the day it was held, from either chamber", { skip }, async () => {
  for (const chamber of ["senate", "assembly"]) {
    const r = await callTool(null, "find_video_by_date", { date: "2027-02-09", chamber });
    assert.deepEqual(payload(r).assembly_captions.map((c) => c.source_id), ["granicus:9003"], chamber);
    assert.doesNotMatch(text(r), /Nothing found for this day/);
  }
  assert.equal(payload(await callTool(null, "find_video_by_date", { date: "2027-02-11" })).assembly_captions, undefined, "not on the day it was posted");
  assert.equal(payload(await callTool(null, "find_video_by_date", { date: "2027-02-09", kind: "floor_session" })).assembly_captions, undefined);
});

test("find_video_by_date: a budget conference committee is a committee meeting", { skip }, async () => {
  const p = payload(await callTool(null, "find_video_by_date", { date: "2027-03-17", chamber: "assembly", kind: "committee_meeting" }));
  assert.deepEqual(p.assembly_captions.map((c) => c.source_id), ["granicus:9005"]);
});
