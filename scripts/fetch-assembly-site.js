#!/usr/bin/env node
/**
 * scripts/fetch-assembly-site.js
 *
 * Reads Assembly committees, rosters, leadership, members, agendas, floor calendars, hearings and
 * the session calendar from nyassembly.gov into the local corpus (#98, #99, #100; part of #85).
 * The Senate's Open Legislation API has none of these for the Assembly, and the site shows only
 * the current state, so BetaNYC keeps its own history: scripts/lib/assembly-site-store.js.
 *
 * Every request goes through scripts/assembly/fetch.js: one at a time, at least 4 seconds apart
 * across processes, robots.txt obeyed, an honest User-Agent, and a stop at once on 403, 429 or a
 * robot check. Each part is all-or-nothing: every page of the part is read and parsed (each
 * parser checks its page's contract) before anything is written, and then it is written in one
 * transaction with sync_state.fetched_at_assembly_<part>. A part that fails writes nothing.
 *
 * Usage:
 *   node scripts/fetch-assembly-site.js --part=<part>[,<part>...] [--limit=N] [--refetch]
 *                                       [--expected-members=N]
 *
 * Parts, and the pages each reads (requests per run in brackets; robots.txt adds one per run):
 *   committees           /comm/                                                    [1]
 *   roster               /comm/ and each of the 39 standing committees'
 *                        /comm/?id=N&sec=membership                                [40]
 *   subcommittee-roster  /comm/ and each subcommittee's roster page                [40]
 *   leadership           /mem/leadership/                                          [1]
 *   members              /mem/  (district, name, page; emails are not kept)        [1]
 *   committee-hearings   /comm/ and each standing committee's &sec=hearings        [40]
 *   agendas              /leg/?sh=agen and each agenda not already stored          [1 + new]
 *   calendars            /leg/?sh=sked and each floor calendar version not already
 *                        stored, or posted again since                             [1 + new]
 *   hearings             /leg/?sh=hear (the joint public hearing calendar)        [1]
 *   session-calendar     /leg/calendar/                                            [1]
 * Groups: daily = agendas,calendars,hearings,session-calendar; weekly = daily plus committees,
 * roster,leadership,members,committee-hearings; monthly = weekly plus subcommittee-roster;
 * all = monthly. The /comm/ index is read once per run, however many parts need it.
 *
 *   --limit=N            read at most N detail pages per part (rosters, hearings tabs, agendas,
 *                        calendars). A limited part stores what it read but does not write its
 *                        fetched_at date, since it did not read the whole site.
 *   --refetch            read every agenda and calendar listed, even ones already stored
 *   --expected-members=N the number of seats filled on /mem/ (default 150; lower it after a
 *                        known vacancy, or the members part fails its contract)
 *
 * The corpus is NYS_CORPUS_DB or data/corpus.db, and must exist (scripts/fetch-data.js builds it).
 *
 * Exit codes: 0 every part worked; 1 a part failed (a page could not be read, or failed its
 * contract: the parsers need a look) and wrote nothing; 2 bad arguments or no corpus;
 * 3 the site answered 403, 429 or a robot check: every part stopped at once, nothing more was
 * asked of the site, and nothing from the stopped part was written.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AssemblyStopError, createAssemblyFetcher } from "./assembly/fetch.js";
import {
  AGENDA_INDEX_URL,
  CALENDAR_INDEX_URL,
  HEARING_CALENDAR_URL,
  SESSION_CALENDAR_URL,
  parseAgenda,
  parseAgendaIndex,
  parseAllOrNothing,
  parseCalendarIndex,
  parseCommitteeHearings,
  parseCommitteeIndex,
  parseCommitteeRoster,
  parseFloorCalendar,
  parseHearingCalendar,
  parseLeadership,
  parseMemberList,
  parseSessionCalendar,
} from "./assembly/parse/index.js";
import {
  agendaKey,
  calendarKey,
  ensureAssemblySchema,
  fetchedAtKey,
  storeAgendas,
  storeCommitteeHearings,
  storeCommittees,
  storeFloorCalendars,
  storeHearingCalendar,
  storeLeadership,
  storeMembersSite,
  storeRoster,
  storeSessionCalendar,
} from "./lib/assembly-site-store.js";
import { nyStamp } from "./lib/ny-time.js";
import { SCHEMA_VERSION } from "./lib/corpus-schema.js";

export const COMMITTEE_INDEX_URL = "https://nyassembly.gov/comm/";
export const LEADERSHIP_URL = "https://nyassembly.gov/mem/leadership/";
export const MEMBERS_URL = "https://nyassembly.gov/mem/";
export const rosterUrl = (id) => `https://nyassembly.gov/comm/?id=${id}&sec=membership`;
export const committeeHearingsUrl = (id) => `https://nyassembly.gov/comm/?id=${id}&sec=hearings`;

export const PART_GROUPS = {
  daily: ["agendas", "calendars", "hearings", "session-calendar"],
  weekly: ["agendas", "calendars", "hearings", "session-calendar", "committees", "roster", "leadership", "members", "committee-hearings"],
  monthly: ["agendas", "calendars", "hearings", "session-calendar", "committees", "roster", "leadership", "members", "committee-hearings", "subcommittee-roster"],
};
PART_GROUPS.all = PART_GROUPS.monthly;
export const PARTS = PART_GROUPS.monthly;

/** "--part=a,weekly" -> the parts, in the order PARTS lists them; throws on an unknown name. */
export function resolveParts(spec) {
  const want = new Set();
  for (const name of String(spec ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (PART_GROUPS[name]) PART_GROUPS[name].forEach((p) => want.add(p));
    else if (PARTS.includes(name)) want.add(name);
    else throw new Error(`unknown part "${name}": use ${[...PARTS, ...Object.keys(PART_GROUPS)].join(", ")}`);
  }
  if (want.size === 0) throw new Error("give --part=<part>[,<part>...]");
  return PARTS.filter((p) => want.has(p));
}

/**
 * Run the parts against an open corpus. Everything that touches the world is passed in.
 * @param {{ db: any, fetcher: { get(url: string): Promise<{ body: string|null }> }, parts: string[],
 *           limit?: number|null, refetch?: boolean, expectedMembers?: number, now?: () => Date,
 *           log?: (e: object) => void }} o
 * @returns {Promise<{ results: object[], stopped: AssemblyStopError|null, failed: number }>}
 */
export async function runAssemblySite(o) {
  const { db, fetcher, parts } = o;
  const limit = o.limit ?? null;
  const now = o.now ?? (() => new Date());
  const log = o.log ?? ((e) => console.log(JSON.stringify(e)));
  const emit = (event, fields) => log({ script: "fetch-assembly-site", event, at: nyStamp(now()), ...fields });
  ensureAssemblySchema(db);
  const pageCache = new Map(); // url -> html, so /comm/ is read once per run
  const get = async (url) => {
    if (pageCache.has(url)) return pageCache.get(url);
    const r = await fetcher.get(url);
    pageCache.set(url, r.body ?? "");
    return r.body ?? "";
  };
  const pages = async (urls) => {
    const out = [];
    for (const url of urls) out.push({ url, html: await get(url) });
    return out;
  };
  const capped = (list) => (limit !== null && list.length > limit ? { list: list.slice(0, limit), limited: true } : { list, limited: false });
  const committeeIndex = async () => parseCommitteeIndex(await get(COMMITTEE_INDEX_URL));
  const setState = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

  /** Each part: read and parse everything, then return a writer to run in the transaction. */
  const PART_RUN = {
    async committees() {
      const committees = await committeeIndex();
      return { pages: 1, write: (at) => storeCommittees(db, committees, { observedAt: at, sourceUrl: COMMITTEE_INDEX_URL }) };
    },
    async roster() { return rosterPart("Standing Committees"); },
    async "subcommittee-roster"() { return rosterPart("Subcommittees"); },
    async leadership() {
      const [leaders] = parseAllOrNothing(await pages([LEADERSHIP_URL]), parseLeadership);
      return { pages: 1, write: (at) => storeLeadership(db, leaders, { observedAt: at, sourceUrl: LEADERSHIP_URL }) };
    },
    async members() {
      const [members] = parseAllOrNothing(await pages([MEMBERS_URL]), (h) => parseMemberList(h, { expectedCount: o.expectedMembers }));
      return { pages: 1, write: (at) => storeMembersSite(db, members, { observedAt: at, sourceUrl: MEMBERS_URL }) };
    },
    async "committee-hearings"() {
      const { list, limited } = capped((await committeeIndex()).filter((c) => c.group === "Standing Committees"));
      const read = parseAllOrNothing(await pages(list.map((c) => committeeHearingsUrl(c.id))), parseCommitteeHearings);
      return {
        pages: list.length + 1, limited,
        write: (at) => sum(list.map((c, i) => storeCommitteeHearings(db, c.key, read[i], { observedAt: at, sourceUrl: committeeHearingsUrl(c.id) }))),
      };
    },
    async agendas() {
      const index = parseAgendaIndex(await get(AGENDA_INDEX_URL));
      const have = db.prepare("SELECT 1 FROM assembly_agendas WHERE key = ? LIMIT 1");
      const { list, limited } = capped(index.filter((e) => o.refetch || !have.get(agendaKey(e))));
      const read = parseAllOrNothing(await pages(list.map((e) => e.url)), parseAgenda);
      return {
        pages: list.length + 1, limited, listed: index.length,
        write: (at) => storeAgendas(db, list.map((entry, i) => ({ entry, agenda: read[i], url: entry.url })), { observedAt: at }),
      };
    },
    async calendars() {
      const index = parseCalendarIndex(await get(CALENDAR_INDEX_URL));
      const last = db.prepare("SELECT posted_at FROM assembly_floor_calendars WHERE key = ? ORDER BY version DESC LIMIT 1");
      const posted = (e) => (e.postedDate ? `${e.postedDate} ${e.postedTime ?? ""}`.trim() : null);
      const { list, limited } = capped(index.filter((e) => {
        if (o.refetch) return true;
        const row = last.get(calendarKey(e));
        return !row || row.posted_at !== posted(e);
      }));
      const read = parseAllOrNothing(await pages(list.map((e) => e.url)), parseFloorCalendar);
      return {
        pages: list.length + 1, limited, listed: index.length,
        write: (at) => storeFloorCalendars(db, list.map((entry, i) => ({ entry, calendar: read[i], url: entry.url })), { observedAt: at }),
      };
    },
    async hearings() {
      const [cal] = parseAllOrNothing(await pages([HEARING_CALENDAR_URL]), parseHearingCalendar);
      return { pages: 1, write: (at) => storeHearingCalendar(db, cal, { observedAt: at, sourceUrl: HEARING_CALENDAR_URL }) };
    },
    async "session-calendar"() {
      const [years] = parseAllOrNothing(await pages([SESSION_CALENDAR_URL]), parseSessionCalendar);
      return { pages: 1, write: (at) => storeSessionCalendar(db, years, { observedAt: at, sourceUrl: SESSION_CALENDAR_URL }) };
    },
  };

  async function rosterPart(group) {
    const { list, limited } = capped((await committeeIndex()).filter((c) => c.group === group));
    const subcommittee = group === "Subcommittees";
    const read = parseAllOrNothing(await pages(list.map((c) => rosterUrl(c.id))), (h) => parseCommitteeRoster(h, { subcommittee }));
    return {
      pages: list.length + 1, limited,
      write: (at) => sum(list.map((c, i) => storeRoster(db, c.key, read[i], { observedAt: at, sourceUrl: rosterUrl(c.id) }))),
    };
  }

  const results = [];
  let stopped = null;
  let failed = 0;
  for (const part of parts) {
    if (stopped) {
      results.push({ part, ok: false, skipped: true });
      continue;
    }
    const started = nyStamp(now());
    try {
      const run = await PART_RUN[part]();
      const counts = db.transaction(() => {
        const c = run.write(started);
        if (!run.limited) setState.run(fetchedAtKey(part), started);
        setState.run("schema_version", String(SCHEMA_VERSION));
        return c;
      })();
      const r = { part, ok: true, limited: Boolean(run.limited), ...(run.listed !== undefined ? { listed: run.listed } : {}), counts };
      results.push(r);
      emit("part-done", r);
    } catch (e) {
      if (e instanceof AssemblyStopError) {
        stopped = e;
        results.push({ part, ok: false, stopped: true, error: e.message });
        emit("stopped", { part, kind: e.kind, status: e.status, url: e.url, error: e.message });
        continue;
      }
      failed++;
      results.push({ part, ok: false, error: e.message, url: e.url ?? null });
      emit("part-failed", { part, error: e.message, url: e.url ?? null, check: e.check ?? null });
    }
  }
  return { results, stopped, failed };
}

function sum(tallies) {
  return tallies.reduce((a, t) => ({ added: a.added + t.added, changed: a.changed + t.changed, removed: a.removed + t.removed, same: a.same + t.same }),
    { added: 0, changed: 0, removed: 0, same: 0 });
}

// ─── CLI ──────────────────────────────────────────────────────────────────────

async function main(argv) {
  const getArg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  let parts;
  try {
    parts = resolveParts(getArg("part"));
  } catch (e) {
    console.error(`Error: ${e.message}`);
    return 2;
  }
  const num = (name) => {
    const v = getArg(name);
    if (v === undefined) return undefined;
    if (!/^\d+$/.test(v) || Number(v) < 1) throw new Error(`--${name} must be a whole number, 1 or more`);
    return Number(v);
  };
  let limit, expectedMembers;
  try {
    limit = num("limit") ?? null;
    expectedMembers = num("expected-members");
  } catch (e) {
    console.error(`Error: ${e.message}`);
    return 2;
  }
  const dbPath = process.env.NYS_CORPUS_DB ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data", "corpus.db");
  if (!existsSync(dbPath)) {
    console.error(`Error: Corpus database not found at ${dbPath}. Run scripts/fetch-data.js first to build it.`);
    return 2;
  }
  let Database;
  try {
    ({ default: Database } = await import("better-sqlite3"));
  } catch {
    console.error("Error: better-sqlite3 is not installed or failed to build on this machine: npm install better-sqlite3");
    return 2;
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const fetcher = createAssemblyFetcher({ onEvent: (e) => console.log(JSON.stringify(e)) });
  try {
    const { stopped, failed } = await runAssemblySite({ db, fetcher, parts, limit, refetch: argv.includes("--refetch"), expectedMembers });
    console.log(JSON.stringify({ script: "fetch-assembly-site", event: "done", at: nyStamp(new Date()), requests: fetcher.stats.requests, failed, stopped: stopped ? stopped.message : null }));
    return stopped ? 3 : failed ? 1 : 0;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
