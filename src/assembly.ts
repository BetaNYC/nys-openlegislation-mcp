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
import { textPage } from "./limits.js";
import { localPrintNo, sessionOf, type AssemblyBillData, type AssemblyVoteRow } from "./db.js";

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
  /** Set on the Assembly votes this server adds from nyassembly.gov (#95). */
  chamber?: string;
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
  if (typeof v?.chamber === "string") return v.chamber.toUpperCase();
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
  sessionYear: number,
  assemblyRead?: { read_at: string } | null
): string | null {
  const items = itemsOf<VoteLike>(votes);
  if (items.some((v) => voteChamber(v) === "ASSEMBLY")) return null;
  if (!isAssemblyBill(bill, printNo) && !hasAssemblyAction(bill)) return null;
  const url = nyassemblyBillUrl(bill?.basePrintNo ?? printNo, bill?.session ?? sessionYear, "votes");
  // BetaNYC read the bill's page and it showed no Assembly votes (#95): say that, with its date.
  if (assemblyRead) {
    return "The Senate's Open Legislation API carries Senate votes only. The bill's page on nyassembly.gov " +
      `showed no Assembly votes when BetaNYC read it on ${nyDate(assemblyRead.read_at)}` + (url ? `: ${url}` : ".");
  }
  const what = items.length === 0
    ? "An empty vote list here does not mean the Assembly did not vote."
    : "The votes here are the Senate's only; the Assembly may have voted too.";
  return "The Senate's Open Legislation API carries Senate committee and floor votes only, not Assembly votes. " +
    `${what} The Assembly publishes its committee and floor votes on nyassembly.gov` +
    (url ? `: ${url}` : ".");
}

/** Said first in the notes of a bill whose nyassembly.gov page this server's copy has not read
 * (#151), so a missing vote or memo reads as "not read yet", never as something asking will fetch. */
export const ASSEMBLY_NOT_READ =
  "This server has not read this bill's page on nyassembly.gov yet: the nightly build reads those pages, never when asked.";

/** The note for an Assembly bill's sponsor memo (#84), or null for any other bill. `readAt`: when
 * the copy read the bill's page and it showed no memo. */
export function assemblyMemoNote(bill: BillLike | null | undefined, printNo: string, sessionYear: number, readAt?: string | null): string | null {
  if (!isAssemblyBill(bill, printNo)) return null;
  const url = nyassemblyBillUrl(bill?.basePrintNo ?? printNo, bill?.session ?? sessionYear, "memo");
  if (readAt) {
    return "The Senate's Open Legislation API has sponsor memos for Senate bills only. The bill's page on nyassembly.gov " +
      `showed no sponsor's memo when BetaNYC read it on ${nyDate(readAt)}` + (url ? `: ${url}` : ".");
  }
  return "The Senate's Open Legislation API has sponsor memos for Senate bills only (its documentation says " +
    "the memo is \"Only available for senate bills\"), so this Assembly bill has none here. " +
    "The Assembly publishes the sponsor's memo on nyassembly.gov" + (url ? `: ${url}` : ".");
}

/** With full_text, for a bill whose Assembly memo the copy holds. */
const ASSEMBLY_MEMO_ELSEWHERE =
  "The Senate's Open Legislation API has sponsor memos for Senate bills only; the Assembly sponsor's memo, from " +
  "nyassembly.gov, is in get_bill without full_text.";

/**
 * A bill with the notes that apply to it added as `betanyc.note` (get_bill), or as it was. With
 * the corpus's Assembly data for the bill (#95, #96): an Assembly memo from nyassembly.gov
 * replaces the memo note (withAssemblyMemo adds the memo itself), and Assembly votes from
 * nyassembly.gov replace the votes note with one pointing to get_bill_votes. A page never read is
 * said first (ASSEMBLY_NOT_READ). `fullText`: the answer is the bill's text, which leaves the memo out.
 */
export function withAssemblyNotes<T extends BillLike>(bill: T, printNo: string, sessionYear: number, assembly?: AssemblyBillData | null, fullText = false): T {
  const hasMemo = Boolean(assembly?.memo) && isAssemblyBill(bill, printNo);
  const hasVotes = (assembly?.votes.length ?? 0) > 0;
  const notes = [
    !hasMemo ? assemblyMemoNote(bill, printNo, sessionYear, assembly?.read?.read_at)
      : fullText ? ASSEMBLY_MEMO_ELSEWHERE : null,
    hasVotes
      ? `The Assembly's committee and floor votes on this bill, from nyassembly.gov (read ${nyDate(assembly!.read?.read_at ?? assembly!.votes[0].read_at)}), are in get_bill_votes; the votes here are the Senate's.`
      : assemblyVotesNote(bill, bill.votes, printNo, sessionYear, assembly?.read),
  ].filter((n): n is string => Boolean(n));
  if (notes.length && !assembly?.read && !hasMemo && !hasVotes) notes.unshift(ASSEMBLY_NOT_READ);
  return notes.length ? { ...bill, betanyc: { ...(bill.betanyc ?? {}), note: notes.join(" ") } } : bill;
}

// ─── Assembly data from the corpus (nyassembly.gov, #95, #96) ─────────────────

/** A stored time (ISO, UTC) as its New York date, YYYY-MM-DD; the value itself if unreadable. */
export function nyDate(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}

/** The label every Assembly item carries: where it is from, when it was read, who collected it. */
export function assemblySource(readAt: string): string {
  return `from nyassembly.gov, read ${nyDate(readAt)}; BetaNYC collected this`;
}

/** What BetaNYC did to the Assembly data, said once per answer that has some. */
export const ASSEMBLY_DATA_NOTE =
  "Assembly votes and memos come from the bill's page on nyassembly.gov (New York State Assembly), not the " +
  "Senate's API: BetaNYC reads the page when the bill changes and keeps a copy, so each is as current as the read " +
  "date it gives. BetaNYC modified this data: it is reshaped from the page into records. Names and vote codes " +
  "are as the site prints them: names are short names cut at 15 characters; floor codes are Yes, No and ER (ER is " +
  "not defined on the site), committee codes Aye, Nay, Excused and others; remote: true is the site's mark for " +
  "voting by videoconference. memberId is given where exactly one Assembly member of the session has that short name.";

/** One stored Assembly vote in the shape of the API's vote records (bills.html, `votes`), with
 * `chamber: "ASSEMBLY"`, the caption's totals, and its source. Members are grouped by vote code. */
export function assemblyVoteItem(v: AssemblyVoteRow): Record<string, unknown> {
  const groups: Record<string, { items: Array<Record<string, unknown>>; size: number }> = {};
  for (const m of v.members) {
    const g = (groups[m.vote] ??= { items: [], size: 0 });
    g.items.push({ name: m.name, ...(m.member_id !== null ? { memberId: m.member_id } : {}), ...(m.remote ? { remote: true } : {}) });
    g.size++;
  }
  const floor = v.kind === "floor";
  return {
    chamber: "ASSEMBLY",
    voteType: floor ? "FLOOR" : "COMMITTEE",
    voteDate: v.vote_date,
    committee: floor ? null : { chamber: "ASSEMBLY", name: v.committee },
    ...(floor ? { label: v.label } : { chair: v.chair, action: v.action }),
    caption: floor ? { YEA: v.yeas, NAY: v.nays } : { AYE: v.yeas, NAY: v.nays },
    memberVotes: { items: groups, size: Object.keys(groups).length },
    betanyc: { source: assemblySource(v.read_at), source_url: v.source_url },
  };
}

/** The label on each Senate vote when an answer mixes both chambers. */
export const SENATE_VOTE_SOURCE = "from the Senate's Open Legislation API, asked just now";

/**
 * get_bill_votes' list: the API's Senate votes (each labeled), then the Assembly's from the
 * corpus, oldest first. Without Assembly votes the API's list is returned as it was.
 */
export function withAssemblyVotes<T extends { items?: unknown; size?: unknown; betanyc?: unknown }>(votes: T, assembly: AssemblyBillData | null): T {
  if (!assembly || assembly.votes.length === 0) return votes;
  const senate = itemsOf<Record<string, unknown>>(votes).map((v) => ({
    ...v,
    betanyc: { ...((v.betanyc as object) ?? {}), source: SENATE_VOTE_SOURCE },
  }));
  const items = [...senate, ...assembly.votes.map(assemblyVoteItem)];
  const betanyc = (votes.betanyc && typeof votes.betanyc === "object" ? votes.betanyc : {}) as Record<string, unknown>;
  return { ...votes, items, size: items.length, betanyc: { ...betanyc, assembly: ASSEMBLY_DATA_NOTE } } as T;
}

/** What BetaNYC did to an Assembly memo, said once in a get_bill answer that has one. */
export const ASSEMBLY_MEMO_NOTE =
  "The Assembly sponsor's memo comes from the bill's page on nyassembly.gov (New York State Assembly), not the " +
  "Senate's API, which has memos for Senate bills only. BetaNYC reads the page when the bill changes and keeps a " +
  "copy, so the memo is as current as its read date. BetaNYC modified this data: the text is taken out of the page " +
  "with its line breaks and headings; its words are unchanged.";

/** The first part of a memo get_bill gives, before fitBill shrinks it to fit. */
export const MEMO_CHARS = 8_000;
/** The least of a memo get_bill gives, however big the rest of the record is. */
export const MEMO_MIN_CHARS = 2_000;

/** One part of an Assembly memo as betanyc.assembly_memo gives it: `size` characters from
 * `offset`, how to get the next part (get_bill's memo_offset, #152), headings, and source. */
export function assemblyMemoBlock(memo: NonNullable<AssemblyBillData["memo"]>, offset: number, size: number): Record<string, unknown> {
  const { text, page } = textPage(memo.text, offset, size, "get_bill with memo_offset");
  const whole = page.characters_shown === page.characters_total;
  return {
    text,
    headings: memo.headings,
    ...(whole ? {} : { memo_offset: page.text_offset, next_memo_offset: page.next_text_offset }),
    characters_shown: page.characters_shown,
    characters_total: page.characters_total,
    ...(whole ? {} : { note: `${page.note} The whole memo is on the page linked in source_url.` }),
    source: assemblySource(memo.read_at),
    source_url: memo.source_url,
  };
}

/**
 * A bill with the Assembly sponsor's memo from the corpus under `betanyc.assembly_memo` (#96):
 * its first `size` characters, between MEMO_MIN_CHARS and MEMO_CHARS. Only for an Assembly bill,
 * and not with full_text (that view is the bill's text).
 */
export function withAssemblyMemo<T>(bill: T, assembly: AssemblyBillData | null, printNo: string, size: number): T {
  const memo = assembly?.memo;
  if (!memo || !bill || typeof bill !== "object" || !isAssemblyBill(bill as BillLike, printNo)) return bill;
  const max = Math.min(MEMO_CHARS, Math.max(MEMO_MIN_CHARS, size));
  const { betanyc: prior, ...rest } = bill as Record<string, unknown>;
  const betanyc = (prior && typeof prior === "object" ? prior : {}) as Record<string, unknown>;
  // betanyc first: the memo and the notes are what a reader needs before the long record.
  return { betanyc: { ...betanyc, assembly_memo: assemblyMemoBlock(memo, 0, max), assembly: ASSEMBLY_MEMO_NOTE }, ...rest } as T;
}
