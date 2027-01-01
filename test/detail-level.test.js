// Summary rows and full rows (#72, #73), the corpus scripts' side.
//  - src/detailLevel.ts and scripts/lib/detail-level.js tell a list summary from a full record
//    the same way, on recorded API answers.
//  - ensureDetailLevel fills detail_level once for rows written before the column existed.
//  - fetch-data.js saves Senate committees whole (list with full=true) plus every version from
//    /history, and writes fetched_at_committees only on a clean run.
//  - fetch-data.js --detail --session=YYYY upgrades summary rows to full records, keeps what it got
//    when an item fails, and asks only for what is left next time.
//  - sync.js marks what it saves 'full'.
// Offline: the scripts run with fetch answered from recorded replies (test/fixtures/live) through a
// preload; the key is a dummy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture } from "./helpers/fixtures.js";
import { inferDetailLevel as inferJs, ensureDetailLevel, INFERRED_KEY } from "../scripts/lib/detail-level.js";

const { inferDetailLevel: inferTs, calendarListRow, agendaListRow, committeeListRow } = await import("../dist/detailLevel.js");

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — the corpus scripts need it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "test", "fixtures", "live");
const tmp = mkdtempSync(join(tmpdir(), "nys-detail-level-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const result = (name) => fixture(name).body.result;

// ── Telling a summary from a full record ─────────────────────────────────────

const SAMPLES = [
  ["bill", result("bills-list-2025").items[0], "summary"],
  ["bill", result("bill-S11-2025-default"), "full"],
  ["agenda", result("agendas-2025").items[0], "summary"],
  ["agenda", result("agenda-2025-1"), "full"],
  ["calendar", result("calendars-2025").items[0], "summary"],
  ["calendar", result("calendars-2026").items[1], "summary"], // has an active list, without its entries
  ["calendar", result("calendar-2025-1"), "full"],
  ["calendar", result("calendar-2025-6"), "full"],
  ["committee", result("committees-2025-senate").items[0], "summary"],
  ["committee", result("committee-2025-senate-Finance"), "full"],
  ["committee", result("committees-2025-senate-full-two").items[0], "full"],
  ["bill", null, "summary"],
];

for (const [kind, rec, want] of SAMPLES) {
  test(`a recorded ${kind} ${want === "full" ? "record" : "list item"} reads as ${want}, the same in the server and the scripts`, () => {
    assert.equal(inferTs(kind, rec), want);
    assert.equal(inferJs(kind, rec), want);
  });
}

test("local list rows take the list item's shape, so a full row does not swell a list (#76)", () => {
  // A full calendar loses its entries and nothing else: it then matches its own list item.
  const full6 = result("calendar-2025-6");
  const row = calendarListRow(full6);
  assert.equal(JSON.stringify(row).includes("entries"), false);
  assert.equal(row.activeLists.items["0"].totalEntries, full6.activeLists.items["0"].totalEntries);
  assert.equal(row.floorCalendar.totalEntries, full6.floorCalendar.totalEntries);
  // A full agenda gives the list item's keys.
  assert.deepEqual(Object.keys(agendaListRow(result("agenda-2025-1"))).sort(), Object.keys(result("agendas-2025").items[0]).sort());
  // A full committee gives the four fields the list sends without full=true.
  assert.deepEqual(
    Object.keys(committeeListRow(result("committee-2025-senate-Finance"))).sort(),
    Object.keys(result("committees-2025-senate").items[0]).sort()
  );
});

// ── ensureDetailLevel ────────────────────────────────────────────────────────

test("ensureDetailLevel adds the column and fills older rows from their shape, once", { skip }, () => {
  const db = new Database(join(tmp, "older.db"));
  db.exec(`
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT);
    CREATE TABLE agendas (year INTEGER, agenda_no INTEGER, week_of TEXT, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT);
  `);
  const j = JSON.stringify;
  db.prepare("INSERT INTO bills VALUES (2025, 'S1', ?)").run(j(result("bills-list-2025").items[0]));
  db.prepare("INSERT INTO bills VALUES (2025, 'S11', ?)").run(j(result("bill-S11-2025-default")));
  db.prepare("INSERT INTO bills VALUES (2025, 'S2', 'not json')").run();
  db.prepare("INSERT INTO agendas VALUES (2025, 1, NULL, ?)").run(j(result("agenda-2025-1")));
  db.prepare("INSERT INTO agendas VALUES (2025, 2, NULL, ?)").run(j(result("agendas-2025").items[1]));
  db.prepare("INSERT INTO calendars VALUES (2025, 1, NULL, ?)").run(j(result("calendars-2025").items[0]));
  db.prepare("INSERT INTO calendars VALUES (2025, 6, NULL, ?)").run(j(result("calendar-2025-6")));

  const first = ensureDetailLevel(db);
  assert.deepEqual(first, { inferred: { bills: 3, agendas: 2, calendars: 2 }, skipped: false });
  const level = (t, k, v) => db.prepare(`SELECT detail_level AS d FROM ${t} WHERE ${k} = ?`).get(v).d;
  assert.equal(level("bills", "print_no", "S1"), "summary");
  assert.equal(level("bills", "print_no", "S11"), "full");
  assert.equal(level("bills", "print_no", "S2"), "summary", "unreadable JSON is not a full record");
  assert.equal(level("agendas", "agenda_no", 1), "full");
  assert.equal(level("agendas", "agenda_no", 2), "summary");
  assert.equal(level("calendars", "calendar_no", 1), "summary");
  assert.equal(level("calendars", "calendar_no", 6), "full");
  assert.ok(db.prepare("SELECT value FROM sync_state WHERE key = ?").get(INFERRED_KEY));

  // Idempotent: the second run scans nothing and changes nothing.
  db.prepare("UPDATE bills SET detail_level = NULL WHERE print_no = 'S11'").run();
  assert.deepEqual(ensureDetailLevel(db), { inferred: {}, skipped: true });
  assert.equal(level("bills", "print_no", "S11"), null);
  db.close();
});

// ── The scripts, offline ─────────────────────────────────────────────────────

// FAIL_PATH (a regexp) fails the matching requests with HTTP 500 (not retried). Each request is
// logged to LOG_FILE, so a test can see what a run asked for.
const PRELOAD = join(tmp, "recorded-api.mjs");
writeFileSync(PRELOAD, `
import { readFileSync, appendFileSync } from "node:fs";
const dir = ${JSON.stringify(FIXTURES)};
const body = (name) => JSON.parse(readFileSync(dir + "/" + name + ".json", "utf8")).body;
const ok = (b) => ({ ok: true, status: 200, statusText: "OK", json: async () => b });
const empty = { success: true, message: "", responseType: "empty list", total: 0, offsetStart: 0, offsetEnd: 0, limit: 0, result: { items: [], size: 0 } };
const failPath = process.env.FAIL_PATH ? new RegExp(process.env.FAIL_PATH) : null;
// FAKE_NOW fixes the clock. The recorded answers are 2025's, so it is late 2026 unless a test says.
if (process.env.FAKE_NOW) {
  const RealDate = Date, now = new RealDate(process.env.FAKE_NOW).getTime(), t0 = RealDate.now();
  globalThis.Date = class extends RealDate {
    constructor(...a) { if (a.length === 0) super(now + (RealDate.now() - t0)); else super(...a); }
    static now() { return now + (RealDate.now() - t0); }
  };
}
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const p = decodeURIComponent(u.pathname.replace(/^\\/api\\/3/, ""));
  if (process.env.LOG_FILE) appendFileSync(process.env.LOG_FILE, p + (u.searchParams.get("full") ? "?full=" + u.searchParams.get("full") : "") + (u.searchParams.get("view") ? "?view=" + u.searchParams.get("view") : "") + "\\n");
  if (failPath && failPath.test(p)) return { ok: false, status: 500, statusText: "Failed", json: async () => ({ success: false, message: "fake failure" }) };
  if (Number(u.searchParams.get("offset") ?? 1) > 1) return ok(empty);
  if (p === "/committees/2025/senate") {
    if (u.searchParams.get("full") !== "true") throw new Error("the committee list must be asked with full=true");
    return ok(body("committees-2025-senate-full-two"));
  }
  if (p === "/committees/2025/senate/Finance/history") return ok(body("committee-2025-senate-Finance-history-full"));
  if (p === "/committees/2025/senate/Internet And Technology/history") return ok(body("committee-2025-senate-IT-history-full"));
  if (p === "/bills/2025/S11") return ok(body(u.searchParams.get("view") === "no_fulltext" ? "bill-S11-2025-no-fulltext" : "bill-S11-2025-default"));
  if (p === "/agendas/2025/1") return ok(body("agenda-2025-1"));
  if (p === "/calendars/2025/6") return ok(body("calendar-2025-6"));
  if (p === "/calendars/2025/7") return ok(body("calendar-2025-7"));
  if (p.startsWith("/updates/")) return ok({ ...body("updates-agg-calendar-type"), total: 2 });
  // The sync's law, transcript and hearing feeds (#75) have nothing to say here.
  if (/^\\/(laws\\/(tree\\/)?updates|laws\\/repealed|transcripts\\/updates|hearings\\/updates)(\\/|$)/.test(p)) return ok(empty);
  throw new Error("unexpected request " + p);
};
`);

function run(script, args, db, env = {}) {
  const log = join(tmp, `log-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(log, "");
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", script), ...args], {
    env: { ...process.env, NYS_LEGISLATION_API_KEY: "not-a-real-key-offline", NYS_CORPUS_DB: db, NYS_API_MIN_INTERVAL_MS: "0", LOG_FILE: log, FAKE_NOW: "2026-12-30T12:00:00-05:00", ...env },
    encoding: "utf8",
  });
  const asked = spawnSync("cat", [log], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  return { ...r, asked };
}
const all = (db, sql, ...p) => {
  const c = new Database(db, { readonly: true });
  try { return c.prepare(sql).all(...p); } finally { c.close(); }
};
const state = (db) => Object.fromEntries(all(db, "SELECT key, value FROM sync_state").map((r) => [r.key, r.value]));

test("fetch-data.js saves Senate committees whole, with every version, and dates a clean run (#72)", { skip }, () => {
  const db = join(tmp, "committees.db");
  // A committee that is no longer current in 2025, from an earlier run: it goes.
  run("fetch-data.js", ["--types=committees", "--start-year=2025", "--delay-ms=0"], db, { FAIL_PATH: "^/committees/" });
  const pre = new Database(db);
  pre.prepare("INSERT INTO committees VALUES (2025, 'SENATE', 'Gone', '{\"name\":\"Gone\"}')").run();
  pre.prepare("INSERT INTO committees VALUES (2023, 'SENATE', 'Older', '{\"name\":\"Older\"}')").run();
  pre.prepare("DELETE FROM sync_state WHERE key = 'start_year'").run();
  pre.prepare("INSERT INTO sync_state VALUES ('include_law_text', '1')").run();
  pre.close();

  const r = run("fetch-data.js", ["--types=committees", "--start-year=2025", "--delay-ms=0"], db);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  // One list call with full=true and one history call per committee, all Senate; nothing else.
  assert.deepEqual(r.asked, [
    "/committees/2025/senate?full=true",
    "/committees/2025/senate/Finance/history?full=true",
    "/committees/2025/senate/Internet And Technology/history?full=true",
  ]);

  const rows = all(db, "SELECT session_year, chamber, name, raw_json FROM committees ORDER BY session_year, name");
  assert.deepEqual(rows.map((x) => `${x.session_year} ${x.name}`), ["2023 Older", "2025 Finance", "2025 Internet And Technology"]);
  const it = JSON.parse(rows[2].raw_json);
  const chair = it.committeeMembers.items.find((m) => m.title === "CHAIR_PERSON");
  assert.equal(chair.fullName, "Kristen Gonzalez");
  assert.equal(it.committeeMembers.items.length, 7);
  assert.equal(it.reformed, null);

  const versions = all(db, "SELECT name, reference_date, reformed FROM committee_versions ORDER BY name, reference_date");
  assert.deepEqual(versions, [
    { name: "Finance", reference_date: "2025-01-14T09:33:15.868871", reformed: null },
    { name: "Internet And Technology", reference_date: "2025-01-14T09:33:15.868871", reformed: "2026-01-06T09:57:43.212688" },
    { name: "Internet And Technology", reference_date: "2026-01-06T09:57:43.212688", reformed: "2026-02-09T16:08:33.013904" },
    { name: "Internet And Technology", reference_date: "2026-02-09T16:08:33.013904", reformed: null },
  ]);

  const s = state(db);
  assert.match(s.fetched_at_committees, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[-+]\d\d:\d\d$/);
  // A --types run leaves the settings of other types alone.
  assert.equal(s.include_law_text, "1");
  assert.equal(s.start_year, undefined);

  // Re-running changes nothing: the same rows, no duplicates.
  const again = run("fetch-data.js", ["--types=committees", "--start-year=2025", "--delay-ms=0"], db);
  assert.equal(again.status, 0);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM committee_versions")[0].n, 4);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM committees")[0].n, 3);
});

test("--types=committees --start-year=current asks only the session current that day (#93)", { skip }, () => {
  const db = join(tmp, "committees-current.db");
  const r = run("fetch-data.js", ["--types=committees", "--start-year=current", "--delay-ms=0"], db, { FAKE_NOW: "2026-12-13T12:00:00-05:00" });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(r.asked[0], "/committees/2025/senate?full=true");
  assert.ok(r.asked.every((p) => p.startsWith("/committees/2025/")));
  assert.equal(state(db).start_year, undefined);
  // Every schema-3 table exists, empty, even when its own script has not run (#95, #97).
  const tables = all(db, "SELECT name FROM sqlite_schema WHERE type = 'table'").map((t) => t.name);
  for (const t of ["assembly_bill_reads", "assembly_votes", "assembly_vote_members", "assembly_memos", "assembly_transcripts", "assembly_transcript_bills"]) {
    assert.ok(tables.includes(t), t);
  }
});

test("a committee history that fails: no committees date, a non-zero exit, the rest saved", { skip }, () => {
  const db = join(tmp, "committees-fail.db");
  const r = run("fetch-data.js", ["--types=committees", "--start-year=2025", "--delay-ms=0"], db, { FAIL_PATH: "^/committees/2025/senate/Finance/history$" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /committees: 1/);
  assert.equal(state(db).fetched_at_committees, undefined);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM committees")[0].n, 2);
  assert.equal(all(db, "SELECT COUNT(*) AS n FROM committee_versions WHERE name = 'Internet And Technology'")[0].n, 3);
});

/** A corpus with summary rows only, as fetch-data's list downloads leave it. */
function summaryCorpus(name) {
  const db = join(tmp, name);
  run("fetch-data.js", ["--types=agendas", "--start-year=2025", "--delay-ms=0"], db, { FAIL_PATH: "." }); // schema only
  const c = new Database(db);
  const j = JSON.stringify;
  const bill = c.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, detail_level) VALUES (?, ?, ?, ?, ?)");
  bill.run(2025, "S11", "S11", j({ ...result("bills-list-2025").items[0], basePrintNo: "S11", printNo: "S11" }), "summary");
  bill.run(2025, "S12", "S12", j({ basePrintNo: "S12", printNo: "S12", session: 2025 }), "summary");
  bill.run(2023, "S11", "S11", j({ basePrintNo: "S11", session: 2023 }), "summary"); // another session: untouched
  c.prepare("INSERT INTO agendas (year, agenda_no, raw_json, detail_level) VALUES (2025, 1, ?, 'summary')").run(j(result("agendas-2025").items[0]));
  c.prepare("INSERT INTO calendars (year, calendar_no, raw_json, detail_level) VALUES (2025, 6, ?, 'summary')").run(j(result("calendars-2025").items[0]));
  c.prepare("INSERT INTO calendars (year, calendar_no, raw_json, detail_level) VALUES (2025, 7, ?, 'full')").run(j(result("calendar-2025-7")));
  c.close();
  return db;
}

test("--detail upgrades a session's summary rows, keeps progress on a failure, and resumes (#73)", { skip }, () => {
  const db = summaryCorpus("detail.db");
  // S12 fails: the run saves the rest, exits non-zero and says how to carry on.
  const first = run("fetch-data.js", ["--detail", "--session=2025", "--types=bills"], db, { FAIL_PATH: "^/bills/2025/S12$" });
  assert.notEqual(first.status, 0, "a failed item must fail the run");
  assert.match(first.stderr, /--detail --session=2025 --types=bills/);
  assert.deepEqual(first.asked, ["/bills/2025/S11", "/bills/2025/S12"], "only the session's summary rows");
  const levels = () => Object.fromEntries(all(db, "SELECT session_year || ' ' || print_no AS k, detail_level AS d FROM bills").map((r) => [r.k, r.d]));
  assert.deepEqual(levels(), { "2025 S11": "full", "2025 S12": "summary", "2023 S11": "summary" });
  const s11 = all(db, "SELECT raw_json, title FROM bills WHERE session_year = 2025 AND print_no = 'S11'")[0];
  assert.ok(JSON.parse(s11.raw_json).amendments, "the whole bill is saved");
  assert.equal(s11.title, result("bill-S11-2025-default").title);
  assert.equal(state(db).detail_at_bills_2025, undefined, "an unfinished pass is not dated");

  // The next run asks only for what is left.
  const fakeS12 = join(tmp, "s12.mjs");
  writeFileSync(fakeS12, `
import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = async (url) => {
  const p = decodeURIComponent(new URL(String(url)).pathname);
  if (p === "/api/3/bills/2025/S12") appendFileSync(process.env.LOG_FILE, "/bills/2025/S12\\n");
  if (p === "/api/3/bills/2025/S12") return { ok: true, status: 200, json: async () => ({ success: true, result: { basePrintNo: "S12", printNo: "S12", session: 2025, title: "t", amendments: { items: {}, size: 0 } } }) };
  return real(url);
};`);
  const log = join(tmp, "resume.txt");
  writeFileSync(log, "");
  const second = spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, "--import", pathToFileURL(fakeS12).href,
    join(ROOT, "scripts", "fetch-data.js"), "--detail", "--session=2026", "--types=bills"], {
    env: { ...process.env, NYS_LEGISLATION_API_KEY: "not-a-real-key-offline", NYS_CORPUS_DB: db, NYS_API_MIN_INTERVAL_MS: "0", LOG_FILE: log },
    encoding: "utf8",
  });
  assert.equal(second.status, 0, `${second.stdout}\n${second.stderr}`);
  assert.deepEqual(spawnSync("cat", [log], { encoding: "utf8" }).stdout.split("\n").filter(Boolean), ["/bills/2025/S12"],
    "2026 means the 2025 session, and S11 is not asked again");
  assert.deepEqual(levels(), { "2025 S11": "full", "2025 S12": "full", "2023 S11": "summary" });
  assert.match(state(db).detail_at_bills_2025, /^\d{4}-/);
});

test("--detail for agendas and calendars covers both years of the session and skips full rows", { skip }, () => {
  const db = summaryCorpus("detail-ac.db");
  const r = run("fetch-data.js", ["--detail", "--session=2025", "--types=agendas,calendars"], db);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(r.asked, ["/agendas/2025/1", "/calendars/2025/6"], "calendar 7 is already full");
  assert.deepEqual(all(db, "SELECT detail_level AS d FROM agendas").map((x) => x.d), ["full"]);
  assert.deepEqual(all(db, "SELECT calendar_no AS n, detail_level AS d FROM calendars ORDER BY n"), [{ n: 6, d: "full" }, { n: 7, d: "full" }]);
  assert.ok(JSON.parse(all(db, "SELECT raw_json FROM agendas")[0].raw_json).committeeAgendas);
  const s = state(db);
  assert.ok(s.detail_at_agendas_2025 && s.detail_at_calendars_2025);
  assert.equal(s.detail_at_bills_2025, undefined, "bills were not asked for");
  assert.equal(all(db, "SELECT detail_level AS d FROM bills WHERE print_no = 'S11' AND session_year = 2025")[0].d, "summary");
});

test("--detail stops after 10 failures in a row, keeping what it saved", { skip }, () => {
  const db = summaryCorpus("detail-stop.db");
  const c = new Database(db);
  for (let i = 100; i < 115; i++) {
    c.prepare("INSERT INTO bills (session_year, print_no, base_print_no, raw_json, detail_level) VALUES (2025, ?, ?, '{}', 'summary')").run(`S${i}`, `S${i}`);
  }
  c.close();
  const r = run("fetch-data.js", ["--detail", "--session=2025", "--types=bills"], db, { FAIL_PATH: "^/bills/2025/S1\\d\\d$" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /10 failures in a row/);
  // Rows go in print_no order as text: S100..S109 fail, so S11 (after S109) is never asked.
  assert.deepEqual(r.asked, Array.from({ length: 10 }, (_, i) => `/bills/2025/S10${i}`));
});

test("--detail needs --session, --session needs --detail, and --detail takes no other type", { skip }, () => {
  const db = join(tmp, "args.db");
  for (const args of [["--detail"], ["--session=2025"], ["--detail", "--session=2025", "--types=members"], ["--no-text"]]) {
    const r = run("fetch-data.js", args, db);
    assert.equal(r.status, 2, args.join(" "));
    assert.deepEqual(r.asked, []);
  }
});

test("a list download marks rows 'summary'; sync.js marks what it saves 'full'", { skip }, () => {
  const db = summaryCorpus("sync.db");
  const r = run("sync.js", ["--delay-ms=0", "--from=2025-01-01T00:00:00"], db);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.deepEqual(all(db, "SELECT calendar_no AS n, detail_level AS d FROM calendars ORDER BY n"), [{ n: 6, d: "full" }, { n: 7, d: "full" }]);
});

test("a dry-run sync on an older corpus without detail_level writes nothing", { skip }, () => {
  const db = join(tmp, "dry.db");
  const c = new Database(db);
  c.exec(`
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT,
      status_desc TEXT, committee TEXT, published_date TEXT, last_updated TEXT, active_version TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT,
      PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE agendas (year INTEGER, agenda_no INTEGER, week_of TEXT, raw_json TEXT, PRIMARY KEY (year, agenda_no));
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, PRIMARY KEY (year, calendar_no));
    CREATE TABLE law_trees (law_id TEXT PRIMARY KEY, name TEXT, law_type TEXT, raw_json TEXT);
    CREATE TABLE law_sections (law_id TEXT, location_id TEXT, title TEXT, doc_type TEXT, has_text INTEGER, raw_json TEXT, PRIMARY KEY (law_id, location_id));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER, raw_json TEXT);
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
  c.close();
  const r = run("sync.js", ["--delay-ms=0", "--dry-run", "--from=2025-01-01T00:00:00"], db);
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  assert.equal(all(db, "PRAGMA table_info(calendars)").some((col) => col.name === "detail_level"), false);
});

test("--detail --no-text asks each bill with view=no_fulltext and still saves it as a full record", { skip }, () => {
  const db = summaryCorpus("detail-notext.db");
  const r = run("fetch-data.js", ["--detail", "--session=2025", "--types=bills", "--no-text"], db, { FAIL_PATH: "^/bills/2025/S12$" });
  assert.deepEqual(r.asked, ["/bills/2025/S11?view=no_fulltext", "/bills/2025/S12?view=no_fulltext"]);
  assert.match(r.stderr, /--types=bills --no-text/, "the rerun command keeps --no-text");
  const row = all(db, "SELECT raw_json, detail_level FROM bills WHERE session_year = 2025 AND print_no = 'S11'")[0];
  assert.equal(row.detail_level, "full");
  assert.deepEqual(JSON.parse(row.raw_json).amendments.items[""].fullTextFormats, []);
  // Without --no-text, the default view, as sync.js saves it.
  const db2 = summaryCorpus("detail-text.db");
  const r2 = run("fetch-data.js", ["--detail", "--session=2025", "--types=bills"], db2, { FAIL_PATH: "^/bills/2025/S12$" });
  assert.equal(r2.asked[0], "/bills/2025/S11");
});
