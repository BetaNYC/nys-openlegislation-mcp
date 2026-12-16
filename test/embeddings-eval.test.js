// The embedding regression test's own checks (#163). Hermetic: reads committed files and a
// synthetic fixture written to a temp folder; no network, no key, no model download, and
// no dependency from eval/embeddings/package.json (lib.mjs and render.mjs import only Node).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bm25, denseRank, formatTable, int8Roundtrip, metrics, parseArgs, parseTable, relevance, resolvePaths, rrf,
} from "../eval/embeddings/lib.mjs";
import { DEFAULTS, MarkerError, render } from "../eval/embeddings/render.mjs";

const read = (p) => readFileSync(p, "utf8");
const RESULTS = read(DEFAULTS.results);
const NQ = JSON.parse(read(DEFAULTS.questions)).length;

test("the doc's embeddings table matches the committed results file (render --check)", () => {
  const out = execFileSync(process.execPath, ["eval/embeddings/render.mjs", "--check"], { encoding: "utf8" });
  assert.match(out, /1 table\(s\) match the results file/);
});

test("render reports drift when a number in the doc differs from the results file", () => {
  const doc = read(DEFAULTS.doc);
  const changed = doc.replace("| Keyword search (BM25) | 0.519 |", "| Keyword search (BM25) | 0.520 |");
  assert.notEqual(changed, doc, "fixture edit did not apply: the BM25 row changed shape");
  const { blocks, text } = render(changed, RESULTS, NQ);
  assert.equal(blocks.length, 1);
  assert.notEqual(blocks[0].old, blocks[0].new);
  assert.equal(text, doc, "rendering the drifted doc restores the committed doc");
});

test("render --check exits 1 on drift and 2 on bad markers", () => {
  const dir = mkdtempSync(join(tmpdir(), "embed-render-"));
  const drifted = join(dir, "drift.md");
  writeFileSync(drifted, read(DEFAULTS.doc).replace("| 0.807 | 26 / 29 |", "| 0.808 | 26 / 29 |"));
  const r1 = spawnSync(process.execPath, ["eval/embeddings/render.mjs", "--check", "--doc", drifted], { encoding: "utf8" });
  assert.equal(r1.status, 1, r1.stderr);
  const bad = join(dir, "bad.md");
  writeFileSync(bad, "<!-- table:embeddings-480 -->\nno close\n");
  const r2 = spawnSync(process.execPath, ["eval/embeddings/render.mjs", "--check", "--doc", bad], { encoding: "utf8" });
  assert.equal(r2.status, 2, r2.stderr);
});

test("render rejects unknown, duplicated and unclosed markers", () => {
  const open = "<!-- table:embeddings-480 -->", close = "<!-- /table:embeddings-480 -->";
  assert.throws(() => render("<!-- table:nope -->x<!-- /table:nope -->", RESULTS, NQ), MarkerError);
  assert.throws(() => render(`${open}x${close}${open}y${close}`, RESULTS, NQ), MarkerError);
  assert.throws(() => render(`${open}x`, RESULTS, NQ), MarkerError);
  assert.throws(() => render(`x${close}`, RESULTS, NQ), MarkerError);
});

test("the results file parses and formats back byte for byte", () => {
  const t = parseTable(RESULTS);
  assert.equal(t.unmapped, 0);
  assert.equal(t.rows.length, 32);
  const rows = t.rows.map((r) => ({
    name: r.name, cap: Number(r.cap),
    recall10: Number(r["R@10"]), mrr10: Number(r["MRR@10"]), hit10: Number(r["hit@10"]),
    paraRecall10: Number(r["paraR@10"]), paraMrr10: Number(r.paraMRR),
    secsPer1000: r["s/1k"] ? Number(r["s/1k"]) : undefined, queryMs: r["q ms"] ? Number(r["q ms"]) : undefined,
    truncated: r.trunc === "" ? undefined : Number(r.trunc),
  }));
  assert.equal(formatTable({ unmapped: t.unmapped, rows }), RESULTS);
});

test("metrics: recall over at most 10, MRR from the first hit, hit@10", () => {
  const Q = [{ style: "keyword" }, { style: "paraphrase" }];
  const rel = [new Set(["a", "b"]), new Set(["z"])];
  const m = metrics([["x", "a", "y", "b"], ["x", "y"]], rel, Q);
  assert.equal(m.recall10, (1 + 0) / 2);
  assert.equal(m.mrr10, (1 / 2 + 0) / 2);
  assert.equal(m.hit10, 0.5);
  assert.equal(m.paraRecall10, 0);
});

const P = [
  { id: "d#0", text: "Label\nCongestion pricing in Manhattan was debated." },
  { id: "d#1", text: "Label\nThe budget for schools rose." },
  { id: "d#2", text: "Label\nCannabis Control Board licensing." },
];

test("bm25 ranks the passage that shares the question's terms first, ignoring the label line", () => {
  const [r] = bm25(P, [{ q: "who debated congestion pricing" }]);
  assert.equal(r[0], "d#0");
  const [none] = bm25(P, [{ q: "label" }]);
  assert.deepEqual(new Set(none), new Set(["d#0", "d#1", "d#2"]), "every passage ties at 0 when the only term is in the label");
});

test("rrf puts an id both runs rank high above ids only one run has", () => {
  const [m] = rrf([["a", "b", "c"]], [["b", "d", "a"]]);
  assert.equal(m[0], "b");
  assert.deepEqual(new Set(m), new Set(["a", "b", "c", "d"]));
});

test("denseRank and the int8 round trip keep the order of clear winners", () => {
  const d = 2, n = 3;
  const V = new Float32Array([1, 0, 0, 1, Math.SQRT1_2, Math.SQRT1_2]);
  const M = int8Roundtrip(V, n, d);
  for (let i = 0; i < V.length; i++) assert.ok(Math.abs(M[i] - V[i]) < 0.01);
  assert.deepEqual(denseRank([[0, 1]], V, n, d, P)[0], ["d#1", "d#2", "d#0"]);
  assert.deepEqual(denseRank([[0, 1]], M, n, d, P)[0], ["d#1", "d#2", "d#0"]);
});

test("relevance maps 480 labels to longer chunks by their opening text", () => {
  const long = [{ id: "L#0", text: "Label\n" + P.map((p) => p.text.split("\n")[1]).join(" ") }];
  const { REL, unmapped } = relevance([{ q: "x", rel: { d: [2] } }], { 480: P, 1950: long });
  assert.deepEqual([...REL[480][0]], ["d#2"]);
  assert.deepEqual([...REL[1950][0]], ["L#0"]);
  assert.equal(unmapped, 0);
  assert.throws(() => relevance([{ q: "x", rel: { d: [9] } }], { 480: P }), /bad label d#9/);
});

test("paths default to a cache folder outside the repo, never /tmp, with flags over env", () => {
  const p = resolvePaths({}, {}, "/home/u");
  assert.equal(p.dir, "/home/u/.cache/nys-embed-eval");
  assert.equal(p.vectors, "/home/u/.cache/nys-embed-eval/vectors");
  assert.match(p.questions, /eval\/embeddings\/questions\.json$/);
  const e = resolvePaths({}, { NYS_EMBED_EVAL_DIR: "/x", NYS_EMBED_EVAL_VECTORS: "/v" }, "/home/u");
  assert.equal(e.data, "/x/data");
  assert.equal(e.vectors, "/v");
  const f = resolvePaths(parseArgs(["--vectors", "/flag", "--check"]), { NYS_EMBED_EVAL_VECTORS: "/v" }, "/home/u");
  assert.equal(f.vectors, "/flag");
  for (const name of readdirSync("eval/embeddings").filter((n) => n.endsWith(".mjs"))) {
    const src = read(`eval/embeddings/${name}`);
    assert.ok(!/\/tmp\/|\/Volumes\/|\/Users\//.test(src), `${name} hard-codes a machine path`);
  }
});

test("eval.mjs runs end to end on a synthetic set without the model library", () => {
  const dir = mkdtempSync(join(tmpdir(), "embed-eval-"));
  mkdirSync(join(dir, "data")); mkdirSync(join(dir, "vectors"));
  writeFileSync(join(dir, "data", "passages-480.jsonl"), P.map((p) => JSON.stringify(p)).join("\n") + "\n");
  const Q = [{ id: "q1", style: "keyword", q: "congestion pricing", rel: { d: [0] } }, { id: "q2", style: "paraphrase", q: "marijuana regulators", rel: { d: [2] } }];
  writeFileSync(join(dir, "questions.json"), JSON.stringify(Q));
  const V = new Float32Array([1, 0, 0, 1, Math.SQRT1_2, Math.SQRT1_2]);
  writeFileSync(join(dir, "vectors", "gsr2-q8-480.f32"), Buffer.from(V.buffer));
  writeFileSync(join(dir, "vectors", "gsr2-q8-480.json"), JSON.stringify({ n: 3, dim: 2, secsPer1000: 10, queryMsMedian: 1.5, truncated: 0, qv: [[1, 0], [0, 1]] }));
  const out = execFileSync(process.execPath, ["eval/embeddings/eval.mjs", "--dir", dir, "--questions", join(dir, "questions.json"), "--out", join(dir, "t.txt")], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const t = parseTable(out);
  assert.equal(t.unmapped, null, "no 1950 passages, so nothing to map");
  assert.deepEqual(t.rows.map((r) => r.name), ["bm25", "gsr2-q8", "gsr2-q8+int8vec", "gsr2-q8+bm25(rrf)"]);
  const dense = t.rows[1];
  assert.equal(dense["R@10"], "1.000");
  assert.equal(dense["MRR@10"], "0.750"); // q1 first, q2's passage second behind d#1
  assert.equal(read(join(dir, "t.txt")), out);
});

test("eval/embeddings stays out of the published package and its dependencies", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.ok(!pkg.files.some((f) => f === "eval" || f.startsWith("eval/")), "package.json files must not list eval/");
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
    assert.ok(!pkg[field]?.["@huggingface/transformers"], `@huggingface/transformers must stay in eval/embeddings/package.json, not root ${field}`);
  }
  const sub = JSON.parse(read("eval/embeddings/package.json"));
  assert.equal(sub.private, true);
  assert.match(sub.dependencies["@huggingface/transformers"], /^\^3\./);
});
