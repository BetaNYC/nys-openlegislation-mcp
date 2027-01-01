// Machine transcripts in the public corpus release (#199): the tables are created empty by every
// corpus build, ship in the release whether or not anything was imported, and the row-count floors
// tolerate zero rows before the first import, re-transcribed recordings and the first months'
// growth. No network: a tiny corpus in a temporary folder.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, ROOT, buildRelease, makeCorpus, skipReason, verifyRelease } from "./helpers/corpus-release.js";
import { compareRowCounts } from "../scripts/lib/corpus-release.js";
import { isMassRetract } from "../scripts/lib/machine-transcripts.js";
import { ensureMachineTranscriptTables, MACHINE_TABLES } from "../scripts/lib/machine-transcripts.js";

const tmp = mkdtempSync(join(tmpdir(), "nys-mt-release-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const FIX = join(ROOT, "test", "fixtures", "machine-transcripts");
const importInto = (db) => spawnSync(process.execPath, [join(ROOT, "scripts", "import-machine-transcripts.js"), `--db=${db}`, `--dir=${FIX}`, "--now=2026-12-13T08:00:00Z"], { encoding: "utf8" });

test("fetch-data.js and sync.js create the machine-transcript tables (empty until an import)", () => {
  for (const f of ["fetch-data.js", "sync.js"]) {
    assert.match(readFileSync(join(ROOT, "scripts", f), "utf8"), /ensureMachineTranscriptTables\(db\)/, f);
  }
});

test("a release built before any import ships the four tables with zero rows, and verifies", { skip: skipReason }, () => {
  const src = makeCorpus(join(tmp, "empty", "corpus.db"), { syncState: { schema_version: "4" } });
  const db = new Database(src);
  ensureMachineTranscriptTables(db);
  db.close();
  const out = join(tmp, "empty", "out");
  const r = buildRelease(src, out);
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  for (const t of MACHINE_TABLES) assert.equal(m.row_counts[t], 0, t);
  assert.ok(!("machine_transcript_fts" in m.row_counts), "the FTS index is not counted");
  assert.equal(verifyRelease(`--dir=${out}`, "--require-raw").status, 0);
});

test("a release after the import carries the rows, its search index works in the release copy, and verifies against the empty one", { skip: skipReason }, () => {
  const emptyOut = join(tmp, "empty", "out");
  const src = makeCorpus(join(tmp, "full", "corpus.db"), { syncState: { schema_version: "4" } });
  const r0 = importInto(src);
  assert.equal(r0.status, 0, r0.stdout + r0.stderr);
  const out = join(tmp, "full", "out");
  const r = buildRelease(src, out, { now: "2026-12-14T08:41:00Z" });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  assert.equal(m.row_counts.machine_transcripts, 4);
  assert.equal(m.row_counts.video_sittings, 3);
  assert.equal(m.sync_state.machine_transcripts_count, "4");
  const v = verifyRelease(`--dir=${out}`, "--require-raw", `--previous=${join(emptyOut, "manifest.json")}`);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  // VACUUM INTO keeps seg_id (an INTEGER PRIMARY KEY), so the external-content index still lines up.
  const copy = new Database(join(out, m.files.raw.name), { readonly: true });
  try {
    const hit = copy.prepare("SELECT s.source_id FROM machine_transcript_fts f JOIN machine_transcript_segments s ON s.seg_id = f.rowid WHERE machine_transcript_fts MATCH ?").all('"Senate Bill 11"');
    assert.ok(hit.some((h) => h.source_id === "yt:fixtureSen1"));
    // Nothing personal or machine-specific in any machine-transcript field of the public release.
    for (const t of [...MACHINE_TABLES, "sync_state"]) {
      assert.doesNotMatch(JSON.stringify(copy.prepare(`SELECT * FROM ${t}`).all()), /\/Users\/|\/home\/|\/Volumes\/|@[A-Za-z0-9-]+\.[A-Za-z]{2,}|clip_dir/, t);
    }
  } finally {
    copy.close();
  }
});

test("row floors: machine-transcript tables may grow fast; a re-transcribed recording may have fewer segments; recordings may not vanish", () => {
  const prev = { machine_transcripts: 120, video_recordings: 120, video_sittings: 110, machine_transcript_segments: 60_000 };
  assert.deepEqual(compareRowCounts(prev, { machine_transcripts: 900, video_recordings: 900, video_sittings: 800, machine_transcript_segments: 450_000 }).errors, [], "growth by design");
  const fewer = compareRowCounts(prev, { ...prev, machine_transcript_segments: 59_000 });
  assert.deepEqual(fewer.errors, [], "segment counts follow re-transcription");
  assert.ok(fewer.notes.some((n) => /machine_transcript_segments/.test(n)), "and the drop is noted");
  // #192: a retraction the import allows must not fail the build; one it refuses must.
  for (const table of ["machine_transcripts", "video_recordings", "video_sittings"]) {
    for (const [before, after] of [[120, 119], [120, 115], [120, 114], [10, 8], [10, 7], [2, 1], [1, 0], [120, 0]]) {
      const { errors } = compareRowCounts({ [table]: before }, { [table]: after });
      assert.equal(errors.length > 0, isMassRetract(before - after, before, after), `${table} ${before} to ${after}`);
    }
  }
  assert.equal(compareRowCounts({ bills: 0 }, { bills: 0, machine_transcripts: 0 }).errors.length, 0, "a new empty table is fine");
});
