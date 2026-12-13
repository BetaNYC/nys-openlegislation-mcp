// scripts/fetch-data.js members (#81, #93): full records, one row per session in each member's
// sessionShortNameMap with that session's district, never the year the list was asked for.
// Offline: a preload answers each request with a recorded answer (test/fixtures/live/, recorded
// 2026-12-13 with full=true) and fixes the clock (FAKE_NOW), so the session rollover is tested.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — fetch-data.js needs it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "test", "fixtures", "live");
const tmp = mkdtempSync(join(tmpdir(), "nys-fetch-members-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

// Requests asked are appended to FAKE_LOG. FAKE_FULL_400=1: the API refuses full=true (400), so
// the script must fall back to the summary list and one call per member; the summary rows and
// single records are cut from the recorded full list (their real shape: members.html).
const PRELOAD = join(tmp, "fake-api.mjs");
writeFileSync(PRELOAD, `
import { readFileSync, appendFileSync } from "node:fs";
const FIX = ${JSON.stringify(FIX)};
const body = (name) => JSON.parse(readFileSync(FIX + "/" + name + ".json", "utf8")).body;
const RealDate = Date;
const start = RealDate.now();
const NOW = new RealDate(process.env.FAKE_NOW).getTime();
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW + (RealDate.now() - start)); else super(...a); }
  static now() { return NOW + (RealDate.now() - start); }
};
const ok = (b) => ({ ok: true, status: 200, statusText: "OK", json: async () => b });
const fail = (status) => ({ ok: false, status, statusText: "x", json: async () => ({ success: false, message: "fake " + status }) });
const LISTS = {
  "/members/2025/assembly": "members-2025-assembly-full-all",
  "/members/2025/senate": "members-2025-senate-full-all",
  "/members/2027/assembly": "members-2027-assembly-full-all",
  "/members/2027/senate": "members-2027-senate-full-all",
};
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const p = u.pathname.replace(/^\\/api\\/3/, "");
  appendFileSync(process.env.FAKE_LOG, p + (u.searchParams.get("full") ? "?full" : "") + "\\n");
  if (process.env.FAKE_404 && new RegExp(process.env.FAKE_404).test(p)) return fail(404);
  if (LISTS[p]) {
    if (u.searchParams.get("full") === "true" && process.env.FAKE_FULL_400) return fail(400);
    const b = body(LISTS[p]);
    if (u.searchParams.get("full") === "true") return ok(b);
    const items = b.result.items.map((m) => ({ memberId: m.memberId, shortName: m.shortName, sessionYear: m.sessionYear, districtCode: m.districtCode }));
    return ok({ ...b, result: { ...b.result, items } });
  }
  const m = /^\\/members\\/(\\d{4})\\/(\\d+)$/.exec(p);
  if (m) {
    for (const name of Object.values(LISTS)) {
      const rec = body(name).result.items.find((x) => x.memberId === Number(m[2]));
      if (rec) return ok({ success: true, message: "", responseType: "member-sessions", result: rec });
    }
    return fail(404);
  }
  throw new Error("unexpected request " + p);
};
`);

function run(db, now, { startYear = 2025, env = {} } = {}) {
  const log = join(tmp, `log-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(log, "");
  const r = spawnSync(process.execPath, [
    "--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", "fetch-data.js"),
    "--types=members", `--start-year=${startYear}`, "--delay-ms=0",
  ], {
    env: { ...process.env, NYS_LEGISLATION_API_KEY: "not-a-real-key-offline", NYS_CORPUS_DB: db,
      NYS_API_MIN_INTERVAL_MS: "0", FAKE_NOW: now, FAKE_LOG: log, ...env },
    encoding: "utf8",
  });
  return { ...r, asked: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
}

const newDb = () => join(tmp, `c-${Math.random().toString(36).slice(2)}.db`);
const open = (db) => new Database(db, { readonly: true });
const state = (c) => Object.fromEntries(c.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));

/** An old corpus as 3.0.1 left it: Pretlow's 2009 row holding his 2025 record (#81), a member
 * not in the 2025 list, and settings a members-only run must not change. */
function seedOldCorpus(db) {
  const c = new Database(db);
  c.exec(`CREATE TABLE members (member_id INTEGER NOT NULL, session_year INTEGER NOT NULL, chamber TEXT NOT NULL,
    short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT, PRIMARY KEY (member_id, session_year, chamber));
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);`);
  c.prepare("INSERT INTO members VALUES (539, 2009, 'ASSEMBLY', 'PRETLOW', 89, ?, NULL)")
    .run(JSON.stringify({ memberId: 539, shortName: "PRETLOW", sessionYear: 2025, districtCode: 89 }));
  c.prepare("INSERT INTO members VALUES (1, 2009, 'ASSEMBLY', 'GONE', 5, ?, NULL)")
    .run(JSON.stringify({ memberId: 1, shortName: "GONE", sessionYear: 2009, districtCode: 5 }));
  for (const [k, v] of [["start_year", "2009"], ["include_law_text", "1"], ["include_transcript_text", "1"], ["fetched_at_laws", "2026-12-01T00:00:00-05:00"]]) {
    c.prepare("INSERT INTO sync_state VALUES (?, ?)").run(k, v);
  }
  c.close();
}

test("weekly refresh in December 2026: full records, the next session too, each session's own district", { skip }, () => {
  const db = newDb();
  seedOldCorpus(db);
  const r = run(db, "2026-12-13T12:00:00-05:00");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  // 2025 and, in an even year, 2027 (where the API files Frank Jereis); every list with full=true.
  assert.deepEqual(r.asked.sort(), ["/members/2025/assembly?full", "/members/2025/senate?full", "/members/2027/assembly?full", "/members/2027/senate?full"]);
  const c = open(db);
  const row = (id, y) => c.prepare("SELECT * FROM members WHERE member_id=? AND session_year=? AND chamber='ASSEMBLY'").get(id, y);
  // Pretlow 2009: district 87 (his sessionShortNameMap entry), not the 89 the old row held; raw honest about 2009.
  const p = row(539, 2009);
  assert.equal(p.district, 87);
  assert.equal(p.detail_level, "full");
  const raw = JSON.parse(p.raw_json);
  assert.equal(raw.sessionYear, 2009);
  assert.equal(raw.districtCode, 87);
  assert.equal("incumbent" in raw, false, "a past session's row does not carry today's incumbent flag");
  assert.match(raw.betanyc.note, /latest record \(session 2025\)/);
  assert.equal(row(539, 2025).district, 89);
  assert.equal(JSON.parse(row(539, 2025).raw_json).incumbent, true);
  // Brian Miller: AD-101 through 2021, AD-122 from 2023.
  assert.deepEqual([2017, 2019, 2021, 2023, 2025].map((y) => row(1125, y).district), [101, 101, 101, 122, 122]);
  // Jereis exists only under 2027.
  assert.equal(row(1579, 2027).district, 90);
  assert.equal(row(1579, 2025), undefined);
  // Nothing is deleted: a member the 2025 list does not have keeps the old row.
  assert.equal(row(1, 2009).short_name, "GONE");
  // Seat rows: one per member, session and district; incumbent only for the current session or later.
  const seats = c.prepare("SELECT * FROM member_sessions WHERE chamber='ASSEMBLY' AND session_year=2025").all();
  assert.equal(seats.length, 153);
  assert.equal(new Set(seats.map((s) => s.district)).size, 150);
  assert.deepEqual(seats.filter((s) => s.incumbent_as_of_fetch === 0).map((s) => s.short_name).sort(), ["EPSTEIN", "JONES", "MAMDANI", "SAYEGH"]);
  for (const s of seats.filter((x) => x.incumbent_as_of_fetch === 0)) assert.equal(s.left_observed_at, s.first_seen_at);
  assert.equal(c.prepare("SELECT count(*) n FROM member_sessions WHERE session_year<2025 AND incumbent_as_of_fetch IS NOT NULL").get().n, 0);
  // An alternate short name is not a seat (one 2013 alternate entry carries districtCode 0).
  assert.equal(c.prepare("SELECT count(*) n FROM member_sessions WHERE district=0").get().n, 0);
  const st = state(c);
  assert.match(st.fetched_at_members, /^2026-12-13T12:\d\d:\d\d-05:00$/);
  // A members-only run leaves the rest of the corpus's settings alone.
  assert.equal(st.start_year, "2009");
  assert.equal(st.include_law_text, "1");
  assert.equal(st.include_transcript_text, "1");
  c.close();
});

test("re-running is safe: same rows, first_seen_at and left_observed_at kept, last_seen_at moves", { skip }, () => {
  const db = newDb();
  assert.equal(run(db, "2026-12-13T12:00:00-05:00").status, 0);
  const before = open(db);
  const count = (c, t) => c.prepare(`SELECT count(*) n FROM ${t}`).get().n;
  const [m1, s1] = [count(before, "members"), count(before, "member_sessions")];
  before.close();
  assert.equal(run(db, "2026-12-20T12:00:00-05:00").status, 0);
  const c = open(db);
  assert.equal(count(c, "members"), m1);
  assert.equal(count(c, "member_sessions"), s1);
  const mamdani = c.prepare("SELECT * FROM member_sessions WHERE member_id=1469 AND session_year=2025").get();
  assert.match(mamdani.first_seen_at, /^2026-12-13/);
  assert.match(mamdani.left_observed_at, /^2026-12-13/, "BetaNYC first saw him not serving on the first fetch");
  assert.match(mamdani.last_seen_at, /^2026-12-20/);
  c.close();
});

test("January 2027 rollover: 2027 is fetched, 2025 is kept as history with its last incumbent values", { skip }, () => {
  const db = newDb();
  assert.equal(run(db, "2026-12-13T12:00:00-05:00").status, 0);
  const r = run(db, "2027-01-05T09:00:00-05:00");
  assert.equal(r.status, 0, r.stderr);
  // An odd year: 2025 and 2027 only; no request for 2029.
  assert.deepEqual(r.asked.sort(), ["/members/2025/assembly?full", "/members/2025/senate?full", "/members/2027/assembly?full", "/members/2027/senate?full"]);
  const c = open(db);
  assert.equal(c.prepare("SELECT count(*) n FROM members WHERE session_year=2025 AND chamber='ASSEMBLY'").get().n, 153);
  // 2025 is a past session now: its rows keep what the last fetch in 2026 saw, and its raw records drop incumbent.
  const sayegh = c.prepare("SELECT * FROM member_sessions WHERE member_id=1258 AND session_year=2025").get();
  assert.equal(sayegh.incumbent_as_of_fetch, 0);
  assert.equal("incumbent" in JSON.parse(c.prepare("SELECT raw_json FROM members WHERE member_id=1258 AND session_year=2025").get().raw_json), false);
  assert.equal(c.prepare("SELECT incumbent_as_of_fetch i FROM member_sessions WHERE member_id=1579 AND session_year=2027").get().i, 1);
  c.close();
});

test("weekly refresh with --start-year=current: 2027 alone after January 1, and every 2025 row kept", { skip }, () => {
  const db = newDb();
  assert.equal(run(db, "2026-12-13T12:00:00-05:00", { startYear: "current" }).status, 0);
  const r = run(db, "2027-01-05T09:00:00-05:00", { startYear: "current" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.asked.sort(), ["/members/2027/assembly?full", "/members/2027/senate?full"]);
  const c = open(db);
  assert.equal(c.prepare("SELECT count(*) n FROM members WHERE session_year=2025").get().n, 153 + 67);
  c.close();
});

test("--start-year that is not a year or \"current\" stops with a plain message", { skip }, () => {
  const r = run(newDb(), "2026-12-13T12:00:00-05:00", { startYear: "latest" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--start-year must be a year, such as 2025, or "current"/);
  assert.deepEqual(r.asked, []);
});

test("a 404 is read as an empty session (#54): not a failure, and the run still saves its date", { skip }, () => {
  const ok = run(newDb(), "2026-12-13T12:00:00-05:00", { env: { FAKE_404: "^/members/2027/" } });
  assert.equal(ok.status, 0, ok.stderr);
  const db = newDb();
  const bad = run(db, "2026-12-13T12:00:00-05:00", { env: { FAKE_404: "^/members/2025/senate" } });
  assert.equal(bad.status, 0, "a 404 year is read as empty (#54), as for agendas and calendars");
  const c = open(db);
  assert.equal(c.prepare("SELECT count(*) n FROM members WHERE chamber='SENATE' AND session_year=2025").get().n, 1, "only Kawas, from the 2027 list");
  assert.ok(state(c).fetched_at_members);
  c.close();
});

test("full=true refused (400): falls back to the summary list and one call per member, same rows", { skip }, () => {
  const db = newDb();
  const r = run(db, "2025-06-01T12:00:00-04:00", { env: { FAKE_FULL_400: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.asked.includes("/members/2025/assembly?full"));
  assert.ok(r.asked.includes("/members/2025/assembly"), "the summary list");
  assert.ok(r.asked.includes("/members/2025/539"), "then each member");
  const c = open(db);
  assert.equal(c.prepare("SELECT district FROM members WHERE member_id=539 AND session_year=2009").get().district, 87);
  assert.ok(state(c).fetched_at_members);
  c.close();
});
