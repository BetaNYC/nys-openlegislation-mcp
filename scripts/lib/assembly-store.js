// scripts/lib/assembly-store.js
//
// Assembly votes and sponsor memos from nyassembly.gov bill pages, in the local corpus (#95, #96;
// part of #85). The Senate's Open Legislation API carries neither: its votes are the Senate's
// only, and its memos are for Senate bills only (bills.html: "Only available for senate bills").
//
// Tables (created by ensureAssemblyTables; additive, so an older copy still opens):
//
//   assembly_bill_reads   one row per bill page read: when, from which URL, a hash of the API
//                         record it was read for (api_hash: whether the API's bill changed since),
//                         a hash of the parsed page, and which sections the page held. A bill
//                         with a row here and no votes is a bill nyassembly.gov showed no
//                         Assembly votes for, which is not the same as a bill never read.
//                         tried_at: when a page read before was last asked for again and gave
//                         nothing usable (read_at is a read that worked).
//   assembly_votes        one row per vote: kind 'floor' or 'committee', seq (its order on the
//                         page), committee and chair (committee votes), vote_date (ISO), yeas and
//                         nays as the caption prints them (AYE/NAY for a committee, YEA/NAY on the
//                         floor), action (committee), label (floor, e.g. "Assembly Vote"),
//                         read_at, source_url and record_hash (recordHash of the parsed vote).
//   assembly_vote_members one row per member in a vote, in page order: name as the site prints it
//                         (a short name cut at 15 characters), vote as the site prints it (Yes,
//                         No, ER on the floor; Aye, Nay, Excused... in committee; ER is not
//                         defined on the site and is not mapped), remote (the site's ‡, "voting
//                         via videoconference"), and member_id when exactly one Assembly member of
//                         that session in the members table has that short name (first 15
//                         characters, without case); otherwise null.
//   assembly_memos        the sponsor's memo of an Assembly bill: its text with line breaks,
//                         headings_json (the bold-underlined headings in order), read_at,
//                         source_url and hash.
//
// Print numbers are stored as the API keys bills (base print number, no zero padding: A6453),
// and session_year is the odd year a session starts, so rows join to bills.

import { recordHash } from "../assembly/html.js";
import { ensureColumn } from "./corpus-schema.js";
import { nyDate, sessionYearOf } from "./session-clock.js";

export const ASSEMBLY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS assembly_bill_reads (
    session_year INTEGER NOT NULL,
    print_no     TEXT NOT NULL,
    read_at      TEXT NOT NULL,
    source_url   TEXT NOT NULL,
    api_hash     TEXT,
    page_hash    TEXT,
    sections     TEXT,
    tried_at     TEXT,
    PRIMARY KEY (session_year, print_no)
  );

  CREATE TABLE IF NOT EXISTS assembly_votes (
    session_year INTEGER NOT NULL,
    print_no     TEXT NOT NULL,
    kind         TEXT NOT NULL CHECK (kind IN ('floor', 'committee')),
    seq          INTEGER NOT NULL,
    committee    TEXT,
    chair        TEXT,
    vote_date    TEXT,
    yeas         INTEGER,
    nays         INTEGER,
    action       TEXT,
    label        TEXT,
    read_at      TEXT NOT NULL,
    source_url   TEXT NOT NULL,
    record_hash  TEXT NOT NULL,
    PRIMARY KEY (session_year, print_no, kind, seq)
  );

  CREATE TABLE IF NOT EXISTS assembly_vote_members (
    session_year INTEGER NOT NULL,
    print_no     TEXT NOT NULL,
    kind         TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    position     INTEGER NOT NULL,
    name         TEXT NOT NULL,
    vote         TEXT NOT NULL,
    remote       INTEGER NOT NULL DEFAULT 0,
    member_id    INTEGER,
    PRIMARY KEY (session_year, print_no, kind, seq, position)
  );

  CREATE TABLE IF NOT EXISTS assembly_memos (
    session_year  INTEGER NOT NULL,
    print_no      TEXT NOT NULL,
    text          TEXT NOT NULL,
    headings_json TEXT NOT NULL,
    read_at       TEXT NOT NULL,
    source_url    TEXT NOT NULL,
    hash          TEXT NOT NULL,
    PRIMARY KEY (session_year, print_no)
  );
`;

/** Create the Assembly tables when a corpus lacks them (idempotent). */
export function ensureAssemblyTables(db) {
  db.exec(ASSEMBLY_SCHEMA);
  ensureColumn(db, "assembly_bill_reads", "tried_at", "TEXT"); // a copy from before schema 6
}

/** Note when a bill's page was asked for and gave nothing usable (a page that worked has its read_at).
 * Never for a refusal, which changes nothing. Kept as UTC; an older time never replaces a newer one. */
export function markPageTried(db, session, printNo, at) {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return;
  db.prepare("UPDATE assembly_bill_reads SET tried_at = max(coalesce(tried_at, ''), ?) WHERE session_year = ? AND print_no = ?").run(new Date(time).toISOString(), sessionOf(session), basePrint(printNo));
}

/** The odd year a session starts (API Conventions, "Session years"). */
export const sessionOf = (year) => {
  const n = Number(year);
  return Number.isInteger(n) ? sessionYearOf(n) : n;
};

/** "A06453", "a6453", "A6453B" -> "A6453" (the API's base print number); null if not A or S. */
export function basePrint(printNo) {
  const m = /^([AS])0*(\d{1,5})[A-Z]?$/i.exec(String(printNo ?? "").replace(/\s+/g, ""));
  return m ? `${m[1].toUpperCase()}${m[2]}` : null;
}

/** "A6453" -> "A06453", as the site writes print numbers. */
export const sitePrint = (printNo) => {
  const b = basePrint(printNo);
  return b ? `${b[0]}${b.slice(1).padStart(5, "0")}` : null;
};

const itemsOf = (block) => (Array.isArray(block?.items) ? block.items : []);
const mentionsAssembly = (s) => typeof s === "string" && s.toUpperCase().includes("ASSEMBLY");

/**
 * The API record shows the bill in the Assembly: an Assembly bill, or an Assembly status,
 * milestone (IN_ASSEMBLY_COMM, ASSEMBLY_FLOOR, PASSED_ASSEMBLY) or action. The same test as the
 * server's hasAssemblyAction / isAssemblyBill (src/assembly.ts); a test keeps them in step.
 */
export function showsAssemblyAction(bill) {
  if (!bill) return false;
  const chamber = bill.billType?.chamber;
  if (typeof chamber === "string" && chamber.toUpperCase() === "ASSEMBLY") return true;
  if (typeof chamber !== "string" && String(bill.basePrintNo ?? "").toUpperCase().startsWith("A")) return true;
  return (
    mentionsAssembly(bill.status?.statusType) ||
    itemsOf(bill.milestones).some((m) => mentionsAssembly(m?.statusType)) ||
    itemsOf(bill.actions).some((a) => String(a?.chamber ?? "").toUpperCase() === "ASSEMBLY")
  );
}

/** The bill passed the Assembly: a PASSED_ASSEMBLY status or milestone. A summary row (no
 * milestones) can still say so in its status; one that has moved on (to the governor) cannot,
 * so a backfill from summary rows undercounts, as the design notes warn. */
export function passedAssembly(bill) {
  if (!bill) return false;
  return bill.status?.statusType === "PASSED_ASSEMBLY" || itemsOf(bill.milestones).some((m) => m?.statusType === "PASSED_ASSEMBLY");
}

/** Whether the bill is an Assembly bill (its page carries the sponsor's memo). */
export function isAssemblyBill(bill, printNo) {
  const chamber = bill?.billType?.chamber;
  if (typeof chamber === "string") return chamber.toUpperCase() === "ASSEMBLY";
  return String(basePrint(printNo) ?? "").startsWith("A");
}

/**
 * A hash of the parts of the API's bill record that say where it stands: status, milestones,
 * actions, active version and the versions there are. A bill whose hash is unchanged since its
 * page was read has nothing new for the page to show, unless the site posted something late.
 */
export function apiHash(bill) {
  return recordHash({
    status: bill?.status ?? null,
    milestones: itemsOf(bill?.milestones),
    actions: itemsOf(bill?.actions).map((a) => [a?.date, a?.chamber, a?.text]),
    activeVersion: bill?.activeVersion ?? null,
    versions: Object.keys(bill?.amendments?.items ?? {}),
  });
}

/** Short name -> member_id for one session's Assembly members, only where the cut name is unique. */
export function memberMatcher(db, session) {
  let rows = [];
  try {
    rows = db.prepare("SELECT member_id, short_name FROM members WHERE session_year = ? AND chamber = 'ASSEMBLY'").all(session);
  } catch {
    rows = [];
  }
  const ids = new Map();
  for (const r of rows) {
    if (!r.short_name) continue;
    const key = String(r.short_name).toUpperCase().slice(0, 15).trim();
    if (!ids.has(key)) ids.set(key, new Set());
    ids.get(key).add(r.member_id);
  }
  return (name) => {
    const set = ids.get(String(name ?? "").toUpperCase().slice(0, 15).trim());
    return set && set.size === 1 ? [...set][0] : null;
  };
}

/**
 * Write one parsed bill page, whole, in one transaction: the bill's earlier votes, members and
 * memo are replaced, so a re-read never duplicates a row. Call it only after the page parsed
 * (the parse contract), so a bad page writes nothing.
 * @param {object} db better-sqlite3 handle
 * @param {{ printNo: string, session: number, url: string, readAt: string, page: object,
 *           apiHash?: string|null }} r
 * @returns {{ votes: number, members: number, matched: number, memo: boolean }}
 */
export function writeBillPage(db, r) {
  const printNo = basePrint(r.printNo);
  if (!printNo) throw new Error(`not an A or S print number: ${r.printNo}`);
  const session = sessionOf(r.session);
  const match = memberMatcher(db, session);
  const page = r.page;
  const stats = { votes: 0, members: 0, matched: 0, memo: false };

  const del = (table) => db.prepare(`DELETE FROM ${table} WHERE session_year = ? AND print_no = ?`).run(session, printNo);
  const insVote = db.prepare(`INSERT INTO assembly_votes
    (session_year, print_no, kind, seq, committee, chair, vote_date, yeas, nays, action, label, read_at, source_url, record_hash)
    VALUES (@session_year, @print_no, @kind, @seq, @committee, @chair, @vote_date, @yeas, @nays, @action, @label, @read_at, @source_url, @record_hash)`);
  const insMember = db.prepare(`INSERT INTO assembly_vote_members
    (session_year, print_no, kind, seq, position, name, vote, remote, member_id)
    VALUES (@session_year, @print_no, @kind, @seq, @position, @name, @vote, @remote, @member_id)`);
  const upMemo = db.prepare(`INSERT INTO assembly_memos (session_year, print_no, text, headings_json, read_at, source_url, hash)
    VALUES (@session_year, @print_no, @text, @headings_json, @read_at, @source_url, @hash)
    ON CONFLICT(session_year, print_no) DO UPDATE SET text=excluded.text, headings_json=excluded.headings_json,
      read_at=excluded.read_at, source_url=excluded.source_url, hash=excluded.hash`);
  const upRead = db.prepare(`INSERT INTO assembly_bill_reads (session_year, print_no, read_at, source_url, api_hash, page_hash, sections)
    VALUES (@session_year, @print_no, @read_at, @source_url, @api_hash, @page_hash, @sections)
    ON CONFLICT(session_year, print_no) DO UPDATE SET read_at=excluded.read_at, source_url=excluded.source_url,
      api_hash=excluded.api_hash, page_hash=excluded.page_hash, sections=excluded.sections`);

  const base = { session_year: session, print_no: printNo, read_at: r.readAt, source_url: r.url };
  const votes = [
    ...(page.committeeVotes ?? []).map((v) => ({ kind: "committee", v })),
    ...(page.floorVotes ?? []).map((v) => ({ kind: "floor", v })),
  ];

  db.transaction(() => {
    // Votes are replaced only when the page carried their section; a page read without it keeps
    // what an earlier read stored.
    if (page.committeeVotes || page.floorVotes) {
      del("assembly_vote_members");
      del("assembly_votes");
    }
    const seqs = { committee: 0, floor: 0 };
    for (const { kind, v } of votes) {
      const seq = seqs[kind]++;
      insVote.run({
        ...base, kind, seq,
        committee: kind === "committee" ? v.committee : null,
        chair: kind === "committee" ? v.chair : null,
        vote_date: v.date,
        yeas: kind === "committee" ? v.ayes : v.yeas,
        nays: v.nays,
        action: kind === "committee" ? v.action : null,
        label: kind === "floor" ? v.label : null,
        record_hash: recordHash(v),
      });
      stats.votes++;
      v.members.forEach((m, position) => {
        const member_id = match(m.name);
        insMember.run({ session_year: session, print_no: printNo, kind, seq, position, name: m.name, vote: m.vote, remote: m.remote ? 1 : 0, member_id });
        stats.members++;
        if (member_id !== null) stats.matched++;
      });
    }
    if (page.memo) {
      upMemo.run({ ...base, text: page.memo.text, headings_json: JSON.stringify(page.memo.headings), hash: recordHash(page.memo) });
      stats.memo = true;
    }
    upRead.run({
      ...base,
      api_hash: r.apiHash ?? null,
      page_hash: recordHash({ committeeVotes: page.committeeVotes, floorVotes: page.floorVotes, memo: page.memo }),
      sections: JSON.stringify(page.sections ?? []),
    });
  })();
  return stats;
}

/** The read row for a bill, or null. */
export function lastRead(db, session, printNo) {
  return db.prepare("SELECT * FROM assembly_bill_reads WHERE session_year = ? AND print_no = ?").get(sessionOf(session), basePrint(printNo)) ?? null;
}

const DAY_MS = 86_400_000;

/**
 * Whether a bill needs its page read: never read, its API record changed since (api_hash), or
 * read more than `skipDays` ago.
 */
export function needsRead(read, hash, now, skipDays) {
  if (!read) return true;
  if (hash && read.api_hash !== hash) return true;
  const at = Date.parse(read.read_at);
  return !Number.isFinite(at) || now.getTime() - at > skipDays * DAY_MS;
}

/**
 * The bills to read, in order, each { printNo, session, bill, apiHash }.
 *  - mode "changed": bills the sync touched since `since` (bills.last_updated, which sync.js sets
 *    to the time it stored the bill, UTC ISO) whose API record shows the bill in the Assembly.
 *  - mode "backfill": the session's bills that passed the Assembly, in print-number order, so a
 *    run with --limit picks up where the last one stopped (bills already read are skipped).
 * Bills read within `skipDays` whose API record has not changed are left out.
 */
export function selectBills(db, { mode, since, session, now = new Date(), skipDays }) {
  let rows;
  if (mode === "changed") {
    rows = db.prepare("SELECT session_year, print_no, raw_json FROM bills WHERE last_updated >= ? ORDER BY last_updated, session_year, print_no").all(since);
  } else if (mode === "backfill") {
    rows = db.prepare("SELECT session_year, print_no, raw_json FROM bills WHERE session_year = ? AND raw_json LIKE '%PASSED_ASSEMBLY%'").all(sessionOf(session));
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
  const out = [];
  for (const row of rows) {
    const printNo = basePrint(row.print_no);
    if (!printNo) continue; // resolutions and other bill types have no page of this form
    let bill;
    try {
      bill = JSON.parse(row.raw_json);
    } catch {
      continue;
    }
    if (mode === "changed" ? !showsAssemblyAction(bill) : !passedAssembly(bill)) continue;
    const hash = apiHash(bill);
    if (!needsRead(lastRead(db, row.session_year, printNo), hash, now, skipDays)) continue;
    out.push({ printNo, session: sessionOf(row.session_year), bill, apiHash: hash });
  }
  if (mode === "backfill") out.sort((a, b) => a.printNo[0].localeCompare(b.printNo[0]) || Number(a.printNo.slice(1)) - Number(b.printNo.slice(1)));
  return out;
}

/** How far back a missing floor transcript is looked for (#203). Files have come up to 173 days late; the
 * two weeks more give every day a look after its 180th day, whatever week it was last asked in. */
export const LATE_TRANSCRIPT_DAYS = 194;

/**
 * The bills whose pages can show a late floor transcript's link (#203): for each Assembly floor vote day
 * of the last `lookBackDays` that no transcript link is known for, the bill of that day asked for longest
 * ago, in the shape selectBills gives, with `days`, the days it stands for. The next week another bill of
 * the day stands for it, also after a page that failed. A page can show other days too, which may then be
 * covered twice; a day never waits for another day's bill.
 * A day is left alone when a page of one of its bills was asked for in the last week, read or not, so it is
 * picked once a week however often this runs. The day asked for longest ago comes first, so pages that
 * fail slowly never keep the others from their turn. The audit passes `waitDays: 0`, for every day that
 * can be found at all. Only reads the corpus; its Assembly tables must exist.
 */
export function selectLateTranscriptBills(db, { now = new Date(), lookBackDays = LATE_TRANSCRIPT_DAYS, waitDays = 6.5 } = {}) {
  const tried = db.prepare("SELECT 1 FROM pragma_table_info('assembly_bill_reads') WHERE name = 'tried_at'").get() ? "max(r.read_at, coalesce(r.tried_at, ''))" : "r.read_at";
  const rows = db.prepare(`
    SELECT DISTINCT v.session_year, v.print_no, v.vote_date, ${tried} AS asked_at, b.raw_json
    FROM assembly_votes v JOIN assembly_bill_reads r USING (session_year, print_no) JOIN bills b USING (session_year, print_no)
    WHERE v.kind = 'floor' AND v.vote_date >= ? AND NOT EXISTS (SELECT 1 FROM assembly_transcripts t WHERE t.date = v.vote_date)
    ORDER BY MAX(${tried}) OVER (PARTITION BY v.vote_date), v.vote_date, asked_at, v.print_no
  `).all(new Date(Date.parse(nyDate(now)) - lookBackDays * DAY_MS).toISOString().slice(0, 10)); // whole days from the New York date
  const lately = now.getTime() - waitDays * DAY_MS; // a week, less half a day for a build that starts early
  const done = new Set(rows.filter((r) => waitDays > 0 && Date.parse(r.asked_at) > lately).map((r) => r.vote_date));
  const out = new Map();
  for (const row of rows) {
    if (done.has(row.vote_date)) continue;
    let bill = null;
    try {
      bill = JSON.parse(row.raw_json);
    } catch {
      // a record that cannot be read: another bill of the day stands for it
    }
    if (!bill) continue;
    done.add(row.vote_date);
    const key = `${row.session_year} ${row.print_no}`;
    if (!out.has(key)) out.set(key, { printNo: row.print_no, session: row.session_year, bill, apiHash: apiHash(bill), days: [] });
    out.get(key).days.push(row.vote_date);
  }
  return [...out.values()];
}
