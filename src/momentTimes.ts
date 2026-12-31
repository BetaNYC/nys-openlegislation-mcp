/**
 * The second a bill comes up in a Senate video (#181, #182, #184). Design and measurements:
 * docs/moment-times.md.
 *
 * Floor: the official transcript says what was said, with no times; our machine transcript of the
 * same video has times, and mishears numbers ("Senate print 846 a" for 8646A). Lining up the words of
 * the two gives each official line its second in the video, even where the number was misheard.
 *
 * Committees have no official transcript. There the Senate's record says the bill was before that
 * committee that day, and the time is where its number is said in that meeting's recording.
 *
 * Worked out when asked, from tables every corpus with machine transcripts has, so nothing new is
 * stored. The official transcript is only read, never changed. An unsure time is not given.
 */
import { queryCorpus, sessionOf } from "./db.js";
import { numberedLines, type FloorBlock } from "./floorBlocks.js";
import { anotherSessions, attachedYearsBefore, plainPassage, type billNumber } from "./billDiscussion.js";
import { hasTables, normalizeBillNumbers, timedLink } from "./machineTranscripts.js";

type Row = Record<string, any>;
export type Sure = "high" | "medium";
/** Opens the video at a moment. `ends_at`: when its vote is announced. */
export type MomentVideo = { url: string; starts_at: string; ends_at?: string; sure: Sure };
export type Recording = { url: string; title: string };

// ─── Lining up two texts ─────────────────────────────────────────────────────

const words = (s: string): string[] => s.toLowerCase().replace(/(\d),(?=\d{3})/g, "$1").match(/[a-z0-9]+/g) ?? [];

/** Where each run of `n` words that occurs once in a[from, to) starts. */
function runsOnce(a: string[], from: number, to: number, n: number): Map<string, number> {
  const at = new Map<string, number>();
  for (let i = from; i + n <= to; i++) {
    const k = a.slice(i, i + n).join(" ");
    at.set(k, at.has(k) ? -1 : i);
  }
  return at;
}

/** The longest list of pairs that goes forward in both texts (pairs come sorted by the first). */
function forward(pairs: Array<[number, number]>): Array<[number, number]> {
  const ends: number[] = []; // ends[len] = the pair that closes the best list of that length
  const prev: number[] = [];
  pairs.forEach(([, j], k) => {
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[ends[mid]][1] < j) lo = mid + 1;
      else hi = mid;
    }
    prev[k] = lo ? ends[lo - 1] : -1;
    ends[lo] = k;
  });
  const out: Array<[number, number]> = [];
  for (let k = ends.at(-1) ?? -1; k >= 0; k = prev[k]) out.push(pairs[k]);
  return out.reverse();
}

/**
 * Which word of `b` is which word of `a`: runs of six words said once in each text are matched, in
 * order, then the gaps between them the same way with shorter runs, down to three. A sentence said
 * twice (a bill read, laid aside, and read again) is only matched inside a gap where it is said once.
 */
export function lineUp(a: string[], b: string[]): Map<number, number> {
  const out = new Map<number, number>();
  const step = (a0: number, a1: number, b0: number, b1: number, n: number): void => {
    if (n < 3 || a1 - a0 < 3 || b1 - b0 < 3) return;
    const inB = runsOnce(b, b0, b1, n);
    const pairs: Array<[number, number]> = [];
    for (const [k, i] of runsOnce(a, a0, a1, n)) {
      const j = i < 0 ? -1 : inB.get(k) ?? -1;
      if (j >= 0) pairs.push([i, j]);
    }
    const chain = forward(pairs);
    let i0 = a0;
    let j0 = b0;
    for (const [i, j] of [...chain, [a1, b1]]) {
      if (i > i0 && j > j0) step(i0, i, j0, j, n - 1);
      if (i === a1) break;
      for (let t = 0; t < n; t++) if (i + t >= i0 && j + t >= j0) out.set(i + t, j + t);
      i0 = Math.max(i0, i + n);
      j0 = Math.max(j0, j + n);
    }
  };
  step(0, a.length, 0, b.length, 6);
  return out;
}

// ─── The floor ───────────────────────────────────────────────────────────────

/** A bill's reading: "Calendar Number 7, Senate Print 8646A, by Senator Gonzalez, an act to amend the Election Law". */
const READING_WORDS = 25;
/** Matched words of the reading for a sure time, and for any time at all. */
export const SURE_WORDS = 15;
export const LEAST_WORDS = 6;
/** The words that close a roll call, and how many of them must match for an end time. */
const CLOSING_WORDS = 15;
const LEAST_CLOSING = 5;
/** The matched words must be together in the recording too, not spread over it. */
const SPREAD = 60;
/** A silence this long is a pause between two things said, never the middle of a sentence. */
const PAUSE_S = 2.5;
/** Where the calendar and print numbers are said: this many words from the start of the reading. */
const NUMBERS_WITHIN = 16;
const CALENDAR_WITHIN = 5;

/** `at` and `until`: when each word starts and stops. */
type Heard = { rec: Row; words: string[]; at: number[]; until: number[] };

/** A recording's words, each with its second: a segment's time shared out over its words. */
export function heardWords(rec: Row, segments: Row[]): Heard {
  const out: Heard = { rec, words: [], at: [], until: [] };
  for (const s of segments) {
    const w = words(s.text);
    const each = (s.end_s - s.start_s) / Math.max(1, w.length);
    w.forEach((x, k) => { out.words.push(x); out.at.push(s.start_s + each * k); out.until.push(s.start_s + each * (k + 1)); });
  }
  return out;
}

/** From the recording's word `j`, `steps` words on (or back, below 0), stopping at a pause: the words
 * the machine missed there were not said across a recess. */
function stepTo(h: Heard, j: number, steps: number): number {
  const d = Math.sign(steps);
  for (let k = 0; k < Math.abs(steps); k++) {
    const next = j + d;
    if (next < 0 || next >= h.words.length) break;
    if ((d > 0 ? h.at[next] - h.until[j] : h.at[j] - h.until[next]) > PAUSE_S) break;
    j = next;
  }
  return j;
}

/** Official word `from` in the recording, read from the matched words of the `n` after it (or, with `n`
 * below 0, before it), and how many matched. Null when they are not together in the recording. */
function placeOf(map: Map<number, number>, h: Heard, from: number, n: number): { j: number; matched: number } | null {
  const near: Array<[number, number]> = [];
  for (let i = Math.min(from, from + n + 1); i <= Math.max(from, from + n - 1); i++) if (map.has(i)) near.push([i, map.get(i)!]);
  if (!near.length || near.at(-1)![1] - near[0][1] > SPREAD) return null;
  const [i, j] = n > 0 ? near[0] : near.at(-1)!;
  return { j: stepTo(h, j, from - i), matched: near.length };
}

const SMALL = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
/** The digits of a word that says a number ("seven", "eighty", "8646a", "s8646"), or null. */
function digitsOf(w: string): string | null {
  const m = /^[sa]?(\d+)[a-z]?$/.exec(w);
  if (m) return m[1];
  if (SMALL.includes(w)) return String(SMALL.indexOf(w));
  return TENS.includes(w) ? String(20 + 10 * TENS.indexOf(w)) : null;
}

/** What a run of number words says, read whole: "76 35" is 7635, "six twenty four" 624, "twenty seven" 27,
 * "seven thousand" 7000, "10000 167" 10167. Never a part of it (the 7 of "twenty seven"). */
function numbersSaid(run: string[]): string[] {
  const scaled: string[] = []; // "five hundred" is 500 before anything is added to it
  for (const x of run) scaled.push(x === "hundred" ? `${scaled.pop() ?? 1}00` : x === "thousand" ? `${scaled.pop() ?? 1}000` : digitsOf(x)!);
  // A round number takes what is said after it: "20 4" is 24.
  const added: string[] = [];
  for (const x of scaled) {
    const last = added.at(-1);
    const zeros = /0+$/.exec(last ?? "")?.[0].length ?? 0;
    if (zeros && Number(last) && x.length <= zeros) added.push(String(Number(added.pop()) + Number(x)));
    else added.push(x);
  }
  // Digits run together as heard ("130 4"), but never a spoken "twenty seven" as 207.
  return run.some((x) => TENS.includes(x)) ? [added.join("")] : [scaled.join(""), added.join("")];
}

/** A number word, or what multiplies one. */
const numberWord = (w: string): string | null => (w === "hundred" || w === "thousand" || digitsOf(w) !== null ? w : null);

/** The runs of number words that start in the recording's words [from, to), with where each starts. */
function numberRuns(h: Heard, from: number, to: number): Array<{ at: number; run: string[] }> {
  const out: Array<{ at: number; run: string[] }> = [];
  let end = -2;
  const paused = (k: number) => k > 0 && h.at[k] - h.until[k - 1] > PAUSE_S;
  let k = Math.max(0, from);
  // A number cut by the start of the window is read from its own start.
  while (k > 0 && !paused(k) && numberWord(h.words[k]) !== null && numberWord(h.words[k - 1]) !== null) k--;
  for (; k < h.words.length && (k < to || end === k - 1); k++) {
    const d = numberWord(h.words[k]);
    if (d === null) continue;
    if (end !== k - 1 || paused(k)) out.push({ at: k, run: [] });
    out.at(-1)!.run.push(d);
    end = k;
  }
  return out;
}

/** The calendar number, then at once a print number broken up ("1609 714 22 a"): at least three digits more,
 * so "624 5" is not calendar 624. */
const misheardPrint = (run: string[], calendar: string): boolean => calendar.length > 2 && run[0] === calendar && run.slice(1).join("").length > 2;

/** Whether this bill's calendar number or print number is said at the recording's word `j`. One is
 * enough, as the other is often misheard ("calendar number seven, Senate print 846 a"). */
function numbersAt(h: Heard, j: number, b: Reading): boolean {
  const print = b.print_no.replace(/\D/g, "");
  const calendar = String(b.calendar_no);
  // From a little before: the first matched word can be a few words into the reading. Not over a pause.
  const from = stepTo(h, j, -3);
  return numberRuns(h, from, j + NUMBERS_WITHIN).some(({ at, run }) => {
    const said = numbersSaid(run);
    // The calendar number comes first; a small one later on is a section of law ("section 2").
    return said.includes(print) || (at <= j + CALENDAR_WITHIN && (said.includes(calendar) || said.includes(calendar + print) || misheardPrint(run, calendar)));
  });
}

/** What of a moment says where it is and which bill it is. */
export type Reading = Pick<FloorBlock, "pages" | "status" | "calendar_no" | "print_no" | "result">;

/** A speaker's label ("THE SECRETARY:") is printed, never said. */
const LABEL = /^[A-Z][A-Z.'\u2019-]*(?:\s+[A-Z][A-Z.'\u2019-]*){0,4}:\s*/;

/** Each moment's place in one of the day's recordings, or null where the words do not match well
 * enough, or the numbers said there are another bill's (every appropriation bill is read alike). */
export function timeBlocks(text: string, blocks: Reading[], recordings: Heard[]): Array<MomentVideo | null> {
  const said: string[] = [];
  const lineStart = new Map<string, number>();
  const lineEnd = new Map<string, number>();
  for (const l of numberedLines(text)) {
    lineStart.set(`${l.page}:${l.line}`, said.length);
    said.push(...words(l.text.replace(LABEL, "")));
    lineEnd.set(`${l.page}:${l.line}`, said.length - 1);
  }
  const best: Array<{ matched: number; video: MomentVideo } | null> = blocks.map(() => null);
  for (const h of recordings) {
    const map = lineUp(said, h.words);
    blocks.forEach((b, k) => {
      const [first, last] = b.pages.split("-");
      const from = lineStart.get(first);
      if (from === undefined) return;
      const start = placeOf(map, h, readingAt(said, from, lineEnd.get(last) ?? from, b.calendar_no), READING_WORDS);
      if (!start || start.matched < LEAST_WORDS || start.matched <= (best[k]?.matched ?? 0)) return;
      if (!numbersAt(h, start.j, b)) return;
      const second = h.at[start.j];
      const end = b.result ? voteClose(map, h, start.j, lineEnd.get(last) ?? 0, b) : null;
      const { url, offset } = timedLink(h.rec.source_id, h.rec.url, second);
      best[k] = {
        matched: start.matched,
        video: {
          url, starts_at: offset,
          ...(end !== null && end > second ? { ends_at: timedLink(h.rec.source_id, h.rec.url, end).offset } : {}),
          sure: start.matched >= SURE_WORDS ? "high" : "medium",
        },
      };
    });
  }
  return best.map((x) => x?.video ?? null);
}

/** Where a bill's own reading starts in a turn that reads several: at its "Calendar Number N". */
function readingAt(said: string[], from: number, to: number, calendarNo: number): number {
  for (let i = from; i < to; i++) if (said[i] === "calendar" && said[i + 1] === "number" && said[i + 2] === String(calendarNo)) return i;
  return from;
}

/** How "Ayes" and "Nays" are heard ("eyes 60 days one", "I's 61"). */
const AYES_HEARD = /^(?:ayes?|eyes?|i|s|ice|as)$/;
const NAYS_HEARD = /^(?:nays?|names?|days?|nace|knees|maze)$/;
/** How a bill's house is heard before its number ("center print 995"). */
const HOUSE_HEARD = /^(?:senate|center|assembly|assemblymember|semi|assignment)$/;

/** Whether the count said in the recording's words [from, to) is this vote's: ayes with ayes, nays with
 * nays. Null when no count is heard. Any clear conflict is false. */
function countSaid(h: Heard, from: number, to: number, b: Reading): boolean | null {
  const ayes = /Ayes (\d+)/.exec(b.result!)?.[1];
  const nays = /Nays (\d+)/.exec(b.result!)?.[1] ?? "0";
  let agrees: boolean | null = null;
  for (const { at, run } of numberRuns(h, from, to)) {
    const said = numbersSaid(run).filter((x) => x.length <= 2);
    if (!said.length) continue;
    const before = h.words[at - 1] ?? "";
    // "Ayes 40, ayes 19": the second is the nays, misheard.
    const right = NAYS_HEARD.test(before) || (AYES_HEARD.test(before) && agrees) ? nays : AYES_HEARD.test(before) ? ayes : null;
    if (right === null) { // "voting on calendar 4": no count
      if (said.includes(String(b.calendar_no))) continue;
      if (!said.includes(ayes!)) agrees ??= false;
      else agrees = true;
    } else if (!said.includes(right!)) return false;
    else agrees = true;
  }
  return agrees;
}

/** Whether another bill's calendar or print number is read in the recording's words [from, to). */
function anotherRead(h: Heard, from: number, to: number, b: Reading): boolean {
  const print = b.print_no.replace(/\D/g, "");
  return numberRuns(h, from, to).some(({ at, run }) => {
    const said = numbersSaid(run);
    const near = h.words.slice(Math.max(from, at - 4), at);
    const after = h.words.slice(at + run.length, at + run.length + 6);
    // "calendar 18, the Senate print", "center print 995 by": a print is three digits or more, and read with its sponsor.
    const calendar = near.includes("calendar") && !said.includes(String(b.calendar_no)) && after.some((w) => HOUSE_HEARD.test(w));
    const bill = near.some((w) => HOUSE_HEARD.test(w)) && said.some((x) => x.length > 2) && !said.includes(print) && after.slice(0, 2).includes("by");
    return calendar || bill;
  });
}

/** When a vote is announced: the closing words match, and the count said there is this vote's (or none was
 * heard, only "passed"). None when another bill was read since this one's own numbers, or the words
 * are about a nomination: that may be its vote. */
function voteClose(map: Map<number, number>, h: Heard, start: number, to: number, b: Reading): number | null {
  const end = placeOf(map, h, to, -CLOSING_WORDS);
  if (!end || end.matched < LEAST_CLOSING) return null;
  const from = Math.max(start, end.j - CLOSING_WORDS);
  const closing = h.words.slice(from, end.j + 1);
  if (closing.some((w) => /^(?:nomin\w+|confirmed|confirmation)$/.test(w))) return null;
  if (!(countSaid(h, from, end.j + 1, b) ?? closing.some((w) => /^(?:pass|passed|lost|fails)$/.test(w)))) return null;
  return anotherRead(h, afterNumbers(h, start), end.j, b) ? null : h.until[end.j];
}

/** The recording's word after a reading's own numbers: its calendar number and, close behind, its print. */
function afterNumbers(h: Heard, start: number): number {
  const [calendar, print] = numberRuns(h, stepTo(h, start, -3), start + NUMBERS_WITHIN);
  if (!calendar) return start;
  const end = calendar.at + calendar.run.length;
  return print && print.at - end <= 4 ? print.at + print.run.length : end;
}

const RECORDINGS = `SELECT r.source_id, r.url, r.title FROM video_sittings s JOIN video_recordings r ON r.sitting_id = s.sitting_id
  JOIN machine_transcripts m ON m.source_id = r.source_id
  WHERE s.event_date = ? AND s.kind = ? AND ',' || s.chambers || ',' LIKE '%,senate,%' ORDER BY s.ordinal, r.source_id`;
const SEGMENTS = "SELECT start_s, end_s, text FROM machine_transcript_segments WHERE source_id = ? ORDER BY i";

/** Each moment of one floor transcript with its time in that day's video, and the day's recordings.
 * No recordings, or a copy with no machine transcripts: no times. */
export async function floorMomentTimes(dateTime: string, text: string, blocks: FloorBlock[]): Promise<{ times: Array<MomentVideo | null>; recordings: Recording[] }> {
  const recs = await queryCorpus((db) => (hasTables(db)
    ? (db.prepare(RECORDINGS).all(dateTime.slice(0, 10), "floor") as Row[]).map((r) => heardWords(r, db.prepare(SEGMENTS).all(r.source_id)))
    : []));
  if (!recs?.length) return { times: blocks.map(() => null), recordings: [] };
  return { times: timeBlocks(text, blocks, recs), recordings: recs.map(({ rec }) => ({ url: rec.url, title: rec.title })) };
}

// ─── Committees ──────────────────────────────────────────────────────────────

/** A name, but no day or month ("by Friday"). */
const NAME = String.raw`(?!(?:Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day\b|January|February|March\b|April|June|July|August|September|October|November|December|Far\b)[A-Z][\w'\u2019-]+`;
/** After the number, when a bill is read out: "an act to amend ...", maybe with a name first. */
const ACT_AFTER = new RegExp(String.raw`^\W{0,3}(?:(?:[A-Za-z]|[Aa]lpha)\b\W{0,3})?(?:${NAME}(?:\s${NAME})?\W{1,2})?(?:is\s+)?an?\s+act\b`);
/** ... or its sponsor: "by Senator Liu", "sponsored by myself", "Senate sponsor Fahey". */
const SPONSOR_AFTER = new RegExp(String.raw`^\W{0,3}(?:(?:[A-Za-z]|[Aa]lpha)\b\W{0,3})?(?:(?:is|also|again)\W+){0,2}(?:(?:[Ss]ponsored\s+by|[Ss]ponsored|[Ss]ponsors?|carried\s+by|by)\s+(?:the\s+)?(?:[Ss]enator|yours\s+truly|me\b|myself|our\b|committee|[Cc]hair|${NAME})|(?:for\s+)?[Ss]enator\s|[Ss]enate\s+sponsor)`);
/** ... or the sponsor's name alone, as Rules calls them ("9682, Liu."). */
const NAME_AFTER = new RegExp(String.raw`^\s?-?\s?(?:[A-Z]\b)?[,\u2026]?\s+(?!(?:Senate|Assembly|Section|New|The|In|And|We|It|This|That|Of|Is|I)\b)${NAME}`);
/** The sponsor, then "an act" (heard as "and act", "enact"), is a bill read out: "by Senator Myrie. An act to amend". */
const THEN_ACT = /^[^?!]{0,70}?\b(?:(?:an?|and|in)\s+act|enact)\b/i;
/** The chair takes it back: "Senate Bill 553. I'm sorry, I missed one." */
const TAKEN_BACK = /^\W{0,3}(?:[A-Z]\b\W{0,3})?(?:oh,?\s+)?(?:i'm\s+)?sorry\b|^[^?!]{0,40}\bmistaken/i;
/** The name said for the bill's sponsor. */
const NAME_SAID = new RegExp(String.raw`^\W{0,3}(?:[A-Z]\b\W{0,3})?(?:[a-z]+\s+){0,3}(?:[Ss]ponsor(?:ed)?(?:\s+by)?\s+)?(?:Senator\s+)?(${NAME})`);
/** Before the number, when the chair comes to a bill: "the next bill on today's agenda is", "bill is reported,". */
const LINK = String.raw`(?:\W+(?:is|are|number|no|print|senate|bill|on|in|of|the|today|s|our|my|agenda|this|will|be|item|that|have|we|and|for|committee|up|by|senator|also|i|believe|its?|so|far)\b)`;
const CALLED_BEFORE = new RegExp(String.raw`\b(?:next|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final|last(?:\s+but\s+not\s+least)?)\b(?:\W+\w+){0,4}?\W+(?:bill|item|print|agenda)\b${LINK}{0,10}\W*$|\bnext(?:\s+is)?\W*$|\bconsideration\b${LINK}{0,3}\W*$|\breport\w*\b(?:\W+(?:at|and|in|is|to|out)\b){0,2}\W*$`, "i");
/** ... or nothing before it in the sentence: "Senate Bill 441A, an act to ...". */
const OPENS = /^\W*(?:(?:so|okay|ok|and|all right|now|then|next|with that|uh|um|senator)\W+){0,4}(?:(?:senate|bill|print|number|no|s|as|asks?|asked|pass|passed|the|item)\b\W*){0,4}$/i;
/** Rules' own words before the next number: "all in favor, opposed, the bill is ...". */
const RULES_BEFORE = /\b(?:oppos\w*|favor|report\w*|record\w*|moved|passed|sponsors?)\b[^?!]{0,60}$/i;
/** Talk about a bill, in the sentence before its number or after its sponsor: a speaker's words, never the chair's call. */
const TALK = /\b(?:support\w*|oppose|oppositions?|urg(?:e|ing)|should|testif\w*|testimony|advocat\w*|coalition|another bill|deserves?)\b/i;
/** A number that counts, costs or cites something is no bill. */
const COUNTS_AFTER = /^\s*,?\s*(?:people|persons?|dollars?|members|percent|million|billion|thousand|hundred|signatures|jobs|units|homes|days|hours|years|feet|miles|words|pages|students|residents|new yorkers|americans|of the)\b/i;
const CITES_BEFORE = /(?:\$|\b(?:section|sections|chapter|article|title|calendar|page|room|route|over|under|about|nearly|almost|around|than|costs?))\s*(?:number|no\.?)?\s*$/i;
/** A bill named and then talked of ("S106 goes into third reading") or listed ("S104, S105"), not taken up. */
const TOLD_AFTER = /^\s?-?\s?(?:[A-Z]\b)?\s*(?:[a-z]|[,;]?\s*(?:and\s+|or\s+)?(?:[Ss]\W?)?\d)/;
/** The house said right before a number. */
const HOUSE_BEFORE = /(?:\b(Senate|Assembly)(?:\s+(?:Budget|Bill|Print|Number|No\.?))*\W{0,3}|(?<![\w'\u2019.-])([SA])\W{0,2})$/i;
/** A number read out digit by digit ("3-2-4-3, Parker") is too easily another one. */
const SPELLED = /^\d(?:[ .,-]\d){2,}$/;
/** The digits next to it make it part of a longer number ("864 6" is 8646). */
const digitsTouch = (head: string, tail: string): boolean => /\d[ .,-]?$/.test(head) || /^[ .,-]?\d/.test(tail);

/** `bill`: its record, for the sponsor. */
export type MeetingBill = NonNullable<ReturnType<typeof billNumber>> & { bill?: Row | null };

const surname = (name: unknown): string => String(name ?? "").toUpperCase().replace(/\s+[A-Z]$/, "").replace(/[^A-Z]/g, "");
/** Letters to change to make one name the other. */
function apart(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) row = row.reduce<number[]>((next, up, j) => [...next, j ? Math.min(up + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) : i], []);
  return row[b.length];
}
/** The name said is plainly another senator's, not this bill's sponsor misheard ("Mayor" for Mayer,
 * "Weber" for Webb). */
function anothersBill(said: string | undefined, bill: Row | null | undefined, senators: string[]): boolean {
  const sponsor = surname(bill?.sponsor?.member?.shortName);
  const name = surname(said);
  return Boolean(sponsor && name && name !== sponsor && senators.includes(name) && apart(name, sponsor) > 2);
}


/**
 * Where a committee's recording takes up one of these bills. Best is a whole call: the chair comes to the
 * bill and reads it out ("The next bill is Senate Bill 441A by Senator Myrie", "9682, Liu" after "bill is
 * reported"). Next, a place that only reads it out ("Senate Bill 441A, an act to"), then half a call: only
 * the words before the number, or only those after it. Last, a place that names it by house and number and
 * is not talk. A number alone counts only when called. `senators`: surnames, to tell another senator's
 * bill. The segments are read as one text, so a house or a year said across a break still counts.
 */
export function calledAt(segments: Row[], bills: MeetingBill[], session: number, senators: string[] = []): { second: number; sure: Sure; whole: boolean } | null {
  const texts = segments.map((s) => plainPassage(normalizeBillNumbers(s.text)));
  const starts: number[] = [];
  let length = 0;
  for (const t of texts) { starts.push(length); length += t.length + 1; }
  const all = texts.join(" ");
  const first: Array<{ at: number; second: number; sure: Sure } | undefined> = []; // [3] a whole call, [2] read out, [1] half a call, [0] named
  for (const b of bills) {
    // "96.82" and "52 57" are how speech recognition writes 9682 and 5257.
    for (const m of all.matchAll(new RegExp("0*" + b.number.split("").join("[ .,-]?"), "g"))) {
      const at = m.index!;
      const head = all.slice(Math.max(0, at - 160), at);
      const tail = all.slice(at + m[0].length, at + m[0].length + 200);
      if (digitsTouch(head, tail) || COUNTS_AFTER.test(tail) || TAKEN_BACK.test(tail)) continue;
      const house = HOUSE_BEFORE.exec(head);
      // A lower-case "a" before a number is English, never the Assembly ("a 1000 page bill").
      const named = house && house[2] !== "a" ? (house[1] ?? house[2])[0].toUpperCase() : null;
      if (named ? named !== b.chamber : b.chamber !== "S" || b.number.length < 3 || SPELLED.test(m[0]) || CITES_BEFORE.test(head)) continue;
      // Another Legislature's bill ("8646 of 2023", "the 2023 Senate Bill 8646").
      if (anotherSessions(tail, session) || attachedYearsBefore(head.slice(0, house?.index), tail).some((y) => sessionOf(y) !== sessionOf(session))) continue;
      const sentence = head.slice(([...head.matchAll(/[.?!]\s+/g)].at(-1)?.index ?? -1) + 1);
      const act = ACT_AFTER.test(tail);
      const sponsor = SPONSOR_AFTER.test(tail);
      const name = NAME_AFTER.test(tail) && RULES_BEFORE.test(head);
      if ((sponsor || name || act) && anothersBill(NAME_SAID.exec(tail)?.[1], b.bill, senators)) continue;
      const before = CALLED_BEFORE.test(head) || (house !== null && CALLED_BEFORE.test(head.slice(0, house.index)));
      // The rest of the sentence, up to the bill's title ("an act ... for the support of government").
      const rest = tail.slice(0, /[.?!]\s|\b(?:an?|and|in)\s+act\b|\benact/i.exec(tail)?.index);
      if (!before && (TALK.test(sentence) || TALK.test(rest))) continue;
      const reads = act || (sponsor && (OPENS.test(sentence) || THEN_ACT.test(tail)));
      const how = name || (before && (act || sponsor)) ? 3 : reads ? 2 : before || sponsor ? 1 : 0;
      if (!how && (!named || TOLD_AFTER.test(tail))) continue;
      let i = starts.length - 1;
      while (starts[i] > at) i--;
      // From the start of the sentence, so "The next bill on today's agenda is" is heard too.
      const from = [...all.slice(starts[i], at).matchAll(/[.?!]\s+/g)].at(-1);
      const s = segments[i];
      const second = s.start_s + ((s.end_s - s.start_s) * (from ? from.index! + from[0].length : 0)) / Math.max(1, texts[i].length);
      if (!first[how] || at < first[how]!.at) first[how] = { at, second, sure: named && (how > 1 || before) ? "high" : "medium" };
    }
  }
  const hit = first[3] ?? first[2] ?? first[1] ?? first[0];
  return hit ? { second: hit.second, sure: hit.sure, whole: hit === (first[3] ?? first[2]) } : null;
}

/**
 * A recording's title names this Senate committee: "Senate Standing Committee on Elections - 01/12/2026",
 * or one of several in a joint meeting's (#241). Only the list after "Committee on" is read, up to the
 * date, and each part between dashes must be whole committee names and nothing else: "Health and Safety
 * Briefing" is not Health, "Cities 1" is not Cities. A title may give a name's words before its first
 * comma only ("Corporations").
 */
export function titleNames(title: string, committee: string): boolean {
  const plain = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
  // The Senate's committees since 2011 (Open Legislation), to tell where one name ends and the next begins.
  const names = ["Aging", "Agriculture", "Alcoholism And Drug Abuse", "Alcoholism And Substance Abuse", "Alcoholism And Substance Use Disorders",
    "Banks", "Budget And Revenue", "Children And Families", "Cities", "Cities 1", "Cities 2", "Civil Service And Pensions", "Codes",
    "Commerce, Economic Development And Small Business", "Consumer Protection", "Corporations, Authorities And Commissions",
    "Crime Victims, Crime And Correction", "Cultural Affairs, Tourism, Parks And Recreation", "Disabilities", "Domestic Animal Welfare",
    "Education", "Elections", "Energy And Telecommunications", "Environmental Conservation", "Ethics", "Ethics And Internal Governance",
    "Finance", "Health", "Higher Education", "Housing, Construction And Community Development", "Infrastructure And Capital Investment",
    "Insurance", "Internet And Technology", "Investigations And Government Operations", "Judiciary", "Labor", "Libraries", "Local Government",
    "Mental Health", "Mental Health And Developmental Disabilities", "New York City Education", "Procurement And Contracts",
    "Racing, Gaming And Wagering", "Rules", "Social Services", "Transportation", "Veterans, Homeland Security And Military Affairs",
    "Women's Issues", committee];
  const known = [...new Set(names.flatMap((n) => [plain(n), plain(n.split(",")[0])]))].filter(Boolean).sort((a, b) => b.length - a.length);
  const read = (words: string): string[] | null => {
    if (!words) return [];
    for (const k of known) {
      const rest = `${words} `.startsWith(`${k} `) ? read(words.slice(k.length).trim().replace(/^and /, "")) : null;
      if (rest) return [k, ...rest];
    }
    return null;
  };
  const list = /\bcommittees? on (.*)/is.exec(title)?.[1]
    .replace(/\b(?:\d{1,2}([/.-])\d{1,2}\1\d{2,4}(?!\1\d)|\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|june?|july?|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?,? \d{4})\b.*/is, "") ?? "";
  const named = list.split(/\s[-\u2013\u2014]|[-\u2013\u2014]\s/).flatMap((part) => read(plain(part)) ?? []);
  return named.includes(plain(committee)) || named.includes(plain(committee.split(",")[0]));
}

/** Where a Senate committee's video of one day takes up a bill the record puts before it. A committee
 * that met twice that day has two recordings: the surer place wins, and two equal ones give none. */
export async function committeeMoment(date: string, committee: string, bills: MeetingBill[], session: number): Promise<{ video: MomentVideo & { title: string } } | null> {
  const found = await queryCorpus((db) => {
    if (!hasTables(db)) return [];
    const roster = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'members'").get()
      ? (db.prepare("SELECT DISTINCT short_name FROM members WHERE session_year = ? AND chamber = 'SENATE'").all(sessionOf(session)) as Row[]).map((r) => surname(r.short_name)) : [];
    return (db.prepare(RECORDINGS).all(date, "committee") as Row[]).filter((r) => titleNames(r.title, committee))
      .map((rec) => ({ rec, at: calledAt(db.prepare(SEGMENTS).all(rec.source_id), bills, session, roster) }));
  });
  const hits = (found ?? []).filter((f) => f.at !== null);
  // A whole call beats half of one, then the surer place.
  const score = (f: (typeof hits)[number]) => (f.at!.whole ? 2 : 0) + (f.at!.sure === "high" ? 1 : 0);
  const top = Math.max(...hits.map(score));
  const [hit, tie] = hits.filter((f) => score(f) === top);
  if (!hit || tie) return null;
  const { url, offset } = timedLink(hit.rec.source_id, hit.rec.url, hit.at!.second);
  return { video: { url, starts_at: offset, sure: hit.at!.sure, title: hit.rec.title } };
}
