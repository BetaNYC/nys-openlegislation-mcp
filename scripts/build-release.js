#!/usr/bin/env node
/**
 * scripts/build-release.js
 *
 * Turn a corpus into the files of a `corpus-*` data release (#89):
 *
 *   1. VACUUM INTO a clean copy (the source is opened read-only and never changed).
 *   2. On the copy: journal_mode=DELETE (hosts open it read-only, with no -wal beside it),
 *      write build_id and build_created_at into sync_state, PRAGMA integrity_check.
 *   3. Compress with zstd -19 --long=27. Read it back with `zstd -d --long=27`.
 *   4. Write manifest.json (the contract is at the top of scripts/lib/corpus-release.js).
 *
 * Usage:
 *   node scripts/build-release.js <corpus.db> <outdir> [--commit=<sha>] [--level=19] [--taken=<tags.json>]
 *
 *   --taken=<file>   JSON list of tags that already exist (plain names, or GitHub release or
 *                    tag-ref objects). When the plain build id is taken, "-2", "-3"... is added
 *                    (#148). The corpus workflow passes every corpus-* release and git tag.
 *   --commit=<sha>   Commit the build came from (default: $GITHUB_SHA, else `git rev-parse HEAD`)
 *   --level=N        zstd level (default 19; tests use a low level to stay quick)
 *   --now=<ISO>      Build time (tests only; default: now)
 *
 * Writes <outdir>/corpus-<build_id>.db, <outdir>/corpus-<build_id>.db.zst and
 * <outdir>/manifest.json. Needs better-sqlite3 and the zstd command. Exit 0 on success,
 * 1 on any failure (a failed integrity check included), 2 on a usage error.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { makeBuildId, tagNames, readSyncState, rowCounts, sessionDaysOf, sha256File, validateManifest, MANIFEST_FORMAT, ZSTD_LONG } from "./lib/corpus-release.js";
import { nyStamp, nyWallTime } from "./lib/ny-time.js";

const fail = (msg, code = 1) => {
  console.error(`build-release: ${msg}`);
  process.exit(code);
};

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const [src, outdir] = args.filter((a) => !a.startsWith("--"));
if (!src || !outdir) fail("usage: node scripts/build-release.js <corpus.db> <outdir> [--commit=<sha>] [--level=19]", 2);
if (!existsSync(src)) fail(`no corpus at ${src}`, 2);

const level = Number.parseInt(flag("level") ?? "19", 10);
if (!Number.isInteger(level) || level < 1 || level > 19) fail("--level must be 1 to 19", 2);

const now = flag("now") ? new Date(flag("now")) : new Date();
if (Number.isNaN(now.getTime())) fail("--now is not a date", 2);

let commit = flag("commit") ?? process.env.GITHUB_SHA;
if (!commit) {
  const git = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  commit = git.status === 0 ? git.stdout.trim() : "";
}
if (!/^[0-9a-f]{40}$/.test(commit ?? "")) fail("need the full 40-character commit (--commit=<sha>)", 2);

if (spawnSync("zstd", ["--version"], { stdio: "ignore" }).status !== 0) {
  fail("the zstd command is not installed (macOS: brew install zstd; Debian/Ubuntu: apt install zstd)");
}

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  fail("better-sqlite3 is not installed or failed to build: npm install better-sqlite3");
}

let taken = [];
if (flag("taken")) {
  try {
    taken = tagNames(JSON.parse(readFileSync(flag("taken"), "utf8")));
  } catch (err) {
    fail(`--taken: cannot read ${flag("taken")} as a JSON list (${err.message})`, 2);
  }
}

const buildId = makeBuildId(nyWallTime(now).slice(0, 10), commit, taken);
if (taken.length) console.log(`build-release: build id ${buildId} (${taken.length} existing tags checked)`);
const createdAt = nyStamp(now);
const rawName = `${buildId}.db`;
const zstName = `${rawName}.zst`;
mkdirSync(outdir, { recursive: true });
const rawPath = join(outdir, rawName);
const zstPath = join(outdir, zstName);
const manifestPath = join(outdir, "manifest.json");
for (const p of [rawPath, zstPath, manifestPath]) if (existsSync(p)) fail(`${p} already exists; use an empty folder`);
const tmpPath = join(outdir, `.${rawName}.tmp`);
if (existsSync(tmpPath)) fail(`${tmpPath} is left from an earlier run; move it away first`);

// 1. A clean copy. VACUUM INTO reads a consistent snapshot, WAL included, and leaves the source alone.
console.log(`build-release: copying ${resolve(src)} (VACUUM INTO)`);
{
  const source = new Database(src, { readonly: true, fileMustExist: true });
  try {
    source.prepare("VACUUM INTO ?").run(tmpPath);
  } finally {
    source.close();
  }
}

// 2. Mode, build id, integrity, and what the manifest reports.
let syncState, counts, sessionDays;
{
  const copy = new Database(tmpPath);
  try {
    const mode = copy.pragma("journal_mode = DELETE", { simple: true });
    if (String(mode).toLowerCase() !== "delete") throw new Error(`journal_mode is ${mode}, not delete`);
    copy.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
    const set = copy.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    copy.transaction(() => {
      set.run("build_id", buildId);
      set.run("build_created_at", createdAt);
    })();
    const integrity = copy.pragma("integrity_check").map((r) => r.integrity_check);
    if (!(integrity.length === 1 && integrity[0] === "ok")) throw new Error(`integrity_check failed: ${integrity.slice(0, 5).join("; ")}`);
    syncState = readSyncState(copy);
    counts = rowCounts(copy);
    sessionDays = sessionDaysOf(copy);
  } catch (err) {
    copy.close();
    fail(`${err.message} (the unfinished copy is ${tmpPath})`);
  }
  copy.close();
}
renameSync(tmpPath, rawPath);

// 3. Compress. -T0 uses every core; --long=27 finds repeats up to 128 MiB apart.
console.log(`build-release: compressing with zstd -${level} --long=${ZSTD_LONG}`);
const z = spawnSync("zstd", [`-${level}`, `--long=${ZSTD_LONG}`, "-T0", "-q", "-o", zstPath, rawPath], { stdio: ["ignore", "inherit", "inherit"] });
if (z.status !== 0) fail(`zstd exited ${z.status}`);

// 4. The manifest.
const manifest = {
  format: MANIFEST_FORMAT,
  build_id: buildId,
  created_at: createdAt,
  source_commit: commit,
  schema_version: syncState.schema_version ?? null,
  sync_state: syncState,
  row_counts: counts,
  session_days: sessionDays,
  files: {
    compressed: { name: zstName, sha256: await sha256File(zstPath), bytes: statSync(zstPath).size },
    raw: { name: rawName, sha256: await sha256File(rawPath), bytes: statSync(rawPath).size },
  },
  compression: { tool: "zstd", level, long: ZSTD_LONG, decompress: `zstd -d --long=${ZSTD_LONG}` },
};
const problems = validateManifest(manifest);
if (problems.length) fail(`the manifest breaks its own contract: ${problems.join("; ")}`);
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
console.log(`build-release: ${buildId}`);
console.log(`  raw        ${rawName}  ${mb(manifest.files.raw.bytes)}`);
console.log(`  compressed ${zstName}  ${mb(manifest.files.compressed.bytes)}`);
console.log(`  tables     ${Object.entries(counts).map(([t, n]) => `${t}=${n}`).join(" ")}`);
