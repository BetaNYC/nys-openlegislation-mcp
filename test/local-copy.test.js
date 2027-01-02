// The local copy finds a bill however the API would (#62), and the corpus scripts store calendars
// (#63). Offline: the scripts run with fetch answered from recorded API replies
// (test/fixtures/live) through a preload; the key is a dummy.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture } from "./helpers/fixtures.js";
import { frozenClockPreload, importFlag } from "../scripts/lib/frozen-clock.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — the corpus scripts need it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "test", "fixtures", "live");
const tmp = mkdtempSync(join(tmpdir(), "nys-local-copy-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

// Routes a script's requests to recorded answers. A page past the first is an empty list, as the
// API answers an offset past the end (API Conventions, "Paging"). Anything else is an error, so
// a test cannot pass on a request it did not expect.
const PRELOAD = join(tmp, "recorded-api.mjs");
writeFileSync(PRELOAD, `
import { readFileSync } from "node:fs";
const dir = ${JSON.stringify(FIXTURES)};
const body = (name) => JSON.parse(readFileSync(dir + "/" + name + ".json", "utf8")).body;
const ok = (b) => ({ ok: true, status: 200, statusText: "OK", json: async () => b });
const empty = { success: true, message: "", responseType: "empty list", total: 0, offsetStart: 0, offsetEnd: 0, limit: 0, result: { items: [], size: 0 } };
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const p = u.pathname.replace(/^\\/api\\/3/, "");
  const offset = Number(u.searchParams.get("offset") ?? 1);
  if (offset > 1) return ok(empty);
  if (p === "/calendars/2025") return ok({ ...body("calendars-2025"), total: 2 });
  if (p === "/calendars/2026") return ok(empty);
  if (p.startsWith("/updates/")) return ok({ ...body("updates-agg-calendar-type"), total: 2 });
  // The law, floor transcript and hearing feeds (#75): nothing changed in the window.
  if (/^\\/(laws\\/updates|laws\\/tree\\/updates|transcripts\\/updates|hearings\\/updates)\\//.test(p) || p === "/laws/repealed") return ok(empty);
  if (p === "/calendars/2025/7") return ok(body("calendar-2025-7"));
  if (p === "/calendars/2025/6") return ok(body("calendar-2025-6"));
  throw new Error("unexpected request " + p);
};
`);

// The recorded answers are for 2025 and 2026, so the scripts run on a clock in late 2026.
const CLOCK = frozenClockPreload(tmp);

function run(script, args) {
  const r = spawnSync(process.execPath, [importFlag(CLOCK), "--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", script), ...args, "--delay-ms=0"], {
    env: { ...process.env, NYS_LEGISLATION_API_KEY: "not-a-real-key-offline", NYS_CORPUS_DB: CORPUS, FROZEN_NOW: "2026-12-30T12:00:00-05:00" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `${script} failed:\n${r.stdout}\n${r.stderr}`);
  return r;
}
const rows = (sql) => {
  const db = new Database(CORPUS, { readonly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
};

// ── #63 ───────────────────────────────────────────────────────────────────────

test("the recorded API names it calendarNumber, in a list, a calendar and an update id", () => {
  assert.equal(typeof fixture("calendars-2025").body.result.items[0].calendarNumber, "number");
  assert.equal(fixture("calendars-2025").body.result.items[0].calendarNo, undefined);
  assert.equal(fixture("calendar-2025-7").body.result.calendarNumber, 7);
  assert.deepEqual(fixture("updates-agg-calendar-type").body.result.items[0].id, { year: 2025, calendarNumber: 7 });
});

test("fetch-data.js stores calendars (it stored none: it read calendarNo)", { skip }, () => {
  run("fetch-data.js", ["--types=calendars", "--start-year=2025"]);
  const got = rows("SELECT year, calendar_no FROM calendars ORDER BY calendar_no");
  assert.deepEqual(got, [{ year: 2025, calendar_no: 1 }, { year: 2025, calendar_no: 2 }]);
});

test("sync.js stores a calendar from the update feed (it matched none: it read id.calNo)", { skip }, () => {
  const r = run("sync.js", ["--from=2025-01-01T00:00:00"]);
  const got = rows("SELECT calendar_no, cal_date FROM calendars WHERE calendar_no IN (6, 7) ORDER BY calendar_no");
  assert.deepEqual(got.map((x) => x.calendar_no), [6, 7], r.stdout);
  assert.equal(got[1].cal_date, fixture("calendar-2025-7").body.result.calDate);
});

// ── #62 ───────────────────────────────────────────────────────────────────────

test("the local copy finds a bill typed with an amendment letter, a space, lower case or an even year", { skip }, async () => {
  // The bill as the API recorded it, keyed as the scripts key it (base print number, odd year).
  const bill = fixture("bill-S11-2025-default").body.result;
  const db = new Database(CORPUS);
  db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json) VALUES (?, ?, ?, ?, ?)")
    .run(bill.session, bill.basePrintNo, bill.basePrintNo, bill.title, JSON.stringify(bill));
  db.prepare("INSERT INTO committees (session_year, chamber, name, raw_json) VALUES (?, ?, ?, ?)")
    .run(2025, "SENATE", "Finance", JSON.stringify(fixture("committee-2025-senate-Finance").body.result));
  db.close();

  const { callTool } = await import("../dist/handlers.js");
  const { localPrintNo, sessionOf } = await import("../dist/db.js");
  for (const [print_no, session_year] of [["S11", 2025], ["S11A", 2025], ["s11b", 2025], ["S 11", 2025], ["S11", 2026], ["s11a", 2026]]) {
    const r = await callTool(null, "get_bill", { print_no, session_year }); // no key: the local copy only
    const p = JSON.parse(r.content[0].text);
    assert.equal(p.basePrintNo, "S11", `${print_no} ${session_year}: ${r.content[0].text.slice(0, 200)}`);
  }
  const r = await callTool(null, "get_committee", { committee_name: "finance", chamber: "senate", session_year: 2026 });
  assert.equal(JSON.parse(r.content[0].text).name, "Finance");

  assert.equal(localPrintNo(" a10051a "), "A10051");
  assert.equal(localPrintNo("J1075"), "J1075", "a resolution without a letter is unchanged");
  assert.equal(localPrintNo("X1A"), "X1A", "not a print number: upper-cased, otherwise as given");
  assert.equal(sessionOf(2026), 2025);
  assert.equal(sessionOf(2027), 2027);
});

test("a bill that is not in the copy is still 'not in the local copy', not another bill", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const r = await callTool(null, "get_bill", { print_no: "S12", session_year: 2025 });
  assert.doesNotMatch(r.content[0].text, /"basePrintNo": "S11"/);
});

// ── hearing list order ────────────────────────────────────────────────────────

test("the local copy lists its hearings, newest first (it sorted by a column the table lacks)", { skip }, async () => {
  run("fetch-data.js", ["--types=calendars", "--start-year=2025"]); // the scripts' own schema
  const db = new Database(CORPUS);
  const ins = db.prepare("INSERT OR REPLACE INTO hearing_transcripts (filename, year, has_text, raw_json) VALUES (?, 2025, 0, ?)");
  ins.run("Old.txt", JSON.stringify({ id: 301, filename: "Old.txt", date: "2025-01-27" }));
  ins.run("New.txt", JSON.stringify({ id: 330, filename: "New.txt", date: "2025-11-18" }));
  ins.run("ListOnly.txt", JSON.stringify({ id: 320, filename: "ListOnly.txt" })); // from a list: no date
  db.close();
  assert.ok(!rows("PRAGMA table_info(hearing_transcripts)").some((c) => c.name === "date"), "the real table has no date column");
  const { callTool } = await import("../dist/handlers.js");
  const r = await callTool(null, "list_hearing_transcripts", { year: 2025 }); // no key: the local copy only
  const p = JSON.parse(r.content[0].text);
  assert.deepEqual(p.items.map((h) => h.filename), ["New.txt", "Old.txt", "ListOnly.txt"], r.content[0].text.slice(0, 300));
});

test("January 2027: a 2025 bill asked for with no session_year is pointed to, never swapped in", { skip }, async () => {
  const { callTool } = await import("../dist/handlers.js");
  const last = async (args, tool = "get_bill") => (await callTool(null, tool, args)).content.at(-1).text;
  const NOTE = /asked the current session, 2027\..*the 2025-2026 session has a bill with this number \(".+"\)\..*again with session_year 2025\./;
  const { timing } = await import("../dist/http.js");
  const { sleep, minGapMs } = timing;
  Object.assign(timing, { sleep: async () => {}, minGapMs: 0 });
  // A resolution and S12 of 2025, and a 2027 bill that names S12 as its other number, though S12 itself is not in yet.
  const w = new Database(CORPUS);
  const put = (no, session, more = {}) => w.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json) VALUES (?, ?, ?, 'a title', ?)")
    .run(session, no, no, JSON.stringify({ basePrintNo: no, printNo: no, session, title: "a title", ...more }));
  put("J50", 2025);
  put("S12", 2025);
  put("A1", 2027, { substitutedBy: { basePrintNo: "S12", session: 2027 } });
  w.close();
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-01T12:00:00-05:00") });
  try {
    assert.match(await last({ print_no: "S11" }), NOTE);
    for (const print_no of ["S11-A", "S.11", "S0011", "s 11"]) assert.match(await last({ print_no }), NOTE, print_no);
    for (const tool of ["find_bill_video", "find_bill_discussion"]) assert.match(await last({ print_no: "S11" }, tool), NOTE, tool);
    assert.match(await last({ print_no: "J50" }), NOTE, "a resolution");
    assert.doesNotMatch(await last({ print_no: "S11", text_offset: 4 }), NOTE, "a refused request asked nothing");
    assert.doesNotMatch(await last({ print_no: "S11", "(HTTP 404)": 1 }), NOTE, "a refused request that says 404");
    assert.doesNotMatch(await last({ print_no: "S11", offset: 1 }, "find_bill_video"), NOTE, "a later page");
    assert.doesNotMatch(await last({ print_no: "S11" }, "list_members"), NOTE, "not a tool about one bill");
    // Live: the Senate's API knows the 2027 bill, or has none.
    const api = (status, body) => mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(body), { status }));
    const live = async (tool) => (await callTool("key", tool, { print_no: "S11" })).content.at(-1).text;
    let m = api(200, { success: true, result: { basePrintNo: "S11", printNo: "S11", session: 2027, title: "new" } });
    assert.doesNotMatch(await live("get_bill"), NOTE, "the live answer is the 2027 bill");
    m.mock.restore();
    const missing = { success: false, message: "The requested bill was not found" };
    m = api(404, missing);
    for (const tool of ["get_bill", "get_bill_votes"]) {
      assert.match(await live(tool), NOTE, tool);
      assert.match((await callTool("key", tool, { print_no: "J50" })).content.at(-1).text, NOTE, `${tool}: a resolution`);
    }
    m.mock.restore();
    const VIDEO = ["find_bill_video", "find_bill_discussion"];
    const nothing = { success: true, total: 0, offsetStart: 0, offsetEnd: 0, limit: 25, result: { items: [], size: 0 } };
    const down = { success: false, message: "down" };
    const search = (billStatus, searchStatus) => mock.method(globalThis, "fetch", async (u) => /search/.test(String(u))
      ? new Response(JSON.stringify(searchStatus === 200 ? nothing : down), { status: searchStatus })
      : new Response(JSON.stringify(billStatus === 404 ? missing : down), { status: billStatus }));
    m = search(404, 200);
    for (const tool of VIDEO) assert.match(await live(tool), NOTE, `${tool}: asked, and nothing there`);
    m.mock.restore();
    for (const [bill, transcripts] of [[503, 200], [404, 503], [503, 503]]) {
      m = search(bill, transcripts);
      for (const tool of VIDEO) assert.doesNotMatch(await live(tool), NOTE, `${tool}: bill HTTP ${bill}, transcript search HTTP ${transcripts}`);
      m.mock.restore();
    }
    for (const tool of VIDEO) {
      const r = await callTool(null, tool, { print_no: "S12" });
      assert.deepEqual(JSON.parse(r.content[0].text).same_bill, ["A1"], tool);
      assert.doesNotMatch(r.content.at(-1).text, NOTE, `${tool}: this session has the bill`);
    }
    assert.doesNotMatch(await last({ print_no: "S11", session_year: 2027 }), NOTE, "the year was given");
    assert.doesNotMatch(await last({ print_no: "S99999" }), NOTE, "no such bill before either");
    const db = new Database(CORPUS);
    db.prepare("INSERT INTO bills (session_year, print_no, base_print_no, title, raw_json) VALUES (2027, 'S11', 'S11', 'new', ?)").run(JSON.stringify({ basePrintNo: "S11", printNo: "S11", session: 2027, title: "new" }));
    db.close();
    assert.doesNotMatch(await last({ print_no: "S11" }), NOTE, "2027 has its own S11");
  } finally {
    Object.assign(timing, { sleep, minGapMs });
    mock.timers.reset();
  }
});
