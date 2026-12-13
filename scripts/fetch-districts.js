#!/usr/bin/env node
/**
 * scripts/fetch-districts.js
 *
 * Download the NYS Senate and Assembly district layers from the NYS GIS Clearinghouse (ITS GIS
 * Program Office) into the local corpus, for find_district and the party on member rows (#102).
 * No API key: these are public ArcGIS feature services. scripts/lib/districts.js has the source,
 * its terms and the ArcGIS documentation this is built against.
 *
 * Usage:
 *   node scripts/fetch-districts.js [--save-geojson=DIR]
 *
 *   --save-geojson=DIR  also write each layer as DIR/<chamber>.geojson and its layer resource as
 *                       DIR/<chamber>-layer.json (for checking by hand)
 *
 * Writes table `districts` (one row per chamber and district, replaced whole) and sync_state
 * keys districts_senate_edited_at, districts_assembly_edited_at (the layers' own edit dates),
 * districts_<chamber>_fetched_at, and fetched_at_districts once both layers are saved.
 * About 6 requests, one at a time, a second apart. A layer that does not come back whole
 * (every district 1..63 or 1..150 once) is not saved, and the run exits 1; the earlier copy stays.
 * Safe to re-run.
 */

import { mkdirSync, existsSync, writeFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { createRequire } from "node:module";
import { LAYERS, downloadLayer, layerRows, writeLayer, writeFetchedAt } from "./lib/districts.js";
import { nyStamp } from "./lib/ny-time.js";

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  console.error("Error: better-sqlite3 is not installed or failed to build on this machine.\nThe corpus scripts require it: npm install better-sqlite3");
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", "data");
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(DATA_DIR, "corpus.db");
const { version } = createRequire(import.meta.url)("../package.json");
const USER_AGENT = `nys-openlegislation-mcp-scripts/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)`;
const MIN_INTERVAL_MS = 1000;
const TIMEOUT_MS = 120_000;

const saveArg = process.argv.slice(2).find((a) => a.startsWith("--save-geojson="));
const SAVE_DIR = saveArg ? saveArg.slice("--save-geojson=".length) : null;
const unknown = process.argv.slice(2).filter((a) => !a.startsWith("--save-geojson="));
if (unknown.length) {
  console.error(`Unknown option(s): ${unknown.join(" ")}. Usage: node scripts/fetch-districts.js [--save-geojson=DIR]`);
  process.exit(2);
}

let last = 0;
/** One GET at a time, at least MIN_INTERVAL_MS apart; the parsed JSON body. */
async function getJson(url) {
  const wait = last + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).pathname}`);
  return res.json();
}

const dir = dirname(DB_PATH);
if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
if (SAVE_DIR) mkdirSync(SAVE_DIR, { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");

const fetchedAt = nyStamp(new Date());
let failed = 0;
for (const layer of Object.values(LAYERS)) {
  try {
    const { info, editedAt, features } = await downloadLayer(layer, getJson);
    const rows = layerRows(layer, features, { editedAt, fetchedAt });
    writeLayer(db, layer, rows);
    if (SAVE_DIR) {
      const key = layer.chamber.toLowerCase();
      writeFileSync(join(SAVE_DIR, `${key}.geojson`), JSON.stringify({ type: "FeatureCollection", features }));
      writeFileSync(join(SAVE_DIR, `${key}-layer.json`), JSON.stringify(info, null, 2));
    }
    const bytes = rows.reduce((n, r) => n + r.geometry_json.length, 0);
    console.log(`${layer.title}: ${rows.length} districts, layer edited ${editedAt ?? "(no date given)"}, geometry ${(bytes / 1e6).toFixed(1)} MB`);
  } catch (e) {
    failed++;
    console.error(`✖ ${layer.title}: ${e.message}. Not saved; the earlier copy, if any, stays.`);
  }
}
if (!failed) writeFetchedAt(db, fetchedAt);
db.close();
if (failed) process.exitCode = 1;
else console.log(`Saved to ${DB_PATH} (fetched_at_districts ${fetchedAt}).`);
