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

/** Letters without accents, and no Jr., Sr., II, III or IV at the end. */
const plain = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s,]+(?:jr|sr|ii|iii|iv)\.?\s*$/i, "");
/** "Carroll RC" and "CARROLL R": the surname, and the initials after it. */
function nameParts(s: string): { surname: string; initials: string } {
  const m = /^(.*?)(?:\s+([A-Z]{1,2}))?$/.exec(plain(s).toUpperCase().replace(/[^A-Z' -]/g, "").trim())!;
  return { surname: m[1], initials: m[2] ?? "" };
}

export type AssemblyMemberVotes = MemberVotes & { coverage: Coverage; not_matched: Array<{ name: string; votes: number }>; /** Names counted as this member's by surname and initials. */ by_initial: string[]; /** Null: who was Speaker that session is not confirmed. */ speaker: boolean | null; read: { from: string; to: string } };

type Seat = { id: number; name: string | null; full: string | null };
/** "Carl E. Heastie" and "Carl Heastie" are one name; "John Heastie" is another. */
const fullKey = (s: string | null): string => plain(s ?? "").toLowerCase().split(/[^a-z'-]+/).filter((w) => w.length > 1).join(" ");
/** The member nyassembly.gov's leadership page named Speaker in a session. Null when the page was not read in that
 * session, or its name is not exactly one member's: a new Legislature can choose a new Speaker. */
function speakerOf(db: any, year: number, roster: Seat[]): number | null {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assembly_leadership'").get()) return null;
  const lastRead = (db.prepare("SELECT value FROM sync_state WHERE key = 'fetched_at_assembly_leadership'").get() as Obj | undefined)?.value;
  const readThen = [lastRead, ...(db.prepare("SELECT DISTINCT observed_at AS at FROM assembly_leadership").all() as Obj[]).map((r) => r.at)]
    .some((at) => at && sessionOf(Number(String(at).slice(0, 4))) === year);
  if (!readThen) return null;
  // The latest version of each key as of that session's end.
  const named = db.prepare(`SELECT t.name FROM assembly_leadership t WHERE t.title = 'Speaker' AND t.removed = 0 AND t.name IS NOT NULL
    AND t.version = (SELECT MAX(version) FROM assembly_leadership u WHERE u.key = t.key AND u.observed_at < ?)`).all(`${year + 2}-01-01`) as Obj[];
  const ids = new Set(roster.filter((m) => named.some((r) => fullKey(r.name) === fullKey(m.full))).map((m) => m.id));
  return named.length === 1 && ids.size === 1 ? [...ids][0] : null;
}

/** An Assembly member's votes from the copy of nyassembly.gov. Null when the copy has none for the session. */
export function assemblyVotesOf(session: number, memberId: number, vote: Vote | undefined, limit: number, offset: number): Promise<AssemblyMemberVotes | null> {
  return queryCorpus((db) => {
    const year = sessionOf(session);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assembly_vote_members'").get()) return null;
    const read = db.prepare("SELECT MIN(read_at) AS 'from', MAX(read_at) AS 'to' FROM assembly_votes WHERE session_year = ?").get(year) as { from: string | null; to: string | null };
    if (!read.from) return null;
    const loose = db.prepare("SELECT name, COUNT(*) AS votes FROM assembly_vote_members WHERE session_year = ? AND member_id IS NULL GROUP BY name ORDER BY votes DESC").all(year) as Array<{ name: string; votes: number }>;
    // The site prints "Carroll RC" for the roster's CARROLL R. Such a name is this member's only when no one else
    // in the Assembly that session could be meant: a member listed by surname alone could be.
    const seats = db.prepare("SELECT DISTINCT member_id AS id, short_name AS name, full_name AS full FROM members WHERE session_year = ? AND chamber = 'ASSEMBLY'").all(year) as Seat[];
    const roster = seats.map((r) => ({ id: r.id, full: r.full, ...nameParts(r.name ?? "") }));
    const couldBe = (printed: string) => {
      const x = nameParts(printed);
      const same = roster.filter((r) => r.surname === x.surname);
      const fit = same.filter((r) => x.initials.startsWith(r.initials) || r.initials.startsWith(x.initials));
      return fit.length ? fit : same; // initials that fit no one: any of them
    };
    const mayBeMine = loose.filter((r) => couldBe(r.name).some((x) => x.id === memberId)).map((r) => r.name);
    const by_initial = mayBeMine.filter((n) => {
      const [first, ...others] = couldBe(n);
      const { initials } = nameParts(n);
      return initials !== "" && !others.length && (first.initials || plain(first.full ?? "").toUpperCase())[0] === initials[0];
    });
    // The Speaker's own floor votes are printed as "Mr. Speaker", so they are named, and not counted.
    const speakerId = speakerOf(db, year, seats);
    const speaker = speakerId === null ? null : speakerId === memberId;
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
    const not_matched = loose.filter((r) => !by_initial.includes(r.name) && ((speaker !== false && /speaker/i.test(r.name)) || mayBeMine.includes(r.name)));
    return { items, total, ...(!vote && !offset ? { bills_by_vote: Object.fromEntries([...billsBy].map(([word, bills]) => [word, bills.size])) } : {}), notes: [], coverage: coverage(db, year), not_matched, by_initial, speaker, read: { from: read.from, to: read.to! } };
  });
}
