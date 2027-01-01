// nyassembly.gov into the local corpus and out through the tools (#98, #99, #100; part of #85).
//
// Hermetic: the saved pages in test/fixtures/nyassembly/ stand in for the site (a fake fetcher
// maps each URL to one), a temp corpus, no network, no key. Parse -> store -> answer, history
// kept on a change, nothing written for an unchanged record, and nothing written for a part
// with one broken page.

import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";

const site = await import("../scripts/fetch-assembly-site.js");
const store = await import("../scripts/lib/assembly-site-store.js");
const { AssemblyStopError } = await import("../scripts/assembly/fetch.js");
const { AGENDA_INDEX_URL, CALENDAR_INDEX_URL, HEARING_CALENDAR_URL, SESSION_CALENDAR_URL } = await import("../scripts/assembly/parse/index.js");

const FX = join(import.meta.dirname, "fixtures", "nyassembly");
const page = (name) => readFileSync(join(FX, name), "utf8");
const NO_HEARINGS = page("comm159_hear.html").replace(/<section class="hrg-info">[\s\S]*?<\/section> <!-- end hrg-info -->/g, "");

/** A fake fetcher: each URL to a saved page; `over` replaces a URL's page (a string, or a function
 * that throws). Records every URL asked. */
function fakeFetcher(over = {}) {
  const pages = {
    [site.COMMITTEE_INDEX_URL]: page("comm.html"),
    [site.LEADERSHIP_URL]: page("leadership.html"),
    [site.MEMBERS_URL]: page("mem.html"),
    [AGENDA_INDEX_URL]: page("agen.html"),
    [CALENDAR_INDEX_URL]: page("sked.html"),
    [HEARING_CALENDAR_URL]: page("hear.html"),
    [SESSION_CALENDAR_URL]: page("calendar.html"),
  };
  const calls = [];
  return {
    calls,
    async get(url) {
      calls.push(url);
      if (url in over) {
        const v = over[url];
        if (typeof v === "function") return v(url);
        return { body: v };
      }
      if (pages[url]) return { body: pages[url] };
      if (/[?&]sec=membership/.test(url)) return { body: page("comm159_mem.html") };
      // Science & Technology's hearings page; every other committee's, the same page with no hearings.
      if (/[?&]sec=hearings/.test(url)) return { body: /[?&]id=159&/.test(url) ? page("comm159_hear.html") : NO_HEARINGS };
      if (/[?&]sh=agen2/.test(url)) return { body: page("agen2.html") };
      // calnum 903 is the resolutions calendar, a different page (#145); the rest are No. 63 in four versions.
      if (/[?&]sh=sked2&calnum=903&/.test(url)) return { body: page("sked2_903.html") };
      if (/[?&]sh=sked2/.test(url)) return { body: page("sked2.html") };
      throw new Error(`no fixture for ${url}`);
    },
  };
}

function freshDb(path = ":memory:") {
  const db = new Database(path);
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
  return db;
}

let clock = Date.parse("2026-12-13T08:00:00Z");
const now = () => new Date(clock);
const run = (db, fetcher, parts, extra = {}) => site.runAssemblySite({ db, fetcher, parts: site.resolveParts(parts), now, log: () => {}, ...extra });
const rows = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const state = (db) => Object.fromEntries(db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));
const ROSTER_159 = site.rosterUrl(159);

test("resolveParts reads names and groups, in a fixed order, and refuses unknown ones", () => {
  assert.deepEqual(site.resolveParts("session-calendar,committees"), ["session-calendar", "committees"].sort((a, b) => site.PARTS.indexOf(a) - site.PARTS.indexOf(b)));
  assert.deepEqual(site.resolveParts("daily"), ["agendas", "calendars", "hearings", "session-calendar"]);
  assert.ok(site.resolveParts("weekly").includes("roster") && !site.resolveParts("weekly").includes("subcommittee-roster"));
  assert.ok(site.resolveParts("all").includes("subcommittee-roster"));
  assert.throws(() => site.resolveParts("rosters"), /unknown part "rosters"/);
  assert.throws(() => site.resolveParts(""), /give --part/);
});

test("every part parses, stores and dates itself; a second run with nothing changed writes nothing", { skip }, async () => {
  const db = freshDb();
  const f = fakeFetcher();
  const first = await run(db, f, "weekly");
  assert.equal(first.failed, 0);
  assert.equal(first.stopped, null);
  // /comm/ once, though committees, roster and committee-hearings all need it.
  assert.equal(f.calls.filter((u) => u === site.COMMITTEE_INDEX_URL).length, 1);
  // 1 agenda index + 1 agenda, 1 calendar index + 5 calendars, hearings, session calendar,
  // /comm/, 39 rosters, leadership, members, 39 hearings tabs.
  assert.equal(f.calls.length, 2 + 6 + 1 + 1 + 1 + 39 + 1 + 1 + 39);
  assert.equal(rows(db, "assembly_committees"), 99);
  assert.equal(rows(db, "assembly_leadership"), 42);
  assert.equal(rows(db, "assembly_members_site"), 150);
  assert.equal(rows(db, "assembly_agendas"), 1);
  assert.equal(rows(db, "assembly_floor_calendars"), 5);
  // The resolutions calendar is stored as such, not as a regular calendar (#145).
  const kinds = db.prepare("SELECT calnum, json_extract(raw_json, '$.kind') AS kind, json_extract(raw_json, '$.number') IS NULL AS no_number FROM assembly_floor_calendars ORDER BY calnum, calver").all();
  assert.deepEqual(kinds.map((k) => [k.calnum, k.kind, k.no_number]),
    [[63, "calendar", 0], [63, "calendar", 0], [63, "calendar", 0], [63, "calendar", 0], [903, "resolutions", 1]]);
  assert.equal(rows(db, "assembly_hearings"), 3 + 9);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM legislature_session_days WHERE year = 2027").get().n, 62);
  assert.equal(db.prepare("SELECT MIN(date) AS d FROM legislature_session_days").get().d, "2027-01-06");
  const s = state(db);
  for (const p of site.resolveParts("weekly")) assert.equal(s[store.fetchedAtKey(p)], "2026-12-13T03:00:00-05:00", p);
  assert.equal(s.schema_version, "7");
  // No email is kept anywhere.
  for (const t of ["assembly_leadership", "assembly_members_site"]) {
    assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all()), /@|email/i, t);
  }
  // Leadership keeps the three vacant posts (no member named).
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assembly_leadership WHERE vacant = 1").get().n, 3);

  const before = Object.fromEntries(["assembly_committees", "assembly_committee_members", "assembly_leadership", "assembly_members_site",
    "assembly_agendas", "assembly_agenda_items", "assembly_floor_calendars", "assembly_floor_calendar_entries", "assembly_hearings", "legislature_session_days"]
    .map((t) => [t, rows(db, t)]));
  clock += 86_400_000;
  const f2 = fakeFetcher();
  const second = await run(db, f2, "weekly");
  for (const r of second.results) assert.equal(r.counts.added + r.counts.changed + r.counts.removed, 0, r.part);
  for (const [t, n] of Object.entries(before)) assert.equal(rows(db, t), n, `${t}: an unchanged record writes nothing`);
  // Agendas and calendars already stored are not read again: only the two index pages.
  assert.equal(f2.calls.filter((u) => /sh=(agen2|sked2)/.test(u)).length, 0);
  assert.equal(state(db)[store.fetchedAtKey("roster")], "2026-12-14T03:00:00-05:00", "the date still moves");
});

test("a changed roster keeps its history: a new version for the change, a removed version for the member gone", { skip }, async () => {
  const db = freshDb();
  await run(db, fakeFetcher(), "roster");
  const changed = page("comm159_mem.html")
    .replace(/<li class="mem-item">(?:(?!<li class="mem-item">)[\s\S])*?Clyde-Vanel[\s\S]*?<\/li>/, "")
    .replace(/ Alex Bores/g, " Alexander Bores");
  assert.doesNotMatch(changed, /Clyde-Vanel/);
  clock += 7 * 86_400_000;
  const r = await run(db, fakeFetcher({ [ROSTER_159]: changed }), "roster");
  assert.deepEqual(r.results[0].counts, { added: 0, changed: 1, removed: 1, same: 39 * 9 - 2 });
  const vanel = db.prepare("SELECT version, removed, name FROM assembly_committee_members WHERE key = 'asm-comm-159|33' ORDER BY version").all();
  assert.deepEqual(vanel.map((v) => [v.version, v.removed, v.name]), [[1, 0, "Clyde Vanel"], [2, 1, "Clyde Vanel"]]);
  const bores = db.prepare("SELECT version, name FROM assembly_committee_members WHERE key = 'asm-comm-159|73' ORDER BY version").all();
  assert.deepEqual(bores.map((v) => [v.version, v.name]), [[1, "Alex Bores"], [2, "Alexander Bores"]]);
  // The other committees (the same saved page) are untouched.
  assert.equal(db.prepare("SELECT MAX(version) AS v FROM assembly_committee_members WHERE committee_key = 'asm-comm-1'").get().v, 1);
  // Back again: added anew, as version 3.
  clock += 7 * 86_400_000;
  await run(db, fakeFetcher(), "roster");
  assert.deepEqual(db.prepare("SELECT version, removed FROM assembly_committee_members WHERE key = 'asm-comm-159|33' ORDER BY version DESC LIMIT 1").get(), { version: 3, removed: 0 });
});

test("all or nothing: one broken roster page writes nothing for the part, and the other parts still run", { skip }, async () => {
  const db = freshDb();
  const broken = page("comm159_mem.html").replace(/comm-memlist-wrapper/g, "comm-somethingelse");
  const r = await run(db, fakeFetcher({ [ROSTER_159]: broken }), "committees,roster,leadership");
  assert.equal(r.failed, 1);
  const roster = r.results.find((x) => x.part === "roster");
  assert.equal(roster.ok, false);
  assert.match(roster.error, /committee roster page failed its contract: no Members section/);
  assert.equal(roster.url, ROSTER_159);
  assert.equal(rows(db, "assembly_committee_members"), 0, "not one roster written");
  assert.equal(state(db)[store.fetchedAtKey("roster")], undefined, "and no date");
  assert.equal(rows(db, "assembly_committees"), 99, "committees worked");
  assert.equal(rows(db, "assembly_leadership"), 42, "leadership worked");
});

test("a broken agenda or calendar page fails its part and leaves the archive as it was", { skip }, async () => {
  const db = freshDb();
  const r = await run(db, fakeFetcher({ [CALENDAR_INDEX_URL]: page("sked.html").replace(/Assembly Calendar/g, "Something") }), "calendars,agendas");
  assert.equal(r.results.find((x) => x.part === "calendars").ok, false);
  assert.equal(rows(db, "assembly_floor_calendars"), 0);
  assert.equal(rows(db, "assembly_agendas"), 1);
});

test("the site refuses (403, 429, a robot check): every part stops at once and the stopped part writes nothing", { skip }, async () => {
  const db = freshDb();
  const stop = (url) => { throw new AssemblyStopError(`403 Forbidden from ${url}: stop the Assembly step`, { url, status: 403, kind: "blocked" }); };
  const f = fakeFetcher({ [site.rosterUrl(3)]: stop });
  const r = await run(db, f, "committees,roster,leadership,members");
  assert.ok(r.stopped instanceof AssemblyStopError);
  assert.deepEqual(r.results.map((x) => [x.part, x.ok, Boolean(x.stopped), Boolean(x.skipped)]),
    [["committees", true, false, false], ["roster", false, true, false], ["leadership", false, false, true], ["members", false, false, true]]);
  assert.equal(rows(db, "assembly_committee_members"), 0);
  assert.ok(!f.calls.includes(site.LEADERSHIP_URL), "nothing more asked of the site");
});

test("a subcommittee may list no chair and no members when its page says so; a standing committee may not", { skip }, async () => {
  const { parseCommitteeRoster } = await import("../scripts/assembly/parse/index.js");
  const empty = page("comm144_mem.html"); // read 2026-12-13: "No Members at this time."
  assert.deepEqual(parseCommitteeRoster(empty, { subcommittee: true }),
    { name: "Subcommittee on Agricultural Production & Technology", chairs: [], members: [] });
  assert.throws(() => parseCommitteeRoster(empty), /no Chair section/);
  const silent = empty.replace(/No <em>Members<\/em> at this time\./, "");
  assert.throws(() => parseCommitteeRoster(silent, { subcommittee: true }), /does not say "No Members at this time"/);

  const db = freshDb();
  const r = await run(db, fakeFetcher({ [site.rosterUrl(144)]: empty }), "subcommittee-roster", { limit: 2 });
  assert.equal(r.failed, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assembly_committee_members WHERE committee_key = 'asm-comm-144'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assembly_committee_members WHERE committee_key = 'asm-comm-117'").get().n, 9);
});

test("--limit caps the detail pages, stores what it read, and does not date the part", { skip }, async () => {
  const db = freshDb();
  const f = fakeFetcher();
  const r = await run(db, f, "roster", { limit: 2 });
  assert.equal(f.calls.length, 3);
  assert.equal(r.results[0].limited, true);
  assert.equal(db.prepare("SELECT COUNT(DISTINCT committee_key) AS n FROM assembly_committee_members").get().n, 2);
  assert.equal(state(db)[store.fetchedAtKey("roster")], undefined);
});

test("a floor calendar posted again is read again and stored as a new version", { skip }, async () => {
  const db = freshDb();
  await run(db, fakeFetcher(), "calendars");
  clock += 3_600_000;
  const reposted = page("sked.html").replace("05:25 PM", "06:10 PM");
  const changedCal = page("sked2.html").replace("(Otis, Bores)", "(Otis, Bores, Vanel)");
  const f = fakeFetcher({ [CALENDAR_INDEX_URL]: reposted, "https://nyassembly.gov/leg/?sh=sked2&calnum=63&calver=C": changedCal });
  const r = await run(db, f, "calendars");
  assert.deepEqual(f.calls, [CALENDAR_INDEX_URL, "https://nyassembly.gov/leg/?sh=sked2&calnum=63&calver=C"]);
  assert.equal(r.results[0].counts.changed, 1);
  const v = db.prepare("SELECT version, posted_at FROM assembly_floor_calendars WHERE key = '2026|63|C' ORDER BY version").all();
  assert.deepEqual(v, [{ version: 1, posted_at: "2026-06-05 05:25 PM" }, { version: 2, posted_at: "2026-06-05 06:10 PM" }]);
  // Each version keeps its own entries.
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assembly_floor_calendar_entries WHERE calendar_key = '2026|63|C' AND version = 1").get().n, 79);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM assembly_floor_calendar_entries WHERE calendar_key = '2026|63|C' AND version = 2").get().n, 79);
  assert.ok(db.prepare("SELECT sponsors FROM assembly_floor_calendar_entries WHERE calendar_key = '2026|63|C' AND version = 2 AND sponsors LIKE '%Vanel%'").get());
});

test("the hearing calendar's release date alone is not a change", { skip }, async () => {
  const db = freshDb();
  await run(db, fakeFetcher(), "hearings");
  const r = await run(db, fakeFetcher({ [HEARING_CALENDAR_URL]: page("hear.html").replace("December 11, 2026", "December 12, 2026") }), "hearings");
  assert.deepEqual(r.results[0].counts, { added: 0, changed: 0, removed: 0, same: 3 });
});

test("a session calendar with a day moved is a new version of that year; the old one is kept", { skip }, async () => {
  const db = freshDb();
  await run(db, fakeFetcher(), "session-calendar");
  await run(db, fakeFetcher({ [SESSION_CALENDAR_URL]: page("calendar.html").replace("Session Days: January 6, January 11,", "Session Days: January 6, January 10,") }), "session-calendar");
  assert.deepEqual(db.prepare("SELECT version, COUNT(*) AS n FROM legislature_session_days GROUP BY version").all(), [{ version: 1, n: 62 }, { version: 2, n: 62 }]);
  assert.ok(db.prepare("SELECT 1 FROM legislature_session_days WHERE version = 2 AND date = '2027-01-10'").get());
});

// ─── The tools, from a corpus built by the script ─────────────────────────────

const CORPUS = join(mkdtempSync(join(tmpdir(), "nys-asm-site-")), "corpus.db");
if (Database) {
  const db = freshDb(CORPUS);
  clock = Date.parse("2026-12-13T08:00:00Z");
  const r = await run(db, fakeFetcher(), "weekly");
  if (r.failed || r.stopped) throw new Error(`building the test corpus failed: ${JSON.stringify(r.results)}`);
  db.close();
}
process.env.NYS_CORPUS_DB = CORPUS;
delete process.env.NYS_LEGISLATION_API_KEY;
const { callTool } = await import("../dist/handlers.js");
const { ANSWER_BUDGET } = await import("../dist/limits.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const json = (r) => JSON.parse(r.content[0].text);
const call = async (name, args) => {
  const r = await callTool(null, name, args);
  assert.ok(Buffer.byteLength(text(r)) <= ANSWER_BUDGET, `${name} answer is under the budget`);
  return r;
};

test("list_committees for the Assembly: every committee, current per nyassembly.gov, no party", { skip }, async () => {
  const r = await call("list_committees", { chamber: "assembly" });
  const p = json(r);
  assert.equal(p.total, 99);
  assert.equal(p.items.length, 99);
  assert.equal(p.items[0].group, "Standing Committees");
  const st = p.items.find((c) => c.id === 159);
  assert.deepEqual(st.chairs, [{ role: "Chair", name: "Steven Otis" }]);
  assert.equal(st.memberCount, 9);
  assert.equal(p.items.find((c) => c.group === "Subcommittees").memberCount, null, "subcommittee rosters not read here");
  assert.match(p.betanyc.note, /^Current per nyassembly\.gov as of 2026-12-13T03:00:00-05:00; collected by BetaNYC\./);
  assert.match(p.betanyc.note, /does not publish Assembly committees/);
  assert.match(p.betanyc.note, /no party, vice chair or ranking member/);
  assert.match(text(r), /BetaNYC modified this data: collected by BetaNYC from nyassembly\.gov/);
  assert.match(text(r), /Official record: nyassembly\.gov \(New York State Assembly\), https:\/\/nyassembly\.gov\//);
  assert.match(text(r), /Showing results 1–99 of 99/);
  assert.doesNotMatch(text(r), /legislation\.nysenate\.gov/, "not the Senate's caveat");
});

test("get_committee for the Assembly: the roster, by any spelling of the name, or by its id", { skip }, async () => {
  for (const name of ["Science and Technology", "science & technology", "Committee on Science & Technology", "159", "asm-comm-159"]) {
    const p = json(await call("get_committee", { committee_name: name, chamber: "assembly" }));
    assert.equal(p.key, "asm-comm-159", name);
  }
  const p = json(await call("get_committee", { committee_name: "Science & Technology", chamber: "assembly", session_year: 2026 }));
  assert.equal(p.url, "https://nyassembly.gov/comm/?id=159");
  assert.deepEqual(p.members[0], { name: "Steven Otis", district: 91, role: "chair", firstSeenAt: "2026-12-13T03:00:00-05:00" });
  assert.equal(p.members.length, 9);
  assert.ok(p.members.some((m) => m.name === "Alex Bores" && m.district === 73 && m.role === "member"));
  assert.deepEqual(p.rosterChanges, []);
  assert.match(p.betanyc.note, /no party, vice chair or ranking member/);
  assert.match(p.betanyc.note, /firstSeenAt is when BetaNYC first read a name there, not when the member joined/);
});

test("get_committee for an Assembly committee the site does not list: an error with similar names", { skip }, async () => {
  const r = await call("get_committee", { committee_name: "Science Committee Thing", chamber: "assembly" });
  assert.equal(r.isError, true);
  assert.match(text(r), /lists no Assembly committee named 'Science Committee Thing'/);
  assert.match(text(r), /Similar names: .*Science & Technology/);
});

test("an earlier session is not answered from today's roster: the API's note stands", { skip }, async () => {
  const r = await call("list_committees", { chamber: "assembly", session_year: 2023 });
  assert.doesNotMatch(text(r), /Current per nyassembly\.gov/);
});

test("January 2027, no session_year: an Assembly committee with no meetings yet says to try 2025", { skip }, async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T12:00:00-05:00") });
  try {
    const ask = async (more) => text(await call("get_committee_meetings", { committee_name: "Judiciary", chamber: "assembly", ...more }));
    assert.match(await ask({}), /No results\. No session_year was given, so this asked the current session, 2027\..*such as 2025\./);
    assert.doesNotMatch(await ask({ session_year: 2027 }), /Try another year/);
  } finally {
    mock.timers.reset();
  }
});

test("get_committee_meetings for the Assembly: archived agendas and hearings, earliest first", { skip }, async () => {
  const e = json(await call("get_committee_meetings", { committee_name: "Ethics and Guidance", chamber: "assembly", session_year: 2025 }));
  assert.equal(e.total, 1);
  assert.deepEqual(
    { kind: e.items[0].kind, date: e.items[0].date, time: e.items[0].time, chair: e.items[0].chair, place: e.items[0].place },
    { kind: "assembly_committee_agenda", date: "2026-10-15", time: "01:00 PM", chair: "MCMAHON", place: "Room 423 LOB" }
  );
  assert.match(e.betanyc.note, /Open Legislation API has no Assembly committee meetings/);

  const j = json(await call("get_committee_meetings", { committee_name: "Judiciary", chamber: "assembly", session_year: 2025 }));
  const deed = j.items.find((i) => i.title === "Deed Theft");
  assert.equal(deed.date, "2026-12-16");
  assert.deepEqual(deed.chambers, ["assembly"]);

  const s = json(await call("get_committee_meetings", { committee_name: "Science & Technology", chamber: "assembly", session_year: 2025 }));
  // The 2025 session's five (2025-01-01 to 2026-12-31) of the nine on the page.
  assert.equal(s.total, 5);
  const dates = s.items.map((i) => i.date);
  assert.deepEqual(dates, [...dates].sort());
  assert.equal(s.items.at(-1).title, "Artificial Intelligence in K-12 Education");
});

test("get_legislature_schedule: is the Legislature in session on a date?", { skip }, async () => {
  const yes = json(await call("get_legislature_schedule", { date: "2027-01-06", days: 1 }));
  assert.equal(yes.inSession, true);
  assert.deepEqual(yes.sessionDays, ["2027-01-06"]);
  assert.equal(json(await call("get_legislature_schedule", { date: "2027-01-07", days: 1 })).inSession, false);
  const unknown = json(await call("get_legislature_schedule", { date: "2026-06-01", days: 1 }));
  assert.equal(unknown.inSession, null, "no 2026 session calendar stored");
  assert.match(unknown.betanyc.note, /it has 2027/);
  const week = json(await call("get_legislature_schedule", { date: "2027-01-04", days: 14 }));
  assert.equal(week.inSession, undefined, "only for a single day");
  assert.deepEqual(week.sessionDays, ["2027-01-06", "2027-01-11", "2027-01-12"]);
});

test("get_legislature_schedule: upcoming public hearings, Assembly agendas and floor calendars", { skip }, async () => {
  const r = await call("get_legislature_schedule", { date: "2026-12-14", days: 7 });
  const p = json(r);
  const hearings = p.items.filter((i) => i.kind === "public_hearing");
  assert.deepEqual(hearings.map((h) => [h.date, h.title]), [
    ["2026-12-16", "Deed Theft"],
    ["2026-12-17", "Energy Affordability and Efficiency Programs"],
    ["2026-12-18", "Federal Reinterpretation of the Olmstead Community Integration Mandate"],
  ]);
  assert.equal(hearings[0].listedOn, "joint public hearing calendar");
  assert.match(p.betanyc.note, /only once its transcript is out/);
  assert.match(text(r), /Official record: nyassembly\.gov/);

  const cal = json(await call("get_legislature_schedule", { date: "2026-06-05", days: 1 }));
  const floors = cal.items.filter((i) => i.kind === "assembly_floor_calendar");
  assert.equal(floors.length, 4);
  const c = floors.find((x) => x.label === "Assembly Cal No. 63 C");
  assert.equal(c.billCount, 79);
  assert.equal(c.bills[0], "E1625", "the API's print number form");
  assert.ok(c.bills.every((b) => /^[A-Z]\d+[A-Z]?$/.test(b)));

  const ag = json(await call("get_legislature_schedule", { date: "2026-10-15", days: 1 }));
  assert.equal(ag.items[0].kind, "assembly_committee_agenda");
  assert.equal(ag.items[0].committee, "Ethics and Guidance");
});

// BetaNYC/mcp-server#185: the Senate's meetings, from the agendas in the copy.
test("get_legislature_schedule: Senate committee meetings, and the agendas it has only a summary of", { skip }, async () => {
  const db = new Database(CORPUS);
  db.exec("CREATE TABLE IF NOT EXISTS agendas (year INTEGER NOT NULL, agenda_no INTEGER NOT NULL, week_of TEXT, raw_json TEXT, detail_level TEXT, PRIMARY KEY (year, agenda_no))");
  const bill = (n) => ({ billId: { basePrintNoStr: n } });
  const addendum = (id, modifiedDateTime, meeting, bills) => ({ addendumId: id, modifiedDateTime, meeting, bills: { items: bills.map(bill) } });
  const add = db.prepare("INSERT INTO agendas (year, agenda_no, week_of, raw_json) VALUES (?, ?, ?, ?)");
  add.run(2026, 90, "2026-03-02", JSON.stringify({ id: { number: 90, year: 2026 }, committeeAgendas: { items: [
    { committeeId: { chamber: "SENATE", name: "Health" }, addenda: { items: [
      addendum("A", "2026-03-01T10:00:00", { chair: "Chair One", location: "Room 9", meetingDateTime: "2026-03-04T10:30:00", notes: "\nmoved\n" }, ["S1-2025", "S3-2025"]), // the later one, listed first
      addendum("", "2026-02-26T10:00:00", { chair: "Chair One", location: "Room 1", meetingDateTime: "2026-03-03T09:00:00", notes: "" }, ["S1-2025", "S2-2025"]),
    ] } },
    { committeeId: { chamber: "SENATE", name: "Rules" }, addenda: { items: [addendum("", "2026-03-02T10:00:00", { chair: "", location: "332 CAP", meetingDateTime: "2026-03-05T00:00:00", notes: "OFF THE FLOOR" }, [])] } },
  ] } }));
  add.run(2026, 91, "2026-03-09", JSON.stringify({ id: { number: 91, year: 2026 }, totalCommittees: 3 }));
  db.close();
  const r = await call("get_legislature_schedule", { date: "2026-03-02", days: 7 });
  const p = json(r);
  const base = { kind: "senate_committee_meeting", committee: "Health", chair: "Chair One", agendaId: { year: 2026, number: 90 } };
  assert.deepEqual(p.items, [
    { ...base, date: "2026-03-03", time: "09:00", place: "Room 1", notes: null, billCount: 2, addendum: null, published: "2026-02-26T10:00:00", newerNotices: [{ addendum: "A", date: "2026-03-04" }] },
    { ...base, date: "2026-03-04", time: "10:30", place: "Room 9", notes: "moved", billCount: 2, addendum: "A", published: "2026-03-01T10:00:00" },
    { ...base, date: "2026-03-05", time: null, committee: "Rules", chair: null, place: "332 CAP", notes: "OFF THE FLOOR", billCount: 0, addendum: null, published: "2026-03-02T10:00:00" },
  ]);
  assert.match(p.betanyc.note, /move or postpone this one/);
  // A meeting moved out of the days asked for still says so.
  assert.deepEqual(json(await call("get_legislature_schedule", { date: "2026-03-03", days: 1 })).items[0].newerNotices, [{ addendum: "A", date: "2026-03-04" }]);
  assert.doesNotMatch(p.betanyc.note, /Not listed/);
  assert.match(text(r), /Open Legislation API \(Senate committee meetings\)/);
  const later = json(await call("get_legislature_schedule", { date: "2026-03-11", days: 1 }));
  assert.match(later.betanyc.note, /Not listed: the meetings in Senate agendas 2026 no\. 91, of which this copy has only a summary; with an API key, get_agenda gives them/);

  // Moved weeks later, and the first agenda edited after its addendum: the letter says which is newer.
  const db2 = new Database(CORPUS);
  db2.prepare("INSERT INTO agendas (year, agenda_no, week_of, raw_json) VALUES (?, ?, ?, ?)").run(2026, 92, "2026-04-06", JSON.stringify({ committeeAgendas: { items: [
    { committeeId: { name: "Aging" }, addenda: { items: [
      addendum("A", "2026-04-03T10:00:00", { meetingDateTime: "2026-05-05T09:00:00", notes: "" }, []),
      addendum("", "2026-04-08T10:00:00", { meetingDateTime: "2026-04-07T09:00:00", notes: "" }, []),
    ] } },
  ] } }));
  db2.close();
  const day = async (date) => json(await call("get_legislature_schedule", { date, days: 1 })).items.filter((i) => i.committee === "Aging");
  assert.deepEqual((await day("2026-04-07"))[0].newerNotices, [{ addendum: "A", date: "2026-05-05" }]);
  const moved = await day("2026-05-05");
  assert.equal(moved.length, 1);
  assert.equal(moved[0].newerNotices, undefined);
  // Half a copy answers with what it has, and says what is missing.
  const db3 = new Database(CORPUS);
  const keys = db3.prepare("SELECT key, value FROM sync_state").all();
  const senateOnly = async () => json(await call("get_legislature_schedule", { date: "2026-03-02", days: 7 }));
  db3.exec("DELETE FROM sync_state");
  try {
    const half = await senateOnly();
    assert.match(text(await call("get_legislature_schedule", { date: "2026-03-02", days: 7 })), /Verify critical information at legislation\.nysenate\.gov/);
    assert.equal(half.items.filter((i) => i.kind === "senate_committee_meeting").length, 3);
    assert.match(half.betanyc.note, /^INCOMPLETE: this copy has no nyassembly\.gov data/);
    // The site's rows are still in this copy, without their dates: none is shown.
    const spring = json(await call("get_legislature_schedule", { date: "2026-12-14", days: 31 }));
    assert.deepEqual([spring.sessionDays, spring.items.filter((i) => i.kind !== "senate_committee_meeting")], [[], []]);
  } finally {
    for (const k of keys) db3.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?)").run(k.key, k.value);
  }
  const agendaRows = db3.prepare("SELECT year, agenda_no, week_of, raw_json FROM agendas").all();
  db3.exec("DELETE FROM agendas");
  try {
    assert.match((await senateOnly()).betanyc.note, /^INCOMPLETE: this copy has no Senate agendas/);
  } finally {
    for (const g of agendaRows) db3.prepare("INSERT INTO agendas (year, agenda_no, week_of, raw_json) VALUES (?, ?, ?, ?)").run(g.year, g.agenda_no, g.week_of, g.raw_json);
    db3.close();
  }
});

test("get_legislature_schedule refuses a date that is not YYYY-MM-DD and more than 31 days", { skip }, async () => {
  for (const args of [{ date: "2027-02-30" }, { date: "January 6" }, { days: 32 }, { days: 0 }, { days: 1.5 }]) {
    await assert.rejects(callTool(null, "get_legislature_schedule", args).then((r) => { if (r.isError) throw new Error(text(r)); return r; }), undefined, JSON.stringify(args));
  }
});

// Last, since it changes the corpus the tests above read: a later roster read shows in the answer.
test("get_committee shows what changed between BetaNYC's reads, and today's roster", { skip }, async () => {
  const db = new Database(CORPUS);
  clock = Date.parse("2026-12-20T08:00:00Z");
  const changed = page("comm159_mem.html")
    .replace(/<li class="mem-item">(?:(?!<li class="mem-item">)[\s\S])*?Clyde-Vanel[\s\S]*?<\/li>/, "");
  const r = await run(db, fakeFetcher({ [ROSTER_159]: changed }), "roster");
  db.close();
  assert.equal(r.failed, 0);
  const p = json(await call("get_committee", { committee_name: "Science & Technology", chamber: "assembly" }));
  assert.equal(p.members.length, 8);
  assert.ok(!p.members.some((m) => m.name === "Clyde Vanel"));
  assert.deepEqual(p.rosterChanges, [{ observedAt: "2026-12-20T03:00:00-05:00", change: "removed", name: "Clyde Vanel", district: 33, role: "member" }]);
  assert.match(p.betanyc.note, /since 2026-12-13T03:00:00-05:00/);
  const list = json(await call("list_committees", { chamber: "assembly" }));
  assert.equal(list.items.find((c) => c.id === 159).memberCount, 8);
});

// #91's roster snapshot report checks the Assembly seats against nyassembly.gov's member list.
test("the roster snapshot report flags Assembly seats where nyassembly.gov and the API disagree", { skip }, async () => {
  const { assemblySiteRowsFromDb, assemblySiteDisagreements, renderReport } = await import("../scripts/lib/roster-snapshots.js");
  const db = freshDb();
  assert.equal(assemblySiteRowsFromDb(db, {}), null, "no copy of the site: no check");
  clock = Date.parse("2026-12-13T08:00:00Z");
  await run(db, fakeFetcher(), "members");
  const site = assemblySiteRowsFromDb(db, state(db));
  assert.equal(site.rows.length, 150);
  assert.equal(site.asOf, "2026-12-13T03:00:00-05:00");
  const row = (district, short_name, extra = {}) => ({ member_id: district, chamber: "ASSEMBLY", session_year: 2025, district, short_name, full_name: null, incumbent_as_of_fetch: true, ...extra });
  const bores = site.rows.find((r) => r.district === 73).name; // Alex Bores
  assert.equal(bores, "Alex Bores");
  const api = site.rows.filter((r) => ![1, 2, 3].includes(r.district)).map((r) => row(r.district, r.name.split(" ").pop().toUpperCase().replace(/[^A-Z-]/g, "")));
  api.find((r) => r.district === 73).short_name = "BORES A"; // a trailing initial still matches
  api.push(row(1, "SOMEONE"));                                 // the site lists a different name
  api.push(row(2, "GONE", { incumbent_as_of_fetch: false }));  // not serving: no API member for 2
  api.push(row(151, "EXTRA"));                                 // a district the site does not list
  api.push(row(73, "BORES", { session_year: 2023 }));          // another session: ignored
  const d = assemblySiteDisagreements(api, site, 2025);
  const n = (k) => site.rows.find((r) => r.district === k).name;
  assert.deepEqual(d, [
    `District 1: the API lists SOMEONE; nyassembly.gov lists ${n(1)}`,
    `District 2: nyassembly.gov lists ${n(2)}; the API has no serving member`,
    `District 3: nyassembly.gov lists ${n(3)}; the API has no serving member`,
    "District 151: the API lists EXTRA; nyassembly.gov lists nobody",
  ]);
  const report = renderReport({ build_id: "corpus-x", members: null, committees: null, assemblySite: { asOf: site.asOf, disagreements: d } });
  assert.match(report, /### Assembly seats where nyassembly\.gov \(read 2026-12-13T03:00:00-05:00\) and the API disagree \(4\)/);
  assert.match(renderReport({ build_id: "x", members: null, committees: null, assemblySite: { asOf: site.asOf, disagreements: [] } }), /agree on who holds every Assembly seat/);
  assert.match(renderReport({ build_id: "x", members: null, committees: null }), /were not checked against it/);
});

test("the server's list of site parts matches the script's (about_data's assembly-site date)", async () => {
  const { ASSEMBLY_SITE_PARTS } = await import("../dist/assemblySite.js");
  assert.deepEqual([...ASSEMBLY_SITE_PARTS], store.ASSEMBLY_PARTS);
});
