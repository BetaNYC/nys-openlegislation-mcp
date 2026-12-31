/**
 * Answers from BetaNYC's copy of nyassembly.gov (#98, #99, #100; part of #85).
 *
 * The Senate's Open Legislation API has no Assembly committees, rosters, agendas or floor
 * calendars, and no public hearing until its transcript is out. scripts/fetch-assembly-site.js
 * reads them from nyassembly.gov into the local corpus (tables in scripts/lib/assembly-site-store.js),
 * keeping every version it read, since the site shows only the current state. This module reads
 * those tables. The server never fetches nyassembly.gov itself.
 *
 * What the site does not have, said in the answers: no party, vice chair or ranking member on a
 * committee page; agendas, floor calendars and hearings only while they are posted (the copy has
 * what BetaNYC read while they were); the joint hearing calendar lists Senate hearings only when
 * they reach it.
 */
import { queryCorpus, getSyncState, sessionOf } from "./db.js";
import type { ChangedByBetanyc } from "./betanyc-tools.js";

/** The source line of every answer from the copy. */
export const ASSEMBLY_SITE_SOURCE = {
  sourceName: "nyassembly.gov",
  publisher: "New York State Assembly",
  sourceUrl: "https://nyassembly.gov/leg/",
} as const;

/** What BetaNYC did to it (about_data's "assembly-site" source says the same). */
export const ASSEMBLY_SITE_CHANGES: ChangedByBetanyc = {
  kind: "modified-by-betanyc",
  detail: "collected by BetaNYC from nyassembly.gov pages (rosters weekly; agendas, floor calendars, hearings and " +
    "session days daily) and reshaped into records, keeping each version it read because the site shows only the " +
    "current state; email addresses are left out",
};

export const ASSEMBLY_SITE_CAVEAT =
  "nyassembly.gov shows only what is current; this copy is what BetaNYC read on the date given. Check anything important at nyassembly.gov.";

/** What the committee pages lack, said on every committee answer (#98). */
export const NO_PARTY_NOTE =
  "The site lists each committee's chair and members only: it gives no party, vice chair or ranking member, so neither does this answer.";

/** The parts scripts/fetch-assembly-site.js reads (ASSEMBLY_PARTS there; a test keeps them equal). */
export const ASSEMBLY_SITE_PARTS = [
  "committees", "roster", "leadership", "members", "agendas", "calendars", "hearings", "committee-hearings", "session-calendar",
] as const;

/** sync_state key for a part (the same as scripts/lib/assembly-site-store.js fetchedAtKey). */
export const fetchedAtKey = (part: string): string => `fetched_at_assembly_${part.replace(/-/g, "_")}`;

/** The date a part was last read whole, or null. */
export async function partDate(part: string): Promise<string | null> {
  return (await getSyncState())?.[fetchedAtKey(part)] ?? null;
}

/** A committee's name without "Committee on" before it or "Committee" after it. */
export const bareCommittee = (s: string): string => s
  .replace(/^\s*(?:joint\s*--\s*)?(?:new york state\s+)?(?:assembly\s+)?(?:standing\s+)?(?:committee|subcommittee)\s+on\s+/i, "")
  .replace(/\s+committee\s*$/i, "");

/** "Science & Technology", "Committee on Codes", "codes" -> one comparable form. */
export function normCommittee(s: string): string {
  return bareCommittee(String(s).toLowerCase().replace(/&/g, " and "))
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Site print number and amendment -> the API's form: A01755 + B -> A1755B, E01625 -> E1625. */
export function apiPrintNo(siteNo: string, amendment?: string | null): string {
  const m = /^([A-Z])0*(\d+)$/.exec(String(siteNo).toUpperCase());
  const base = m ? `${m[1]}${m[2]}` : String(siteNo).toUpperCase();
  return `${base}${amendment ?? ""}`;
}

type Row = Record<string, any>;

/** The latest version of every key of a versioned table, not removed. */
const CURRENT = (table: string, where = "") =>
  `SELECT t.* FROM ${table} t WHERE t.version = (SELECT MAX(version) FROM ${table} u WHERE u.key = t.key) AND t.removed = 0 ${where}`;

/** Whether a part of the site was read during a session: what it says is not evidence about any other. */
export function siteReadIn(db: any, part: string, year: number): boolean {
  const last = (db.prepare("SELECT value FROM sync_state WHERE key = ?").get(`fetched_at_assembly_${part}`) as { value: string } | undefined)?.value;
  const versions = db.prepare(`SELECT DISTINCT observed_at AS at FROM assembly_${part}`).all() as { at: string | null }[];
  return [last, ...versions.map((r) => r.at)].some((at) => at && sessionOf(Number(at.slice(0, 4))) === year);
}
/** The latest version of every key as of a session's end, not removed. The parameter is asOfEnd(year). */
export const AS_OF = (table: string, where = "") =>
  `SELECT t.* FROM ${table} t WHERE t.version = (SELECT MAX(version) FROM ${table} u WHERE u.key = t.key AND u.observed_at < ?) AND t.removed = 0 ${where}`;
export const asOfEnd = (year: number): string => `${year + 2}-01-01`;

const tableExists = (db: any, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

const GROUP_ORDER = ["Standing Committees", "Subcommittees", "Legislative Commissions", "Task Forces and Other Entities"];

export type AssemblyCommittee = {
  key: string;
  id: number;
  name: string;
  group: string;
  url: string;
  chairs: { role: string; name: string }[];
};

function committeeOf(r: Row): AssemblyCommittee {
  const raw = JSON.parse(r.raw_json);
  return {
    key: r.key,
    id: r.committee_id,
    name: r.name,
    group: r.grp,
    url: `https://nyassembly.gov/comm/?id=${r.committee_id}`,
    chairs: (raw.chairs ?? []).map((c: Row) => ({ role: c.role, name: c.name })),
  };
}

/** Every current committee, standing committees first, then by name; null when none are stored. */
export async function siteCommittees(): Promise<AssemblyCommittee[] | null> {
  const rows = await queryCorpus((db) => (tableExists(db, "assembly_committees") ? (db.prepare(CURRENT("assembly_committees")).all() as Row[]) : []));
  if (!rows || rows.length === 0) return null;
  return rows
    .map(committeeOf)
    .sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.name.localeCompare(b.name));
}

/** One committee by key (asm-comm-159), site id (159) or name (any case, & or and). */
export function findCommittee(list: AssemblyCommittee[], name: string): AssemblyCommittee | null {
  const q = name.trim();
  const id = /^(?:asm-comm-)?(\d+)$/i.exec(q);
  if (id) return list.find((c) => c.id === Number(id[1])) ?? null;
  const n = normCommittee(q);
  return list.find((c) => normCommittee(c.name) === n) ?? null;
}

/** Committee names that contain the words asked, to suggest when nothing matched. */
export function similarCommittees(list: AssemblyCommittee[], name: string, max = 5): string[] {
  const words = normCommittee(name).split(" ").filter((w) => w.length > 2);
  return list.filter((c) => words.some((w) => normCommittee(c.name).includes(w))).slice(0, max).map((c) => c.name);
}

/** A committee's current roster, and the changes BetaNYC has seen since it first read it. */
export async function siteRoster(key: string): Promise<{
  members: { name: string; district: number; role: string; firstSeenAt: string }[];
  changes: { observedAt: string; change: string; name: string; district: number; role: string }[];
  firstReadAt: string | null;
} | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_committee_members")) return null;
    const current = db.prepare(CURRENT("assembly_committee_members", "AND t.committee_key = ?") + " ORDER BY t.role = 'member', t.name").all(key) as Row[];
    const all = db.prepare("SELECT * FROM assembly_committee_members WHERE committee_key = ? ORDER BY observed_at, key, version").all(key) as Row[];
    if (all.length === 0) return null;
    const firstReadAt = all[0].observed_at;
    const wasRemoved = new Map<string, boolean>();
    const changes: { observedAt: string; change: string; name: string; district: number; role: string }[] = [];
    for (const r of all) {
      const prior = wasRemoved.get(r.key);
      wasRemoved.set(r.key, Boolean(r.removed));
      if (r.observed_at === firstReadAt) continue;
      const change = r.removed ? "removed" : prior === undefined || prior ? "added" : "changed";
      changes.push({ observedAt: r.observed_at, change, name: r.name, district: r.district, role: r.role });
    }
    // First seen by BetaNYC: the first version after the member's last removal from this committee.
    const since = new Map<string, string>();
    for (const r of all) {
      if (r.removed) since.delete(r.key);
      else if (!since.has(r.key)) since.set(r.key, r.observed_at);
    }
    return {
      members: current.map((r) => ({ name: r.name, district: r.district, role: r.role, firstSeenAt: since.get(r.key) ?? r.observed_at })),
      changes,
      firstReadAt,
    };
  });
}

/** Member counts of every committee whose roster is stored. */
export async function rosterCounts(): Promise<Map<string, number>> {
  const rows = await queryCorpus((db) =>
    tableExists(db, "assembly_committee_members")
      ? (db.prepare(`SELECT committee_key, COUNT(*) AS n FROM (${CURRENT("assembly_committee_members")}) GROUP BY committee_key`).all() as Row[])
      : []);
  return new Map((rows ?? []).map((r) => [r.committee_key, r.n]));
}

// ─── Meetings, hearings, calendars, session days ──────────────────────────────

export type ScheduleItem = Record<string, unknown> & { date: string | null; kind: string };

/** Assembly committee agendas in [from, to] (latest version of each), optionally one committee's. */
export async function siteAgendas(from: string, to: string, committee?: string): Promise<ScheduleItem[] | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_agendas")) return null;
    const rows = db.prepare(
      `SELECT * FROM assembly_agendas t WHERE t.version = (SELECT MAX(version) FROM assembly_agendas u WHERE u.key = t.key)
       AND t.meeting_date BETWEEN ? AND ? ORDER BY t.meeting_date, t.key`
    ).all(from, to) as Row[];
    const items = db.prepare("SELECT text, print_no FROM assembly_agenda_items WHERE agenda_key = ? AND version = ? ORDER BY seq");
    const want = committee ? normCommittee(committee) : null;
    return rows
      .filter((r) => !want || normCommittee(r.committee) === want)
      .map((r) => {
        const raw = JSON.parse(r.raw_json);
        return {
          kind: "assembly_committee_agenda",
          date: r.meeting_date,
          time: raw.time ?? null,
          committee: r.committee,
          chair: raw.chair ?? null,
          place: raw.place ?? null,
          items: (items.all(r.key, r.version) as Row[]).map((i) => (i.print_no ? { text: i.text, printNo: apiPrintNo(i.print_no) } : { text: i.text })),
          sourceUrl: r.source_url,
          firstReadAt: firstRead(db, "assembly_agendas", r.key),
        };
      });
  });
}

function firstRead(db: any, table: string, key: string): string | null {
  return (db.prepare(`SELECT MIN(observed_at) AS at FROM ${table} WHERE key = ?`).get(key) as Row | undefined)?.at ?? null;
}

/** "Assembly Standing Committee on Judiciary" -> "assembly"; a Senate committee -> "senate". */
function chamberOf(committee: string): "assembly" | "senate" | null {
  if (/\bsenate\b/i.test(committee)) return "senate";
  if (/\bassembly\b/i.test(committee)) return "assembly";
  return null;
}

/**
 * Public hearings in [from, to]: the joint hearing calendar (both chambers) and the Assembly
 * committees' hearings tabs, one entry per hearing (the same notice, by story id, is merged).
 * `committeeKey`/`committeeName` keep one Assembly committee's.
 */
export async function siteHearings(from: string, to: string, committeeKey?: string, committeeName?: string): Promise<ScheduleItem[] | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_hearings")) return null;
    const rows = db.prepare(
      `SELECT * FROM assembly_hearings t WHERE t.version = (SELECT MAX(version) FROM assembly_hearings u WHERE u.key = t.key)
       AND t.hearing_date BETWEEN ? AND ? ORDER BY t.hearing_date, t.source, t.key`
    ).all(from, to) as Row[];
    const want = committeeName ? normCommittee(committeeName) : null;
    const out: ScheduleItem[] = [];
    const byStory = new Map<number, ScheduleItem>();
    for (const r of rows) {
      const raw = JSON.parse(r.raw_json);
      let item: ScheduleItem;
      if (r.source === "calendar") {
        const committees: string[] = raw.committees ?? [];
        if (want && !committees.some((c) => chamberOf(c) !== "senate" && normCommittee(c) === want)) continue;
        const chambers = [...new Set(committees.map(chamberOf).filter(Boolean))] as string[];
        item = {
          kind: "public_hearing",
          date: r.hearing_date,
          time: raw.time || null,
          title: r.title,
          committees,
          chambers,
          place: raw.place || null,
          invitationOnly: Boolean(raw.invitationOnly),
          noticeUrl: raw.noticeUrl ?? null,
          listedOn: "joint public hearing calendar",
        };
      } else {
        if (committeeKey && r.committee_key !== committeeKey) continue;
        if (!committeeKey && want) continue;
        item = {
          kind: "public_hearing",
          date: r.hearing_date,
          title: r.title,
          committeeKey: r.committee_key,
          chambers: ["assembly"],
          noticeUrl: raw.noticeUrl ?? null,
          videoUrl: raw.videoUrl ?? null,
          listedOn: "Assembly committee hearings page",
        };
      }
      const story = r.story_id as number | null;
      if (story && byStory.has(story)) {
        const seen = byStory.get(story)!;
        for (const [k, v] of Object.entries(item)) if (seen[k] == null && v != null) seen[k] = v;
        continue;
      }
      if (story) byStory.set(story, item);
      out.push(item);
    }
    return out;
  });
}

/** Assembly floor calendars in [from, to] (latest version of each), with their bills' print numbers. */
export async function siteFloorCalendars(from: string, to: string): Promise<ScheduleItem[] | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_floor_calendars")) return null;
    const rows = db.prepare(
      `SELECT * FROM assembly_floor_calendars t WHERE t.version = (SELECT MAX(version) FROM assembly_floor_calendars u WHERE u.key = t.key)
       AND t.cal_date BETWEEN ? AND ? ORDER BY t.cal_date, t.calnum, t.calver`
    ).all(from, to) as Row[];
    const entries = db.prepare("SELECT print_no, amendment FROM assembly_floor_calendar_entries WHERE calendar_key = ? AND version = ? ORDER BY seq");
    return rows.map((r) => {
      const raw = JSON.parse(r.raw_json);
      const bills = (entries.all(r.key, r.version) as Row[]).map((e) => apiPrintNo(e.print_no, e.amendment));
      return {
        kind: "assembly_floor_calendar",
        date: r.cal_date,
        label: raw.label ?? null,
        number: raw.number ?? null,
        postedAt: r.posted_at,
        sections: raw.sections ?? [],
        billCount: bills.length,
        bills,
        sourceUrl: r.source_url,
      };
    });
  });
}

/** The latest session days for each year stored: { year: dates }. */
export async function sessionDays(): Promise<Map<number, string[]> | null> {
  const rows = await queryCorpus((db) =>
    tableExists(db, "legislature_session_days")
      ? (db.prepare(
          `SELECT year, date FROM legislature_session_days t
           WHERE t.version = (SELECT MAX(version) FROM legislature_session_days u WHERE u.year = t.year) ORDER BY date`
        ).all() as Row[])
      : []);
  if (!rows || rows.length === 0) return null;
  const out = new Map<number, string[]>();
  for (const r of rows) out.set(r.year, [...(out.get(r.year) ?? []), r.date]);
  return out;
}

/** True when the copy holds any nyassembly.gov schedule data (agendas, calendars, hearings or session days). */
export async function hasScheduleData(): Promise<boolean> {
  const s = await getSyncState();
  return ["agendas", "calendars", "hearings", "committee-hearings", "session-calendar"].some((p) => Boolean(s?.[fetchedAtKey(p)]));
}

/** The session years a [from, to] range of dates covers (for a session filter). */
export function sessionWindow(sessionYear: number): { from: string; to: string } {
  const s = sessionOf(sessionYear);
  return { from: `${s}-01-01`, to: `${s + 1}-12-31` };
}

/** The oldest of some dates (an answer is only as current as its oldest part), or null. */
export function oldest(dates: (string | null)[]): string | null {
  const known = dates.filter((d): d is string => Boolean(d));
  if (known.length === 0) return null;
  return known.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
}

/** The Assembly committees whose current roster (as BetaNYC last read it) lists this district's
 * member, with the role and the committee's link; null when no roster is stored. */
export async function siteCommitteesForDistrict(district: number): Promise<Array<{ name: string; group: string; role: string; url: string; firstSeenAt: string }> | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_committee_members") || !tableExists(db, "assembly_committees")) return null;
    const any = db.prepare("SELECT 1 FROM assembly_committee_members LIMIT 1").get();
    if (!any) return null;
    const rows = db.prepare(`SELECT m.role, m.observed_at, c.name, c.grp, c.committee_id FROM (${CURRENT("assembly_committee_members", "AND t.district = ?")}) m
      JOIN (${CURRENT("assembly_committees")}) c ON c.key = m.committee_key ORDER BY m.role = 'member', c.name`).all(district) as Row[];
    return rows.map((r) => ({ name: r.name, group: r.grp, role: r.role, url: `https://nyassembly.gov/comm/?id=${r.committee_id}`, firstSeenAt: r.observed_at }));
  });
}

/** The member's page on nyassembly.gov for a district, from the copy of the member list; null when not stored. */
export async function siteMemberPage(district: number): Promise<{ name: string; url: string } | null> {
  return queryCorpus((db) => {
    if (!tableExists(db, "assembly_members_site")) return null;
    const r = db.prepare(CURRENT("assembly_members_site", "AND t.district = ?")).get(district) as Row | undefined;
    return r?.url ? { name: r.name, url: r.url } : null;
  }).then((v) => v ?? null);
}
