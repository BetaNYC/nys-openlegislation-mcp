/**
 * The bills now in one committee (#131), an option of list_bills.
 *
 * A bill's record says where it is: `status.statusType` (IN_SENATE_COMM, IN_ASSEMBLY_COMM) and
 * `status.committeeName`, on summary rows too, so the local copy can answer for every bill of a
 * session. Checked 2026-12-31 on the 2025 session: the status names the committee of the bill's own last
 * referral for 17,860 of 17,864 bills in committee, and the live search gives the same counts.
 */
import { billSearchPath, LATEST_FIRST } from "./bills.js";
import { apiFetch, billUrl, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";
import { queryCorpus, sessionOf } from "./db.js";
import { AS_OF, asOfEnd, bareCommittee, normCommittee, siteReadIn } from "./assemblySite.js";

type Obj = Record<string, any>;
export type House = "senate" | "assembly";
const STATUS: Record<House, { type: string; desc: string }> = {
  senate: { type: "IN_SENATE_COMM", desc: "In Senate Committee" },
  assembly: { type: "IN_ASSEMBLY_COMM", desc: "In Assembly Committee" },
};

export type CommitteeBills = { committee: string; items: Obj[]; total: number; held?: number; defeated?: number };

/** The Assembly's own site names one committee at more length than the bills' records do. */
const ALSO: Record<string, string> = { "economic development job creation commerce and industry": "economic development" };
/** A committee's name, however it is written. A few bills' records run the bill's number into it ("Rules 9307c"). */
export function plainName(name: string): string {
  const n = normCommittee(name).replace(/^rules \d+[a-z]?$/, "rules");
  return ALSO[n] ?? n;
}

const HELD = /^HELD FOR CONSIDERATION IN /i, DEFEATED = /^DEFEATED IN /i;
/** Each time this committee held or defeated the bill. A bill held in the first year is referred to the same
 * committee again in the second, so its last action does not say it. */
const stopsIn = (actions: Obj[], house: House, want: string): Obj[] => actions
  .filter((a) => String(a.chamber).toLowerCase() === house && (HELD.test(a.text) || DEFEATED.test(a.text)) && plainName(String(a.text).replace(HELD, "").replace(DEFEATED, "")) === want)
  .map((a) => ({ date: a.date ?? null, text: a.text }));

/** One bill as the list gives it: short, as a committee can hold hundreds. */
export function committeeRow(bill: Obj, session: number, house: House, want: string): Obj {
  const actions = (bill.actions?.items ?? []) as Obj[];
  const last = actions.at(-1);
  const stops = stopsIn(actions, house, want);
  return {
    printNo: bill.printNo ?? bill.basePrintNo, title: bill.title ?? null, sponsor: bill.sponsor?.member?.shortName ?? null,
    status: bill.status?.statusDesc ?? null, statusDate: bill.status?.actionDate ?? null,
    ...(last ? { last_action: { date: last.date ?? null, text: last.text ?? null } } : {}),
    ...(stops.length ? { held_or_defeated: stops } : {}),
    ...(bill.substitutedBy?.basePrintNo ? { substitutedBy: bill.substitutedBy.basePrintNo } : {}),
    url: billUrl(bill.session ?? session, bill.basePrintNo ?? bill.printNo),
  };
}

/** "Senate Committee on Codes" -> "Committee on Codes". Only the house asked about: assemblySite.ts tells the two
 * houses' hearings apart by that word, so it is not dropped there. */
const withoutHouse = (name: string, house: House): string => name.replace(new RegExp(`^\\s*(?:new york state\\s+)?${house}\\s+`, "i"), "");

/** One page of the bills in a committee, latest move first, from the local copy. `names`: the committees
 * the copy has for that house, when none matches. Null when the copy has no bills of that session. */
export function localCommitteeBills(session: number, house: House, committee: string, limit: number, offset: number): Promise<CommitteeBills | { names: string[] } | null> {
  return queryCorpus((db) => {
    const year = sessionOf(session);
    if (!db.prepare("SELECT 1 FROM bills WHERE session_year = ? LIMIT 1").get(year)) return null;
    const { desc } = STATUS[house];
    const inBills = (db.prepare("SELECT DISTINCT committee AS name FROM bills WHERE session_year = ? AND status_desc = ? AND committee IS NOT NULL").all(year, desc) as Obj[]).map((r) => String(r.name));
    const has = (table: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    // The rosters too, so a committee with no bills is 0 bills, never an unknown name.
    const senate = house === "senate" && has("committees") ? (db.prepare("SELECT name FROM committees WHERE session_year = ? AND chamber = 'SENATE'").all(year) as Obj[]).map((r) => String(r.name)) : [];
    // The site lists today's committees, so its roster is used only for the session it was read in: an older
    // session had other names, and 0 bills under today's name would be wrong. Its task forces, commissions and
    // subcommittees are never sent bills.
    const site = house === "assembly" && has("assembly_committees") && siteReadIn(db, "committees", year) ? (db.prepare(AS_OF("assembly_committees", "AND t.grp = 'Standing Committees' AND t.name IS NOT NULL")).all(asOfEnd(year)) as Obj[]).map((r) => String(r.name)) : [];
    const want = plainName(withoutHouse(committee, house));
    const mine = [...inBills, ...senate, ...site].filter((n) => plainName(n) === want);
    if (!mine.length) {
      // One name for each, as the bills write it when they do.
      const known = [...site, ...[...senate, ...inBills].filter((n) => plainName(n) === normCommittee(n))];
      return { names: [...new Map(known.map((n) => [plainName(n), n])).values()].sort() };
    }
    const where = `session_year = ? AND status_desc = ? AND committee IN (${mine.map(() => "?").join(",")})`;
    const args = [year, desc, ...mine];
    const stops = (db.prepare(`SELECT json_extract(raw_json, '$.actions.items') AS actions FROM bills WHERE ${where}`).all(...args) as Obj[]).map((r) => stopsIn(JSON.parse(r.actions ?? "[]"), house, want));
    const bills = (what: RegExp) => stops.filter((s) => s.some((a) => what.test(a.text))).length;
    const rows = db.prepare(`SELECT raw_json FROM bills WHERE ${where} ORDER BY json_extract(raw_json, '$.status.actionDate') DESC, substr(print_no, 1, 1) DESC, CAST(substr(print_no, 2) AS INTEGER) LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as Obj[];
    return { committee: mine.find((x) => plainName(x) === normCommittee(x)) ?? mine[0].replace(/^(rules) \d+[a-z]?$/i, "$1"), items: rows.map((r) => committeeRow(JSON.parse(r.raw_json), year, house, want)), total: stops.length, held: bills(HELD), defeated: bills(DEFEATED) };
  });
}

/** The same from the live search, for a session the copy does not have. The name must match whole: a phrase search for
 * "Education" would add Higher Education's bills. `names`: committees it may have meant, when none matches. */
export async function liveCommitteeBills(apiKey: ApiKey, session: number, house: House, committee: string, limit: number, offset: number): Promise<CommitteeBills | { names: string[] }> {
  const year = sessionOf(session);
  const asked = withoutHouse(committee, house);
  const want = plainName(asked);
  const said = bareCommittee(asked).trim().replace(/["\\]/g, " ").replace(/\s+/g, " ");
  if (!/[a-z0-9]/i.test(said)) return { names: [] }; // nothing to search for ("---", "&")
  // The records write every word with a capital ("Crime Victims, Crime And Correction").
  const titled = (want === normCommittee(said) ? said.replace(/&/g, " And ").replace(/\s+/g, " ") : want).toLowerCase().replace(/(^|\s)[a-z]/g, (c) => c.toUpperCase());
  const search = (name: string, size: number, from: number, sort = LATEST_FIRST) => apiFetch<PaginatedResult<{ result: Obj }>>(buildUrl(billSearchPath(year), apiKey,
    { term: `status.statusType:"${STATUS[house].type}" AND ${name}`, limit: size, offset: from, ...(sort ? { sort } : {}) }));
  let name = titled;
  let res = await search(titled === "Rules" ? 'status.committeeName:"Rules"' : `status.committeeName.keyword:("${titled}" OR "${said}")`, limit, offset);
  if (!res.total) {
    // In the search's own order, so the closest names come first. Small letters: NOT and AND are commands to it.
    const near = await search(`status.committeeName:(${said.toLowerCase().replace(/[^a-z0-9' ]/g, " ").trim()})`, 25, 0, "");
    const names = [...new Set((near.items ?? []).map((i) => String(i.result.status?.committeeName ?? "")).filter(Boolean))].sort();
    // The same name but for a comma or an apostrophe ("Womens Issues").
    const same = names.find((n) => plainName(n) === want);
    if (!same) return { names };
    name = same;
    res = await search(`status.committeeName.keyword:"${same}"`, limit, offset);
  }
  return { committee: name, items: (res.items ?? []).map((i) => committeeRow(i.result, year, house, want)), total: res.total ?? 0 };
}

/** What the list means. `over`: that Legislature has ended. */
export const committeeBillsNote = (over: boolean): string =>
  "These are the bills whose latest place in the Legislature's record is this committee. A bill amended in committee stays here. One reported out " +
  "is not here, and one sent back is under the committee it was sent back to. When the other house's bill takes a bill's place, the one replaced " +
  "is not here unless its record still says so (substitutedBy). held_or_defeated on a bill gives each time this committee held it " +
  "(HELD FOR CONSIDERATION IN) or defeated it (DEFEATED IN) this session; a later action can follow, as a bill held in the first year is referred again in " +
  "the second. held_for_consideration and defeated_in_committee, when given, count those bills in the whole list. get_bill has each bill's whole path." +
  (over ? " That Legislature is over: these bills went no further, and can come back only as new bills." : "");
