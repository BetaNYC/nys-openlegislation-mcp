#!/usr/bin/env node
// Splits transcripts at speaker turns and packs turns into passages of up to --cap tokens,
// counted with the Granite small R2 tokenizer. Each passage starts with a label line
// ("Senate floor session, 2023-03-01").
//
//   node eval/embeddings/chunk.mjs [--cap 480] [path flags]
//
// Reads <data>/raw/*.json (from fetch.mjs) and the trimmed Assembly fixture in
// test/fixtures/nyassembly/; writes <data>/passages-<cap>.jsonl.
//
// The cap counts speech only, before the label line is added: this reproduces the
// 2026-12-13 run. About 10% of passages then pass 512 tokens and are cut (see README).
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, parseArgs, requireFile, resolvePaths } from "./lib.mjs";

let transformers;
try { transformers = await import("@huggingface/transformers"); }
catch { console.error("chunk: @huggingface/transformers is not installed. Run `npm ci` in eval/embeddings first."); process.exit(1); }
const { AutoTokenizer, env } = transformers;

const args = parseArgs(process.argv.slice(2));
const paths = resolvePaths(args);
const CAP = Number(args.cap || args._[0] || 480);
env.cacheDir = paths.models;
const tok = await AutoTokenizer.from_pretrained("onnx-community/granite-embedding-small-english-r2-ONNX");
const ntok = (s) => tok.encode(s, { add_special_tokens: false }).length;
const SPK = /^([A-Z][A-Z0-9 .,'’&()\-]{1,70}?):\s+(.*)$|^([A-Z][A-Z0-9 .,'’&()\-]{1,70}?):\s*$/;

function clean(text) {
  // pages split on form feed; drop page-number lines; strip leading line numbers
  const lines = [];
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    let l = raw.replace(/\f/g, "");
    if (/^\s*\d+\s*$/.test(l)) continue;
    if (!l.trim()) continue;
    l = l.replace(/^\s{0,3}\d{1,2}(\s{2,}|$)/, "");
    lines.push(l.trim());
  }
  return lines;
}
function turns(lines) {
  const out = []; let cur = null;
  for (const l of lines) {
    const m = SPK.exec(l);
    if (m && !/^\(/.test(l)) { if (cur) out.push(cur); cur = { speaker: (m[1] || m[3]).trim(), text: `${(m[1] || m[3]).trim()}: ${m[2] || ""}` }; }
    else { if (!cur) cur = { speaker: null, text: "" }; cur.text += " " + l; }
  }
  if (cur) out.push(cur);
  return out.map((t) => ({ ...t, text: t.text.replace(/\s+/g, " ").trim() }));
}
function splitLong(text, cap) {
  const sents = text.match(/[^.?!]+[.?!]+["')\]]*\s*|[^.?!]+$/g) || [text];
  const parts = []; let buf = "";
  for (const s of sents) {
    if (buf && ntok(buf + s) > cap) { parts.push(buf.trim()); buf = ""; }
    buf += s;
  }
  if (buf.trim()) parts.push(buf.trim());
  // hard split anything still too long (lists with no sentence ends)
  const out = [];
  for (const p of parts) {
    if (ntok(p) <= cap) { out.push(p); continue; }
    let w = []; for (const word of p.split(" ")) { if (w.length && ntok([...w, word].join(" ")) > cap) { out.push(w.join(" ")); w = []; } w.push(word); }
    if (w.length) out.push(w.join(" "));
  }
  return out;
}
function pack(ts, cap) {
  const chunks = []; let buf = [];
  const flush = () => { if (buf.length) chunks.push(buf.join("\n")); buf = []; };
  for (const t of ts) {
    const n = ntok(t.text);
    if (n > cap) { flush(); for (const p of splitLong(t.text, cap)) chunks.push(p); continue; }
    if (buf.length && ntok([...buf, t.text].join("\n")) > cap) flush();
    buf.push(t.text);
  }
  flush();
  return chunks;
}

const rawDir = requireFile(path.join(paths.data, "raw"), "run fetch.mjs list, then fetch.mjs get");
const docs = [];
for (const f of fs.readdirSync(rawDir).filter((n) => n.endsWith(".json")).sort()) {
  const j = JSON.parse(fs.readFileSync(path.join(rawDir, f), "utf8"));
  const isFloor = f.startsWith("floor");
  const date = isFloor ? j.dateTime.slice(0, 10) : j.date;
  const label = isFloor ? `Senate floor session, ${date}` : `Senate hearing: ${j.title.replace(/\s+/g, " ").trim()}, ${date}`;
  docs.push({ doc: f.replace(".json", ""), chamber: "senate", kind: isFloor ? "floor" : "hearing", date, label, text: j.text });
}
// Assembly: the trimmed fixture only
const asm = fs.readFileSync(path.join(REPO_ROOT, "test", "fixtures", "nyassembly", "tr_6-4-26.html"), "latin1");
const pre = asm.replace(/^[\s\S]*?<pre>/, "").replace(/<\/pre>[\s\S]*$/, "").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
docs.push({ doc: "assembly-2026-06-04-fixture", chamber: "assembly", kind: "floor", date: "2026-06-04", label: "Assembly floor session, 2026-06-04", text: pre });

const outFile = path.join(paths.data, `passages-${CAP}.jsonl`);
const lines = [];
let tot = 0, maxT = 0;
for (const d of docs) {
  const cs = pack(turns(clean(d.text)), CAP);
  cs.forEach((c, i) => {
    const text = `${d.label}\n${c}`;
    const t = ntok(text); tot += t; maxT = Math.max(maxT, t);
    lines.push(JSON.stringify({ id: `${d.doc}#${i}`, doc: d.doc, chamber: d.chamber, kind: d.kind, date: d.date, tokens: t, text }));
  });
  console.error(`chunk: ${d.doc} ${cs.length}`);
}
fs.writeFileSync(outFile, lines.join("\n") + "\n");
console.log(JSON.stringify({ script: "chunk", event: "done", at: new Date().toISOString(), cap: CAP, passages: lines.length, meanTokens: Math.round(tot / lines.length), maxTokens: maxT, out: outFile }));
