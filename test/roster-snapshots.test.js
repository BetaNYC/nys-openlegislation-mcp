// Roster snapshots (#91): export-snapshots.js writes data/snapshots/ from a corpus, keeps every
// row and every field a person filled, rewrites a file only when its rows change (fetch dates do
// not count), and says who appeared, left, or changed district or committee; load-snapshots.js
// puts the reviewed dates back into member_sessions. Offline: small corpora in a temporary
// folder, shaped like #81's member_sessions and #72's full committee records.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, ROOT } from "./helpers/corpus-release.js";
import {
  committeeRow,
  diffCommittees,
  diffMembers,
  mergeCommittees,
  mergeMembers,
  parseSnapshot,
  serializeSnapshot,
  sessionAt,
  sortMembers,
  validateSnapshot,
} from "../scripts/lib/roster-snapshots.js";

const skip = Database ? false : "better-sqlite3 unavailable";
const tmp = mkdtempSync(join(tmpdir(), "nys-roster-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const NOW = "2026-12-13T12:00:00-05:00";

const seat = (o) => ({
  member_id: 1,
  chamber: "SENATE",
  session_year: 2025,
  district: 12,
  session_member_id: 100,
  short_name: "GIANARIS",
  full_name: "Michael Gianaris",
  alternate: 0,
  incumbent_as_of_fetch: 1,
  first_seen_at: "2026-12-06T04:00:00-05:00",
  last_seen_at: "2026-12-06T04:00:00-05:00",
  left_observed_at: null,
  ...o,
});
const cmember = (id, name, district, title, seq) => ({ memberId: id, chamber: "SENATE", fullName: name, shortName: name.split(" ").pop().toUpperCase(), districtCode: district, sequenceNo: seq, title });
const committee = (name, members, extra = {}) => ({
  chamber: "SENATE",
  name,
  sessionYear: 2025,
  referenceDate: "2025-01-14T09:33:15.868871",
  reformed: null,
  location: "Room 124 CAP",
  meetDay: "TUESDAY",
  meetTime: "11:00",
  meetAltWeek: false,
  meetAltWeekText: "",
  committeeMembers: { items: members, size: members.length },
  ...extra,
});

/** A corpus with #81's member_sessions and #72's committees. */
function makeRosterCorpus(path, { seats, committees, state = {} }) {
  mkdirSync(join(path, ".."), { recursive: true });
  const db = new Database(path);
  db.exec(`
    CREATE TABLE member_sessions (
      member_id INTEGER NOT NULL, chamber TEXT NOT NULL, session_year INTEGER NOT NULL, district INTEGER NOT NULL,
      session_member_id INTEGER, short_name TEXT, full_name TEXT, alternate INTEGER, incumbent_as_of_fetch INTEGER,
      first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, left_observed_at TEXT,
      served_from TEXT, served_until TEXT, source_url TEXT,
      PRIMARY KEY (member_id, chamber, session_year, district));
    CREATE TABLE committees (session_year INTEGER NOT NULL, chamber TEXT NOT NULL, name TEXT NOT NULL, raw_json TEXT, PRIMARY KEY (session_year, chamber, name));
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
  writeRoster(db, { seats, committees, state: { build_id: "corpus-2026-12-13-abcdef0", fetched_at_members: "2026-12-13T04:00:00-05:00", fetched_at_committees: "2026-12-13T04:00:00-05:00", ...state } });
  db.close();
  return path;
}
function writeRoster(db, { seats = [], committees = [], state = {} }) {
  const s = db.prepare(`INSERT INTO member_sessions VALUES (@member_id, @chamber, @session_year, @district, @session_member_id, @short_name, @full_name,
    @alternate, @incumbent_as_of_fetch, @first_seen_at, @last_seen_at, @left_observed_at, NULL, NULL, NULL)
    ON CONFLICT(member_id, chamber, session_year, district) DO UPDATE SET incumbent_as_of_fetch=excluded.incumbent_as_of_fetch,
      last_seen_at=excluded.last_seen_at, left_observed_at=excluded.left_observed_at, short_name=excluded.short_name, full_name=excluded.full_name`);
  for (const r of seats) s.run(seat(r));
  const c = db.prepare("INSERT INTO committees VALUES (?, ?, ?, ?) ON CONFLICT(session_year, chamber, name) DO UPDATE SET raw_json=excluded.raw_json");
  for (const r of committees) c.run(r.sessionYear, r.chamber, r.name, JSON.stringify(r));
  const st = db.prepare("INSERT INTO sync_state VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  for (const [k, v] of Object.entries(state)) st.run(k, v);
}
function update(path, change) {
  const db = new Database(path);
  writeRoster(db, change);
  db.close();
}

const run = (script, ...args) => spawnSync(process.execPath, [join(ROOT, "scripts", script), ...args], { encoding: "utf8" });
const exportTo = (db, out, ...extra) => run("export-snapshots.js", "--db", db, "--out", out, "--now", NOW, "--report", join(out, "..", "report.md"), "--summary", join(out, "..", "summary.json"), ...extra);
const readSnap = (out, f) => parseSnapshot(readFileSync(join(out, f), "utf8"));
const summaryOf = (out) => JSON.parse(readFileSync(join(out, "..", "summary.json"), "utf8"));
const reportOf = (out) => readFileSync(join(out, "..", "report.md"), "utf8");

const BASE_SEATS = [
  { member_id: 1, district: 12, short_name: "GIANARIS", full_name: "Michael Gianaris" },
  { member_id: 2, district: 28, short_name: "KRUEGER", full_name: "Liz Krueger" },
  { member_id: 3, chamber: "ASSEMBLY", district: 90, short_name: "SAYEGH", full_name: "Nader Sayegh" },
  // An older session: outside the default range (2025 on), never exported.
  { member_id: 2, session_year: 2023, district: 28, incumbent_as_of_fetch: null },
];
const FINANCE = committee("Finance", [cmember(2, "Liz Krueger", 28, "CHAIR_PERSON", 1), cmember(1, "Michael Gianaris", 12, "MEMBER", 2)]);
const IT = committee("Internet And Technology", [cmember(1, "Michael Gianaris", 12, "CHAIR_PERSON", 1)], { meetDay: "MONDAY" });

test("sessionAt: the odd year of the session, by New York date", () => {
  assert.equal(sessionAt(new Date("2026-12-13T12:00:00Z")), 2025);
  assert.equal(sessionAt(new Date("2027-01-01T04:59:00Z")), 2025, "still December 31 in New York");
  assert.equal(sessionAt(new Date("2027-01-01T05:00:00Z")), 2027);
});

test("export writes both files, one row per line, in a stable order; a second run changes nothing", { skip }, () => {
  const dir = join(tmp, "a");
  const db = makeRosterCorpus(join(dir, "corpus.db"), { seats: BASE_SEATS, committees: [IT, FINANCE] });
  const out = join(dir, "snapshots");
  const r = exportTo(db, out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(out).changed, true);

  const text = readFileSync(join(out, "member-terms.json"), "utf8");
  const m = parseSnapshot(text, "member-terms");
  assert.equal(m.build_id, "corpus-2026-12-13-abcdef0");
  assert.equal(m.fetched_at, "2026-12-13T04:00:00-05:00");
  // ASSEMBLY before SENATE, then session, district, member; the 2023 row is not exported.
  assert.deepEqual(m.rows.map((x) => `${x.chamber} ${x.session_year} ${x.district} ${x.member_id}`), ["ASSEMBLY 2025 90 3", "SENATE 2025 12 1", "SENATE 2025 28 2"]);
  assert.deepEqual(Object.keys(m.rows[0]), ["member_id", "chamber", "session_year", "district", "short_name", "full_name", "incumbent_as_of_fetch", "left_observed_at", "served_from", "served_until", "source_url", "needs_review"]);
  assert.equal(m.rows[0].incumbent_as_of_fetch, true);
  assert.ok(m.rows.every((x) => x.needs_review === true && x.served_from === null && x.source_url === null), "new rows need review");
  // One row per line: each row is its own line of the file.
  for (const row of m.rows) assert.ok(text.split("\n").some((l) => l.trim().replace(/,$/, "") === JSON.stringify(row)));

  const c = readSnap(out, "senate-committees.json");
  assert.deepEqual(c.rows.map((x) => x.name), ["Finance", "Internet And Technology"]);
  const fin = c.rows[0];
  assert.deepEqual(fin.chair, { member_id: 2, short_name: "KRUEGER", full_name: "Liz Krueger", district: 28 });
  assert.equal(fin.vice_chair, null);
  assert.deepEqual(fin.members.map((x) => [x.member_id, x.title]), [[2, "CHAIR_PERSON"], [1, "MEMBER"]]);
  assert.equal(fin.meet_day, "TUESDAY");
  assert.equal(fin.location, "Room 124 CAP");
  assert.equal(fin.listed, true);
  assert.match(reportOf(out), /Members who appeared \(3\)/);
  assert.match(reportOf(out), /New Senate committees \(2\)/);

  const before = { m: readFileSync(join(out, "member-terms.json")), mt: statSync(join(out, "member-terms.json")).mtimeMs };
  const r2 = exportTo(db, out);
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(summaryOf(out).changed, false);
  assert.deepEqual(readFileSync(join(out, "member-terms.json")), before.m);
  assert.equal(statSync(join(out, "member-terms.json")).mtimeMs, before.mt, "an unchanged file is not rewritten");
});

test("a week where only fetch dates and the build id changed is not a change", { skip }, () => {
  const dir = join(tmp, "b");
  const db = makeRosterCorpus(join(dir, "corpus.db"), { seats: BASE_SEATS, committees: [FINANCE] });
  const out = join(dir, "snapshots");
  assert.equal(exportTo(db, out).status, 0);
  const files = Object.fromEntries(readdirSync(out).map((f) => [f, readFileSync(join(out, f), "utf8")]));
  update(db, {
    seats: BASE_SEATS.map((s) => ({ ...s, last_seen_at: "2026-12-20T04:00:00-05:00" })),
    state: { build_id: "corpus-2026-12-20-1234567", fetched_at_members: "2026-12-20T04:00:00-05:00", fetched_at_committees: "2026-12-20T04:00:00-05:00", last_synced_at: "2026-12-20T04:00:00-05:00" },
  });
  const r = exportTo(db, out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(out).changed, false);
  assert.match(r.stdout, /no change in the rosters/);
  for (const [f, t] of Object.entries(files)) assert.equal(readFileSync(join(out, f), "utf8"), t, `${f} untouched`);
});

test("fields a person filled survive the next export; new, departed and moved members are reported", { skip }, () => {
  const dir = join(tmp, "c");
  const db = makeRosterCorpus(join(dir, "corpus.db"), { seats: BASE_SEATS, committees: [FINANCE, IT] });
  const out = join(dir, "snapshots");
  assert.equal(exportTo(db, out).status, 0);

  // A person reviews: dates, a source, a note, needs_review false; and an older row they added by hand.
  const m = readSnap(out, "member-terms.json");
  for (const row of m.rows) Object.assign(row, { served_from: "2025-01-01", source_url: "https://www.nysenate.gov/senators", needs_review: false });
  m.rows.find((x) => x.member_id === 1).note = "checked against nysenate.gov";
  const handAdded = { member_id: 9, chamber: "SENATE", session_year: 2021, district: 5, short_name: "OLD", full_name: "An Older Member", incumbent_as_of_fetch: null, left_observed_at: null, served_from: "2021-01-01", served_until: "2022-12-31", source_url: "https://www.nysenate.gov/", needs_review: false };
  m.rows.unshift(handAdded);
  writeFileSync(join(out, "member-terms.json"), serializeSnapshot({ snapshot: "member-terms", build_id: m.build_id, fetched_at: m.fetched_at, rows: m.rows }));
  const c = readSnap(out, "senate-committees.json");
  for (const row of c.rows) Object.assign(row, { source_url: "https://www.nysenate.gov/committees/finance", needs_review: false });
  writeFileSync(join(out, "senate-committees.json"), serializeSnapshot({ snapshot: "senate-committees", build_id: c.build_id, fetched_at: c.fetched_at, rows: c.rows }));

  // Next week: Gianaris is no longer serving (D12), Kawas appears in D12, Sayegh moves district
  // (a new seat row in the same session), Finance gets a new chair, IT is gone from the list.
  update(db, {
    seats: [
      { member_id: 1, district: 12, incumbent_as_of_fetch: 0, left_observed_at: "2026-12-20T04:00:00-05:00", last_seen_at: "2026-12-20T04:00:00-05:00" },
      { member_id: 4, district: 12, short_name: "KAWAS", full_name: "Aber Kawas" },
      { member_id: 3, chamber: "ASSEMBLY", district: 91, short_name: "SAYEGH", full_name: "Nader Sayegh" },
    ],
    committees: [committee("Finance", [cmember(1, "Michael Gianaris", 12, "CHAIR_PERSON", 1), cmember(4, "Aber Kawas", 12, "MEMBER", 2)], { referenceDate: "2026-12-19T10:00:00" })],
    state: { build_id: "corpus-2026-12-20-1234567" },
  });
  const dbh = new Database(db);
  dbh.prepare("DELETE FROM committees WHERE name = 'Internet And Technology'").run();
  dbh.close();

  const r = exportTo(db, out);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(summaryOf(out).changed, true);
  const after = readSnap(out, "member-terms.json");
  const row = (id, district, chamber = "SENATE") => after.rows.find((x) => x.member_id === id && x.district === district && x.chamber === chamber);

  // Kept: every person-filled field, the note, and the hand-added older row.
  assert.deepEqual(after.rows.find((x) => x.member_id === 9), handAdded);
  assert.equal(row(2, 28).served_from, "2025-01-01");
  assert.equal(row(2, 28).needs_review, false, "an unchanged row keeps its review");
  assert.equal(row(1, 12).note, "checked against nysenate.gov");
  assert.equal(row(1, 12).served_from, "2025-01-01");
  // Gianaris left: API field updated, review asked again (served_until is empty).
  assert.equal(row(1, 12).incumbent_as_of_fetch, false);
  assert.equal(row(1, 12).left_observed_at, "2026-12-20T04:00:00-05:00");
  assert.equal(row(1, 12).needs_review, true);
  // New rows: Kawas, and Sayegh's new district; his old row stays.
  assert.equal(row(4, 12).needs_review, true);
  assert.equal(row(4, 12).served_from, null);
  assert.equal(row(3, 91, "ASSEMBLY").needs_review, true);
  assert.ok(row(3, 90, "ASSEMBLY"), "the old district row is kept");
  assert.equal(validateSnapshot(after).length, 0);

  const cafter = readSnap(out, "senate-committees.json");
  const fin = cafter.rows.find((x) => x.name === "Finance");
  assert.equal(fin.chair.member_id, 1);
  assert.equal(fin.source_url, "https://www.nysenate.gov/committees/finance", "source kept");
  assert.equal(fin.needs_review, true, "a new chair asks for review again");
  const it = cafter.rows.find((x) => x.name === "Internet And Technology");
  assert.equal(it.listed, false, "a committee gone from the list is kept and marked");
  assert.equal(it.needs_review, true);

  const report = reportOf(out);
  assert.match(report, /corpus-2026-12-20-1234567/);
  assert.match(report, /Members who appeared \(1\)\n\n- Aber Kawas, Senate district 12, 2025 session/);
  assert.match(report, /not serving \(1\)\n\n- Michael Gianaris, Senate district 12, 2025 session \(first seen as not serving 2026-12-20\)/);
  assert.match(report, /changed district \(1\)\n\n- Nader Sayegh: Assembly 2025 session, district 90 → 91/);
  assert.match(report, /Finance \(2025\): chair Liz Krueger → Michael Gianaris; joined: Aber Kawas; left: Liz Krueger/);
  assert.match(report, /Internet And Technology \(2025\) is no longer in the API's list/);
  assert.match(report, /need review \(dates and a source\)/);
});

test("an existing file that is not valid stops the export; nothing is written", { skip }, () => {
  const dir = join(tmp, "d");
  const db = makeRosterCorpus(join(dir, "corpus.db"), { seats: BASE_SEATS, committees: [FINANCE] });
  const out = join(dir, "snapshots");
  assert.equal(exportTo(db, out).status, 0);
  const m = readSnap(out, "member-terms.json");
  m.rows[0].served_from = "January 1, 2025";
  const bad = serializeSnapshot({ snapshot: "member-terms", build_id: m.build_id, fetched_at: m.fetched_at, rows: m.rows });
  writeFileSync(join(out, "member-terms.json"), bad);
  const committeesBefore = readFileSync(join(out, "senate-committees.json"), "utf8");
  update(db, { seats: [{ member_id: 4, district: 12, short_name: "KAWAS", full_name: "Aber Kawas" }], committees: [committee("Finance", [cmember(4, "Aber Kawas", 12, "CHAIR_PERSON", 1)])] });
  const r = exportTo(db, out);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /served_from "January 1, 2025" is not a YYYY-MM-DD date/);
  assert.equal(readFileSync(join(out, "member-terms.json"), "utf8"), bad);
  assert.equal(readFileSync(join(out, "senate-committees.json"), "utf8"), committeesBefore, "neither file is written");
});

test("a corpus made before #81 and #72 leaves the files alone, with a warning", { skip }, () => {
  const dir = join(tmp, "e");
  const path = join(dir, "corpus.db");
  mkdirSync(dir, { recursive: true });
  const db = new Database(path);
  db.exec(`CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT);
    CREATE TABLE committees (session_year INTEGER, chamber TEXT, name TEXT, raw_json TEXT);
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);`);
  db.prepare("INSERT INTO committees VALUES (2025, 'SENATE', 'Finance', ?)").run(JSON.stringify({ chamber: "SENATE", name: "Finance", sessionYear: 2025, referenceDate: "2025-01-14T09:33:15" }));
  db.close();
  const out = join(dir, "snapshots");
  const r = exportTo(path, out);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /no member_sessions table/);
  assert.match(r.stdout, /list summaries with no members/);
  assert.equal(summaryOf(out).changed, false);
  assert.equal(existsSync(join(out, "member-terms.json")), false);
  assert.equal(existsSync(join(out, "senate-committees.json")), false);
});

test("load-snapshots puts reviewed dates into member_sessions; an emptied date is emptied; a bad file changes nothing", { skip }, () => {
  const dir = join(tmp, "f");
  const db = makeRosterCorpus(join(dir, "corpus.db"), { seats: BASE_SEATS, committees: [FINANCE] });
  const out = join(dir, "snapshots");
  assert.equal(exportTo(db, out).status, 0);
  const m = readSnap(out, "member-terms.json");
  const gianaris = m.rows.find((x) => x.member_id === 1);
  Object.assign(gianaris, { served_from: "2025-01-01", served_until: "2026-11-30", source_url: "https://www.nysenate.gov/senators/michael-gianaris", needs_review: false });
  // A row the corpus does not have: counted and skipped.
  m.rows.push({ member_id: 77, chamber: "SENATE", session_year: 2025, district: 1, short_name: "X", full_name: null, incumbent_as_of_fetch: null, left_observed_at: null, served_from: "2025-01-01", served_until: null, source_url: null, needs_review: false });
  m.rows = sortMembers(m.rows);
  writeFileSync(join(out, "member-terms.json"), serializeSnapshot({ snapshot: "member-terms", build_id: m.build_id, fetched_at: m.fetched_at, rows: m.rows }));

  const r = run("load-snapshots.js", "--db", db, "--dir", out, "--now", NOW);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /3 of 4 rows matched \(1 with dates\)/);
  assert.match(r.stdout, /1 rows are not in this corpus/);
  const read = () => {
    const h = new Database(db, { readonly: true });
    const row = h.prepare("SELECT served_from, served_until, source_url FROM member_sessions WHERE member_id = 1 AND session_year = 2025").get();
    const st = Object.fromEntries(h.prepare("SELECT key, value FROM sync_state WHERE key LIKE 'member_terms_%'").all().map((x) => [x.key, x.value]));
    const n = h.prepare("SELECT COUNT(*) AS n FROM member_sessions").get().n;
    h.close();
    return { row, st, n };
  };
  let got = read();
  assert.deepEqual(got.row, { served_from: "2025-01-01", served_until: "2026-11-30", source_url: "https://www.nysenate.gov/senators/michael-gianaris" });
  assert.deepEqual(got.st, { member_terms_loaded_at: "2026-12-13T12:00:00-05:00", member_terms_with_dates: "1" });
  assert.equal(got.n, 4, "no row added or removed (row-count floors)");

  // Round trip: an export from the loaded corpus keeps the file as it is.
  const before = readFileSync(join(out, "member-terms.json"), "utf8");
  assert.equal(exportTo(db, out).status, 0);
  assert.equal(readFileSync(join(out, "member-terms.json"), "utf8"), before);

  // A person removes a wrong end date: loading empties it.
  gianaris.served_until = null;
  writeFileSync(join(out, "member-terms.json"), serializeSnapshot({ snapshot: "member-terms", build_id: m.build_id, fetched_at: m.fetched_at, rows: m.rows }));
  assert.equal(run("load-snapshots.js", "--db", db, "--dir", out, "--now", NOW).status, 0);
  assert.equal(read().row.served_until, null);

  // A bad file: exit 1, the corpus unchanged.
  gianaris.served_until = "2024-01-01";
  writeFileSync(join(out, "member-terms.json"), serializeSnapshot({ snapshot: "member-terms", build_id: m.build_id, fetched_at: m.fetched_at, rows: m.rows }));
  const bad = run("load-snapshots.js", "--db", db, "--dir", out);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /served_until is before served_from/);
  assert.equal(read().row.served_until, null);

  // No file: nothing to load, exit 0.
  const none = run("load-snapshots.js", "--db", db, "--dir", join(dir, "nowhere"));
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /nothing to load/);
});

test("validateSnapshot: dates, order of dates, https sources, booleans, duplicate keys", () => {
  const row = { member_id: 1, chamber: "SENATE", session_year: 2025, district: 12, served_from: null, served_until: null, source_url: null, needs_review: true };
  const ok = { snapshot: "member-terms", format: 1, rows: [row] };
  assert.deepEqual(validateSnapshot(ok), []);
  const errs = validateSnapshot({ ...ok, rows: [{ ...row, served_from: "2025-02-30x" }, { ...row, source_url: "http://example.com" }, { ...row, district: 13, needs_review: "yes" }, { ...row, district: 14, served_from: "2025-06-01", served_until: "2025-01-01" }] });
  assert.equal(errs.length, 5, errs.join("\n"));
  assert.ok(errs.some((e) => /appears twice/.test(e)));
  assert.ok(errs.some((e) => /not a YYYY-MM-DD date/.test(e)));
  assert.ok(errs.some((e) => /not an https link/.test(e)));
  assert.ok(errs.some((e) => /not true or false/.test(e)));
  assert.ok(errs.some((e) => /before served_from/.test(e)));
  assert.throws(() => parseSnapshot('{"snapshot":"member-terms","format":2,"rows":[]}', "member-terms"), /"format" is 2/);
});

test("merge and diff, as pure functions: a vice chair change is a change, a meeting room is reported", () => {
  const a = committeeRow(committee("Codes", [cmember(1, "A One", 1, "CHAIR_PERSON", 1), cmember(2, "B Two", 2, "VICE_CHAIR", 2)]));
  const b = committeeRow(committee("Codes", [cmember(1, "A One", 1, "CHAIR_PERSON", 1), cmember(3, "C Three", 3, "VICE_CHAIR", 2)], { location: "Room 511 LOB" }));
  const merged = mergeCommittees([{ ...a, needs_review: false, source_url: "https://www.nysenate.gov/" }], [b], { fromSession: 2025 });
  assert.equal(merged[0].needs_review, true);
  assert.equal(merged[0].source_url, "https://www.nysenate.gov/");
  const d = diffCommittees([a], merged);
  assert.match(d.changed[0], /vice chair B Two → C Three/);
  assert.match(d.changed[0], /location "Room 124 CAP" → "Room 511 LOB"/);
  // Only the meeting room changed: reported, but no new review asked.
  const c = committeeRow(committee("Codes", [cmember(1, "A One", 1, "CHAIR_PERSON", 1), cmember(2, "B Two", 2, "VICE_CHAIR", 2)], { location: "Room 511 LOB" }));
  assert.equal(mergeCommittees([{ ...a, needs_review: false }], [c])[0].needs_review, false);

  const m1 = { member_id: 1, chamber: "SENATE", session_year: 2025, district: 1, short_name: "A", full_name: "A One", incumbent_as_of_fetch: true, left_observed_at: null };
  const merged2 = mergeMembers([{ ...m1, served_from: "2025-01-01", served_until: null, source_url: null, needs_review: false }], [{ ...m1, full_name: "A. One" }]);
  assert.equal(merged2[0].needs_review, false, "a name change alone keeps the review");
  assert.match(diffMembers([{ ...m1 }], merged2).other[0], /full_name "A One" → "A. One"/);
});

test("committed snapshot files, if any, are valid (CI checks a reviewer's edits before merge)", () => {
  const dir = join(ROOT, "data", "snapshots");
  for (const [f, kind] of [["member-terms.json", "member-terms"], ["senate-committees.json", "senate-committees"]]) {
    const p = join(dir, f);
    if (!existsSync(p)) continue;
    const obj = parseSnapshot(readFileSync(p, "utf8"), kind);
    assert.deepEqual(validateSnapshot(obj), [], `${f}`);
  }
});
