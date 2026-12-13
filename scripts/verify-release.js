#!/usr/bin/env node
/**
 * scripts/verify-release.js
 *
 * Check the files of a `corpus-*` data release before it is published (#89) or used (#90).
 *
 * Usage:
 *   node scripts/verify-release.js --dir=<folder> [--previous=<manifest.json>] [--allow-size-change]
 *                                  [--max-growth=4] [--require-raw]
 *
 * Checks, in order:
 *   1. <folder>/manifest.json keeps the manifest contract (scripts/lib/corpus-release.js).
 *   2. The compressed file is there, with the manifest's size and SHA-256.
 *   3. The raw corpus, when it is in the folder (always with --require-raw): its size and
 *      SHA-256, PRAGMA quick_check, its sync_state.build_id is the manifest's, and its row
 *      counts are the manifest's.
 *   4. With --previous: row-count floors against the last release's manifest. No table may
 *      shrink or disappear, and none with 100 rows or more may grow past --max-growth times
 *      (default 4). --allow-size-change reports these instead of failing.
 *
 * Exit codes: 0 every check passed; 1 a check failed; 2 usage error or a missing file it was
 * told to read.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { compareRowCounts, readSyncState, rowCounts, sha256File, sqliteCheck, validateManifest } from "./lib/corpus-release.js";

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const has = (name) => args.includes(`--${name}`);

const usage = (msg) => {
  console.error(`verify-release: ${msg}`);
  console.error("usage: node scripts/verify-release.js --dir=<folder> [--previous=<manifest.json>] [--allow-size-change] [--max-growth=4] [--require-raw]");
  process.exit(2);
};

const dir = flag("dir");
if (!dir) usage("--dir is required");
const manifestPath = join(dir, "manifest.json");
if (!existsSync(manifestPath)) usage(`no manifest.json in ${dir}`);
const previousPath = flag("previous");
if (previousPath && !existsSync(previousPath)) usage(`no previous manifest at ${previousPath}`);
const maxGrowth = Number(flag("max-growth") ?? "4");
if (!(maxGrowth > 1)) usage("--max-growth must be a number above 1");

const errors = [];
const say = (line) => console.log(`verify-release: ${line}`);

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (err) {
  console.error(`verify-release: FAIL manifest.json does not parse: ${err.message}`);
  process.exit(1);
}

const contract = validateManifest(manifest);
for (const p of contract) errors.push(`manifest: ${p}`);

async function checkFile(which) {
  const f = manifest.files?.[which];
  if (!f?.name) return false;
  const p = join(dir, f.name);
  if (!existsSync(p)) {
    if (which === "compressed" || has("require-raw")) errors.push(`${which} file ${f.name} is not in ${dir}`);
    return false;
  }
  const bytes = statSync(p).size;
  if (bytes !== f.bytes) errors.push(`${which} file ${f.name} is ${bytes} bytes, the manifest says ${f.bytes}`);
  const sha = await sha256File(p);
  if (sha !== f.sha256) errors.push(`${which} file ${f.name} has SHA-256 ${sha}, the manifest says ${f.sha256}`);
  else say(`${which} ${f.name} matches its SHA-256`);
  return true;
}

if (!contract.length) {
  await checkFile("compressed");
  if (await checkFile("raw")) {
    const p = join(dir, manifest.files.raw.name);
    const problems = await sqliteCheck(p, "quick_check");
    if (problems.length) errors.push(`quick_check: ${problems.slice(0, 5).join("; ")}`);
    else say("quick_check ok");
    const { default: Database } = await import("better-sqlite3");
    const db = new Database(p, { readonly: true, fileMustExist: true });
    try {
      const state = readSyncState(db);
      if (state.build_id !== manifest.build_id) errors.push(`the corpus says build_id ${state.build_id ?? "(none)"}, the manifest says ${manifest.build_id}`);
      const counts = rowCounts(db);
      if (JSON.stringify(counts) !== JSON.stringify(manifest.row_counts)) errors.push("the corpus's row counts are not the manifest's");
    } finally {
      db.close();
    }
  }
}

if (previousPath && manifest.row_counts) {
  let previous;
  try {
    previous = JSON.parse(readFileSync(previousPath, "utf8"));
  } catch (err) {
    usage(`the previous manifest does not parse: ${err.message}`);
  }
  const { errors: floor, notes } = compareRowCounts(previous.row_counts, manifest.row_counts, { allowSizeChange: has("allow-size-change"), maxGrowth });
  for (const n of notes) say(`note: ${n}`);
  for (const f of floor) errors.push(`row floor: ${f}`);
  if (!floor.length) say(`row floors ok against ${previous.build_id ?? previousPath}`);
}

if (errors.length) {
  for (const e of errors) console.error(`verify-release: FAIL ${e}`);
  process.exit(1);
}
say(`${manifest.build_id} passed`);
