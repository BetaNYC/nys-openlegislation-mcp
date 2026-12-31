/**
 * How one member voted across bills (#127), the "voter" role of get_member_bills.
 *
 * - Senate: the API's bill search reads each bill's roll calls, so it finds every bill with this member
 *   under a vote code. Checked 2026-12-31: it had all 180 bills on which the local copy's whole records show
 *   one senator voting nay. The search gives no roll call, so each bill on the page is then
 *   read on its own. The local copy is never used: it holds votes for a few hundred bills of a session.
 * - Assembly: BetaNYC's copy of the roll calls on nyassembly.gov, which has nearly every floor vote and only some
 *   committee votes. The answer counts both, and names the voters it could not match to a member.
 */
import { billSearchPath, getBillForVotes, LATEST_FIRST, votesOf } from "./bills.js";
import { apiFetch, billUrl, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";
import { queryCorpus, sessionOf } from "./db.js";
import { failure } from "./coverage.js";

type Obj = Record<string, any>;
export const VOTES = ["aye", "nay", "excused", "absent", "abstained"] as const;
export type Vote = (typeof VOTES)[number];
/** The API's vote codes, in the words of its own source (nysenate/OpenLegislation, BillVoteCode.java): ABS is
 * absent, ABD abstained, and AYEWR "aye w/r", aye with reservations. */
const SENATE_CODES: Record<Vote, string[]> = { aye: ["AYE", "AYEWR"], nay: ["NAY"], excused: ["EXC"], absent: ["ABS"], abstained: ["ABD"] };
/** nyassembly.gov's words. ER is not explained on the site, so it is never counted as one of these; the site has no
 * code for abstaining. */
const ASSEMBLY_CODES: Record<Vote, string[]> = { aye: ["Yes", "Aye"], nay: ["No", "Nay"], excused: ["Excused"], absent: ["Absent"], abstained: [] };
export const ASSEMBLY_WORDS = VOTES.filter((v) => ASSEMBLY_CODES[v].length > 0);
const inWords = (codes: Record<Vote, string[]>, code: string): string => VOTES.find((v) => codes[v].includes(code)) ?? code;

/** The most bills one page reads: each is a request. */
export const VOTER_MAX = 25;

export type VoteRow = { printNo: string; title: string | null; status: string | null; statusDate: string | null; url: string; votes: Array<{ date: string | null; where: "floor" | "committee"; committee?: string; vote: string; code: string }> };
export type MemberVotes = { items: VoteRow[]; total: number; bills_by_vote?: Record<string, number>; notes: string[] };

const senateTerm = (memberId: number, codes: string[], resolutions: boolean): string =>
  `(${codes.map((c) => `votes.items.memberVotes.items.${c}.items.memberId:${memberId}`).join(" OR ")})${resolutions ? "" : " AND billType.resolution:false"}`;

export async function senateVotes(apiKey: ApiKey, session: number, memberId: number, vote: Vote | undefined, resolutions: boolean, limit: number, offset: number): Promise<MemberVotes> {
  const year = sessionOf(session);
  const search = (codes: string[], size: number, from: number) => apiFetch<PaginatedResult<{ result: Obj }>>(
    buildUrl(billSearchPath(year), apiKey, { term: senateTerm(memberId, codes, resolutions), limit: size, offset: from, sort: LATEST_FIRST }));
  const page = await search(vote ? SENATE_CODES[vote] : ["\\*"], limit, offset);
  const notes: string[] = [];
  const unread: string[] = [];
  const items = await Promise.all((page.items ?? []).map(async ({ result: b }): Promise<VoteRow> => {
    const row: VoteRow = { printNo: b.printNo ?? b.basePrintNo, title: b.title ?? null, status: b.status?.statusDesc ?? null, statusDate: b.status?.actionDate ?? null, url: billUrl(b.session ?? year, b.basePrintNo), votes: [] };
    try {
      for (const v of votesOf(await getBillForVotes(apiKey, year, b.basePrintNo)).items as Obj[]) {
        for (const [code, group] of Object.entries((v.memberVotes?.items ?? {}) as Record<string, Obj>)) {
          if (!(group?.items ?? []).some((m: Obj) => m.memberId === memberId)) continue;
          const floor = v.voteType !== "COMMITTEE";
          row.votes.push({ date: v.voteDate ?? null, where: floor ? "floor" : "committee", ...(!floor && v.committee?.name ? { committee: v.committee.name } : {}), vote: inWords(SENATE_CODES, code), code });
        }
      }
      row.votes.sort((x, y) => String(x.date).localeCompare(String(y.date)));
    } catch (err) {
      unread.push(`${row.printNo} (${failure(err)})`);
    }
    return row;
  }));
  if (unread.length) notes.push(`The votes on ${unread.join(", ")} could not be read just now, so votes is empty there: get_bill_votes has them.`);
  if (vote || offset) return { items, total: page.total ?? items.length, notes };
  // A count that fails never costs the page, which was read.
  const counts = await Promise.allSettled(VOTES.map(async (v) => (await search(SENATE_CODES[v], 1, 0)).total ?? 0));
  const by = Object.fromEntries(counts.flatMap((c, i) => (c.status === "fulfilled" ? [[VOTES[i], c.value]] : [])));
  const missing = VOTES.filter((_, i) => counts[i].status === "rejected");
  if (missing.length) notes.push(`How many bills for ${missing.join(", ")} could not be read just now, so bills_by_vote leaves ${missing.length === 1 ? "it" : "them"} out: that is not zero. Ask again later.`);
  return { items, total: page.total ?? items.length, ...(Object.keys(by).length ? { bills_by_vote: by } : {}), notes };
}

/** How much of the Assembly's voting the copy holds for a session: bills with a floor or committee result
 * in their history, and how many of those have a roll call here. Counted again when the copy is
 * written to while it is open (a sync), which data_version tells. */
type Coverage = { floor: { bills: number; with_votes: number }; committee: { bills: number; with_votes: number } };
const coverageOf = new WeakMap<object, Map<string, Coverage>>();
function coverage(db: any, year: number): Coverage {
  const key = `${db.pragma("data_version", { simple: true })}:${year}`;
  let bySession = coverageOf.get(db);
  if (!bySession) coverageOf.set(db, (bySession = new Map()));
  const known = bySession.get(key);
  if (known) return known;
  const count = (texts: string[], kind: string): { bills: number; with_votes: number } => db.prepare(`WITH acted AS (
      SELECT DISTINCT b.base_print_no AS p FROM bills b, json_each(b.raw_json, '$.actions.items') a
      WHERE b.session_year = ? AND substr(b.print_no, 1, 1) IN ('S', 'A') AND json_extract(a.value, '$.chamber') = 'ASSEMBLY'
        AND (${texts.map(() => "json_extract(a.value, '$.text') LIKE ?").join(" OR ")}))
    SELECT COUNT(*) AS bills, COALESCE(SUM(EXISTS (SELECT 1 FROM assembly_votes v WHERE v.session_year = ? AND v.kind = ? AND v.print_no = acted.p)), 0) AS with_votes FROM acted`)
    .get(year, ...texts, year, kind);
  const out = { floor: count(["PASSED ASSEMBLY%", "REPASSED ASSEMBLY%", "LOST%"], "floor"), committee: count(["REPORTED%", "RULES REPORT%", "HELD FOR CONSIDERATION%", "DEFEATED IN%"], "committee") };
  bySession.clear();
  bySession.set(key, out);
  return out;
}

/** "Carroll RC" and "CARROLL R": the surname, and the initials after it. */
function nameParts(s: string): { surname: string; initials: string } {
  const m = /^(.*?)(?:\s+([A-Z]{1,2}))?$/.exec(s.toUpperCase().replace(/[^A-Z' -]/g, "").trim())!;
  return { surname: m[1], initials: m[2] ?? "" };
}

export type AssemblyMemberVotes = MemberVotes & { coverage: Coverage; not_matched: Array<{ name: string; votes: number }>; /** Names counted as this member's by surname and first initial. */ by_initial: string[]; speaker: boolean; read: { from: string; to: string } };

/** Whether nyassembly.gov's leadership page names this member the Speaker. */
const isSpeaker = (db: any, shortName: string | null): boolean =>
  (db.prepare("SELECT name FROM assembly_leadership WHERE title = 'Speaker' AND removed = 0 ORDER BY version DESC LIMIT 1").all() as Obj[])
    .some((r) => nameParts(String(r.name ?? "").split(/\s+/).at(-1)!).surname === nameParts(shortName ?? "").surname);

/** An Assembly member's votes from the copy of nyassembly.gov. Null when the copy has none for the session. */
export function assemblyVotesOf(session: number, memberId: number, shortName: string | null, vote: Vote | undefined, limit: number, offset: number): Promise<AssemblyMemberVotes | null> {
  return queryCorpus((db) => {
    const year = sessionOf(session);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assembly_vote_members'").get()) return null;
    const read = db.prepare("SELECT MIN(read_at) AS 'from', MAX(read_at) AS 'to' FROM assembly_votes WHERE session_year = ?").get(year) as { from: string | null; to: string | null };
    if (!read.from) return null;
    const loose = db.prepare("SELECT name, COUNT(*) AS votes FROM assembly_vote_members WHERE session_year = ? AND member_id IS NULL GROUP BY name ORDER BY votes DESC").all(year) as Array<{ name: string; votes: number }>;
    // The site prints "Carroll RC" for the roster's CARROLL R. Such a name is this member's only when no one else
    // in the Assembly that session has the surname and initials that fit it.
    const roster = (db.prepare("SELECT DISTINCT member_id AS id, short_name AS name FROM members WHERE session_year = ? AND chamber = 'ASSEMBLY'").all(year) as Array<{ id: number; name: string | null }>)
      .map((r) => ({ id: r.id, ...nameParts(r.name ?? "") }));
    const fits = (printed: string) => {
      const x = nameParts(printed);
      return roster.filter((r) => r.surname === x.surname && (x.initials.startsWith(r.initials) || r.initials.startsWith(x.initials)));
    };
    const mayBeMine = loose.filter((r) => fits(r.name).some((x) => x.id === memberId)).map((r) => r.name);
    const by_initial = mayBeMine.filter((n) => nameParts(n).initials !== "" && new Set(fits(n).map((x) => x.id)).size === 1);
    // The Speaker's own floor votes are printed as "Mr. Speaker", so they are named, and not counted.
    const speaker = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assembly_leadership'").get()) && isSpeaker(db, shortName);
    const mineArgs = [year, memberId, JSON.stringify(by_initial)];
    const mine = `FROM assembly_vote_members m JOIN assembly_votes v USING (session_year, print_no, kind, seq) WHERE m.session_year = ? AND (m.member_id = ? OR (m.member_id IS NULL AND m.name IN (SELECT value FROM json_each(?))))`;
    const codes = vote ? ASSEMBLY_CODES[vote] : [];
    const only = codes.length ? ` AND m.vote IN (${codes.map(() => "?").join(",")})` : "";
    const total = (db.prepare(`SELECT COUNT(DISTINCT m.print_no) AS n ${mine}${only}`).get(...mineArgs, ...codes) as Obj).n as number;
    const page = db.prepare(`SELECT m.print_no AS p, MAX(v.vote_date) AS d ${mine}${only} GROUP BY m.print_no ORDER BY d DESC, m.print_no LIMIT ? OFFSET ?`).all(...mineArgs, ...codes, limit, offset) as Obj[];
    const all = db.prepare(`SELECT v.vote_date, v.kind, v.committee, m.vote ${mine} AND m.print_no = ? ORDER BY v.vote_date, v.kind, v.seq`);
    const bill = db.prepare("SELECT raw_json FROM bills WHERE session_year = ? AND base_print_no = ? LIMIT 1");
    const items = page.map(({ p }): VoteRow => {
      const b = JSON.parse((bill.get(year, p) as Obj | undefined)?.raw_json ?? "{}") as Obj;
      return {
        printNo: b.printNo ?? p, title: b.title ?? null, status: b.status?.statusDesc ?? null, statusDate: b.status?.actionDate ?? null, url: billUrl(year, p),
        votes: (all.all(...mineArgs, p) as Obj[]).map((v) => ({ date: v.vote_date ?? null, where: v.kind, ...(v.committee ? { committee: v.committee } : {}), vote: inWords(ASSEMBLY_CODES, v.vote), code: v.vote })),
      };
    });
    // Bills, not votes: a floor "Yes" and a committee "Aye" on one bill are one bill under aye.
    const billsBy = new Map<string, Set<string>>(ASSEMBLY_WORDS.map((v) => [v, new Set<string>()]));
    if (!vote && !offset) {
      for (const r of db.prepare(`SELECT DISTINCT m.vote AS code, m.print_no AS p ${mine}`).all(...mineArgs) as Obj[]) {
        const word = inWords(ASSEMBLY_CODES, r.code);
        if (!billsBy.has(word)) billsBy.set(word, new Set());
        billsBy.get(word)!.add(r.p);
      }
    }
    const not_matched = loose.filter((r) => !by_initial.includes(r.name) && ((speaker && /speaker/i.test(r.name)) || mayBeMine.includes(r.name)));
    return { items, total, ...(!vote && !offset ? { bills_by_vote: Object.fromEntries([...billsBy].map(([word, bills]) => [word, bills.size])) } : {}), notes: [], coverage: coverage(db, year), not_matched, by_initial, speaker, read: { from: read.from, to: read.to! } };
  });
}
