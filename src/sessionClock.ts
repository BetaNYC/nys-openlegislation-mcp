/**
 * One session clock and one data key (#197, WS5).
 *
 * The New York Legislature sits in two-year terms named by their odd start year: the 2027-2028
 * Legislature is session year 2027, from Jan 1, 2027 to Dec 31, 2028 in New York. Every default
 * here reads the New York civil date, never the host's zone: on a UTC host, 10 p.m. on Dec 31,
 * 2026 in New York is still session year 2025.
 *
 * The same rules live in scripts/lib/session-clock.js (the corpus scripts, plain JavaScript) and
 * pipeline/common/session_clock.py (the video pipeline). All three must pass the one shared
 * fixture, test/fixtures/session-clock.json.
 *
 * Words: "session year" is the odd start year; "calendar year" is the plain year of a date
 * (agendas, calendars and floor transcripts are numbered by it). Never a bare "year" in a field.
 */

export const NY_TIME_ZONE = "America/New_York";

const NY_DATE = new Intl.DateTimeFormat("en-CA", {
  timeZone: NY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The New York civil date of an instant, YYYY-MM-DD. */
export function nyDate(instant: Date = new Date()): string {
  // formatToParts, never the formatted string's order (an ICU change could reorder it).
  const p = Object.fromEntries(NY_DATE.formatToParts(instant).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** The New York calendar year of an instant. */
export function nyCalendarYear(instant: Date = new Date()): number {
  return Number(nyDate(instant).slice(0, 4));
}

/** The session year a calendar year belongs to: odd as is, even minus one. */
export function sessionYearOf(calendarYear: number): number {
  if (!Number.isInteger(calendarYear)) throw new RangeError(`not a calendar year: ${calendarYear}`);
  return calendarYear % 2 === 0 ? calendarYear - 1 : calendarYear;
}

/** The session year current at an instant, by the New York date. */
export function currentSessionYear(instant: Date = new Date()): number {
  return sessionYearOf(nyCalendarYear(instant));
}

/** Parse YYYY-MM-DD and check the day exists. Throws RangeError otherwise. */
function parseDate(eventDate: string): { year: number; month: number; day: number } {
  const m = typeof eventDate === "string" ? ISO_DATE.exec(eventDate) : null;
  if (!m) throw new RangeError(`event_date must be YYYY-MM-DD: ${JSON.stringify(eventDate)}`);
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(year, month - 1, day));
  if (t.getUTCFullYear() !== year || t.getUTCMonth() !== month - 1 || t.getUTCDate() !== day) {
    throw new RangeError(`no such date: ${eventDate}`);
  }
  return { year, month, day };
}

/** The calendar year of a New York civil date (YYYY-MM-DD). */
export function calendarYearOf(eventDate: string): number {
  return parseDate(eventDate).year;
}

/** The session year of a New York civil date (YYYY-MM-DD). */
export function sessionYearForDate(eventDate: string): number {
  return sessionYearOf(calendarYearOf(eventDate));
}

/**
 * 1 or 2 for an event inside the term `sessionYear` names; null outside it. A prefiled bill for
 * the 2029 session dated Nov 2028 is not in year 0 of anything, and action on a passed 2027 bill
 * in Jan 2029 is not in year 3.
 */
export function termYear(sessionYear: number, eventDate: string): 1 | 2 | null {
  const n = calendarYearOf(eventDate) - sessionYear + 1;
  return n === 1 || n === 2 ? n : null;
}

/**
 * Whether a calendar-year id (a floor calendar or committee agenda numbered in `calendarYear`)
 * can list a bill of `billSessionYear`. A 2028 calendar lists 2027 bills.
 */
export function sameTerm(calendarYear: number, billSessionYear: number): boolean {
  return sessionYearOf(calendarYear) === billSessionYear;
}

/**
 * Every session year from `startYear` to the current one. An even start is normalized to its
 * session (2026 → 2025), so an even --start-year never steps through even ids and skips 2027.
 */
export function sessionYearsThrough(startYear: number, instant: Date = new Date()): number[] {
  const out: number[] = [];
  for (let y = sessionYearOf(startYear); y <= currentSessionYear(instant); y += 2) out.push(y);
  return out;
}

/** Every calendar year from `startYear` to the current New York calendar year. Not normalized. */
export function calendarYearsThrough(startYear: number, instant: Date = new Date()): number[] {
  if (!Number.isInteger(startYear)) throw new RangeError(`not a calendar year: ${startYear}`);
  const out: number[] = [];
  for (let y = startYear; y <= nyCalendarYear(instant); y++) out.push(y);
  return out;
}

// ─── When the Legislature sits (review finding C, #177) ────────────────────────

/**
 * The day the Legislature first meets in a calendar year, YYYY-MM-DD: the first Wednesday after
 * the first Monday in January. Source: New York State Constitution, article XIII, section 4 ("the
 * legislature shall, every year, assemble on the first Wednesday after the first Monday in
 * January"). 2027: January 6. A special session called earlier is not covered.
 */
export function firstSessionDay(calendarYear: number): string {
  if (!Number.isInteger(calendarYear)) throw new RangeError(`not a calendar year: ${calendarYear}`);
  const jan1 = new Date(Date.UTC(calendarYear, 0, 1)).getUTCDay(); // 0 Sunday … 6 Saturday
  const firstMonday = 1 + ((8 - jan1) % 7);
  return `${calendarYear}-01-${String(firstMonday + 2).padStart(2, "0")}`;
}

export interface SessionPhase {
  ny_date: string;
  calendar_year: number;
  session_year: number;
  /** The first meeting of this session year's Legislature (the term's first day in session). */
  session_first_day: string;
  /** False from Jan 1 to the day before session_first_day: the session year has begun, the Legislature has not met. */
  session_started: boolean;
  /** The Legislature's first meeting in this calendar year. */
  year_first_day: string;
  year_started: boolean;
}

/**
 * Where a New York civil date falls: inside the session year but before its first meeting, or
 * after. The end of the regular session (usually June) is set by the Legislature's own calendar
 * each year, not by a rule, so the clock never claims an "off-season": ask the published
 * schedule (get_legislature_schedule).
 */
export function sessionPhaseForDate(eventDate: string): SessionPhase {
  const calendarYear = calendarYearOf(eventDate);
  const sessionYear = sessionYearOf(calendarYear);
  const sessionFirst = firstSessionDay(sessionYear);
  const yearFirst = firstSessionDay(calendarYear);
  return {
    ny_date: eventDate,
    calendar_year: calendarYear,
    session_year: sessionYear,
    session_first_day: sessionFirst,
    session_started: eventDate >= sessionFirst,
    year_first_day: yearFirst,
    year_started: eventDate >= yearFirst,
  };
}

/** sessionPhaseForDate for an instant, by the New York date. */
export function sessionPhase(instant: Date = new Date()): SessionPhase {
  return sessionPhaseForDate(nyDate(instant));
}

// ─── The data key every video record carries (plan section 2.3) ──────────────

export const CHAMBERS = ["senate", "assembly", "joint"] as const;
export const KINDS = ["floor", "committee", "hearing", "event"] as const;
export const SESSION_TYPES = ["regular", "extraordinary"] as const;
/** Kinds that may carry another session than their date's: a prefile or a late bill action. */
export const BILL_ACTION_KINDS: readonly string[] = ["event"];
export type Chamber = (typeof CHAMBERS)[number];
export type Kind = (typeof KINDS)[number];
export type SessionType = (typeof SESSION_TYPES)[number];

export interface DataKeyInput {
  event_date: string;
  chamber: string;
  kind: string;
  source_id: string;
  /** The source's own session field (Open Legislation, a bill's session). Wins over the date. */
  session_year?: number | null;
  session_type?: string | null;
  /** The source title; a budget hearing's fiscal year is read from it. */
  title?: string | null;
}

export interface DataKey {
  session_year: number;
  event_date: string;
  calendar_year: number;
  chamber: Chamber;
  chambers: Array<"senate" | "assembly">;
  kind: Kind;
  session_type: SessionType;
  source_id: string;
  term_year: 1 | 2 | null;
  fiscal_year: string | null;
}

const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * The stable source id: `yt:<YouTube id>` or `granicus:<clip id>`. Current ids map to it: a bare
 * 11-character YouTube id, and the Assembly archive's `asm-<clip>`.
 */
export function sourceIdOf(raw: string): string {
  const s = typeof raw === "string" ? raw : "";
  let m: RegExpExecArray | null;
  if ((m = /^yt:([A-Za-z0-9_-]{11})$/.exec(s))) return `yt:${m[1]}`;
  if ((m = /^(?:granicus:|asm-)(\d+)$/.exec(s))) return `granicus:${m[1]}`;
  if (YOUTUBE_ID.test(s)) return `yt:${s}`;
  throw new RangeError(`source_id has no known shape: ${JSON.stringify(raw)}`);
}

/** "SFY 2027-2028", "FY 2027-28", "2027-28" in a title → "2027-28". Null when absent. */
export function fiscalYearOf(title: string | null | undefined): string | null {
  // Every candidate in turn: a date such as 2027-02-03 earlier in the title is not a fiscal year.
  // Whole ISO dates (2009-10-05) are taken out first, so their year and month never read as one.
  const text = (title ?? "").replace(/\s+/gu, " ").replace(/(?<![0-9])[0-9]{4}-[0-9]{2}-[0-9]{2}(?![0-9])/g, " ");
  for (const m of text.matchAll(/(?<![0-9])(20[0-9]{2}) ?[-–] ?(20[0-9]{2}|[0-9]{2})(?![0-9])/g)) {
    const start = Number(m[1]);
    const end = m[2].length === 4 ? Number(m[2]) : Math.floor(start / 100) * 100 + Number(m[2]);
    if (end === start + 1) return `${start}-${String(end % 100).padStart(2, "0")}`;
  }
  return null;
}

function oneOf<T extends string>(field: string, value: unknown, allowed: readonly T[]): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  throw new RangeError(`${field} must be one of ${allowed.join(", ")}: ${JSON.stringify(value)}`);
}

/** Build and check one record's data key. Throws RangeError on anything it cannot vouch for. */
export function dataKey(input: DataKeyInput): DataKey {
  const calendarYear = calendarYearOf(input.event_date);
  const fromDate = sessionYearOf(calendarYear);
  let sessionYear = fromDate;
  if (input.session_year !== undefined && input.session_year !== null) {
    const s = input.session_year;
    if (!Number.isInteger(s) || s % 2 === 0) throw new RangeError(`session_year must be an odd year: ${s}`);
    // The date's own session; or the next one from the term's second year (a prefile, made in
    // Nov-Dec of an even year); or the one before from the next term's first year (action on a
    // passed bill after its term ended). Nothing else: a 2027 date is never session 2029 or 1999.
    // Both exceptions are for bill actions (kind "event") only: a floor session, committee
    // meeting or hearing always sits in its own date's session (#177 review, round 2).
    // Each exception has a month bound. A prefile: Nov 1 to Dec 31 of the even year, the window
    // fetch-data.js fetches the next session's prefiled bills for. A late action: January of the
    // new term only. NY Const. art. IV sec. 7 gives the governor 30 days after final adjournment,
    // and a term ends by Dec 31, so the last lawful day is Jan 30; Jan 31 is one day of slack for
    // a late recording (assumption, not a sourced date) (#177 review, round 3).
    const month = Number(input.event_date.slice(5, 7));
    const evenYear = calendarYear % 2 === 0;
    const billAction = BILL_ACTION_KINDS.includes(input.kind as Kind);
    const prefile = billAction && evenYear && month >= 11 && s === fromDate + 2;
    const lateAction = billAction && !evenYear && month === 1 && s === fromDate - 2;
    const ok = s === fromDate || prefile || lateAction;
    if (!ok) throw new RangeError(`session_year ${s} cannot hold an event on ${input.event_date} (its session is ${fromDate})`);
    sessionYear = s;
  }
  const chamber = oneOf("chamber", input.chamber, CHAMBERS);
  const kind = oneOf("kind", input.kind, KINDS);
  const sessionType = oneOf("session_type", input.session_type ?? "regular", SESSION_TYPES);
  return {
    session_year: sessionYear,
    event_date: input.event_date,
    calendar_year: calendarYear,
    chamber,
    chambers: chamber === "joint" ? ["senate", "assembly"] : [chamber],
    kind,
    session_type: sessionType,
    source_id: sourceIdOf(input.source_id),
    term_year: termYear(sessionYear, input.event_date),
    fiscal_year: kind === "hearing" ? fiscalYearOf(input.title) : null,
  };
}
