/**
 * Floor moments (#155, step 1): where a bill was taken up in a Senate floor transcript.
 *
 * Pure functions, no network. A port of the prototype's `numbered_lines`, `bill_blocks` and
 * `related_prints` (bill_video_finder.py, 2026-12-16, with its 2026-12-17 fixes), read against the
 * Senate's floor transcripts (Open Legislation API, GET /transcripts/{dateTime}, field `text`).
 *
 * How a transcript is laid out (read in the 2025-26 transcripts): numbered lines ("16    text"),
 * a page number alone on a line after a form feed, page numbers counting up through the year.
 * Every bill on the floor starts with the Secretary reading it:
 *   "THE SECRETARY:   Calendar Number 1787, Assembly Bill Number 11560, by Assemblymember ..."
 *   "THE SECRETARY:   Calendar Number 7, Senate Print 8646A, by Senator Gonzalez, ..."
 * A block runs from one such reading to the next; a debated or voted block ends where its roll
 * call closes ("The bill is passed", or the "Ayes, N. Nays, M." line when no outcome follows), so
 * business after the vote is left out. A substitution is read earlier in the day:
 *   "... Assembly Bill Number 11560 and substitute it for the identical Senate Bill 10642,
 *    Third Reading Calendar 1787."
 *
 * Where this differs from the prototype, on purpose:
 * - A block names the bill only when the print read at its head is one of the bill's prints
 *   (same chamber, same number). The prototype matched the bare number anywhere in the first
 *   160 characters, so S1169 matched "Calendar Number 1169, Assembly Bill Number 4502B".
 * - "Lay it aside" right after the reading is a laid-aside block even when the block runs on
 *   into other business (the prototype called a block over 900 characters "read"), and is not
 *   one when "Read the last section" follows it (the request was taken back and the bill voted).
 * - The Secretary may read several bills in one turn (to reconsider their votes, say); each is
 *   looked for, not only the first.
 * - A unanimous roll call ("Ayes, 60." with no Nays) is a result when the bill's outcome follows
 *   it ("The bill is passed"); a show of hands on a ruling ("Ayes, 18.") is not. The outcome
 *   leads the result: "passed, Ayes 44, Nays 16".
 * - A debated or voted block ends at its vote, not at the next bill read; its speakers are the
 *   senators who spoke up to the vote (maintainer decision, 2026-12-18).
 * - Five-digit numbers written with a comma ("10,571", seen in machine transcripts) are read
 *   without it, and page numbers may have five digits.
 */
import { anotherSessions } from "./billDiscussion.js";
import { sessionOf } from "./db.js";

export type BlockStatus = "laid aside" | "debated" | "voted" | "read" | "substituted";

export type FloorBlock = {
  status: BlockStatus;
  /** The bill's number on that day's calendar, as the Secretary read it. */
  calendar_no: number;
  /** The print read on the floor (may be the other chamber's same-as bill). */
  print_no: string;
  /** The print it was substituted for, when that day's transcript says so. */
  substitutes_for?: string;
  /** "page:line-page:line", the transcript's own page and line numbers; a debated or voted
   * block ends at the line where its roll call closes. */
  pages: string;
  /** "passed, Ayes 44, Nays 16", when the block has a roll call: the count read aloud, as printed. The
   * official roll call (the bill record's votes) can differ. */
  result?: string;
  /** Surnames of the senators who spoke inside `pages`, as the transcript prints them. */
  speakers: string[];
};

type Line = { page: number; line: number; text: string };

// Python's str.splitlines boundaries (the prototype splits that way; a page number follows a form feed).
const LINE_BREAK = /\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/;
const NUMBERED = /^\s*(\d{1,2})\s{2,}(.*)$/;
const PAGE = /^\s{20,}(\d{1,5})\s*$/;
const COMMA_NUMBER = /(\d),(\d{3})(?!\d)/g;

/** Every numbered transcript line, with its page. Five-digit numbers lose their comma. */
export function numberedLines(text: string): Line[] {
  let page = 1;
  const out: Line[] = [];
  for (const raw of String(text ?? "").split(LINE_BREAK)) {
    const p = PAGE.exec(raw);
    if (p) {
      page = Number(p[1]);
      continue;
    }
    const m = NUMBERED.exec(raw);
    if (m) out.push({ page, line: Number(m[1]), text: m[2].trim().replace(COMMA_NUMBER, "$1$2") });
  }
  return out;
}

/** A print number's chamber letter and number without leading zeros or amendment letter. */
function printKey(chamber: string, number: string): string {
  return `${chamber[0].toUpperCase()}${number.replace(/[A-Z]$/i, "").replace(/^0+/, "")}`;
}

const keyOf = (printNo: string): string | null => {
  const m = /^([SA])0*(\d{1,5})[A-Z]?$/i.exec(printNo.replace(/\s+/g, ""));
  return m ? `${m[1].toUpperCase()}${m[2]}` : null;
};

const READ = /THE SECRETARY:\s+Calendar\s+Number\s+(\d+)/gi;
// A reading printed under another label ("ACTING PRESIDENT BAILEY:   Calendar Number 674, Senate Print
// 8294, by Senator ...", 2026-05-13, 4490), or after the Secretary's own correction ("I'm sorry. Calendar
// Number 11 -- pardon me -- Assembly Bill 1020, by ...", 2025-01-28, 415). Not a second bill read in one turn.
const READ_OTHER = /(?:\b[A-Z][A-Z.'\-]+(?:\s[A-Z][A-Z.'\-]+){0,3}:\s+|\b(?:[Ee]xcuse me|[Ss]orry|[Pp]ardon me|Oh)\b[^:]{0,30}?\s)Calendar\s+Number\s+(\d+)(?=(?:,|\s+--)[^:;]{0,30}?\b(?:Senate|Assembly)\s+(?:Budget\s+)?(?:Bill|Print|Number)\b[^:;]{0,30}?,\s+by\s)/g;
// What follows "Calendar Number N," at the head of a block: "Senate Print 3394A", "Senate Print
// Number 8263", "Assembly Bill Number 11560", "Assembly Bill 1223", "Assembly Number 9528",
// "Assembly Budget Bill 2400A", "Print 4574B" (no chamber: the sponsor says which).
// The Secretary may read several bills in one turn ("Calendar Number 147, Senate Print 7328A, ...
// Calendar Number 289, Senate Print 2280B, ..." to reconsider their votes, 2026-05-04, 3965:16).
const ITEM = /Calendar\s+Number\s+(\d+)(?:\s+--[^:;]{0,30}?--)?,?\s+(?:(Senate|Assembly)\s+)?(?:Budget\s+)?(?:(Bill|Print)\s+)?(?:(Number|No\.?)\s+)?(\d{1,5}(?:-?[A-Z])?)\b/gi;
// The next speaker's label ("ACTING PRESIDENT PERSAUD:", "SENATOR LANZA:") ends the Secretary's turn.
const LABEL = /\s[A-Z][A-Z'.\-]+(?:\s[A-Z][A-Z'.\-]+){0,3}:\s/g;
const SUBSTITUTION = /(Senate|Assembly)\s+(?:Bill|Print)\s+(?:(?:Number|No\.?)\s+)?(\d{1,5}[A-Z]?)\s+and\s+substitute\s+it\s+for\s+the\s+identical\s+(Senate|Assembly)\s+(?:Bill|Print)\s+(?:(?:Number|No\.?)\s+)?(\d{1,5}[A-Z]?),?\s+Third\s+Reading\s+Calendar\s+(\d+)/gi;
const SPEAKER = /\b(SENATOR [A-Z'\-]+(?: [A-Z'\-]+)?):/g;
const LAID_ASIDE = /Lay it aside|laid aside/i;
const DEBATE = /why do you rise|Will the sponsor yield|on the bill/i;
const VOTE_START = /Read the last section/i;
const TALLY = /Ayes,\s*(\d+)\.\s*Nays,\s*(\d+)/i;
/** "Ayes, 37. Ayes, 21." (2026-04-22, 3669): the second is likely the nays, and is given as printed. */
const AYES_TWICE = /Ayes,\s*(\d+)\.\s+Ayes,\s*(\d+)\./i;
const AYES_ONLY = /Ayes,\s*(\d+)\.(?=\s*(?:[A-Z][A-Z .'\-]+:\s*)?(?:If\s+)?The bill is (?:passed|lost)|\s*(?:[A-Z][A-Z .'\-]+:\s*)?the bill fails)/i;
/** The chair closing the bill, not a speaker's "if the bill is passed": its outcome, or its return to the
 * calendar when an earlier vote is reconsidered (2025-05-21, 3801), after which no vote is this bill's. */
const ANNOUNCED = /PRESIDENT(?:\s[A-Z.'\-]+){0,3}:\s+(?:If\s+)?The bills? (?:is (?:passed|lost)|fails|(?:is|are) restored to (?:its|their) place)/i;
const OUTCOME = /The bill is (passed|lost)|the bill (fails)/i;

type Read = { calendar_no: number; print_no: string; substitutes_for?: string };

/** The bills the Secretary reads in the turn that opens a block: [{ 1787, "A11560" }]. Empty when
 * the Secretary was cut off ("Calendar Number 256, Senate Print -- SENATOR LANZA: Lay it aside"). */
function readsIn(body: string, session?: number): Read[] {
  LABEL.lastIndex = Math.max(0, body.search(/Calendar/i) - 1); // past the reader's own label
  const end = LABEL.exec(body)?.index ?? body.length;
  const turn = body.slice(0, end);
  const out: Read[] = [];
  for (const m of turn.matchAll(ITEM)) {
    if (!(m[2] || m[3] || m[4])) continue; // "Calendar Number 1224 is high": no print
    // This item's own words: up to the next one read in the same turn, whose sponsor is not this bill's.
    const rest = turn.slice(m.index! + m[0].length).split(/Calendar\s+Number\s+\d/i)[0];
    // "Senate Print 1-2025": a print number with a year is a citation of another session's bill,
    // never this day's reading (#200, H6).
    // "Senate Print 1-2025", "Senate Bill 1 of 2025": a print number with a year is a citation; it
    // is this day's reading only when the year is in the transcript's session (#200, H6).
    // ", which we passed in June 2025" dates it too, as find_bill_discussion reads it.
    if (anotherSessions(rest, session)) continue;
    // No chamber word ("Print 4574B"): the sponsor says which; with no sponsor, it is not read as a bill.
    const sponsor = /^[^.]*?\bby\s+(Assembly\s*(?:member|woman|man)|Senators?\b|the\s+Committee\b)/i.exec(rest);
    if (!m[2] && !sponsor) continue;
    const chamber = m[2] ? m[2][0].toUpperCase() : /^Assembly/i.test(sponsor![1]) ? "A" : "S";
    out.push({ calendar_no: Number(m[1]), print_no: `${chamber}${m[5].toUpperCase().replace("-", "").replace(/^0+/, "")}` });
  }
  return out;
}

function statusOf(body: string): BlockStatus {
  const aside = LAID_ASIDE.exec(body.slice(0, 600));
  // Taken back: "Lay it aside." then "Read the last section" and a roll call (2026-01-12, 48:16).
  if (aside && !VOTE_START.test(body.slice(aside.index))) {
    const before = body.slice(0, aside.index);
    if (body.length < 900 || (!DEBATE.test(before) && !/Ayes,\s*\d+/i.test(before))) return "laid aside";
  }
  if (body.slice(0, 600).toLowerCase().includes("substitute") && body.length < 900) return "substituted";
  if (DEBATE.test(body)) return "debated";
  if (VOTE_START.test(body)) return "voted";
  return "read";
}

/** The count that closes a turn: its last, as the Secretary may correct it ("Ayes, 60. Nays, 1. Sorry. Also
 * Senator Rhoads. Ayes, 59. Nays, 2."). */
function tallyIn(body: string, from: number): { tally: string; end: number } | undefined {
  LABEL.lastIndex = from;
  const turn = body.slice(from, LABEL.exec(body)?.index ?? body.length);
  const twice = [...turn.matchAll(new RegExp(AYES_TWICE, "gi"))].at(-1);
  const t = [...turn.matchAll(new RegExp(TALLY, "gi")), ...turn.matchAll(/Ayes,\s*(\d+)\.(?!\s*Nays)/gi)].sort((x, y) => x.index - y.index).at(-1);
  // Unless it closes with a full count: "Ayes, 61. Ayes, 60. Nays, 1." is 60 to 1.
  if (t && t[2] === undefined && twice && t.index > twice.index && t.index < twice.index + twice[0].length) {
    return { tally: `Ayes ${twice[1]}, Ayes ${twice[2]} (as printed; the second is likely the nays)`, end: from + twice.index + twice[0].length };
  }
  return t && { tally: t[2] !== undefined ? `Ayes ${t[1]}, Nays ${t[2]}` : `Ayes ${t[1]}`, end: from + t.index + t[0].length };
}

/** The roll call's result, and where it closes in `body`: the end of the outcome ("The bill is
 * passed") when it follows the tally, else the end of the tally line. The first roll call counts, with the
 * Secretary's corrections right after its outcome ("Excuse me. In relation to Calendar 54 ... Ayes, 51.
 * Nays, 2.", 2025-01-22, 262). A later one in the block is a nomination's or another bill's. */
function resultOf(body: string): { result: string; end: number } | undefined {
  const [t] = [TALLY.exec(body), AYES_TWICE.exec(body), AYES_ONLY.exec(body)].filter((m) => m !== null).sort((x, y) => x.index - y.index);
  const announced = ANNOUNCED.exec(body);
  if (!t || (announced && t.index > announced.index)) return undefined;
  const first = tallyIn(body, t.index);
  if (!first) return undefined;
  let found = first;
  let outcome: string | null = null; // the chair does not always repeat it after a correction
  for (;;) {
    const o = OUTCOME.exec(body.slice(found.end, found.end + 300));
    if (o) outcome = (o[1] ?? o[2]).toLowerCase();
    const end = o ? found.end + o.index + o[0].length : found.end;
    const again = o && /^[^:]{0,60}THE SECRETARY:/.exec(body.slice(end));
    const corrected = again && tallyIn(body, end + again[0].length);
    if (!corrected || corrected.tally === found.tally) return { result: outcome ? `${outcome}, ${found.tally}` : found.tally, end };
    found = corrected;
  }
}

/** Every block in a transcript, whatever bill it reads. */
export function allBlocks(text: string, session?: number): Array<FloorBlock & { reads: Read[] }> {
  const lines = numberedLines(text);
  const flat = lines.map((l) => l.text).join(" ");
  const offs: number[] = [];
  let o = 0;
  for (const l of lines) {
    offs.push(o);
    o += l.text.length + 1;
  }
  const lineAt = (pos: number) => {
    let lo = 0;
    let hi = offs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (offs[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lines[lo];
  };
  const subs = new Map<string, string>(); // "calendar|print read" -> print substituted for
  for (const m of flat.matchAll(SUBSTITUTION)) {
    subs.set(`${Number(m[5])}|${printKey(m[1], m[2])}`, `${m[3][0].toUpperCase()}${m[4].toUpperCase()}`);
  }
  // Each reading once, by where its "Calendar Number" is.
  const at = (m: RegExpMatchArray) => m.index! + m[0].search(/Calendar\s+Number/i);
  const starts = [...flat.matchAll(READ), ...flat.matchAll(READ_OTHER)].sort((a, b) => at(a) - at(b)).filter((m, i, all) => i === 0 || at(m) !== at(all[i - 1]));
  const out: Array<FloorBlock & { reads: Read[] }> = [];
  starts.forEach((r, i) => {
    // A reading after a correction starts at its own words, not at "I'm sorry".
    const startOf = (m: RegExpMatchArray) => (/^[A-Z.'\- ]+:/.test(m[0]) ? m.index! : at(m));
    const s = startOf(r);
    const e = i + 1 < starts.length ? startOf(starts[i + 1]) : flat.length;
    const body = flat.slice(s, e);
    const reads = readsIn(body, session);
    const printNo = reads[0]?.print_no ?? null;
    const calendarNo = Number(r[1]);
    const first = lineAt(s);
    const vote = resultOf(body);
    // What follows the vote ("Calendar 663 is high and will be laid aside") says nothing of this bill.
    const status = statusOf(vote ? body.slice(0, vote.end) : body.slice(0, ANNOUNCED.exec(body)?.index));
    const res = status === "laid aside" ? undefined : vote; // a vote later in the block is on something else
    // A debated or voted moment ends where its roll call closes (maintainer decision, 2026-12-18); a laid-aside
    // or read one runs to the next bill read.
    const end = res && (status === "debated" || status === "voted") ? s + res.end : e;
    const last = lineAt(Math.max(s, end - 1));
    const speakers = [...new Set([...body.slice(0, end - s).matchAll(SPEAKER)].map((m) => m[1]))].sort().map((x) => x.replace(/^SENATOR /, ""));
    const sub = printNo ? subs.get(`${calendarNo}|${keyOf(printNo)}`) : undefined;
    const result = res?.result;
    out.push({
      status,
      calendar_no: calendarNo,
      print_no: printNo ?? "",
      ...(sub ? { substitutes_for: sub } : {}),
      pages: `${first.page}:${first.line}-${last.page}:${last.line}`,
      ...(result ? { result } : {}),
      speakers,
      reads: reads.map((x) => {
        const sb = subs.get(`${x.calendar_no}|${keyOf(x.print_no)}`);
        return sb ? { ...x, substitutes_for: sb } : x;
      }),
    });
  });
  return out;
}

/** The blocks where one of `prints` is read (same chamber and number, any amendment letter). */
export function blocksFor(text: string, prints: string[], session?: number): FloorBlock[] {
  const want = new Set(prints.map(keyOf).filter((k): k is string => k !== null));
  if (!want.size) return [];
  const out: FloorBlock[] = [];
  for (const { reads, status, pages, result, speakers } of allBlocks(text, session)) {
    // The bill's own reading, when the Secretary read several bills in one turn.
    const r = reads.find((x) => want.has(keyOf(x.print_no)!));
    if (!r) continue;
    out.push({
      status, calendar_no: r.calendar_no, print_no: r.print_no,
      ...(r.substitutes_for ? { substitutes_for: r.substitutes_for } : {}),
      pages, ...(result ? { result } : {}), speakers,
    });
  }
  return out;
}

type Obj = Record<string, any>;

/** Every print to look for: the bill, its amendments, their same-as bills and its substitute
 * (fields of the Open Legislation bill record: basePrintNo, amendments.items[v].printNo and
 * .sameAs.items[].printNo, substitutedBy.basePrintNo). A bill of another session with one of those
 * numbers is another bill, and is left out. Sorted. */
export function printsToFind(bill: Obj): string[] {
  const out = new Set<string>();
  const same = (x: Obj) => x?.session === undefined || bill?.session === undefined || x.session === bill.session;
  if (typeof bill?.basePrintNo === "string") out.add(bill.basePrintNo);
  if (typeof bill?.printNo === "string") out.add(bill.printNo);
  for (const am of Object.values((bill?.amendments?.items ?? {}) as Record<string, Obj>)) {
    if (typeof am?.printNo === "string") out.add(am.printNo);
    for (const s of (am?.sameAs?.items ?? []) as Obj[]) if (typeof s?.printNo === "string" && same(s)) out.add(s.printNo);
  }
  if (typeof bill?.substitutedBy?.basePrintNo === "string" && same(bill.substitutedBy)) out.add(bill.substitutedBy.basePrintNo);
  return [...out].sort();
}
