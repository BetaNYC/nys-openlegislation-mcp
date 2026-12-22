#!/usr/bin/env node
/**
 * scripts/import-machine-transcripts.js
 *
 * Import a folder of machine-transcript exports (format 1, #199) into an explicit corpus database.
 * A machine transcript is made by speech recognition from a video; it is never the official
 * record, and every row it makes says so. Official transcript tables are never touched.
 *
 *   node scripts/import-machine-transcripts.js --db=<corpus.db> --dir=<export folder> [--now=<ISO>]
 *   node scripts/import-machine-transcripts.js manifest --dir=<export folder> --generation=<id> [--now=<ISO>]
 *
 * Import:
 *   --db    the corpus to write. Required, and it must already exist: there is no default, and
 *           NYS_CORPUS_DB is ignored, so an import never lands in the copy a server is reading
 *           by accident. Run it before build-release.js.
 *   --dir   a folder of <source>.machine-transcript.json files and their manifest.json (how the
 *           folder is filled is the transport's business: docs/machine-transcripts-transport.md).
 *   --now   the import time (tests and the rehearsal only; default: now).
 *
 *   1. manifest.json must list exactly the folder's export files, each with its SHA-256, size and
 *      segment count. Anything else refuses the whole generation: nothing is written (exit 3).
 *   2. Each file is checked (scripts/lib/machine-transcripts.js validateExport: the schema, the
 *      shared session clock's data key, segment order and overlap, the checks, the "machine"
 *      label, nothing personal). A bad file is rejected whole and reported; the others go on.
 *   3. Upsert by source_id. A file whose content is unchanged is a no-op; a repeat import writes
 *      nothing at all.
 *   4. A generation is cumulative: a recording stored earlier and not listed now was retracted
 *      and is removed (reported with the exporter's reason from unexportable.json beside the
 *      folder, when there). A generation older than the one imported is refused (exit 3).
 *
 * Manifest: writes <dir>/manifest.json for the export files there (the exporter's reference, and
 * how the test fixtures are made). Refuses to overwrite one.
 *
 * Exit codes: 0 every file imported or unchanged; 1 one or more files rejected (the rest
 * imported); 2 usage error; 3 the generation was refused, nothing written.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { importDirectory, writeGenerationManifest } from "./lib/machine-transcripts.js";

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const usage = (msg) => {
  console.error(`import-machine-transcripts: ${msg}`);
  console.error("usage: node scripts/import-machine-transcripts.js --db=<corpus.db> --dir=<export folder>");
  console.error("       node scripts/import-machine-transcripts.js manifest --dir=<export folder> --generation=<id>");
  process.exit(2);
};

const now = flag("now") ? new Date(flag("now")) : new Date();
if (Number.isNaN(now.getTime())) usage("--now is not a date");
const dir = flag("dir");
if (!dir) usage("--dir is required");
if (!existsSync(dir)) usage(`no folder at ${dir}`);

if (args[0] === "manifest") {
  try {
    const m = writeGenerationManifest(resolve(dir), { generation: flag("generation"), now });
    console.log(`import-machine-transcripts: wrote manifest.json for generation ${m.generation} (${m.counts.files} files, ${m.counts.segments} segments)`);
    process.exit(0);
  } catch (err) {
    usage(err.message);
  }
}

const dbPath = flag("db");
if (!dbPath) usage("--db is required (there is no default database)");
if (!existsSync(dbPath)) usage(`no database at ${dbPath}: an import writes only into an existing corpus`);

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  usage("better-sqlite3 is not installed (npm install)");
}

const db = new Database(dbPath, { fileMustExist: true });
let r;
try {
  r = importDirectory(db, resolve(dir), { now });
} finally {
  db.close();
}

if (r.refused) {
  console.error(`import-machine-transcripts: generation in ${dir} refused, nothing written:`);
  for (const e of r.refused.slice(0, 20)) console.error(`  ${e}`);
  process.exit(3);
}
for (const x of r.rejected) console.error(`import-machine-transcripts: rejected ${x.file}: ${x.errors.slice(0, 5).join("; ")}`);
for (const x of r.retracted) console.log(`import-machine-transcripts: retracted ${x.source_id}: ${x.reason}`);
console.log(`import-machine-transcripts: generation ${r.generation}: imported ${r.imported.length + r.metadata.length}, unchanged ${r.unchanged.length}, ${r.retracted.length ? `retracted ${r.retracted.length}, ` : ""}rejected ${r.rejected.length}`);
process.exit(r.rejected.length ? 1 : 0);
