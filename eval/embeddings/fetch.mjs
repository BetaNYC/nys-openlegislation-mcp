#!/usr/bin/env node
// Pulls Senate transcripts from the Open Legislation API, one request at a time with at
// least 1.2 s between requests. The key comes from NYS_LEGISLATION_API_KEY and is never
// printed or written.
//
//   node eval/embeddings/fetch.mjs list [--years 2023,2024,2025,2026] [path flags]
//       -> <data>/lists.json: the floor transcript and hearing lists for each year
//   node eval/embeddings/fetch.mjs get ["floor|2023-05-02T14:11" "hearing|256" ...] [path flags]
//       -> <data>/raw/<kind>-<key>.json, skipping files already there (safe to re-run).
//       With no ids, fetches the 18 transcripts listed in transcripts.json.
//
// Endpoints, as this server's src/transcripts.ts and src/videoFinder.ts use them:
// GET /transcripts/{year}, /hearings/{year}, /transcripts/{dateTime}, /hearings/{id}, with
// the key as the `key` query parameter (https://legislation.nysenate.gov/static/docs/html/).
// The 2026-12-13 run used 12 floor sessions and 6 hearings, listed in transcripts.json.
import fs from "node:fs";
import path from "node:path";
import { HERE, parseArgs, resolvePaths } from "./lib.mjs";

const BASE = "https://legislation.nysenate.gov/api/3";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (event, extra = {}) => console.log(JSON.stringify({ script: "fetch", event, at: new Date().toISOString(), ...extra }));

const KEY = process.env.NYS_LEGISLATION_API_KEY;
if (!KEY) { console.error("fetch: NYS_LEGISLATION_API_KEY is not set. It is the Open Legislation API key; this script needs no other variable."); process.exit(1); }

async function get(apiPath) {
  await sleep(1200);
  const url = new URL(`${BASE}${apiPath}`);
  url.searchParams.set("key", KEY);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} for ${apiPath}`); // the path only, never the key
  return r.json();
}

const args = parseArgs(process.argv.slice(2));
const paths = resolvePaths(args);
const [mode, ...ids] = args._;
fs.mkdirSync(path.join(paths.data, "raw"), { recursive: true });

if (mode === "list") {
  const years = (typeof args.years === "string" ? args.years : "2023,2024,2025,2026").split(",").map(Number);
  const out = {};
  for (const y of years) {
    out[`floor-${y}`] = (await get(`/transcripts/${y}?limit=1000`)).result.items;
    out[`hearing-${y}`] = (await get(`/hearings/${y}?limit=1000`)).result.items;
  }
  fs.writeFileSync(path.join(paths.data, "lists.json"), JSON.stringify(out, null, 1));
  log("list", Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.length])));
} else if (mode === "get") {
  const list = ids.length ? ids : JSON.parse(fs.readFileSync(path.join(HERE, "transcripts.json"), "utf8")).ids;
  for (const id of list) {
    const [kind, key] = id.split("|");
    if (!["floor", "hearing"].includes(kind) || !key) throw new Error(`bad id ${id}: use "floor|<dateTime>" or "hearing|<id>"`);
    const f = path.join(paths.data, "raw", `${kind}-${key.replace(/[^\w.-]/g, "_")}.json`);
    if (fs.existsSync(f)) { log("have", { file: f }); continue; }
    const p = kind === "floor" ? `/transcripts/${encodeURIComponent(key)}` : `/hearings/${encodeURIComponent(key)}`;
    const j = await get(p);
    fs.writeFileSync(f, JSON.stringify(j.result));
    log("got", { file: f, chars: (j.result.text || "").length });
  }
} else {
  console.error('fetch: first argument is "list" or "get"');
  process.exit(1);
}
