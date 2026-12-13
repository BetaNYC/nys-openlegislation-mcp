/**
 * scripts/lib/roster-snapshots.js
 *
 * The reviewed roster snapshots in data/snapshots/ (#91; epic #79). The Senate's API has no
 * member or committee updates feed and no term dates, so a weekly workflow exports the roster
 * from the newest corpus release into two small JSON files, and a person reviews the change as a
 * pull request: they check it against nysenate.gov and nyassembly.gov and fill in the dates and
 * sources the API does not have. The corpus build loads the reviewed fields back
 * (scripts/load-snapshots.js).
 *
 * Files (format 1). Each is a JSON object written one row per line, rows in a stable order, so a
 * diff shows one line per changed row:
 *
 *   data/snapshots/member-terms.json
 *     one row per member, chamber, session and district (from the corpus's member_sessions
 *     table, #81). From the API: member_id, chamber, session_year, district, short_name,
 *     full_name, incumbent_as_of_fetch, left_observed_at. Filled by a person: served_from,
 *     served_until (YYYY-MM-DD), source_url, needs_review, note.
 *
 *   data/snapshots/senate-committees.json
 *     one row per Senate committee and session (from the committees table, full records, #72):
 *     reference_date, chair, vice_chair, members (with titles), meet_day, meet_time,
 *     meet_alt_week, meet_alt_week_text, location, listed. Filled by a person: source_url,
 *     needs_review, note.
 *
 * Rules: an export never drops a row and never changes a field a person fills, except that it
 * sets needs_review to true when a row is new, when a member is seen to leave (the API's
 * incumbent flag turns false), or when a committee's chair, vice chair or members change. The
 * header's build_id and fetched_at change every week; a change to them alone is not a change.
 */

export const SNAPSHOT_FORMAT = 1;
export const MEMBER_FILE = "member-terms.json";
export const COMMITTEE_FILE = "senate-committees.json";

export const MEMBER_API_FIELDS = ["member_id", "chamber", "session_year", "district", "short_name", "full_name", "incumbent_as_of_fetch", "left_observed_at"];
export const MEMBER_PERSON_FIELDS = ["served_from", "served_until", "source_url", "needs_review", "note"];
export const COMMITTEE_API_FIELDS = ["session_year", "chamber", "name", "reference_date", "chair", "vice_chair", "members", "meet_day", "meet_time", "meet_alt_week", "meet_alt_week_text", "location", "listed"];
export const COMMITTEE_PERSON_FIELDS = ["source_url", "needs_review", "note"];

const ABOUT = {
  "member-terms":
    "One row per member, chamber, session and district, from the New York State Senate Open Legislation API (members), exported from BetaNYC's corpus release named in build_id. The API has no term dates: served_from, served_until and source_url are filled in by a person from nysenate.gov or nyassembly.gov. needs_review: true marks a row a person has not checked yet. Exported by scripts/export-snapshots.js; edit only the person-filled fields.",
  "senate-committees":
    "One row per New York State Senate committee and session, from the Open Legislation API (committees), exported from BetaNYC's corpus release named in build_id. The API has no Assembly committees. needs_review: true marks a new committee or one whose chair, vice chair or members changed. Exported by scripts/export-snapshots.js; edit only source_url, needs_review and note.",
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The legislative session at a date: two years, named by the odd year (New York date). */
export function sessionAt(now = new Date()) {
  const y = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric" }).format(now));
  return y % 2 === 0 ? y - 1 : y;
}

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name);
const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

export const memberKey = (r) => `${r.chamber}|${r.session_year}|${r.district}|${r.member_id}`;
export const committeeKey = (r) => `${r.chamber}|${r.session_year}|${r.name}`;

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export function sortMembers(rows) {
  return [...rows].sort((a, b) => cmp(a.chamber, b.chamber) || a.session_year - b.session_year || a.district - b.district || a.member_id - b.member_id);
}
export function sortCommittees(rows) {
  return [...rows].sort((a, b) => cmp(a.chamber, b.chamber) || a.session_year - b.session_year || cmp(a.name, b.name));
}

/** Keys in a fixed order: API fields, then person fields. Unknown keys a person added are kept, last. */
function ordered(row, apiFields, personFields) {
  const out = {};
  for (const k of [...apiFields, ...personFields]) out[k] = row[k] === undefined ? (k === "note" ? undefined : null) : row[k];
  for (const k of Object.keys(row)) if (!(k in out)) out[k] = row[k];
  if (out.note === undefined || out.note === null) delete out.note;
  return out;
}
export const orderMember = (r) => ordered(r, MEMBER_API_FIELDS, MEMBER_PERSON_FIELDS);
export const orderCommittee = (r) => ordered(r, COMMITTEE_API_FIELDS, COMMITTEE_PERSON_FIELDS);

const bool = (v) => (v === 1 || v === true ? true : v === 0 || v === false ? false : null);

/**
 * Member rows from a corpus, sessions `fromSession` and later. null when the corpus has no
 * member_sessions table (a corpus made before #81): the caller leaves the file alone.
 */
export function memberRowsFromDb(db, { fromSession }) {
  if (!hasTable(db, "member_sessions")) return null;
  const cols = new Set(columns(db, "member_sessions"));
  const pick = (c) => (cols.has(c) ? c : `NULL AS ${c}`);
  const rows = db
    .prepare(
      `SELECT member_id, chamber, session_year, district, ${pick("short_name")}, ${pick("full_name")},
              ${pick("incumbent_as_of_fetch")}, ${pick("left_observed_at")}
         FROM member_sessions WHERE session_year >= ?`
    )
    .all(fromSession);
  return sortMembers(
    rows.map((r) =>
      orderMember({
        member_id: r.member_id,
        chamber: String(r.chamber).toUpperCase(),
        session_year: r.session_year,
        district: r.district,
        short_name: r.short_name ?? null,
        full_name: r.full_name ?? null,
        incumbent_as_of_fetch: bool(r.incumbent_as_of_fetch),
        left_observed_at: r.left_observed_at ?? null,
      })
    )
  );
}

const person = (m) => ({ member_id: m.memberId ?? null, short_name: m.shortName ?? null, full_name: m.fullName ?? null, district: m.districtCode ?? null });

/** One committee row from a full committee record (committees.html: committeeMembers, title, meetDay ...). */
export function committeeRow(rec) {
  const items = Array.isArray(rec.committeeMembers?.items) ? [...rec.committeeMembers.items] : [];
  items.sort((a, b) => (a.sequenceNo ?? 0) - (b.sequenceNo ?? 0) || (a.memberId ?? 0) - (b.memberId ?? 0));
  const chair = items.find((m) => m.title === "CHAIR_PERSON");
  const vice = items.find((m) => m.title === "VICE_CHAIR");
  return orderCommittee({
    session_year: rec.sessionYear,
    chamber: String(rec.chamber ?? "SENATE").toUpperCase(),
    name: rec.name,
    reference_date: rec.referenceDate ?? null,
    chair: chair ? person(chair) : null,
    vice_chair: vice ? person(vice) : null,
    members: items.map((m) => ({ ...person(m), title: m.title ?? null })),
    meet_day: rec.meetDay ?? null,
    meet_time: rec.meetTime ?? null,
    meet_alt_week: typeof rec.meetAltWeek === "boolean" ? rec.meetAltWeek : null,
    meet_alt_week_text: rec.meetAltWeekText || null,
    location: rec.location ?? null,
    listed: true,
  });
}

/**
 * Senate committee rows from a corpus, sessions `fromSession` and later. Returns
 * { rows, summaries }: `summaries` names committees saved only as list summaries (no
 * committeeMembers; a corpus made before #72). When any committee is a summary, rows is null:
 * the caller leaves the file alone rather than write committees with no members. rows is also
 * null when the corpus has no committees table.
 */
export function committeeRowsFromDb(db, { fromSession }) {
  if (!hasTable(db, "committees")) return { rows: null, summaries: [] };
  const raw = db.prepare("SELECT session_year, chamber, name, raw_json FROM committees WHERE upper(chamber) = 'SENATE' AND session_year >= ?").all(fromSession);
  const rows = [];
  const summaries = [];
  for (const r of raw) {
    let rec;
    try {
      rec = JSON.parse(r.raw_json);
    } catch {
      summaries.push(`${r.session_year} ${r.name}`);
      continue;
    }
    if (!rec || typeof rec.committeeMembers !== "object" || rec.committeeMembers === null) {
      summaries.push(`${r.session_year} ${r.name}`);
      continue;
    }
    rows.push(committeeRow({ sessionYear: r.session_year, name: r.name, chamber: r.chamber, ...rec }));
  }
  if (summaries.length) return { rows: null, summaries };
  return { rows: sortCommittees(rows), summaries };
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const lineup = (r) => ({ chair: r.chair?.member_id ?? null, vice: r.vice_chair?.member_id ?? null, members: (r.members ?? []).map((m) => `${m.member_id}:${m.title}`).sort() });

/**
 * Merge a fresh member export into the rows already in the file. Every old row stays; a fresh
 * row takes its API fields from the corpus and its person fields from the old row. Only rows in
 * the exported range (session_year >= fromSession) can be marked as no longer in the corpus.
 */
export function mergeMembers(oldRows, freshRows) {
  const old = new Map((oldRows ?? []).map((r) => [memberKey(r), r]));
  const out = new Map();
  for (const f of freshRows) {
    const k = memberKey(f);
    const o = old.get(k);
    if (!o) {
      out.set(k, orderMember({ ...f, served_from: null, served_until: null, source_url: null, needs_review: true }));
      continue;
    }
    const merged = { ...o, ...pickFields(f, MEMBER_API_FIELDS) };
    // Seen to leave, with no end date yet: a person should fill served_until.
    if (o.incumbent_as_of_fetch === true && f.incumbent_as_of_fetch === false && !o.served_until) merged.needs_review = true;
    out.set(k, orderMember(merged));
  }
  for (const [k, o] of old) if (!out.has(k)) out.set(k, orderMember(o));
  return sortMembers([...out.values()]);
}

/** Merge a fresh committee export into the file's rows (see mergeMembers). */
export function mergeCommittees(oldRows, freshRows, { fromSession } = {}) {
  const old = new Map((oldRows ?? []).map((r) => [committeeKey(r), r]));
  const out = new Map();
  for (const f of freshRows) {
    const k = committeeKey(f);
    const o = old.get(k);
    if (!o) {
      out.set(k, orderCommittee({ ...f, source_url: null, needs_review: true }));
      continue;
    }
    const merged = { ...o, ...pickFields(f, COMMITTEE_API_FIELDS) };
    if (!same(lineup(o), lineup(f)) || o.listed === false) merged.needs_review = true;
    out.set(k, orderCommittee(merged));
  }
  for (const [k, o] of old) {
    if (out.has(k)) continue;
    // In the exported sessions but gone from the corpus's list: kept, marked, for a person.
    const inRange = fromSession === undefined || o.session_year >= fromSession;
    if (inRange && o.listed !== false) out.set(k, orderCommittee({ ...o, listed: false, needs_review: true }));
    else out.set(k, orderCommittee(o));
  }
  return sortCommittees([...out.values()]);
}

function pickFields(row, fields) {
  const out = {};
  for (const k of fields) if (k in row) out[k] = row[k];
  return out;
}

/** A snapshot file's text: the header keys, then "rows" with one row per line. */
export function serializeSnapshot({ snapshot, build_id, fetched_at, rows }) {
  const head = { snapshot, format: SNAPSHOT_FORMAT, about: ABOUT[snapshot] ?? null, build_id: build_id ?? null, fetched_at: fetched_at ?? null };
  const lines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const body = rows.map((r, i) => `    ${JSON.stringify(r)}${i < rows.length - 1 ? "," : ""}`);
  return `{\n${lines.join("\n")}\n  "rows": [\n${body.join("\n")}${rows.length ? "\n" : ""}  ]\n}\n`;
}

/** Parse a snapshot file's text. Throws with a plain sentence when it is not one. */
export function parseSnapshot(text, expected) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new Error(`not valid JSON (${e.message})`);
  }
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.rows)) throw new Error('no "rows" list');
  if (expected && obj.snapshot !== expected) throw new Error(`"snapshot" is ${JSON.stringify(obj.snapshot)}, expected ${JSON.stringify(expected)}`);
  if (obj.format !== SNAPSHOT_FORMAT) throw new Error(`"format" is ${JSON.stringify(obj.format)}, expected ${SNAPSHOT_FORMAT}`);
  return obj;
}

/**
 * What is wrong with a snapshot's person-filled fields, as plain sentences (empty means fine).
 * Dates are YYYY-MM-DD, served_until is not before served_from, source_url is https, keys are
 * unique, needs_review is true or false.
 */
export function validateSnapshot(obj) {
  const errors = [];
  const isMember = obj.snapshot === "member-terms";
  const keyOf = isMember ? memberKey : committeeKey;
  const seen = new Set();
  obj.rows.forEach((r, i) => {
    const where = `row ${i + 1} (${isMember ? `${r.chamber} ${r.session_year} district ${r.district} member ${r.member_id}` : `${r.session_year} ${r.name}`})`;
    const required = isMember ? ["member_id", "chamber", "session_year", "district"] : ["session_year", "chamber", "name"];
    for (const k of required) if (r[k] === undefined || r[k] === null) errors.push(`${where}: ${k} is missing`);
    const k = keyOf(r);
    if (seen.has(k)) errors.push(`${where}: the same ${isMember ? "member, chamber, session and district" : "committee and session"} appears twice`);
    seen.add(k);
    if (isMember) {
      for (const f of ["served_from", "served_until"]) {
        const v = r[f];
        if (v !== null && v !== undefined && (typeof v !== "string" || !DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`)))) errors.push(`${where}: ${f} ${JSON.stringify(v)} is not a YYYY-MM-DD date`);
      }
      if (typeof r.served_from === "string" && typeof r.served_until === "string" && r.served_until < r.served_from) errors.push(`${where}: served_until is before served_from`);
    }
    if (r.source_url !== null && r.source_url !== undefined && (typeof r.source_url !== "string" || !/^https:\/\/\S+$/.test(r.source_url))) errors.push(`${where}: source_url is not an https link`);
    if (r.needs_review !== null && r.needs_review !== undefined && typeof r.needs_review !== "boolean") errors.push(`${where}: needs_review is not true or false`);
  });
  return errors;
}

const name = (r) => r.full_name || r.short_name || `member ${r.member_id}`;
const chamberWord = (c) => (c === "SENATE" ? "Senate" : c === "ASSEMBLY" ? "Assembly" : c);

/**
 * What changed between two member row lists, ignoring the header. Returns lists of plain
 * sentences: appeared, left, district, other (names and other API fields), and needDates (rows
 * with needs_review true). Rows are never removed by an export, so there is no "removed" list.
 */
export function diffMembers(oldRows, newRows) {
  const old = new Map((oldRows ?? []).map((r) => [memberKey(r), r]));
  const neu = new Map((newRows ?? []).map((r) => [memberKey(r), r]));
  const seat = (r) => `${chamberWord(r.chamber)} district ${r.district}, ${r.session_year} session`;
  const appeared = [];
  const left = [];
  const district = [];
  const other = [];
  // A member with a new row in a session where they already had one: a district change.
  const oldSeats = new Map();
  for (const r of old.values()) {
    const k = `${r.chamber}|${r.session_year}|${r.member_id}`;
    oldSeats.set(k, [...(oldSeats.get(k) ?? []), r.district]);
  }
  for (const [k, n] of neu) {
    const o = old.get(k);
    if (!o) {
      const prev = oldSeats.get(`${n.chamber}|${n.session_year}|${n.member_id}`);
      if (prev?.length) district.push(`${name(n)}: ${chamberWord(n.chamber)} ${n.session_year} session, district ${prev.join(", ")} → ${n.district}`);
      else appeared.push(`${name(n)}, ${seat(n)}`);
      continue;
    }
    if (o.incumbent_as_of_fetch !== false && n.incumbent_as_of_fetch === false) left.push(`${name(n)}, ${seat(n)}${n.left_observed_at ? ` (first seen as not serving ${n.left_observed_at.slice(0, 10)})` : ""}`);
    else if (o.incumbent_as_of_fetch === false && n.incumbent_as_of_fetch === true) appeared.push(`${name(n)}, ${seat(n)} (serving again, per the API)`);
    const changed = MEMBER_API_FIELDS.filter((f) => !["incumbent_as_of_fetch", "left_observed_at"].includes(f) && !same(o[f], n[f]));
    if (changed.length) other.push(`${name(n)}, ${seat(n)}: ${changed.map((f) => `${f} ${JSON.stringify(o[f])} → ${JSON.stringify(n[f])}`).join("; ")}`);
  }
  const needDates = [...neu.values()].filter((r) => r.needs_review === true).map((r) => `${name(r)}, ${seat(r)}${r.served_from ? "" : ", served_from"}${r.incumbent_as_of_fetch === false && !r.served_until ? ", served_until" : ""}${r.source_url ? "" : ", source_url"}`);
  return { appeared, left, district, other, needDates };
}

/** What changed between two committee row lists (see diffMembers). */
export function diffCommittees(oldRows, newRows) {
  const old = new Map((oldRows ?? []).map((r) => [committeeKey(r), r]));
  const neu = new Map((newRows ?? []).map((r) => [committeeKey(r), r]));
  const added = [];
  const gone = [];
  const changed = [];
  const who = (m) => m?.full_name || m?.short_name || (m ? `member ${m.member_id}` : "nobody");
  for (const [k, n] of neu) {
    const o = old.get(k);
    if (!o) {
      added.push(`${n.name} (${n.session_year}): chair ${who(n.chair)}, ${n.members?.length ?? 0} members`);
      continue;
    }
    if (o.listed !== false && n.listed === false) {
      gone.push(`${n.name} (${n.session_year}) is no longer in the API's list`);
      continue;
    }
    const notes = [];
    if (!same(o.chair?.member_id, n.chair?.member_id)) notes.push(`chair ${who(o.chair)} → ${who(n.chair)}`);
    if (!same(o.vice_chair?.member_id, n.vice_chair?.member_id)) notes.push(`vice chair ${who(o.vice_chair)} → ${who(n.vice_chair)}`);
    const before = new Map((o.members ?? []).map((m) => [m.member_id, m]));
    const after = new Map((n.members ?? []).map((m) => [m.member_id, m]));
    const joined = [...after.values()].filter((m) => !before.has(m.member_id)).map(who);
    const leftc = [...before.values()].filter((m) => !after.has(m.member_id)).map(who);
    if (joined.length) notes.push(`joined: ${joined.join(", ")}`);
    if (leftc.length) notes.push(`left: ${leftc.join(", ")}`);
    for (const f of ["meet_day", "meet_time", "location", "meet_alt_week", "meet_alt_week_text"]) if (!same(o[f], n[f])) notes.push(`${f} ${JSON.stringify(o[f])} → ${JSON.stringify(n[f])}`);
    if (notes.length) changed.push(`${n.name} (${n.session_year}): ${notes.join("; ")}`);
  }
  const needReview = [...neu.values()].filter((r) => r.needs_review === true).map((r) => `${r.name} (${r.session_year})`);
  return { added, gone, changed, needReview };
}

/** True when the rows differ (the header's build_id and fetched_at do not count). */
export const rowsChanged = (oldRows, newRows) => JSON.stringify(oldRows ?? []) !== JSON.stringify(newRows ?? []);

/**
 * The Assembly members nyassembly.gov lists today (#98), from BetaNYC's copy of the site
 * (scripts/lib/assembly-site-store.js, assembly_members_site: each district's latest version, not
 * removed). { asOf, rows: [{ district, name }] }, or null when the corpus has no copy of it.
 */
export function assemblySiteRowsFromDb(db, state = {}) {
  if (!hasTable(db, "assembly_members_site")) return null;
  const rows = db.prepare(
    `SELECT district, name FROM assembly_members_site t
      WHERE version = (SELECT MAX(version) FROM assembly_members_site u WHERE u.key = t.key) AND removed = 0
      ORDER BY district`
  ).all();
  return rows.length ? { asOf: state.fetched_at_assembly_members ?? null, rows } : null;
}

/**
 * Where nyassembly.gov and the API disagree about who holds an Assembly seat in `session`: a
 * district one lists and the other does not, or two different names. A name agrees when the
 * site's name contains the API's short name (letters only, a trailing initial dropped: CARROLL P
 * matches "Robert C. Carroll"). Plain sentences for a person to check; nothing is changed.
 */
export function assemblySiteDisagreements(memberRows, site, session) {
  if (!site) return [];
  const letters = (v) => String(v ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const surname = (r) => letters(String(r.short_name ?? "").replace(/(\s+[A-Za-z]\.?)+$/, "")) || letters(String(r.full_name ?? "").split(/\s+/).pop());
  const api = new Map();
  for (const r of memberRows ?? []) {
    if (r.chamber !== "ASSEMBLY" || r.session_year !== session || r.incumbent_as_of_fetch === false) continue;
    api.set(r.district, [...(api.get(r.district) ?? []), r]);
  }
  const onSite = new Map(site.rows.map((r) => [r.district, r.name]));
  const out = [];
  for (const d of [...new Set([...api.keys(), ...onSite.keys()])].sort((a, b) => a - b)) {
    const rows = api.get(d) ?? [];
    const siteName = onSite.get(d);
    const apiNames = rows.map(name).join(" and ");
    if (!siteName) out.push(`District ${d}: the API lists ${apiNames}; nyassembly.gov lists nobody`);
    else if (rows.length === 0) out.push(`District ${d}: nyassembly.gov lists ${siteName}; the API has no serving member`);
    else if (!rows.some((r) => surname(r) && letters(siteName).includes(surname(r)))) out.push(`District ${d}: the API lists ${apiNames}; nyassembly.gov lists ${siteName}`);
    else if (rows.length > 1) out.push(`District ${d}: the API lists ${apiNames} as serving; nyassembly.gov lists ${siteName}`);
  }
  return out;
}

/** The pull request body: who appeared, left, changed district or committee, and what needs dates. */
export function renderReport({ build_id, members, committees, skipped = [], assemblySite = null }) {
  const out = [];
  out.push(`Roster snapshot from corpus release \`${build_id ?? "unknown"}\` (#91).`);
  out.push("");
  out.push("The Senate's Open Legislation API has no member or committee updates feed and no term dates. Check each change below against nysenate.gov and nyassembly.gov, fill in `served_from`, `served_until` (YYYY-MM-DD) and `source_url` in `data/snapshots/member-terms.json`, set `needs_review` to `false` on each row you checked, and merge. The next corpus build loads the reviewed fields; no version bump is needed.");
  const section = (title, items, max = 60) => {
    if (!items?.length) return;
    out.push("", `### ${title} (${items.length})`, "");
    for (const s of items.slice(0, max)) out.push(`- ${s}`);
    if (items.length > max) out.push(`- … and ${items.length - max} more (see the diff)`);
  };
  if (members) {
    section("Members who appeared", members.appeared);
    section("Members the API now shows as not serving", members.left);
    section("Members who changed district", members.district);
    section("Other member changes", members.other);
  }
  if (committees) {
    section("New Senate committees", committees.added);
    section("Senate committee changes", committees.changed);
    section("Senate committees no longer listed (kept, marked `listed: false`)", committees.gone);
  }
  if (members) section("Member rows that need review (dates and a source)", members.needDates, 80);
  if (committees) section("Senate committees that need review", committees.needReview, 80);
  if (skipped.length) section("Not exported", skipped);
  if (assemblySite) {
    section(`Assembly seats where nyassembly.gov (read ${assemblySite.asOf ?? "on an unrecorded date"}) and the API disagree`, assemblySite.disagreements, 80);
    if (!assemblySite.disagreements.length) out.push("", `nyassembly.gov (read ${assemblySite.asOf ?? "on an unrecorded date"}) and the API agree on who holds every Assembly seat this session.`);
  }
  out.push("", "Assembly committees are not in the API; they are not in this snapshot yet (#85)." +
    (assemblySite ? "" : " The corpus has no copy of nyassembly.gov's member list, so the Assembly seats were not checked against it (scripts/fetch-assembly-site.js --part=members, #98)."));
  return `${out.join("\n")}\n`;
}
