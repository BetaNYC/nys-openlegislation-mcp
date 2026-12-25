/**
 * get_bill in one answer (#152).
 *
 * A bill with several versions repeats its whole cosponsor list, as full member records, in each
 * one: A6453B (2025) was 34,292 bytes, over ANSWER_BUDGET, and the size backstop cut away what the
 * reader needed. Here the bulk shrinks, a step at a time and only as far as needed, and
 * betanyc.left_out names each thing that shrank. The bill's identity, status, substitution,
 * same-as bills, BetaNYC's notes and the sponsor's memo are never what is cut; a long memo comes in
 * parts, read with memo_offset.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AssemblyBillData } from "./db.js";
import { MEMO_CHARS, MEMO_MIN_CHARS, assemblyMemoBlock, ASSEMBLY_MEMO_NOTE, isAssemblyBill, withAssemblyMemo, type BillLike } from "./assembly.js";
import { ANSWER_BUDGET, VOTE_MEMBER_FIELDS, byteLength, textPage } from "./limits.js";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** How a caller asks for the next part of a memo. */
export const MEMO_AGAIN = "get_bill with memo_offset";

/** How far a bill record is shrunk. */
export type BillTrim = {
  /** The most cosponsors, and multisponsors, listed for the active version. */
  sponsors: number;
  /** The most items of the bill's history lists; Infinity keeps them whole. */
  history: number;
  /** The last step: other versions by identity only, long texts shortened, related laws left out. */
  outline: boolean;
};

/** The fewest sponsors listed before the bill's history is cut too. */
const SHORT_LIST = 10;
/** The longest text (summary, law code, approval message) the last step keeps whole. */
const OUTLINE_TEXT_CHARS = 600;

const SPONSOR_LISTS = [["coSponsors", "cosponsors"], ["multiSponsors", "multisponsors"]] as const;
const HISTORY_LISTS = [
  ["actions", "actions"], ["milestones", "milestones"], ["votes", "votes"], ["pastCommittees", "past committees"],
  ["previousVersions", "earlier sessions' versions"], ["committeeAgendas", "committee agendas"],
  ["calendars", "calendars"], ["vetoMessages", "veto messages"],
] as const;
/** These run oldest first, so a cut keeps the end. */
const OLDEST_FIRST = new Set(["actions", "milestones", "votes"]);

function who(m: unknown): unknown {
  if (!isObj(m)) return m;
  const o: Obj = {};
  for (const k of VOTE_MEMBER_FIELDS) if (k in m) o[k] = m[k];
  return o;
}

const itemsIn = (v: unknown): unknown[] => (isObj(v) && Array.isArray(v.items) ? v.items : []);
const sizeOf = (v: Obj): unknown => (typeof v.size === "number" ? v.size : itemsIn(v).length);
const versionName = (v: string) => (v === "" ? "original" : v);

/** The active version of a bill record, or null. */
function activeVersion(bill: Obj): { key: string; version: Obj } | null {
  const key = typeof bill.activeVersion === "string" ? bill.activeVersion : "";
  const items = isObj(bill.amendments) && isObj(bill.amendments.items) ? bill.amendments.items : {};
  return isObj(items[key]) ? { key, version: items[key] } : null;
}

/** The longest sponsor list of the active version. */
export function longestSponsorList(bill: unknown): number {
  const a = isObj(bill) ? activeVersion(bill) : null;
  return a ? Math.max(...SPONSOR_LISTS.map(([k]) => itemsIn(a.version[k]).length)) : 0;
}

/** Every text over OUTLINE_TEXT_CHARS shortened, except what a reader must have whole. */
function shortenTexts(v: unknown, cut: Set<string>, key = ""): unknown {
  if (typeof v === "string") {
    if (v.length <= OUTLINE_TEXT_CHARS || key === "memo") return v;
    cut.add(key);
    return `${v.slice(0, OUTLINE_TEXT_CHARS)}…`;
  }
  if (Array.isArray(v)) return v.map((x) => shortenTexts(x, cut, key));
  if (!isObj(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "betanyc" ? x : shortenTexts(x, cut, k)]));
}

/** A bill record (billRecord's default view) shrunk as `trim` says, with each cut named in betanyc.left_out. */
export function trimBill<T>(bill: T, trim: BillTrim): T {
  if (!isObj(bill)) return bill;
  let out: Obj = { ...bill };
  const left: string[] = [];
  const active = activeVersion(bill);

  if (isObj(bill.amendments) && isObj(bill.amendments.items)) {
    const versions: Obj = {};
    const others: string[] = [];
    const short: string[] = [];
    let listed = false;
    for (const [v, a] of Object.entries(bill.amendments.items)) {
      if (!isObj(a)) { versions[v] = a; continue; }
      const isActive = v === active?.key;
      let copy: Obj = { ...a };
      if (!isActive && trim.outline) {
        copy = {};
        for (const k of ["printNo", "version", "publishDate", "sameAs", "coSponsors", "multiSponsors"]) if (k in a) copy[k] = a[k];
      }
      if (trim.outline) delete copy.relatedLaws;
      let had = false;
      for (const [k, label] of SPONSOR_LISTS) {
        const list = a[k];
        const items = itemsIn(list);
        if (!isObj(list) || !items.length) continue;
        had = true;
        if (!isActive) { copy[k] = { size: sizeOf(list) }; continue; }
        listed = true;
        copy[k] = { ...list, items: items.slice(0, trim.sponsors).map(who), size: sizeOf(list) };
        if (items.length > trim.sponsors) short.push(`the first ${trim.sponsors} of ${items.length} ${label}`);
      }
      if (!isActive && had) others.push(versionName(v));
      versions[v] = copy;
    }
    out.amendments = { ...bill.amendments, items: versions };
    if (listed) {
      left.push(`To fit one answer, each cosponsor and multisponsor of the active version (${versionName(active!.key)}) is given by ` +
        `${VOTE_MEMBER_FIELDS.join(", ")} only` + (short.length ? `, and only ${short.join(" and ")} are listed (size is the full count)` : "") + ".");
    }
    if (others.length) left.push(`To fit one answer, cosponsors and multisponsors of other versions (${others.join(", ")}) are given as a count (size), not listed.`);
    if (short.length || others.length) left.push("The bill's page (url) has every version's sponsors.");
    if (trim.outline) left.push("To fit one answer, related laws are left out, and versions other than the active one give only their print number, date, same-as bills and sponsor counts.");
  }
  if (Array.isArray(itemsIn(bill.additionalSponsors)) && itemsIn(bill.additionalSponsors).length) {
    out.additionalSponsors = { ...(bill.additionalSponsors as Obj), items: itemsIn(bill.additionalSponsors).map(who) };
  }

  if (Number.isFinite(trim.history)) {
    const cuts: string[] = [];
    for (const [k, label] of HISTORY_LISTS) {
      const items = itemsIn(bill[k]);
      if (items.length <= trim.history) continue;
      const latest = OLDEST_FIRST.has(k);
      out[k] = { ...(bill[k] as Obj), items: latest ? items.slice(-trim.history) : items.slice(0, trim.history) };
      cuts.push(`the ${latest ? "latest" : "first"} ${trim.history} of ${items.length} ${label}`);
    }
    if (cuts.length) left.push(`To fit one answer, only these are listed: ${cuts.join("; ")}. The bill's page (url) has the rest.`);
  }
  if (trim.outline) {
    const cut = new Set<string>();
    out = shortenTexts(out, cut) as Obj;
    if (cut.size) left.push(`To fit one answer, texts over ${OUTLINE_TEXT_CHARS} characters are shortened, ending in …: ${[...cut].join(", ")}.`);
  }
  if (!left.length) return bill;
  const betanyc = isObj(bill.betanyc) ? bill.betanyc : {};
  const before = Array.isArray(betanyc.left_out) ? betanyc.left_out : [];
  return { ...out, betanyc: { ...betanyc, left_out: [...before, ...left] } } as T;
}

/** The active version's own memo (the API has one for Senate bills only) cut to its first `size`
 * characters, saying how to get the rest. A shorter memo is left as it is. */
function firstOfMemo<T>(bill: T, size: number): T {
  const active = isObj(bill) ? activeVersion(bill) : null;
  if (!isObj(bill) || !active || typeof active.version.memo !== "string" || active.version.memo.length <= size) return bill;
  const { text, page } = memoPart(active.version.memo, 0, size);
  const amendments = bill.amendments as Obj;
  const betanyc = isObj(bill.betanyc) ? bill.betanyc : {};
  return {
    ...bill,
    amendments: { ...amendments, items: { ...(amendments.items as Obj), [active.key]: { ...active.version, memo: text } } },
    betanyc: { ...betanyc, memo_page: page },
  } as T;
}

/** One part of a memo; the page names memo_offset, not text_offset, as its own fields. */
function memoPart(memo: string, offset: number, size: number) {
  const { text, page } = textPage(memo, offset, size, MEMO_AGAIN);
  return {
    text,
    page: {
      memo_offset: page.text_offset, characters_shown: page.characters_shown, characters_total: page.characters_total,
      next_memo_offset: page.next_text_offset, note: page.note,
    },
  };
}

/** What get_bill says when asked for a memo the record does not have. */
export const NO_MEMO_NOTE = "This server has no sponsor's memo for this bill.";

/**
 * get_bill with memo_offset: the bill's identity and one part of its sponsor's memo, `size`
 * characters from `offset`. An Assembly bill's memo is nyassembly.gov's, from the local copy; a
 * Senate bill's is the active version's, from the API's record. With no memo, a note says so,
 * beside the note that links where the Assembly publishes it.
 */
export function memoView(bill: unknown, assembly: AssemblyBillData | null, printNo: string, offset: number, size: number): unknown {
  if (!isObj(bill)) return bill;
  const keep: Obj = {};
  for (const k of ["basePrintNo", "session", "basePrintNoStr", "printNo", "title", "activeVersion", "year", "url"]) if (k in bill) keep[k] = bill[k];
  const betanyc = isObj(bill.betanyc) ? bill.betanyc : {};
  const left_out = ["Only the bill's identity and its sponsor's memo are given here; call get_bill without memo_offset for the rest of the record."];
  if (assembly?.memo && isAssemblyBill(bill as BillLike, printNo)) {
    return { ...keep, betanyc: { ...betanyc, assembly_memo: assemblyMemoBlock(assembly.memo, offset, size), assembly: ASSEMBLY_MEMO_NOTE, left_out } };
  }
  const active = activeVersion(bill);
  if (active && typeof active.version.memo === "string" && active.version.memo.trim()) {
    const { text, page } = memoPart(active.version.memo, offset, size);
    const version: Obj = {};
    for (const k of ["printNo", "version", "publishDate"]) if (k in active.version) version[k] = active.version[k];
    return { ...keep, amendments: { items: { [active.key]: { ...version, memo: text } }, size: 1 }, betanyc: { ...betanyc, memo_page: page, left_out } };
  }
  return { ...keep, betanyc: { ...betanyc, memo_note: NO_MEMO_NOTE, left_out } };
}

const bytesOf = (r: CallToolResult) => byteLength(r.content.map((c) => (c.type === "text" ? c.text : "")).join(""));

/** The most of `lo`..`hi` for which `fits` holds, given it holds for `lo`. */
async function most(lo: number, hi: number, fits: (n: number) => Promise<boolean>): Promise<number> {
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (await fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The get_bill answer that fits ANSWER_BUDGET with the least left out. `bill` is billRecord's
 * default view. In order: the record as it is; sponsors by who they are, for the active version
 * only; fewer of them; the history lists cut; the outline; and last, a shorter first part of the
 * memo. `render` builds the answer, or gives null, which is passed on.
 */
export async function fitBill(
  bill: unknown, assembly: AssemblyBillData | null, printNo: string, render: (record: unknown) => Promise<CallToolResult | null>
): Promise<CallToolResult | null> {
  const make = (trim: BillTrim | null, memo: number) =>
    render(withAssemblyMemo(firstOfMemo(trim ? trimBill(bill, trim) : bill, memo), assembly, printNo, memo));
  const fits = (r: CallToolResult | null) => !r || bytesOf(r) <= ANSWER_BUDGET;

  let r = await make(null, Infinity);
  if (fits(r)) return r;
  const all: BillTrim = { sponsors: Infinity, history: Infinity, outline: false };
  r = await make(all, MEMO_CHARS);
  if (fits(r)) return r;
  if (fits(await make({ ...all, sponsors: SHORT_LIST }, MEMO_CHARS))) {
    const n = await most(SHORT_LIST, Math.max(SHORT_LIST, longestSponsorList(bill)), async (k) => fits(await make({ ...all, sponsors: k }, MEMO_CHARS)));
    return make({ ...all, sponsors: n }, MEMO_CHARS);
  }
  r = await make({ sponsors: SHORT_LIST, history: SHORT_LIST, outline: false }, MEMO_CHARS);
  if (fits(r)) return r;
  const outline: BillTrim = { sponsors: 5, history: 5, outline: true };
  r = await make(outline, MEMO_CHARS);
  if (fits(r)) return r;
  const size = await most(MEMO_MIN_CHARS, MEMO_CHARS, async (n) => fits(await make(outline, n)));
  return make(outline, size);
}
