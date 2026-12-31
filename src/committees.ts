import { apiFetch, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/** One member of a committee version (committees.html, "committee version response"; recorded:
 * test/fixtures/live/committee-2025-senate-Finance.json). */
export type CommitteeMember = {
  memberId: number;
  chamber: string;
  incumbent: boolean;
  fullName: string;
  shortName: string;
  imgName: string | null;
  sessionMemberId: number;
  sessionYear: number;
  districtCode: number;
  alternate: boolean;
  /** The member's place in the committee's list. */
  sequenceNo: number;
  /** "CHAIR_PERSON", "VICE_CHAIR" or "MEMBER" (committees.html). */
  title: string;
};

/**
 * A Senate committee version, as GET /committees/{session}/{chamber}/{name} and the list with
 * full=true return it (committees.html; recorded 2026-12-13:
 * test/fixtures/live/committees-2025-senate-full-two.json). The list without `full` gives only
 * chamber, name, sessionYear and referenceDate. There is no separate chair field: the chair and
 * vice chair are the members whose `title` says so.
 */
export type Committee = {
  chamber: string;
  name: string;
  sessionYear: number;
  /** When this set of members was reported. */
  referenceDate: string;
  /** When this set of members was replaced; null for the current version. */
  reformed: string | null;
  location: string | null;
  meetDay: string | null;
  meetTime: string | null;
  meetAltWeek: boolean;
  meetAltWeekText: string | null;
  committeeMembers: { items: CommitteeMember[]; size: number };
};

/**
 * One item from GET /api/3/agendas/meetings/{from}/{to} (Senate Agenda API, "Get a list of
 * committee meeting times in a time range"). Shape read from a live response on 2026-12-09
 * (test/fixtures/agenda-meetings-2025-01.json). Bills and votes are not in it: they are in the
 * agenda itself, GET /api/3/agendas/{year}/{agendaNo} (get_agenda).
 */
export type CommitteeMeeting = {
  agendaId: { number: number; year: number };
  committeeId: { chamber: string; name: string };
  addendum: string;
  weekOf: string;
  meeting: {
    chair: string;
    location: string;
    meetingDateTime: string;
    notes: string;
  };
};

/** A page of one committee's meetings, plus what BetaNYC did to get it. */
export type CommitteeMeetingsResult = PaginatedResult<CommitteeMeeting> & {
  betanyc: {
    note: string;
    /** Only when nothing matched: the committee names that did meet, to help pick the right one. */
    committeesWithMeetings?: string[];
  };
};

// ─── API functions ────────────────────────────────────────────────────────────

export async function listCommittees(
  apiKey: ApiKey,
  sessionYear: number,
  chamber: "senate" | "assembly",
  limit = 100,
  offset = 0
): Promise<PaginatedResult<Committee>> {
  const url = buildUrl(`/committees/${sessionYear}/${chamber}`, apiKey, {
    limit,
    offset,
  });
  return apiFetch<PaginatedResult<Committee>>(url);
}

export async function getCommittee(
  apiKey: ApiKey,
  sessionYear: number,
  chamber: "senate" | "assembly",
  committeeName: string
): Promise<Committee> {
  const url = buildUrl(
    `/committees/${sessionYear}/${chamber}/${encodeURIComponent(committeeName)}`,
    apiKey
  );
  return apiFetch<Committee>(url);
}

/** One committee meeting with the addenda it replaced (get_committee_meetings). */
export type MeetingRow = CommitteeMeeting & { earlierAddenda?: Array<{ addendum: string; meeting: CommitteeMeeting["meeting"] }> };

/** Addendum order: "" (the agenda itself), then A, B, ... Z, AA. */
export const addendumRank = (a: string | undefined) => [String(a ?? "").length, String(a ?? "")] as const;
const laterAddendum = (a: CommitteeMeeting, b: CommitteeMeeting) => {
  const [la, sa] = addendumRank(a.addendum);
  const [lb, sb] = addendumRank(b.addendum);
  return la !== lb ? la > lb : sa > sb;
};

export const ONE_ROW_NOTE =
  "The API lists each addendum to a committee's agenda as its own row (a new time or room, more bills, or a " +
  "postponement), so BetaNYC lists one row per meeting (one committee in one agenda): the latest addendum's details, " +
  "with the rows it replaced under earlierAddenda. total counts meetings, not rows. A postponement is said only in the notes.";

/**
 * One committee's meetings with each meeting once (bench 2026-12-23): rows of the same agenda
 * (agendaId) are addenda to one meeting, and the latest addendum holds its current time, room and
 * notes. Earliest first by that time.
 */
export function oneRowPerMeeting(rows: CommitteeMeeting[]): MeetingRow[] {
  const groups = new Map<string, CommitteeMeeting[]>();
  for (const r of rows) {
    const key = `${r.agendaId?.year}-${r.agendaId?.number}-${String(r.committeeId?.name ?? "").toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out: MeetingRow[] = [];
  for (const g of groups.values()) {
    const latest = g.reduce((a, b) => (laterAddendum(b, a) ? b : a));
    const earlier = g.filter((r) => r !== latest).sort((a, b) => (laterAddendum(a, b) ? 1 : -1));
    out.push(earlier.length ? { ...latest, earlierAddenda: earlier.map((r) => ({ addendum: r.addendum, meeting: r.meeting })) } : latest);
  }
  return out
    .map((m, i) => ({ m, i }))
    .sort((a, b) => String(a.m.meeting?.meetingDateTime ?? "").localeCompare(String(b.m.meeting?.meetingDateTime ?? "")) || a.i - b.i)
    .map((x) => x.m);
}

/** The API's largest page (API Conventions, "Paging": limit 1 - 1000). */
const MEETINGS_PAGE_SIZE = 1000;
/** A safety stop: a two-year session has had about 600 meetings, so one page is normal. */
const MEETINGS_MAX_PAGES = 10;

function sameName(a: string, b: string): boolean {
  const norm = (x: string) => x.trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Every committee meeting from `from` to `to` (ISO date-times), earliest first, as the API orders
 * them: GET /agendas/meetings/{from}/{to}, a page of up to 1000 at a time (agendas.html). Used for
 * one committee's meetings (below), a bill's meetings and one day's meetings (videoFinder.ts, #123).
 */
export async function fetchMeetings(apiKey: ApiKey, from: string, to: string): Promise<CommitteeMeeting[]> {
  const all: CommitteeMeeting[] = [];
  // buildUrl adds 1 to offset: the API counts from 1.
  let apiOffset = 0;
  for (let i = 0; i < MEETINGS_MAX_PAGES; i++) {
    const url = buildUrl(`/agendas/meetings/${from}/${to}`, apiKey, {
      limit: MEETINGS_PAGE_SIZE,
      offset: apiOffset,
    });
    const page = await apiFetch<PaginatedResult<CommitteeMeeting>>(url);
    const items = page.items ?? [];
    all.push(...items);
    const end = page.offsetEnd ?? 0;
    if (items.length === 0 || typeof page.total !== "number" || end >= page.total || end <= apiOffset) break;
    apiOffset = end;
  }
  return all;
}

/**
 * One committee's meetings in a session (Senate Agenda API).
 *
 * There is no committee meetings endpoint. The old path,
 * /committees/{session}/{chamber}/{name}/meetings, is the committee-version-at-a-time endpoint,
 * /committees/{session}/{chamber}/{name}/{ISODateTime}, so "meetings" was read as a date and every
 * call failed (#55). Meetings come from GET /agendas/meetings/{from}/{to}, which lists every
 * committee's meetings, earliest first, and takes no committee filter. So this reads the whole
 * session (January 1 of the session year to December 31 of the next) and keeps the meetings of
 * the named committee; `limit` and `offset` page through those. Docs:
 * https://legislation.nysenate.gov/static/docs/html/agendas.html
 */
export async function getCommitteeMeetings(
  apiKey: ApiKey,
  sessionYear: number,
  chamber: "senate" | "assembly",
  committeeName: string,
  limit = 25,
  offset = 0
): Promise<CommitteeMeetingsResult> {
  const from = `${sessionYear}-01-01T00:00:00`;
  const to = `${sessionYear + 1}-12-31T23:59:59`;
  const all = await fetchMeetings(apiKey, from, to);

  const matches = oneRowPerMeeting(all.filter(
    (m) => m.committeeId?.chamber?.toLowerCase() === chamber && sameName(m.committeeId.name, committeeName)
  ));
  const items = matches.slice(offset, offset + limit);

  let note =
    `BetaNYC filtered the Senate's list of all committee meetings from ${from} to ${to} ` +
    `(GET /api/3/agendas/meetings/{from}/{to}) to the ${chamber} committee named "${committeeName}", ` +
    "earliest first, as the API orders them. For the bills and votes at a meeting, call get_agenda " +
    "with the meeting's agendaId.year and agendaId.number. " + ONE_ROW_NOTE;
  if (chamber === "assembly") {
    note += " The Senate's service publishes meeting agendas for Senate committees only, so an Assembly committee has none here.";
  }
  const result: CommitteeMeetingsResult = {
    items,
    size: items.length,
    total: matches.length,
    offsetStart: offset + 1,
    offsetEnd: offset + items.length,
    limit,
    betanyc: { note },
  };
  if (matches.length === 0 && all.length > 0) {
    result.betanyc.committeesWithMeetings = [
      ...new Set(all.filter((m) => m.committeeId?.chamber?.toLowerCase() === chamber).map((m) => m.committeeId.name)),
    ].sort();
  }
  return result;
}
