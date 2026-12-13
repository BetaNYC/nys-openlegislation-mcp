/**
 * How big one answer may be (#76, #53).
 *
 * A chat client holds a tool's answer in the model's working space, and some refuse a large one
 * outright. In the 2026-12-12 QA pass, Claude Code refused a 110,769-character list_bills answer
 * (5 bills from the local copy, each carrying its full text) and a 912,806-character floor
 * transcript, and accepted a 55.7 KB search_bills answer. Claude Code documents a 25,000-token
 * ceiling for one MCP answer and warns above 10,000 tokens; other clients document nothing.
 *
 * ANSWER_BUDGET is 25,000 bytes of answer text: about 7,000–8,000 tokens of JSON, under the
 * 10,000-token warning, with room for two or three answers in one turn. The shapes below aim
 * under it (list rows without text, text in pages, a law tree a few levels deep), and
 * `capAnswer` is the backstop for anything else: it cuts what is left and says what it cut and
 * how to ask for less.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** The most UTF-8 bytes of text one answer carries. */
export const ANSWER_BUDGET = 25_000;

/** Between an answer's JSON and its source lines (handlers.ts `answer`). Pretty JSON never holds
 * a blank line, and JSON strings escape their newlines, so this marks the end of the JSON. */
export const FOOTER_SEP = "\n\n---\n";

export function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** The budget in words, for notes. */
export const BUDGET_WORDS = `${ANSWER_BUDGET.toLocaleString("en-US")} bytes`;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

// ─── Bill rows (list_bills, search_bills) ─────────────────────────────────────

/**
 * The fields of a bill row in a list or search answer: the fields of the API's own bill summary
 * (bills.html, "Bill summary view ends here") that identify the bill and say where it stands,
 * plus the link this server adds. A synced bill in the local copy is the whole record, with every
 * amendment's full text (up to 417,906 characters in one bill, S2026-2025), memo, votes and
 * actions; a live row carries actions and milestones. Rows leave those out, so a page of 25 fits
 * one answer; get_bill has the rest.
 */
export const BILL_ROW_FIELDS = [
  "basePrintNo", "session", "basePrintNoStr", "printNo", "billType", "title", "activeVersion",
  "year", "publishedDateTime", "substitutedBy", "sponsor", "summary", "signed", "adopted",
  "vetoed", "status", "programInfo", "url", "betanyc",
] as const;

export const BILL_ROWS_NOTE =
  "Each row is a summary: the bill's identity, sponsor, summary and current status. Text, memos, " +
  "actions, milestones and votes are left out to keep the answer small; get_bill gives the bill's " +
  "record, and get_bill_votes its votes.";

export function billRow<T>(bill: T): T {
  if (!isObj(bill)) return bill;
  const out: Obj = {};
  for (const k of BILL_ROW_FIELDS) if (k in bill) out[k] = bill[k];
  return out as T;
}

/** A list or search payload with each bill cut to a row. Search items hold the bill under
 * `result` (bills.html, "Search for bills"); list items are bills. */
export function billRows<T>(payload: T): T {
  if (!isObj(payload) || !Array.isArray(payload.items)) return payload;
  const items = payload.items.map((it) =>
    isObj(it) && isObj(it.result) ? { ...it, result: billRow(it.result) } : billRow(it)
  );
  const betanyc = isObj(payload.betanyc) ? payload.betanyc : {};
  return { ...payload, items, betanyc: { ...betanyc, rows: BILL_ROWS_NOTE } } as T;
}

// ─── Votes ────────────────────────────────────────────────────────────────────

/** The member fields get_bill_votes keeps: who voted. A recorded member in a vote also carries
 * chamber, sessionYear, incumbent, imgName, sessionMemberId and alternate (2025 floor votes),
 * which say nothing about the vote and doubled its size: a bill with eight votes was 61 KB. */
export const VOTE_MEMBER_FIELDS = ["memberId", "shortName", "fullName", "districtCode"] as const;

export const VOTE_MEMBERS_NOTE =
  "Each member is listed by memberId, shortName, fullName and districtCode; the member record's " +
  "other fields (chamber, session, incumbent, image name) are left out to keep the answer small. " +
  "get_member has them.";

type VoteList = { items?: unknown; size?: unknown };

function mapVoteGroups(votes: VoteList, group: (g: Obj) => Obj): VoteList {
  if (!isObj(votes) || !Array.isArray(votes.items)) return votes;
  const items = votes.items.map((v) => {
    if (!isObj(v) || !isObj(v.memberVotes) || !isObj(v.memberVotes.items)) return v;
    const groups: Obj = {};
    for (const [code, g] of Object.entries(v.memberVotes.items)) groups[code] = isObj(g) ? group(g) : g;
    return { ...v, memberVotes: { ...v.memberVotes, items: groups } };
  });
  return { ...votes, items };
}

/** Votes with each member cut to who they are, and a note saying so (get_bill_votes). */
export function slimVoteMembers<T extends VoteList>(votes: T): T {
  if (!isObj(votes) || !Array.isArray(votes.items) || votes.items.length === 0) return votes;
  const out = mapVoteGroups(votes, (g) => ({
    ...g,
    items: Array.isArray(g.items)
      ? g.items.map((m) => {
          if (!isObj(m)) return m;
          const o: Obj = {};
          for (const k of VOTE_MEMBER_FIELDS) if (k in m) o[k] = m[k];
          return o;
        })
      : g.items,
  }));
  const betanyc = isObj((votes as Obj).betanyc) ? ((votes as Obj).betanyc as Obj) : {};
  return { ...out, betanyc: { ...betanyc, members: VOTE_MEMBERS_NOTE } } as unknown as T;
}

/** Votes with only the count for each vote code (get_bill: get_bill_votes lists the members). */
export function voteCounts(votes: VoteList): VoteList {
  return mapVoteGroups(votes, (g) => {
    const { items, ...rest } = g;
    return { ...rest, size: typeof g.size === "number" ? g.size : Array.isArray(items) ? items.length : g.size };
  });
}

// ─── Text in pages ────────────────────────────────────────────────────────────

/** Where a page of text starts, ends and how to get the next (betanyc.text_page). */
export type TextPage = {
  text_offset: number;
  characters_shown: number;
  characters_total: number;
  next_text_offset: number | null;
  note: string;
};

/** The first page of text is this many characters, before `fitText` shrinks it to fit. */
export const TEXT_PAGE_CHARS = 20_000;

/**
 * One page of a long text: `size` characters from `offset`, and a note saying which part it is
 * and how to get the next. `again` names the call, such as "get_floor_transcript with
 * text_offset". Offsets count characters (UTF-16 code units, as JavaScript counts them).
 */
export function textPage(text: string, offset: number, size: number, again: string): { text: string; page: TextPage } {
  const total = text.length;
  if (offset >= total && total > 0) {
    return {
      text: "",
      page: {
        text_offset: offset, characters_shown: 0, characters_total: total, next_text_offset: null,
        note: `text_offset ${offset} is past the end: the text has ${total} characters. Use a text_offset below ${total}.`,
      },
    };
  }
  const end = Math.min(total, offset + Math.max(1, size));
  const next = end < total ? end : null;
  const note = offset === 0 && next === null
    ? `The whole text: ${total} characters.`
    : `Characters ${offset}–${end} of ${total}.` +
      (next === null ? " This is the last part." : ` For the next part, call ${again} ${next}.`);
  return { text: text.slice(offset, end), page: { text_offset: offset, characters_shown: end - offset, characters_total: total, next_text_offset: next, note } };
}

/** A record with one text field cut to a page, the page described under betanyc.text_page. */
export function withTextPage<T>(record: T, field: string, offset: number, size: number, again: string): T {
  if (!isObj(record) || typeof record[field] !== "string") return record;
  const { text, page } = textPage(record[field] as string, offset, size, again);
  const betanyc = isObj(record.betanyc) ? record.betanyc : {};
  return { ...record, [field]: text, betanyc: { ...betanyc, text_page: page } } as T;
}

const textOf = (r: CallToolResult | null): string =>
  r ? r.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";

/**
 * Render an answer with the largest page of text that fits ANSWER_BUDGET. `render(size)` builds
 * the answer with a page of `size` characters (or returns null, passed on). Starts at
 * TEXT_PAGE_CHARS and shrinks by what is over, a few times; the last try is passed on whatever
 * its size, for capAnswer to judge.
 */
export async function fitText(render: (size: number) => Promise<CallToolResult | null>, start = TEXT_PAGE_CHARS): Promise<CallToolResult | null> {
  let size = start;
  let r = await render(size);
  for (let i = 0; i < 6 && r; i++) {
    const over = byteLength(textOf(r)) - ANSWER_BUDGET;
    if (over <= 0 || size <= 500) return r;
    size = Math.max(500, size - over - 200);
    r = await render(size);
  }
  return r;
}

// ─── Bills (get_bill) ─────────────────────────────────────────────────────────

const TEXT_FIELDS = ["fullText", "fullTextHtml", "fullTextTemplate"];

/**
 * A bill as get_bill gives it. By default: the whole record without any amendment's full text,
 * with the memo of the active version only, and votes as counts per vote code. With `fullText`:
 * the bill's identity and its active version's text, one page at a time (`textOffset`, `size`).
 * betanyc.left_out says what was left out and where to get it.
 */
export function billRecord<T>(bill: T, opts: { fullText?: boolean; textOffset?: number; size?: number } = {}): T {
  if (!isObj(bill)) return bill;
  const active = typeof bill.activeVersion === "string" ? bill.activeVersion : "";
  const amendments = isObj(bill.amendments) && isObj(bill.amendments.items) ? bill.amendments : null;
  const betanyc = isObj(bill.betanyc) ? bill.betanyc : {};

  if (opts.fullText) {
    const version = amendments && isObj((amendments.items as Obj)[active]) ? ((amendments.items as Obj)[active] as Obj) : null;
    const keep: Obj = {};
    for (const k of ["basePrintNo", "session", "basePrintNoStr", "printNo", "title", "activeVersion", "year", "url"]) {
      if (k in bill) keep[k] = bill[k];
    }
    const text = version && typeof version.fullText === "string" ? version.fullText : "";
    const { text: part, page } = textPage(text, opts.textOffset ?? 0, opts.size ?? TEXT_PAGE_CHARS, "get_bill with full_text true and text_offset");
    const amendment: Obj = {};
    if (version) for (const k of ["basePrintNo", "session", "printNo", "version", "publishDate"]) if (k in version) amendment[k] = version[k];
    amendment.fullText = part;
    const left: string[] = [
      "Only the bill's identity and its active version's text are given here; call get_bill without full_text for the rest of the record.",
    ];
    if (amendments && Object.keys(amendments.items as Obj).length > 1) {
      left.push("Earlier versions' text is left out; the bill's page (url) has every version.");
    }
    if (!text) left.push("The record has no text for this version.");
    return {
      ...keep,
      amendments: { items: { [active]: amendment }, size: 1 },
      betanyc: { ...betanyc, text_page: page, left_out: left },
    } as T;
  }

  const left: string[] = [];
  const out: Obj = { ...bill };
  if (amendments) {
    let text = false;
    let memo = false;
    const items: Obj = {};
    for (const [v, a] of Object.entries(amendments.items as Obj)) {
      if (!isObj(a)) { items[v] = a; continue; }
      const copy: Obj = { ...a };
      for (const f of TEXT_FIELDS) if (f in copy) { if (f === "fullText" && copy[f]) text = true; delete copy[f]; }
      if (v !== active && "memo" in copy) { if (copy.memo) memo = true; delete copy.memo; }
      items[v] = copy;
    }
    out.amendments = { ...amendments, items };
    left.push(text
      ? "The bill's text is left out: call get_bill again with full_text true to read it, one part at a time."
      : "No text is included: call get_bill with full_text true for the text.");
    if (memo) left.push("Memos of earlier versions are left out; the active version's memo is included.");
  }
  if (isObj(bill.votes) && Array.isArray(bill.votes.items) && bill.votes.items.length > 0) {
    out.votes = voteCounts(bill.votes);
    left.push("Votes give the count for each vote code; get_bill_votes lists each member's vote.");
  }
  if (left.length) out.betanyc = { ...betanyc, left_out: left };
  return out as T;
}

// ─── Law trees (get_law_tree) ─────────────────────────────────────────────────

type Node = Obj & { locationId?: unknown; documents?: { items?: unknown; size?: unknown } };

const childrenOf = (n: Node): Node[] =>
  isObj(n.documents) && Array.isArray(n.documents.items) ? (n.documents.items as Node[]) : [];

/** The node with this locationId (case as given, then without case), or null. */
export function findLawNode(root: Node, locationId: string): Node | null {
  const want = locationId.toUpperCase();
  let loose: Node | null = null;
  const stack: Node[] = [root];
  while (stack.length) {
    const n = stack.pop()!;
    if (n.locationId === locationId) return n;
    if (!loose && typeof n.locationId === "string" && n.locationId.toUpperCase() === want) loose = n;
    stack.push(...childrenOf(n));
  }
  return loose;
}

/** How many levels a node has below it. */
export function lawTreeDepth(n: Node): number {
  const kids = childrenOf(n);
  return kids.length ? 1 + Math.max(...kids.map(lawTreeDepth)) : 0;
}

/** The node fields a slim tree keeps: where a document is and what it is. A node in the API's
 * tree also repeats the law's ID and name and carries its published dates, active date, sequence
 * number, repealed date and a null text, which made a 421-document article (HAY A12) 160 KB. */
export const LAW_NODE_FIELDS = ["locationId", "title", "docType", "docLevelId", "fromSection", "toSection", "repealed"] as const;

export const LAW_NODE_NOTE =
  "Each document gives only its locationId, title, docType, docLevelId, fromSection, toSection and " +
  "repealed, to fit more of the tree in one answer; get_law_section gives a document's full record.";

/** A node with `depth` levels below it; a node at the edge with documents inside has them
 * replaced by betanyc.documents_not_shown (how many). `slim`: LAW_NODE_FIELDS only. */
export function cutLawNode(n: Node, depth: number, slim = false): Node {
  const kids = childrenOf(n);
  let base: Node = n;
  if (slim) {
    base = {};
    for (const k of LAW_NODE_FIELDS) if (k in n) base[k] = n[k];
    if (kids.length) base.documents = n.documents;
  }
  if (!kids.length) return base;
  if (depth <= 0) {
    const { documents: _d, ...rest } = base;
    const betanyc = isObj(n.betanyc) ? n.betanyc : {};
    return { ...rest, betanyc: { ...betanyc, documents_not_shown: kids.length } };
  }
  return { ...base, documents: { ...(n.documents as Obj), items: kids.map((k) => cutLawNode(k, depth - 1, slim)) } };
}

/** The tree from `locationId` (or the whole law), `depth` levels deep, with a note. Null when
 * `locationId` is not in the tree. */
export function lawTreeView<T>(tree: T, opts: { locationId?: string; depth: number; slim?: boolean }): T | null {
  if (!isObj(tree) || !isObj(tree.documents)) return tree;
  const root = tree.documents as Node;
  const start = opts.locationId ? findLawNode(root, opts.locationId) : root;
  if (!start) return null;
  const full = lawTreeDepth(start);
  const shown = Math.min(opts.depth, full);
  const betanyc = isObj(tree.betanyc) ? tree.betanyc : {};
  const where = opts.locationId ? `the document ${String(start.locationId)}` : "the top of the law";
  const note = shown >= full
    ? `The whole tree below ${where}: ${full} level${full === 1 ? "" : "s"}.`
    : `Shows ${shown} of ${full} levels below ${where}, to keep the answer small. A document with ` +
      "betanyc.documents_not_shown has that many documents inside: call get_law_tree again with its " +
      "location_id to open it, or with a larger depth.";
  return {
    ...tree,
    documents: cutLawNode(start, shown, opts.slim),
    betanyc: { ...betanyc, tree: note, ...(opts.slim ? { documents_note: LAW_NODE_NOTE } : {}), depth_shown: shown, depth_total: full },
  } as T;
}

/**
 * The view to show: `render(depth, slim)` builds the answer. The deepest view that fits
 * ANSWER_BUDGET, from the whole tree (or `depth` levels) down to one level, every field at a
 * depth before slim nodes at that depth; else one level of slim nodes (or `depth` levels) whatever
 * its size, for capAnswer to judge.
 */
export async function fitDepth(full: number, render: (depth: number, slim: boolean) => Promise<CallToolResult>, depth?: number): Promise<CallToolResult> {
  const top = Math.max(1, depth ?? full);
  const lowest = depth === undefined ? 1 : top;
  for (let d = top; d >= lowest; d--) {
    for (const slim of [false, true]) {
      const r = await render(d, slim);
      if (byteLength(textOf(r)) <= ANSWER_BUDGET) return r;
    }
  }
  return render(lowest, true);
}

// ─── The backstop ─────────────────────────────────────────────────────────────

/** How to ask for less, per tool, for a cut answer. */
const NARROW: Record<string, string> = {
  get_calendar: "The whole calendar is at https://legislation.nysenate.gov/.",
  get_agenda: "The whole agenda is at https://legislation.nysenate.gov/.",
  get_committee: "The whole record is at https://legislation.nysenate.gov/.",
  get_bill_votes: "Every vote is on the bill's page at https://www.nysenate.gov/legislation.",
  get_law_tree: "Call get_law_tree with a location_id from this answer, or a smaller depth.",
  search: "Use a smaller limit or a narrower term.",
};
const NARROW_DEFAULT = "Ask for less: a smaller limit, a narrower term, or one record's get_ tool.";

/** Cut a string to at most `max` UTF-8 bytes without splitting a character. */
export function cutToBytes(s: string, max: number): string {
  if (byteLength(s) <= max) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (byteLength(s.slice(0, mid)) <= max) lo = mid;
    else hi = mid - 1;
  }
  // Don't end on the first half of a surrogate pair.
  const code = s.charCodeAt(lo - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo);
}

/**
 * The backstop for every data answer: an answer over ANSWER_BUDGET keeps its source lines and as
 * much of its JSON as fits, and says it was cut, from how many bytes, and how to ask for less.
 * The JSON is then incomplete, which the note says. Errors and answers under the budget are
 * passed on unchanged.
 */
export function capAnswer(name: string, result: CallToolResult): CallToolResult {
  if (result.isError || result.content.length !== 1 || result.content[0].type !== "text") return result;
  const text = result.content[0].text;
  const total = byteLength(text);
  if (total <= ANSWER_BUDGET) return result;
  const at = text.indexOf(FOOTER_SEP);
  const body = at >= 0 ? text.slice(0, at) : text;
  const footer = at >= 0 ? text.slice(at) : "";
  const note = (kept: number) =>
    `\n…\n[Cut: this answer was ${total.toLocaleString("en-US")} bytes, more than the ${BUDGET_WORDS} ` +
    `this server sends at once, so only the first ${kept.toLocaleString("en-US")} bytes of its data are ` +
    `shown, and the JSON above is incomplete. ${NARROW[name] ?? NARROW_DEFAULT}]`;
  const room = Math.max(0, ANSWER_BUDGET - byteLength(footer) - byteLength(note(total)) - 8);
  const kept = cutToBytes(body, room);
  return { ...result, content: [{ type: "text", text: `${kept}${note(byteLength(kept))}${footer}` }] };
}
