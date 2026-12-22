/**
 * Member full-name backfill for the local corpus (issue #17).
 *
 * The members table is filled from the member LIST endpoint
 * (/api/3/members/{sessionYear}/{chamber}), whose default summary rows carry
 * shortName and districtCode but no fullName:
 * https://legislation.nysenate.gov/static/docs/html/members.html#get-a-list-of-members
 *
 * Every bill response, though, carries its sponsor as
 * `sponsor.member.{memberId, shortName, sessionYear, fullName, districtCode}`
 * (https://legislation.nysenate.gov/static/docs/html/bills.html#get-a-single-bill),
 * and the corpus already stores every bill's raw JSON. So names are recovered
 * from data already on disk: no network calls.
 *
 * Idempotent: only rows whose full_name is NULL are touched. The bill scan is
 * skipped only when no row is NULL. Members who have never prime-sponsored a
 * bill stay NULL, so in practice the scan (about 2s on the full corpus) re-runs
 * on most syncs; that is cheap enough not to track which rows were tried.
 */

import { currentSessionYear } from "./session-clock.js";

/** Add members.full_name to an older corpus. Cheap and safe to re-run. */
export function ensureMemberFullNameColumn(db) {
  const cols = db.prepare("PRAGMA table_info(members)").all().map((c) => c.name);
  if (!cols.includes("full_name")) {
    db.exec("ALTER TABLE members ADD COLUMN full_name TEXT");
  }
}

/**
 * Fill members.full_name from bill sponsor blocks. Returns
 * `{ filled, missing }`: rows updated this run, and rows still NULL (a member
 * who has never been a prime sponsor of a bill in the corpus).
 */
export function backfillMemberFullNames(db) {
  ensureMemberFullNameColumn(db);
  const pending = db.prepare("SELECT count(*) AS n FROM members WHERE full_name IS NULL").get().n;
  if (pending === 0) return { filled: 0, missing: 0 };

  // One pass over bills. Where a member's name differs across sessions, the
  // most recent session wins: SQLite returns bare columns from the row that
  // supplied max() (https://sqlite.org/lang_select.html#bareagg).
  const filled = db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS temp.sponsor_names;
      CREATE TEMP TABLE sponsor_names AS
        SELECT member_id, full_name FROM (
          SELECT json_extract(raw_json, '$.sponsor.member.memberId') AS member_id,
                 json_extract(raw_json, '$.sponsor.member.fullName') AS full_name,
                 max(session_year) AS latest
          FROM bills
          WHERE json_extract(raw_json, '$.sponsor.member.fullName') IS NOT NULL
          GROUP BY member_id
        );
    `);
    const res = db
      .prepare(`
        UPDATE members
        SET full_name = (SELECT s.full_name FROM temp.sponsor_names s WHERE s.member_id = members.member_id)
        WHERE full_name IS NULL
          AND member_id IN (SELECT member_id FROM temp.sponsor_names)
      `)
      .run();
    db.exec("DROP TABLE temp.sponsor_names");
    return res.changes;
  })();

  const missing = db.prepare("SELECT count(*) AS n FROM members WHERE full_name IS NULL").get().n;
  return { filled, missing };
}

// ─── Full member records, one row per session (#81, #82) ──────────────────────
//
// The member list endpoint gives each member's LATEST session record, whatever session is asked
// (recorded 2026-12-12: /members/2009/assembly gave Pretlow `sessionYear: 2025, districtCode: 89`).
// With `full=true` (members.html, "Get a list of members": "full: Set to true to see the full
// member responses"; verified live 2026-12-13, after the 2026-12-01 removals in migration.html)
// each record also carries `sessionShortNameMap`: per session year, a list of
// { sessionMemberId, shortName, sessionYear, districtCode, alternate, memberId }. That map, not the
// year asked, decides which sessions a member has a row for and the district in each.

/** Add the columns and table this file writes to a corpus made before them. Idempotent. */
export function ensureMemberSchema(db) {
  ensureMemberFullNameColumn(db);
  const cols = db.prepare("PRAGMA table_info(members)").all().map((c) => c.name);
  // 'full': written from a full record's sessionShortNameMap entry for that session.
  // NULL or 'summary': an older row from a summary list, which may hold a later session's record.
  if (!cols.includes("detail_level")) db.exec("ALTER TABLE members ADD COLUMN detail_level TEXT");
  // One row per member, chamber, session and district: what BetaNYC saw and when. Never deleted.
  // served_from, served_until and source_url stay NULL here: they are for the person-reviewed
  // roster snapshot (#91), since the API has no term dates.
  db.exec(`
    CREATE TABLE IF NOT EXISTS member_sessions (
      member_id             INTEGER NOT NULL,
      chamber               TEXT    NOT NULL,
      session_year          INTEGER NOT NULL,
      district              INTEGER NOT NULL,
      session_member_id     INTEGER,
      short_name            TEXT,
      full_name             TEXT,
      alternate             INTEGER,
      incumbent_as_of_fetch INTEGER,
      first_seen_at         TEXT NOT NULL,
      last_seen_at          TEXT NOT NULL,
      left_observed_at      TEXT,
      served_from           TEXT,
      served_until          TEXT,
      source_url            TEXT,
      PRIMARY KEY (member_id, chamber, session_year, district)
    );
    CREATE INDEX IF NOT EXISTS member_sessions_seat ON member_sessions (chamber, session_year, district);
  `);
}

/** The entry a session's row is built from: the first that is not an alternate name, else the first. */
export function primaryEntry(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  return entries.find((e) => !e.alternate) ?? entries[0];
}

/**
 * The session that is current at `now`: a session is two years, named by its odd year. Read from
 * the New York date, never the host's zone (#197).
 */
export function sessionAt(now = new Date()) {
  return currentSessionYear(now);
}

/**
 * The record stored for one session: the full record, with the per-session fields taken from that
 * session's entry, so a 2009 row says 2009 and its 2009 district. `incumbent` ("Whether the member
 * is currently serving", members.html) is about now, so it is kept only on rows for the current
 * session or a later one; on an older row it would read as a statement about that session.
 */
export function sessionRecord(record, year, entry, currentSession) {
  const out = {
    ...record,
    sessionMemberId: entry.sessionMemberId ?? null,
    shortName: entry.shortName ?? record.shortName,
    sessionYear: year,
    districtCode: entry.districtCode ?? null,
    alternate: entry.alternate ?? false,
  };
  const notes = [];
  if (record.sessionYear !== year) {
    notes.push(
      `sessionYear, districtCode, shortName, sessionMemberId and alternate are this session's entry in ` +
        `sessionShortNameMap; fullName and person are from the member's latest record (session ${record.sessionYear}).`
    );
  }
  if (year < currentSession) {
    delete out.incumbent;
    notes.push("incumbent is left out: the API's flag says whether the member serves now, not in this session.");
  }
  if (notes.length) out.betanyc = { ...(record.betanyc ?? {}), note: notes.join(" ") };
  return out;
}

/**
 * The rows one full record gives: `members` (one per session in its sessionShortNameMap) and
 * `sessions` (one per session and district). `chamber` is the list's, used when the record has none.
 */
export function memberRows(record, { chamber, currentSession }) {
  const members = [];
  const sessions = [];
  const map = record.sessionShortNameMap ?? {};
  const ch = String(record.chamber ?? chamber).toUpperCase();
  const fullName = record.fullName ?? record.person?.fullName ?? null;
  for (const [key, entries] of Object.entries(map)) {
    const year = Number(key);
    const entry = primaryEntry(entries);
    if (!Number.isInteger(year) || !entry) continue;
    const current = year >= currentSession;
    const incumbent = current && typeof record.incumbent === "boolean" ? (record.incumbent ? 1 : 0) : null;
    members.push({
      member_id: record.memberId,
      session_year: year,
      chamber: ch,
      short_name: entry.shortName ?? record.shortName ?? null,
      district: entry.districtCode ?? null,
      full_name: fullName,
      detail_level: "full",
      raw_json: JSON.stringify(sessionRecord(record, year, entry, currentSession)),
    });
    // Alternate entries are other short names for the same seat (recorded: one 2013 alternate
    // carries districtCode 0), so a seat row comes from them only when there is nothing else.
    const seats = entries.some((e) => !e.alternate) ? entries.filter((e) => !e.alternate) : entries;
    const byDistrict = new Map();
    for (const e of seats) {
      if (e.districtCode == null) continue;
      const seen = byDistrict.get(e.districtCode);
      if (!seen || (seen.alternate && !e.alternate)) byDistrict.set(e.districtCode, e);
    }
    for (const e of byDistrict.values()) {
      sessions.push({
        member_id: record.memberId,
        chamber: ch,
        session_year: year,
        district: e.districtCode,
        session_member_id: e.sessionMemberId ?? null,
        short_name: e.shortName ?? null,
        full_name: fullName,
        alternate: e.alternate ? 1 : 0,
        incumbent_as_of_fetch: incumbent,
      });
    }
  }
  return { members, sessions };
}

/**
 * Write full member records (#81). Upsert only, nothing deleted, so a past session can never be
 * lost; a row is rewritten only from a record that lists that session. `fetchedAt` is the fetch
 * time (New York, with offset). Returns { members, sessions, skipped }: rows written, and records
 * with no sessionShortNameMap (a summary row: written nowhere, since its session is unknown).
 */
export function writeMemberRecords(db, records, { chamber, fetchedAt, currentSession }) {
  ensureMemberSchema(db);
  const upsertMember = db.prepare(`
    INSERT INTO members (member_id, session_year, chamber, short_name, district, full_name, detail_level, raw_json)
    VALUES (@member_id, @session_year, @chamber, @short_name, @district, @full_name, @detail_level, @raw_json)
    ON CONFLICT(member_id, session_year, chamber) DO UPDATE SET
      short_name=excluded.short_name, district=excluded.district,
      full_name=coalesce(excluded.full_name, members.full_name),
      detail_level=excluded.detail_level, raw_json=excluded.raw_json
  `);
  // left_observed_at: the first fetch that saw incumbent false for a current-session row. It is
  // BetaNYC's observation, not an official end of term; the member left on or before it.
  const upsertSession = db.prepare(`
    INSERT INTO member_sessions (member_id, chamber, session_year, district, session_member_id, short_name,
      full_name, alternate, incumbent_as_of_fetch, first_seen_at, last_seen_at, left_observed_at)
    VALUES (@member_id, @chamber, @session_year, @district, @session_member_id, @short_name,
      @full_name, @alternate, @incumbent_as_of_fetch, @now, @now,
      CASE WHEN @incumbent_as_of_fetch = 0 THEN @now END)
    ON CONFLICT(member_id, chamber, session_year, district) DO UPDATE SET
      session_member_id=excluded.session_member_id, short_name=excluded.short_name,
      full_name=coalesce(excluded.full_name, member_sessions.full_name), alternate=excluded.alternate,
      last_seen_at=excluded.last_seen_at,
      incumbent_as_of_fetch=coalesce(excluded.incumbent_as_of_fetch, member_sessions.incumbent_as_of_fetch),
      left_observed_at=CASE
        WHEN excluded.incumbent_as_of_fetch = 0 THEN coalesce(member_sessions.left_observed_at, excluded.last_seen_at)
        WHEN excluded.incumbent_as_of_fetch = 1 THEN NULL
        ELSE member_sessions.left_observed_at END
  `);
  let members = 0, sessions = 0, skipped = 0;
  db.transaction(() => {
    for (const r of records) {
      if (!r?.sessionShortNameMap) { skipped++; continue; }
      const rows = memberRows(r, { chamber, currentSession });
      for (const m of rows.members) { upsertMember.run(m); members++; }
      for (const s of rows.sessions) { upsertSession.run({ ...s, now: fetchedAt }); sessions++; }
    }
  })();
  return { members, sessions, skipped };
}
