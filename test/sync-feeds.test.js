// scripts/sync.js reads every update feed (#75): the aggregate /updates (bills, agendas,
// calendars), the law feeds (/laws/updates?detail=true, /laws/tree/updates, /laws/repealed),
// floor transcripts (/transcripts/updates) and hearings (/hearings/updates). It writes
// sync_state.fresh_at_<type> for each type whose feed had no failure and whose window follows on
// from that type's previous date (#88), and schema_version. Offline: every request goes to a
// fake fetch in a preload, shaped like the answers recorded live on 2026-12-13; the key is a dummy.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nyCalendarYear } from "../scripts/lib/session-clock.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — sync.js needs it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "nys-sync-feeds-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const KEY = "not-a-real-key-offline-FEEDS";

// FAIL: "" (all work), "bill", "laws" (a changed law document 500s), "lawlist" (the law updates
// list 400s), "floor", "hearing". Requests are logged to REQ_LOG, one path per line.
const PRELOAD = join(tmp, "fake-api.mjs");
writeFileSync(PRELOAD, `
import { appendFileSync } from "node:fs";
const fail = process.env.FAIL ?? "";
const ok = (body) => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(),
  text: async () => JSON.stringify({ success: true, message: "", ...body }) });
const bad = (status) => ({ ok: false, status, statusText: "Failed", headers: new Headers(),
  text: async () => JSON.stringify({ success: false, message: "fake" }) });
const list = (items) => ok({ total: items.length, offsetStart: 1, offsetEnd: items.length, result: { items, size: items.length } });
const tree = (lawId) => ({ lawVersion: { lawId }, info: { lawId, name: lawId + " law", lawType: "CONSOLIDATED" },
  documents: { lawId, locationId: "-CH1", title: lawId, docType: "CHAPTER",
    documents: { items: [{ lawId, locationId: "153", title: "Section 153 (tree)", docType: "SECTION", documents: { items: [], size: 0 } }], size: 1 } } });
globalThis.fetch = async (url) => {
  const p = decodeURIComponent(new URL(String(url)).pathname.replace(/^\\/api\\/3/, ""));
  if (process.env.REQ_LOG) appendFileSync(process.env.REQ_LOG, p + "\\n");
  if (/^\\/agendas\\/\\d{4}$/.test(p)) return list([]);
  if (p.startsWith("/updates/")) return list([{ contentType: "BILL", id: { basePrintNo: "S1", session: 2025 } }]);
  if (p === "/bills/2025/S1") return fail === "bill" ? bad(500) : ok({ result: { session: 2025, basePrintNo: "S1", printNo: "S1", title: "t" } });
  if (p.startsWith("/laws/updates/")) {
    if (fail === "lawlist") return bad(400);
    return list([{ id: { lawId: "ABC", locationId: "153", publishedDate: "2026-12-11" }, contentType: "LAW", action: "Insert", scope: "Law Document" }]);
  }
  if (p.startsWith("/laws/tree/updates/")) return list([{ id: { lawId: "PEN", activeDate: "2026-12-11" }, contentType: "LAW" }]);
  if (p === "/laws/repealed") return ok({ total: 1, offsetStart: 1, offsetEnd: 1, limit: 0,
    result: { items: [{ lawId: "LLC", locationId: "810", publishedDate: "2026-12-04", repealedDate: "2026-12-04" }], size: 1 } });
  if (p === "/laws/ABC" || p === "/laws/PEN") return ok({ result: tree(p.slice(6)) });
  if (p === "/laws/ABC/153") return fail === "laws" ? bad(500)
    : ok({ result: { lawId: "ABC", locationId: "153", title: "Stills", docType: "SECTION", activeDate: "2026-12-11", text: "NEW TEXT" } });
  if (p.startsWith("/transcripts/updates/")) return list([{ transcriptId: { dateTime: "2026-04-21T15:50", sessionType: "Regular Session" }, updateDateTime: "2026-12-11T08:51:02" }]);
  if (p === "/transcripts/2026-04-21T15:50/Regular Session") return fail === "floor" ? bad(500)
    : ok({ result: { dateTime: "2026-04-21T15:50", sessionType: "Regular Session", location: "ALBANY, NEW YORK", text: "FLOOR TEXT" } });
  if (p.startsWith("/hearings/updates/")) return list([{ hearingId: { id: 305, filename: "Agriculture2025.txt" }, dateTime: "2026-12-11T12:36:02" }]);
  if (p === "/hearings/305") return fail === "hearing" ? bad(500)
    : ok({ result: { id: 305, filename: "Agriculture2025.txt", date: "2025-01-27", title: "JOINT HEARING", text: "HEARING TEXT" } });
  throw new Error("unexpected request " + p);
};
`);

const WATERMARK = "2026-12-01T00:00:00-05:00";
const DOWNLOADED = "2026-12-02T00:00:00-05:00"; // after the watermark: the window covers it

const env = (db, extra) => ({ ...process.env, NYS_LEGISLATION_API_KEY: KEY, NYS_CORPUS_DB: db, NYS_API_MIN_INTERVAL_MS: "0", FAIL: "", ...extra });
const node = (script, args, db, extra = {}) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", script), ...args], { env: env(db, extra), encoding: "utf8" });

const readState = (db) => {
  const c = new Database(db, { readonly: true });
  const s = Object.fromEntries(c.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));
  c.close();
  return s;
};

/** A corpus built by fetch-data.js, given dates and settings, then synced. */
function syncWith({ fail = "", state = {}, lawText = true, transcriptText = false, args = [] } = {}) {
  const db = join(tmp, `c-${Math.random().toString(36).slice(2)}.db`);
  const built = node("fetch-data.js", ["--types=agendas", `--start-year=${nyCalendarYear()}`, "--delay-ms=0"], db);
  assert.equal(built.status, 0, built.stderr);
  const w = new Database(db);
  const set = w.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  const defaults = { last_synced_at: WATERMARK, fetched_at_laws: DOWNLOADED, fetched_at_transcripts: DOWNLOADED,
    include_law_text: lawText ? "1" : "0", include_transcript_text: transcriptText ? "1" : "0", ...state };
  for (const [k, v] of Object.entries(defaults)) if (v !== undefined) set.run(k, v);
  for (const [k, v] of Object.entries(state)) if (v === undefined) w.prepare("DELETE FROM sync_state WHERE key = ?").run(k);
  // A PEN section that holds its text: a tree fetched again must not drop it.
  w.prepare("INSERT INTO law_sections (law_id, location_id, title, doc_type, has_text, raw_json) VALUES (?, ?, ?, ?, 1, ?)")
    .run("PEN", "153", "old", "SECTION", JSON.stringify({ text: "KEEP ME" }));
  w.prepare("INSERT INTO law_sections (law_id, location_id, title, doc_type, has_text, raw_json) VALUES (?, ?, ?, ?, 0, ?)")
    .run("LLC", "810", "to be repealed", "SECTION", "{}");
  w.close();
  const reqLog = join(tmp, `req-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(reqLog, "");
  const run = node("sync.js", ["--delay-ms=0", ...args], db, { FAIL: fail, REQ_LOG: reqLog });
  const c = new Database(db, { readonly: true });
  const rows = {
    law: (l, loc) => c.prepare("SELECT * FROM law_sections WHERE law_id=? AND location_id=?").get(l, loc),
    tree: (l) => c.prepare("SELECT * FROM law_trees WHERE law_id=?").get(l),
    floor: c.prepare("SELECT * FROM floor_transcripts").all(),
    hearing: c.prepare("SELECT * FROM hearing_transcripts").all(),
  };
  const out = { ...run, db, state: readState(db), rows, requests: (spawnSync("cat", [reqLog], { encoding: "utf8" }).stdout).trim().split("\n") };
  out.close = () => c.close();
  return out;
}

const SYNCED = ["bills", "agendas", "calendars", "laws", "floor_transcripts", "hearing_transcripts"];
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-0[45]:00$/;

test("sync: every feed works: each type gets fresh_at, the watermark moves, schema_version is written", { skip }, () => {
  const r = syncWith();
  try {
    assert.equal(r.status, 0, r.stderr);
    for (const t of SYNCED) assert.match(r.state[`fresh_at_${t}`] ?? "", ZONED, `fresh_at_${t}`);
    assert.equal(new Set(SYNCED.map((t) => r.state[`fresh_at_${t}`])).size, 1, "one window end for every type");
    assert.equal(r.state.last_synced_at, r.state.fresh_at_bills);
    assert.equal(r.state.schema_version, "5");
    // Law feeds: both trees fetched again, the changed document fetched with its text.
    assert.ok(r.requests.includes("/laws/ABC") && r.requests.includes("/laws/PEN"));
    assert.ok(r.requests.some((p) => /^\/laws\/updates\/.+/.test(p)));
    assert.equal(r.rows.tree("PEN").name, "PEN law");
    assert.match(r.rows.tree("PEN").tree_json, /Section 153 \(tree\)/);
    const abc = r.rows.law("ABC", "153");
    assert.equal(abc.has_text, 1);
    assert.equal(JSON.parse(abc.raw_json).text, "NEW TEXT");
    const pen = r.rows.law("PEN", "153");
    assert.equal(pen.has_text, 1, "a tree fetched again keeps a document's text");
    assert.equal(JSON.parse(pen.raw_json).text, "KEEP ME");
    assert.equal(pen.title, "Section 153 (tree)", "but takes the tree's title");
    assert.equal(r.rows.law("LLC", "810").repealed_date, "2026-12-04");
    // Transcripts: fetched, text dropped on a copy built without transcript text.
    assert.equal(r.rows.floor.length, 1);
    assert.equal(r.rows.floor[0].date_time, "2026-04-21T15:50");
    assert.equal(r.rows.floor[0].year, 2026);
    assert.equal(r.rows.floor[0].has_text, 0);
    assert.equal(JSON.parse(r.rows.floor[0].raw_json).text, undefined);
    assert.equal(JSON.parse(r.rows.floor[0].raw_json).location, "ALBANY, NEW YORK");
    assert.equal(r.rows.hearing[0].filename, "Agriculture2025.txt");
    assert.equal(r.rows.hearing[0].year, 2025);
    assert.equal(r.rows.hearing[0].has_text, 0);
    assert.ok(!(r.stdout + r.stderr).includes(KEY));
  } finally { r.close(); }
});

test("sync: a copy built with transcript text keeps it; without law text, no law document is fetched", { skip }, () => {
  const r = syncWith({ lawText: false, transcriptText: true });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.requests.includes("/laws/ABC/153"), "no document fetch without law text");
    assert.equal(r.rows.law("ABC", "153").has_text, 0);
    assert.equal(r.rows.floor[0].has_text, 1);
    assert.equal(JSON.parse(r.rows.floor[0].raw_json).text, "FLOOR TEXT");
    assert.equal(r.rows.hearing[0].has_text, 1);
  } finally { r.close(); }
});

for (const [fail, type, msg] of [
  ["bill", "bills", /✖ Synced \d+ records in \d+s; 1 failed/],
  ["laws", "laws", /Skipped law ABC 153: API 500/],
  ["lawlist", "laws", /✖ A law updates list could not be read: API 400/],
  ["floor", "floor_transcripts", /Skipped floor transcript 2026-04-21T15:50: API 500/],
  ["hearing", "hearing_transcripts", /Skipped hearing 305: API 500/],
]) {
  test(`sync: a failure in ${type} (${fail}) withholds only ${type}'s fresh_at and the watermark`, { skip }, () => {
    const r = syncWith({ fail });
    try {
      assert.notEqual(r.status, 0, "a failure must not exit 0");
      assert.match(r.stderr + r.stdout, msg);
      assert.equal(r.state[`fresh_at_${type}`], undefined, `${type} gets no fresh_at`);
      assert.equal(r.state.last_synced_at, WATERMARK, "the watermark stays");
      for (const t of SYNCED.filter((x) => x !== type)) assert.match(r.state[`fresh_at_${t}`] ?? "", ZONED, `fresh_at_${t} still written`);
      assert.equal(r.state.schema_version, "5");
      assert.ok(!(r.stdout + r.stderr).includes(KEY));
    } finally { r.close(); }
  });
}

test("sync: a type whose previous date is before the window (or missing) gets no fresh_at", { skip }, () => {
  // Laws never dated (an older copy), transcripts downloaded after the window starts: fine.
  const r = syncWith({ state: { fetched_at_laws: undefined, fetched_at_transcripts: "2026-12-02T00:00:00-05:00" } });
  try {
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.state.fresh_at_laws, undefined);
    assert.match(r.stderr, /laws: this window starts .*not recorded.*fetch-data -- --types=laws/s);
    // fetched_at_transcripts is AFTER the window's start: the window covers it, so it is fresh.
    assert.match(r.state.fresh_at_floor_transcripts ?? "", ZONED);
    assert.match(r.state.fresh_at_bills ?? "", ZONED);
  } finally { r.close(); }
  // --from later than the laws' date leaves a gap.
  const g = syncWith({ args: ["--from=2026-12-05T00:00:00"] });
  try {
    assert.equal(g.state.fresh_at_laws, undefined, "the gap from 2026-12-02 to 2026-12-05 is not covered");
    assert.equal(g.state.fresh_at_bills, undefined, "bills were last synced 2026-12-01, before --from");
  } finally { g.close(); }
});

test("fetch-data.js leaves include_law_text alone when it does not download laws, and writes schema_version", { skip }, () => {
  const db = join(tmp, "flags.db");
  const year = `--start-year=${nyCalendarYear()}`;
  assert.equal(node("fetch-data.js", ["--types=agendas", year, "--delay-ms=0"], db).status, 0);
  const w = new Database(db);
  w.prepare("INSERT INTO sync_state (key, value) VALUES ('include_law_text', '1'), ('include_transcript_text', '1') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  w.close();
  const again = node("fetch-data.js", ["--types=agendas", year, "--delay-ms=0"], db);
  assert.equal(again.status, 0, again.stderr);
  const s = readState(db);
  assert.equal(s.include_law_text, "1", "a run without laws does not flip a copy with law text");
  assert.equal(s.include_transcript_text, "1");
  assert.equal(s.schema_version, "5");
});
