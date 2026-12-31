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
import { queryCorpus } from "./db.js";
import { numberedLines, type FloorBlock } from "./floorBlocks.js";
import { confirmedAt, plainPassage, type billNumber } from "./billDiscussion.js";
import { hasTables, hideBroken, normalizeBillNumbers, timedLink } from "./machineTranscripts.js";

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

type Heard = { rec: Row; words: string[]; at: number[] };

/** A recording's words, each with its second: a segment's time shared out over its words. */
function heardWords(rec: Row, segments: Row[]): Heard {
  const out: Heard = { rec, words: [], at: [] };
  for (const s of segments) {
    const w = words(s.text);
    w.forEach((x, k) => { out.words.push(x); out.at.push(s.start_s + ((s.end_s - s.start_s) * k) / w.length); });
  }
  return out;
}

/** The second of official word `from`, read from the matched words of the `n` after it (or, with
 * `n` below 0, before it), and how many matched. Null when they are not together in the recording. */
function secondAt(map: Map<number, number>, h: Heard, from: number, n: number): { second: number; matched: number } | null {
  const near: Array<[number, number]> = [];
  for (let i = Math.min(from, from + n + 1); i <= Math.max(from, from + n - 1); i++) if (map.has(i)) near.push([i, map.get(i)!]);
  if (!near.length || near.at(-1)![1] - near[0][1] > SPREAD) return null;
  const [i, j] = n > 0 ? near[0] : near.at(-1)!;
  return { second: h.at[Math.min(h.at.length - 1, Math.max(0, j + from - i))], matched: near.length };
}

/** Each moment's place in one of the day's recordings, or null where the words do not match well enough. */
export function timeBlocks(text: string, blocks: Pick<FloorBlock, "pages" | "status">[], recordings: Heard[]): Array<MomentVideo | null> {
  const said: string[] = [];
  const lineStart = new Map<string, number>();
  const lineEnd = new Map<string, number>();
  for (const l of numberedLines(text)) {
    lineStart.set(`${l.page}:${l.line}`, said.length);
    said.push(...words(l.text));
    lineEnd.set(`${l.page}:${l.line}`, said.length - 1);
  }
  const best: Array<{ matched: number; video: MomentVideo } | null> = blocks.map(() => null);
  for (const h of recordings) {
    const map = lineUp(said, h.words);
    blocks.forEach((b, k) => {
      const [first, last] = b.pages.split("-");
      const from = lineStart.get(first);
      const start = from === undefined ? null : secondAt(map, h, from, READING_WORDS);
      if (!start || start.matched < LEAST_WORDS || start.matched <= (best[k]?.matched ?? 0)) return;
      const voted = b.status === "debated" || b.status === "voted";
      const end = voted ? secondAt(map, h, lineEnd.get(last) ?? 0, -CLOSING_WORDS) : null;
      const { url, offset } = timedLink(h.rec.source_id, h.rec.url, start.second);
      best[k] = {
        matched: start.matched,
        video: {
          url, starts_at: offset,
          ...(end && end.matched >= LEAST_CLOSING && end.second > start.second ? { ends_at: timedLink(h.rec.source_id, h.rec.url, end.second).offset } : {}),
          sure: start.matched >= SURE_WORDS ? "high" : "medium",
        },
      };
    });
  }
  return best.map((x) => x?.video ?? null);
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

/** Words after a number, or before it, that say the chair is calling the bill, not only speaking of it. */
const CALLED_BEFORE = /\b(?:next|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|final|last)\b[^.?!]{0,40}\b(?:bill|item|print|agenda)\b[^.?!]{0,30}$|\bnext\W*$|\breported\b\W{0,8}$/i;
const CALLED_AFTER = /^[\s-]?[A-Z]?\b[,.]?\s*(?:is\s+)?(?:(?:also\s+)?(?:by|sponsored?|carried)\b|(?:[a-z][\w' -]{1,30},?\s+)?an?\s+act\b)/i;
/** A bill's number may be said alone ("9682, Liu") where the record puts the bill on that agenda. Not a
 * short number (a count), nor one that reads as a year. */
const aloneEnough = (number: string): boolean => number.length >= 3 && !/^(?:19|20)\d\d$/.test(number);

export type MeetingBill = NonNullable<ReturnType<typeof billNumber>>;

/** Where a committee's recording takes up one of these bills: the first place it is called with its
 * sponsor or "an act", else as "the next bill", else the first place it is named. (A chair may go over the
 * agenda first.) `segments`: the recording's, in order. */
export function calledAt(segments: Row[], bills: MeetingBill[], session: number): { second: number; sure: Sure } | null {
  const texts = segments.map((s) => plainPassage(normalizeBillNumbers(s.text)));
  const first: Array<{ second: number; sure: Sure } | undefined> = []; // [2] with its sponsor, [1] as the next bill, [0] named
  for (const [i, s] of segments.entries()) {
    const t = texts[i];
    for (const b of bills) {
      const heard: Array<{ at: number; alone: boolean }> = [];
      const full = confirmedAt(texts[i - 1] ?? "", hideBroken(t), texts[i + 1] ?? "", b.chamber, b.number, session);
      if (full !== null) heard.push({ at: full, alone: false });
      // "96.82" and "52 57" are how speech recognition writes 9682 and 5257.
      if (b.chamber === "S" && aloneEnough(b.number)) {
        const alone = new RegExp(String.raw`(?<![\d$]|\d[.,])${b.number.split("").join("[ .,-]?")}(?![\d%]|[.,]\d)`, "g");
        for (const m of t.matchAll(alone)) if (!/\b(?:A|Assembly(?:\s+(?:Bill|Print|Number|No\.?))*)\s*[.-]?\s*$/i.test(t.slice(0, m.index))) heard.push({ at: m.index!, alone: true });
      }
      for (const { at, alone } of heard) {
        const rest = `${t.slice(at).replace(/^\D*[\d .,-]*\d/, "")} ${texts[i + 1] ?? ""}`;
        const how = CALLED_AFTER.test(rest) ? 2 : CALLED_BEFORE.test(t.slice(0, at)) ? 1 : 0;
        if (!how && alone && b.number.length < 4) continue; // "all 420 members"
        // From the start of the sentence, so "The next bill on today's agenda is" is heard too.
        const from = [...t.slice(0, at).matchAll(/[.?!]\s+/g)].at(-1);
        const second = s.start_s + ((s.end_s - s.start_s) * (from ? from.index! + from[0].length : 0)) / Math.max(1, t.length);
        first[how] ??= { second, sure: how && !alone ? "high" : "medium" };
      }
    }
  }
  return first[2] ?? first[1] ?? first[0] ?? null;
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
