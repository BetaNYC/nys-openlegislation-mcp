#!/usr/bin/env node
/**
 * scripts/extra-build.js
 *
 * Should this extra corpus build run? (#232) On session days corpus-build.yml also starts every 3
 * hours. This is its cheap first step: it reads the newest release's manifest, and asks the
 * Open Legislation API one question.
 *
 *   node scripts/extra-build.js <manifest.json> [--now=ISO]
 *
 * It says no when neither house is scheduled to sit today (New York time), or nothing has been
 * updated since that release was synced. When it cannot tell (no session calendar for this year
 * yet, no sync time, or the API does not answer), it says yes: a build that was not needed costs
 * half an hour, a missed one a day.
 *
 * Prints one line with the reason, then "run=true" or "run=false". Needs NYS_LEGISLATION_API_KEY for the
 * question. Exit 0 either way, 1 when the manifest cannot be read. No npm install needed.
 */

import { readFileSync } from "node:fs";
import { createApiClient } from "./lib/api-client.js";
import { isMain } from "./lib/is-main.js";
import { nyWallTime, parseStoredSyncTime, rangeEnd } from "./lib/ny-time.js";

/** Whether `day` (YYYY-MM-DD) is a scheduled session day; null when that year's list is not there. */
export function isSessionDay(manifest, day) {
  const days = manifest?.session_days?.[day.slice(0, 4)];
  return Array.isArray(days) && days.length ? days.includes(day) : null;
}

/** { run, why }. `countUpdates(from, to)` gives the number of updates in a range of New York times. */
export async function decide(manifest, { now = new Date(), countUpdates }) {
  const day = nyWallTime(now).slice(0, 10);
  const sits = isSessionDay(manifest, day);
  if (sits === false) return { run: false, why: `${day} is not a session day` };
  const today = sits ? `${day} is a session day` : `no session calendar for ${day.slice(0, 4)} in ${manifest?.build_id}, so ${day} may be one`;
  try {
    const synced = parseStoredSyncTime(manifest.sync_state?.last_synced_at);
    if (!synced) throw new Error("the release has no sync time");
    const from = nyWallTime(synced);
    const n = await countUpdates(from, nyWallTime(rangeEnd(now)));
    if (n === 0) return { run: false, why: `${today}, but nothing was updated since ${from}` };
    return { run: true, why: Number.isInteger(n) ? `${today}; ${n} updates since ${from}` : `${today}; the API gave no count` };
  } catch (e) {
    return { run: true, why: `${today}; could not ask what changed (${e.message})` };
  }
}

async function main(args) {
  const file = args.find((a) => !a.startsWith("--"));
  const nowArg = args.find((a) => a.startsWith("--now="))?.slice(6);
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  const countUpdates = async (from, to) => {
    const api = createApiClient({ apiKey: process.env.NYS_LEGISLATION_API_KEY });
    return (await api.get(`/updates/${from}/${to}`, { limit: 1 })).total;
  };
  const { run, why } = await decide(manifest, { ...(nowArg ? { now: new Date(nowArg) } : {}), countUpdates });
  console.log(why);
  console.log(`run=${run}`);
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`extra-build: ${e.message}`);
    process.exit(1);
  });
}
