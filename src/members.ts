import { apiFetch, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type Member = {
  memberId: number;
  shortName: string;
  sessionYear: number;
  chamber: string;
  incumbent: boolean;
  fullName: string;
  districtCode: number;
  person: {
    personId: number;
    fullName: string;
    firstName: string;
    lastName: string;
    middleName: string;
    email: string;
    officeEntries: Array<{
      name: string;
      street: string;
      city: string;
      province: string;
      postalCode: string;
      country: string;
    }>;
    prefix: string;
    suffix: string;
    verified: boolean;
    imgName: string;
  };
};

// ─── API functions ────────────────────────────────────────────────────────────

export async function listMembers(
  apiKey: ApiKey,
  sessionYear: number,
  chamber: "senate" | "assembly",
  limit = 100,
  offset = 0
): Promise<PaginatedResult<Member>> {
  // full=true (members.html: "Set to true to see the full member responses"; still accepted after
  // the 2026-12-01 removals, recorded 2026-12-13) gives incumbent and sessionShortNameMap, which a
  // row needs to be read as of the session asked (#82). Rows are cut back to summaries after.
  const url = buildUrl(`/members/${sessionYear}/${chamber}`, apiKey, {
    limit,
    offset,
    full: "true",
  });
  return apiFetch<PaginatedResult<Member>>(url);
}

/** Thrown when a member exists but sits in a different chamber than requested (issue #17). */
export class MemberChamberMismatchError extends Error {
  constructor(memberId: number, requested: string, actual: string, fullName?: string) {
    super(
      `Member ${memberId}${fullName ? ` (${fullName})` : ""} is in the ${actual}, ` +
        `not the ${requested.toUpperCase()}. Re-run with chamber: "${actual.toLowerCase()}" ` +
        "if that is the member you meant."
    );
    this.name = "MemberChamberMismatchError";
  }
}

export async function getMember(
  apiKey: ApiKey,
  sessionYear: number,
  memberId: number,
  chamber?: "senate" | "assembly"
): Promise<Member> {
  // Documented endpoint: /api/3/members/{sessionYear}/{memberId}.
  // https://legislation.nysenate.gov/static/docs/html/members.html#get-a-single-member
  // (The chamber-qualified form /members/{session}/{chamber}/{memberId} is a
  // list endpoint, not a get-by-id endpoint — verified live 2026-07-06.)
  const url = buildUrl(`/members/${sessionYear}/${memberId}`, apiKey);
  const member = await apiFetch<Member>(url);
  // The endpoint takes no chamber, so the caller's chamber has to be enforced
  // here. Without this, a Senate-scoped lookup that the local corpus correctly
  // missed would fall through and return an Assembly member (issue #17).
  if (chamber && member.chamber && member.chamber.toUpperCase() !== chamber.toUpperCase()) {
    throw new MemberChamberMismatchError(memberId, chamber, member.chamber.toUpperCase(), member.fullName);
  }
  return member;
}

/** Member search route, scoped to one session year when given. */
export function memberSearchPath(sessionYear?: number): string {
  // https://legislation.nysenate.gov/static/docs/html/members.html#search-for-members
  //   (GET) /api/3/members/search?term=...               across all session years
  //   (GET) /api/3/members/{sessionYear}/search?term=... within one session year
  return sessionYear ? `/members/${sessionYear}/search` : "/members/search";
}

/**
 * The search term actually sent upstream. `/members/search` has no chamber
 * parameter (a `chamber` query param is ignored: issue #17), but the search
 * index is built from the response JSON, so any response field can be queried
 * with an ElasticSearch field clause chained by AND:
 * https://legislation.nysenate.gov/static/docs/html/search_api.html#term
 */
export function memberSearchTerm(term: string, chamber?: "senate" | "assembly"): string {
  if (!chamber) return term;
  const clause = `chamber:${chamber.toUpperCase()}`;
  // A bare field query is a valid term on its own (members.html example:
  // `term=districtCode:20`), so an empty term becomes chamber-only rather than
  // the malformed `() AND chamber:X`.
  return term.trim() ? `(${term}) AND ${clause}` : clause;
}

export async function searchMembers(
  apiKey: ApiKey,
  term: string,
  sessionYear?: number,
  chamber?: "senate" | "assembly",
  limit = 25,
  offset = 0
): Promise<PaginatedResult<Member>> {
  // `full=true` is documented ("Set to true to see the full member responses");
  // without it each row is a session-member summary with no fullName and no
  // chamber, which is what made a Senate-scoped answer unreadable (issue #17).
  // Observed live 2026-10-11: member search items are member objects directly,
  // not the generic { result, rank } search wrapper.
  const url = buildUrl(memberSearchPath(sessionYear), apiKey, {
    term: memberSearchTerm(term, chamber),
    full: "true",
    limit,
    offset,
  });
  return apiFetch<PaginatedResult<Member>>(url);
}

// ─── One session's view of a member record (#81, #82) ─────────────────────────
//
// The API gives a member's LATEST session record whatever session is asked (recorded: Pretlow in
// /members/2009/assembly says sessionYear 2025, district 89). A full record also has
// sessionShortNameMap: per session, { sessionMemberId, shortName, sessionYear, districtCode,
// alternate, memberId } (members.html). These helpers read a record as of one session.

type SessionEntry = { sessionMemberId?: number; shortName?: string; sessionYear?: number; districtCode?: number | null; alternate?: boolean };
type AnyRecord = Record<string, any>;

/** The session entry a row is built from: the first that is not an alternate name, else the first. */
export function sessionEntry(record: AnyRecord, year: number): SessionEntry | null {
  const entries = record?.sessionShortNameMap?.[String(year)] as SessionEntry[] | undefined;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  return entries.find((e) => !e.alternate) ?? entries[0];
}

/**
 * A record read as of `year`. With a sessionShortNameMap entry for that session, the per-session
 * fields come from it; otherwise the record is returned as is, with a note saying which session it
 * is from (#82: get_member said nothing when the API gave a 2027 record for a 2025 question).
 * `incumbent` says whether the member serves now, so it is dropped from a past session's record.
 */
export function forSession(record: AnyRecord, year: number, currentSession: number): AnyRecord {
  if (!record || typeof record !== "object") return record;
  const notes: string[] = record.betanyc?.note ? [record.betanyc.note] : [];
  const entry = record.sessionYear === year ? null : sessionEntry(record, year);
  let out: AnyRecord = { ...record };
  if (entry) {
    out = { ...out, sessionMemberId: entry.sessionMemberId ?? null, shortName: entry.shortName ?? record.shortName,
      sessionYear: year, districtCode: entry.districtCode ?? null, alternate: entry.alternate ?? false };
    notes.push(`sessionYear, districtCode, shortName, sessionMemberId and alternate are this session's entry in ` +
      `sessionShortNameMap; fullName and person are from the member's latest record (session ${record.sessionYear}).`);
  } else if (typeof record.sessionYear === "number" && record.sessionYear !== year) {
    notes.push(`This is the member's session ${record.sessionYear} record, not session ${year}'s` +
      (record.sessionShortNameMap ? `: the API has no ${year} entry for this member.` : ", and its district is that session's.") +
      (record.sessionYear > year ? ` Ask with session_year ${record.sessionYear} for that session.` : ""));
  }
  if (out.sessionYear < currentSession && "incumbent" in out) {
    delete out.incumbent;
    notes.push("incumbent is left out: the API's flag says whether the member serves now, not in this session.");
  }
  const uniq = [...new Set(notes)];
  if (uniq.length) out.betanyc = { ...(record.betanyc ?? {}), note: uniq.join(" ") };
  return out;
}

/**
 * A list row (#57 kept list rows small; #82 added what a seat lookup needs): ID, names, chamber,
 * the session and its district, `incumbent` where the API says (the current session only), and the
 * sessions served. Contact details and the full session map stay in get_member.
 */
export function memberSummary(record: AnyRecord, year: number, currentSession: number): AnyRecord {
  const r = forSession(record, year, currentSession);
  const out: AnyRecord = {
    memberId: r.memberId,
    shortName: r.shortName ?? null,
    fullName: r.fullName ?? r.person?.fullName ?? null,
    chamber: r.chamber ?? null,
    sessionYear: r.sessionYear ?? year,
    districtCode: r.districtCode ?? null,
  };
  if (typeof r.incumbent === "boolean") out.incumbent = r.incumbent;
  const served = r.service?.sessionYearsServed;
  if (Array.isArray(served)) out.sessionYearsServed = served;
  if (r.sessionYear !== year && r.betanyc?.note) out.betanyc = { note: r.betanyc.note };
  return out;
}

/** What a list says when it holds members no longer serving (#74, #82). */
export const FORMER_MEMBERS_NOTE =
  "incumbent: false marks a member who no longer serves (the API's flag at BetaNYC's last fetch). " +
  "betanyc.left_observed_at, where given, is the first fetch at which BetaNYC saw that: BetaNYC's observation, " +
  "not an official end date; the member left on or before it.";

/** What a seat lookup says when more than one member held the seat in one session (#82). */
export function midSessionNote(n: number, chamber: string, district: number, year: number): string {
  const site = chamber.toLowerCase() === "assembly" ? "nyassembly.gov" : "nysenate.gov";
  const seat = `${chamber.toLowerCase() === "assembly" ? "AD" : "SD"}-${district}`;
  return `${n} members held ${seat} in the ${year} session: the seat changed hands mid-session (such as a ` +
    `resignation and a special election). They are listed oldest first. The API has no start or end dates; the exact dates are on ${site}, not in the API.`;
}
