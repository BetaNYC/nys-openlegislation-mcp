// build-release.js and verify-release.js (#89): a corpus becomes a release whose manifest keeps
// the contract other scripts read, whose checksums are right, and which verify-release refuses
// once a file is changed or a table shrinks. Offline: a tiny corpus in a temporary folder.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMIT, Database, buildRelease, makeCorpus, skipReason, verifyRelease } from "./helpers/corpus-release.js";
import { MANIFEST_KEYS } from "../scripts/lib/corpus-release.js";

const tmp = mkdtempSync(join(tmpdir(), "nys-build-release-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

test("the manifest has every contract key, the right checksums, and the corpus carries its build id", { skip: skipReason }, () => {
  const src = makeCorpus(join(tmp, "a", "corpus.db"), { wal: true, syncState: { schema_version: "3", fresh_at_bills: "2026-12-13T03:00:00-05:00" } });
  const out = join(tmp, "a", "out");
  const r = buildRelease(src, out);
  assert.equal(r.status, 0, r.stderr);

  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  for (const k of MANIFEST_KEYS) assert.ok(k in m, `manifest key ${k}`);
  assert.equal(m.format, 1);
  // 08:41 UTC on December 13 is 03:41 in New York: the date is New York's, the commit is ours.
  assert.equal(m.build_id, "corpus-2026-12-13-abcdef0");
  assert.equal(m.created_at, "2026-12-13T03:41:00-05:00");
  assert.equal(m.source_commit, COMMIT);
  assert.equal(m.schema_version, "3");
  assert.equal(m.sync_state.build_id, m.build_id);
  assert.equal(m.sync_state.build_created_at, m.created_at);
  assert.equal(m.sync_state.fresh_at_bills, "2026-12-13T03:00:00-05:00");
  // Ordinary tables only: the FTS table and its internal tables are not counted.
  assert.deepEqual(m.row_counts, { bills: 150, members: 5, sync_state: 5 });

  const zst = join(out, m.files.compressed.name);
  const raw = join(out, m.files.raw.name);
  assert.equal(m.files.compressed.name, "corpus-2026-12-13-abcdef0.db.zst");
  assert.equal(m.files.raw.name, "corpus-2026-12-13-abcdef0.db");
  assert.equal(sha(zst), m.files.compressed.sha256);
  assert.equal(sha(raw), m.files.raw.sha256);
  assert.equal(readFileSync(zst).length, m.files.compressed.bytes);
  assert.equal(readFileSync(raw).length, m.files.raw.bytes);

  // The copy is in rollback-journal mode, carries the build id, and the source is unchanged.
  const db = new Database(raw, { readonly: true });
  assert.equal(db.pragma("journal_mode", { simple: true }), "delete");
  assert.equal(db.prepare("SELECT value FROM sync_state WHERE key = 'build_id'").get().value, m.build_id);
  db.close();
  const s = new Database(src, { readonly: true });
  assert.equal(s.prepare("SELECT value FROM sync_state WHERE key = 'build_id'").get(), undefined, "the source corpus is never written");
  s.close();

  const v = verifyRelease(`--dir=${out}`, "--require-raw");
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /quick_check ok/);
});

test("verify-release refuses a tampered compressed file, a tampered corpus, and a broken manifest", { skip: skipReason }, () => {
  const src = makeCorpus(join(tmp, "b", "corpus.db"));
  const out = join(tmp, "b", "out");
  assert.equal(buildRelease(src, out).status, 0);
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));

  const zstBad = join(tmp, "b", "zst-bad");
  cpSync(out, zstBad, { recursive: true });
  const z = join(zstBad, m.files.compressed.name);
  const bytes = readFileSync(z);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(z, bytes);
  let v = verifyRelease(`--dir=${zstBad}`);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /compressed file .* has SHA-256/);

  const rawBad = join(tmp, "b", "raw-bad");
  cpSync(out, rawBad, { recursive: true });
  const db = new Database(join(rawBad, m.files.raw.name));
  db.prepare("INSERT INTO members VALUES (999, 'SNEAKY')").run();
  db.close();
  v = verifyRelease(`--dir=${rawBad}`);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /raw file .* (has SHA-256|is \d+ bytes)/);

  const noRaw = join(tmp, "b", "no-raw");
  cpSync(out, noRaw, { recursive: true });
  rmSync(join(noRaw, m.files.raw.name));
  assert.equal(verifyRelease(`--dir=${noRaw}`).status, 0, "the raw file is optional unless asked for");
  assert.equal(verifyRelease(`--dir=${noRaw}`, "--require-raw").status, 1);

  const broken = join(tmp, "b", "broken");
  cpSync(out, broken, { recursive: true });
  const bm = { ...m };
  delete bm.row_counts;
  bm.build_id = "corpus-latest";
  writeFileSync(join(broken, "manifest.json"), JSON.stringify(bm));
  v = verifyRelease(`--dir=${broken}`);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /missing key "row_counts"/);
  assert.match(v.stderr, /build_id "corpus-latest"/);

  assert.equal(verifyRelease().status, 2, "no --dir is a usage error");
});

test("row floors: a shrinking table fails, a table four times bigger fails, --allow-size-change lets both through", { skip: skipReason }, () => {
  const prevSrc = makeCorpus(join(tmp, "c", "prev.db"), { bills: 150 });
  const prevOut = join(tmp, "c", "prev");
  assert.equal(buildRelease(prevSrc, prevOut, { now: "2026-12-12T08:41:00Z" }).status, 0);
  const previous = join(prevOut, "manifest.json");

  const grownSrc = makeCorpus(join(tmp, "c", "grown.db"), { bills: 160, members: 6 });
  const grownOut = join(tmp, "c", "grown");
  assert.equal(buildRelease(grownSrc, grownOut).status, 0);
  let v = verifyRelease(`--dir=${grownOut}`, `--previous=${previous}`);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /row floors ok against corpus-2026-12-12-abcdef0/);

  const shrunkSrc = makeCorpus(join(tmp, "c", "shrunk.db"), { bills: 140 });
  const shrunkOut = join(tmp, "c", "shrunk");
  assert.equal(buildRelease(shrunkSrc, shrunkOut).status, 0);
  v = verifyRelease(`--dir=${shrunkOut}`, `--previous=${previous}`);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /row floor: table bills shrank from 150 to 140 rows/);
  v = verifyRelease(`--dir=${shrunkOut}`, `--previous=${previous}`, "--allow-size-change");
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /allowed by --allow-size-change: table bills shrank/);

  const hugeSrc = makeCorpus(join(tmp, "c", "huge.db"), { bills: 601 });
  const hugeOut = join(tmp, "c", "huge");
  assert.equal(buildRelease(hugeSrc, hugeOut).status, 0);
  v = verifyRelease(`--dir=${hugeOut}`, `--previous=${previous}`);
  assert.equal(v.status, 1);
  assert.match(v.stderr, /table bills grew from 150 to 601 rows, more than 4 times/);
});

test("build-release refuses a missing commit, a non-empty output folder, and a corrupt corpus", { skip: skipReason }, () => {
  const src = makeCorpus(join(tmp, "d", "corpus.db"));
  const out = join(tmp, "d", "out");
  assert.equal(buildRelease(src, out, { commit: "nope" }).status, 2);
  assert.equal(buildRelease(src, out).status, 0);
  const again = buildRelease(src, out);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);

  const junk = join(tmp, "d", "junk.db");
  writeFileSync(junk, "this is not a database");
  const r = buildRelease(junk, join(tmp, "d", "junk-out"));
  assert.notEqual(r.status, 0);
  assert.ok(!existsSync(join(tmp, "d", "junk-out", "manifest.json")), "no manifest for a corpus that failed");
});

test("build-release --taken: a second build of the same day and commit gets -2, and the corpus carries it (#148)", { skip: skipReason }, () => {
  const src = makeCorpus(join(tmp, "taken", "corpus.db"));
  const takenFile = join(tmp, "taken", "taken.json");
  writeFileSync(takenFile, JSON.stringify(["corpus-2026-12-13-abcdef0", "corpus-2026-12-12-abcdef0"]));
  const out = join(tmp, "taken", "out");
  const r = buildRelease(src, out, { extra: [`--taken=${takenFile}`] });
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  assert.equal(m.build_id, "corpus-2026-12-13-abcdef0-2");
  assert.equal(m.files.compressed.name, "corpus-2026-12-13-abcdef0-2.db.zst");
  const db = new Database(join(out, m.files.raw.name), { readonly: true });
  assert.equal(db.prepare("SELECT value FROM sync_state WHERE key = 'build_id'").get().value, m.build_id);
  db.close();
  assert.equal(verifyRelease(`--dir=${out}`, "--require-raw").status, 0);

  // An empty list keeps the plain id; a file that is not JSON is a usage error.
  writeFileSync(takenFile, "[]");
  const plain = buildRelease(src, join(tmp, "taken", "out2"), { extra: [`--taken=${takenFile}`] });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(readFileSync(join(tmp, "taken", "out2", "manifest.json"), "utf8")).build_id, "corpus-2026-12-13-abcdef0");
  writeFileSync(takenFile, "not json");
  const bad = buildRelease(src, join(tmp, "taken", "out3"), { extra: [`--taken=${takenFile}`] });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--taken/);
});
