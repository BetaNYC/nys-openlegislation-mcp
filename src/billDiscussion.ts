/**
 * "What was said about this bill" (#103): find_bill_discussion.
 *
 * - Senate floor and public hearing transcripts that mention the bill, with the matching
 *   passages. From the local copy when it holds transcript text for the bill's two calendar years
 *   (scripts/fetch-data.js --include-transcript-text); otherwise, with an API key, from the API's
 *   year-scoped transcript searches, /transcripts/{year}/search and /hearings/{year}/search
 *   (migration.html lists both; search_api.html documents `highlights`, the matching text with
 *   matches in <em>). One search per kind per year: four requests at most.
 * - Assembly floor transcripts: the links from the local copy (#97), with the bill's anchor and
 *   the Assembly's video link and time stamp, as links only, and a passage when the copy keeps
 *   the file's text.
 * - Assembly hearings: not published online; the answer says so in one plain line.
 *
 * How a transcript names a bill (read in the API's search highlights, 2026-12-13): the Senate
 * floor says "Calendar Number 999, Senate Print 6953A" and "Assembly Bill Number 6953A"; hearings
 * say "s-8583" or "bill 8583A". So the search asks for the number with the words that come before
 * it, and every passage is checked here: one naming the other chamber's bill with the same
 * number (A6953 for S6953) is dropped, and a match never confirmed by a passage is listed apart.
 * Passages only, never whole transcripts (#76).
 */
import type { ApiKey } from "./api.js";
import { search } from "./search.js";
import {
  localAssemblyBillMentions,
  localAssemblyTranscriptStatus,
  localTranscriptsContaining,
  sessionOf,
  type AssemblyBillMention,
} from "./db.js";
import { planYears, yearSource, overallSource, failure, copyDate, type YearSource } from "./coverage.js";

/** The plain line for Assembly hearings (issue #103's wording). */
export const ASSEMBLY_HEARINGS_LINE =
  "Assembly hearing transcripts are not published online. Watch the video, or request the transcript " +
  "from the Assembly Public Information Office (FOIL).";

/** Why video is linked, not fetched. */
export const VIDEO_LINKS_NOTE =
  "Video is linked, never fetched: the Assembly's video host (Granicus) disallows robots, and Senate " +
  "Rule XV limits reuse of floor and committee footage.";

/** A print number's chamber and number: S6953B -> { chamber: "S", number: "6953" }. Senate and
 * Assembly bills only (S, A); null otherwise. */
export function billNumber(printNo: string): { chamber: "S" | "A"; number: string; base: string } | null {
  const m = /^([SA])\.?-?0*(\d{1,5})[A-Z]?$/.exec(printNo.replace(/\s+/g, "").toUpperCase());
  if (!m) return null;
  return { chamber: m[1] as "S" | "A", number: m[2], base: `${m[1]}${m[2]}` };
}

/** The ElasticSearch query string for a bill's mentions in Senate transcripts: the number after
 * the words a transcript puts before it, the letter-and-number forms (s6953, "s 6953", s-6953),
 * and the number with any amendment letter (/6953[a-z]/, a regular expression term). */
export function senateSearchTerm(chamber: "S" | "A", number: string): string {
  const c = chamber.toLowerCase();
  return [`"Print ${number}"`, `"Bill ${number}"`, `"Number ${number}"`, `"No. ${number}"`, `"${c} ${number}"`, `${c}${number}`, `/${number}[a-z]/`].join(" OR ");
}

/** Transcript text as one line: line numbers at the start of each transcript line, <em> marks
 * and runs of white space removed. */
export function plainPassage(s: string): string {
  return s
    .replace(/<\/?em>/g, "")
    .replace(/(?:\r?\n)+[ \t]*\d{1,2}(?=[ \t]{2,}|[ \t]*$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** A mention's explicit year, when the number is followed by one ("S1-2025", "S1/2025",
 * "Senate Bill 1 of 2025", "Senate Print 1, 2025 version", "S1 from the 2025 session"). */
const EXPLICIT_YEAR = /^(?:\s*[-/\u2010-\u2015]\s*|,\s*|,?\s+(?:of|from|in)\s+(?:the\s+)?|\s*\(\s*(?:(?:of|from|in)\s+)?(?:the\s+)?)((?:19|20)\d\d)\b/i;

/** A year said right before the mention ("the 2025 Senate Bill 1", "2025's S1"); never a
 * calendar or bill number ("Calendar Number 2025 Senate Print 1"). */
const YEAR_BEFORE = /(?<!\b(?:Number|No\.?|Calendar|Print|Bill)\s*)\b((?:19|20)\d\d)(?:['\u2019]s)?\s+(?:session(?:['\u2019]s)?\s+)?$/i;

/** The year a citation gives right after a print number ("-2025", " of 2025", " (2025)",
 * ", 2025", " from 2025"), or null. */
export function explicitYearAfter(rest: string): number | null {
  const y = EXPLICIT_YEAR.exec(rest);
  return y ? Number(y[1]) : null;
}

/** The year said right before a mention ("the 2025 Senate Bill 1"), or null. */
export function explicitYearBefore(head: string): number | null {
  const y = YEAR_BEFORE.exec(head.slice(-40));
  return y ? Number(y[1]) : null;
}

/** A year, or a session range ("2025-26", "2025-2026"). */
const YEAR = String.raw`((?:19|20)\d\d)(?:\s*[-\u2010-\u2015/]\s*(?:\d{4}|\d{2}))?(?!\d)`;
/** Never a calendar, bill, chapter or section number, and never the tail of another number. */
const NOT_A_NUMBER = String.raw`(?<![\w$\u00a7.\-/])(?<!\b(?:Number|No\.?|Calendar|Print|Bill|Chapter|Section|Law|Laws)\s*)`;
/** What a legislature does to a bill, said in the past: a year beside it dates the bill. */
const PAST_ACT = String.raw`(?:passed|introduced|filed|prefiled|signed|vetoed|carried|sponsored|enacted|adopted|considered|voted|chaptered|delivered|reported)`;
/** A year or range right before the mention: "the 2025 Senate Bill 1", "2025-26 Senate Bill 1",
 * "the 2025-26 session's Senate Bill 1". Never the object of a preposition ("the budget in 2025
 * Senate Print 1 is before us", as speech recognition runs sentences together). */
const ATTACHED_BEFORE = new RegExp(String.raw`(?<!\b(?:in|since|through|until|till|by|during|before|after|to)\s+)${NOT_A_NUMBER}${YEAR}(?:['\u2019]s)?\s+(?:session(?:['\u2019]s)?\s+)?$`, "i");
/** "In 2025 ... carried Senate Bill 1": a time said with a past act on the bill in the clause. */
const ADVERBIAL_BEFORE = new RegExp(String.raw`\b(?:in|during)\s+(?:the\s+)?(?:[A-Z][a-z]+\s+)?${NOT_A_NUMBER}${YEAR}(?=[^.!?;]*\b${PAST_ACT}\b)`, "gi");
/** ", which we passed in June 2025", ", signed in 2025": a past act on the bill, with its year. */
const RELATIVE_AFTER = new RegExp(String.raw`^\s*,?\s*(?:(?:which|that)\b[^.!?;]{0,40}?)?\b(?:(?:was|were|been)\s+)?${PAST_ACT}\b[^.!?;]{0,40}?${NOT_A_NUMBER}${YEAR}`, "i");
/** A clause boundary: a sentence or clause end followed by a space. */
const CLAUSE_END = /[.!?;]\s/g;
const NEAR = 80;

/** Years attached to a mention that `head` ends right at (its own clause only): said right
 * before it, or a time said with a past act on the bill ("Back in 2025 Senator Smith carried").
 * Used across a segment boundary too (a transcript cut between "the 2025" and "Senate Bill 1"). */
export function attachedYearsBefore(head: string): number[] {
  let text = head.slice(-NEAR);
  let cut = 0;
  for (const c of text.matchAll(CLAUSE_END)) cut = (c.index ?? 0) + c[0].length;
  text = text.slice(cut);
  const out: number[] = [];
  const b = ATTACHED_BEFORE.exec(text);
  if (b) out.push(Number(b[1]));
  for (const y of text.matchAll(ADVERBIAL_BEFORE)) out.push(Number(y[1]));
  return out;
}

/** Years attached to a mention that `tail` starts right after: a citation year ("of 2025",
 * "(from 2025)", ", 2025 version") or a past act on the bill with its year (", which we passed in
 * June 2025"). Never a law it amends, an effective date, or a count ("the Laws of 2019", "takes
 * effect in 2029", "funds 2025 units"). */
export function attachedYearsAfter(tail: string): number[] {
  const out: number[] = [];
  const e = explicitYearAfter(tail);
  if (e !== null) out.push(e);
  const r = RELATIVE_AFTER.exec(tail.slice(0, NEAR));
  if (r) out.push(Number(r[1]));
  return out;
}

/**
 * Every year attached to a mention (#177 review, round 3): only a year that dates the bill
 * blocks it. Round 2 counted any year in the clause, which also blocked "an act to amend the
 * Laws of 2019" and "takes effect in 2029".
 */
export function yearsNear(text: string, start: number, end: number): number[] {
  return [...attachedYearsBefore(text.slice(Math.max(0, start - NEAR), start)), ...attachedYearsAfter(text.slice(end))];
}

type Mention = { index: number; end: number; named: boolean; year: number | null; confirmed: boolean };

/**
 * Every place in `text` (already plain) that names this bill's number, never the other chamber's
 * bill of the same number. `confirmed` (#200, H6): the mention names this chamber ("Senate Print
 * 1", "S1", "s-8583") and, when it gives a year, that year is in `session`'s Legislature. A
 * chamberless "Bill Number 1" could be S1 or A1, and "S1-2025" in a 2027 transcript is the 2025
 * bill: both are kept here unconfirmed, never as a hit. With no `session`, a mention giving a
 * year is not confirmed.
 */
function mentionsIn(text: string, chamber: "S" | "A", number: string, session?: number): Mention[] {
  const re = new RegExp(
    String.raw`(?:\b(Senate|Assembly)\s+(?:(?:Budget\s+)?(?:Bill|Print)(?:\s+\d{1,2}(?=\s+(?:Number|No)))?(?:\s+(?:Number|No\.?))?|Number|No\.?)\s*|(?<!\w)(?<!\w['\u2019])(?<!\bU\.\s?)(?<!\b[A-Za-z]\.)(?<!\b[IA]-)(?<!\s\.\s?)(?<!\bI-\d{1,2},?\s+(?:and\s+)?)(?<!\bin-)\b([SA])(?:\s*[.-]\s*|(\s+))?|(?<!Calendar\s)\b(?:Bill|Print|Number|No\.?)\s+)0*${number}[A-Z]?\b`,
    "gi"
  );
  const out: Mention[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    // "A 1" (a letter, a space, a number) is as likely English ("a 1 percent increase") as a bill:
    // never confirmation on its own, and never the other chamber's bill either. An S or A right
    // after a letter's apostrophe ("it's 5", "Senator's 1") or after "U." ("U.S. 1", a highway) or glued to a dotted abbreviation ("P.S. 234", a school;
    // "L.A. 2028") is never a chamber letter; one after an initial ("Senator A. S. 1234"), "e.g." or an opening
    // quote ('S1') is (the look-behinds above; #177 review, rounds 1 to 3). "I-S-57, A-S-1" is
    // speech recognition's "ayes 57, nays 1", never S57; so are "I .s. 39, Ne .s. 23", "59, a .s. 1"
    // and "I-36 and A-16" (4.1.0 test: S1 was "found" in a vote count). "once-in-a-40-year" is no A40.
    const spaced = m[2] !== undefined && m[3] !== undefined && m[2].toUpperCase() === "A";
    const word = spaced ? undefined : m[1] ?? m[2];
    const named = word ? word[0].toUpperCase() : null;
    if (named && named !== chamber) continue; // the other chamber's bill with the same number
    // A year after the number or right before the mention (#177 review): either one outside the
    // bill's Legislature means another session's bill.
    // A year attached to the mention in its clause blocks confirmation too (#177 review, round 3).
    const years = [explicitYearAfter(text.slice(m.index + m[0].length)), ...yearsNear(text, m.index, m.index + m[0].length)].filter((y): y is number => y !== null);
    const year = years[0] ?? null;
    const yearOk = years.every((y) => session !== undefined && sessionOf(y) === sessionOf(session));
    out.push({ index: m.index, end: m.index + m[0].length, named: named !== null, year, confirmed: named !== null && yearOk });
  }
  return out;
}

/** Whether a confirmed mention of this bill starts inside [from, to) of `text` (already plain),
 * read with the whole text around it: a year said just before `from` (in the text before) still
 * blocks it. For segment-by-segment transcripts, where context crosses a segment boundary. */
export function confirmedWithin(text: string, chamber: "S" | "A", number: string, from: number, to: number, session?: number): boolean {
  return mentionsIn(text, chamber, number, session).some((m) => m.confirmed && m.index >= from && m.index < to);
}

/**
 * How one transcript segment names this bill (#177 review, round 3), read with the segments
 * before and after it only where a year attaches across the boundary: the segment before ending
 * right at a mention that opens this segment ("let us recall the 2025" + "Senate Bill 10571"), or
 * the segment after continuing one that closes it (+ "of 2025"). "confirmed": a mention here
 * names this chamber with no other Legislature's year attached. "possible": a mention here that
 * is not confirmed (a chamberless number, or another session's year). Null: no mention here.
 * All three texts plain.
 */
export function segmentMention(prev: string, cur: string, next: string, chamber: "S" | "A", number: string, session: number): "confirmed" | "possible" | null {
  if (confirmedAt(prev, cur, next, chamber, number, session) !== null) return "confirmed";
  return mentionsIn(cur, chamber, number, session).length ? "possible" : null;
}

/** Where in `cur` the first mention that confirms the bill starts (segmentMention's rule), or null. */
export function confirmedAt(prev: string, cur: string, next: string, chamber: "S" | "A", number: string, session: number): number | null {
  for (const m of mentionsIn(cur, chamber, number, session)) {
    if (!m.confirmed) continue;
    const years: number[] = [];
    if (!/[A-Za-z0-9]/.test(cur.slice(0, m.index))) years.push(...attachedYearsBefore(`${prev} `));
    if (!/[A-Za-z0-9]/.test(cur.slice(m.end))) years.push(...attachedYearsAfter(`${cur.slice(m.end)} ${next}`));
    if (years.every((y) => sessionOf(y) === sessionOf(session))) return m.index;
  }
  return null;
}

/** Whether `text` mentions this bill's number at all, confirmed or not (a chamberless number, or
 * one giving another Legislature's year): such a transcript is listed as not confirmed. */
export function mentionsLoosely(text: string, chamber: "S" | "A", number: string): boolean {
  return mentionsIn(plainPassage(text), chamber, number).length > 0;
}

/** A chamberless mention with no year: shown as context in a transcript that names the bill
 * (confirmed elsewhere), never enough on its own. */
const context = (m: Mention) => m.confirmed || (!m.named && m.year === null);

/** Passages of `text` around each mention, when at least one mention is confirmed: `before` and
 * `after` characters, at most `max`, with overlapping ones merged. Chamberless mentions are
 * shown beside a confirmed one; mentions giving another Legislature's year never are. `session`:
 * the bill's session year, for mentions that give a year. */
export function passagesIn(text: string, chamber: "S" | "A", number: string, opts: { before?: number; after?: number; max?: number; session?: number } = {}): string[] {
  const plain = plainPassage(text);
  const before = opts.before ?? 200;
  const after = opts.after ?? 300;
  const all = mentionsIn(plain, chamber, number, opts.session);
  if (!all.some((m) => m.confirmed)) return [];
  const spans: Array<[number, number, boolean]> = [];
  for (const m of all) {
    if (!context(m)) continue;
    const s = Math.max(0, m.index - before);
    const e = Math.min(plain.length, m.end + after);
    const last = spans[spans.length - 1];
    if (last && s <= last[1]) { last[1] = Math.max(last[1], e); last[2] ||= m.confirmed; }
    else spans.push([s, e, m.confirmed]);
  }
  // Passages around a confirmed mention first, so a cut answer never shows only context.
  const max = opts.max ?? 3;
  const chosen = [...spans.filter((x) => x[2]), ...spans.filter((x) => !x[2])].slice(0, max).sort((a, b) => a[0] - b[0]);
  return chosen.map(([s, e]) => `${s > 0 ? "…" : ""}${plain.slice(s, e).trim()}${e < plain.length ? "…" : ""}`);
}

/** The API's highlight fragments that name this bill (plain text), at most `max`: none unless
 * one fragment confirms it (as passagesIn confirms), then also those with a chamberless mention. */
export function confirmedHighlights(fragments: unknown, chamber: "S" | "A", number: string, max = 3, session?: number): string[] {
  if (!Array.isArray(fragments)) return [];
  const frags = fragments
    .filter((f): f is string => typeof f === "string")
    .map((f) => { const p = plainPassage(f); return { p, ms: mentionsIn(p, chamber, number, session) }; });
  if (!frags.some((f) => f.ms.some((m) => m.confirmed))) return [];
  const keep = [...frags.filter((f) => f.ms.some((m) => m.confirmed)), ...frags.filter((f) => !f.ms.some((m) => m.confirmed) && f.ms.some(context))].slice(0, max);
  return frags.filter((f) => keep.includes(f)).map((f) => f.p);
}

type Obj = Record<string, unknown>;
/** `named_as`: the transcript names the bill by this other number of it (#180). */
export type SenateHit = Obj & { passages: string[]; named_as?: string };
/** "local copy", "Open Legislation API search", "local copy and Open Legislation API search",
 * any of those with " (partial)", or "not available" (coverage.ts's overallSource). */
type From = string;
export type SenateSide = {
  answered_from: { floor: From; hearings: From };
  floor: SenateHit[];
  hearings: SenateHit[];
  not_confirmed?: { floor?: string[]; hearings?: string[] };
  notes: string[];
};

const KINDS = {
  floor: { local: "floor", api: "transcripts", keys: ["dateTime", "sessionType", "location"], words: "floor", id: "dateTime" },
  hearings: { local: "hearing", api: "hearings", keys: ["id", "filename", "title", "date"], words: "hearing", id: "filename" },
} as const;
const pick = (o: Obj, keys: readonly string[]): Obj => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));

/** Limits on one answer; the handler lowers them until the answer fits. */
export type Limits = { transcripts: number; passages: number; chars: number };
export const DEFAULT_LIMITS: Limits = { transcripts: 8, passages: 3, chars: 500 };

/** Fetched once per call, then cut to the limits as often as the answer needs. `coverage`: where
 * each calendar year's answer came from (#202). */
type Found = {
  from: From;
  coverage: Record<number, YearSource>;
  hits: Array<{ record: Obj; text?: string; highlights?: unknown }>;
  /** Local transcripts that mention the number only unconfirmed (no chamber, another session's year). */
  unconfirmed: string[];
  note: string;
  /** The local search stopped at its limit of confirmed transcripts. */
  truncated?: boolean;
};
export type SenateFound = { floor: Found; hearings: Found; session?: number };

/** Whether an answer's source includes the live search / the local copy (for source lines). */
export const usedLive = (from: string) => from.includes("Open Legislation API search");
export const usedLocal = (from: string) => from.startsWith("local copy");

/**
 * Find the Senate transcripts that mention a bill, per kind and per calendar year of the bill's
 * Legislature (#202): the local copy for each year whose listed transcripts all have text; with
 * an API key, the API's search (the first 10 matches) for each year the copy does not cover,
 * whole or in part; otherwise the year is named as not searched. A failed search is named and the
 * rest of the answer kept.
 */
export async function findSenate(apiKey: ApiKey, printNo: string, session: number, opts: { localLimit?: number } = {}): Promise<SenateFound> {
  const bill = billNumber(printNo)!;
  const years = [sessionOf(session), sessionOf(session) + 1];
  const out = { session: years[0] } as SenateFound;
  for (const kind of ["floor", "hearings"] as const) {
    const k = KINDS[kind];
    // Confirmed while paging, so unrelated rows holding the same digits never crowd out a real mention.
    const local = await localTranscriptsContaining(k.local, years, bill.number, {
      // Confirmed mentions are hits and count toward the limit; a transcript with only unconfirmed
      // mentions (no chamber, another session's year) is listed as not confirmed and never does.
      confirm: (rec) => {
        const t = String(rec.text ?? "");
        if (passagesIn(t, bill.chamber, bill.number, { max: 1, session: years[0] }).length) return true;
        return mentionsLoosely(t, bill.chamber, bill.number) ? "unconfirmed" : false;
      },
      limit: opts.localLimit ?? 200,
    });
    const plan = planYears(years, local, apiKey, await copyDate(kind === "floor" ? "floor_transcripts" : "hearing_transcripts"));
    const hits: Found["hits"] = [];
    const seen = new Set<string>();
    const unconfirmed = (local?.unconfirmed ?? []).map((r) => String(r[k.id] ?? r.id ?? ""));
    for (const id of unconfirmed) seen.add(id);
    // Local rows exist only for years with text, so each belongs to a year the copy answers.
    for (const r of local?.rows ?? []) {
      hits.push({ record: r, text: String(r.text ?? "") });
      seen.add(String(r[k.id] ?? ""));
    }
    const coverage: Record<number, YearSource> = {};
    const parts: string[] = [];
    const leftOver: number[] = [];
    for (const p of plan) {
      let failed: string | null = null;
      if (p.live) {
        try {
          // When matches the copy already holds fill a page, ask the next one (at most three pages),
          // so a live-only match is not hidden behind them; say when more were left.
          let offset = 0;
          for (let pageNo = 0; pageNo < 3; pageNo++) {
            const res = await search(apiKey, senateSearchTerm(bill.chamber, bill.number), k.api, p.year, 10, offset);
            const items = (res.items ?? []) as Array<{ result?: Obj; highlights?: Record<string, unknown> }>;
            let dropped = 0;
            for (const it of items) {
              const rec = it.result ?? {};
              if (seen.has(String(rec[k.id] ?? ""))) { dropped++; continue; }
              hits.push({ record: rec, highlights: it.highlights?.text });
            }
            offset += items.length;
            const more = typeof res.total === "number" && res.total > offset;
            if (more && (!dropped || pageNo === 2 || !items.length)) leftOver.push(p.year);
            if (!dropped || !more || !items.length) break;
          }
        } catch (err) {
          failed = failure(err);
        }
      }
      coverage[p.year] = yearSource(p, failed !== null);
      const c = local?.coverage?.[p.year];
      const bits: string[] = [];
      if (p.local) bits.push(`searched the text of the ${c?.withText ?? local?.perYear?.[p.year] ?? 0} ${k.words} transcript(s) in the local copy`);
      if (p.gap && !p.live) bits.push(`${p.gap.missing} of the ${p.gap.listed} ${k.words} transcripts listed for ${p.year} have no text in the local copy and were not searched`);
      if (p.live && !failed) bits.push(`asked the Senate's transcript search${p.local ? " for the rest" : ""} (its first 10 new matches; the passages are its own excerpts)${leftOver.includes(p.year) ? "; more matches were left unread" : ""}`);
      if (failed) bits.push(`the Senate's search did not answer (${failed}), so ${p.local ? "the rest of " : ""}this year is missing from the answer`);
      if (!p.local && !p.live) bits.push(`no ${k.words} transcript text in the local copy, so not searched`);
      parts.push(`${p.year}: ${bits.join("; ")}`);
    }
    let note = `${k.words}: ${parts.join(". ")}.`;
    if (local?.truncated) note += ` The local search stopped after ${local.rows.length} confirmed transcripts; there may be more.`;
    if (!apiKey && plan.every((p) => !p.local)) {
      note = `${k.words}: the local copy holds no ${k.words} transcript text for ${years.join(" and ")}, and without NYS_LEGISLATION_API_KEY the Senate's search cannot be asked.`;
    } else if (!apiKey && plan.some((p) => !p.local || p.gap)) note += " Without NYS_LEGISLATION_API_KEY the Senate's search cannot be asked.";
    out[kind] = { from: overallSource(Object.values(coverage)), coverage, hits, unconfirmed, note, truncated: Boolean(local?.truncated) || leftOver.length > 0 };
  }
  return out;
}

/** The Senate side of the answer, cut to `lim`. */
export function senateSide(found: SenateFound, printNo: string, lim: Limits): SenateSide {
  const bill = billNumber(printNo)!;
  const half = Math.max(80, Math.floor(lim.chars / 2));
  const side: SenateSide = { answered_from: { floor: found.floor.from, hearings: found.hearings.from }, floor: [], hearings: [], notes: [] };
  const unconfirmed: { floor?: string[]; hearings?: string[] } = {};
  for (const kind of ["floor", "hearings"] as const) {
    const f = found[kind];
    const hits: SenateHit[] = [];
    const missed: string[] = [];
    for (const h of f.hits) {
      const passages = h.text !== undefined
        ? passagesIn(h.text, bill.chamber, bill.number, { before: Math.floor(half * 0.8), after: half, max: lim.passages, session: found.session })
        : confirmedHighlights(h.highlights, bill.chamber, bill.number, lim.passages, found.session).map((p) => p.slice(0, lim.chars));
      if (passages.length) hits.push({ ...pick(h.record, KINDS[kind].keys), passages });
      else if (h.text === undefined || mentionsLoosely(h.text, bill.chamber, bill.number)) {
        missed.push(String(h.record.dateTime ?? h.record.filename ?? h.record.id ?? ""));
      }
    }
    missed.push(...f.unconfirmed.filter((id) => !missed.includes(id)));
    missed.sort();
    const cap = lim.transcripts * 2;
    const extra = missed.length > cap ? missed.splice(cap).length : 0;
    side[kind] = hits.slice(0, lim.transcripts);
    let note = f.note;
    if (hits.length > lim.transcripts) note += ` Showing ${lim.transcripts} of ${hits.length}, to keep the answer small.`;
    if (missed.length) {
      unconfirmed[kind] = missed;
      if (extra) note += ` not_confirmed lists ${cap} of ${cap + extra}.`;
      note += " Matches that do not name this bill with its chamber in this Legislature (a number with no chamber, such as \"Bill Number 1\", or another session's year, such as \"S1-2025\") are under not_confirmed.";
    }
    side.notes.push(note);
  }
  if (Object.keys(unconfirmed).length) side.not_confirmed = unconfirmed;
  return side;
}

/** One searched number of the bill, and what its search found. */
export type Named = { printNo: string; found: SenateFound };

/** `lim` transcripts shared out between the numbers that have some (`counts`): each gets an equal
 * part, and what one does not use goes to the others, the number asked for first. */
export function shareOut(counts: number[], lim: number): number[] {
  const out = counts.map(() => 0);
  for (let left = lim, moved = true; left > 0 && moved; ) {
    moved = false;
    for (let i = 0; i < counts.length && left > 0; i++) if (out[i] < counts[i]) { out[i]++; left--; moved = true; }
  }
  return out;
}

/** The Senate side for every number the bill goes by (#180), the number asked for first: one list
 * of each kind, where a transcript found by another number says so in `named_as`. */
export function senateSides(all: Named[], lim: Limits): SenateSide {
  if (all.length === 1) return senateSide(all[0].found, all[0].printNo, lim);
  const every = all.map(({ found, printNo }) => senateSide(found, printNo, { ...lim, transcripts: Number.MAX_SAFE_INTEGER }));
  const out: SenateSide = { answered_from: every[0].answered_from, floor: [], hearings: [], notes: [] };
  const unconfirmed: { floor?: string[]; hearings?: string[] } = {};
  for (const kind of ["floor", "hearings"] as const) {
    const part = shareOut(every.map((s) => s[kind].length), lim.transcripts);
    out[kind] = every.flatMap((s, i) => s[kind].slice(0, part[i]).map((h) => (i === 0 ? h : { ...h, named_as: all[i].printNo })));
    // A transcript one number confirms is not doubtful because of another.
    const sure = new Set(every.flatMap((s) => s[kind].map((h) => String(h[KINDS[kind].id] ?? ""))));
    const missed = [...new Set(every.flatMap((s) => s.not_confirmed?.[kind] ?? []))].filter((id) => !sure.has(id)).sort();
    const cap = lim.transcripts * 2;
    if (missed.length) unconfirmed[kind] = missed.slice(0, cap);
    // The same years were searched the same way for each number: said once, then only what differs.
    const base = all[0].found[kind].note;
    const said = new Set<string>();
    every.forEach((s, i) => {
      const note = s.notes[kind === "floor" ? 0 : 1];
      const more = i > 0 && note.startsWith(base) ? note.slice(base.length).trim() : note;
      if (!more || said.has(more)) return;
      said.add(more);
      if (i === 0) said.add(note.slice(base.length).trim());
      out.notes.push(i === 0 ? note : `As ${all[i].printNo}: ${more}`);
    });
    const total = every.reduce((n, s) => n + s[kind].length, 0);
    if (total > lim.transcripts) out.notes.push(`${KINDS[kind].words}: showing ${lim.transcripts} of ${total}, to keep the answer small.`);
    if (missed.length > cap) out.notes.push(`${KINDS[kind].words}: not_confirmed lists ${cap} of ${missed.length}.`);
  }
  if (Object.keys(unconfirmed).length) out.not_confirmed = unconfirmed;
  return out;
}

export type AssemblySide = {
  floor: Array<Obj>;
  hearings: string;
  note?: string;
  read_at?: string | null;
};

/** The Assembly side for every number the bill goes by (#180), as senateSides gives the Senate's. */
export async function assemblySides(printNos: string[], session: number, lim: Limits): Promise<AssemblySide> {
  const first = await assemblySide(printNos[0], session, lim);
  if (printNos.length === 1 || first.read_at === undefined) return first;
  const all = [first];
  for (const p of printNos.slice(1)) all.push(await assemblySide(p, session, lim));
  const part = shareOut(all.map((s) => s.floor.length), lim.transcripts);
  const floor = all.flatMap((s, i) => s.floor.slice(0, part[i]).map((f) => (i === 0 ? f : { ...f, named_as: printNos[i] })));
  const notes = floor.length ? all.filter((s) => s.floor.length).map((s) => s.note) : [first.note];
  const note = [...new Set(notes.filter(Boolean))].join(" ");
  const { note: _drop, ...rest } = first;
  return { ...rest, floor, ...(note ? { note } : {}) };
}

/** The Assembly side, from the local copy (#97). */
export async function assemblySide(printNo: string, session: number, lim: Limits): Promise<AssemblySide> {
  const status = await localAssemblyTranscriptStatus();
  if (!status) {
    return {
      floor: [], hearings: ASSEMBLY_HEARINGS_LINE,
      note: "This server's local copy has no Assembly floor transcripts (they come only from a copy built with " +
        "scripts/fetch-assembly-transcripts.js). The bill's page on nyassembly.gov links them under Chamber Video/Transcript.",
    };
  }
  const mentions = (await localAssemblyBillMentions(printNo, session, lim.chars * 2)) ?? [];
  // One entry per day: the bill page's links (video) and the file's anchors (passage) together.
  const byFile = new Map<string, AssemblyBillMention[]>();
  for (const m of mentions) byFile.set(`${m.session}/${m.fileName}`, [...(byFile.get(`${m.session}/${m.fileName}`) ?? []), m]);
  const floor = [...byFile.values()].slice(0, lim.transcripts).map((ms) => {
    const first = ms[0];
    const anchor = ms.find((m) => m.anchor)?.anchor ?? null;
    const video = ms.filter((m) => m.source === "bill-page" && m.videoUrl).map((m) => ({ url: m.videoUrl, starts_at: m.videoOffset }));
    const passages = ms
      .filter((m) => m.source === "transcript-anchor" && m.passage)
      .slice(0, lim.passages)
      .map((m) => plainPassage(m.passage!).slice(0, lim.chars) + "…");
    return {
      date: first.date,
      transcript: anchor ? `${first.htmlUrl}#${anchor}` : first.htmlUrl,
      transcript_pdf: first.pdfUrl,
      times_taken_up: Math.max(ms.filter((m) => m.source === "transcript-anchor").length, ms.filter((m) => m.source === "bill-page").length),
      ...(video.length ? { video } : {}),
      ...(passages.length ? { passages } : {}),
      ...(first.read ? {} : { not_yet_read: true }),
    };
  });
  return {
    floor,
    hearings: ASSEMBLY_HEARINGS_LINE,
    read_at: status.lastRead,
    ...(floor.length === 0
      ? { note: `None of the ${status.files} Assembly floor transcripts in the local copy is linked to or names this bill.` }
      : byFile.size > lim.transcripts ? { note: `Showing ${lim.transcripts} of ${byFile.size} days, to keep the answer small.` } : {}),
  };
}
