#!/usr/bin/env node
// Renders the embedding results tables in docs/model-evaluation-2026-12.md from the
// committed results file, so no figure in the table is typed by hand. The markers follow
// Nathan Storey's eval-report.mjs (civic-ai-tools-website): the text between
// `<!-- table:<name> -->` and `<!-- /table:<name> -->` is replaced with what this script
// renders for <name>.
//
//   node eval/embeddings/render.mjs [--doc <file>] [--results <file>] [--questions <file>] [--check]
//
// --check writes nothing, prints each block that differs and exits 1 on drift; exit 2 when
// the markers are wrong (a name it does not render, opened twice, or left unclosed).
// Reads no environment variable and nothing on the network.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HERE, REPO_ROOT, parseArgs, parseTable } from "./lib.mjs";

export const DEFAULTS = {
  doc: path.join(REPO_ROOT, "docs", "model-evaluation-2026-12.md"),
  results: path.join(HERE, "results-2026-12-13.txt"),
  questions: path.join(HERE, "questions.json"),
};

/** Rows of the 480-token table: results-file name, label, and model download size. The
 * download sizes are the ONNX file plus tokenizer, measured 2026-12-13; they are facts
 * about the files, not results, so they live here. */
const ROWS_480 = [
  ["bm25", "Keyword search (BM25)", "none"],
  ["gsr2-q8", "Granite small R2, int8", "55 MB"],
  ["gsr2-fp32", "Granite small R2, fp32", "197 MB"],
  ["g30m-fp32", "Granite 30M, fp32", "123 MB"],
  ["gr2-q8", "Granite R2 149M, int8", "161 MB"],
  ["gr2-fp32", "Granite R2 149M, fp32", "607 MB"],
  ["bge-fp32", "Yardstick: BGE small v1.5 (MS MARCO), fp32", "134 MB"],
];

export class MarkerError extends Error {}

function table480(results, nQuestions) {
  const byName = new Map(results.rows.filter((r) => r.cap === "480").map((r) => [r.name, r]));
  const lines = [
    "| Setup | Recall@10 | MRR@10 | Questions with a hit | Index s per 1,000 passages | Question ms | Download |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const [name, label, download] of ROWS_480) {
    const r = byName.get(name);
    if (!r) throw new Error(`results file has no ${name} row at cap 480`);
    const hits = Math.round(Number(r["hit@10"]) * nQuestions);
    lines.push(`| ${label} | ${r["R@10"]} | ${r["MRR@10"]} | ${hits} / ${nQuestions} | ${r["s/1k"] || "n/a"} | ${r["q ms"] || "n/a"} | ${download} |`);
  }
  return lines.join("\n");
}

export const RENDERERS = { "embeddings-480": table480 };

/** Returns { text, blocks: [{ name, old, new }] } with every marked block re-rendered. */
export function render(doc, resultsText, nQuestions) {
  const results = parseTable(resultsText);
  const re = /<!-- (\/?)table:([\w-]+) -->/g;
  const seen = new Set(); const blocks = []; let out = ""; let last = 0; let open = null;
  for (const m of doc.matchAll(re)) {
    const [tag, slash, name] = m;
    if (!slash) {
      if (open) throw new MarkerError(`table:${name} opened inside table:${open.name}`);
      if (!RENDERERS[name]) throw new MarkerError(`no renderer for table:${name}`);
      if (seen.has(name)) throw new MarkerError(`table:${name} appears twice`);
      seen.add(name); open = { name, end: m.index + tag.length };
    } else {
      if (!open || open.name !== name) throw new MarkerError(`/table:${name} closes nothing`);
      const old = doc.slice(open.end, m.index);
      const fresh = `\n${RENDERERS[name](results, nQuestions)}\n`;
      blocks.push({ name, old, new: fresh });
      out += doc.slice(last, open.end) + fresh;
      last = m.index; open = null;
    }
  }
  if (open) throw new MarkerError(`table:${open.name} is never closed`);
  out += doc.slice(last);
  return { text: out, blocks };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = (k) => (typeof args[k] === "string" ? path.resolve(args[k]) : DEFAULTS[k]);
  const docPath = file("doc");
  const doc = fs.readFileSync(docPath, "utf8");
  const nQuestions = JSON.parse(fs.readFileSync(file("questions"), "utf8")).length;
  let res;
  try { res = render(doc, fs.readFileSync(file("results"), "utf8"), nQuestions); }
  catch (e) { if (e instanceof MarkerError) { console.error(`render: ${e.message}`); process.exit(2); } throw e; }
  if (!res.blocks.length) { console.error(`render: no <!-- table:… --> markers in ${docPath}`); process.exit(2); }
  const drift = res.blocks.filter((b) => b.old !== b.new);
  if (args.check) {
    for (const b of drift) console.error(`render: table:${b.name} differs from the results file.\n--- in the document\n${b.old.trim()}\n--- rendered\n${b.new.trim()}\n`);
    if (drift.length) process.exit(1);
    console.log(`render: ${res.blocks.length} table(s) match the results file`);
    return;
  }
  if (drift.length) fs.writeFileSync(docPath, res.text);
  console.log(`render: ${drift.length} of ${res.blocks.length} table(s) rewritten in ${docPath}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
