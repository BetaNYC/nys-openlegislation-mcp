#!/usr/bin/env node
// Scores every embedded setup against the labeled questions and prints the results table
// (the format of results-2026-12-13.txt). Reads only local files; no network, no key.
//
//   node eval/embeddings/eval.mjs [--caps 480,1950] [--out results.txt] [--json results.json]
//                                 [--pair gsr2-q8:gsr2-fp32] [path flags, see lib.mjs]
//
// --caps    which passage sets to score (default: every passages-<cap>.jsonl present)
// --out     also write the table to this file
// --json    write per-question rankings and metrics (default <dir>/results.json)
// --pair    score questions embedded by one setup against passages from another, at 480
//           (repeatable as a comma list). Printed after the main rows.
import fs from "node:fs";
import path from "node:path";
import { CAPS, formatTable, parseArgs, passagesFile, readJsonl, readVectors, requireFile, resolvePaths, runAll, vectorFiles } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const paths = resolvePaths(args);
const log = (event, extra = {}) => process.stderr.write(JSON.stringify({ script: "eval", event, at: new Date().toISOString(), ...extra }) + "\n");

const Q = JSON.parse(fs.readFileSync(requireFile(paths.questions, "the labeled questions"), "utf8"));
const caps = typeof args.caps === "string"
  ? args.caps.split(",").map(Number)
  : CAPS.filter((cap) => fs.existsSync(passagesFile(paths, cap)));
if (!caps.includes(480)) caps.unshift(480); // the labels name 480-token passages
const C = {};
for (const cap of caps) C[cap] = readJsonl(requireFile(passagesFile(paths, cap), `run chunk.mjs --cap ${cap}`));
log("loaded", { questions: Q.length, passages: Object.fromEntries(caps.map((c) => [c, C[c].length])), vectors: paths.vectors });

const vectors = (name, cap) => {
  const files = vectorFiles(paths, name, cap);
  if (!fs.existsSync(files.json) || !fs.existsSync(files.f32)) return null;
  return readVectors(files, C[cap].length);
};
const pairs = typeof args.pair === "string" ? args.pair.split(",").map((p) => p.split(":")) : [];
const result = runAll({ Q, C, vectors, pairs });

const table = formatTable(result);
process.stdout.write(table);
if (typeof args.out === "string") fs.writeFileSync(args.out, table);
const jsonOut = typeof args.json === "string" ? args.json : path.join(paths.dir, "results.json");
fs.mkdirSync(path.dirname(jsonOut), { recursive: true });
fs.writeFileSync(jsonOut, JSON.stringify(result, null, 1));
log("done", { rows: result.rows.length, json: jsonOut, out: args.out || null });
