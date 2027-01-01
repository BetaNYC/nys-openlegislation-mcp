/**
 * One bill, every number it goes by (#180).
 *
 * A Senate bill and its Assembly twin carry different numbers, and each house works on its own: the
 * committee and floor of the Senate heard S8646A, while a reader may only know A10221. The finder
 * searches every number of the bill, and says which number each part of an answer comes from.
 *
 * Two bills are the same bill when the Legislature's own record says so:
 * - `sameAs` on any amendment of either one (a full record: from the local copy, or live), or
 * - one was substituted for the other (`substitutedBy`, in summary rows too).
 * The links are followed both ways and more than once, because they are not always on both records:
 * A659 is the same as S9650 and was substituted by S450, and neither Senate record names the other.
 * Never a guess from titles or numbers.
 */
import { billUrl, type ApiKey } from "./api.js";
import { getBillForVotes } from "./bills.js";
import { localGetBill, queryCorpus, sessionOf } from "./db.js";
import { failure } from "./coverage.js";
import { isSummaryRecord } from "./detailLevel.js";
import { billNumber } from "./billDiscussion.js";
import { printsToFind } from "./floorBlocks.js";

type Obj = Record<string, any>;
export type RecordFrom = "local full" | "live" | "local summary" | "none";
export type FamilyMember = { base: string; chamber: "S" | "A"; number: string; bill: Obj | null; how: RecordFrom; /** Why the Senate's API did not give the full record, when it was asked. */ failed?: string };

/** The most numbers followed for one bill. The most any 2025-2026 bill has is three. */
export const FAMILY_MAX = 5;

/** The fullest bill record this server can get: the local copy's full row, else the live record
 * (no full text), else the local summary row (actions only). */
export async function billRecord(apiKey: ApiKey, printNo: string, session: number): Promise<Pick<FamilyMember, "bill" | "how" | "failed">> {
  const local = (await localGetBill(session, printNo)) as Obj | null;
  if (local && !isSummaryRecord(local)) return { bill: local, how: "local full" };
  let failed: string | undefined;
  if (apiKey) {
    try {
      return { bill: (await getBillForVotes(apiKey, sessionOf(session), printNo)) as unknown as Obj, how: "live" };
    } catch (err) {
      failed = failure(err); // and fall through to the summary row
    }
  }
  return { bill: local, how: local ? "local summary" : "none", ...(failed ? { failed } : {}) };
}

/** Per open corpus and session: base print number -> the numbers the copy ties to it, both ways.
 * Built once (about 0.15 s for a session of 25,000 bills) and dropped with the corpus it was read from. */
const linksOf = new WeakMap<object, Map<number, Map<string, Set<string>>>>();

function buildLinks(db: any, session: number): Map<string, Set<string>> {
  const links = new Map<string, Set<string>>();
  const tie = (a: string, b: string) => {
    for (const [x, y] of [[a, b], [b, a]]) links.set(x, (links.get(x) ?? new Set()).add(y));
  };
  const rows = [
    ...db.prepare(`SELECT base_print_no AS a, json_extract(raw_json, '$.substitutedBy.basePrintNo') AS b, json_extract(raw_json, '$.substitutedBy.session') AS y
      FROM bills WHERE session_year = ? AND raw_json LIKE '%"substitutedBy":{%'`).all(session),
    ...db.prepare(`SELECT bills.base_print_no AS a, json_extract(s.value, '$.basePrintNo') AS b, json_extract(s.value, '$.session') AS y
      FROM bills, json_each(bills.raw_json, '$.amendments.items') am, json_each(am.value, '$.sameAs.items') s
      WHERE bills.session_year = ? AND bills.raw_json LIKE '%"sameAs"%'`).all(session),
  ] as Array<{ a: string; b: string | null; y: number | null }>;
  for (const { a, b, y } of rows) {
    if (b && a !== b && (y === null || y === session) && billNumber(a) && billNumber(b)) tie(billNumber(a)!.base, billNumber(b)!.base);
  }
  return links;
}

/** The numbers the local copy ties to this one, or [] with no copy. */
export async function localTwins(base: string, session: number): Promise<string[]> {
  const found = await queryCorpus((db) => {
    let bySession = linksOf.get(db);
    if (!bySession) linksOf.set(db, (bySession = new Map()));
    let links = bySession.get(session);
    if (!links) bySession.set(session, (links = buildLinks(db, session)));
    return [...(links.get(base) ?? [])];
  });
  return found ?? [];
}

/** The bill asked for, first, then the same bill's other numbers, nearest first. */
export async function billFamily(apiKey: ApiKey, printNo: string, sessionIn: number): Promise<FamilyMember[]> {
  const session = sessionOf(sessionIn);
  const start = billNumber(printNo)!.base;
  const order = [start];
  const members: FamilyMember[] = [];
  for (let i = 0; i < order.length; i++) {
    const n = billNumber(order[i])!;
    const rec = await billRecord(apiKey, n.base, session);
    const bill = rec.bill;
    members.push({ ...n, ...rec });
    const near = [...printsToFind(bill ?? {}).map((p) => billNumber(p)?.base), ...(await localTwins(n.base, session))];
    for (const b of near) if (b && !order.includes(b) && order.length < FAMILY_MAX) order.push(b);
  }
  return members;
}

/** The page of the bill asked for on nysenate.gov, or null when no record of it was found. */
export const familyUrl = (members: FamilyMember[], session: number): string | null =>
  members[0].how === "none" ? null : billUrl(sessionOf(session), members[0].base);

/** Whether a missing twin could be the copy's fault: no full record of the bill, and none found. */
export const twinsUnknown = (members: FamilyMember[]) => members.length === 1 && (members[0].how === "local summary" || members[0].how === "none");

export const TWINS_UNKNOWN_NOTE =
  "Only this number was searched. The bill may have another number in the other house: this server has no full record of it here to say so.";

/** A line for each number whose full record the Senate's API was asked for and did not give, so what is
 * missing is never put down to the bill (or to a missing key). */
export const recordFailures = (members: FamilyMember[]): string[] =>
  members.filter((m) => m.failed).map((m) => m.failed === "HTTP 404" ? `The Senate's API has no bill ${m.base} in this session.` : `The Senate's API did not return the full record of ${m.base} (${m.failed}), so its votes, agendas and calendars` +
    `${m.how === "local summary" ? " (only its actions are known here)" : ""}, and any other number of the bill, may be missing. Ask again later.`);

/** What an answer that searched more than one number says about it. */
export const sameBillNote = (asked: string, others: string[]) =>
  `${asked} and ${others.join(", ")} are the same bill under different numbers (the Legislature's record lists ${others.length > 1 ? "them" : "it"} as "same as" ` +
  `or substituted). All were searched, in both houses. What comes from another number says so ("as ${others[0]}", or named_as).`;
