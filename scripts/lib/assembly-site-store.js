// scripts/lib/assembly-site-store.js
//
// Where scripts/fetch-assembly-site.js keeps what it reads on nyassembly.gov (#98, #99, #100;
// part of #85). Side-effect-free apart from the database handle it is given, so it is tested
// hermetically (test/assembly-site.test.js).
//
// The site shows only the current state: the current committees and rosters, the agendas posted
// now, this session's floor calendars, the hearings coming up. So every table KEEPS HISTORY:
//
//   - A row is one VERSION of one record: (key, version), with observed_at (New York time with
//     its offset, when the run that saw it began) and record_hash (scripts/assembly/html.js
//     recordHash of the parsed record). A run writes a new version only when the hash differs
//     from the key's latest version; an unchanged record writes nothing.
//   - Nothing is ever deleted or updated in place. A record that is gone from a page that lists
//     a whole set (the committees, one committee's roster, leadership, the member list) gets a
//     "removed" version (removed = 1, the last values kept). Agendas, floor calendars and
//     hearings are an archive: the site drops them when they are past, which is not a change, so
//     they are never marked removed.
//   - The current state is each key's latest version, when that version is not removed.
//
// Tables (all added by schema version 3, scripts/lib/corpus-schema.js):
//   assembly_committees            key asm-comm-<id>; grp, committee_id, name; raw_json
//                                  { group, id, key, name, chairs[{ role, name, slug }] }
//   assembly_committee_members     key <committee key>|<district>; committee_key, district,
//                                  role ('chair' | 'member'), name, slug
//   assembly_leadership            key <majority|minority>|<title>; grp, title, name, slug, vacant
//                                  (no email: the site shows one, BetaNYC does not keep it)
//   assembly_members_site          key <district>; district, name, slug, url (no email, no office)
//   assembly_agendas               key <agenda timestamp>|<ano>|<com>; committee, meeting_date;
//                                  raw_json is the parsed agenda without its items
//   assembly_agenda_items          (agenda_key, version, seq): text, print_no
//   assembly_floor_calendars       key <year>|<calnum>|<calver>; cal_date, calnum, calver,
//                                  posted_at; raw_json without its entries
//   assembly_floor_calendar_entries (calendar_key, version, seq): section, print_no, amendment,
//                                  introducer, sponsors, title, raw_json
//   assembly_hearings              key hrg-<id> (the joint hearing calendar, source 'calendar')
//                                  or <committee key>|<story id or date and subject> (a committee's
//                                  hearings tab, source 'committee'); hearing_date, title,
//                                  story_id, committee_key
//   legislature_session_days       (year, version, date): one version per change to a year's list
//
// sync_state: fetched_at_assembly_<part> (New York time with its offset) when a part's run began,
// written only when every page of the part was read, parsed and stored.

import { recordHash } from "../assembly/html.js";

export const ASSEMBLY_PARTS = ["committees", "roster", "leadership", "members", "agendas", "calendars", "hearings", "committee-hearings", "session-calendar"];

/** sync_state key for a part. */
export const fetchedAtKey = (part) => `fetched_at_assembly_${part.replace(/-/g, "_")}`;

const VERSIONED = (name, cols) => `
  CREATE TABLE IF NOT EXISTS ${name} (
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    observed_at TEXT NOT NULL,
    record_hash TEXT NOT NULL,
    removed INTEGER NOT NULL DEFAULT 0,
    ${cols},
    raw_json TEXT NOT NULL,
    source_url TEXT,
    PRIMARY KEY (key, version)
  );`;

export const ASSEMBLY_SCHEMA = [
  VERSIONED("assembly_committees", "committee_id INTEGER, grp TEXT, name TEXT"),
  VERSIONED("assembly_committee_members", "committee_key TEXT, district INTEGER, role TEXT, name TEXT, slug TEXT"),
  "CREATE INDEX IF NOT EXISTS assembly_committee_members_committee ON assembly_committee_members (committee_key);",
  VERSIONED("assembly_leadership", "grp TEXT, title TEXT, name TEXT, slug TEXT, vacant INTEGER"),
  VERSIONED("assembly_members_site", "district INTEGER, name TEXT, slug TEXT, url TEXT"),
  VERSIONED("assembly_agendas", "committee TEXT, meeting_date TEXT"),
  `CREATE TABLE IF NOT EXISTS assembly_agenda_items (
    agenda_key TEXT NOT NULL, version INTEGER NOT NULL, seq INTEGER NOT NULL, text TEXT, print_no TEXT,
    PRIMARY KEY (agenda_key, version, seq));`,
  "CREATE INDEX IF NOT EXISTS assembly_agendas_date ON assembly_agendas (meeting_date);",
  VERSIONED("assembly_floor_calendars", "cal_date TEXT, calnum INTEGER, calver TEXT, posted_at TEXT"),
  `CREATE TABLE IF NOT EXISTS assembly_floor_calendar_entries (
    calendar_key TEXT NOT NULL, version INTEGER NOT NULL, seq INTEGER NOT NULL, section TEXT, print_no TEXT,
    amendment TEXT, introducer TEXT, sponsors TEXT, title TEXT, raw_json TEXT,
    PRIMARY KEY (calendar_key, version, seq));`,
  "CREATE INDEX IF NOT EXISTS assembly_floor_calendars_date ON assembly_floor_calendars (cal_date);",
  VERSIONED("assembly_hearings", "source TEXT, committee_key TEXT, hearing_date TEXT, title TEXT, story_id INTEGER"),
  "CREATE INDEX IF NOT EXISTS assembly_hearings_date ON assembly_hearings (hearing_date);",
  `CREATE TABLE IF NOT EXISTS legislature_session_days (
    year INTEGER NOT NULL, version INTEGER NOT NULL, date TEXT NOT NULL, observed_at TEXT NOT NULL,
    record_hash TEXT NOT NULL, source_url TEXT,
    PRIMARY KEY (year, version, date));`,
].join("\n");

/** Create the tables (idempotent). */
export function ensureAssemblySchema(db) {
  db.exec(ASSEMBLY_SCHEMA);
}

/** A fresh tally. */
export const tally = () => ({ added: 0, changed: 0, removed: 0, same: 0 });

/**
 * Write one record as a new version of `key` unless its latest version has the same hash.
 * `cols` are the table's own columns (beside key, version, observed_at, record_hash, removed,
 * raw_json, source_url). Returns { change: "added"|"changed"|"same", version }.
 */
export function writeVersion(db, table, key, record, cols, { observedAt, sourceUrl = null, raw = record }) {
  const hash = recordHash(record);
  const last = db.prepare(`SELECT version, record_hash, removed FROM ${table} WHERE key = ? ORDER BY version DESC LIMIT 1`).get(key);
  if (last && !last.removed && last.record_hash === hash) return { change: "same", version: last.version };
  const version = (last?.version ?? 0) + 1;
  const names = Object.keys(cols);
  db.prepare(
    `INSERT INTO ${table} (key, version, observed_at, record_hash, removed, ${names.join(", ")}, raw_json, source_url)
     VALUES (?, ?, ?, ?, 0, ${names.map(() => "?").join(", ")}, ?, ?)`
  ).run(key, version, observedAt, hash, ...names.map((n) => cols[n]), JSON.stringify(raw), sourceUrl);
  return { change: last && !last.removed ? "changed" : "added", version };
}

/**
 * Mark every current key of a set that this run did not see as removed (a new version with
 * removed = 1 and the last values kept). `scope` narrows the set: { column: value }.
 * Returns the number marked.
 */
export function markMissing(db, table, seenKeys, { observedAt, scope = null }) {
  const where = scope ? `AND t.${Object.keys(scope)[0]} = ?` : "";
  const params = scope ? [Object.values(scope)[0]] : [];
  const current = db.prepare(
    `SELECT t.* FROM ${table} t
     WHERE t.version = (SELECT MAX(version) FROM ${table} u WHERE u.key = t.key) AND t.removed = 0 ${where}`
  ).all(...params);
  const seen = new Set(seenKeys);
  let n = 0;
  for (const row of current) {
    if (seen.has(row.key)) continue;
    const cols = Object.keys(row).filter((c) => !["key", "version", "observed_at", "record_hash", "removed"].includes(c));
    db.prepare(
      `INSERT INTO ${table} (key, version, observed_at, record_hash, removed, ${cols.join(", ")})
       VALUES (?, ?, ?, 'removed', 1, ${cols.map(() => "?").join(", ")})`
    ).run(row.key, row.version + 1, observedAt, ...cols.map((c) => row[c]));
    n++;
  }
  return n;
}

const count = (t, change) => { t[change]++; };

// ─── One writer per part. Each takes the parsed pages and writes in the caller's transaction. ──

/** The committee index (/comm/): every entity in the four groups; the ones gone are marked removed. */
export function storeCommittees(db, committees, { observedAt, sourceUrl }) {
  const t = tally();
  for (const c of committees) {
    const record = { group: c.group, id: c.id, key: c.key, name: c.name, chairs: c.chairs };
    count(t, writeVersion(db, "assembly_committees", c.key, record, { committee_id: c.id, grp: c.group, name: c.name }, { observedAt, sourceUrl }).change);
  }
  t.removed = markMissing(db, "assembly_committees", committees.map((c) => c.key), { observedAt });
  return t;
}

/** One committee's roster (/comm/?id=N&sec=membership); members gone from it are marked removed. */
export function storeRoster(db, committeeKey, roster, { observedAt, sourceUrl }) {
  const t = tally();
  const keys = [];
  const rows = [...roster.chairs.map((m) => ({ ...m, role: "chair" })), ...roster.members.map((m) => ({ ...m, role: "member" }))];
  for (const m of rows) {
    const key = `${committeeKey}|${m.district}`;
    if (keys.includes(key)) continue; // a member listed twice keeps the first role (chair)
    keys.push(key);
    const record = { committeeKey, committeeName: roster.name, district: m.district, role: m.role, name: m.name, slug: m.slug };
    count(t, writeVersion(db, "assembly_committee_members", key, record,
      { committee_key: committeeKey, district: m.district, role: m.role, name: m.name, slug: m.slug }, { observedAt, sourceUrl }).change);
  }
  t.removed = markMissing(db, "assembly_committee_members", keys, { observedAt, scope: { committee_key: committeeKey } });
  return t;
}

/** Leadership (/mem/leadership/). Emails are not kept. */
export function storeLeadership(db, leaders, { observedAt, sourceUrl }) {
  const t = tally();
  const keys = [];
  for (const l of leaders) {
    let key = `${l.group}|${l.title}`;
    for (let i = 2; keys.includes(key); i++) key = `${l.group}|${l.title}|${i}`; // the same title twice
    keys.push(key);
    const record = { group: l.group, title: l.title, name: l.name, vacant: l.vacant, slug: l.slug };
    count(t, writeVersion(db, "assembly_leadership", key, record,
      { grp: l.group, title: l.title, name: l.name, slug: l.slug, vacant: l.vacant ? 1 : 0 }, { observedAt, sourceUrl }).change);
  }
  t.removed = markMissing(db, "assembly_leadership", keys, { observedAt });
  return t;
}

/** The member list (/mem/): district, name, slug, url. Emails and offices are not kept. */
export function storeMembersSite(db, members, { observedAt, sourceUrl }) {
  const t = tally();
  for (const m of members) {
    const record = { district: m.district, name: m.name, slug: m.slug, url: m.url };
    count(t, writeVersion(db, "assembly_members_site", String(m.district), record,
      { district: m.district, name: m.name, slug: m.slug, url: m.url }, { observedAt, sourceUrl }).change);
  }
  t.removed = markMissing(db, "assembly_members_site", members.map((m) => String(m.district)), { observedAt });
  return t;
}

export const agendaKey = (entry) => `${entry.agenda ?? ""}|${entry.ano ?? ""}|${entry.com ?? entry.committee}`;

/** Committee agendas: [{ entry (from the index), agenda (parsed), url }]. An archive: nothing is marked removed. */
export function storeAgendas(db, agendas, { observedAt }) {
  const t = tally();
  for (const { entry, agenda, url } of agendas) {
    const key = agendaKey(entry);
    const { items, ...head } = agenda;
    const record = { ...head, indexCommittee: entry.committee, indexDate: entry.date, items };
    const w = writeVersion(db, "assembly_agendas", key, record,
      { committee: agenda.committee, meeting_date: agenda.date ?? entry.date }, { observedAt, sourceUrl: url, raw: { ...head, indexCommittee: entry.committee, indexDate: entry.date } });
    count(t, w.change);
    if (w.change !== "same") {
      const ins = db.prepare("INSERT INTO assembly_agenda_items (agenda_key, version, seq, text, print_no) VALUES (?, ?, ?, ?, ?)");
      items.forEach((it, i) => ins.run(key, w.version, i, it.text, it.printNo));
    }
  }
  return t;
}

/** A floor calendar version: the year of its date on the index, its number and version letter. */
export const calendarKey = (entry) => `${(entry.date ?? "").slice(0, 4)}|${entry.calnum}|${entry.calver}`;

/** Floor calendars: [{ entry (from the index), calendar (parsed), url }]. An archive, versioned. */
export function storeFloorCalendars(db, calendars, { observedAt }) {
  const t = tally();
  for (const { entry, calendar, url } of calendars) {
    const key = calendarKey(entry);
    const { entries, ...head } = calendar;
    const postedAt = entry.postedDate ? `${entry.postedDate} ${entry.postedTime ?? ""}`.trim() : null;
    const raw = { ...head, calnum: entry.calnum, calver: entry.calver, label: entry.label, weekday: entry.weekday, postedAt };
    const w = writeVersion(db, "assembly_floor_calendars", key, { ...raw, entries },
      { cal_date: entry.date ?? calendar.date, calnum: entry.calnum, calver: entry.calver, posted_at: postedAt }, { observedAt, sourceUrl: url, raw });
    count(t, w.change);
    if (w.change !== "same") {
      const ins = db.prepare(`INSERT INTO assembly_floor_calendar_entries
        (calendar_key, version, seq, section, print_no, amendment, introducer, sponsors, title, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      entries.forEach((e, i) => ins.run(key, w.version, i, e.section, e.printNo, e.amendment, e.introducer, e.sponsors, e.title, JSON.stringify(e)));
    }
  }
  return t;
}

/** The joint hearing calendar (/leg/?sh=hear). An archive: a hearing that has passed stays. */
export function storeHearingCalendar(db, calendar, { observedAt, sourceUrl }) {
  const t = tally();
  for (const h of calendar.hearings) {
    const record = { ...h, released: calendar.released };
    // `released` changes with every new calendar: leave it out of the hash, keep it in the row.
    const { released: _r, ...hashed } = record;
    count(t, writeVersion(db, "assembly_hearings", h.id, hashed,
      { source: "calendar", committee_key: null, hearing_date: h.date, title: h.title, story_id: h.storyId }, { observedAt, sourceUrl, raw: record }).change);
  }
  return t;
}

/** One committee's hearings tab (/comm/?id=N&sec=hearings). An archive. */
export function storeCommitteeHearings(db, committeeKey, hearings, { observedAt, sourceUrl }) {
  const t = tally();
  for (const h of hearings) {
    const key = `${committeeKey}|${h.storyId ?? `${h.date ?? h.dateText}|${h.subject}`}`;
    const record = { committeeKey, ...h };
    count(t, writeVersion(db, "assembly_hearings", key, record,
      { source: "committee", committee_key: committeeKey, hearing_date: h.date, title: h.subject, story_id: h.storyId }, { observedAt, sourceUrl }).change);
  }
  return t;
}

/** The session calendar (/leg/calendar/): a new version of a year's days only when the list changes. */
export function storeSessionCalendar(db, years, { observedAt, sourceUrl }) {
  const t = tally();
  for (const { year, days } of years) {
    const hash = recordHash({ year, days });
    const last = db.prepare("SELECT version, record_hash FROM legislature_session_days WHERE year = ? ORDER BY version DESC LIMIT 1").get(year);
    if (last && last.record_hash === hash) { t.same++; continue; }
    const version = (last?.version ?? 0) + 1;
    const ins = db.prepare("INSERT INTO legislature_session_days (year, version, date, observed_at, record_hash, source_url) VALUES (?, ?, ?, ?, ?, ?)");
    for (const d of days) ins.run(year, version, d, observedAt, hash, sourceUrl);
    count(t, last ? "changed" : "added");
  }
  return t;
}
