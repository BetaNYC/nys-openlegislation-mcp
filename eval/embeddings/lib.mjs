// Shared pieces of the embedding regression test (#163): paths, the model list, and the
// scoring (recall@10, MRR@10, hit@10, BM25, dense ranking, reciprocal rank fusion).
//
// This file imports nothing outside Node, so the repo's own `npm test` can load it without
// installing eval/embeddings' dependencies. The scripts that need a model (chunk.mjs,
// embed.mjs) import @huggingface/transformers themselves.
//
// The scoring code is the 2026-12-13 bake-off's eval.mjs, moved here unchanged in what it
// computes, so the committed results file can be reproduced from the same vectors.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");

/** Embedding setups. `id` is the Hugging Face repo, `dtype` the ONNX file transformers.js
 * picks (q8 = onnx/model_quantized.onnx, fp32 = onnx/model.onnx), `maxLen` the token limit
 * per passage cap, `qPrefix` the instruction the model card puts before a question. */
export const CONFIGS = {
  "gsr2-q8": { id: "onnx-community/granite-embedding-small-english-r2-ONNX", dtype: "q8", maxLen: { 480: 512, 1950: 2048 }, qPrefix: "" },
  "gsr2-fp32": { id: "onnx-community/granite-embedding-small-english-r2-ONNX", dtype: "fp32", maxLen: { 480: 512, 1950: 2048 }, qPrefix: "" },
  "g30m-fp32": { id: "ibm-granite/granite-embedding-30m-english", dtype: "fp32", subfolder: "", maxLen: { 480: 512 }, qPrefix: "" },
  "gr2-q8": { id: "onnx-community/granite-embedding-english-r2-ONNX", dtype: "q8", maxLen: { 480: 512, 1950: 2048 }, qPrefix: "" },
  "gr2-fp32": { id: "onnx-community/granite-embedding-english-r2-ONNX", dtype: "fp32", maxLen: { 480: 512, 1950: 2048 }, qPrefix: "" },
  "bge-fp32": { id: "BAAI/bge-small-en-v1.5", dtype: "fp32", maxLen: { 480: 512 }, qPrefix: "Represent this sentence for searching relevant passages: " },
};
/** The order rows appear in the results table. */
export const CONFIG_ORDER = ["gsr2-q8", "gsr2-fp32", "g30m-fp32", "gr2-q8", "gr2-fp32", "bge-fp32"];
export const CAPS = [480, 1950];

// ---------------------------------------------------------------- arguments and paths

/** `--name value` pairs and bare `--flag`s into an object; anything else into `_`. */
export function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { out._.push(a); continue; }
    const eq = a.indexOf("=");
    if (eq > 0) { out[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[a.slice(2)] = true;
    else { out[a.slice(2)] = next; i++; }
  }
  return out;
}

/** Where the eval reads and writes. Nothing defaults to the repo or to /tmp: the working
 * set (raw transcripts, ~22 MB of passages, vectors, model files) lives in a cache folder
 * outside the repo. Order: command-line flag, then environment variable, then default.
 *
 *   --dir       NYS_EMBED_EVAL_DIR      ~/.cache/nys-embed-eval   (the root of the rest)
 *   --data      NYS_EMBED_EVAL_DATA     <dir>/data     raw/, lists.json, passages-<cap>.jsonl
 *   --vectors   NYS_EMBED_EVAL_VECTORS  <dir>/vectors  <config>-<cap>.f32 and .json
 *   --models    NYS_EMBED_EVAL_MODELS   <dir>/models   transformers.js model cache
 *   --questions NYS_EMBED_EVAL_QUESTIONS  eval/embeddings/questions.json (committed)
 */
export function resolvePaths(args = {}, env = process.env, home = os.homedir()) {
  const pick = (flag, name, fallback) => {
    const v = typeof args[flag] === "string" ? args[flag] : env[name];
    return path.resolve(v && v.length ? v : fallback);
  };
  const dir = pick("dir", "NYS_EMBED_EVAL_DIR", path.join(home, ".cache", "nys-embed-eval"));
  return {
    dir,
    data: pick("data", "NYS_EMBED_EVAL_DATA", path.join(dir, "data")),
    vectors: pick("vectors", "NYS_EMBED_EVAL_VECTORS", path.join(dir, "vectors")),
    models: pick("models", "NYS_EMBED_EVAL_MODELS", path.join(dir, "models")),
    questions: pick("questions", "NYS_EMBED_EVAL_QUESTIONS", path.join(HERE, "questions.json")),
  };
}

/** Throws a message naming the file and how to make it, instead of a bare ENOENT. */
export function requireFile(file, hint) {
  if (!fs.existsSync(file)) throw new Error(`missing ${file}${hint ? ` (${hint})` : ""}`);
  return file;
}

export const passagesFile = (paths, cap) => path.join(paths.data, `passages-${cap}.jsonl`);
export const vectorFiles = (paths, name, cap) => ({
  f32: path.join(paths.vectors, `${name}-${cap}.f32`),
  json: path.join(paths.vectors, `${name}-${cap}.json`),
});

export const readJsonl = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));

// ---------------------------------------------------------------- relevance and metrics

/** A passage's text without its first line (the transcript label), spaces collapsed. */
export const body = (t) => t.slice(t.indexOf("\n") + 1).replace(/\s+/g, " ");

/** Labeled passage ids for each question, per cap. Labels name 480-token passages
 * (`<doc>#<n>`). For any other cap, a chunk is relevant when it contains the first 70
 * characters of a labeled 480 passage's text. `C` maps cap -> passages; 480 is required. */
export function relevance(Q, C) {
  if (!C[480]) throw new Error("relevance needs the 480-token passages: the labels name them");
  const byId = new Map(C[480].map((p) => [p.id, p]));
  const REL = {};
  for (const cap of Object.keys(C)) REL[cap] = [];
  const others = Object.keys(C).filter((cap) => Number(cap) !== 480);
  let unmapped = others.length ? 0 : null;
  for (const q of Q) {
    const ids = Object.entries(q.rel).flatMap(([d, ns]) => ns.map((n) => `${d}#${n}`));
    ids.forEach((id) => { if (!byId.has(id)) throw new Error("bad label " + id); });
    REL[480].push(new Set(ids));
    for (const cap of Object.keys(C)) {
      if (Number(cap) === 480) continue;
      const snippets = ids.map((id) => body(byId.get(id).text).slice(0, 70));
      const s = new Set();
      for (const sn of snippets) { const hit = C[cap].findIndex((p) => body(p.text).includes(sn)); if (hit < 0) unmapped++; else s.add(C[cap][hit].id); }
      REL[cap].push(s);
    }
  }
  return { REL, unmapped };
}

/** recall@10 (right passages in the top 10, out of at most 10), MRR@10, hit@10, overall and
 * for the paraphrase questions. `rankings[qi]` is a ranked list of passage ids. */
export function metrics(rankings, rel, Q) {
  const per = rankings.map((r, qi) => {
    const R = rel[qi]; const top = r.slice(0, 10);
    const hits = top.filter((id) => R.has(id)).length;
    const first = top.findIndex((id) => R.has(id));
    return { recall: hits / Math.min(R.size, 10), hit: first >= 0 ? 1 : 0, rr: first >= 0 ? 1 / (first + 1) : 0, style: Q[qi].style };
  });
  const avg = (xs, k) => xs.reduce((a, x) => a + x[k], 0) / xs.length;
  const para = per.filter((x) => x.style === "paraphrase");
  return { recall10: avg(per, "recall"), mrr10: avg(per, "rr"), hit10: avg(per, "hit"), paraRecall10: avg(para, "recall"), paraMrr10: avg(para, "rr"), per };
}

// ---------------------------------------------------------------- BM25 (keyword baseline)

const STOP = new Set("a an the of to in on for and or is are was were be been do does did what which who whom when where why how has have had it its this that these those with from by at as about into after under can could should would will not no their there they them his her he she we our you your i new".split(" "));
const stem = (w) => w.replace(/(ies)$/, "y").replace(/(ing|ed|es|s)$/, "").replace(/(.)\1$/, "$1");
export const toks = (t) => (t.toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w)).map(stem);

/** BM25 (k1 1.2, b 0.75) over passage bodies; the top 100 ids per question. */
export function bm25(passages, Q) {
  const docs = passages.map((p) => toks(body(p.text)));
  const df = new Map(); docs.forEach((d) => new Set(d).forEach((w) => df.set(w, (df.get(w) || 0) + 1)));
  const N = docs.length, avgdl = docs.reduce((a, d) => a + d.length, 0) / N, k1 = 1.2, b = 0.75;
  const tfs = docs.map((d) => { const m = new Map(); d.forEach((w) => m.set(w, (m.get(w) || 0) + 1)); return m; });
  return Q.map((q) => {
    const qt = [...new Set(toks(q.q))];
    const sc = tfs.map((tf, i) => qt.reduce((s, w) => { const f = tf.get(w); if (!f) return s; const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5)); return s + idf * f * (k1 + 1) / (f + k1 * (1 - b + b * docs[i].length / avgdl)); }, 0));
    return sc.map((s, i) => [s, i]).sort((x, y) => y[0] - x[0]).slice(0, 100).map(([, i]) => passages[i].id);
  });
}

// ---------------------------------------------------------------- dense ranking

/** Reads `<config>-<cap>.json` (metadata + question vectors `qv`) and `.f32` (passage
 * vectors, row-major, `n` x `dim`). Fails when the vector count does not match. */
export function readVectors(files, nPassages) {
  const meta = JSON.parse(fs.readFileSync(files.json, "utf8"));
  const raw = fs.readFileSync(files.f32);
  const V = new Float32Array(raw.buffer, raw.byteOffset, raw.length / 4);
  if (V.length !== meta.n * meta.dim) throw new Error(`${files.f32}: ${V.length} floats, expected ${meta.n} x ${meta.dim}`);
  if (nPassages !== undefined && meta.n !== nPassages) throw new Error(`${files.json}: ${meta.n} vectors for ${nPassages} passages; were they embedded from a different passages file?`);
  return { meta, V };
}

/** Per-vector symmetric int8, dequantized for scoring (how the shipped index stores them). */
export function int8Roundtrip(V, n, d) {
  const M = new Float32Array(V.length);
  for (let i = 0; i < n; i++) { let mx = 0; for (let k = 0; k < d; k++) mx = Math.max(mx, Math.abs(V[i * d + k])); const s = mx / 127; for (let k = 0; k < d; k++) M[i * d + k] = Math.round(V[i * d + k] / s) * s; }
  return M;
}

/** Dot-product ranking (vectors are L2-normalized, so cosine); the top 100 ids per question. */
export function denseRank(qv, M, n, d, passages) {
  return qv.map((q) => { const sc = new Float32Array(n); for (let i = 0; i < n; i++) { let s = 0; for (let k = 0; k < d; k++) s += q[k] * M[i * d + k]; sc[i] = s; } return Array.from(sc.keys()).sort((a, b) => sc[b] - sc[a]).slice(0, 100).map((i) => passages[i].id); });
}

/** Reciprocal rank fusion of two runs, k = 60. */
export const rrf = (a, b) => a.map((ra, qi) => { const s = new Map(); [ra, b[qi]].forEach((r) => r.forEach((id, k) => s.set(id, (s.get(id) || 0) + 1 / (60 + k)))); return [...s].sort((x, y) => y[1] - x[1]).map((x) => x[0]); });

// ---------------------------------------------------------------- the whole run

/** Every row of the results table, for the caps whose passages are in `C`. `vectors(name,
 * cap)` returns { meta, V } or null when that setup was not embedded. `pairs` lists
 * [questionConfig, passageConfig] pairings to score at 480 (questions embedded by one
 * file, passages by another: the shipped plan is gsr2-q8 questions, gsr2-fp32 passages). */
export function runAll({ Q, C, vectors, pairs = [] }) {
  const { REL, unmapped } = relevance(Q, C);
  const rows = []; const runs = {};
  for (const cap of CAPS) {
    if (!C[cap]) continue;
    const P = C[cap];
    const bm = bm25(P, Q); runs[`bm25-${cap}`] = bm;
    rows.push({ name: "bm25", cap, ...metrics(bm, REL[cap], Q) });
    for (const name of CONFIG_ORDER) {
      const v = vectors(name, cap);
      if (!v) continue;
      const { meta, V } = v; const d = meta.dim, n = meta.n;
      const rank = denseRank(meta.qv, V, n, d, P); runs[`${name}-${cap}`] = rank;
      const sz = { f32MB: n * d * 4 / 1e6, int8MB: n * d / 1e6 };
      rows.push({ name, cap, ...metrics(rank, REL[cap], Q), secsPer1000: meta.secsPer1000, queryMs: meta.queryMsMedian, queryP90: meta.queryMsP90, truncated: meta.truncated, n, dim: d, ...sz });
      const r8 = denseRank(meta.qv, int8Roundtrip(V, n, d), n, d, P); rows.push({ name: name + "+int8vec", cap, ...metrics(r8, REL[cap], Q) });
      rows.push({ name: name + "+bm25(rrf)", cap, ...metrics(rrf(rank, bm), REL[cap], Q) });
    }
  }
  for (const [qName, dName] of pairs) {
    const q = vectors(qName, 480), p = vectors(dName, 480);
    if (!q || !p || !C[480]) continue;
    if (q.meta.dim !== p.meta.dim) throw new Error(`${qName} and ${dName} have different dimensions`);
    const rank = denseRank(q.meta.qv, p.V, p.meta.n, p.meta.dim, C[480]);
    rows.push({ name: `${qName}(q)+${dName}(p)`, cap: 480, ...metrics(rank, REL[480], Q) });
  }
  return { unmapped, rows, runs };
}

/** The tab-separated table eval.mjs prints, the format of results-2026-12-13.txt. */
export function formatTable({ unmapped, rows }) {
  const f = (x) => x === undefined ? "" : (typeof x === "number" ? x.toFixed(3) : x);
  const lines = [`labels not mapped to 1950 chunks: ${unmapped ?? "n/a"}`];
  lines.push(["name", "cap", "R@10", "MRR@10", "hit@10", "paraR@10", "paraMRR", "s/1k", "q ms", "trunc"].join("\t"));
  for (const r of rows) lines.push([r.name, r.cap, f(r.recall10), f(r.mrr10), f(r.hit10), f(r.paraRecall10), f(r.paraMrr10), r.secsPer1000 ? r.secsPer1000.toFixed(0) : "", r.queryMs ? r.queryMs.toFixed(1) : "", r.truncated ?? ""].join("\t"));
  return lines.join("\n") + "\n";
}

/** Parses that table back into { unmapped, rows: [{ name, cap, R@10, ... }] } (strings). */
export function parseTable(text) {
  const lines = text.replace(/\r/g, "").split("\n").filter((l) => l.length);
  const m = /^labels not mapped to 1950 chunks: (\d+|n\/a)$/.exec(lines[0] || "");
  if (!m) throw new Error("results file: first line is not 'labels not mapped to 1950 chunks: N'");
  const head = (lines[1] || "").split("\t");
  if (head[0] !== "name" || head[1] !== "cap") throw new Error("results file: second line is not the header row");
  const rows = lines.slice(2).map((l) => { const c = l.split("\t"); const r = {}; head.forEach((h, i) => { r[h] = c[i] ?? ""; }); return r; });
  return { unmapped: m[1] === "n/a" ? null : Number(m[1]), head, rows };
}
