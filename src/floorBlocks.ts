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
import { attachedYearsAfter } from "./billDiscussion.js";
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
  /** "passed, Ayes 44, Nays 16", when the block has a roll call. */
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
// What follows "Calendar Number N," at the head of a block: "Senate Print 3394A", "Senate Print
// Number 8263", "Assembly Bill Number 11560", "Assembly Bill 1223", "Assembly Number 9528",
// "Assembly Budget Bill 2400A", "Print 4574B" (no chamber: the sponsor says which).
// The Secretary may read several bills in one turn ("Calendar Number 147, Senate Print 7328A, ...
// Calendar Number 289, Senate Print 2280B, ..." to reconsider their votes, 2026-05-04, 3965:16).
const ITEM = /Calendar\s+Number\s+(\d+),?\s+(?:(Senate|Assembly)\s+)?(?:Budget\s+)?(?:(Bill|Print)\s+)?(?:(Number|No\.?)\s+)?(\d{1,5}(?:-?[A-Z])?)\b/gi;
// The next speaker's label ("ACTING PRESIDENT PERSAUD:", "SENATOR LANZA:") ends the Secretary's turn.
const LABEL = /\s[A-Z][A-Z'.\-]+(?:\s[A-Z][A-Z'.\-]+){0,3}:\s/g;
const SUBSTITUTION = /(Senate|Assembly)\s+(?:Bill|Print)\s+(?:(?:Number|No\.?)\s+)?(\d{1,5}[A-Z]?)\s+and\s+substitute\s+it\s+for\s+the\s+identical\s+(Senate|Assembly)\s+(?:Bill|Print)\s+(?:(?:Number|No\.?)\s+)?(\d{1,5}[A-Z]?),?\s+Third\s+Reading\s+Calendar\s+(\d+)/gi;
const SPEAKER = /\b(SENATOR [A-Z'\-]+(?: [A-Z'\-]+)?):/g;
const LAID_ASIDE = /Lay it aside|laid aside/i;
const DEBATE = /why do you rise|Will the sponsor yield|on the bill/i;
const VOTE_START = /Read the last section/i;
const TALLY = /Ayes,\s*(\d+)\.\s*Nays,\s*(\d+)/;
const AYES_ONLY = /Ayes,\s*(\d+)\.(?=\s*(?:[A-Z][A-Z .'\-]+:\s*)?(?:If\s+)?The bill is (?:passed|lost)|\s*(?:[A-Z][A-Z .'\-]+:\s*)?the bill fails)/i;
const OUTCOME = /The bill is (passed|lost)|the bill (fails)/i;

type Read = { calendar_no: number; print_no: string; substitutes_for?: string };

/** The bills the Secretary reads in the turn that opens a block: [{ 1787, "A11560" }]. Empty when
 * the Secretary was cut off ("Calendar Number 256, Senate Print -- SENATOR LANZA: Lay it aside"). */
function readsIn(body: string, session?: number): Read[] {
  LABEL.lastIndex = "THE SECRETARY:".length;
  const end = LABEL.exec(body)?.index ?? body.length;
  const turn = body.slice(0, end);
  const out: Read[] = [];
  for (const m of turn.matchAll(ITEM)) {
    if (!(m[2] || m[3] || m[4])) continue; // "Calendar Number 1224 is high": no print
    // This item's own words only: up to the next "Calendar Number" in the same turn (#177 review,
    // round 3), so a chamberless item never borrows the next item's sponsor.
    const after = turn.slice(m.index! + m[0].length);
    const next = after.search(/Calendar\s+Number\s+\d/i);
    const rest = next >= 0 ? after.slice(0, next) : after;
    // "Senate Print 1-2025": a print number with a year is a citation of another session's bill,
    // never this day's reading (#200, H6).
    // "Senate Print 1-2025", "Senate Bill 1 of 2025": a print number with a year is a citation; it
    // is this day's reading only when the year is in the transcript's session (#200, H6).
    // ", which we passed in June 2025": a past act with a year dates the bill too (as find_bill_discussion reads it).
    const years = attachedYearsAfter(rest);
    if (years.some((y) => session === undefined || sessionOf(y) !== sessionOf(session))) continue;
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
    if (body.length < 900 || (!DEBATE.test(before) && !/Ayes,\s*\d+/.test(before))) return "laid aside";
  }
  if (body.slice(0, 600).toLowerCase().includes("substitute") && body.length < 900) return "substituted";
  if (DEBATE.test(body)) return "debated";
  if (VOTE_START.test(body)) return "voted";
  return "read";
}

/** The roll call's result, and where it closes in `body`: the end of the outcome ("The bill is
 * passed") when it follows the tally, else the end of the tally line. */
function resultOf(body: string): { result: string; end: number } | undefined {
  const t = TALLY.exec(body) ?? AYES_ONLY.exec(body);
  if (!t) return undefined;
  const tally = t[2] !== undefined ? `Ayes ${t[1]}, Nays ${t[2]}` : `Ayes ${t[1]}`;
  const after = t.index + t[0].length;
  const o = OUTCOME.exec(body.slice(t.index, after + 300));
  const outcome = o ? (o[1] ?? o[2]).toLowerCase() : null;
  return { result: outcome ? `${outcome}, ${tally}` : tally, end: o ? t.index + o.index + o[0].length : after };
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
  const starts = [...flat.matchAll(READ)];
  const out: Array<FloorBlock & { reads: Read[] }> = [];
  starts.forEach((r, i) => {
    const s = r.index!;
    const e = i + 1 < starts.length ? starts[i + 1].index! : flat.length;
    const body = flat.slice(s, e);
    const reads = readsIn(body, session);
    const printNo = reads[0]?.print_no ?? null;
    const calendarNo = Number(r[1]);
    const first = lineAt(s);
    const status = statusOf(body);
    const res = resultOf(body);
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
 * .sameAs.items[].printNo, substitutedBy.basePrintNo). Sorted. */
export function printsToFind(bill: Obj): string[] {
  const out = new Set<string>();
  if (typeof bill?.basePrintNo === "string") out.add(bill.basePrintNo);
  if (typeof bill?.printNo === "string") out.add(bill.printNo);
  for (const am of Object.values((bill?.amendments?.items ?? {}) as Record<string, Obj>)) {
    if (typeof am?.printNo === "string") out.add(am.printNo);
    for (const s of (am?.sameAs?.items ?? []) as Obj[]) if (typeof s?.printNo === "string") out.add(s.printNo);
  }
  if (typeof bill?.substitutedBy?.basePrintNo === "string") out.add(bill.substitutedBy.basePrintNo);
  return [...out].sort();
}
