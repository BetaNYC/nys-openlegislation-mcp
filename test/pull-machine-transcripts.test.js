// scripts/pull-machine-transcripts.sh (#192): the nightly corpus build's way to get machine
// transcripts. Offline: every generation is made here and read with --from-dir.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const tmp = mkdtempSync(join(tmpdir(), "nys-pull-mt-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const lib = await import("../scripts/lib/machine-transcripts.js");
const { dataKey } = await import("../scripts/lib/session-clock.js");

/** A release folder (tarball and its .sha256) holding one generation with these videos. */
function release(name, generation, ids, day) {
  const out = join(tmp, name);
  const gen = join(out, generation);
  mkdirSync(gen, { recursive: true });
  for (const id of ids) {
    const source_id = `yt:${id}`;
    const title = "Senate Session - 02/01/2027";
    const segments = [{ i: 0, start_s: 0, end_s: 5, text: "Senate Print 6953 is before the house.", speaker: { label: null, name_guess: null, name_source: null, confidence: null } }];
    writeFileSync(join(gen, lib.exportFileName(source_id)), JSON.stringify({
      format: 1, kind_of_text: "machine transcript", label: "machine", source_id, sitting_id: "senate:2027-02-01:floor:regular:1",
      data_key: dataKey({ event_date: "2027-02-01", chamber: "senate", kind: "floor", session_type: "regular", source_id, title }),
      media: { url: `https://www.youtube.com/watch?v=${id}`, duration_s: 60, title, published_at: null, sha256_audio: null },
      asr: { engine: "test engine", engine_version: null, pipeline_commit: null, made_at: "2027-02-02T02:00:00-05:00", language: "en", chunked: false },
      segments, checks: { segments: 1, chars: segments[0].text.length, content_sha256: lib.contentSha256(segments) },
    }));
  }
  lib.writeGenerationManifest(gen, { generation, now: new Date(`${day}T08:00:00Z`) });
  const tar = join(out, "machine-transcripts.tar.gz");
  execFileSync("tar", ["-czf", tar, "-C", out, generation]);
  writeFileSync(`${tar}.sha256`, `${createHash("sha256").update(readFileSync(tar)).digest("hex")}  machine-transcripts.tar.gz\n`);
  return out;
}
const corpus = (name) => {
  const p = join(tmp, name);
  const db = new Database(p);
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  db.close();
  return p;
};
const run = (...args) => spawnSync("bash", [join(ROOT, "scripts", "pull-machine-transcripts.sh"), ...args], { encoding: "utf8" });
const count = (p) => {
  const db = new Database(p, { readonly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'machine_transcripts'").get() ? db.prepare("SELECT COUNT(*) n FROM machine_transcripts").get().n : 0;
  } finally {
    db.close();
  }
};

test("a generation is imported, and the same one again changes nothing", { skip }, () => {
  const dir = release("one", "mt-2027-02-02-aaaaaaa", ["mtPull00001"], "2027-02-02");
  const db = corpus("one.db");
  const first = run("--db", db, "--from-dir", dir);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(count(db), 1);
  const again = run("--db", db, "--from-dir", dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /imported 0, unchanged 1/);
});

test("a damaged file, and an older generation, write nothing (exit 3)", { skip }, () => {
  const db = corpus("two.db");
  const good = release("new", "mt-2027-02-05-bbbbbbb", ["mtPull00001", "mtPull00002"], "2027-02-05");
  assert.equal(run("--db", db, "--from-dir", good).status, 0);
  const old = release("old", "mt-2027-02-03-ccccccc", ["mtPull00001"], "2027-02-03");
  assert.equal(run("--db", db, "--from-dir", old).status, 3);
  const bad = release("bad", "mt-2027-02-06-ddddddd", ["mtPull00001"], "2027-02-06");
  writeFileSync(join(bad, "machine-transcripts.tar.gz"), "not the file");
  const r = run("--db", db, "--from-dir", bad);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /nothing was written/);
  assert.equal(count(db), 2, "the transcripts already there stay");
});

// Linux only: Mac tar never shows the twins, so there the test would prove nothing.
const skipOnMac = skip || (process.platform === "darwin" ? "Mac tar hides ._ files" : false);
test("hidden ._ twins from a Mac's tar are left out", { skip: skipOnMac }, () => {
  const generation = "mt-2027-02-07-eeeeeee";
  const dir = release("mac", generation, ["mtPull00001"], "2027-02-07");
  writeFileSync(join(dir, `._${generation}`), "x");
  writeFileSync(join(dir, generation, "._manifest.json"), "x");
  const tar = join(dir, "machine-transcripts.tar.gz");
  execFileSync("tar", ["-czf", tar, "-C", dir, `._${generation}`, generation]);
  writeFileSync(`${tar}.sha256`, `${createHash("sha256").update(readFileSync(tar)).digest("hex")}  machine-transcripts.tar.gz\n`);
  const db = corpus("mac.db");
  const r = run("--db", db, "--from-dir", dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(count(db), 1);
});

test("no database, or none named, is a usage error (exit 2)", () => {
  assert.equal(run("--from-dir", tmp).status, 2);
  assert.equal(run("--db", join(tmp, "missing.db"), "--from-dir", tmp).status, 2);
});

test("the nightly build loads machine transcripts before it builds the release, and never fails on them", () => {
  const wf = readFileSync(join(ROOT, ".github", "workflows", "corpus-build.yml"), "utf8");
  const at = wf.indexOf("scripts/pull-machine-transcripts.sh --db");
  assert.ok(at > wf.indexOf("node scripts/sync.js") && at < wf.indexOf("node scripts/build-release.js"));
  const step = wf.slice(at, wf.indexOf("- name:", at));
  assert.match(step, /\|\| rc=\$\?/);
  assert.doesNotMatch(step, /^\s*(?:\S+\) )?exit /m);
});
