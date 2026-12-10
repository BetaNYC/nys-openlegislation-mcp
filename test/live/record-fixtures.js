#!/usr/bin/env node
// Records real Open Legislation API responses as test fixtures (hardening pass, #57).
//
//   NYS_LEGISLATION_API_KEY=... node test/live/record-fixtures.js plan.json
//
// plan.json is a list of { "name": "...", "path": "/bills/2025/S1", "params": { ... } }.
// Each answer is saved to test/fixtures/live/<name>.json as { request, status, retryAfter, body }.
// The key never reaches a file: the request is saved without it.
//
// Polite by construction: one request at a time, one second apart, at most two retries
// after 429/503 waiting at least Retry-After (getting_started.html#rate-limits). Strings
// longer than 1,500 characters and arrays longer than 30 items are cut, and the cut is
// recorded in `trimmed`, so a fixture stays reviewable; the shape is untouched.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = process.env.NYS_LEGISLATION_API_KEY;
if (!KEY) { console.error("NYS_LEGISLATION_API_KEY is not set"); process.exit(2); }
const OUT = process.env.FIXTURE_OUT ?? join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "live");
mkdirSync(OUT, { recursive: true });
const BASE = "https://legislation.nysenate.gov/api/3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_STR = 1500, MAX_ARR = Number(process.env.FIXTURE_MAX_ARR ?? 30);

function trim(v, path, cuts) {
  if (typeof v === "string" && v.length > MAX_STR) { cuts.push(`${path}: string ${v.length} chars`); return v.slice(0, MAX_STR); }
  if (Array.isArray(v)) {
    if (v.length > MAX_ARR) cuts.push(`${path}: array ${v.length} items`);
    return v.slice(0, MAX_ARR).map((x, i) => trim(x, `${path}[${i}]`, cuts));
  }
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, trim(x, `${path}.${k}`, cuts)]));
  return v;
}

let calls = 0;
async function get(path, params) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params ?? {})) {
    if (k.startsWith("__")) continue;
    for (const one of [].concat(v)) url.searchParams.append(k, String(one));
  }
  const shown = url.toString().replace(BASE, "");
  url.searchParams.set("key", params?.__key ?? KEY);
  if (params?.__nokey) url.searchParams.delete("key");
  for (let attempt = 0; ; attempt++) {
    calls++;
    const res = await fetch(url, { headers: { "User-Agent": "nys-openlegislation-mcp hardening tests (+https://github.com/BetaNYC/nys-openlegislation-mcp/issues/57)" }, signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    const retryAfter = res.headers.get("retry-after");
    if ((res.status === 429 || res.status === 503) && attempt < 2) {
      await sleep(Math.max(Number(retryAfter) || 2 ** attempt, 1) * 1000 + 250);
      continue;
    }
    let body; try { body = JSON.parse(text); } catch { body = { __notJson: text.slice(0, 500) }; }
    return { shown, status: res.status, retryAfter, body, contentType: res.headers.get("content-type") };
  }
}

const plan = JSON.parse(readFileSync(process.argv[2], "utf8"));
const force = process.argv.includes("--force");
for (const p of plan) {
  const file = join(OUT, `${p.name}.json`);
  if (existsSync(file) && !force) { console.log(`skip ${p.name} (recorded)`); continue; }
  const r = await get(p.path, p.params);
  const cuts = [];
  const body = trim(r.body, "body", cuts);
  writeFileSync(file, JSON.stringify({ request: `GET ${r.shown}`, recorded: new Date().toISOString(), status: r.status, retryAfter: r.retryAfter, contentType: r.contentType, trimmed: cuts, body }, null, 2) + "\n");
  const b = r.body ?? {};
  console.log(`${r.status} ${p.name}  ${r.shown}  total=${b.total ?? "-"} size=${b.result?.size ?? "-"} type=${b.responseType ?? "-"} msg=${String(b.message ?? "").slice(0, 90)}`);
  await sleep(1000);
}
console.error(`live calls: ${calls}`);
