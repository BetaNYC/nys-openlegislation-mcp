// Machine transcripts, format 1 (#199): the export's schema and checks, and the importer.
//
// Fixtures (test/fixtures/machine-transcripts/, made by make-fixtures.mjs there): one Senate floor
// day on YouTube, one Assembly floor clip on Granicus, and one joint budget hearing filmed by both
// chambers (two recordings, one sitting). Every video id and clip id is made up. No network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataKey } from "../scripts/lib/session-clock.js";
import { SCHEMA_VERSION } from "../scripts/lib/corpus-schema.js";
import {
  EXPORT_FORMAT, MACHINE_TABLES, canonicalSegments, contentSha256, ensureMachineTranscriptTables, exportFileName,
  importDirectory, validateExport, verifyGeneration, writeGenerationManifest,
} from "../scripts/lib/machine-transcripts.js";

const ROOT = join(import.meta.dirname, "..");
const FIX = join(ROOT, "test", "fixtures", "machine-transcripts");
const SCHEMA = JSON.parse(readFileSync(join(ROOT, "schema", "machine-transcript-export.v1.schema.json"), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "nys-mt-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";

const FILES = {
  senate: "yt_fixtureSen1.machine-transcript.json",
  assembly: "granicus_970001.machine-transcript.json",
  jointYt: "yt_fixtureJnt1.machine-transcript.json",
  jointGranicus: "granicus_970002.machine-transcript.json",
};
const load = (name) => JSON.parse(readFileSync(join(FIX, name), "utf8"));
const clone = (o) => structuredClone(o);
const errorsOf = (rec, name) => validateExport(rec, { fileName: name ?? exportFileName(rec?.source_id ?? "yt:xxxxxxxxxxx") }).errors;

// ── The schema file and the validator say the same thing ─────────────────────

test("the JSON Schema file and the validator name the same required fields at every level", () => {
  assert.equal(EXPORT_FORMAT, 1);
  assert.equal(SCHEMA.properties.format.const, 1);
  assert.equal(SCHEMA.properties.kind_of_text.const, "machine transcript");
  assert.equal(SCHEMA.properties.label.const, "machine");
  const req = (o) => [...o.required].sort();
  const top = load(FILES.senate);
  assert.deepEqual(req(SCHEMA), Object.keys(top).sort());
  assert.deepEqual(req(SCHEMA.properties.data_key), Object.keys(top.data_key).sort());
  assert.deepEqual(req(SCHEMA.properties.media), Object.keys(top.media).sort());
  assert.deepEqual(req(SCHEMA.properties.asr), Object.keys(top.asr).sort());
  assert.deepEqual(req(SCHEMA.properties.segments.items), Object.keys(top.segments[0]).sort());
  assert.deepEqual(req(SCHEMA.properties.segments.items.properties.speaker), Object.keys(top.segments[0].speaker).sort());
  assert.deepEqual(req(SCHEMA.properties.checks), Object.keys(top.checks).sort());
  // Every object in the schema refuses fields it does not name.
  const walk = (s) => {
    if (s?.type === "object") assert.equal(s.additionalProperties, false, JSON.stringify(Object.keys(s.properties ?? {})));
    for (const v of Object.values(s?.properties ?? {})) walk(v);
    if (s?.items) walk(s.items);
  };
  walk(SCHEMA);
});

// ── The fixtures ──────────────────────────────────────────────────────────────

test("every fixture passes the checks, under its own file name, with the shared session-clock data key", () => {
  for (const name of Object.values(FILES)) {
    const rec = load(name);
    const v = validateExport(rec, { fileName: name });
    assert.deepEqual(v.errors, [], name);
    assert.equal(exportFileName(rec.source_id), name);
    // Built by the shared helper, never re-implemented: the file's key is dataKey() of its own fields.
    assert.deepEqual(rec.data_key, dataKey({ ...rec.data_key, title: rec.media.title }), name);
    assert.equal(rec.checks.content_sha256, contentSha256(rec.segments), name);
  }
});

test("the Senate floor day, the Assembly floor clip, and the joint hearing's two recordings of one sitting", () => {
  const s = load(FILES.senate);
  assert.equal(s.source_id, "yt:fixtureSen1");
  assert.equal(s.sitting_id, "senate:2027-01-06:floor:regular:1");
  assert.equal(s.data_key.session_year, 2027);
  assert.equal(s.data_key.term_year, 1);
  assert.ok(s.segments.some((x) => x.speaker.name_guess), "the Senate fixture has a labeled name guess");
  const a = load(FILES.assembly);
  assert.equal(a.source_id, "granicus:970001");
  assert.equal(a.data_key.chamber, "assembly");
  assert.ok(a.segments.every((x) => x.speaker.name_guess === null), "Assembly names are null (#189)");
  const j1 = load(FILES.jointYt);
  const j2 = load(FILES.jointGranicus);
  assert.equal(j1.sitting_id, j2.sitting_id, "one sitting");
  assert.notEqual(j1.source_id, j2.source_id, "two recordings");
  assert.equal(j1.sitting_id, "joint:2027-01-27:hearing:regular:1");
  for (const j of [j1, j2]) {
    assert.equal(j.data_key.chamber, "joint");
    assert.deepEqual(j.data_key.chambers, ["senate", "assembly"]);
    assert.equal(j.data_key.fiscal_year, "2027-28");
  }
});

test("the canonical segments are integer milliseconds in a fixed order, so the Python exporter can hash the same bytes", () => {
  const segs = [{ i: 0, start_s: 1.5, end_s: 2, text: "Senate Bill 11 — “yes”", speaker: { label: "SPEAKER_01", name_guess: null, name_source: null, confidence: 0.25 } }];
  assert.equal(canonicalSegments(segs), '[[0,1500,2000,"Senate Bill 11 — “yes”","SPEAKER_01",null,null,250]]');
  assert.equal(contentSha256(segs), createHash("sha256").update(canonicalSegments(segs), "utf8").digest("hex"));
});

// ── What the checks refuse ────────────────────────────────────────────────────

const refused = [
  ["a label other than machine", (r) => { r.label = "official"; }, /label/],
  ["kind_of_text other than machine transcript", (r) => { r.kind_of_text = "transcript"; }, /kind_of_text/],
  ["an even session year", (r) => { r.data_key.session_year = 2028; }, /data_key/],
  ["a data key that is not dataKey() of its fields", (r) => { r.data_key.term_year = 2; }, /data_key/],
  ["a date that does not exist", (r) => { r.data_key.event_date = "2027-02-30"; }, /data_key|event_date/],
  ["a sitting id that disagrees with the data key", (r) => { r.sitting_id = "senate:2027-01-07:floor:regular:1"; }, /sitting_id/],
  ["checks that do not match the segments", (r) => { r.checks.segments += 1; }, /checks/],
  ["a content hash that does not match", (r) => { r.segments[0].text += " changed"; }, /checks/],
  ["segments out of order", (r) => { [r.segments[0], r.segments[1]] = [r.segments[1], r.segments[0]]; }, /order|numbered/],
  ["overlapping segments", (r) => { r.segments[1].start_s = r.segments[0].end_s - 0.5; }, /overlap/],
  ["a segment ending after the recording", (r) => { r.segments.at(-1).end_s = r.media.duration_s + 10; }, /duration/],
  ["a time finer than a millisecond", (r) => { r.segments[0].start_s += 0.0004; }, /millisecond/],
  ["a field the schema does not name", (r) => { r.extra = 1; }, /extra/],
  ["a nested field the schema does not name", (r) => { r.asr.host = "x"; }, /asr\.host/],
  ["a file path in a field", (r) => { r.asr.engine_version = "/Users/someone/models/whisper"; }, /path/],
  ["an email address in a field", (r) => { r.media.title = "Session (contact someone@example.org)"; }, /email/],
  ["a URL that is not the source's video", (r) => { r.media.url = "https://www.youtube.com/watch?v=otherVideo1"; }, /media\.url/],
  ["a name guess with no source", (r) => { r.segments[0].speaker.name_source = null; r.segments[0].speaker.name_guess = "Sen. X"; }, /name_source/],
];
for (const [what, change, why] of refused) {
  test(`refused: ${what}`, () => {
    const r = load(FILES.senate);
    change(r);
    const errors = errorsOf(r, FILES.senate);
    assert.ok(errors.length > 0, "refused");
    assert.match(errors.join("; "), why);
  });
}

// #177 review (G, MED): a video carries its own date's session year. The session clock allows a
// bill's next or previous session on some dates (prefiles, late action); a recording never.
for (const [eventDate, sessionYear] of [["2027-01-06", 2025], ["2027-01-06", 2001], ["2027-01-06", 2029], ["2028-11-20", 2029], ["2029-01-05", 2027]]) {
  test(`refused: a video on ${eventDate} filed under session ${sessionYear}`, () => {
    const r = load(FILES.senate);
    const k = { ...r.data_key, event_date: eventDate, session_year: sessionYear };
    // A data key consistent in every other field, so only the session year is wrong.
    let built = null;
    try { built = dataKey({ ...k, title: r.media.title }); } catch { built = null; }
    r.data_key = built ? Object.fromEntries(Object.keys(r.data_key).map((f) => [f, built[f]])) : k;
    r.sitting_id = `${r.data_key.chamber}:${eventDate}:${r.data_key.kind}:${r.data_key.session_type}:1`;
    assert.match(errorsOf(r, FILES.senate).join("; "), /session/);
  });
}

test("accepted: a video on 2027-01-06 filed under its own session, 2027", () => {
  const r = load(FILES.senate);
  const built = dataKey({ ...r.data_key, event_date: "2027-01-06", session_year: 2027, title: r.media.title });
  r.data_key = Object.fromEntries(Object.keys(r.data_key).map((f) => [f, built[f]]));
  r.sitting_id = `${r.data_key.chamber}:2027-01-06:${r.data_key.kind}:${r.data_key.session_type}:1`;
  assert.deepEqual(errorsOf(r, FILES.senate).filter((e) => /session/.test(e) && !/sitting/.test(e)), []);
});

test("refused: an Assembly recording with a speaker name guess (no Assembly voiceprint library yet, #189)", () => {
  const r = load(FILES.assembly);
  r.segments[0].speaker = { label: "SPEAKER_00", name_guess: "Speaker Heastie", name_source: "cue", confidence: null };
  r.checks.content_sha256 = contentSha256(r.segments);
  assert.match(errorsOf(r, FILES.assembly).join("; "), /Assembly/);
});

test("refused: a file whose name is not its source id's", () => {
  assert.match(errorsOf(load(FILES.senate), "renamed.machine-transcript.json").join("; "), /file name/);
});

// ── The importer ──────────────────────────────────────────────────────────────

/** An empty corpus with official tables that the importer must never touch. */
function corpus(path) {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    INSERT INTO floor_transcripts VALUES ('2027-01-06T11:00', 2027, 1, '{"text":"official"}');
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE assembly_transcripts (session INTEGER, file_name TEXT, date TEXT, html_url TEXT, PRIMARY KEY (session, file_name));
  `);
  db.close();
  return path;
}
const digest = (path, tables) => {
  const db = new Database(path, { readonly: true });
  try {
    return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all())).join("\n");
  } finally {
    db.close();
  }
};
const OFFICIAL = ["floor_transcripts", "hearing_transcripts", "assembly_transcripts"];
const MACHINE = ["video_sittings", "video_recordings", "machine_transcripts", "machine_transcript_segments"];
let n = 0;
/** A copy of the fixture folder (with its manifest) to change. */
function exportDir() {
  const d = join(tmp, `export-${++n}`);
  cpSync(FIX, d, { recursive: true, filter: (p) => !p.endsWith(".mjs") });
  return d;
}
const cli = (argv) => spawnSync(process.execPath, [join(ROOT, "scripts", "import-machine-transcripts.js"), ...argv], { encoding: "utf8", env: { PATH: process.env.PATH, TZ: "UTC" } });

test("the schema version is bumped once for the machine-transcript tables and lane D's quarantine table", () => {
  assert.equal(SCHEMA_VERSION, 7);
  const text = readFileSync(join(ROOT, "scripts", "lib", "corpus-schema.js"), "utf8");
  assert.match(text, /4\s+.*machine_transcripts/s);
  assert.match(text, /assembly_transcript_link_quarantine/);
  assert.deepEqual(MACHINE_TABLES, MACHINE);
});

test("the fixture folder's generation manifest verifies: file list, SHA-256, segment counts", () => {
  const v = verifyGeneration(FIX);
  assert.deepEqual(v.errors, []);
  assert.equal(v.manifest.files.length, 4);
});

test("import: the fixtures go into the explicit database; official tables untouched; text search works", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  const before = digest(db, OFFICIAL);
  const r = cli([`--db=${db}`, `--dir=${FIX}`, "--now=2027-01-07T03:00:00Z"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /imported 4, unchanged 0, rejected 0/);
  assert.equal(digest(db, OFFICIAL), before, "official tables untouched");
  const d = new Database(db, { readonly: true });
  try {
    assert.equal(d.prepare("SELECT COUNT(*) n FROM video_sittings").get().n, 3, "the joint hearing is one sitting");
    assert.equal(d.prepare("SELECT COUNT(*) n FROM video_recordings").get().n, 4);
    assert.deepEqual(d.prepare("SELECT DISTINCT label, kind_of_text FROM machine_transcripts").all(), [{ label: "machine", kind_of_text: "machine transcript" }]);
    const hit = d.prepare("SELECT s.source_id, s.start_s FROM machine_transcript_fts f JOIN machine_transcript_segments s ON s.seg_id = f.rowid WHERE machine_transcript_fts MATCH ? ORDER BY s.source_id").all('"Senate Bill 11"');
    assert.ok(hit.some((h) => h.source_id === "yt:fixtureSen1"), JSON.stringify(hit));
    const state = Object.fromEntries(d.prepare("SELECT key, value FROM sync_state").all().map((x) => [x.key, x.value]));
    assert.equal(state.machine_transcripts_imported_at, "2027-01-06T22:00:00-05:00");
    assert.equal(state.machine_transcripts_count, "4");
    assert.equal(state.machine_transcripts_generation, load("manifest.json").generation);
    assert.equal(state.schema_version, "4", "an import adds its own tables (4), not the columns that came later");
    // The Assembly's speaker names stay null; the Senate's guess is kept, labeled by its source.
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcript_segments WHERE source_id LIKE 'granicus:%' AND speaker_name_guess IS NOT NULL").get().n, 0);
    assert.ok(d.prepare("SELECT COUNT(*) n FROM machine_transcript_segments WHERE source_id = 'yt:fixtureSen1' AND speaker_name_guess IS NOT NULL AND speaker_name_source IS NOT NULL").get().n > 0);
  } finally {
    d.close();
  }
});

test("import: a repeat import is a no-op (same rows, same sync_state, nothing written)", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`, "--now=2027-01-07T03:00:00Z"]).status, 0);
  const all = [...MACHINE, "sync_state"];
  const first = digest(db, all);
  const r = cli([`--db=${db}`, `--dir=${FIX}`, "--now=2027-01-08T03:00:00Z"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /imported 0, unchanged 4, rejected 0/);
  assert.equal(digest(db, all), first);
});

test("import: a bad file is rejected whole and reported; the others are imported; exit 1", { skip }, () => {
  const dir = exportDir();
  const bad = load(FILES.assembly);
  [bad.segments[0], bad.segments[1]] = [bad.segments[1], bad.segments[0]];
  writeFileSync(join(dir, FILES.assembly), JSON.stringify(bad));
  writeGenerationManifest(dir, { generation: "mt-test-bad-file", now: new Date("2027-01-07T08:00:00Z"), overwrite: true });
  const db = corpus(join(tmp, `c${++n}.db`));
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, new RegExp(`rejected ${FILES.assembly.replace(/\./g, "\\.")}: .*order`));
  assert.match(r.stdout, /imported 3, unchanged 0, rejected 1/);
  const d = new Database(db, { readonly: true });
  assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcripts WHERE source_id = 'granicus:970001'").get().n, 0);
  d.close();
});

test("import: a rejected re-export keeps the previous good rows for that recording", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const before = digest(db, MACHINE);
  const dir = exportDir();
  const bad = load(FILES.senate);
  bad.label = "official";
  writeFileSync(join(dir, FILES.senate), JSON.stringify(bad));
  writeGenerationManifest(dir, { generation: "mt-test-label", now: new Date("2027-01-07T08:00:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /label/);
  assert.equal(digest(db, MACHINE), before);
});

test("import: a changed re-export replaces that recording's segments and keeps search in step", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const dir = exportDir();
  const rec = load(FILES.senate);
  rec.segments[0].text = "Rehearsal word zanzibarquux spoken.";
  rec.checks.chars = rec.segments.reduce((s, x) => s + [...x.text].length, 0);
  rec.checks.content_sha256 = contentSha256(rec.segments);
  writeFileSync(join(dir, FILES.senate), JSON.stringify(rec));
  writeGenerationManifest(dir, { generation: "mt-test-change", now: new Date("2027-01-07T08:00:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /imported 1, unchanged 3, rejected 0/);
  const d = new Database(db, { readonly: true });
  try {
    const q = (w) => d.prepare("SELECT COUNT(*) n FROM machine_transcript_fts f JOIN machine_transcript_segments s ON s.seg_id = f.rowid WHERE machine_transcript_fts MATCH ? AND s.source_id = 'yt:fixtureSen1'").get(w).n;
    assert.equal(q("zanzibarquux"), 1);
    assert.equal(q('"Good morning"'), 0, "the old first segment's words are gone from the index");
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcript_fts WHERE machine_transcript_fts MATCH ?").get('"Good morning"').n, 2, "the joint hearing's two recordings still match");
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcript_segments WHERE source_id = 'yt:fixtureSen1'").get().n, rec.segments.length);
  } finally {
    d.close();
  }
  const w = new Database(db);
  try {
    w.prepare("INSERT INTO machine_transcript_fts(machine_transcript_fts) VALUES('integrity-check')").run(); // throws when the index is out of step
  } finally {
    w.close();
  }
});

test("import: a corrupt generation (a file that does not match its manifest) is refused whole; nothing is written; exit 3", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const before = digest(db, [...MACHINE, "sync_state"]);
  const dir = exportDir();
  const raw = readFileSync(join(dir, FILES.jointYt), "utf8");
  writeFileSync(join(dir, FILES.jointYt), raw.replace("Good morning", "Good evening")); // the manifest's SHA-256 no longer matches
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /generation .* refused/);
  assert.match(r.stderr, /SHA-256/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
  // A file the manifest does not list, or a listed file that is missing, is refused the same way.
  const extra = exportDir();
  writeFileSync(join(extra, "yt_unlistedVid1.machine-transcript.json"), raw);
  assert.equal(cli([`--db=${db}`, `--dir=${extra}`]).status, 3);
  const missing = exportDir();
  const m = JSON.parse(readFileSync(join(missing, "manifest.json"), "utf8"));
  m.files.push({ name: "yt_missingVid1.machine-transcript.json", sha256: "0".repeat(64), bytes: 1, segments: 1 });
  writeFileSync(join(missing, "manifest.json"), JSON.stringify(m));
  assert.equal(cli([`--db=${db}`, `--dir=${missing}`]).status, 3);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

test("import: no default database: --db is required, must already exist, and NYS_CORPUS_DB is ignored", { skip }, () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "import-machine-transcripts.js"), `--dir=${FIX}`], { encoding: "utf8", env: { PATH: process.env.PATH, NYS_CORPUS_DB: join(tmp, "never.db") } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--db/);
  assert.equal(cli([`--db=${join(tmp, "no-such.db")}`, `--dir=${FIX}`]).status, 2);
  assert.deepEqual(readdirSync(tmp).filter((f) => f === "never.db" || f === "no-such.db"), []);
});

test("import: a sitting two recordings share must agree on its data key; a conflicting second file is rejected", { skip }, () => {
  const dir = exportDir();
  const rec = load(FILES.jointGranicus);
  // Same sitting id, but a title with no fiscal year: its data key disagrees with the other recording's.
  rec.data_key = dataKey({ ...rec.data_key, title: "Joint hearing, no fiscal year in this title" });
  rec.media.title = "Joint hearing, no fiscal year in this title";
  writeFileSync(join(dir, FILES.jointGranicus), JSON.stringify(rec));
  writeGenerationManifest(dir, { generation: "mt-test-conflict", now: new Date("2027-01-07T08:00:00Z"), overwrite: true });
  const db = corpus(join(tmp, `c${++n}.db`));
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /sitting joint:2027-01-27:hearing:regular:1/);
});

test("import: nothing personal reaches the database: no path, email, or field outside the schema", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const d = new Database(db, { readonly: true });
  try {
    for (const t of [...MACHINE, "sync_state"]) {
      const text = JSON.stringify(d.prepare(`SELECT * FROM ${t}`).all());
      assert.doesNotMatch(text, /\/Users\/|\/home\/|\/Volumes\/|[A-Za-z]:\\\\|@[A-Za-z0-9-]+\.[A-Za-z]{2,}|clip_dir|cookie/i, t);
    }
  } finally {
    d.close();
  }
});

test("ensureMachineTranscriptTables is idempotent and creates empty tables an older corpus lacks", { skip }, () => {
  const d = new Database(":memory:");
  ensureMachineTranscriptTables(d);
  ensureMachineTranscriptTables(d);
  for (const t of MACHINE) assert.equal(d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t);
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE name = 'machine_transcript_fts'").get());
  // The label is enforced by the table itself, not only by the importer.
  d.prepare("INSERT INTO video_sittings (sitting_id, session_year, event_date, calendar_year, chamber, chambers, kind, session_type, ordinal) VALUES ('s', 2027, '2027-01-06', 2027, 'senate', 'senate', 'floor', 'regular', 1)").run();
  d.prepare("INSERT INTO video_recordings (source_id, sitting_id, url, duration_s, title) VALUES ('yt:x', 's', 'u', 1, 't')").run();
  assert.throws(() => d.prepare("INSERT INTO machine_transcripts (source_id, label, kind_of_text, engine, made_at, language, chunked, content_sha256, record_sha256, segments, chars) VALUES ('yt:x', 'official', 'machine transcript', 'e', 'm', 'en', 0, 'c', 'r', 1, 1)").run(), /CHECK/);
  d.close();
});

test("importDirectory reports per file and never throws on a bad file", { skip }, () => {
  const d = new Database(":memory:");
  const dir = join(tmp, `plain-${++n}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "yt_notJsonAtAl.machine-transcript.json"), "{");
  writeGenerationManifest(dir, { generation: "mt-test-notjson", now: new Date("2027-01-07T08:00:00Z") });
  const r = importDirectory(d, dir, { now: new Date("2027-01-07T08:00:00Z") });
  assert.equal(r.refused, null);
  assert.equal(r.rejected.length, 1);
  assert.match(r.rejected[0].errors.join("; "), /JSON/);
  d.close();
});

// ─── retraction (#177 review, round 2; lane 4's exporter) ────────────────────
// A generation is cumulative (docs/machine-transcripts-transport.md): every recording the exporter
// can vouch for. One missing from a newer generation was retracted, and leaves the database.

/** A copy of the fixture folder without the given export files, inside a parent folder. */
function exportDirWithout(names, { unexportable } = {}) {
  const parent = join(tmp, `out-${++n}`);
  const d = join(parent, "gen");
  mkdirSync(parent, { recursive: true });
  cpSync(FIX, d, { recursive: true, filter: (p) => !p.endsWith(".mjs") && !names.some((x) => p.endsWith(x)) });
  if (unexportable) writeFileSync(join(parent, "unexportable.json"), JSON.stringify(unexportable));
  return d;
}

test("import: a recording missing from a newer generation is retracted: its rows, segments, index entries and empty sitting go", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const dir = exportDirWithout([FILES.senate], { unexportable: { at: "2027-01-08T02:30:00-05:00", unexportable: [], pending: [], retracted: [{ source_id: "yt:fixtureSen1", reason: "no event date" }] } });
  writeGenerationManifest(dir, { generation: "mt-test-retract", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retracted yt:fixtureSen1: no event date/);
  assert.match(r.stdout, /imported 0, unchanged 3, retracted 1, rejected 0/);
  const d = new Database(db);
  try {
    for (const t of ["machine_transcripts", "video_recordings", "machine_transcript_segments"]) {
      assert.equal(d.prepare(`SELECT COUNT(*) n FROM ${t} WHERE source_id = 'yt:fixtureSen1'`).get().n, 0, t);
    }
    assert.equal(d.prepare("SELECT COUNT(*) n FROM video_sittings WHERE sitting_id NOT IN (SELECT sitting_id FROM video_recordings)").get().n, 0, "no empty sitting left");
    assert.equal(d.prepare("SELECT COUNT(*) n FROM video_sittings").get().n, 2);
    const hit = d.prepare("SELECT COUNT(*) n FROM machine_transcript_fts WHERE machine_transcript_fts MATCH ?").get('"Senate Bill 11"').n;
    assert.equal(hit, 0, "the retracted recording's words are gone from the index");
    d.prepare("INSERT INTO machine_transcript_fts(machine_transcript_fts) VALUES('integrity-check')").run();
    const state = Object.fromEntries(d.prepare("SELECT key, value FROM sync_state").all().map((x) => [x.key, x.value]));
    assert.equal(state.machine_transcripts_count, "3");
    assert.equal(state.machine_transcripts_generation, "mt-test-retract");
  } finally {
    d.close();
  }
});

test("import: a retraction with no unexportable.json beside the generation still happens, with a plain reason", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  const dir = exportDirWithout([FILES.assembly]);
  writeGenerationManifest(dir, { generation: "mt-test-retract-2", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retracted granicus:970001: not in generation mt-test-retract-2/);
});

test("import: an older generation than the one imported is refused whole (it would retract newer records); exit 3", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  const later = exportDirWithout([]);
  writeGenerationManifest(later, { generation: "mt-test-later", now: new Date("2027-01-09T07:30:00Z"), overwrite: true });
  assert.equal(cli([`--db=${db}`, `--dir=${later}`]).status, 0);
  const before = digest(db, [...MACHINE, "sync_state"]);
  const older = exportDirWithout([FILES.senate]);
  writeGenerationManifest(older, { generation: "mt-test-older", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${older}`]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /older than the generation already imported/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

// ─── mass retraction guard (#177 review, round 3; contract with the exporter) ───
// A generation that is empty, or would remove more than 20% of the stored recordings or more than
// 5, is refused whole (exit 3, nothing deleted) unless its manifest says "allow_mass_retract": true.

const ALL = Object.values(FILES);
function storedFixtures() {
  const db = corpus(join(tmp, `c${++n}.db`));
  assert.equal(cli([`--db=${db}`, `--dir=${FIX}`]).status, 0);
  return db;
}

test("mass retraction: an empty generation is refused whole; nothing is deleted; exit 3", { skip }, () => {
  const db = storedFixtures();
  const before = digest(db, [...MACHINE, "sync_state"]);
  const dir = exportDirWithout(ALL);
  writeGenerationManifest(dir, { generation: "mt-test-empty", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /empty generation/);
  assert.match(r.stderr, /allow_mass_retract/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

test("mass retraction: a generation dropping 3 of 4 stored recordings is refused whole; exit 3", { skip }, () => {
  const db = storedFixtures();
  const before = digest(db, [...MACHINE, "sync_state"]);
  const dir = exportDirWithout(ALL.slice(0, 3));
  writeGenerationManifest(dir, { generation: "mt-test-drop3", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /would remove 3 of 4 stored recordings/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

test("mass retraction: with allow_mass_retract: true, 3 of 4 dropped and an empty generation are both imported", { skip }, () => {
  const db = storedFixtures();
  const dir = exportDirWithout(ALL.slice(0, 3));
  const m = writeGenerationManifest(dir, { generation: "mt-test-drop3-ok", now: new Date("2027-01-08T07:30:00Z"), overwrite: true, allowMassRetract: true });
  assert.equal(m.allow_mass_retract, true);
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retracted 3/);
  const empty = exportDirWithout(ALL);
  writeGenerationManifest(empty, { generation: "mt-test-empty-ok", now: new Date("2027-01-09T07:30:00Z"), overwrite: true, allowMassRetract: true });
  const e = cli([`--db=${db}`, `--dir=${empty}`]);
  assert.equal(e.status, 0, e.stdout + e.stderr);
  const d = new Database(db);
  try {
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcripts").get().n, 0);
  } finally {
    d.close();
  }
});

test("mass retraction: allow_mass_retract must be a boolean", () => {
  const dir = exportDir();
  const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  assert.deepEqual(verifyGeneration(dir).errors, []);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...m, allow_mass_retract: true }));
  assert.deepEqual(verifyGeneration(dir).errors, []);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...m, allow_mass_retract: "yes" }));
  assert.match(verifyGeneration(dir).errors.join(" "), /allow_mass_retract must be true or false/);
});

// ─── generation order (#177 review, round 3) ─────────────────────────────────

test("generation order: the same created_at with fewer files is refused (it would retract); exit 3", { skip }, () => {
  const db = storedFixtures();
  const before = digest(db, [...MACHINE, "sync_state"]);
  const dir = exportDirWithout([FILES.senate]);
  writeGenerationManifest(dir, { generation: "mt-test-same-time", now: new Date("2027-01-07T07:30:00Z"), overwrite: true, allowMassRetract: true });
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stderr, /not newer than the generation already imported/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

test("generation order: after an all-unchanged Jan 9 generation, a Jan 8 one is refused", { skip }, () => {
  const db = storedFixtures();
  const jan9 = exportDirWithout([]);
  writeGenerationManifest(jan9, { generation: "mt-test-jan9", now: new Date("2027-01-09T07:30:00Z"), overwrite: true });
  const r9 = cli([`--db=${db}`, `--dir=${jan9}`]);
  assert.equal(r9.status, 0, r9.stdout + r9.stderr);
  assert.match(r9.stdout, /imported 0, unchanged 4/);
  const d = new Database(db, { readonly: true });
  try {
    assert.equal(d.prepare("SELECT value FROM sync_state WHERE key = 'machine_transcripts_created_at'").get().value, "2027-01-09T02:30:00-05:00");
  } finally {
    d.close();
  }
  const jan8 = exportDirWithout([FILES.senate]);
  writeGenerationManifest(jan8, { generation: "mt-test-jan8", now: new Date("2027-01-08T07:30:00Z"), overwrite: true, allowMassRetract: true });
  const r8 = cli([`--db=${db}`, `--dir=${jan8}`]);
  assert.equal(r8.status, 3, r8.stdout + r8.stderr);
  assert.match(r8.stderr, /older than the generation already imported/);
});

// ─── migration from the branch's earlier table shape (#177 review, round 3) ───
// At 7ebe2e3 machine_transcript_segments had no text_index and the index was fts5(text).

const OLD_SHAPE = `
  DROP TABLE IF EXISTS machine_transcript_fts;
  ALTER TABLE machine_transcript_segments DROP COLUMN text_index;
  CREATE VIRTUAL TABLE machine_transcript_fts USING fts5(text, content='machine_transcript_segments', content_rowid='seg_id');
  INSERT INTO machine_transcript_fts(machine_transcript_fts) VALUES('rebuild');`;

test("migration: an empty database at the earlier table shape takes every file and its search works", { skip }, () => {
  const db = corpus(join(tmp, `c${++n}.db`));
  const d0 = new Database(db);
  ensureMachineTranscriptTables(d0);
  d0.exec(OLD_SHAPE);
  d0.close();
  const r = cli([`--db=${db}`, `--dir=${FIX}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /imported 4/);
  const d = new Database(db);
  try {
    assert.ok(d.prepare("SELECT COUNT(*) n FROM machine_transcript_fts WHERE machine_transcript_fts MATCH ?").get('"senate"').n > 0);
    d.prepare("INSERT INTO machine_transcript_fts(machine_transcript_fts) VALUES('integrity-check')").run();
  } finally {
    d.close();
  }
});

test("migration: a filled database at the earlier table shape gets text_index backfilled, the index rebuilt, and retraction works", { skip }, () => {
  const db = storedFixtures();
  const d0 = new Database(db);
  d0.prepare("UPDATE machine_transcript_segments SET text = text || ' and S10,571, by Senator Smith' WHERE source_id = 'yt:fixtureSen1' AND i = 0").run();
  d0.exec(OLD_SHAPE);
  d0.close();
  // An all-unchanged generation: the migration alone must fix the column and the index.
  const same = exportDirWithout([]);
  writeGenerationManifest(same, { generation: "mt-test-migrate", now: new Date("2027-01-08T07:30:00Z"), overwrite: true });
  const r = cli([`--db=${db}`, `--dir=${same}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const d = new Database(db);
  try {
    const cols = d.prepare("PRAGMA table_info(machine_transcript_segments)").all().map((c) => c.name);
    assert.ok(cols.includes("text_index"), cols.join());
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcript_segments WHERE text_index = ''").get().n, 0, "every row backfilled");
    assert.equal(d.prepare("SELECT COUNT(*) n FROM machine_transcript_fts WHERE machine_transcript_fts MATCH ?").get('"s10571"*').n, 1, "the rebuilt index holds normalized numbers");
    d.prepare("INSERT INTO machine_transcript_fts(machine_transcript_fts) VALUES('integrity-check')").run();
  } finally {
    d.close();
  }
  const drop = exportDirWithout([FILES.senate]);
  writeGenerationManifest(drop, { generation: "mt-test-migrate-drop", now: new Date("2027-01-09T07:30:00Z"), overwrite: true, allowMassRetract: true });
  const r2 = cli([`--db=${db}`, `--dir=${drop}`]);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /retracted 1/);
});

test("mass retraction: the importer's rule is the exporter's is_mass_retract", async () => {
  const { isMassRetract } = await import("../scripts/lib/machine-transcripts.js");
  assert.equal(isMassRetract(1, 4, 3), false, "one record dropping never needs the flag");
  assert.equal(isMassRetract(2, 4, 2), true, "2 of 4 is more than 20%");
  assert.equal(isMassRetract(2, 10, 8), false, "2 of 10 is 20%, not more");
  assert.equal(isMassRetract(3, 10, 7), true);
  assert.equal(isMassRetract(6, 100, 94), true, "more than 5");
  assert.equal(isMassRetract(5, 100, 95), false);
  assert.equal(isMassRetract(1, 1, 0), true, "every record dropping always needs it");
  assert.equal(isMassRetract(0, 0, 0), false, "nothing stored, nothing dropped");
});

// ─── #209: a corpus that missed a generation, and one with no saved date ──────

const without = (names, opts) => {
  const dir = exportDirWithout(names);
  writeGenerationManifest(dir, { overwrite: true, ...opts });
  return dir;
};
const sourceOf = (name) => load(name).source_id;

test("a corpus that missed a generation is not stuck: a drop the list puts in an earlier one is not counted again", { skip }, () => {
  const [a, b] = [FILES.senate, FILES.assembly];
  const opts = { generation: "mt-test-gen3", now: new Date("2027-01-09T07:30:00Z") };
  // Without the list: 2 of 4, refused, as before.
  const db = storedFixtures();
  assert.equal(cli([`--db=${db}`, `--dir=${without([a, b], opts)}`]).status, 3);
  // Both drops in this generation: the guard still counts them.
  const both = [{ source_id: sourceOf(a), generation: "mt-test-gen3" }, { source_id: sourceOf(b), generation: "mt-test-gen3" }];
  assert.equal(cli([`--db=${db}`, `--dir=${without([a, b], { ...opts, retracted: both })}`]).status, 3);
  // One in the generation this corpus missed, one now: each generation dropped one.
  const r = cli([`--db=${db}`, `--dir=${without([a, b], { ...opts, retracted: [{ ...both[0], generation: "mt-test-gen2" }, both[1]] })}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retracted 2/);
});

test("what a generation drops is measured against the one before it, though this corpus holds fewer", { skip }, () => {
  // 4 stored; a missed generation had more; this one drops 2 of the 10 it came from (20%, allowed) and keeps 8.
  const [a, b] = [FILES.senate, FILES.assembly];
  const opts = { generation: "mt-test-gen3", now: new Date("2027-01-09T07:30:00Z") };
  const both = [a, b].map((f) => ({ source_id: sourceOf(f), generation: "mt-test-gen3" }));
  const make = (from, list = both) => {
    const dir = without([a, b], { ...opts, retracted: list });
    const path = join(dir, "manifest.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), retracted_from: from }));
    return dir;
  };
  const db = storedFixtures();
  const before = digest(db, [...MACHINE, "sync_state"]);
  // 2 of 4 is a big drop, and the manifest cannot claim a bigger set than what it lists and dropped.
  assert.match(cli([`--db=${db}`, `--dir=${make(4)}`]).stderr, /drops 2 of the 4 recordings of the generation before it/);
  for (const bad of [10, 1, 0, "4", null, 4.5]) assert.match(cli([`--db=${db}`, `--dir=${make(bad)}`]).stderr, /retracted_from/, String(bad));
  assert.match(cli([`--db=${db}`, `--dir=${make(4, [{ ...both[0], generation: "mt-test-gen2" }])}`]).stderr, /retracted_from/, "nothing dropped now");
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
  // The missed generation added six recordings: 2 of 10 is fine, and this corpus gets the six and drops the two.
  const dir = without([a, b], opts);
  const raw = readFileSync(join(FIX, b), "utf8");
  for (let i = 1; i <= 6; i++) {
    const rec = JSON.parse(raw.replaceAll("970001", `97001${i}`));
    rec.sitting_id = rec.sitting_id.replace(/\d+$/, String(i + 1));
    writeFileSync(join(dir, exportFileName(rec.source_id)), `${JSON.stringify(rec, null, 2)}\n`);
  }
  writeGenerationManifest(dir, { overwrite: true, ...opts, retracted: both });
  const path = join(dir, "manifest.json");
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), retracted_from: 10 }));
  const r = cli([`--db=${db}`, `--dir=${dir}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /imported 6, unchanged 2, retracted 2, rejected 0/);
});

test("the retracted list never opens the door to an empty generation, or to drops it does not name", { skip }, () => {
  const db = storedFixtures();
  const before = digest(db, [...MACHINE, "sync_state"]);
  const all = ALL.map((f) => ({ source_id: sourceOf(f), generation: "mt-test-gen2" }));
  const opts = { generation: "mt-test-gen3", now: new Date("2027-01-09T07:30:00Z") };
  assert.equal(cli([`--db=${db}`, `--dir=${without(ALL, { ...opts, retracted: all })}`]).status, 3);
  const r = cli([`--db=${db}`, `--dir=${without(ALL.slice(0, 3), { ...opts, retracted: all.slice(0, 1) })}`]);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /would remove 2 of 4 stored recordings \(besides 1 the manifest accounts for\)/);
  assert.equal(digest(db, [...MACHINE, "sync_state"]), before);
});

test("the retracted list is checked: its shape, no repeats, nothing the manifest also lists", () => {
  const ok = { source_id: "yt:aaaaaaaaaaa", generation: "mt-test-gen2" };
  const check = (retracted) => {
    const dir = exportDir();
    const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...m, retracted }));
    return verifyGeneration(dir).errors.join(" ");
  };
  assert.equal(check([ok]), "");
  assert.match(check("all"), /is not a list/);
  assert.match(check([{ source_id: "yt:a", generation: "x" }]), /not a source_id/);
  assert.match(check([{ ...ok, reason: "x" }]), /not a source_id/);
  assert.match(check([ok, ok]), /twice/);
  assert.match(check([{ ...ok, generation: null }]), /not a source_id/, "null is not the generation named 'null'");
  assert.match(check([{ ...ok, source_id: ["yt:aaaaaaaaaaa"] }]), /not a source_id/);
  assert.match(check([{ ...ok, source_id: sourceOf(FILES.senate) }]), /also lists/);
});

test("stored recordings with no saved date: an older generation is refused, a newer one is imported", { skip }, () => {
  const db = storedFixtures();
  const d = new Database(db);
  d.exec("DELETE FROM sync_state WHERE key = 'machine_transcripts_created_at'");
  d.exec("UPDATE machine_transcripts SET generation = 'mt-2027-01-08-aaaaaaa'");
  d.close();
  const before = digest(db, MACHINE);
  for (const [day, names] of [["2027-01-07", []], ["2026-12-01", [FILES.senate]], ["2027-01-08", [FILES.senate]]]) {
    const r = cli([`--db=${db}`, `--dir=${without(names, { generation: `mt-${day}-bbbbbbb`, now: new Date(`${day}T12:00:00Z`) })}`]);
    assert.equal(r.status, 3, `${day}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /not newer than the recordings already stored/);
  }
  assert.equal(digest(db, MACHINE), before);
  const r = cli([`--db=${db}`, `--dir=${without([FILES.senate], { generation: "mt-2027-01-09-bbbbbbb", now: new Date("2027-01-09T12:00:00Z") })}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /retracted 1/);
});
