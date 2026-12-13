/**
 * What the Senate's Open Legislation API does not carry for the Assembly, said in the answer
 * (#80, #84), with a link to the bill on nyassembly.gov, where it is published.
 *
 * - Votes: every vote record in the API is a Senate vote. bills.html documents `votes` ("Votes
 *   will be stored here if there are any") with only a Senate example and says nothing about the
 *   Assembly; checked against the data on 2026-12-12: none of the 1,276 vote records on 2025 bills
 *   is an Assembly vote, though 1,015 Assembly bills that session passed the Assembly.
 * - Sponsor memos: bills.html, `memo`: "The sponsor's memo which explains the bill. Only available
 *   for senate bills."
 *
 * The Assembly's bill page is https://nyassembly.gov/leg/?bn=<print number>&term=<session>, with
 * one flag per section (`Committee%26nbspVotes=Y`, `Floor%26nbspVotes=Y`, `Memo=Y`). The site
 * writes the print number with its letter and five digits (A06453, S06953: a Senate bill's page
 * shows the Assembly's votes on it), and `term` is the odd year a session starts. Both forms were
 * read on the site on 2026-12-12 (BetaNYC research notes).
 */
import { localPrintNo, sessionOf } from "./db.js";

/** The parts of a bill record these notes read (bills.html, "Get a single bill"). */
export type BillLike = {
  basePrintNo?: string;
  printNo?: string;
  session?: number;
  billType?: { chamber?: string } | null;
  status?: { statusType?: string } | null;
  // Typed loosely, as bills.ts types them; read through itemsOf.
  milestones?: unknown;
  actions?: unknown;
  votes?: unknown;
  betanyc?: Record<string, unknown>;
};

/** A vote record: a committee vote names its committee's chamber; each member carries one too. */
export type VoteLike = {
  committee?: { chamber?: string } | null;
  memberVotes?: { items?: Record<string, { items?: Array<{ chamber?: string }> }> } | null;
};

/** A list block's items (`{ items: [...] }`), or none. */
function itemsOf<T>(block: unknown): T[] {
  const items = (block as { items?: unknown } | null | undefined)?.items;
  return Array.isArray(items) ? (items as T[]) : [];
}

/** The sections of the Assembly's bill page these notes link to. */
const SECTIONS = {
  votes: "Committee%26nbspVotes=Y&Floor%26nbspVotes=Y",
  memo: "Memo=Y",
} as const;

/** The bill's page on nyassembly.gov, opened at a section, or null for a print number that is not
 * an Assembly (A) or Senate (S) bill, whose page form was not checked. */
export function nyassemblyBillUrl(printNo: string, sessionYear: number, section: keyof typeof SECTIONS): string | null {
  const m = /^([AS])(\d{1,5})$/.exec(localPrintNo(printNo));
  if (!m) return null;
  return `https://nyassembly.gov/leg/?bn=${m[1]}${m[2].padStart(5, "0")}&term=${sessionOf(sessionYear)}&${SECTIONS[section]}`;
}

/** An Assembly bill: the record says so, or, with no record, its print number starts with A. */
export function isAssemblyBill(bill: BillLike | null | undefined, printNo: string): boolean {
  const chamber = bill?.billType?.chamber;
  if (typeof chamber === "string") return chamber.toUpperCase() === "ASSEMBLY";
  return localPrintNo(bill?.basePrintNo ?? printNo).startsWith("A");
}

/** The record shows the bill in the Assembly: an Assembly status or milestone (IN_ASSEMBLY_COMM,
 * ASSEMBLY_FLOOR, PASSED_ASSEMBLY) or an action in the Assembly. */
export function hasAssemblyAction(bill: BillLike | null | undefined): boolean {
  if (!bill) return false;
  const assemblyStatus = (s?: string) => typeof s === "string" && s.toUpperCase().includes("ASSEMBLY");
  return (
    assemblyStatus(bill.status?.statusType) ||
    itemsOf<{ statusType?: string }>(bill.milestones).some((m) => assemblyStatus(m?.statusType)) ||
    itemsOf<{ chamber?: string }>(bill.actions).some((a) => a?.chamber?.toUpperCase() === "ASSEMBLY")
  );
}

/** The chamber a vote was taken in: its committee's, else its first member's. */
export function voteChamber(v: VoteLike): string | null {
  if (v?.committee?.chamber) return v.committee.chamber.toUpperCase();
  for (const group of Object.values(v?.memberVotes?.items ?? {})) {
    const c = group?.items?.[0]?.chamber;
    if (c) return c.toUpperCase();
  }
  return null;
}

/**
 * The note for a bill's votes (#80), or null. Given when the bill is an Assembly bill or has been
 * in the Assembly, so an empty list, or a list of Senate votes alone, is not read as "the Assembly
 * did not vote". It turns itself off when the votes already include an Assembly vote, so a later
 * source of Assembly votes (#85) needs no change here.
 */
export function assemblyVotesNote(
  bill: BillLike | null | undefined,
  votes: unknown,
  printNo: string,
  sessionYear: number
): string | null {
  const items = itemsOf<VoteLike>(votes);
  if (items.some((v) => voteChamber(v) === "ASSEMBLY")) return null;
  if (!isAssemblyBill(bill, printNo) && !hasAssemblyAction(bill)) return null;
  const url = nyassemblyBillUrl(bill?.basePrintNo ?? printNo, bill?.session ?? sessionYear, "votes");
  const what = items.length === 0
    ? "An empty vote list here does not mean the Assembly did not vote."
    : "The votes here are the Senate's only; the Assembly may have voted too.";
  return "The Senate's Open Legislation API carries Senate committee and floor votes only, not Assembly votes. " +
    `${what} The Assembly publishes its committee and floor votes on nyassembly.gov` +
    (url ? `: ${url}` : ".");
}

/** The note for an Assembly bill's sponsor memo (#84), or null for any other bill. */
export function assemblyMemoNote(bill: BillLike | null | undefined, printNo: string, sessionYear: number): string | null {
  if (!isAssemblyBill(bill, printNo)) return null;
  const url = nyassemblyBillUrl(bill?.basePrintNo ?? printNo, bill?.session ?? sessionYear, "memo");
  return "The Senate's Open Legislation API has sponsor memos for Senate bills only (its documentation says " +
    "the memo is \"Only available for senate bills\"), so this Assembly bill has none here. " +
    "The Assembly publishes the sponsor's memo on nyassembly.gov" + (url ? `: ${url}` : ".");
}

/** A bill with the notes that apply to it added as `betanyc.note` (get_bill), or as it was. */
export function withAssemblyNotes<T extends BillLike>(bill: T, printNo: string, sessionYear: number): T {
  const notes = [assemblyMemoNote(bill, printNo, sessionYear), assemblyVotesNote(bill, bill.votes, printNo, sessionYear)]
    .filter((n): n is string => Boolean(n));
  return notes.length ? { ...bill, betanyc: { ...(bill.betanyc ?? {}), note: notes.join(" ") } } : bill;
}
