#!/usr/bin/env node
// Embeds every passage and every question with one setup, on CPU.
//
//   node eval/embeddings/embed.mjs --config gsr2-q8 --cap 480 [--limit N] [path flags]
//
// Writes <vectors>/<config>-<cap>.f32 (passage vectors) and .json (timings, truncation
// count, question vectors). --limit N embeds only the first N passages, for a smoke test,
// and writes <config>-<cap>-limit<N>.* so a full run is never overwritten. Model files
// download once into the models folder (Hugging Face, no key).
//
// Pooling: CLS, then L2-normalize, as all four model cards say.
import fs from "node:fs";
import path from "node:path";
import { CONFIGS, parseArgs, passagesFile, readJsonl, requireFile, resolvePaths } from "./lib.mjs";

let transformers;
try { transformers = await import("@huggingface/transformers"); }
catch { console.error("embed: @huggingface/transformers is not installed. Run `npm ci` in eval/embeddings first."); process.exit(1); }
const { AutoModel, AutoTokenizer, env } = transformers;

/** Loads one setup and returns its embed(texts, maxLen) -> { vecs, lens }. */
export async function load(name, modelsDir) {
  const c = CONFIGS[name];
  if (!c) throw new Error(`unknown config ${name}; one of ${Object.keys(CONFIGS).join(", ")}`);
  env.cacheDir = modelsDir;
  const tok = await AutoTokenizer.from_pretrained(c.id);
  const opts = { dtype: c.dtype, device: "cpu" };
  if (c.subfolder !== undefined) opts.subfolder = c.subfolder;
  const model = await AutoModel.from_pretrained(c.id, opts);
  async function embed(texts, maxLen) {
    const inp = await tok(texts, { padding: true, truncation: true, max_length: maxLen });
    const out = await model(inp);
    // Granite 30M's ONNX names its output differently: take the first 3-D output.
    const H = out.last_hidden_state ?? Object.values(out).find((t) => t?.dims?.length === 3);
    const [b, L, d] = H.dims; const data = H.data;
    const vecs = [];
    for (let i = 0; i < b; i++) {
      const v = new Float32Array(d); let n = 0;
      for (let k = 0; k < d; k++) { v[k] = data[i * L * d + k]; n += v[k] * v[k]; }
      n = Math.sqrt(n); for (let k = 0; k < d; k++) v[k] /= n;
      vecs.push(v);
    }
    const am = inp.attention_mask.data; const lens = [];
    for (let i = 0; i < b; i++) { let n = 0; for (let k = 0; k < L; k++) n += Number(am[i * L + k]); lens.push(n); }
    return { vecs, lens };
  }
  return { c, tok, embed };
}

const args = parseArgs(process.argv.slice(2));
const paths = resolvePaths(args);
const name = args.config; const cap = Number(args.cap || 480);
if (typeof name !== "string" || !CONFIGS[name]) { console.error(`embed: --config is one of ${Object.keys(CONFIGS).join(", ")}`); process.exit(1); }
const { c, embed } = await load(name, paths.models);
const maxLen = c.maxLen[cap];
if (!maxLen) { console.error(`embed: ${name} has no token limit set for cap ${cap}`); process.exit(1); }
const limit = args.limit ? Number(args.limit) : 0;
let P = readJsonl(requireFile(passagesFile(paths, cap), `run chunk.mjs --cap ${cap}`));
if (limit) P = P.slice(0, limit);
const Q = JSON.parse(fs.readFileSync(requireFile(paths.questions), "utf8"));

const order = P.map((p, i) => i).sort((a, b) => P[a].text.length - P[b].text.length);
const B = cap === 480 ? 16 : 4;
let dim = 0, truncated = 0; const vecs = new Array(P.length);
await embed(["warm up"], maxLen);
const t0 = performance.now();
for (let s = 0; s < order.length; s += B) {
  const idx = order.slice(s, s + B);
  const { vecs: vs, lens } = await embed(idx.map((i) => P[i].text), maxLen);
  idx.forEach((i, j) => { vecs[i] = vs[j]; if (lens[j] >= maxLen) truncated++; });
  dim = vs[0].length;
  if ((s / B) % 50 === 0) process.stderr.write(`${name} ${cap}: ${s}/${P.length}\r`);
}
const secs = (performance.now() - t0) / 1000;
const buf = new Float32Array(P.length * dim); vecs.forEach((v, i) => buf.set(v, i * dim));

// Question timing: one question at a time, as the MCP would.
const qv = [], times = [];
for (const q of Q) { const t = performance.now(); const { vecs: [v] } = await embed([c.qPrefix + q.q], maxLen); times.push(performance.now() - t); qv.push(Array.from(v)); }
times.sort((a, b) => a - b);
const meta = { name, model: c.id, dtype: c.dtype, cap, maxLen, n: P.length, dim, indexSecs: secs, secsPer1000: secs / P.length * 1000, truncated, queryMsMedian: times[times.length >> 1], queryMsP90: times[Math.floor(times.length * 0.9)], qv };

const stem = path.join(paths.vectors, `${name}-${cap}${limit ? `-limit${limit}` : ""}`);
fs.mkdirSync(paths.vectors, { recursive: true });
fs.writeFileSync(`${stem}.f32`, Buffer.from(buf.buffer));
fs.writeFileSync(`${stem}.json`, JSON.stringify(meta));
console.log(JSON.stringify({ script: "embed", event: "done", at: new Date().toISOString(), out: stem, ...meta, qv: undefined }));
