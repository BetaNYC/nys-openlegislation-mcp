/**
 * The bills now in one committee (#131), an option of list_bills.
 *
 * A bill's record says where it is: `status.statusType` (IN_SENATE_COMM, IN_ASSEMBLY_COMM) and
 * `status.committeeName`, on summary rows too, so the local copy can answer for every bill of a
 * session. Checked 2026-12-31 on the 2025 session: the status names the committee of the bill's own last
 * referral for 17,860 of 17,864 bills in committee, and the live search gives the same counts.
 */
import { billSearchPath } from "./bills.js";
import { apiFetch, billUrl, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";
import { queryCorpus, sessionOf } from "./db.js";
import { normCommittee } from "./assemblySite.js";

type Obj = Record<string, any>;
export type House = "senate" | "assembly";
const STATUS: Record<House, { type: string; desc: string }> = {
  senate: { type: "IN_SENATE_COMM", desc: "In Senate Committee" },
  assembly: { type: "IN_ASSEMBLY_COMM", desc: "In Assembly Committee" },
};

export type CommitteeBills = { committee: string; items: Obj[]; total: number; held?: number; defeated?: number };

/** A few bills' records run the bill's number into the name ("Rules 9307c"). */
const plainName = (name: string): string => normCommittee(name).replace(/^rules \d+[a-z]?$/, "rules");

/** One bill as the list gives it: short, as a committee can hold hundreds. Its last action says if the
 * committee held or defeated it. */
export function committeeRow(bill: Obj, session: number): Obj {
  const last = ((bill.actions?.items ?? []) as Obj[]).at(-1);
  return {
    printNo: bill.printNo ?? bill.basePrintNo, title: bill.title ?? null, sponsor: bill.sponsor?.member?.shortName ?? null,
    status: bill.status?.statusDesc ?? null, statusDate: bill.status?.actionDate ?? null,
    ...(last ? { last_action: { date: last.date ?? null, text: last.text ?? null } } : {}),
    ...(bill.substitutedBy?.basePrintNo ? { substitutedBy: bill.substitutedBy.basePrintNo } : {}),
    url: billUrl(bill.session ?? session, bill.basePrintNo ?? bill.printNo),
  };
}

/** One page of the bills in a committee, latest move first, from the local copy. `names`: the committees
 * the copy has for that house, when none matches. Null when the copy has no bills of that session. */
export function localCommitteeBills(session: number, house: House, committee: string, limit: number, offset: number): Promise<CommitteeBills | { names: string[] } | null> {
  return queryCorpus((db) => {
    const year = sessionOf(session);
    if (!db.prepare("SELECT 1 FROM bills WHERE session_year = ? LIMIT 1").get(year)) return null;
    const { desc } = STATUS[house];
    const inBills = (db.prepare("SELECT DISTINCT committee AS name FROM bills WHERE session_year = ? AND status_desc = ? AND committee IS NOT NULL").all(year, desc) as Obj[]).map((r) => String(r.name));
    const roster = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'committees'").get()
      ? (db.prepare("SELECT name FROM committees WHERE session_year = ? AND chamber = ?").all(year, house.toUpperCase()) as Obj[]).map((r) => String(r.name)) : [];
    const mine = [...new Set([...inBills, ...roster])].filter((n) => plainName(n) === normCommittee(committee));
    if (!mine.length) return { names: [...new Set([...inBills, ...roster].filter((n) => plainName(n) === normCommittee(n)))].sort() };
    const where = `session_year = ? AND status_desc = ? AND committee IN (${mine.map(() => "?").join(",")})`;
    const args = [year, desc, ...mine];
    const lastAction = "json_extract(raw_json, '$.actions.items[#-1].text')";
    const n = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(${lastAction} LIKE 'HELD FOR CONSIDERATION%'), 0) AS held, COALESCE(SUM(${lastAction} LIKE 'DEFEATED IN%'), 0) AS defeated FROM bills WHERE ${where}`).get(...args) as Obj;
    const rows = db.prepare(`SELECT raw_json FROM bills WHERE ${where} ORDER BY json_extract(raw_json, '$.status.actionDate') DESC, substr(print_no, 1, 1) DESC, CAST(substr(print_no, 2) AS INTEGER) LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as Obj[];
    return { committee: mine.find((x) => plainName(x) === normCommittee(x)) ?? committee, items: rows.map((r) => committeeRow(JSON.parse(r.raw_json), year)), total: n.total, held: n.held, defeated: n.defeated };
  });
}

/** The same from the live search, for a session the copy does not have. */
export async function liveCommitteeBills(apiKey: ApiKey, session: number, house: House, committee: string, limit: number, offset: number): Promise<CommitteeBills> {
  const term = `status.statusType:"${STATUS[house].type}" AND status.committeeName:"${committee.replace(/["\\]/g, " ")}"`;
  const res = await apiFetch<PaginatedResult<{ result: Obj }>>(buildUrl(billSearchPath(sessionOf(session)), apiKey, { term, limit, offset, sort: "status.actionDate:DESC" }));
  return { committee, items: (res.items ?? []).map((i) => committeeRow(i.result, sessionOf(session))), total: res.total ?? 0 };
}

/** What the list means. `over`: that Legislature has ended. */
export const committeeBillsNote = (over: boolean): string =>
  "These are the bills whose latest place in the Legislature's record is this committee. A bill amended in committee stays here. One reported out " +
  "is not here, and one sent back is under the committee it was sent back to. When the other house's bill takes a bill's place, the one replaced " +
  "is not here unless its record still says so (substitutedBy). last_action says when the committee held a bill (HELD FOR CONSIDERATION) or " +
  "defeated it. get_bill has each bill's whole path." +
  (over ? " That Legislature is over: these bills went no further, and can come back only as new bills." : "");
