/**
 * Tool dispatch for nys-openlegislation-mcp.
 *
 * Split out of index.ts so tests can call tools directly without starting a
 * stdio server. Every argument parse goes through `parseArgs`, which is strict:
 * an unknown parameter raises instead of being silently dropped (issue #11).
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  CAVEAT,
  currentSessionYear,
  MissingApiKeyError,
  ApiFailureError,
  UnexpectedAnswerError,
  withBillUrl,
  type ApiKey,
} from "./api.js";
import { UpstreamError, timing } from "./http.js";
import { provenance, toolError } from "./betanyc-tools.js";
import { liveChanges, localChanges, type Did } from "./changes.js";
import { parseArgs, ParseArgsError, betanyc } from "./tools.js";
import { corpusDateFor, withAssemblyProgress, withBuildOnlyWording, withTypeDates, type CorpusDate, type CorpusType } from "./corpusDates.js";
import {
  getBill,
  searchBills,
  listBills,
  getBillForVotes,
  votesOf,
} from "./bills.js";
import { ASSEMBLY_NOT_READ, assemblyVotesNote, isAssemblyBill, nyassemblyBillUrl, withAssemblyNotes, withAssemblyVotes } from "./assembly.js";
import { fitBill, memoView } from "./billFit.js";
import {
  ASSEMBLY_SITE_CAVEAT,
  ASSEMBLY_SITE_CHANGES,
  ASSEMBLY_SITE_SOURCE,
  NO_PARTY_NOTE,
  findCommittee,
  hasScheduleData,
  oldest,
  partDate,
  rosterCounts,
  sessionDays,
  sessionWindow,
  similarCommittees,
  siteAgendas,
  siteCommittees,
  siteFloorCalendars,
  siteHearings,
  siteRoster,
  type ScheduleItem,
} from "./assemblySite.js";
import { acrossLines, quoteHint, quoteHyphenated } from "./searchTerms.js";
import { nyCalendarYear, sessionPhase, nyDate } from "./sessionClock.js";
import { findDistrict, withLayerParty } from "./districts.js";
import { listLaws, getLawTree, getLawSection, withLawTextNote, withNysenateUrl } from "./laws.js";
import { listMembers, getMember, searchMembers, forSession, memberSummary, sessionEntry, midSessionNote, FORMER_MEMBERS_NOTE } from "./members.js";
import {
  listCommittees,
  getCommittee,
  getCommitteeMeetings,
} from "./committees.js";
import { listCalendars, getCalendar } from "./calendars.js";
import { listAgendas, getAgenda } from "./agendas.js";
import {
  listFloorTranscripts,
  getFloorTranscript,
  listHearingTranscripts,
  getHearingTranscript,
} from "./transcripts.js";
import { getUpdates } from "./updates.js";
import { billLobbying } from "./lobbying.js";
import { executiveOrders, stateNews, holidaysBetween, stateHolidays } from "./stateSites.js";
import {
  isEmptyLocalResult,
  annotateLocalResult,
  notInLocalCorpus,
} from "./localResult.js";
import { search, SearchFilterError } from "./search.js";
import { isSummaryRecord, withSummaryNote, billTextOmitted, BILL_TEXT_OMITTED_NOTE, type DetailKind } from "./detailLevel.js";
import {
  ANSWER_BUDGET,
  BUDGET_WORDS,
  answerBytes,
  answerJson,
  dataAnswer,
  billRows,
  billRecord,
  slimVoteMembers,
  withTextPage,
  textPage,
  fitText,
  fitDepth,
  lawTreeView,
  capAnswer,
  pickRecord,
  fitRecord,
  type RecordPick,
} from "./limits.js";
import {
  localGetBill,
  localAssemblyBill,
  localSearchBills,
  localListBills,
  localListLaws,
  localGetLawTree,
  localGetLawSection,
  localListMembers,
  localGetMember,
  localSearchMembers,
  localDistrictMembers,
  localMemberSessions,
  localLaterMatch,
  localListCommittees,
  localGetCommittee,
  localListAgendas,
  localGetAgenda,
  localSenateMeetings,
  localListCalendars,
  localGetCalendar,
  localListFloorTranscripts,
  localGetFloorTranscript,
  localListHearingTranscripts,
  localGetHearingTranscript,
  localListAssemblyTranscripts,
  localGetAssemblyTranscript,
  localAssemblyTranscriptStatus,
  localMemberBills,
  localHasBills,
  sessionOf,
  withCorpus,
} from "./db.js";
import { assemblySourceLines, assemblyTranscriptKey, NO_ASSEMBLY_COPY } from "./assemblyTranscripts.js";
import {
  billNumber,
  findSenate,
  senateSides,
  usedLive,
  usedLocal,
  assemblySides,
  DEFAULT_LIMITS,
  VIDEO_LINKS_NOTE,
  type AssemblySide,
  type Limits,
  type Named,
  type SenateSide,
} from "./billDiscussion.js";
import { billFamily, familyUrl, recordFailures, sameBillNote, twinsUnknown, TWINS_UNKNOWN_NOTE } from "./billFamily.js";
import { findBillVideo, findVideoByDate, NO_SENATE_VIDEO_LINK, SENATE_VIDEO_IN_MACHINE, SENATE_VIDEO_WHERE, VIDEO_RULES_NOTE, type VideoEvent, type LocalType } from "./videoFinder.js";
import { FINDER_KIND, machineCountLine, machineImportedAt, machineNote, machinePossibleLine, machineSourceLine, machineTranscriptsOn, type MachineItem } from "./machineTranscripts.js";
import { assemblyVideosOn, captionMentions, captionsCountLine, captionsImportedAt, captionsNote, captionsSourceLine, shrinkCaptions, type CaptionList } from "./assemblyCaptions.js";
import { titleNames } from "./momentTimes.js";
import { YOUTUBE_SOURCE_LINE } from "./senateVideo.js";
import { findRemarks } from "./remarks.js";
import { committeeBillsNote, liveCommitteeBills, localCommitteeBills, type House } from "./committeeBills.js";
import { VOTER_MAX, VOTES, assemblyVotesOf, senateVotes, type Vote } from "./memberVotes.js";
import { seatsIn, senateCommittees, billCounts, assemblyParts } from "./memberProfile.js";
import { findMember, memberHead, liveMemberBills, memberBillRow, COSPONSOR_NEEDS_KEY, MULTISPONSOR_NOTE, ROLES, type Role } from "./memberBills.js";

/** A list's page. `lowered`: the caller asked for more than the tool's maximum, so `limit` is
 * the maximum. `cut`: the page held this many results, more than fit one answer (#76), so only
 * the first ones are shown (answer). */
type Page = { limit: number; offset: number; lowered?: boolean; cut?: number };

/** A number that says `rule` when it is the wrong kind; one left out is "Required" (parseArgs). */
const number = (rule: string) => z.number({ error: (issue) => (issue.input === undefined ? undefined : rule) });
/** A whole number of any size: zod 4's .int() refuses one past 2^53, which these tools always took. */
const whole = (rule: string) => number(rule).refine(Number.isInteger, rule);

/** A list's `limit` and `offset` (#35). A whole-number `limit` above the tool's maximum is
 * lowered to the maximum (pageOf), and the paging line says so. A `limit` under 1, a negative
 * `offset` and a number that is not whole are refused with a plain message. */
const LIMIT_RULE = "must be a whole number, 1 or more (such as 25)";
const OFFSET_RULE = "must be a whole number, 0 or more (0 starts at the first result)";
const LIMIT = whole(LIMIT_RULE).min(1, LIMIT_RULE).optional();
const OFFSET = whole(OFFSET_RULE).min(0, OFFSET_RULE).optional();

/** Identifiers and numbers (#58, #64). An identifier is sent as one path segment, so it must not
 * be empty: an empty print number, law section, committee, transcript or date made the API answer
 * a different request (a list, a whole law, a week of updates), which came back as if it were the
 * thing asked for. Years and IDs must be whole numbers: a fraction or a negative went into the
 * path and came back as "nothing at that address". An even session year stays valid: the API reads
 * it as the session it falls in (API Conventions, "Session years"). */
const ID = (what: string) =>
  z.string().trim().min(1, `must not be empty: give ${what}`)
    // A URL reads a segment of "." or ".." (or %2e) as "this folder" or "the folder above", even
    // encoded, so one would still change the endpoint.
    .refine((v) => !/^\.{1,2}$/.test(v), `must not be "." or "..": give ${what}`);
const YEAR_RULE = "must be a whole four-digit year, such as 2025";
const YEAR = whole(YEAR_RULE).min(1000, YEAR_RULE).max(9999, YEAR_RULE);
const WHOLE_RULE = "must be a whole number, 0 or more";
const WHOLE = whole(WHOLE_RULE).min(0, WHOLE_RULE);
/** "A.659", "s-659", "S 00659a" are ways to write a print number: one form, for every lookup. Anything
 * else is passed on as given. */
const PRINT_NO = ID("a bill print number, such as S1234").transform((v) => {
  const m = /^([A-Z])[.-]*0*(\d{1,5})-?([A-Z]?)$/i.exec(v.replace(/\s+/g, ""));
  return m ? `${m[1]}${m[2]}${m[3]}`.toUpperCase() : v;
});
/** Where a page of long text starts (#76): characters from the start, 0 for the first page. */
const TEXT_OFFSET_RULE = "must be a whole number, 0 or more (0 starts at the beginning of the text)";
const TEXT_OFFSET = whole(TEXT_OFFSET_RULE).min(0, TEXT_OFFSET_RULE).optional();
const DAY = z.string().trim().refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "must be a date written YYYY-MM-DD, such as 2027-01-06");
const DEPTH_RULE = "must be a whole number, 1 or more (1 shows one level)";
const DEPTH = whole(DEPTH_RULE).min(1, DEPTH_RULE).optional();
const DAYS_RULE = "must be a whole number from 1 to 31";
const CHAMBER = z.enum(["senate", "assembly"]);
const FROM = ID("a start date and time, such as 2025-01-01T00:00:00");
const TO = ID("an end date and time, such as 2025-01-02T00:00:00");
/** A calendar date, YYYY-MM-DD, that exists. */
const DATE = z.string().trim().refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) &&
  new Date(`${v}T00:00:00Z`).toISOString().startsWith(v), "must be a date written YYYY-MM-DD, such as 2025-06-12");
const LAT_RULE = "must be a latitude in degrees, -90 to 90 (New York is about 40.5 to 45)";
const LON_RULE = "must be a longitude in degrees, -180 to 180 (New York is about -79.8 to -71.8)";
const LAT = number(LAT_RULE).min(-90, LAT_RULE).max(90, LAT_RULE);
const LON = number(LON_RULE).min(-180, LON_RULE).max(180, LON_RULE);

export function pageOf(limit: number | undefined, offset: number | undefined, dflt: number, max: number): Page {
  const asked = limit ?? dflt;
  return asked > max ? { limit: max, offset: offset ?? 0, lowered: true } : { limit: asked, offset: offset ?? 0 };
}

/** Why an Assembly committee answer is empty (#60): committees.html, "Get a current committee
 * version": "Assembly committee data is currently not sent to us at this time. chamber must be
 * 'senate'." Recorded live 2026-12-09: /committees/2025/assembly is an empty list, and
 * /committees/2025/assembly/Codes a 404. */
export const ASSEMBLY_COMMITTEES_NOTE =
  "The Senate's Open Legislation API does not publish Assembly committees (its documentation says " +
  "Assembly committee data is not sent to it), so this does not mean the Assembly has no such committee. " +
  "The Assembly lists its committees on its own website, nyassembly.gov.";

/** A session year asked (or none) that the copy of nyassembly.gov read on `asOf` can answer: the
 * site shows only the current committees, so only the session the read fell in. */
function siteSession(sessionYear: number | undefined, asOf: string): boolean {
  return sessionYear === undefined || sessionOf(sessionYear) === sessionOf(Number(asOf.slice(0, 4)));
}

/** The note on an Assembly committee answer from the copy of nyassembly.gov (#98). */
function siteCommitteesNote(asOf: string): string {
  return `Current per nyassembly.gov as of ${asOf}; collected by BetaNYC. The Senate's Open Legislation API ` +
    `does not publish Assembly committees, so these come from the Assembly's website. ${NO_PARTY_NOTE}`;
}

/** list_committees for the Assembly from the copy of nyassembly.gov, or null when it has none
 * for that session. */
async function siteCommitteeList(sessionYear: number | undefined, page: Page): Promise<CallToolResult | null> {
  const asOf = await partDate("committees");
  const list = asOf ? await siteCommittees() : null;
  if (!asOf || !list || !siteSession(sessionYear, asOf)) return null;
  const counts = await rosterCounts();
  const items = list.slice(page.offset, page.offset + page.limit).map((c) => ({ ...c, memberCount: counts.get(c.key) ?? null }));
  const note = `${siteCommitteesNote(asOf)} memberCount is null for a committee whose roster BetaNYC has not read ` +
    "(standing committees weekly, subcommittees monthly); get_committee gives the roster.";
  return siteAnswer({ items, size: items.length, total: list.length, betanyc: { note } }, asOf, page,
    "Order: BetaNYC's own (standing committees, subcommittees, commissions, then task forces, each by name).");
}

/** get_committee for the Assembly from the copy of nyassembly.gov, or null when it has none for
 * that session. */
async function siteCommittee(name: string, sessionYear: number | undefined): Promise<CallToolResult | null> {
  const asOf = await partDate("committees");
  const list = asOf ? await siteCommittees() : null;
  if (!asOf || !list || !siteSession(sessionYear, asOf)) return null;
  const c = findCommittee(list, name);
  if (!c) {
    const like = similarCommittees(list, name);
    return toolError(
      `nyassembly.gov, as BetaNYC read it on ${asOf}, lists no Assembly committee named '${name}'. ` +
        (like.length ? `Similar names: ${like.join("; ")}.` : "list_committees with chamber 'assembly' gives every name.")
    );
  }
  const roster = await siteRoster(c.key);
  const rosterAsOf = roster ? await partDate(c.group === "Subcommittees" ? "subcommittee-roster" : "roster") : null;
  const changes = roster?.changes ?? [];
  const note = `${siteCommitteesNote(asOf)} ` + (roster
    ? `members lists the chair and members from the committee's membership page${rosterAsOf ? `, read ${rosterAsOf}` : ""}; ` +
      "firstSeenAt is when BetaNYC first read a name there, not when the member joined. rosterChanges lists what changed " +
      `between BetaNYC's reads since ${roster.firstReadAt}.`
    : "BetaNYC has not read this committee's membership page, so members is null.");
  const payload = { ...c, members: roster?.members ?? null, rosterChanges: changes.slice(-50), betanyc: { note } };
  return siteAnswer(payload, oldest([asOf, rosterAsOf]));
}

/** get_committee_meetings for the Assembly from BetaNYC's archive of nyassembly.gov (#99), or null
 * when the copy has none of it. */
async function siteCommitteeMeetings(name: string, sessionYear: number, page: Page, emptyHint: string | null): Promise<CallToolResult | null> {
  if (!(await hasScheduleData())) return null;
  const list = await siteCommittees();
  const c = list ? findCommittee(list, name) : null;
  const committee = c?.name ?? name;
  const { from, to } = sessionWindow(sessionYear);
  const all: ScheduleItem[] = [
    ...((await siteAgendas(from, to, committee)) ?? []),
    ...((await siteHearings(from, to, c?.key, committee)) ?? []),
  ].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const items = all.slice(page.offset, page.offset + page.limit);
  const asOf = oldest([await partDate("agendas"), await partDate("hearings"), await partDate("committee-hearings")]);
  let note = `BetaNYC's archive of nyassembly.gov for the Assembly committee "${committee}", ${from} to ${to}: ` +
    "committee agendas BetaNYC read while the site posted them (the site keeps no past agendas), and public " +
    "hearings from the Legislature's joint hearing calendar and the committee's hearings page. The Senate's " +
    "Open Legislation API has no Assembly committee meetings.";
  if (list && !c) note += ` nyassembly.gov lists no committee named "${name}", so only agendas and hearings under that exact name are here.`;
  return siteAnswer({ items, size: items.length, total: all.length, betanyc: { note } }, asOf, page, undefined, emptyHint);
}

/** Today in New York, YYYY-MM-DD. */
function nyToday(): string {
  return nyDate();
}

/** `iso` plus `n` days. */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const KIND_ORDER = ["public_hearing", "senate_committee_meeting", "assembly_committee_agenda", "assembly_floor_calendar"];

/** get_legislature_schedule (#99, #100). */
async function legislatureSchedule(date: string | undefined, days: number | undefined, page: Page): Promise<CallToolResult> {
  const from = date ?? nyToday();
  const to = addDays(from, (days ?? 14) - 1);
  const senate = await localSenateMeetings(from, to);
  const hasSite = await hasScheduleData();
  if (!hasSite && !senate) {
    return toolError(
      "This server's local copy has no nyassembly.gov data (session days, hearings, Assembly agendas and floor " +
        "calendars). It is built by scripts/fetch-assembly-site.js (see the README); BetaNYC's hosted server has it."
    );
  }
  const years = (hasSite && (await sessionDays())) || new Map<number, string[]>();
  const inRange = [...years.values()].flat().filter((d) => d >= from && d <= to);
  const all: ScheduleItem[] = [
    ...(senate?.items ?? []),
    // A half-read site has rows but no dates to give for them: leave them out, as the note says.
    ...((hasSite && (await siteHearings(from, to))) || []),
    ...((hasSite && (await siteAgendas(from, to))) || []),
    ...((hasSite && (await siteFloorCalendars(from, to))) || []),
  ].sort((a, b) => String(a.date).localeCompare(String(b.date)) || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  const items = all.slice(page.offset, page.offset + page.limit);
  const known = [...years.keys()].sort();
  const parts = ["session-calendar", "hearings", "committee-hearings", "agendas", "calendars"];
  const dates = await Promise.all(parts.map(partDate));
  const payload: Record<string, unknown> = { from, to, sessionDays: inRange, sessionCalendarYears: known };
  if (from === to) {
    const y = Number(from.slice(0, 4));
    payload.inSession = years.has(y) ? years.get(y)!.includes(from) : null;
  }
  // #298: named beside the session days, never mixed with them.
  const holidays = await holidaysBetween(from, to);
  if (holidays?.length) payload.stateHolidays = holidays;
  Object.assign(payload, {
    items,
    size: items.length,
    total: all.length,
    betanyc: {
      note:
        (hasSite ? "" : "INCOMPLETE: this copy has no nyassembly.gov data, so session days, hearings, and the Assembly's agendas and floor calendars are not listed. ") +
        (senate ? "" : "INCOMPLETE: this copy has no Senate agendas, so Senate committee meetings are not listed. ") +
        "sessionDays are the scheduled session days on the Legislature's joint session calendar " +
        "(nyassembly.gov/leg/calendar/) that fall in the range; inSession (for a single day) is null when BetaNYC has no " +
        `session calendar for that year (it has ${known.length ? known.join(", ") : "none"}). Public hearings come from the ` +
        "Legislature's joint hearing calendar (Senate hearings appear only when listed there) and Assembly committees' " +
        "hearings pages; the Open Legislation API has a hearing only once its transcript is out (list_hearing_transcripts). " +
        "Senate committee meetings come from the Senate's agendas, one entry per notice; get_agenda has their bills. A newer " +
        "notice (newerNotices) can add a meeting, or move or postpone this one: its notes say which. Times are New York time; time is null when " +
        "the agenda gives none (often \"off the floor\"). " +
        (holidays?.length ? "stateHolidays are from the Department of Civil Service's calendar for State employees (get_state_holidays has its source and date); one does not by itself mean the Legislature is out. " : "") +
        (senate?.summaries.length ? `Not listed: the meetings in Senate agendas ${senate.summaries.join(", ")}, of which this copy has only a summary; with an API key, get_agenda gives them. ` : "") +
        "A committee or hearing not here may not be posted yet. " +
        "Assembly committee agendas and floor calendars are the ones BetaNYC read while the site posted them; for the " +
        "Senate's floor calendars, use list_calendars. A floor calendar lists its bills' print numbers; get_bill has each bill.",
      read: Object.fromEntries(parts.map((p, i) => [p, dates[i]])),
    },
  });
  const agendas = await corpusDateFor("agendas");
  const senateLine = senate && provenance({
    sourceName: "Open Legislation API (Senate committee meetings)", publisher: "New York State Senate", sourceUrl: VERIFY_AT,
    kind: "snapshot", asOf: agendas.asOf, changedByBetanyc: localChanges(null, ["schedule"]),
  }).text;
  if (!hasSite) return respond(payload, { local: true, footer: () => [senateLine, agendas.note, CAVEAT] }, page);
  return siteAnswer(payload, oldest(dates.filter((d, i) => d && parts[i] !== "committee-hearings")), page, undefined, undefined, senateLine ? [senateLine] : []);
}

/** How a search_bills term was sent to the Senate's search when it was changed (#77). */
export function liveSearchNote(sent: string): string {
  return `Sent to the Senate's search as ${sent}: a word with a hyphen inside is searched as one phrase, ` +
    "so the hyphen is not read as NOT. A leading - (as in -tax) still means NOT.";
}

/** A live search's results with the notes that apply under betanyc.note, or as they were. */
function withSearchNotes<T extends object>(results: T, ...notes: (string | null)[]): T {
  const said = notes.filter(Boolean);
  return said.length ? { ...results, betanyc: { note: said.join(" ") } } : results;
}

/** What a law search did with the phrases in the term, and what an empty one does not prove (#299). */
function lawSearchNote(term: string, total: number): string | null {
  const { tried, cut, skipped } = acrossLines(term);
  const said = [
    tried && "Where it could be done, a quoted phrase was also looked for with a line break between its words.",
    cut && "Not every line break could be tried, for length: search for less at once, such as one phrase of up to about 10 words.",
    skipped.length > 0 && `No break was tried before ${skipped.map((w) => `"${w}"`).join(", ")}, as it would find another word (such as "neither" for "either"): try the phrase without that word.`,
    total === 0 && "Finding nothing does not show that the law does not say this: try fewer or other words, or open the law with get_law_tree and get_law_section.",
  ].filter(Boolean);
  return said.length ? said.join(" ") : null;
}

/** The Official record link of every Open Legislation answer: DATA-SOURCES.json's source_url and
 * verify_at for the live and corpus sources, which about_data gives (#49; a test keeps them one). */
export const VERIFY_AT = "https://legislation.nysenate.gov/";

/**
 * Which results a list answer shows, and how to get the rest (#35). `offset` counts from 0.
 * Live answers carry the API's `total`; the local copy has none, so a full page says more may
 * be available, and a short one says it is all the local copy has (not all there are).
 */
export function pagingLine(payload: unknown, page: Page, local = false, emptyHint?: string | null): string | null {
  const items = (payload as { items?: unknown })?.items;
  if (!Array.isArray(items)) return null;
  const n = items.length;
  const total = (payload as { total?: unknown }).total;
  const first = page.offset + 1;
  const last = page.offset + n;
  const lowered = page.lowered ? ` (limit lowered to ${page.limit}, the most this tool returns)` : "";
  if (page.cut && n > 0 && n < page.cut) {
    // #76: the page was cut to fit one answer, so a short page does not mean the last one.
    const cut = `Showing results ${first}–${last}${lowered}: ${n} of the ${page.cut} on this page, to keep the answer under ${BUDGET_WORDS}.`;
    return typeof total === "number"
      ? `${cut} There are ${total} in all. For the next ones, call again with offset ${last}.`
      : `${cut} For the next ones, call again with offset ${last}.`;
  }
  if (n === 0) {
    return typeof total === "number" && total > 0
      ? `No results at offset ${page.offset}${lowered}: there are ${total} in all. Use an offset below ${total}.`
      : `No results${lowered}.${emptyHint ? ` ${emptyHint}` : ""}`;
  }
  const shown = `Showing results ${first}–${last}${lowered}`;
  if (typeof total === "number") {
    return last < total
      ? `${shown} of ${total}. For the next ${Math.min(page.limit, total - last)}, call again with offset ${last}.`
      : `${shown} of ${total}: the last page.`;
  }
  return n >= page.limit
    ? `${shown}. More may be available: call again with offset ${last}.`
    : `${shown}: all ${local ? "the local copy has" : "there are"}.`;
}

/**
 * What an empty list for a year adds (#57, operator decision 2026-12-09). From January 1, 2027
 * a tool given no year asks the 2027 session (currentSessionYear), which has no bills until they
 * are introduced, and "No results." alone reads as if there were none. The example is computed
 * from the year asked, never fixed: the session before (API Conventions, "Session years": a
 * session is two years, named by its odd year), or the calendar year before for the tools whose
 * year is a calendar year (calendars, agendas, transcripts, hearings).
 */
export function tryAnotherYear(year: number, given: boolean, kind: "session" | "year", now: Date = new Date()): string {
  const earlier = kind === "session" ? sessionOf(year) - 2 : year - 1;
  const asked = given
    ? `Nothing for ${year}.`
    : kind === "session"
      ? `No session_year was given, so this asked the current session, ${year}.`
      : `No year was given, so this asked this year, ${year}.`;
  return `${asked}${given ? "" : notStartedNote(year, kind, now)} Try another year, such as ${earlier}.`;
}

/**
 * Jan 1 to the day before the Legislature first meets (review finding C, #177): the default year
 * is right, but nothing has happened in it yet. Said only for the default year, never claimed for
 * the regular session's end (that is the Legislature's calendar, not a rule).
 */
function notStartedNote(year: number, kind: "session" | "year", now: Date): string {
  const p = sessionPhase(now);
  if (kind === "session" && year === p.session_year && !p.session_started) {
    return ` The ${year}-${year + 1} Legislature first meets on ${p.session_first_day}: its session has not started yet.`;
  }
  if (kind === "year" && year === p.calendar_year && !p.year_started) {
    return ` The Legislature first meets this year on ${p.year_first_day}.`;
  }
  return "";
}

/** search_members' hint when a later session has the name (#82). */
export function laterSessionHint(year: number, later: number): string {
  return `No session_year was given, so this asked the current session, ${year}. ` +
    `The name is in session ${later}: ask with session_year ${later}.`;
}

/** A live member list as summary rows read as of the session asked (#82), with the former-member note. */
export function summarized<T extends { items?: unknown[] }>(results: T, year: number): T & { betanyc?: { note: string } } {
  const current = currentSessionYear();
  const items = (results.items ?? []).map((m) => memberSummary(m as Record<string, unknown>, year, current));
  const out = { ...results, items };
  return items.some((i) => i.incumbent === false) ? { ...out, betanyc: { note: FORMER_MEMBERS_NOTE } } : out;
}

/** Whether forSession changed any of these live records (for the source line, #52): the session's
 * entry was read in place of the latest one, or a past session's incumbent flag was left out. */
function readAsOf(records: unknown[] | undefined, year: number): Did[] {
  const past = year < currentSessionYear();
  return (records ?? []).some((m) => {
    const r = (m ?? {}) as Record<string, any>;
    return (r.sessionYear !== year && sessionEntry(r, year)) || (past && "incumbent" in r);
  }) ? ["asOf"] : [];
}

/** A live seat lookup (#82): the members whose session entry is for this district, oldest first. */
export function districtAnswer(records: unknown[], year: number, chamber: string, district: number) {
  const current = currentSessionYear();
  const held = (records as Array<Record<string, any>>)
    .filter((m) => (m.sessionShortNameMap?.[String(year)] ?? []).some((e: { districtCode?: number }) => e.districtCode === district) ||
      (!m.sessionShortNameMap && m.sessionYear === year && m.districtCode === district))
    .sort((a, b) => (sessionEntry(a, year)?.sessionMemberId ?? 0) - (sessionEntry(b, year)?.sessionMemberId ?? 0));
  const items = held.map((m) => memberSummary(m, year, current));
  const notes: string[] = [];
  if (items.some((i) => i.incumbent === false)) notes.push(FORMER_MEMBERS_NOTE);
  if (items.length > 1) notes.push(midSessionNote(items.length, chamber, district, year));
  return notes.length ? { items, size: items.length, betanyc: { note: notes.join(" ") } } : { items, size: items.length };
}

/** The order line for a list answered from the local copy: BetaNYC chose the order, so its
 * page 1 can differ from the Senate's. */
export function localOrderLine(how: string): string {
  return `Order: the local copy's own (${how}), which can differ from the Senate's, so page 1 here may not be the Senate's page 1.`;
}

/** The order line for search_bills from the local copy. */
export const LOCAL_SEARCH_ORDER =
  "Order: BetaNYC's own local search (its match score is in betanyc.search_score), not the Senate's search; the Senate's results and their order can differ.";

/**
 * One data answer (#33, #34, #140): the payload as JSON in one text block, then in the next which results it shows (lists) and, for a
 * local list, whose order it is, then the source with its link and how current it is (shared
 * provenance(): the fetch time for a live call; for the local corpus, the date of that type of
 * data, corpusDates.ts: the sync time only for the types the sync refreshes), saying what
 * BetaNYC did to this answer (changes.ts, #52; `also`: what the payload cannot show), and the caveat.
 */
/** get_bill_votes with no API key: the Assembly's stored votes are given, the Senate's are not. */
export const SENATE_VOTES_NEED_KEY =
  "Not in this answer: the Senate's votes come only from the Senate's live API, which needs an API key this " +
  "server does not have. The votes here are the Assembly's, from the local copy.";

export async function answer(payload: unknown, from: "live" | CorpusDate, page?: Page, order?: string, emptyHint?: string | null, sourceLines?: string[], also: Did[] | ((shown: number) => Did[]) = []): Promise<CallToolResult> {
  const local = from !== "live";
  // Worked out for what is shown: a list cut to fit is not said to have what only its dropped rows had.
  const did = (pl: unknown): Did[] => (typeof also === "function" ? also(((pl as { items?: unknown[] }).items ?? []).length) : also);
  const source = (pl: unknown, cut: Did[]) => provenance({
    sourceName: "Open Legislation API",
    publisher: "New York State Senate",
    sourceUrl: VERIFY_AT,
    kind: local ? "snapshot" : "live",
    ...(local ? { asOf: from.asOf } : {}),
    changedByBetanyc: local ? localChanges(pl, [...did(pl), ...cut], order === LOCAL_SEARCH_ORDER) : liveChanges(pl, [...did(pl), ...cut]),
  }).text;
  // `sourceLines`: an answer from another source (the Assembly's transcripts, #97) gives its own
  // source lines in place of the Open Legislation ones.
  return respond(payload, { local, footer: (pl, cut) => sourceLines ?? [source(pl, cut), local ? from.note : null, CAVEAT] }, page, order, emptyHint);
}

/** An answer from BetaNYC's copy of nyassembly.gov (#98, #99, #100): the same shape as answer(),
 * with nyassembly.gov as the source, the date that part of the site was read, and its own caveat. */
export async function siteAnswer(payload: unknown, asOf: string | null, page?: Page, order?: string, emptyHint?: string | null, moreSources: string[] = []): Promise<CallToolResult> {
  const p = provenance({ ...ASSEMBLY_SITE_SOURCE, kind: "snapshot", asOf: asOf ?? undefined, changedByBetanyc: ASSEMBLY_SITE_CHANGES });
  return respond(payload, { local: true, footer: () => [p.text, ...moreSources, ASSEMBLY_SITE_CAVEAT] }, page, order, emptyHint);
}

/** The line that links the record itself. The source line below it links the dataset's home page, and an
 * assistant gave that link as the bill's (S7694, 2026-12-30). Only links already in the answer are used:
 * a bill's `url`, a law section's `nysenate_url`, an Assembly committee's `url`. A record with no public
 * page of its own gets no line. */
export function recordLinkLine(payload: unknown): string | null {
  const linkOf = (o: unknown): string | null => {
    const { url, nysenate_url } = (o ?? {}) as { url?: unknown; nysenate_url?: unknown };
    return [url, nysenate_url].find((u): u is string => typeof u === "string" && /^https?:\/\//.test(u)) ?? null;
  };
  const own = linkOf(payload);
  if (own) return `Link to this record: ${own}`;
  const items = (payload as { items?: unknown } | null)?.items;
  if (!Array.isArray(items)) return null;
  const field = items.some((i) => linkOf(i) || linkOf((i as { result?: unknown } | null)?.result));
  return field ? "To link one result, use that result's own url. The source link below is the whole dataset's." : null;
}

async function respond(
  payload: unknown,
  src: { local: boolean; /** The source lines for the payload as shown; `cut`: ["lists"] when results were left out to fit. */ footer: (pl: unknown, cut: Did[]) => (string | null)[] },
  page?: Page,
  order?: string,
  emptyHint?: string | null
): Promise<CallToolResult> {
  const { local } = src;
  const build = (pl: unknown, pg: Page | undefined, pretty: boolean, cutNote?: string) => {
    const lines = [
      pg ? pagingLine(pl, pg, local, emptyHint) : null,
      cutNote ?? null,
      local && pg ? order ?? null : null,
      recordLinkLine(pl),
      ...src.footer(pl, cutNote !== undefined || pg?.cut !== undefined ? ["lists"] : []),
    ].filter(Boolean);
    return dataAnswer(pretty ? JSON.stringify(pl, null, 2) : JSON.stringify(pl), lines.join("\n"));
  };
  let r = build(payload, page, true);
  // #76: over the budget, the same JSON without indentation; then a list keeps the results that
  // fit and says how to get the rest. Anything still over is cut by capAnswer.
  if (answerBytes(r) > ANSWER_BUDGET) r = build(payload, page, false);
  if (answerBytes(r) > ANSWER_BUDGET) r = fitList(payload, page, build) ?? r;
  return r;
}

/** A list answer with as many of its results as fit ANSWER_BUDGET (at least one), or null when
 * the payload is not a list of two or more. */
function fitList(
  payload: unknown,
  page: Page | undefined,
  build: (pl: unknown, pg: Page | undefined, pretty: boolean, cutNote?: string) => CallToolResult
): CallToolResult | null {
  const items = (payload as { items?: unknown })?.items;
  if (!Array.isArray(items) || items.length < 2) return null;
  const n = items.length;
  const withK = (k: number) => {
    const pl = { ...(payload as object), items: items.slice(0, k), ...(typeof (payload as { size?: unknown }).size === "number" ? { size: k } : {}) };
    // A list with no paging (get_bill_votes, list_laws) says what it left out.
    const note = page ? undefined : `Showing ${k} of ${n} results, to keep the answer under ${BUDGET_WORDS}; the rest are left out.`;
    return build(pl, page ? { ...page, cut: n } : undefined, false, note);
  };
  let lo = 1;
  let hi = n - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (answerBytes(withK(mid)) <= ANSWER_BUDGET) lo = mid;
    else hi = mid - 1;
  }
  return withK(lo);
}

/** Every tool call. All its questions to the local corpus read one file (withCorpus, #231). A data answer over ANSWER_BUDGET is cut by capAnswer, the backstop (#76);
 * BetaNYC's shared tools (whats_changed, about_betanyc, about_data) page their own answers. */
export async function callTool(apiKey: ApiKey, name: string, args: unknown): Promise<CallToolResult> {
  // The note and the answer read one copy, and the note counts toward the answer's size limit.
  const r = await withCorpus(async () => {
    const out = await callToolUncapped(apiKey, name, args);
    const note = await earlierBillNote(name, args, out).catch(() => null); // never at the cost of the answer
    return note ? { ...out, content: [...out.content, { type: "text" as const, text: note }] } : out;
  });
  return betanyc.handles(name) ? r : capAnswer(name, r);
}

const ONE_BILL_TOOLS = new Set(["get_bill", "get_bill_votes", "get_bill_lobbying", "find_bill_discussion", "find_bill_video"]);

/**
 * Bill numbers start over with each Legislature. From January 1, 2027 a bill asked for with no
 * session_year is looked for in 2027, so S6995 of 2025 came back "not found", or with no video.
 * When the answer found nothing for the current session and the local copy has the number in the
 * session before, this says so and how to ask for it. The older bill is never answered with.
 * A possible match (machine_transcripts_possible) is not a find: it may be the older bill.
 */
async function earlierBillNote(name: string, args: unknown, out: CallToolResult): Promise<string | null> {
  if (!ONE_BILL_TOOLS.has(name)) return null;
  const { print_no, session_year, offset } = (args ?? {}) as { print_no?: unknown; session_year?: unknown; offset?: unknown };
  const printNo = PRINT_NO.safeParse(print_no);
  if (session_year !== undefined || offset || !printNo.success) return null;
  const text = out.content[0]?.type === "text" ? out.content[0].text : "";
  if (out.isError) {
    if (!text.startsWith(`Error: ${API} has nothing at that address (HTTP 404)`)) return null; // a refused request or a failed one: nothing was looked up
  } else {
    const b = JSON.parse(text) as {
      result?: string; url?: string; filings_total?: number;
      notes?: string[]; senate?: SenateSide; assembly?: AssemblySide; betanyc?: { incomplete?: string };
    } & Record<"events" | "machine_transcripts" | "assembly_captions" | "same_bill" | "calendar_only", unknown[] | undefined>;
    const found = name === "get_bill" ? b.result !== "not_found_in_local_corpus"
      : name === "get_bill_votes" || b.url || b.filings_total ||
        [b.events, b.machine_transcripts, b.assembly_captions, b.same_bill, b.calendar_only, b.senate?.floor, b.senate?.hearings, b.assembly?.floor].some((l) => l?.length);
    if (found) return null;
    // Only the finders' own notes report failures. A transcript may say "did not answer" too (#292).
    const notes = [...(b.notes ?? []), ...(b.senate?.notes ?? []), b.betanyc?.incomplete ?? ""];
    if (notes.some((note) => /did not (?:answer|return)|stopped answering/.test(note))) return null;
  }
  const now = currentSessionYear();
  if (await localGetBill(now, printNo.data)) return null;
  const before = (await localGetBill(now - 2, printNo.data)) as { title?: string } | null;
  if (!before) return null;
  return `No session_year was given, so this asked the current session, ${now}. Bill numbers start over every two years, and ` +
    `the ${now - 2}-${now - 1} session has a bill with this number${before.title ? ` ("${before.title}")` : ""}. ` +
    `If that is the one meant, call this tool again with session_year ${now - 2}.`;
}

async function callToolUncapped(
  apiKey: ApiKey,
  name: string,
  args: unknown
): Promise<CallToolResult> {
  // whats_changed, about_betanyc and about_data (BetaNYC standard tools): they read this repo's
  // WHATS-CHANGED.md and DATA-SOURCES.json and answer about the server, not from Open
  // Legislation data, so they need no API key and carry no data disclaimer. callAsync, because
  // about_data's corpus freshness hook reads the corpus asynchronously.
  // about_data's "How current" for the local copy is rewritten per data type (corpusDates.ts).
  if (betanyc.handles(name)) {
    const r = await betanyc.callAsync(name, args);
    return name === "about_data" ? (withBuildOnlyWording(await withAssemblyProgress(await withTypeDates(r as never))) as CallToolResult) : (r as CallToolResult);
  }

  /**
   * Wrap a local corpus result into a tool response, or return null to fall
   * through to the live API. Served results carry a
   * `source: "local corpus (synced <date>)"` note.
   *
   * Declared inside `callTool` purely so it closes over `apiKey` — the keyless
   * branch needs it, and threading a parameter through all 18 call sites would
   * be a far larger diff than moving one function.
   *
   * Empty local results normally fall through to live data. Keyless there is no
   * live data to fall through to, so they get an explicit not-found-in-corpus
   * response instead of a bare empty payload (issue #13).
   */
  async function localResponse(local: unknown, type: CorpusType, page?: Page, order?: string, emptyHint?: string | null, asked: Did[] = []): Promise<CallToolResult | null> {
    if (local == null || isEmptyLocalResult(local)) {
      if (apiKey) return null;
      const date = await corpusDateFor(type);
      const nf = await notInLocalCorpus(date);
      return answer(emptyHint ? { ...nf, message: `${nf.message} ${emptyHint}` } : nf, date);
    }
    const date = await corpusDateFor(type);
    // #102: party from the State's district layer, only where its district and name match.
    if (type === "members") local = await withLayerParty(local);
    const annotated = await annotateLocalResult(local as object, !apiKey, date);
    const also: Did[] = type === "members" ? ["asOf", ...(name === "get_member" ? [] : ["fields" as const])] : asked;
    return answer(annotated, date, page, order, undefined, undefined, also);
  }

  /**
   * A list summary from the local copy (#72, #73): with an API key it counts as missing, so the
   * answer comes live; with none it is answered, and says it is a summary, what it leaves out and
   * how to get the whole record. A full row, or none, is returned as it is.
   */
  function unlessSummary<T>(local: T | null, kind: DetailKind, session: number): T | null {
    if (!local || !isSummaryRecord(local)) return local;
    return apiKey ? null : (withSummaryNote(local as object, kind, session) as T);
  }

  /** get_agenda and get_calendar: the record narrowed as asked (pickRecord), then fitted to one
   * answer (fitRecord): whole, else slim, else each list cut with the call for the rest. */
  async function recordAnswer(record: unknown, pick: RecordPick, render: (p: unknown) => Promise<CallToolResult | null>): Promise<CallToolResult | null> {
    const picked = pickRecord(record, pick);
    if ("error" in picked) return toolError(`${name}: ${picked.error}`, { secrets: [apiKey] });
    return fitRecord(picked.record, pick.kind, pick.offset, render, pick.id);
  }

  try {
    switch (name) {
      // ── Bills ───────────────────────────────────────────────────────────────
      case "search_bills": {
        const { term, session_year, limit, offset } = parseArgs(name, {
          term: z.string(),
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 25, 100);
        const local = await localSearchBills(term, session_year, page.limit, page.offset);
        const localResp = await localResponse(billRows(local), "bills", page, LOCAL_SEARCH_ORDER);
        if (localResp) return localResp;
        // A hyphenated word goes to the Senate's search as a phrase, not as a word and a NOT (#77).
        const sent = quoteHyphenated(term);
        const results = await searchBills(apiKey, sent, session_year, page.limit, page.offset);
        // Unquoted words match any of them, so the answer suggests the phrase (#50).
        return answer(billRows(withSearchNotes(results, sent === term ? null : liveSearchNote(sent), quoteHint(term))), "live", page);
      }

      case "get_bill": {
        const { print_no, session_year, full_text, text_offset, memo_offset } = parseArgs(name, {
          print_no: PRINT_NO,
          session_year: YEAR.optional(),
          full_text: z.boolean().optional(),
          text_offset: TEXT_OFFSET,
          memo_offset: TEXT_OFFSET,
        }, args);
        if (text_offset !== undefined && !full_text) {
          return toolError("get_bill: text_offset pages through a bill's text, so it needs full_text: true. Call get_bill again with full_text true and text_offset.");
        }
        if (memo_offset !== undefined && full_text) {
          return toolError("get_bill: memo_offset reads the sponsor's memo and full_text the bill's text, one per call. Call get_bill again with only one of them.");
        }
        const year = session_year ?? currentSessionYear();
        // #53, #76: the record without text by default; with full_text, the text one part at a time.
        // A list summary goes live with a key, or says it is a summary without one (#73).
        let local = unlessSummary(await localGetBill(year, print_no), "bill", sessionOf(year));
        // Asked for its text, a bill the copy saved without text (fetch-data.js --detail --no-text)
        // goes live with a key; with none, the answer says the copy has no text.
        if (full_text && local && billTextOmitted(local)) {
          local = apiKey ? null : { ...local, betanyc: { ...((local as { betanyc?: object }).betanyc ?? {}), text_note: BILL_TEXT_OMITTED_NOTE } };
        }
        if (local) local = withBillUrl(local, year); // a live bill has its link already (getBill)
        // An Assembly bill's memo and votes are not in the API: the answer says so (#80, #84), or,
        // when the corpus has read the bill's nyassembly.gov page, gives the memo from there
        // (#96) and points to get_bill_votes for the Assembly's votes (#95). The notes are read
        // from the whole record, before billRecord leaves fields out. With full_text (the bill's
        // text, in parts) the memo is left out, and a note says where it is. A record too big for
        // one answer is shrunk by fitBill, never cut (#152); memo_offset reads a long memo on.
        const asm = await localAssemblyBill(year, print_no);
        const fit = async (bill: Parameters<typeof withAssemblyNotes>[0], render: (p: unknown) => Promise<CallToolResult | null>) => {
          const noted0 = withAssemblyNotes(bill, print_no, year, asm, full_text);
          // Where to go for what was said: assistants otherwise search transcripts one by one and miss the
          // days another of the bill's numbers was read (4.2.0 test).
          const noted = noted0 && billNumber(print_no)
            ? { ...noted0, betanyc: { ...((noted0 as { betanyc?: object }).betanyc ?? {}), ...(await substitutedNote(bill, year)), where_it_came_up: BILL_CAME_UP_NOTE } } : noted0;
          if (full_text) return fitText((size) => render(billRecord(noted, { fullText: true, textOffset: text_offset, size })));
          if (memo_offset !== undefined) return fitText((size) => render(memoView(noted, asm, print_no, memo_offset, size)));
          return fitBill(billRecord(noted), asm, print_no, render);
        };
        const localResp = local ? await fit(local, (p) => localResponse(p, "bills")) : await localResponse(null, "bills");
        if (localResp) return localResp;
        const result = await getBill(apiKey, year, print_no, full_text === true);
        return (await fit(result, (p) => answer(p, "live")))!;
      }

      case "list_bills": {
        const { session_year, committee, chamber, limit, offset } = parseArgs(name, {
          session_year: YEAR.optional(),
          committee: ID("a committee name, such as Codes").optional(),
          chamber: CHAMBER.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 25, 500);
        const year = session_year ?? currentSessionYear();
        const hint = tryAnotherYear(year, session_year !== undefined, "session");
        if (committee !== undefined || chamber !== undefined) {
          if (committee === undefined || chamber === undefined) {
            return toolError("list_bills: committee and chamber go together: the committee's name, such as Codes, and its house, senate or assembly. Both houses have a Codes committee.");
          }
          return await committeeBills(apiKey, year, chamber, committee, page, session_year === undefined ? hint : null);
        }
        const local = await localListBills(year, page.limit, page.offset);
        const localResp = await localResponse(billRows(local), "bills", page, localOrderLine("newest published first"), hint);
        if (localResp) return localResp;
        const results = await listBills(apiKey, year, page.limit, page.offset);
        return answer(billRows(results), "live", page, undefined, hint);
      }

      case "get_bill_votes": {
        const { print_no, session_year } = parseArgs(name, { print_no: PRINT_NO, session_year: YEAR.optional() }, args);
        // Votes always fetched live — they change frequently. They come from
        // the bill response; there is no separate votes endpoint (issue #20).
        const year = session_year ?? currentSessionYear();
        // With no API key the Senate's votes cannot be asked for, but the Assembly's votes the
        // corpus holds can still be given, with the Senate side said to be missing.
        if (!apiKey) {
          const stored = await localAssemblyBill(year, print_no);
          if (stored && stored.votes.length > 0) {
            const votes = withAssemblyVotes({ items: [], size: 0 }, stored);
            return answer({ ...votes, url: withBillUrl({ basePrintNo: billNumber(print_no)?.base ?? print_no }, sessionOf(year)).url, betanyc: { ...((votes as { betanyc?: object }).betanyc ?? {}), senate_votes: SENATE_VOTES_NEED_KEY } },
              await corpusDateFor("bills"));
          }
          // The answer below is that this tool needs a key; for an Assembly bill it also says where
          // the Assembly's votes stand and links them (#151).
          if (isAssemblyBill(null, print_no)) {
            const failed = errorResult(name, new MissingApiKeyError(), apiKey);
            const url = nyassemblyBillUrl(print_no, year, "votes");
            const said = stored?.read ? assemblyVotesNote(null, null, print_no, year, stored.read) : `${ASSEMBLY_NOT_READ} The Assembly's votes are at ${url}`;
            return url ? { ...failed, content: [{ type: "text", text: `${(failed.content[0] as { text: string }).text}\n\n${said}` }] } : failed;
          }
        }
        const bill = await getBillForVotes(apiKey, year, print_no);
        // #76: each Senate member by who they are. Then the Assembly's votes, which the API lacks,
        // from the bill's nyassembly.gov page as the corpus stored it (#95), each labeled with
        // its source and read date. Never read from nyassembly.gov here.
        const asm = await localAssemblyBill(year, print_no);
        const votes = withAssemblyVotes(slimVoteMembers(votesOf(bill)), asm);
        // For a bill that has been in the Assembly with no Assembly votes here, the answer says so
        // and links them, so an empty list is not read as "no votes" (#80); when BetaNYC read the
        // page and it showed none, it says that, with the date. Off when Assembly votes are here.
        const votesNote = assemblyVotesNote(bill, votes, print_no, year, asm?.read);
        const note = votesNote && !asm?.read ? `${ASSEMBLY_NOT_READ} ${votesNote}` : votesNote;
        const linked = { ...votes, url: withBillUrl(bill, year).url };
        return answer(note ? { ...linked, betanyc: { ...((votes as { betanyc?: object }).betanyc ?? {}), note } } : linked, "live",
          undefined, undefined, undefined, undefined, bill.votes || votes.items.length ? [] : ["emptyVotes"]);
      }

      case "get_bill_updates": {
        const { from, to, limit, offset } = parseArgs(name, {
          from: FROM,
          to: TO,
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 500);
        // Updates always fetched live by design. Same route as get_updates
        // with content_type "bills" (issue #19 merged the duplicate).
        const results = await getUpdates(apiKey, from, to, undefined, "bills", page.limit, page.offset);
        return answer(results, "live", page);
      }

      // ── Lobbying (local copy of COELIG open data only; #101) ───────────────
      case "get_bill_lobbying": {
        const { print_no, session_year, limit, offset } = parseArgs(name, {
          print_no: PRINT_NO,
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 20, 50);
        return await billLobbying(print_no, sessionOf(session_year ?? currentSessionYear()), page.limit, page.offset, page.lowered === true);
      }

      // ── The Governor and State holidays (local copy only; #301) ─────────────
      case "find_executive_orders": {
        const { limit, offset, ...q } = parseArgs(name, {
          term: z.string().optional(), number: ID("an order's number, such as 62 or 65.3").optional(), governor: ID("a governor's name").optional(),
          from: DAY.optional(), to: DAY.optional(), limit: LIMIT, offset: OFFSET, text_offset: TEXT_OFFSET,
        }, args);
        return await executiveOrders(q, pageOf(limit, offset, 20, 50));
      }
      case "search_state_news": {
        const { limit, offset, ...q } = parseArgs(name, {
          term: z.string().optional(), source: z.enum(["governor", "assembly", "senate"]).optional(), from: DAY.optional(), to: DAY.optional(), type: ID("a type, such as Press Release").optional(),
          language: ID("a language code, such as en").optional(), url: ID("a url from a result").optional(), limit: LIMIT, offset: OFFSET, text_offset: TEXT_OFFSET,
        }, args);
        return await stateNews(q, pageOf(limit, offset, 20, 50));
      }
      case "get_state_holidays": {
        const { year, date } = parseArgs(name, { year: YEAR.optional(), date: DAY.optional() }, args);
        return await stateHolidays(year, date, nyCalendarYear());
      }

      // ── Laws ────────────────────────────────────────────────────────────────
      case "list_laws": {
        // Takes no parameters, but still parsed: an unknown key must be
        // rejected rather than ignored (issue #11).
        parseArgs(name, {}, args);
        const local = await localListLaws();
        const localResp = await localResponse(local ? { items: local, size: local.length } : null, "laws");
        if (localResp) return localResp;
        const results = await listLaws(apiKey);
        return answer(results, "live");
      }

      case "get_law_tree": {
        const { law_id, location_id, depth } = parseArgs(name, {
          law_id: ID("a law ID, such as EDN"),
          location_id: ID("a location ID from get_law_tree, such as A125").optional(),
          depth: DEPTH,
        }, args);
        // #76: a whole law's tree is up to 1.2 MB, so the answer shows as many levels as fit
        // (or `depth`), from the top or from `location_id`, with slim nodes when the full ones
        // do not fit.
        const treeAnswer = (tree: unknown, respond: (view: unknown) => Promise<CallToolResult>) => {
          const probe = lawTreeView(tree, { locationId: location_id, depth: 0 }) as { betanyc?: { depth_total?: number } } | null;
          if (probe === null) return null;
          const full = probe.betanyc?.depth_total ?? 1;
          return fitDepth(full, (d, slim) => respond(lawTreeView(tree, { locationId: location_id, depth: d, slim })), depth);
        };
        const asked: Did[] = location_id === undefined ? [] : ["asked"];
        const local = await localGetLawTree(law_id);
        if (local) {
          const localTree = treeAnswer(local, (v) => localResponse(v, "laws", undefined, undefined, undefined, asked) as Promise<CallToolResult>);
          if (localTree) return localTree;
          // A location the local copy lacks may be newer than the copy: asked live, with a key.
          if (!apiKey) {
            return toolError(`${law_id} has no document with location_id '${location_id}' in the local copy. Call get_law_tree without location_id to see its top levels and their location IDs.`);
          }
        } else {
          const localResp = await localResponse(local, "laws");
          if (localResp) return localResp;
        }
        const result = await getLawTree(apiKey, law_id.toUpperCase());
        const liveTree = treeAnswer(result, (v) => answer(v, "live", undefined, undefined, undefined, undefined, asked));
        return liveTree ?? toolError(`${law_id} has no document with location_id '${location_id}'. Call get_law_tree without location_id to see its top levels and their location IDs.`);
      }

      case "get_law_section": {
        const { law_id, location_id, text_offset } = parseArgs(name, { law_id: ID("a law ID, such as EDN"), location_id: ID("a location ID from get_law_tree, such as 6233"), text_offset: TEXT_OFFSET }, args);
        // #76: a section's text is up to about 534,000 characters (PBH 2807-C), so it comes in parts.
        const part = (doc: unknown, size: number) => withLawTextNote(withTextPage(doc, "text", text_offset ?? 0, size, "get_law_section with text_offset"));
        const local = await localGetLawSection(law_id, location_id);
        const localResp = await fitText((size) => localResponse(local && part(withNysenateUrl(local), size), "laws"));
        if (localResp) return localResp;
        const result = await getLawSection(apiKey, law_id.toUpperCase(), location_id);
        return (await fitText((size) => answer(part(result, size), "live")))!;
      }

      // ── Members ─────────────────────────────────────────────────────────────
      case "list_members": {
        const { chamber, session_year, district, limit, offset } = parseArgs(name, {
          chamber: z.enum(["senate", "assembly"]),
          session_year: YEAR.optional(),
          district: WHOLE.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 100, 200);
        const year = session_year ?? currentSessionYear();
        const hint = tryAnotherYear(year, session_year !== undefined, "session");
        if (district !== undefined) {
          // Who held one seat in one session (#82): every member, oldest first, with a note when
          // the seat changed hands mid-session.
          const local = await localDistrictMembers(year, chamber, district);
          const localResp = await localResponse(local, "members", undefined, undefined, hint);
          if (localResp) return localResp;
          const all = await listMembers(apiKey, year, chamber, 1000, 0);
          const held = districtAnswer(all.items ?? [], sessionOf(year), chamber, district);
          const shown = new Set(held.items.map((i) => i.memberId));
          return answer(held, "live", undefined, undefined, undefined, undefined, (n) => (n ? ["fields", ...readAsOf(all.items.filter((m) => shown.has(m.memberId)), sessionOf(year))] : []));
        }
        const local = await localListMembers(year, chamber, page.limit, page.offset);
        const localResp = await localResponse(local, "members", page, localOrderLine("by short name"), hint);
        if (localResp) return localResp;
        const results = await listMembers(apiKey, year, chamber, page.limit, page.offset);
        return answer(summarized(results, sessionOf(year)), "live", page, undefined, hint, undefined, (n) => (n ? ["fields", ...readAsOf(results.items?.slice(0, n), sessionOf(year))] : []));
      }

      case "get_member": {
        const { member_id, chamber, session_year } = parseArgs(name, {
          member_id: WHOLE,
          chamber: z.enum(["senate", "assembly"]),
          session_year: YEAR.optional(),
        }, args);
        const year = session_year ?? currentSessionYear();
        const local = await localGetMember(year, chamber, member_id);
        // Keyless and not in this session: say which sessions the copy has for the member (#82).
        const has = local ? null : await localMemberSessions(chamber, member_id);
        const memberHint = has?.length
          ? `The local copy has this member for session${has.length > 1 ? "s" : ""} ${has.join(", ")}: ask with session_year ${has[0]}.`
          : undefined;
        const localResp = await localResponse(local, "members", undefined, undefined, memberHint);
        if (localResp) return localResp;
        // chamber is passed so a live result from the other chamber is an
        // error, not a silent substitute (issue #17).
        const result = await getMember(apiKey, year, member_id, chamber);
        // The API gives the member's latest record; read it as of the session asked, or say which
        // session it is from (#82).
        return answer(forSession(result, sessionOf(year), currentSessionYear()), "live", undefined, undefined, undefined, undefined, readAsOf([result], sessionOf(year)));
      }

      case "get_member_bills": {
        const { member_id, chamber, session_year, role, vote, include_resolutions, limit, offset } = parseArgs(name, {
          member_id: WHOLE,
          chamber: CHAMBER,
          session_year: YEAR.optional(),
          role: z.enum(ROLES).optional(),
          vote: z.enum(VOTES).optional(),
          include_resolutions: z.boolean().optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        if (vote !== undefined && role !== undefined && role !== "voter") {
          return toolError("get_member_bills: vote goes with role 'voter', the bills this member voted on. Leave vote out for bills the member sponsored.");
        }
        if (role === "voter" || vote !== undefined) return await memberVotes(apiKey, member_id, chamber, session_year, vote, include_resolutions ?? false, pageOf(limit, offset, 10, VOTER_MAX));
        return await memberBills(apiKey, member_id, chamber, session_year, (role ?? "sponsor") as Role, include_resolutions ?? false, pageOf(limit, offset, 25, 100));
      }

      case "get_member_profile": {
        const { member_id, chamber, session_year } = parseArgs(name, { member_id: WHOLE, chamber: CHAMBER, session_year: YEAR.optional() }, args);
        return await memberProfile(apiKey, member_id, chamber, session_year);
      }

      case "search_remarks": {
        const { member_id, chamber, session_year, topic, kind, until, limit, offset } = parseArgs(name, {
          member_id: WHOLE,
          chamber: CHAMBER,
          session_year: YEAR.optional(),
          topic: z.string().trim().max(200, "must be at most 200 characters").optional(),
          kind: z.enum(["floor", "hearing"]).optional(),
          until: DATE.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        return await searchRemarks(apiKey, member_id, chamber, session_year, topic, kind, until, pageOf(limit, offset, 10, 25));
      }

      case "search_members": {
        const { term, chamber, session_year, limit, offset } = parseArgs(name, {
          term: z.string(),
          chamber: z.enum(["senate", "assembly"]).optional(),
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 25, 100);
        // Local corpus first: chamber and session filter in SQL, rows carry
        // fullName + chamber, and it works keyless (issue #17).
        // session_year defaults to the current session, as the schema says.
        // Unscoped, one legislator appears once per session served, which is
        // the near-duplicate list the disambiguation rule cannot work from.
        const year = session_year ?? currentSessionYear();
        // A search can be empty in a full session, so the hint is only for a year not given. It
        // points forward when a later session has the name (#82: Frank Jereis is filed under 2027).
        let hint = session_year === undefined ? tryAnotherYear(year, false, "session") : null;
        const local = await localSearchMembers(term, year, chamber, page.limit, page.offset);
        if (hint && isEmptyLocalResult(local)) {
          const later = await localLaterMatch(term, year, chamber);
          if (later) hint = laterSessionHint(year, later);
        }
        const localResp = await localResponse(local, "members", page, localOrderLine("newest session first, then by short name"), hint);
        if (localResp) return localResp;
        const results = await searchMembers(apiKey, term, year, chamber, page.limit, page.offset);
        const items = Array.isArray(results.items) ? results.items : [];
        if (hint && items.length === 0 && !hint.includes("ask with session_year")) {
          // One search across all sessions, only for an empty answer: is the name in a later one?
          const any = await searchMembers(apiKey, term, undefined, chamber, 1, 0);
          const newest = Math.max(0, ...(any.items ?? []).map((m: any) => Number(m?.sessionYear) || 0));
          if (newest > sessionOf(year)) hint = laterSessionHint(year, newest);
        }
        const current = currentSessionYear();
        return answer({ ...results, items: items.map((m) => forSession(m as any, sessionOf(year), current)) }, "live", page, undefined, hint, undefined, (n) => readAsOf(items.slice(0, n), sessionOf(year)));
      }

      // ── Committees ──────────────────────────────────────────────────────────
      case "list_committees": {
        const { chamber, session_year, limit, offset } = parseArgs(name, {
          chamber: z.enum(["senate", "assembly"]),
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 100, 200);
        // The Assembly from BetaNYC's copy of nyassembly.gov when it has that session (#98).
        if (chamber === "assembly") {
          const site = await siteCommitteeList(session_year, page);
          if (site) return site;
        }
        const year = session_year ?? currentSessionYear();
        // The Assembly is empty in every year (#60): its note, not a year hint.
        const hint = chamber === "senate" ? tryAnotherYear(year, session_year !== undefined, "session") : null;
        const local = await localListCommittees(year, chamber, page.limit, page.offset);
        const localResp = await localResponse(local, "committees", page, localOrderLine("by name"), hint);
        if (localResp) return localResp;
        const results = await listCommittees(apiKey, year, chamber, page.limit, page.offset);
        if (chamber === "assembly" && results.items?.length === 0) {
          return answer({ ...results, betanyc: { note: ASSEMBLY_COMMITTEES_NOTE } }, "live", page);
        }
        return answer(results, "live", page, undefined, hint);
      }

      case "get_committee": {
        const { committee_name, chamber, session_year } = parseArgs(name, {
          committee_name: ID("a committee name, such as Finance"),
          chamber: z.enum(["senate", "assembly"]),
          session_year: YEAR.optional(),
        }, args);
        if (chamber === "assembly") {
          const site = await siteCommittee(committee_name, session_year);
          if (site) return site;
        }
        const year = session_year ?? currentSessionYear();
        const local = unlessSummary(await localGetCommittee(year, chamber, committee_name), "committee", sessionOf(year));
        const hint = chamber === "senate" && session_year === undefined ? tryAnotherYear(year, false, "session") : null;
        const localResp = await localResponse(local, "committees", undefined, undefined, hint);
        if (localResp) return localResp;
        try {
          return answer(await getCommittee(apiKey, year, chamber, committee_name), "live");
        } catch (err) {
          // Not found in the Assembly says nothing about the Assembly: the API has none (#60).
          if (chamber === "assembly" && err instanceof UpstreamError && err.status === 404) {
            return toolError(`The Open Legislation API has no Assembly committee named '${committee_name}'. ${ASSEMBLY_COMMITTEES_NOTE}`, { secrets: [apiKey] });
          }
          // The Senate names its committees weeks into a new session.
          if (hint && err instanceof UpstreamError && err.status === 404) {
            return toolError(`The Open Legislation API has no Senate committee named '${committee_name}' in this session. ${hint}`, { secrets: [apiKey] });
          }
          throw err;
        }
      }

      case "get_committee_meetings": {
        const { committee_name, chamber, session_year, limit, offset } = parseArgs(name, {
          committee_name: ID("a committee name, such as Finance"),
          chamber: z.enum(["senate", "assembly"]),
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 25, 100);
        const year = session_year ?? currentSessionYear();
        // The Assembly from BetaNYC's archive of nyassembly.gov (#99): the API has no Assembly meetings.
        if (chamber === "assembly") {
          const site = await siteCommitteeMeetings(committee_name, year, page, session_year === undefined ? tryAnotherYear(year, false, "session") : null);
          if (site) return site;
        }
        // Senate meeting history is always fetched live — schedule changes frequently
        const results = await getCommitteeMeetings(
          apiKey,
          year,
          chamber,
          committee_name,
          page.limit,
          page.offset
        );
        // One committee can have no meetings in a full session: the hint only for a year not given.
        // Never for the Assembly, which has none in any year (#83); its note says why.
        const hint = chamber === "senate" && session_year === undefined ? tryAnotherYear(year, false, "session") : null;
        return answer(results, "live", page, undefined, hint, undefined, ["meetings"]);
      }

      // ── Schedule (nyassembly.gov copy, #99 #100) ────────────────────────────
      case "get_legislature_schedule": {
        const { date, days, limit, offset } = parseArgs(name, {
          date: DAY.optional(),
          days: whole(DAYS_RULE).min(1, DAYS_RULE).max(31, DAYS_RULE).optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        return await legislatureSchedule(date, days, pageOf(limit, offset, 50, 200));
      }

      // ── Calendars ───────────────────────────────────────────────────────────
      case "list_calendars": {
        const { year, limit, offset } = parseArgs(name, {
          year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 200);
        const calYear = year ?? nyCalendarYear();
        const hint = tryAnotherYear(calYear, year !== undefined, "year");
        const local = await localListCalendars(calYear, page.limit, page.offset);
        const localResp = await localResponse(local, "calendars", page, localOrderLine("highest calendar number first"), hint);
        if (localResp) return localResp;
        const results = await listCalendars(apiKey, calYear, page.limit, page.offset);
        return answer(results, "live", page, undefined, hint);
      }

      case "get_calendar": {
        const { year, calendar_no, section, offset } = parseArgs(name, {
          year: YEAR, calendar_no: WHOLE, section: ID("a section, such as THIRD_READING or active_list").optional(), offset: OFFSET,
        }, args);
        const pick: RecordPick = { kind: "calendar", section, offset: offset ?? 0, id: { year, calendar_no } };
        const local = unlessSummary(await localGetCalendar(year, calendar_no), "calendar", sessionOf(year));
        // A record too big for one answer is shown slim, then with each list cut to fit (bench 2026-12-23).
        const localResp = isEmptyLocalResult(local) || local == null
          ? await localResponse(local, "calendars")
          : await recordAnswer(local, pick, (p) => localResponse(p, "calendars"));
        if (localResp) return localResp;
        const result = await getCalendar(apiKey, year, calendar_no);
        return (await recordAnswer(result, pick, (p) => answer(p, "live")))!;
      }

      // ── Agendas ─────────────────────────────────────────────────────────────
      case "list_agendas": {
        const { year, limit, offset } = parseArgs(name, {
          year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 200);
        const agYear = year ?? nyCalendarYear();
        const hint = tryAnotherYear(agYear, year !== undefined, "year");
        const local = await localListAgendas(agYear, page.limit, page.offset);
        const localResp = await localResponse(local, "agendas", page, localOrderLine("highest agenda number first"), hint);
        if (localResp) return localResp;
        const results = await listAgendas(apiKey, agYear, page.limit, page.offset);
        return answer(results, "live", page, undefined, hint);
      }

      case "get_agenda": {
        const { year, agenda_no, committee, offset } = parseArgs(name, {
          year: YEAR, agenda_no: WHOLE, committee: ID("a committee name, such as Judiciary").optional(), offset: OFFSET,
        }, args);
        const pick: RecordPick = { kind: "agenda", committee, offset: offset ?? 0, id: { year, agenda_no } };
        const local = unlessSummary(await localGetAgenda(year, agenda_no), "agenda", sessionOf(year));
        const localResp = isEmptyLocalResult(local) || local == null
          ? await localResponse(local, "agendas")
          : await recordAnswer(local, pick, (p) => localResponse(p, "agendas"));
        if (localResp) return localResp;
        const result = await getAgenda(apiKey, year, agenda_no);
        return (await recordAnswer(result, pick, (p) => answer(p, "live")))!;
      }

      // ── Transcripts ─────────────────────────────────────────────────────────
      case "list_floor_transcripts": {
        const { year, chamber, limit, offset } = parseArgs(name, {
          year: YEAR.optional(),
          chamber: CHAMBER.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 200);
        const ftYear = year ?? nyCalendarYear();
        const hint = tryAnotherYear(ftYear, year !== undefined, "year");
        if (chamber === "assembly") return await listAssemblyTranscripts(ftYear, page, hint);
        const local = await localListFloorTranscripts(ftYear, page.limit, page.offset);
        const localResp = await localResponse(local, "floor_transcripts", page, localOrderLine("newest first"), hint);
        if (localResp) return localResp;
        const results = await listFloorTranscripts(apiKey, ftYear, page.limit, page.offset);
        return answer(results, "live", page, undefined, hint);
      }

      case "get_floor_transcript": {
        const { date_time, chamber, text_offset } = parseArgs(name, { date_time: ID("a date and time from list_floor_transcripts, such as 2025-06-12T13:38"), chamber: CHAMBER.optional(), text_offset: TEXT_OFFSET }, args);
        if (chamber === "assembly") return await getAssemblyTranscript(date_time, text_offset ?? 0);
        // #76: a day's transcript is up to about 900,000 characters, so it comes in parts.
        const part = (t: unknown, size: number) => withTextPage(t, "text", text_offset ?? 0, size, "get_floor_transcript with text_offset");
        // Returns null from local if text wasn't fetched (--include-transcript-text not used)
        const local = await localGetFloorTranscript(date_time);
        const localResp = await fitText((size) => localResponse(local && part(local, size), "floor_transcripts"));
        if (localResp) return localResp;
        const result = await getFloorTranscript(apiKey, date_time);
        return (await fitText((size) => answer(part(result, size), "live")))!;
      }

      case "list_hearing_transcripts": {
        const { year, limit, offset } = parseArgs(name, {
          year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 200);
        const htYear = year ?? nyCalendarYear();
        const hint = tryAnotherYear(htYear, year !== undefined, "year");
        const local = await localListHearingTranscripts(htYear, page.limit, page.offset);
        const localResp = await localResponse(local, "hearing_transcripts", page, localOrderLine("newest first"), hint);
        if (localResp) return localResp;
        const results = await listHearingTranscripts(apiKey, htYear, page.limit, page.offset);
        return answer(results, "live", page, undefined, hint);
      }

      case "get_hearing_transcript": {
        const { filename, text_offset } = parseArgs(name, { filename: ID("a filename or id from list_hearing_transcripts"), text_offset: TEXT_OFFSET }, args);
        // #76: a hearing transcript is long too, so it comes in parts.
        const part = (t: unknown, size: number) => withTextPage(t, "text", text_offset ?? 0, size, "get_hearing_transcript with text_offset");
        // Returns null from local if text wasn't fetched (--include-transcript-text not used)
        const local = await localGetHearingTranscript(filename);
        const localResp = await fitText((size) => localResponse(local && part(local, size), "hearing_transcripts"));
        if (localResp) return localResp;
        const result = await getHearingTranscript(apiKey, filename);
        return (await fitText((size) => answer(part(result, size), "live")))!;
      }

      case "find_bill_discussion": {
        const { print_no, session_year } = parseArgs(name, { print_no: PRINT_NO, session_year: YEAR.optional() }, args);
        if (!billNumber(print_no)) {
          return toolError(`find_bill_discussion: '${print_no}' is not a Senate (S) or Assembly (A) bill print number. Give one such as S6953 or A11560.`);
        }
        return await findBillDiscussion(apiKey, print_no, session_year ?? currentSessionYear());
      }

      // ── Video finder (#123) ─────────────────────────────────────────────────
      case "find_bill_video": {
        const { print_no, session_year, offset } = parseArgs(name, { print_no: PRINT_NO, session_year: YEAR.optional(), offset: OFFSET }, args);
        if (!billNumber(print_no)) {
          return toolError(`find_bill_video: '${print_no}' is not a Senate (S) or Assembly (A) bill print number. Give one such as S6953 or A11560.`);
        }
        const r = await findBillVideo(apiKey, print_no, session_year ?? currentSessionYear());
        const b = billNumber(print_no)!;
        const twins = r.twins.map((t) => billNumber(t)!);
        const m = r.machine;
        const captions = (await captionMentions([b, ...twins], r.session)) ?? undefined;
        // A bill with more events than one answer holds is given in parts, each naming the offset
        // of the next, so no event is out of reach (S6995 had 23 events and showed 22).
        const from = offset ?? 0;
        const total = r.events.length;
        const part = (n: number) => {
          const last = Math.min(from + n, total);
          const paged = from >= total && from > 0
            ? [`No events at offset ${from}: there ${total === 1 ? "is 1" : `are ${total}`} in all.`]
            : from > 0 || last < total
              ? [`Showing events ${from + 1}–${last} of ${total}, oldest first.${last < total ? ` For the next ones, call find_bill_video again with offset ${last}.` : ""}`]
              : [];
          return videoAnswer({ printNo: r.printNo, session: r.session, ...(r.url ? { url: r.url } : {}), ...(r.twins.length ? { same_bill: r.twins } : {}), events: r.events.slice(from, last), ...(r.calendar_only.length ? { calendar_only: r.calendar_only } : {}), notes: [...paged, ...r.notes] }, r.sources, m?.items ?? [], m?.more ?? 0,
            { kind: "bill", possible: m?.possible ?? [], possibleMore: m?.possibleMore ?? 0, captions });
        };
        // Later events have a next page and recordings do not, so events give way first: a part fits
        // when it also lists every recording, unless even one event leaves no room for them all.
        const allRecordings = (a: CallToolResult) => ((JSON.parse(answerJson(a)) as { machine_transcripts?: unknown[] }).machine_transcripts?.length ?? 0) >= (m?.items.length ?? 0);
        const inBudget = (a: CallToolResult) => answerBytes(a) <= ANSWER_BUDGET;
        const whole = await part(Math.max(0, total - from));
        if (total - from <= 1 || (inBudget(whole) && allRecordings(whole))) return whole;
        const one = await part(1);
        const keepAll = inBudget(one) && allRecordings(one);
        if (!keepAll && inBudget(whole)) return whole;
        const fits = (a: CallToolResult) => inBudget(a) && (!keepAll || allRecordings(a));
        let lo = 1;
        let hi = total - from - 1;
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (fits(await part(mid))) lo = mid;
          else hi = mid - 1;
        }
        return await part(lo);
      }

      case "find_video_by_date": {
        const { date, chamber, kind } = parseArgs(name, {
          date: DATE,
          chamber: CHAMBER.optional(),
          kind: z.enum(["floor_session", "committee_meeting", "public_hearing"]).optional(),
        }, args);
        const r = await findVideoByDate(apiKey, date, chamber, kind);
        const machine = (await machineTranscriptsOn(r.date, chamber, kind)) ?? [];
        const captions = (await assemblyVideosOn(r.date, chamber, kind)) ?? undefined;
        return await videoAnswer({ date: r.date, inSession: r.inSession, events: r.events, notes: r.notes }, r.sources, machine, 0, { kind: "date", captions });
      }

      // ── Updates ─────────────────────────────────────────────────────────────
      case "get_updates": {
        const { from, to, type, content_type, limit, offset } = parseArgs(name, {
          from: FROM,
          to: TO,
          type: z.enum(["processed", "published"]).optional(),
          content_type: z.enum(["bills", "agendas", "calendars", "laws"]).optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 50, 500);
        const results = await getUpdates(
          apiKey,
          from,
          to,
          type,
          content_type,
          page.limit,
          page.offset
        );
        return answer(results, "live", page);
      }

      // ── Search ──────────────────────────────────────────────────────────────
      case "search": {
        const { term, type, session_year, limit, offset } = parseArgs(name, {
          term: z.string(),
          type: z.string().optional(),
          session_year: YEAR.optional(),
          limit: LIMIT,
          offset: OFFSET,
        }, args);
        const page = pageOf(limit, offset, 25, 100);
        const results = await search(
          apiKey,
          term,
          type,
          session_year,
          page.limit,
          page.offset
        );
        return answer(withSearchNotes(results, quoteHint(term), type === "laws" ? lawSearchNote(term, results.total ?? results.items.length) : null), "live", page);
      }

      // ── Districts (#102) ────────────────────────────────────────────────────
      case "find_district": {
        const { lat, lon } = parseArgs(name, { lat: LAT, lon: LON }, args);
        return await findDistrict(lat, lon);
      }

      default:
        return toolError(`Unknown tool: ${name}. Call tools/list to see the tools this server has.`);
    }
  } catch (err) {
    // The key goes in the request URL (the API takes it only as the `key` query parameter), so
    // it is redacted from everything an error passes on (#37).
    return errorResult(name, err, apiKey);
  }
}

// ─── Assembly floor transcripts (#97) and find_bill_discussion (#103) ─────────

/** The local copy's date for an Assembly answer: the newest read time shown. */
function assemblyFrom(readAt: string | null): CorpusDate {
  return { type: "floor_transcripts", asOf: readAt, how: readAt ? "downloaded" : null, words: "Assembly floor transcripts", note: null, refresh: "run scripts/fetch-assembly-transcripts.js" };
}

/** Order line for an Assembly list: BetaNYC's, as the Assembly publishes no list of them. */
const ASSEMBLY_ORDER = "Order: newest first, BetaNYC's order (the Assembly publishes no list of its floor transcripts).";

/** list_floor_transcripts with chamber "assembly": the files the local copy has read for a year. */
export async function listAssemblyTranscripts(year: number, page: Page, hint: string): Promise<CallToolResult> {
  const status = await localAssemblyTranscriptStatus();
  if (!status || status.files === 0) {
    return answer({ items: [], size: 0, message: NO_ASSEMBLY_COPY }, assemblyFrom(null), undefined, undefined, null, assemblySourceLines(null));
  }
  const rows = (await localListAssemblyTranscripts(year, page.limit, page.offset)) ?? { items: [], size: 0 };
  const newest = rows.items.reduce<string | null>((a, r) => (r.readAt && (!a || r.readAt > a) ? r.readAt : a), null);
  const payload = {
    ...rows,
    betanyc: {
      note: "Each row is one day's Assembly floor transcript: date (from the file name), headerDate (the date printed " +
        "inside, which can be wrong), links to the html and PDF, and bills (how many bill anchors it has). " +
        "get_floor_transcript with chamber assembly and the date gives its bills and text.",
    },
  };
  return answer(payload, assemblyFrom(newest ?? status.lastRead), page, ASSEMBLY_ORDER, `${hint} The local copy has ${status.files} Assembly transcripts in all.`, assemblySourceLines(newest ?? status.lastRead));
}

/** get_floor_transcript with chamber "assembly": one day's file, its bills and its text in parts. */
export async function getAssemblyTranscript(dateTime: string, textOffset: number): Promise<CallToolResult> {
  const key = assemblyTranscriptKey(dateTime);
  if (!key) {
    return toolError(`get_floor_transcript: for the Assembly, date_time is a date such as 2026-06-04 (or the file name, such as 6-4-26), not '${dateTime}'.`);
  }
  const status = await localAssemblyTranscriptStatus();
  if (!status || status.files === 0) {
    return answer({ message: NO_ASSEMBLY_COPY }, assemblyFrom(null), undefined, undefined, null, assemblySourceLines(null));
  }
  const t = await localGetAssemblyTranscript(key);
  if (!t) {
    return toolError(`The local copy has no Assembly floor transcript for ${key}. list_floor_transcripts with chamber assembly lists the ones it has (${status.files} in all). Not in the copy does not mean there was no session that day.`);
  }
  const { text, anchors, ...meta } = t;
  const bills = anchors.map((a) => ({ printNo: a.printNo, anchor: a.anchor, link: `${t.htmlUrl}#${a.anchor}` }));
  const render = (size: number) => {
    const base = { ...meta, bills };
    if (text === null) {
      return answer({ ...base, text: null, betanyc: { note: `This copy was built without transcript text. Read it at ${t.htmlUrl} (or the PDF).` } },
        assemblyFrom(t.readAt), undefined, undefined, null, assemblySourceLines(t.readAt));
    }
    const { text: part, page } = textPage(text, textOffset, size, "get_floor_transcript with chamber assembly and text_offset");
    return answer({ ...base, text: part, betanyc: { text_page: page } }, assemblyFrom(t.readAt), undefined, undefined, null, assemblySourceLines(t.readAt));
  };
  return (await fitText(render))!;
}

/** A bill replaced by the other house's print stops there: A6453B reads "Assembly Floor Calendar" for good,
 * while S6953B, the same bill, was signed. Says which bill went on, and its status when the copy has it. */
async function substitutedNote(bill: unknown, year: number): Promise<{ substituted?: string }> {
  const rec = (bill ?? {}) as { basePrintNo?: string; substitutedBy?: { basePrintNo?: string; session?: number } | null; status?: { statusDesc?: string } | null; actions?: { items?: Array<{ text?: string; sequenceNo?: number }> } };
  const by = rec.substitutedBy?.basePrintNo;
  if (!by || by === rec.basePrintNo) return {};
  const other = (await localGetBill(rec.substitutedBy?.session ?? year, by)) as { status?: { statusDesc?: string; actionDate?: string } } | null;
  const { statusDesc, actionDate } = other?.status ?? {};
  // A substitution can be undone: A659 was substituted by S450 in 2025, came back in 2026 and was vetoed itself.
  // So the note is only for a bill whose own history ends at the substitution.
  const last = [...(rec.actions?.items ?? [])].sort((a, b) => (a.sequenceNo ?? 0) - (b.sequenceNo ?? 0)).at(-1);
  if (/signed|vetoed|adopted|governor/i.test(rec.status?.statusDesc ?? "") || (last && !/^SUBSTITUTED BY\b/i.test(last.text ?? ""))) return {};
  return {
    substituted: `${by} took this bill's place, so the status here stops at the substitution and is not the bill's outcome. ` +
      (statusDesc ? `${by}: ${statusDesc}${actionDate ? `, ${actionDate}` : ""}, in this server's copy; get_bill ${by} for its record.` : `Call get_bill for ${by} to see what became of it.`),
  };
}

/** In every bill's answer: the tools that find it in transcripts and video by all its numbers. */
const BILL_CAME_UP_NOTE = "find_bill_discussion gives what was said about this bill, and find_bill_video its video, on every day it came up in either house under any of its numbers.";

/** find_bill_discussion: the Senate's transcripts that mention a bill and the Assembly's floor
 * transcripts that take it up, as passages and links, cut until the answer fits (#76). */
export async function findBillDiscussion(apiKey: ApiKey, printNo: string, session: number): Promise<CallToolResult> {
  // Every number the bill goes by (#180): the Senate debated A11560 for S10642.
  const family = await billFamily(apiKey, printNo, session);
  const asked = printNo.replace(/\s+/g, "").toUpperCase();
  const others = family.slice(1).map((m) => m.base);
  const url = familyUrl(family, session);
  const failures = recordFailures(family);
  const all: Named[] = await Promise.all(family.map((m) => m.base).map(async (p) => ({ printNo: p, found: await findSenate(apiKey, p, session) })));
  const from = all.flatMap(({ found: f }) => [f.floor.from, f.hearings.from]);
  // The bill's other numbers are evidence too: where they were read is said with the rest.
  const senateLive = from.some(usedLive) || (others.length > 0 && family.some((m) => m.how === "live"));
  const senateLocal = from.some(usedLocal) || (others.length > 0 && family.some((m) => m.how.startsWith("local")));
  const render = async (lim: Limits) => {
    const senate = senateSides(all, lim);
    const assembly = await assemblySides(all.map((n) => n.printNo), session, lim);
    const payload = {
      printNo: asked,
      session: sessionOf(session),
      ...(url ? { url } : {}),
      ...(others.length ? { same_bill: others } : {}),
      senate,
      assembly,
      betanyc: { video: VIDEO_LINKS_NOTE, ...(others.length ? { same_bill: sameBillNote(asked, others) } : twinsUnknown(family) ? { same_bill: TWINS_UNKNOWN_NOTE } : {}), ...(failures.length ? { incomplete: failures.join(" ") } : {}) },
    };
    // Said of the source the passages shown came from, not of both: a hit from the copy has its text.
    const idOf = (r: Record<string, unknown>) => String(r.dateTime ?? r.filename ?? r.id);
    const inCopy = new Set(all.flatMap(({ found: f }) => [...f.floor.hits, ...f.hearings.hits]).filter((h) => h.text !== undefined).map((h) => idOf(h.record)));
    const picked = (live: boolean): Did[] => ([...senate.floor, ...senate.hearings].some((h) => h.passages.length && inCopy.has(idOf(h)) !== live) ? ["passages"] : []);
    const lines: string[] = [];
    if (senateLive) {
      lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "live", changedByBetanyc: liveChanges(null, picked(true)) }).text);
    }
    if (senateLocal) {
      const d = await corpusDateFor(all.some(({ found }) => usedLocal(found.floor.from)) ? "floor_transcripts" : all.some(({ found }) => usedLocal(found.hearings.from)) ? "hearing_transcripts" : "bills");
      lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "snapshot", asOf: d.asOf, changedByBetanyc: localChanges(null, picked(false)) }).text);
      if (d.note) lines.push(d.note);
    }
    if (assembly.floor.length || assembly.read_at) lines.push(...assemblySourceLines(assembly.read_at ?? null));
    if (senateLive || senateLocal) lines.push(CAVEAT);
    return answer(payload, senateLive ? "live" : assemblyFrom(null), undefined, undefined, null, lines);
  };
  // The most that fits: fewer transcripts, then fewer and shorter passages.
  const steps: Limits[] = [
    DEFAULT_LIMITS,
    { transcripts: 6, passages: 2, chars: 400 },
    { transcripts: 4, passages: 2, chars: 300 },
    { transcripts: 3, passages: 1, chars: 250 },
  ];
  let r = await render(steps[0]);
  for (const lim of steps.slice(1)) {
    if (answerBytes(r) <= ANSWER_BUDGET) break;
    r = await render(lim);
  }
  return r;
}

/** get_member_bills (#124): the member checked, then one page of their bills, local copy first
 * for prime sponsors, live for co- and multi-sponsors. */
async function memberBills(apiKey: ApiKey, memberId: number, chamber: "senate" | "assembly", sessionYear: number | undefined, role: Role, resolutions: boolean, page: Page): Promise<CallToolResult> {
  const year = sessionOf(sessionYear ?? currentSessionYear());
  const m = await findMember(apiKey, year, chamber, memberId, "get_member_bills");
  if (!m.ok) return toolError(m.message);
  const member = memberHead(m.record, year);
  const notes: string[] = [];
  if (member.incumbent === false) notes.push("This member is no longer serving; their bills from this session are still listed.");
  if (role === "multisponsor") notes.push(MULTISPONSOR_NOTE);
  if (!resolutions) notes.push("Resolutions are left out; pass include_resolutions true to list them.");
  const hint = sessionYear === undefined ? tryAnotherYear(year, false, "session") : null;
  if (role === "sponsor") {
    const local = await localMemberBills(year, memberId, resolutions, page.limit, page.offset);
    if (local && (local.total > 0 || !apiKey) && (await localHasBills(year))) {
      const items = local.items.map((b) => memberBillRow(b, role, year));
      const payload = { member, session: year, role, items, size: items.length, total: local.total, ...(notes.length ? { betanyc: { note: notes.join(" ") } } : {}) };
      return answer(payload, await corpusDateFor("bills"), page, localOrderLine("by print number"), hint, undefined, (n) => (n ? ["fields"] : []));
    }
  } else if (!apiKey) {
    return toolError(`get_member_bills: ${COSPONSOR_NEEDS_KEY}`);
  }
  const live = await liveMemberBills(apiKey, year, memberId, role, resolutions, page.limit, page.offset);
  const payload = { member, session: year, role, items: live.items, size: live.items.length, ...(live.total !== undefined ? { total: live.total } : {}), ...(notes.length ? { betanyc: { note: notes.join(" ") } } : {}) };
  return answer(payload, "live", page, undefined, hint, undefined, (n) => (n ? ["fields"] : []));
}

/** list_bills with a committee (#131): the bills now in it, from the local copy, else the live search. */
async function committeeBills(apiKey: ApiKey, year: number, house: House, committee: string, page: Page, hint: string | null): Promise<CallToolResult> {
  const local = await localCommitteeBills(year, house, committee, page.limit, page.offset);
  if (local && "names" in local) {
    // The Senate's roster is kept for each session. The Assembly's is not, so an older session's list is only of committees with bills.
    return toolError(house === "senate"
      ? `list_bills: no senate committee is named '${committee}' in session ${sessionOf(year)}. The senate's committees: ${local.names.join("; ")}.`
      : `list_bills: no bill of session ${sessionOf(year)} is in an assembly committee named '${committee}'. The assembly committees this copy knows of in that session: ${local.names.join("; ")}.`);
  }
  if (!local && !apiKey) return toolError(`list_bills: the local copy has no bills of session ${sessionOf(year)}, and there is no API key to ask the Senate's API.`);
  const found = local ?? (await liveCommitteeBills(apiKey, year, house, committee, page.limit, page.offset));
  if ("names" in found) {
    return toolError(`list_bills: the Senate's API has no bills in session ${sessionOf(year)} in a ${house} committee named exactly '${committee}'.${found.names.length ? ` Did you mean: ${found.names.join("; ")}?` : " Check the name; list_committees gives them."}`);
  }
  const payload = {
    committee: found.committee, chamber: house, session: sessionOf(year),
    ...(found.held !== undefined ? { held_for_consideration: found.held, defeated_in_committee: found.defeated } : {}),
    items: found.items, size: found.items.length, total: found.total,
    betanyc: { note: committeeBillsNote(sessionOf(year) < currentSessionYear()) },
  };
  return answer(payload, local ? await corpusDateFor("bills") : "live", page, localOrderLine("latest move first"), hint, undefined, (n) => (n ? ["committee", "fields"] : ["committee"]));
}

/** get_member_bills with role "voter" (#127): how a member voted, a senator's from the live API and an
 * Assemblymember's from BetaNYC's copy of nyassembly.gov. */
async function memberVotes(apiKey: ApiKey, memberId: number, chamber: "senate" | "assembly", sessionYear: number | undefined, vote: Vote | undefined, resolutions: boolean, page: Page): Promise<CallToolResult> {
  const year = sessionOf(sessionYear ?? currentSessionYear());
  const m = await findMember(apiKey, year, chamber, memberId, "get_member_bills");
  if (!m.ok) return toolError(m.message);
  const member = memberHead(m.record, year);
  const hint = sessionYear === undefined ? tryAnotherYear(year, false, "session") : null; // for a senator
  const head = { member, session: year, role: "voter", ...(vote ? { vote } : {}) };
  const gone = member.incumbent === false ? ["This member is no longer serving; the votes they cast this session are still listed."] : [];
  const EACH = "Each bill lists every vote this member cast on it, in committee and on the floor, so one bill can hold two different votes, and bills_by_vote counts it under both.";
  if (chamber === "senate") {
    if (!apiKey) return toolError("get_member_bills: a senator's votes come only from the Senate's live API, which needs an API key this server does not have. The local copy holds the votes of a few bills only, so a record made from it would be misleading.");
    const r = await senateVotes(apiKey, year, memberId, vote, resolutions, page.limit, page.offset);
    const notes = [...gone, "These are all the bills where a roll call in the Senate's record names this member.", EACH, "AYEWR is an aye with reservations (aye w/r), given in committee.", ...(resolutions ? [] : ["Resolutions are left out; pass include_resolutions true to list them."]), ...r.notes];
    return answer({ ...head, ...(r.bills_by_vote ? { bills_by_vote: r.bills_by_vote } : {}), items: r.items, size: r.items.length, total: r.total, betanyc: { note: notes.join(" ") } }, "live", page, undefined, hint, undefined, (n) => (n ? ["fields", "votes"] : []));
  }
  if (vote === "abstained") return toolError("get_member_bills: nyassembly.gov has no code for abstaining. For an Assemblymember, ask for aye, nay, excused or absent, or leave vote out.");
  const r = await assemblyVotesOf(year, memberId, vote, page.limit, page.offset);
  if (!r) return toolError(`get_member_bills: this server's local copy has no Assembly votes for session ${year}. They are read from nyassembly.gov into the local copy, for the 2025 session on; the Senate's API has none.`);
  const { floor, committee } = r.coverage;
  const notes = [
    `NOT COMPLETE: BetaNYC has the roll call of ${floor.with_votes} of the ${floor.bills} bills with an Assembly floor result this session, and of ${committee.with_votes} of the ${committee.bills} with an Assembly committee result.`,
    ...gone,
    ...(r.by_initial.length ? [`Votes nyassembly.gov prints as ${r.by_initial.join(" or ")} are counted as this member's: no one else in the Assembly this session has that surname and could have those initials.`] : []),
    ...(r.not_matched.length ? [`not_matched: votes nyassembly.gov prints under a name BetaNYC could not match to one member${r.speaker ? " (it prints the Speaker's floor votes as Mr. Speaker)" : r.speaker === null && r.not_matched.some((n) => /speaker/i.test(n.name)) ? " (it prints the Speaker's floor votes as Mr. Speaker, and BetaNYC has not confirmed who was Speaker this session)" : ""}. Some may be this member's. They are not counted here.`] : []),
    EACH, "ER is a floor code nyassembly.gov does not explain, so it is not counted as an excused or absent vote.",
  ];
  const p = provenance({
    ...ASSEMBLY_SITE_SOURCE, kind: "snapshot", asOf: r.read.to,
    changedByBetanyc: { kind: "modified-by-betanyc", detail: "BetaNYC read each roll call on the bills' nyassembly.gov pages, matched the names to members, and picked out this member's votes" },
  });
  const bills = await corpusDateFor("bills");
  const titles = `Titles and status: ${provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "snapshot", asOf: bills.asOf, changedByBetanyc: localChanges(null) }).text}`;
  const payload = { ...head, coverage: r.coverage, ...(r.not_matched.length ? { not_matched: r.not_matched } : {}), ...(r.bills_by_vote ? { bills_by_vote: r.bills_by_vote } : {}), items: r.items, size: r.items.length, total: r.total, betanyc: { note: notes.join(" ") } };
  return respond(payload, { local: true, footer: () => [p.text, titles, ASSEMBLY_SITE_CAVEAT] }, page, "Order: newest vote first, BetaNYC's order.", r.not_matched.length ? "This does not mean the member did not vote: see coverage and not_matched." : "This does not mean the member did not vote: see coverage.");
}

/** get_member_profile (#125): the member, seats, committees, bill counts and links, each part
 * with its source; a part with no data says why. */
async function memberProfile(apiKey: ApiKey, memberId: number, chamber: "senate" | "assembly", sessionYear: number | undefined): Promise<CallToolResult> {
  const year = sessionOf(sessionYear ?? currentSessionYear());
  const m = await findMember(apiKey, year, chamber, memberId, "get_member_profile");
  if (!m.ok) return toolError(m.message);
  const rec = m.record;
  const seats = seatsIn(rec, year);
  const head = memberHead(rec, year);
  let live = m.from === "live";
  let local = m.from === "local";
  // An older summary row has no service block (QA, 2026-12-13): list the sessions the local copy
  // holds for the member instead, and say that is what they are.
  let sessionsServed: number[] | null = rec.service?.sessionYearsServed ?? null;
  let sessionsNote: string | null = null;
  if (sessionsServed == null && m.from === "local") {
    const has = await localMemberSessions(chamber, memberId);
    if (has?.length) {
      sessionsServed = [...has].sort((a, b) => a - b);
      sessionsNote = "sessionsServed lists the sessions this server's local copy holds for the member; the member may have served earlier ones.";
    }
  }
  const member = {
    ...head,
    seats,
    sessionsServed,
    from: m.from === "local" ? "local copy" : "Open Legislation API",
  };
  const notes: string[] = [];
  if (sessionsNote) notes.push(sessionsNote);
  if (seats.length > 1) notes.push(`This member held ${seats.length} seats in session ${year}; seats lists them in order.`);
  if (head.incumbent === false) notes.push("This member is no longer serving.");
  let committees: unknown;
  let links: Record<string, unknown> = {
    bills: { tool: "get_member_bills", arguments: { member_id: memberId, chamber, session_year: year } },
    votes: { tool: "get_member_bills", arguments: { member_id: memberId, chamber, session_year: year, role: "voter" } },
    member_record: { tool: "get_member", arguments: { member_id: memberId, chamber, session_year: year } },
  };
  let siteAsOf: string | null = null;
  if (chamber === "senate") {
    const c = await senateCommittees(apiKey, year, memberId);
    if (c.live) live = true;
    if (c.from === "local copy") local = true;
    committees = { value: c.value, from: c.from, ...(c.note ? { note: c.note } : {}) };
  } else {
    const a = await assemblyParts(seats.at(-1)?.district ?? null);
    committees = a.committees;
    siteAsOf = a.asOf;
    if (a.page) links = { nyassembly_member_page: a.page, ...links };
  }
  const counts = await billCounts(apiKey, year, memberId);
  if (counts.live) live = true;
  if (counts.local) local = true;
  const payload = {
    member,
    session: year,
    committees,
    bills: { sponsored: counts.sponsored, cosponsored: counts.cosponsored, note: "Resolutions are not counted." },
    links,
    ...(notes.length ? { betanyc: { note: notes.join(" ") } } : {}),
  };
  const lines: string[] = [];
  if (live) lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "live", changedByBetanyc: liveChanges(null, ["profile"]) }).text);
  if (local) {
    const d = await corpusDateFor("members");
    lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "snapshot", asOf: d.asOf, changedByBetanyc: localChanges(null, ["profile"]) }).text);
  }
  if (chamber === "assembly" && (committees as { value: unknown }).value) {
    lines.push(provenance({ ...ASSEMBLY_SITE_SOURCE, kind: "snapshot", asOf: siteAsOf ?? undefined, changedByBetanyc: ASSEMBLY_SITE_CHANGES }).text);
  }
  lines.push(CAVEAT);
  return dataAnswer(JSON.stringify(payload, null, 2), lines.join("\n"));
}

/** search_remarks (#126): the member checked, then their own turns in the transcripts, as
 * passages with the record to open. */
async function searchRemarks(apiKey: ApiKey, memberId: number, chamber: "senate" | "assembly", sessionYear: number | undefined, topic: string | undefined,
  kind: "floor" | "hearing" | undefined, until: string | undefined, page: Page): Promise<CallToolResult> {
  const year = sessionOf(sessionYear ?? currentSessionYear());
  const m = await findMember(apiKey, year, chamber, memberId, "search_remarks");
  if (!m.ok) return toolError(m.message);
  const head = memberHead(m.record, year);
  if (!head.shortName) return toolError(`search_remarks: the record of member ${memberId} has no short name for session ${year}, so their speaker label is not known.`);
  const found = await findRemarks(apiKey, { chamber, shortName: String(head.shortName), session: year, topic, kinds: kind ? [kind] : ["floor", "hearing"], until });
  const items = found.remarks.slice(page.offset, page.offset + page.limit);
  const payload = {
    member: head,
    session: year,
    ...(topic ? { topic } : {}),
    answered_from: found.answered_from,
    items,
    size: items.length,
    ...(found.more || found.live ? {} : { total: found.remarks.length }),
    betanyc: { note: [
      "Each item is one of this member's turns as the transcript prints it (speaker_label), cut to a passage; record says how to open the whole transcript.",
      ...found.notes,
    ].join(" ") },
  };
  const lines: string[] = [];
  // Said of the source the passages shown came from, not of both.
  const picked = (live: boolean): Did[] => (items.some((i) => i.kind !== "assembly_floor" && found.fromLive.has(i) === live) ? ["passages"] : []);
  if (found.live) lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "live", changedByBetanyc: liveChanges(null, picked(true)) }).text);
  if (found.local || m.from === "local") {
    const d = await corpusDateFor("floor_transcripts");
    lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "snapshot", asOf: d.asOf, changedByBetanyc: localChanges(null, picked(false)) }).text);
  }
  if (found.assemblyCopy) lines.push(...assemblySourceLines((await localAssemblyTranscriptStatus())?.lastRead ?? null).slice(0, 2));
  lines.push("Transcripts can be corrected later; check a passage against the whole transcript before quoting it.");
  lines.push(CAVEAT);
  // Matching transcripts left unread: a short list is all in the ones read, never all there are (bench loop 3).
  const hint = sessionYear === undefined && !found.remarks.length && !found.more && !found.failed ? tryAnotherYear(year, false, "session") : null;
  const paging = pagingLine(payload, page, !found.live, hint)?.replace(/: all (there are|the local copy has)\.$/, found.more ? ": all in the transcripts read; other matching transcripts were not read (see the note)." : "$&");
  return dataAnswer(JSON.stringify(payload, null, 2), [paging, ...lines].filter(Boolean).join("\n"));
}

const LOCAL_TYPE_LABEL: Record<LocalType, string> = {
  bills: "bills", calendars: "floor calendars", floor_transcripts: "floor transcripts", hearing_transcripts: "hearing transcripts",
};

/** A video finder answer (#123): the events, then one source line per source used, so every
 * link in the answer has its source named. */
async function videoAnswer(
  payload: { events: VideoEvent[]; notes: string[] } & Record<string, unknown>,
  src: { live: boolean; localCopy: boolean; localTypes?: LocalType[]; assemblySite: string | null; assemblyTranscripts?: string | null; youtube: boolean; assemblyIndex?: boolean; machineTimes?: boolean },
  machine: MachineItem[] = [],
  machineMore = 0,
  opts: { kind: "bill" | "date"; possible?: MachineItem[]; possibleMore?: number; captions?: CaptionList } = { kind: "bill" }
): Promise<CallToolResult> {
  const kind = opts.kind;
  const captions = opts.captions?.items.length ? opts.captions : null;
  const possible = opts.possible ?? [];
  const possibleMore = opts.possibleMore ?? 0;
  const link = [recordLinkLine(payload)].filter((l) => l !== null);
  const lines: string[] = [];
  if (src.live) lines.push(provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "live", changedByBetanyc: liveChanges(null, ["events"]) }).text);
  // Each kind of local evidence with its own copy's date: a hearing copy from February is never
  // shown as current through the floor copy's later date (#177 review, round 2).
  const localTypes = src.localTypes ?? (src.localCopy ? ["floor_transcripts" as const] : []);
  for (const t of localTypes) {
    const d = await corpusDateFor(t);
    lines.push(`Local copy of ${LOCAL_TYPE_LABEL[t]}: ${provenance({ sourceName: "Open Legislation API", publisher: "New York State Senate", sourceUrl: VERIFY_AT, kind: "snapshot", asOf: d.asOf, changedByBetanyc: localChanges(null, ["events"]) }).text}`);
  }
  // A joint hearing comes only from the copy of nyassembly.gov, with or without a link.
  const usesSite = payload.events.some((e) => e.chamber === "joint" || (e.chamber === "assembly" && e.record.some((r) => r.url?.includes("nyassembly.gov")))) ||
    payload.events.some((e) => e.video.some((v) => /granicus/.test(v.url)) && e.kind === "public_hearing");
  if (usesSite) {
    lines.push(provenance({ ...ASSEMBLY_SITE_SOURCE, kind: "snapshot", asOf: src.assemblySite ?? undefined, changedByBetanyc: ASSEMBLY_SITE_CHANGES }).text);
  }
  if (payload.events.some((e) => e.chamber === "assembly" && e.record.some((r) => r.url?.includes("www2.assembly")))) {
    lines.push(...assemblySourceLines((await localAssemblyTranscriptStatus())?.lastRead ?? null).slice(0, 2));
  }
  if (src.youtube) lines.push(YOUTUBE_SOURCE_LINE);
  // Machine transcripts (#199): their own field and their own source line, never inside the events.
  if (machine.length || possible.length || src.machineTimes) lines.push(machineSourceLine(await machineImportedAt()));
  // The Assembly's captions and video index (#183): published by the Assembly, never called machine transcripts.
  if (captions || src.assemblyIndex) lines.push(captionsSourceLine(await captionsImportedAt()));
  if (lines.length === 0) lines.push("Sources: none of this server's sources had anything for this question.");
  if (!machine.length && !possible.length && !captions) {
    lines.push(CAVEAT);
    const body = { ...payload, betanyc: { video: VIDEO_RULES_NOTE } };
    return dataAnswer(JSON.stringify(body, null, 2), [...link, ...lines].join("\n"));
  }
  // An absence sentence never sits beside machine-transcript matches (#177 review, round 2).
  const notes = payload.notes.map((n) => (machine.length || possible.length ? machineAwareNote(n, machine.length > 0) : captionAwareNote(n)));
  // Over the size budget, passages are cut first, then recordings (counted as "more"), so the
  // "N more recordings" note always survives (#177 review, round 2); it is in the footer too.
  const shrink = (items: MachineItem[], chars: number, per: number): MachineItem[] => items.map((it) => it.passages
    ? { ...it, passages: it.passages.slice(0, per).map((p) => (p.text.length > chars ? { ...p, text: `${p.text.slice(0, chars).trimEnd()}…` } : p)) }
    : it);
  // The count lines are in the footer, which the size backstop (capAnswer) never cuts, so a cut
  // body still says how many recordings there are (#177 review, round 3).
  let caps = captions;
  const build = (items: MachineItem[], more: number, maybe: MachineItem[], maybeMore: number): CallToolResult => {
    const counts = [
      ...(caps ? [captionsCountLine(caps, kind)] : []),
      ...(items.length + more > 0 ? [machineCountLine(items.length, more, kind)] : []),
      ...(maybe.length + maybeMore > 0 ? [machinePossibleLine(maybe.length, maybeMore)] : []),
    ];
    const foot = [...link, ...lines, ...counts, CAVEAT];
    const body = {
      ...payload, events: payload.events.map((e) => withMachineVideo(e, items)), notes,
      ...(items.length || more ? { machine_transcripts: items } : {}),
      ...(maybe.length || maybeMore ? { machine_transcripts_possible: maybe } : {}),
      ...(caps ? { assembly_captions: caps.items } : {}),
      betanyc: {
        video: VIDEO_RULES_NOTE,
        ...(items.length + more + maybe.length + maybeMore > 0 ? { machine_transcripts: machineNote(items, more, kind) } : {}),
        ...(caps ? { assembly_captions: captionsNote(caps) } : {}),
      },
    };
    return dataAnswer(JSON.stringify(body, null, 2), foot.join("\n"));
  };
  let r = build(machine, machineMore, possible, possibleMore);
  // The captions give way first, one step at a time, so what the answer held before them stays whole.
  for (const [videos, per, chars, bills] of [[8, 1, 300, 40], [8, 1, 160, 20], [5, 1, 120, 10], [3, 1, 120, 10], [1, 1, 120, 5]] as const) {
    if (!captions || answerBytes(r) <= ANSWER_BUDGET) break;
    caps = shrinkCaptions(captions, videos, per, chars, bills);
    r = build(machine, machineMore, possible, possibleMore);
  }
  for (const [chars, per] of [[400, 3], [400, 1], [200, 1], [100, 1]] as const) {
    if (answerBytes(r) <= ANSWER_BUDGET) break;
    r = build(shrink(machine, chars, per), machineMore, shrink(possible, chars, per), possibleMore);
  }
  // Possible matches go first, then confirmed recordings past the first (counted as "more").
  for (let k = possible.length - 1; k >= 0 && answerBytes(r) > ANSWER_BUDGET; k--) {
    r = build(shrink(machine, 100, 1), machineMore, shrink(possible.slice(0, k), 100, 1), possibleMore + possible.length - k);
  }
  for (let k = machine.length - 1; k >= 1 && answerBytes(r) > ANSWER_BUDGET; k--) {
    r = build(shrink(machine.slice(0, k), 100, 1), machineMore + machine.length - k, [], possibleMore + possible.length);
  }
  return r;
}

/** An event never says its Senate video is not linked beside a machine transcript that links it
 * (4.1.0 test): with a recording of the same day, kind and committee listed, it points there. */
export function withMachineVideo(e: VideoEvent, items: MachineItem[]): VideoEvent {
  if (!e.where_video_lives?.includes(SENATE_VIDEO_WHERE)) return e;
  // A day has many committee meetings: only a recording whose title names this committee is this one's.
  const sameCommittee = (title: string) => e.kind !== "committee_meeting" || (!!e.committee && titleNames(title, e.committee));
  const here = items.some((i) => i.sitting.event_date === e.date && FINDER_KIND[i.sitting.kind] === e.kind && i.sitting.chambers.includes("senate") && sameCommittee(i.recording.title));
  if (!here) return e;
  return {
    ...e, video_status: "see machine_transcripts", where_video_lives: e.where_video_lives.replace(SENATE_VIDEO_WHERE, SENATE_VIDEO_IN_MACHINE),
    missing: e.missing.filter((x) => x !== NO_SENATE_VIDEO_LINK && x !== "No link to this hearing's video."),
  };
}

/** The finder's "nothing found" sentences, said of the official records when machine
 * transcripts did match (they are not official records, and are listed below). `confirmed`:
 * whether any confirmed match exists; else only possible ones do (#177 review, round 3). */
function machineAwareNote(n: string, confirmed: boolean): string {
  if (/^No committee meeting, floor session or hearing for this bill was found in any source this server has\.$/.test(n)) {
    return confirmed
      ? "No committee meeting, floor session or hearing for this bill was found in the official records this server has; machine transcripts (speech recognition from video, not official records) name it: see machine_transcripts."
      : "No committee meeting, floor session or hearing for this bill was found in the official records this server has; machine transcripts (speech recognition from video, not official records) may name it, as possible matches only (not confirmed): see machine_transcripts_possible.";
  }
  if (/^Nothing found for this day/.test(n)) {
    return n.replace(/^Nothing found for this day( in any source this server has)?/, "No official record of this day was found$1")
      .replace(/\.$/, "; machine transcripts (speech recognition from video, not official records) exist for it: see machine_transcripts.");
  }
  return n;
}

/** The same when only the Assembly's captions, or its list of a day's videos, had something. */
function captionAwareNote(n: string): string {
  if (/^No committee meeting, floor session or hearing for this bill was found in any source this server has\.$/.test(n)) {
    return "No committee meeting, floor session or hearing for this bill was found in the official records this server has; the Assembly's video captions (not an official transcript) name it: see assembly_captions.";
  }
  return /^Nothing found for this day/.test(n)
    ? n.replace(/^Nothing found for this day( in any source this server has)?/, "No official record of this day was found$1").replace(/\.$/, "; the Assembly has video of it: see assembly_captions.")
    : n;
}

const API = "The Open Legislation API";

/**
 * What a 400 was about, in words, from the API's own errorCode and errorData (#61; API
 * Conventions, "Errors"): errorCode 100 is a search that could not run, usually invalid search
 * syntax; "invalid-parameter" names the parameter, its rule and the value received. Falls back to
 * the general sentence when the body says neither.
 */
export function badRequestSentence(body: string | undefined): string {
  const general = `${API} did not accept this request (HTTP 400). Check the arguments, such as the print number, session year, dates or search syntax, and try again.`;
  let e: { errorCode?: unknown; errorData?: unknown; errorDataType?: unknown } | null = null;
  try {
    e = body ? JSON.parse(body) : null;
  } catch {
    return general;
  }
  if (!e || typeof e !== "object") return general;
  if (e.errorDataType === "invalid-parameter" && e.errorData && typeof e.errorData === "object") {
    const d = e.errorData as { parameterConstraint?: { name?: unknown; constraint?: unknown }; receivedValue?: unknown };
    const param = d.parameterConstraint?.name;
    if (typeof param === "string" && param) {
      const rule = typeof d.parameterConstraint?.constraint === "string" ? ` It must match: ${d.parameterConstraint.constraint}.` : "";
      const got = typeof d.receivedValue === "string" ? ` '${d.receivedValue}'` : "";
      return `${API} did not accept the value${got} for ${param} (HTTP 400).${rule} Fix it and try again.`;
    }
  }
  if (e.errorCode === 100) {
    const window = typeof e.errorData === "string" ? /result window of (\d+)/.exec(e.errorData) : null;
    if (window) {
      return `${API} pages only through its first ${window[1]} results (HTTP 400). Use a smaller offset, or narrow the request.`;
    }
    return `${API} could not run this search (HTTP 400): the term is not valid search syntax. Check for an unbalanced parenthesis or quote, a field name with nothing after its colon, or a character such as / that must be inside quotes.`;
  }
  return general;
}

/** A failure as one plain sentence, what to try, and at most 500 characters of upstream body
 * (shared toolError), with the API key redacted (#37, #38). */
export function errorResult(name: string, err: unknown, apiKey: ApiKey): CallToolResult {
  const secrets = [apiKey];
  if (err instanceof MissingApiKeyError) {
    // Named, not a generic `Error:`: the caller needs to know which tool is unavailable and
    // that the fix is configuration, not a retry. Static text, so not passed through toolError,
    // whose "Error: " prefix would read as the generic failure this message replaced.
    return { content: [{ type: "text", text: `Tool '${name}' requires the live NYS Open Legislation API. ${err.message}` }], isError: true };
  }
  if (err instanceof ParseArgsError || err instanceof SearchFilterError) {
    // Already names the tool and what it accepts: passed on once, not wrapped in "<tool> failed:".
    return toolError(err.message, { secrets });
  }
  if (err instanceof z.ZodError) {
    // The first thing wrong with each parameter: one bad value can break two rules that say the same.
    const where = (i: z.core.$ZodIssue) => i.path.join(".") || "arguments";
    const issues = err.issues.filter((i, n, all) => all.findIndex((o) => where(o) === where(i)) === n).map((i) => `${where(i)}: ${i.message}`).join("; ");
    return toolError(`Invalid arguments for ${name}: ${issues}. Fix them and call ${name} again.`, { secrets });
  }
  if (err instanceof ApiFailureError) {
    return toolError(`${API} reported a failure for ${name}. Check the arguments and try again.`, { upstreamBody: err.message, secrets });
  }
  if (err instanceof UnexpectedAnswerError || (err instanceof UpstreamError && err.kind === "unreadable")) {
    const why = err instanceof UnexpectedAnswerError ? err.message : "it was not JSON";
    return toolError(
      `${API} sent an answer for ${name} that this server could not read (${why}), so there is no data to give. ` +
        "Try again in a few minutes. If it keeps happening, report it at https://github.com/BetaNYC/nys-openlegislation-mcp/issues.",
      { secrets }
    );
  }
  if (err instanceof UpstreamError) {
    const body = { upstreamBody: err.body, secrets };
    if (err.kind === "timeout") {
      return toolError(`${API} did not answer within ${timing.timeoutMs / 1000} seconds. Try again in a minute; a smaller limit may help.`, { secrets });
    }
    if (err.kind === "network") {
      return toolError(`Could not reach the Open Legislation API (${err.message}). Check the network connection and try again.`, { secrets });
    }
    const s = err.status ?? 0;
    if (s === 400) return toolError(badRequestSentence(err.body), body);
    if (s === 401) return toolError(`${API} refused the API key (HTTP 401). Check that NYS_LEGISLATION_API_KEY holds a valid key from https://legislation.nysenate.gov/register.`, body);
    if (s === 404) return toolError(`${API} has nothing at that address (HTTP 404). Check the identifier and the session year or year; a list or search tool can find the right one.`, body);
    if (s === 429) return toolError(`${API}'s rate limit was reached (HTTP 429). Try again in ${err.retryAfterSec ?? 10} seconds.`, body);
    if (s >= 500) return toolError(`${API} had a problem on its side (HTTP ${s}). Try again in a few minutes.`, body);
    return toolError(`${API} answered HTTP ${s}. Check the arguments and try again.`, body);
  }
  const message = err instanceof Error ? err.message : String(err);
  return toolError(`${name} failed: ${message}`, { secrets });
}
