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
import { withBillUrl } from "./api.js";

/** The most UTF-8 bytes of text one answer carries. */
export const ANSWER_BUDGET = 25_000;

/** A data answer (#140): the JSON alone in the first text block, so a strict parser can read it, and
 * its source lines in the next. BetaNYC's notices, when there are any, come after both (index.ts). */
export function dataAnswer(json: string, footer: string): CallToolResult {
  return { content: [{ type: "text", text: json }, { type: "text", text: footer }] };
}

/** The JSON a data answer holds. */
export const answerJson = (r: CallToolResult): string => (r.content[0].type === "text" ? r.content[0].text : "");

export function byteLength(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** The bytes of all of an answer's text. */
export const answerBytes = (r: CallToolResult | null): number =>
  (r?.content ?? []).reduce((n, c) => n + (c.type === "text" ? byteLength(c.text) : 0), 0);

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
  // The API's rows have their link by now; a row from the local copy gets it here.
  const linked: Obj = "url" in bill || !bill.session || !(bill.basePrintNo ?? bill.printNo) ? bill : withBillUrl(bill);
  for (const k of BILL_ROW_FIELDS) if (k in linked) out[k] = linked[k];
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
  const param = again.split(" ").at(-1); // the argument `again` ends with
  if (offset >= total && total > 0) {
    return {
      text: "",
      page: {
        text_offset: offset, characters_shown: 0, characters_total: total, next_text_offset: null,
        note: `${param} ${offset} is past the end: the text has ${total} characters. Use a ${param} below ${total}.`,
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
    const over = answerBytes(r) - ANSWER_BUDGET;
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
  // Never deeper than the tree: past 2^53 a caller's number less 1 is the same number, and this loop never ended.
  const top = Math.max(1, Math.min(depth ?? full, full));
  const lowest = depth === undefined ? 1 : top;
  for (let d = top; d >= lowest; d--) {
    for (const slim of [false, true]) {
      const r = await render(d, slim);
      if (answerBytes(r) <= ANSWER_BUDGET) return r;
    }
  }
  return render(lowest, true);
}

// ─── Agendas and floor calendars (get_agenda, get_calendar) ──────────────────

/** True for a member record as the API nests it in a vote, an attendance list or a sponsor. */
const isMember = (o: Obj) => "memberId" in o && "shortName" in o && ("imgName" in o || "sessionMemberId" in o);

/** `v` with every nested member record cut to VOTE_MEMBER_FIELDS (who they are). */
export function slimMembersDeep<T>(v: T): T {
  if (Array.isArray(v)) return v.map(slimMembersDeep) as T;
  if (!isObj(v)) return v;
  if (isMember(v)) {
    const o: Obj = {};
    for (const k of VOTE_MEMBER_FIELDS) if (k in v) o[k] = v[k];
    return o as T;
  }
  const out: Obj = {};
  for (const [k, x] of Object.entries(v)) out[k] = slimMembersDeep(x);
  return out as T;
}

/** One list of bills or votes in an agenda or calendar, for paging and cutting. */
type RecordList = { label: string; next: Obj; items: unknown[]; put: (items: unknown[]) => void };

const normName = (x: string) => x.trim().replace(/&/g, " and ").replace(/\s+/g, " ").toLowerCase();

/** An agenda's committees, by the name the API gives (committeeId.name). */
export function agendaCommittees(agenda: unknown): string[] {
  if (!isObj(agenda) || !isObj(agenda.committeeAgendas) || !Array.isArray(agenda.committeeAgendas.items)) return [];
  return agenda.committeeAgendas.items
    .map((c) => (isObj(c) && isObj(c.committeeId) ? String(c.committeeId.name ?? "") : ""))
    .filter(Boolean);
}

/** A floor calendar's sections (floor and supplemental), plus "active_list" when it has one. */
export function calendarSections(cal: unknown): string[] {
  const out = new Set<string>();
  if (!isObj(cal)) return [];
  const sectionsOf = (c: unknown) => {
    if (isObj(c) && isObj(c.entriesBySection) && isObj(c.entriesBySection.items)) for (const k of Object.keys(c.entriesBySection.items)) out.add(k);
  };
  sectionsOf(cal.floorCalendar);
  if (isObj(cal.supplementalCalendars) && isObj(cal.supplementalCalendars.items)) for (const s of Object.values(cal.supplementalCalendars.items)) sectionsOf(s);
  if (isObj(cal.activeLists) && isObj(cal.activeLists.items) && Object.keys(cal.activeLists.items).length) out.add("active_list");
  return [...out];
}

/** A list inside a deep copy, read and written in place. */
function listAt(holder: Obj, key: string, label: string, next: Obj): RecordList | null {
  const box = holder[key];
  if (!isObj(box) || !Array.isArray(box.items)) return null;
  return { label, next, items: box.items, put: (items) => { holder[key] = { ...box, items }; } };
}

/** The lists of bills and votes in an agenda copy, each committee's addenda in order. */
function agendaLists(agenda: Obj, attendance = false): RecordList[] {
  const out: RecordList[] = [];
  const cas = isObj(agenda.committeeAgendas) && Array.isArray(agenda.committeeAgendas.items) ? agenda.committeeAgendas.items : [];
  for (const ca of cas) {
    if (!isObj(ca) || !isObj(ca.addenda) || !Array.isArray(ca.addenda.items)) continue;
    const name = isObj(ca.committeeId) ? String(ca.committeeId.name ?? "") : "";
    for (const ad of ca.addenda.items) {
      if (!isObj(ad)) continue;
      const tag = `${name}${ad.addendumId ? `, addendum ${String(ad.addendumId)}` : ""}`;
      const bills = listAt(ad, "bills", `${tag}: bills`, { committee: name });
      if (bills) out.push(bills);
      if (isObj(ad.voteInfo)) {
        const votes = listAt(ad.voteInfo, "votesList", `${tag}: votes`, { committee: name });
        if (votes) out.push(votes);
        // Only for the outline (capRecord): a roll call is never paged by offset.
        const roll = attendance ? listAt(ad.voteInfo, "attendanceList", `${tag}: attendance`, { committee: name }) : null;
        if (roll) out.push(roll);
      }
    }
  }
  return out;
}

/** The lists of bill entries in a calendar copy: floor sections, supplemental sections, active lists. */
function calendarLists(cal: Obj): RecordList[] {
  const out: RecordList[] = [];
  const sections = (c: unknown, where: string) => {
    if (!isObj(c) || !isObj(c.entriesBySection) || !isObj(c.entriesBySection.items)) return;
    const items = c.entriesBySection.items;
    for (const sec of Object.keys(items)) {
      const l = listAt(items, sec, `${where}, ${sec}`, { section: sec });
      if (l) out.push(l);
    }
  };
  sections(cal.floorCalendar, "floor calendar");
  if (isObj(cal.supplementalCalendars) && isObj(cal.supplementalCalendars.items)) {
    for (const [v, s] of Object.entries(cal.supplementalCalendars.items)) sections(s, `supplemental calendar ${v}`);
  }
  if (isObj(cal.activeLists) && isObj(cal.activeLists.items)) {
    for (const [n, a] of Object.entries(cal.activeLists.items)) {
      if (isObj(a)) {
        const l = listAt(a, "entries", `active list ${n}`, { section: "active_list" });
        if (l) out.push(l);
      }
    }
  }
  return out;
}

/** The fields an agenda bill keeps in a slim agenda: a bill row (billRow) without its actions,
 * milestones or full sponsor record. */
function slimAgendaBill(b: unknown): unknown {
  if (!isObj(b)) return b;
  return slimMembersDeep({ ...b, ...(isObj(b.billInfo) ? { billInfo: billRow(b.billInfo) } : {}) });
}

/** The fields a calendar entry keeps in a slim calendar: a bill row plus where it is on the calendar. */
const CALENDAR_ENTRY_FIELDS = ["billCalNo", "sectionType", "billHigh", "selectedVersion"] as const;
function slimCalendarEntry(e: unknown): unknown {
  if (!isObj(e)) return e;
  const out = billRow(e) as Obj;
  for (const k of CALENDAR_ENTRY_FIELDS) if (k in e) out[k] = e[k];
  if ("subBillInfo" in e) out.subBillInfo = isObj(e.subBillInfo) ? billRow(e.subBillInfo) : e.subBillInfo;
  return slimMembersDeep(out);
}

export const AGENDA_SLIM_NOTE =
  "To fit one answer, each bill is a summary (the bill's identity, sponsor, summary and status; get_bill has its " +
  "actions and text) and each member in an attendance list or vote is listed by memberId, shortName, fullName and districtCode.";
export const CALENDAR_SLIM_NOTE =
  "To fit one answer, each calendar entry is a bill summary (identity, sponsor, summary, status) with its calendar " +
  "number and section; get_bill has the bill's actions and text.";

/** What a get_agenda or get_calendar call narrowed the record to. */
/** `id` is the record's own arguments (year with agenda_no or calendar_no), which every rest call repeats. */
export type RecordPick = { kind: "agenda"; committee?: string; offset: number; id?: Obj } | { kind: "calendar"; section?: string; offset: number; id?: Obj };

/**
 * The record narrowed as asked: an agenda to one committee, a calendar to one section (or the
 * active lists), and each remaining list of bills or votes starting at `offset`. A name the record
 * does not have is an error naming the ones it has. With nothing asked, the record unchanged.
 */
export function pickRecord(record: unknown, pick: RecordPick): { record: unknown } | { error: string } {
  if (!isObj(record)) return { record };
  const want = pick.kind === "agenda" ? pick.committee : pick.section;
  if (want === undefined && !pick.offset) return { record };
  // A summary from the local copy (no committees or sections) says so itself (withSummaryNote).
  if (pick.kind === "agenda" ? !isObj(record.committeeAgendas) : !(isObj(record.floorCalendar) && isObj(record.floorCalendar.entriesBySection))) return { record };
  const copy = structuredClone(record) as Obj;
  const betanyc = isObj(copy.betanyc) ? copy.betanyc : {};
  const shown: string[] = [];
  if (pick.kind === "agenda" && want !== undefined) {
    const names = agendaCommittees(copy);
    const items = isObj(copy.committeeAgendas) && Array.isArray(copy.committeeAgendas.items) ? copy.committeeAgendas.items : [];
    const keep = items.filter((c) => isObj(c) && isObj(c.committeeId) && normName(String(c.committeeId.name ?? "")) === normName(want));
    if (!keep.length) return { error: `This agenda has no committee named '${want}'. Its committees: ${names.join(", ") || "none"}.` };
    copy.committeeAgendas = { ...(copy.committeeAgendas as Obj), items: keep, size: keep.length };
    shown.push(`Only the ${String((keep[0] as Obj & { committeeId: Obj }).committeeId.name)} committee is shown, as asked; the agenda has ${names.length}: ${names.join(", ")}.`);
  }
  if (pick.kind === "calendar" && want !== undefined) {
    const names = calendarSections(copy);
    const sec = names.find((n) => n.toLowerCase() === want.trim().toLowerCase().replace(/[\s-]+/g, "_"));
    if (!sec) return { error: `This calendar has no section '${want}'. Its sections: ${names.join(", ") || "none"}.` };
    const only = (c: unknown) => {
      if (!isObj(c) || !isObj(c.entriesBySection) || !isObj(c.entriesBySection.items)) return c;
      const items = c.entriesBySection.items;
      return { ...c, entriesBySection: { ...c.entriesBySection, items: sec in items ? { [sec]: items[sec] } : {} } };
    };
    if (sec === "active_list") {
      if (isObj(copy.floorCalendar)) copy.floorCalendar = { ...only(copy.floorCalendar) as Obj, entriesBySection: { items: {}, size: 0 } };
      copy.supplementalCalendars = { items: {}, size: 0 };
    } else {
      copy.floorCalendar = only(copy.floorCalendar);
      if (isObj(copy.supplementalCalendars) && isObj(copy.supplementalCalendars.items)) {
        const sups: Obj = {};
        for (const [v, s] of Object.entries(copy.supplementalCalendars.items)) sups[v] = only(s);
        copy.supplementalCalendars = { ...copy.supplementalCalendars, items: sups };
      }
      copy.activeLists = { items: {}, size: 0 };
    }
    shown.push(`Only ${sec} is shown, as asked; the calendar has ${names.join(", ")}.`);
  }
  if (pick.offset) {
    for (const l of pick.kind === "agenda" ? agendaLists(copy) : calendarLists(copy)) l.put(l.items.slice(pick.offset));
    shown.push(`Each list of ${pick.kind === "agenda" ? "bills and votes" : "bill entries"} starts after its first ${pick.offset} item${pick.offset === 1 ? "" : "s"} (offset ${pick.offset}).`);
  }
  return { record: { ...copy, betanyc: { ...betanyc, shown: shown.join(" ") } } };
}

/** The record with bills, entries and members cut to summaries, and a note saying so. */
export function slimRecord(record: unknown, kind: "agenda" | "calendar"): unknown {
  if (!isObj(record)) return record;
  const copy = structuredClone(record) as Obj;
  for (const l of kind === "agenda" ? agendaLists(copy) : calendarLists(copy)) {
    l.put(l.items.map(kind === "agenda" ? (l.label.endsWith(": votes") ? slimMembersDeep : slimAgendaBill) : slimCalendarEntry));
  }
  const out = kind === "agenda" ? slimMembersDeep(copy) : copy; // attendance lists
  const betanyc = isObj(copy.betanyc) ? copy.betanyc : {};
  return { ...out, betanyc: { ...betanyc, slim: kind === "agenda" ? AGENDA_SLIM_NOTE : CALENDAR_SLIM_NOTE } };
}

/**
 * The record with each list of bills or votes cut to its first `k` items, and betanyc.cut naming
 * every cut list, how many it shows of how many, and the call that gives the rest: the record's
 * own arguments (`id`) with the committee or section and offset, so it works as printed (bench
 * loop 2). `outline` also cuts each committee's roll call: the last step for an agenda too big
 * for one bill per list. An agenda's cut names every committee.
 */
export function capRecord(record: unknown, kind: "agenda" | "calendar", k: number, offset = 0, id: Obj = {}, outline = false): unknown {
  if (!isObj(record)) return record;
  const copy = structuredClone(record) as Obj;
  const cuts: Array<{ list: string; shown: number; total: number; rest: { tool: string; arguments: Obj } }> = [];
  for (const l of kind === "agenda" ? agendaLists(copy, outline) : calendarLists(copy)) {
    if (l.items.length <= k) continue;
    cuts.push({
      list: l.label, shown: k, total: l.items.length,
      rest: { tool: `get_${kind}`, arguments: { ...id, ...l.next, offset: offset + k } },
    });
    l.put(l.items.slice(0, k));
  }
  if (!cuts.length) return copy;
  const betanyc = isObj(copy.betanyc) ? copy.betanyc : {};
  const by = kind === "agenda" ? "committee" : "section";
  const kept = k === 0
    ? `the lists below are left out${outline ? " (bills, votes and roll calls)" : ""}, each named with the call that gives it`
    : `each list shows at most ${k} item${k === 1 ? "" : "s"}; the lists below were cut`;
  return {
    ...copy,
    betanyc: {
      ...betanyc,
      cut: {
        note: `To keep this answer under ${BUDGET_WORDS}, ${kept}. ` +
          `For the rest of a list, call get_${kind} with the arguments its rest gives (the ${by} and offset).`,
        ...(kind === "agenda" ? { committees: agendaCommittees(copy) } : {}),
        lists: cuts,
      },
    },
  };
}

/** The longest list of bills or votes in the record. */
export function longestRecordList(record: unknown, kind: "agenda" | "calendar"): number {
  if (!isObj(record)) return 0;
  return Math.max(0, ...(kind === "agenda" ? agendaLists(record) : calendarLists(record)).map((l) => l.items.length));
}

/**
 * An agenda or calendar answer that fits ANSWER_BUDGET: the record as it is; else slim (bill
 * summaries, members by who they are); else slim with each list of bills or votes cut to the most
 * items that fit, saying which lists lost items and how to get them. Never cut JSON.
 */
export async function fitRecord(record: unknown, kind: "agenda" | "calendar", offset: number, render: (payload: unknown) => Promise<CallToolResult | null>, id: Obj = {}): Promise<CallToolResult | null> {
  const fits = (r: CallToolResult | null) => !r || answerBytes(r) <= ANSWER_BUDGET;
  let r = await render(record);
  if (fits(r)) return r;
  const slim = slimRecord(record, kind);
  r = await render(slim);
  if (fits(r)) return r;
  const n = longestRecordList(slim, kind);
  let lo = 0;
  let hi = Math.max(0, n - 1);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(await render(capRecord(slim, kind, mid, offset, id)))) lo = mid;
    else hi = mid - 1;
  }
  r = await render(capRecord(slim, kind, lo, offset, id));
  // Too big with every list empty (bench loop 2: 12 committees' roll calls): the outline, so the
  // size backstop never cuts the answer, or its cut note, a second time.
  if (!fits(r) && kind === "agenda") r = await render(capRecord(slim, kind, 0, offset, id, true));
  return r;
}

// ─── The backstop ─────────────────────────────────────────────────────────────

/** How to ask for less, per tool, for a cut answer. */
const NARROW: Record<string, string> = {
  get_calendar: "Call get_calendar with section (one section, or active_list) and offset for the rest. The whole calendar is at https://legislation.nysenate.gov/.",
  get_agenda: "Call get_agenda with committee (one committee's bills and votes) and offset for the rest. The whole agenda is at https://legislation.nysenate.gov/.",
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

/** Where a cut answer says what it left out (betanyc.cut). */
export type CutNote = { note: string; lists?: Array<{ path: string; shown: number; total: number }>; more_lists_cut?: number; texts_shortened?: number; earlier?: Obj };

/**
 * `v` with every array longer than `k` cut to its first `k` items and every string longer than
 * `chars` cut to `chars` characters; what was cut is pushed on `lists` (path, shown, total) and
 * counted in `texts`.
 */
function shrink(v: unknown, k: number, chars: number, path: string, lists: Array<{ path: string; shown: number; total: number }>, texts: { n: number }): unknown {
  if (typeof v === "string") {
    if (v.length <= chars) return v;
    texts.n++;
    return `${v.slice(0, chars)}…`;
  }
  if (Array.isArray(v)) {
    const kept = v.length > k ? v.slice(0, k) : v;
    if (v.length > k) lists.push({ path: path || "(top)", shown: k, total: v.length });
    return kept.map((x, i) => shrink(x, k, chars, `${path}[${i}]`, lists, texts));
  }
  if (isObj(v)) {
    const out: Obj = {};
    for (const [key, x] of Object.entries(v)) out[key] = shrink(x, k, chars, path ? `${path}.${key}` : key, lists, texts);
    return out;
  }
  return v;
}

function longest(v: unknown, what: "array" | "string"): number {
  if (typeof v === "string") return what === "string" ? v.length : 0;
  if (Array.isArray(v)) return Math.max(what === "array" ? v.length : 0, ...v.map((x) => longest(x, what)));
  if (isObj(v)) return Math.max(0, ...Object.values(v).map((x) => longest(x, what)));
  return 0;
}

/** The footer line of an answer the backstop cut. */
export const CUT_LINE = "BetaNYC cut this answer to fit: its data says what was left out.";

/** At most this many cut lists are named in betanyc.cut.lists; the rest are counted. */
const CUT_LISTS_NAMED = 12;

/**
 * The backstop for every data answer (#76; bench 2026-12-23): an answer over ANSWER_BUDGET keeps
 * its source lines (its second block) and stays whole, valid JSON. Every list longer than some number of items is
 * cut to that many (the most that fits), then, only if that is not enough, every long text is
 * shortened. betanyc.cut says the answer was cut, from how many bytes, which lists lost items
 * (shown of total) and how to ask for less. Errors and answers under the budget are passed on
 * unchanged. What cannot be cut that way is sent as the first part of its text, inside JSON that says so.
 */
export function capAnswer(name: string, result: CallToolResult): CallToolResult {
  if (result.isError || result.content[0]?.type !== "text") return result;
  const total = answerBytes(result);
  if (total <= ANSWER_BUDGET) return result;
  const body = answerJson(result);
  // The source line was written before this cut, so the cut is said beside it (#52).
  const footer = [CUT_LINE, ...result.content.slice(1).map((c) => (c.type === "text" ? c.text : ""))].join("\n");
  const how = NARROW[name] ?? NARROW_DEFAULT;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (isObj(parsed)) {
    // A cut the tool already made (fitRecord) is kept whole, never cut again or replaced (bench loop 2).
    const prior = isObj(parsed.betanyc) && isObj(parsed.betanyc.cut) ? parsed.betanyc.cut : null;
    const root: Obj = prior ? { ...parsed, betanyc: Object.fromEntries(Object.entries(parsed.betanyc as Obj).filter(([key]) => key !== "cut")) } : parsed;
    const render = (k: number, chars: number): string | null => {
      const lists: Array<{ path: string; shown: number; total: number }> = [];
      const texts = { n: 0 };
      const out = shrink(root, k, chars, "", lists, texts) as Obj;
      const named = lists.slice(0, CUT_LISTS_NAMED);
      const cut: CutNote = {
        note: `This answer was ${total.toLocaleString("en-US")} bytes, more than the ${BUDGET_WORDS} this server ` +
          `sends at once. To fit, ${lists.length ? `each list keeps its first ${k} item${k === 1 ? "" : "s"}` : ""}` +
          `${lists.length && texts.n ? " and " : ""}${texts.n ? `each text over ${chars.toLocaleString("en-US")} characters is shortened (ending in …)` : ""}` +
          `; the JSON is complete, but what is listed under lists was left out. ${how}` +
          (prior ? " earlier is the cut this tool made first, whole." : ""),
        ...(named.length ? { lists: named } : {}),
        ...(lists.length > named.length ? { more_lists_cut: lists.length - named.length } : {}),
        ...(texts.n ? { texts_shortened: texts.n } : {}),
        ...(prior ? { earlier: prior } : {}),
      };
      const betanyc = isObj(out.betanyc) ? out.betanyc : {};
      const t = JSON.stringify({ ...out, betanyc: { ...betanyc, cut } });
      return byteLength(t) + byteLength(footer) <= ANSWER_BUDGET ? t : null;
    };
    const maxLen = longest(root, "array");
    const maxChars = longest(root, "string");
    // The most items per list that fits, keeping every text whole.
    if (maxLen > 1 && render(1, Infinity)) {
      let lo = 1;
      let hi = maxLen - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (render(mid, Infinity)) lo = mid;
        else hi = mid - 1;
      }
      return { ...result, ...dataAnswer(render(lo, Infinity)!, footer) };
    }
    // Else one item per list and the longest texts that fit.
    const k = 1;
    if (maxChars > 200 && render(k, 200)) {
      let lo = 200;
      let hi = maxChars - 1;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (render(k, mid)) lo = mid;
        else hi = mid - 1;
      }
      return { ...result, ...dataAnswer(render(k, lo)!, footer) };
    }
  }
  const part = (kept: string): string => JSON.stringify({
    betanyc: {
      cut: {
        note: `This answer was ${total.toLocaleString("en-US")} bytes, more than the ${BUDGET_WORDS} this server sends at once, so ` +
          `first_part holds only the first ${byteLength(kept).toLocaleString("en-US")} bytes of its data, as text. ${how}`,
      },
    },
    first_part: kept,
  });
  // A quote inside the text takes two bytes in JSON, so shrink by what is over until it fits.
  let kept = cutToBytes(body, Math.max(0, ANSWER_BUDGET - byteLength(footer) - byteLength(part("")) - 8));
  for (let over = 1; over > 0 && kept; ) {
    over = byteLength(part(kept)) + byteLength(footer) - ANSWER_BUDGET;
    if (over > 0) kept = cutToBytes(kept, Math.max(0, byteLength(kept) - over));
  }
  return { ...result, ...dataAnswer(part(kept), footer) };
}
