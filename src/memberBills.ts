/**
 * get_member_bills (#124): the bills a member sponsored, co-sponsored or multi-sponsored in one
 * session.
 *
 * - Prime sponsor: the local copy first (every bill row keeps `sponsor`), else the live bill
 *   search `sponsor.member.memberId:{id}`.
 * - Co-sponsor and multi-sponsor: live only, `\*.coSponsors.items.memberId:{id}` and
 *   `\*.multiSponsors.items.memberId:{id}`. The search indexes the full bill record (bills.html,
 *   "Search for bills"), where co- and multi-sponsors sit under each amendment version
 *   (`amendments.items.{v}.coSponsors`); the `\*` prefix is the docs' wildcard for nested fields.
 *   Multi-sponsors are for Assembly bills only (bills.html). The local copy's summary rows have
 *   no co-sponsors, so a keyless server says so instead of answering.
 * - Resolutions are left out unless asked: `AND billType.resolution:false` live, Senate (S) and
 *   Assembly (A) print numbers only from the local copy.
 * Recorded 2026-12-13: for member 384 in 2025, 150 sponsored with resolutions, 139 without (both
 * the API and the local copy), and 497 co-sponsored bills.
 */
import type { ApiKey } from "./api.js";
import { billUrl } from "./api.js";
import { searchBills } from "./bills.js";

export type Role = "sponsor" | "cosponsor" | "multisponsor";
/** What get_member_bills can be asked: a role on the bill, or the member's votes on it (memberVotes.ts). */
export const ROLES = ["sponsor", "cosponsor", "multisponsor", "voter"] as const;

/** The bill search term for a member and role. */
export function memberBillsTerm(memberId: number, role: Role, resolutions: boolean): string {
  const field = role === "sponsor" ? "sponsor.member.memberId" : role === "cosponsor" ? "\\*.coSponsors.items.memberId" : "\\*.multiSponsors.items.memberId";
  return `${field}:${memberId}${resolutions ? "" : " AND billType.resolution:false"}`;
}

type Obj = Record<string, any>;

/** One row: the bill's print number, title, status and link, and the member's role. */
export function memberBillRow(b: Obj, role: Role, session: number): Obj {
  const st = b.status ?? {};
  return {
    printNo: b.printNo ?? b.basePrintNo,
    basePrintNo: b.basePrintNo ?? b.printNo,
    title: b.title ?? null,
    status: st.statusDesc ?? null,
    statusDate: st.actionDate ?? null,
    ...(st.committeeName ? { committee: st.committeeName } : {}),
    signed: b.signed ?? null,
    vetoed: b.vetoed ?? null,
    role,
    url: billUrl(b.session ?? session, b.basePrintNo ?? b.printNo),
  };
}

export const COSPONSOR_NEEDS_KEY =
  "Co-sponsors and multi-sponsors come only from the Senate's live API, which needs an API key this server does not " +
  "have: the local copy keeps each bill's prime sponsor, not its co-sponsors. Ask with role 'sponsor' for the bills this member introduced.";

export const MULTISPONSOR_NOTE =
  "Multi-sponsors are listed for Assembly bills only (the API's bill documentation).";

/** The live search for one page. */
export async function liveMemberBills(apiKey: ApiKey, session: number, memberId: number, role: Role, resolutions: boolean, limit: number, offset: number) {
  const res = await searchBills(apiKey, memberBillsTerm(memberId, role, resolutions), session, limit, offset);
  return {
    items: (res.items ?? []).map((i) => memberBillRow(i.result as Obj, role, session)),
    total: typeof res.total === "number" ? res.total : undefined,
  };
}

import { getMember } from "./members.js";
import { localGetMember, localMemberFullName, localMemberSessions } from "./db.js";
import { UpstreamError } from "./http.js";

export type MemberFound =
  | { ok: true; record: Obj; from: "local" | "live" }
  | { ok: false; message: string };

/**
 * The member, checked: in this chamber and this session, from the local copy first, else the live
 * API (which enforces the chamber). A member in the other chamber or not found is a plain error
 * naming what to do.
 */
export async function findMember(apiKey: ApiKey, session: number, chamber: "senate" | "assembly", memberId: number, tool: string): Promise<MemberFound> {
  const local = (await localGetMember(session, chamber, memberId)) as Obj | null;
  if (local) {
    // An older summary row's raw record lacks fullName and chamber (QA, 2026-12-13): fill them
    // from the row's own column and the chamber it was found under.
    const record: Obj = { ...local };
    if (record.fullName == null && record.person?.fullName == null) record.fullName = await localMemberFullName(session, chamber, memberId);
    if (record.chamber == null) record.chamber = chamber.toUpperCase();
    return { ok: true, record, from: "local" };
  }
  const other = chamber === "senate" ? "assembly" : "senate";
  if (await localGetMember(session, other, memberId)) {
    return { ok: false, message: `${tool}: member ${memberId} is in the ${other.toUpperCase()} in session ${session}, not the ${chamber.toUpperCase()}. Call again with chamber "${other}".` };
  }
  if (!apiKey) {
    const has = await localMemberSessions(chamber, memberId);
    return {
      ok: false,
      message: `${tool}: the local copy has no ${chamber} member ${memberId} in session ${session}` +
        (has?.length ? `; it has this member for session${has.length > 1 ? "s" : ""} ${has.join(", ")}.` : ", and there is no API key to ask the Senate's API. list_members or search_members gives member IDs."),
    };
  }
  try {
    return { ok: true, record: (await getMember(apiKey, session, memberId, chamber)) as unknown as Obj, from: "live" };
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 404) {
      return { ok: false, message: `${tool}: the Senate's API has no member ${memberId} in session ${session}. list_members or search_members gives member IDs.` };
    }
    throw err;
  }
}

/** The member as one short line of facts for an answer. */
export function memberHead(m: Obj, session: number): Obj {
  const entry = (m.sessionShortNameMap?.[String(session)] ?? [])[0] ?? {};
  return {
    memberId: m.memberId,
    fullName: m.fullName ?? m.person?.fullName ?? null,
    shortName: entry.shortName ?? m.shortName ?? null,
    chamber: m.chamber ? String(m.chamber).toLowerCase() : null,
    district: entry.districtCode ?? m.districtCode ?? null,
    ...(m.incumbent === false ? { incumbent: false } : {}),
  };
}
