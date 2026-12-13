/**
 * get_member_profile (#125): one member's record for a session in one call.
 *
 * - Member: names, chamber, district(s) in the session (sessionShortNameMap lists each seat the
 *   member held that session), sessions served, incumbent. From the local copy, else the API.
 * - Committees: Senate from the committee records (`committeeMembers`, with title), the local
 *   copy when its rows carry members, else GET /committees/{session}/senate?full=true (one
 *   request). Assembly from BetaNYC's copy of nyassembly.gov (current roster only).
 * - Bills: counts of bills sponsored and co-sponsored, from get_member_bills (#124).
 * - Links: nyassembly.gov member page from the copy; tool calls for the rest. No guessed URLs.
 * Every part says where it came from; a part with no data says so.
 */
import type { ApiKey } from "./api.js";
import { apiFetch, buildUrl, type PaginatedResult } from "./api.js";
import { localCommitteesWithMembers, localMemberBills, localHasBills, sessionOf } from "./db.js";
import { liveMemberBills } from "./memberBills.js";
import { siteCommitteesForDistrict, siteMemberPage, partDate } from "./assemblySite.js";

type Obj = Record<string, any>;

export type ProfilePart<T> = { value: T | null; from: string; note?: string };

/** The seats the member held in the session, in order. */
export function seatsIn(m: Obj, session: number): Array<{ district: number | null; shortName: string | null }> {
  const entries = (m.sessionShortNameMap?.[String(session)] ?? []) as Obj[];
  if (entries.length) return entries.map((e) => ({ district: e.districtCode ?? null, shortName: e.shortName ?? null }));
  return m.districtCode != null ? [{ district: m.districtCode, shortName: m.shortName ?? null }] : [];
}

/** A member's Senate committees in a list of committee records with members. */
export function committeesOf(list: Obj[], memberId: number): Array<{ name: string; title: string | null }> {
  const out: Array<{ name: string; title: string | null }> = [];
  for (const c of list) {
    const m = (c.committeeMembers?.items ?? []).find((x: Obj) => x.memberId === memberId);
    if (m) out.push({ name: c.name, title: m.title ?? null });
  }
  return out;
}

export async function senateCommittees(apiKey: ApiKey, session: number, memberId: number): Promise<ProfilePart<Array<{ name: string; title: string | null }>> & { live: boolean }> {
  const local = await localCommitteesWithMembers(session, "senate");
  if (local) return { value: committeesOf(local, memberId), from: "local copy", live: false };
  if (!apiKey) return { value: null, from: "not available", note: "Senate committee members come from the Senate's live API, and there is no API key; the local copy's committee rows carry no members.", live: false };
  const res = await apiFetch<PaginatedResult<Obj>>(buildUrl(`/committees/${session}/senate`, apiKey, { limit: 1000, offset: 0, full: "true" }));
  return { value: committeesOf(res.items ?? [], memberId), from: "Open Legislation API", live: true };
}

export async function billCounts(apiKey: ApiKey, session: number, memberId: number): Promise<{ sponsored: ProfilePart<number>; cosponsored: ProfilePart<number>; live: boolean; local: boolean }> {
  let live = false;
  let local = false;
  let sponsored: ProfilePart<number>;
  const loc = (await localHasBills(session)) ? await localMemberBills(session, memberId, false, 1, 0) : null;
  if (loc && (loc.total > 0 || !apiKey)) {
    sponsored = { value: loc.total, from: "local copy" };
    local = true;
  } else if (apiKey) {
    const r = await liveMemberBills(apiKey, session, memberId, "sponsor", false, 1, 0);
    sponsored = { value: r.total ?? null, from: "Open Legislation API" };
    live = true;
  } else sponsored = { value: null, from: "not available", note: "The local copy has no bills for this session and there is no API key." };
  let cosponsored: ProfilePart<number>;
  if (apiKey) {
    const r = await liveMemberBills(apiKey, session, memberId, "cosponsor", false, 1, 0);
    cosponsored = { value: r.total ?? null, from: "Open Legislation API" };
    live = true;
  } else cosponsored = { value: null, from: "not available", note: "Co-sponsors come only from the Senate's live API, and there is no API key." };
  return { sponsored, cosponsored, live, local };
}

export async function assemblyParts(district: number | null): Promise<{ committees: ProfilePart<Array<{ name: string; group: string; role: string; url: string; firstSeenAt: string }>>; page: string | null; asOf: string | null }> {
  if (district == null) return { committees: { value: null, from: "not available", note: "No district for this session." }, page: null, asOf: null };
  const list = await siteCommitteesForDistrict(district);
  const asOf = await partDate("roster");
  const page = (await siteMemberPage(district))?.url ?? null;
  return {
    committees: list
      ? { value: list, from: "BetaNYC's copy of nyassembly.gov", note: `Current rosters as BetaNYC read them${asOf ? ` (${asOf})` : ""}; nyassembly.gov shows only the current session, so an earlier session's committees are not known.` }
      : { value: null, from: "not available", note: "This server's copy of nyassembly.gov holds no committee rosters (scripts/fetch-assembly-site.js reads them)." },
    page,
    asOf,
  };
}

export { sessionOf };
