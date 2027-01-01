#!/usr/bin/env node
/**
 * scripts/export-assembly-captions.js
 *
 * Read the Assembly video archive (pipeline/archive/) and write its captions and video index as
 * one public file for the corpus (#183, docs/assembly-captions.md). It only reads the archive.
 *
 *   node scripts/export-assembly-captions.js --archive=<archive root> --out=<folder> --generation=<id>
 *        [--from-year=2025] [--allow-mass-retract] [--now=<ISO>]
 *
 * Writes <out>/assembly-captions.ndjson.gz and its .sha256. Publish the two as a release named
 * cap-YYYY-MM-DD-<commit, 7 characters>, the generation id. Exit codes: 0 written; 1 the archive
 * could not be read whole, or holds no clips (nothing written); 2 usage error.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTIONS_FILE, decodeCaptions, encodeCaptions, readArchive } from "./lib/assembly-captions.js";

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const fail = (rc, msg) => { console.error(`export-assembly-captions: ${msg}`); process.exit(rc); };

const [archive, out, generation] = [flag("archive"), flag("out"), flag("generation")];
if (!archive || !out || !generation) fail(2, "--archive, --out and --generation are required");
const fromYear = Number(flag("from-year") ?? 2025);
if (!Number.isInteger(fromYear)) fail(2, "--from-year is not a year");
const now = flag("now") ? new Date(flag("now")) : new Date();
if (Number.isNaN(now.getTime())) fail(2, "--now is not a date");
if (existsSync(join(out, CAPTIONS_FILE))) fail(2, `${join(out, CAPTIONS_FILE)} is already there; use a new folder`);

let clips;
try {
  clips = readArchive(archive, { fromYear });
} catch (err) {
  fail(1, `the archive could not be read whole, nothing written: ${err.message}`);
}
if (!clips.length) fail(1, `no clips from ${fromYear} on in ${archive}`);
const bytes = encodeCaptions(clips, { generation, now, allowMassRetract: args.includes("--allow-mass-retract") });
const { header } = decodeCaptions(bytes); // the importer's own checks, before anything is published
mkdirSync(out, { recursive: true });
writeFileSync(join(out, CAPTIONS_FILE), bytes);
writeFileSync(join(out, `${CAPTIONS_FILE}.sha256`), `${createHash("sha256").update(bytes).digest("hex")}  ${CAPTIONS_FILE}\n`);
const redated = clips.filter((c) => c.event_date !== c.listed_date).length;
console.log(`export-assembly-captions: ${generation}: ${header.counts.clips} videos (${clips.filter((c) => c.captions === "partial").length} partly captioned, ${clips.filter((c) => c.captions === "none").length} without captions, ${redated} dated by their title), ${header.counts.segments} passages, ${header.counts.points} index points, ${bytes.length} bytes`);
