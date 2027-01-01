// scripts/lib/freshness.js
//
// How fresh each type of data in a corpus is, from its sync_state alone (#88), and the limits
// scripts/check-freshness.js holds each type to. Side-effect-free, so it is unit-tested
// hermetically (test/check-freshness.test.js). src/corpusDates.ts reads the same keys for the
// server's answers; a test keeps the two in step.
//
// The sync_state keys, all New York time with its offset (older copies: unmarked UTC):
//   fresh_at_<type>      sync.js: the end of the last sync window in which that type's feed
//                        had no failed item and followed on from the type's previous date.
//                        Types: bills, agendas, calendars, laws, floor_transcripts,
//                        hearing_transcripts.
//   fetched_at_<type>    fetch-data.js: when its last complete download of a type began.
//                        Types as fetch-data.js's --types names them: bills, laws, members,
//                        committees, agendas, calendars, transcripts (floor and hearing).
//   fetched_at_districts scripts/fetch-districts.js: when both district layers were last saved.
//   fetched_at_lobbying  scripts/fetch-lobbying.js: when the copy last matched COELIG's dataset.
//   last_synced_at       sync.js's watermark. It advances only when every feed of a window
//                        worked, so bills, agendas and calendars are at least that fresh (on
//                        a copy synced before 4.0.0 it is their only date).
//
// A type's date is the latest of its keys: a full download is as fresh as a sync.

import { parseStoredSyncTime, nyWallTime } from "./ny-time.js";

const DAY_MS = 86_400_000;

/** Every type a corpus holds, the sync_state keys that date it, and its limit in days. */
export const FRESHNESS_TYPES = [
  { type: "bills", label: "bills", keys: ["fresh_at_bills", "fetched_at_bills", "last_synced_at"], limit: "daily" },
  { type: "agendas", label: "agendas", keys: ["fresh_at_agendas", "fetched_at_agendas", "last_synced_at"], limit: "daily" },
  { type: "calendars", label: "calendars", keys: ["fresh_at_calendars", "fetched_at_calendars", "last_synced_at"], limit: "daily" },
  { type: "laws", label: "laws", keys: ["fresh_at_laws", "fetched_at_laws"], limit: "weekly-feed" },
  { type: "floor_transcripts", label: "floor transcripts", keys: ["fresh_at_floor_transcripts", "fetched_at_transcripts"], limit: "weekly-feed" },
  { type: "hearing_transcripts", label: "hearing transcripts", keys: ["fresh_at_hearing_transcripts", "fetched_at_transcripts"], limit: "weekly-feed" },
  { type: "members", label: "members", keys: ["fetched_at_members"], limit: "roster" },
  { type: "committees", label: "committees", keys: ["fetched_at_committees"], limit: "roster" },
  // scripts/fetch-districts.js (#102), weekly in the corpus build. Not tightened while a new
  // Legislature is seated: the shapes do not change then, and the names on them lag anyway.
  { type: "districts", label: "district shapes", keys: ["fetched_at_districts"], limit: "weekly-fetch" },
  // scripts/fetch-lobbying.js (#101), every corpus build: it writes the date when it downloads or
  // finds COELIG's dataset unchanged, so the date moves daily even though COELIG posts rarely.
  { type: "lobbying", label: "lobbying registrations", keys: ["fetched_at_lobbying"], limit: "weekly-fetch" },
  // scripts/fetch-state-sites.js (#301), daily. `watched`: the freshness watcher reports one that is stale, but it
  // does not stop a build: bills and votes must not wait for the Governor's website.
  { type: "executive_orders", label: "executive orders", keys: ["fetched_at_executive_orders"], limit: "weekly-fetch", watched: true },
  { type: "governor_news", label: "the Governor's news", keys: ["fetched_at_governor_news"], limit: "weekly-fetch", watched: true },
  { type: "assembly_news", label: "the Assembly's news", keys: ["fetched_at_assembly_news"], limit: "weekly-fetch", watched: true },
  { type: "state_holidays", label: "State holidays", keys: ["fetched_at_state_holidays"], limit: "weekly-fetch", watched: true },
];

/** The types sync.js refreshes from an update feed, and so writes fresh_at_<type> for. */
export const SYNCED_TYPES = FRESHNESS_TYPES.filter((t) => t.keys[0].startsWith("fresh_at_")).map((t) => t.type);

export const freshAtKey = (type) => `fresh_at_${type}`;

/** The date of one type: the latest of its keys. { at: Date|null, key, value }. */
export function typeDate(type, state) {
  const def = FRESHNESS_TYPES.find((t) => t.type === type);
  if (!def) throw new Error(`unknown corpus type ${type}`);
  let best = { at: null, key: null, value: null };
  for (const key of def.keys) {
    const value = state?.[key];
    const at = parseStoredSyncTime(value);
    if (at && (!best.at || at > best.at)) best = { at, key, value };
  }
  return best;
}

/**
 * True during the weeks a new Legislature is seated: January 1 to February 15 of an odd year,
 * in New York. Members and committees change most then, so their limit tightens.
 */
export function inSeatingWindow(now) {
  const [y, m, d] = nyWallTime(now).slice(0, 10).split("-").map(Number);
  return y % 2 === 1 && (m === 1 || (m === 2 && d <= 15));
}

/** Days after which a type is stale (#88). */
export function limitDays(type, now) {
  const def = FRESHNESS_TYPES.find((t) => t.type === type);
  if (!def) throw new Error(`unknown corpus type ${type}`);
  if (def.limit === "daily") return 2; // bills, agendas, calendars: the feed is read daily
  if (def.limit === "weekly-feed") return 3; // laws and transcripts: checked daily, even when empty
  if (def.limit === "weekly-fetch") return 9; // district shapes (weekly) and lobbying (daily check)
  return inSeatingWindow(now) ? 2 : 9; // members, committees: weekly re-fetch, daily while seating
}

/** One row per type: { type, label, date, key, ageDays, limitDays, ok }, and whether all but the `watched` ones are ok. */
export function checkFreshness(state, now = new Date()) {
  const rows = FRESHNESS_TYPES.map(({ type, label, watched }) => {
    const { at, key, value } = typeDate(type, state);
    const limit = limitDays(type, now);
    const ageDays = at ? (now.getTime() - at.getTime()) / DAY_MS : null;
    return { type, label, date: value, key, ageDays, limitDays: limit, ok: ageDays !== null && ageDays <= limit, ...(watched ? { watched } : {}) };
  });
  return { ok: rows.every((r) => r.ok || r.watched), rows };
}
