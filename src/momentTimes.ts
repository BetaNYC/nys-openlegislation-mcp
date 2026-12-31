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

/** Every number a run of number words can be: "76 35" is 76, 35 and 7635, "six twenty four" is also 624,
 * and "10000 167" also 10167. */
function numbersSaid(run: string[]): Set<string> {
  // A round number takes what is said after it: "20 4" is 24.
  const added: string[] = [];
  for (const x of run) {
    const zeros = /0+$/.exec(added.at(-1) ?? "")?.[0].length ?? 0;
    if (zeros && Number(added.at(-1)) && x.length <= zeros) added.push(String(Number(added.pop()) + Number(x)));
    else added.push(x);
  }
  const out = new Set<string>();
  for (const list of [run, added]) list.forEach((_, i) => { for (let n = 1; n <= 4; n++) out.add(list.slice(i, i + n).join("")); });
  return out;
}

/** Whether this bill's calendar number or print number is said at the recording's word `j`. One is
 * enough, as the other is often misheard ("calendar number seven, Senate print 846 a"). */
function numbersAt(h: Heard, j: number, b: Reading): boolean {
  const runs: string[][] = [];
  const startsAt: number[] = [];
  let last = -2;
  // From a little before: the first matched word can be a few words into the reading.
  for (let k = Math.max(0, j - 3); k < Math.min(h.words.length, j + NUMBERS_WITHIN); k++) {
    if (k > Math.max(0, j - 3) && h.at[k] - h.until[k - 1] > PAUSE_S) {
      if (k <= j) runs.length = startsAt.length = 0; // before the reading
      last = -2;
    }
    const d = digitsOf(h.words[k]) ?? (h.words[k] === "hundred" && last === k - 1 ? "" : null);
    if (d === null) continue;
    if (last !== k - 1) { runs.push([]); startsAt.push(k); }
    if (d) runs.at(-1)!.push(d);
    else runs.at(-1)!.push(`${runs.at(-1)!.pop() ?? ""}00`);
    last = k;
  }
  const print = b.print_no.replace(/\D/g, "");
  // The calendar number comes first; a small one later on is a section of law ("section 2").
  return runs.some((r, i) => {
    const said = numbersSaid(r);
    return said.has(print) || (startsAt[i] <= j + CALENDAR_WITHIN && said.has(String(b.calendar_no)));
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
      const end = b.result ? voteClose(map, h, lineEnd.get(last) ?? 0, b.result) : null;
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

/** When a vote is announced: the closing words match, and its count of ayes or "passed" is said there. */
function voteClose(map: Map<number, number>, h: Heard, to: number, result: string): number | null {
  const end = placeOf(map, h, to, -CLOSING_WORDS);
  if (!end || end.matched < LEAST_CLOSING) return null;
  const ayes = /Ayes (\d+)/.exec(result)?.[1];
  const there = h.words.slice(Math.max(0, end.j - CLOSING_WORDS), end.j + 1);
  return there.some((w) => w === ayes || /^(?:pass|passed|lost|fails)$/.test(w)) ? h.until[end.j] : null;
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

/** What follows a bill's number when the chair calls it: its sponsor ("by Senator Liu", "by myself"), or
 * "an act". Never "is by far". */
const CALLED_AFTER = /^\s?-?\s?(?:(?:[A-Za-z]|[Aa]lpha)\b)?[,.]?\s*(?:(?:is\s+|also\s+){0,2}(?:[Ss]ponsored\s+by|[Ss]ponsored|[Ss]ponsors?|carried\s+by|again,?\s+by|by|for)\s+(?:the\s+)?(?:(?:[Ss]enator|yours\s+truly|me|myself|our|committee|[Cc]hair\w*)\b|(?!Far\b)[A-Z][a-z])|(?:[Ss]enate\s+sponsor|[Ss]enator)\s|(?:[A-Z][\w'-]{1,20}(?:\s[A-Z][\w'-]{1,20})?,?\s+)?(?:is\s+)?an?\s+act\b)/;
/** Or the sponsor's name alone, as Rules calls them ("9682, Liu."). */
const NAME_AFTER = /^\s?-?\s?(?:[A-Z]\b)?[,.\u2026]?\s+(?!(?:Senate|Assembly|Section|New|The|In|And|We|It|This|That|Of|Is|I)\b)[A-Z][a-z'-]+/;
/** What comes before the number: "the next bill on today's agenda is", "bill is reported,". */
const LINK = String.raw`(?:\W+(?:is|are|number|no|print|senate|bill|on|in|of|the|today|s|our|my|agenda|this|will|be|item|that|have|we|and|for|committee|today's|up|by|senator|also|i|believe|its?|it's)\b)`;
const CALLED_BEFORE = new RegExp(String.raw`\b(?:next|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final|last)\b(?:\W+\w+){0,4}?\W+(?:bill|item|print|agenda)\b${LINK}{0,10}\W*$|\bnext(?:\s+is)?\W*$|\breport\w*\b(?:\W+(?:at|and|in|is|to|out)\b){0,2}\W*$`, "i");
/** Rules' own words before the next number: "all in favor, opposed, the bill is ...". */
const RULES_BEFORE = /\b(?:oppos\w*|favor|report\w*|record\w*|moved|passed|sponsors?)\b[^?!]{0,60}$/i;
/** A number that counts, costs or cites something is no bill. */
const COUNTS_AFTER = /^\s*,?\s*(?:people|persons?|dollars?|members|percent|million|billion|thousand|hundred|signatures|jobs|units|homes|days|hours|years|feet|miles|words|pages|students|residents|new yorkers|americans|of the)\b/i;
const CITES_BEFORE = /(?:\$|\b(?:section|sections|chapter|article|title|calendar|page|room|route|over|under|about|nearly|almost|around|than|costs?))\s*(?:number|no\.?)?\s*$/i;
/** A bill named and then talked of ("S106 goes into third reading") or listed ("S104, S105"), not taken up. */
const TOLD_AFTER = /^\s?-?\s?(?:[A-Z]\b)?\s*(?:[a-z]|[,;]?\s*(?:and\s+|or\s+)?(?:[Ss]\W?)?\d)/;
/** The house said right before a number. */
const HOUSE_BEFORE = /(?:\b(Senate|Assembly)(?:\s+(?:Budget|Bill|Print|Number|No\.?))*\W{0,3}|(?<![\w'\u2019.-])([SA])\W{0,2})$/i;
/** The digits next to it make it part of a longer number ("864 6" is 8646). */
const digitsTouch = (head: string, tail: string): boolean => /\d[ .,-]?$/.test(head) || /^[ .,-]?\d/.test(tail);

export type MeetingBill = NonNullable<ReturnType<typeof billNumber>>;

/** Where a committee's recording takes up one of these bills: the first place it is called with its
 * sponsor or "an act", else as "the next bill", else the first place it is named by house and number and
 * not merely talked of. (A chair may go over the agenda first.) A number alone counts only when it is called. The segments are
 * read as one text, so a house or a year said across a break between two of them still counts. */
export function calledAt(segments: Row[], bills: MeetingBill[], session: number): { second: number; sure: Sure } | null {
  const texts = segments.map((s) => plainPassage(normalizeBillNumbers(s.text)));
  const starts: number[] = [];
  let length = 0;
  for (const t of texts) { starts.push(length); length += t.length + 1; }
  const all = texts.join(" ");
  const first: Array<{ at: number; second: number; sure: Sure } | undefined> = []; // [2] with its sponsor, [1] as the next bill, [0] named
  for (const b of bills) {
    // "96.82" and "52 57" are how speech recognition writes 9682 and 5257.
    for (const m of all.matchAll(new RegExp("0*" + b.number.split("").join("[ .,-]?"), "g"))) {
      const at = m.index!;
      const head = all.slice(Math.max(0, at - 160), at);
      const tail = all.slice(at + m[0].length, at + m[0].length + 200);
      if (digitsTouch(head, tail) || COUNTS_AFTER.test(tail)) continue;
      const house = HOUSE_BEFORE.exec(head);
      // A lower-case "a" before a number is English, never the Assembly ("a 1000 page bill").
      const named = house && house[2] !== "a" ? (house[1] ?? house[2])[0].toUpperCase() : null;
      if (named ? named !== b.chamber : b.chamber !== "S" || b.number.length < 3 || CITES_BEFORE.test(head)) continue;
      // Another Legislature's bill ("8646 of 2023", "the 2023 Senate Bill 8646").
      if (anotherSessions(tail, session) || attachedYearsBefore(head.slice(0, house?.index), tail).some((y) => sessionOf(y) !== sessionOf(session))) continue;
      const how = CALLED_AFTER.test(tail) || (!named && NAME_AFTER.test(tail) && RULES_BEFORE.test(head)) ? 2 : CALLED_BEFORE.test(head.slice(0, named ? house!.index : undefined)) || CALLED_BEFORE.test(head) ? 1 : 0;
      if (!how && (!named || TOLD_AFTER.test(tail))) continue;
      let i = starts.length - 1;
      while (starts[i] > at) i--;
      // From the start of the sentence, so "The next bill on today's agenda is" is heard too.
      const sentence = [...all.slice(starts[i], at).matchAll(/[.?!]\s+/g)].at(-1);
      const s = segments[i];
      const second = s.start_s + ((s.end_s - s.start_s) * (sentence ? sentence.index! + sentence[0].length : 0)) / Math.max(1, texts[i].length);
      if (!first[how] || at < first[how]!.at) first[how] = { at, second, sure: how && named ? "high" : "medium" };
    }
  }
  const hit = first[2] ?? first[1] ?? first[0];
  return hit ? { second: hit.second, sure: hit.sure } : null;
}

/** A recording's title names this committee ("Senate Standing Committee on Elections - 01/12/2026"). */
export function titleNames(title: string, committee: string): boolean {
  const plain = (s: string) => ` ${s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim()} `;
  return plain(title).includes(` on${plain(committee)}`);
}

/** Where a Senate committee's video of one day takes up a bill the record puts before it. A committee
 * that met twice that day has two recordings: the surer place wins, and two equal ones give none. */
export async function committeeMoment(date: string, committee: string, bills: MeetingBill[], session: number): Promise<{ video: MomentVideo & { title: string } } | null> {
  const found = await queryCorpus((db) => (hasTables(db)
    ? (db.prepare(RECORDINGS).all(date, "committee") as Row[]).filter((r) => titleNames(r.title, committee))
      .map((rec) => ({ rec, at: calledAt(db.prepare(SEGMENTS).all(rec.source_id), bills, session) }))
    : []));
  const hits = (found ?? []).filter((f) => f.at !== null);
  const high = hits.filter((f) => f.at!.sure === "high");
  const [hit, tie] = high.length ? high : hits;
  if (!hit || tie) return null;
  const { url, offset } = timedLink(hit.rec.source_id, hit.rec.url, hit.at!.second);
  return { video: { url, starts_at: offset, sure: hit.at!.sure, title: hit.rec.title } };
}
