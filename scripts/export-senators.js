#!/usr/bin/env node
/**
 * The senators of every session in a corpus, as a small JSON file. The corpus build adds it to each
 * corpus release as senators.json, and the audio pipeline (pipeline/audio/senators.py) downloads it
 * every night to put names on voices.
 *
 *   node scripts/export-senators.js <corpus.db> <senators.json>
 *
 * Rows: {session, id, district, short, full}, from member_sessions (the Senate's Open Legislation
 * API). `id` is the same person's in every session; `short` can change ("RIVERA", then "RIVERA G").
 * Exit 1, and no file, when a session has too few senators to be the whole chamber.
 */
import { writeFileSync } from "node:fs";
import Database from "better-sqlite3";

const MIN_SENATORS = 58; // of 63: a few seats can be vacant; every session since 2009 has 62 or more
const [dbPath, outPath] = process.argv.slice(2);
if (!dbPath || !outPath) {
  console.error("Usage: node scripts/export-senators.js <corpus.db> <senators.json>");
  process.exit(2);
}
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const rows = db
  .prepare(
    `SELECT session_year AS session, member_id AS id, min(district) AS district, short_name AS short, full_name AS "full"
       FROM member_sessions WHERE chamber = 'SENATE' AND trim(short_name) <> '' AND trim(full_name) <> ''
      GROUP BY session_year, member_id
      ORDER BY session_year, short_name, district`,
  )
  .all();
db.close();
const counts = {};
for (const r of rows) counts[r.session] = (counts[r.session] ?? 0) + 1;
const thin = Object.entries(counts).filter(([, n]) => n < MIN_SENATORS);
if (!rows.length || thin.length) {
  console.error(`No senators file: ${thin.map(([s, n]) => `session ${s} has ${n}`).join(", ") || "no senators in the corpus"}`);
  process.exit(1);
}
writeFileSync(outPath, `[\n${rows.map((r) => JSON.stringify(r)).join(",\n")}\n]\n`);
console.log(`${rows.length} senators, sessions ${Object.keys(counts).join(", ")}`);
