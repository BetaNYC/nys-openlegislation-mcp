/**
 * What BetaNYC did to one answer (#52), for its source line. about_data (DATA-SOURCES.json, the
 * "live" and "corpus" sources) has the full list for every tool; an answer names only the parts
 * that apply to it, read from the answer itself. test/changes.test.js keeps the two in agreement.
 */
import type { ChangedByBetanyc } from "./betanyc-tools.js";

type Obj = Record<string, any>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** Each thing BetaNYC may do to an answer, as the source line says it. */
export const DID = {
  // Additions: no value the Senate gives is changed.
  totals: "paging totals",
  links: "links to nysenate.gov",
  noLink: "an empty nysenate_url, as BetaNYC has checked no link for this kind of law document",
  emptyVotes: "an empty vote list, as the API gave none",
  assemblyVotes: "the Assembly's votes from nyassembly.gov",
  assemblyMemo: "the Assembly sponsor's memo from nyassembly.gov",
  filled: "a chamber or name the record lacks",
  notes: "notes under betanyc",
  // Left out, to keep the answer small.
  fields: "some fields are left out",
  parts: "long text is given in parts",
  levels: "only some levels of the law are shown",
  lists: "some lists are cut",
  // Other changes.
  asked: "only the part asked for is shown",
  asOf: "member records are read as of the session asked",
  meetings: "one committee's meetings are picked out of the Senate's list, one row for each meeting",
  committee: "BetaNYC picked out the bills now in one committee",
  votes: "BetaNYC picked this member's votes out of each bill's roll calls",
  // Answers put together from several records.
  passages: "BetaNYC picked out the passages and cut them short",
  profile: "BetaNYC put this profile together from the member, committee and bill records",
  schedule: "BetaNYC lists the committee meetings from the Senate's agendas by day",
  events: "BetaNYC put these events together from the bill, agenda, calendar and transcript records",
} as const;
export type Did = keyof typeof DID;

const ADDED: Did[] = ["totals", "links", "noLink", "emptyVotes", "assemblyVotes", "assemblyMemo", "filled", "notes"];
const SMALLER: Did[] = ["fields", "parts", "levels", "lists"];

/** What the answer itself shows BetaNYC did to it. */
export function didTo(payload: unknown): Set<Did> {
  const did = new Set<Did>();
  if (!isObj(payload)) return did;
  const items: Obj[] = Array.isArray(payload.items) ? payload.items.filter(isObj) : [];
  const records = [payload, ...items, ...items.map((i) => i.result).filter(isObj)];
  if (typeof payload.total === "number") did.add("totals");
  if (records.some((r) => [r.url, r.nysenate_url].some((u) => typeof u === "string" && u.startsWith("https://www.nysenate.gov/")))) did.add("links");
  else if (records.some((r) => r.nysenate_url === null)) did.add("noLink");
  if (records.some((r) => isObj(r.betanyc))) did.add("notes");
  if (records.some((r) => isObj(r.betanyc) && r.betanyc.filled)) did.add("filled");
  const b: Obj = isObj(payload.betanyc) ? payload.betanyc : {};
  if (b.assembly_memo) did.add("assemblyMemo");
  if (items.some((i) => isObj(i.betanyc) && String(i.betanyc.source ?? "").includes("nyassembly.gov"))) did.add("assemblyVotes");
  if (b.rows || b.left_out || b.members || b.slim || b.documents_note) did.add("fields");
  const page = b.text_page;
  if (isObj(page) && (page.text_offset > 0 || page.next_text_offset !== null)) did.add("parts");
  if (typeof b.depth_total === "number" && b.depth_shown < b.depth_total) did.add("levels");
  if (b.cut) did.add("lists");
  if (b.shown) did.add("asked");
  return did;
}

const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

function said(did: Set<Did>): string {
  const of = (keys: Did[]) => keys.filter((k) => did.has(k)).map((k) => DID[k]);
  const added = of(ADDED);
  const smaller = of(SMALLER);
  const rest = of((Object.keys(DID) as Did[]).filter((k) => !ADDED.includes(k) && !SMALLER.includes(k)));
  return [
    added.length ? `BetaNYC added ${list(added)}, which change no value` : "",
    smaller.length ? `to keep the answer small, ${list(smaller)}` : "",
    ...rest,
  ].filter(Boolean).join("; ");
}

/** The source line's words for a live answer. `also`: what the answer itself cannot show. */
export function liveChanges(payload: unknown, also: Did[] = []): ChangedByBetanyc {
  const what = said(new Set([...didTo(payload), ...also]));
  return {
    kind: "modified-by-betanyc",
    detail: "passed on as the Senate's Open Legislation API returns it" +
      (what ? `; ${what}` : ", without the wrapper the API puts around each answer"),
  };
}

/** The source line's words for an answer from the local copy. `search`: BetaNYC's own search found
 * and ordered the results. A list is in the copy's order, not the Senate's. */
export function localChanges(payload: unknown, also: Did[] = [], search = false): ChangedByBetanyc {
  const what = said(new Set([...didTo(payload), ...also]));
  const isList = isObj(payload) && Array.isArray(payload.items);
  return {
    kind: "modified-by-betanyc",
    detail: "a copy of the Senate's Open Legislation data that BetaNYC saved and indexed on this machine" +
      (search ? "; the search and the order of its results are BetaNYC's own, not the Senate's" : isList ? "; the order of this list is BetaNYC's own, not the Senate's" : "") +
      (what ? `; ${what}` : ""),
  };
}
