// Session rollover on a frozen clock (#197 M1/M2, #191 frozen New York clock). Ported from the
// 2026-12-22 pinning tests (review.cjs: the four New York controls, even_start, UTC_host), with a
// frozen clock preload and a scratch database instead of the host clock and hand copies.
//
// M1: fetch-data.js --start-year=2026 stepped through even session ids and never fetched 2027.
//     Only the session loop is normalized; calendar-year types (agendas, calendars,
//     transcripts) still start at 2026.
// M2: the default session and the build cutoffs used the host's zone. On a UTC host, 10 p.m.
//     on Dec 31, 2026 in New York is already 2027, so the next Legislature was picked early.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { frozenClockArgs } from "./helpers/frozen-clock.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — fetch-data.js needs it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "nys-rollover-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const HOSTS = ["UTC", "America/New_York"];

// ─── The four New York controls, plus UTC_host, in the MCP and scripts ───────

const PROBE = `
const [api, members, finder] = await Promise.all(process.argv.slice(-3).map((p) => import(p)));
const now = new Date();
process.stdout.write(JSON.stringify({
  current: api.currentSessionYear(),
  sessionAt: members.sessionAt(now),
  sessionAtDefault: members.sessionAt(),
  // As the pinning test did: the raw calendar year of the day (even in 2028), which the finder
  // must turn into the session itself.
  videoPage: finder.assemblyBillVideoPage("A1", Number(new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric" }).format(now))),
}));
`;

function probe(frozen, tz) {
  const r = spawnSync(process.execPath, [
    ...frozenClockArgs(), "--input-type=module", "-e", PROBE,
    pathToFileURL(join(ROOT, "dist", "api.js")).href,
    pathToFileURL(join(ROOT, "scripts", "lib", "members.js")).href,
    pathToFileURL(join(ROOT, "dist", "videoFinder.js")).href,
  ], { env: { PATH: process.env.PATH, TZ: tz, FROZEN_NOW: frozen }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const CONTROLS = {
  "2026-12-31T12:00:00-05:00": 2025,
  "2027-01-01T12:00:00-05:00": 2027,
  "2027-01-06T12:00:00-05:00": 2027,
  "2028-12-31T12:00:00-05:00": 2027,
};

for (const tz of HOSTS) {
  test(`the four New York controls hold on a ${tz} host (currentSessionYear, sessionAt, Assembly video page term)`, () => {
    for (const [frozen, want] of Object.entries(CONTROLS)) {
      const got = probe(frozen, tz);
      assert.equal(got.current, want, `currentSessionYear at ${frozen}`);
      assert.equal(got.sessionAt, want, `sessionAt at ${frozen}`);
      assert.equal(got.sessionAtDefault, want, `sessionAt() at ${frozen}`);
      assert.ok(got.videoPage.includes(`term=${want}`), got.videoPage);
    }
  });
}

test("UTC_host: at 10 p.m. on Dec 31, 2026 in New York, a UTC host still says session 2025", () => {
  for (const tz of HOSTS) {
    const got = probe("2026-12-31T22:00:00-05:00", tz);
    assert.equal(got.current, 2025, tz);
    assert.equal(got.sessionAt, 2025, tz);
  }
});

test("frozen New York clock: Dec 31 → Jan 1 for 2027, 2028 and 2029 on both hosts", () => {
  const cases = [
    ["2026-12-31T23:59:00-05:00", 2025], ["2027-01-01T00:01:00-05:00", 2027],
    ["2027-12-31T23:59:00-05:00", 2027], ["2028-01-01T00:01:00-05:00", 2027],
    ["2028-12-31T23:59:00-05:00", 2027], ["2029-01-01T00:01:00-05:00", 2029],
  ];
  for (const tz of HOSTS) {
    for (const [frozen, want] of cases) assert.equal(probe(frozen, tz).current, want, `${tz} ${frozen}`);
  }
});

test("no session or calendar-year default in src/ or the corpus scripts reads the host's year", () => {
  const files = [
    // betanyc-tools.ts is a vendored copy (its canonical file lives outside this repo); its
    // WHATS-CHANGED date check is not a session default.
    ...readdirSync(join(ROOT, "src")).filter((f) => f.endsWith(".ts") && f !== "betanyc-tools.ts").map((f) => join("src", f)),
    "scripts/fetch-data.js", "scripts/lib/members.js", "scripts/lib/lobbying.js", "scripts/export-snapshots.js",
    // Tests too: a fixture year from the host's clock fails on a UTC host on Dec 31 evening.
    ...readdirSync(join(ROOT, "test")).filter((f) => f.endsWith(".test.js") && f !== "session-rollover.test.js").map((f) => join("test", f)),
  ];
  const offenders = [];
  for (const f of files) {
    readFileSync(join(ROOT, f), "utf8").split("\n").forEach((line, i) => {
      if (/\.getFullYear\(\)/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], "use src/sessionClock.ts or scripts/lib/session-clock.js (New York time)");
});

// ─── fetch-data.js on a frozen clock, with every request answered by a fake ───

const PRELOAD = join(tmp, "fake-api.mjs");
writeFileSync(PRELOAD, `
import { appendFileSync } from "node:fs";
const ok = (result) => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ success: true, message: "", total: 0, result }) });
globalThis.fetch = async (url) => {
  const p = new URL(String(url)).pathname.replace(/^\\/api\\/3/, "");
  appendFileSync(process.env.FAKE_LOG, p + "\\n");
  if (/^\\/(bills|agendas|calendars|transcripts|hearings)\\/\\d{4}$/.test(p)) return ok({ items: [] });
  if (/^\\/members\\/\\d{4}\\/(senate|assembly)$/.test(p)) return ok({ items: [] });
  throw new Error("unexpected request " + p);
};
`);

function fetchData({ types, startYear, frozen, tz }) {
  const name = Math.random().toString(36).slice(2);
  const log = join(tmp, `${name}.log`);
  writeFileSync(log, "");
  const r = spawnSync(process.execPath, [
    ...frozenClockArgs(), "--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", "fetch-data.js"),
    `--types=${types}`, `--start-year=${startYear}`, "--delay-ms=0",
  ], {
    env: {
      PATH: process.env.PATH, TZ: tz, FROZEN_NOW: frozen, FAKE_LOG: log,
      NYS_LEGISLATION_API_KEY: "not-a-real-key-offline", NYS_CORPUS_DB: join(tmp, `${name}.db`),
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return readFileSync(log, "utf8").split("\n").filter(Boolean);
}

test("a future --start-year asks for nothing before it, even in an even year's prefile window", { skip }, () => {
  const asked = fetchData({ types: "bills", startYear: 2031, frozen: "2026-12-10T12:00:00-05:00", tz: "UTC" });
  assert.deepEqual(asked.filter((p) => p.startsWith("/bills/")), []);
});

for (const tz of HOSTS) {
  test(`even_start: --start-year=2026 fetches sessions 2025 and 2027, and calendar years from 2026 (${tz} host)`, { skip }, () => {
    const asked = fetchData({ types: "bills,agendas", startYear: 2026, frozen: "2027-01-06T12:00:00-05:00", tz });
    assert.deepEqual(asked.filter((p) => p.startsWith("/bills/")), ["/bills/2025", "/bills/2027"]);
    assert.deepEqual(asked.filter((p) => p.startsWith("/agendas/")), ["/agendas/2026", "/agendas/2027"]);
  });

  test(`UTC_host cutoffs: on Dec 31, 2026 at 10 p.m. New York, fetch-data stays in 2026 and session 2025 (${tz} host)`, { skip }, () => {
    const asked = fetchData({ types: "bills,members,agendas", startYear: "current", frozen: "2026-12-31T22:00:00-05:00", tz });
    // The current session stays 2025; the next session's prefiled bills come too, as members do
    // (#177 review: bills prefiled in Nov-Dec 2026 belong to session 2027).
    assert.deepEqual(asked.filter((p) => p.startsWith("/bills/")), ["/bills/2025", "/bills/2027"]);
    // Session 2025 is current; 2026 is an even New York year, so the next session's prefiled members come too.
    assert.deepEqual(asked.filter((p) => p.startsWith("/members/")).sort(), [
      "/members/2025/assembly", "/members/2025/senate", "/members/2027/assembly", "/members/2027/senate",
    ]);
    assert.deepEqual(asked.filter((p) => p.startsWith("/agendas/")), ["/agendas/2025", "/agendas/2026"]);
  });
}

for (const tz of HOSTS) {
  test(`prefiles: a full bill fetch in Nov 2026 also fetches session 2027's prefiled bills (${tz} host)`, { skip }, () => {
    const asked = fetchData({ types: "bills", startYear: "current", frozen: "2026-11-20T12:00:00-05:00", tz });
    assert.deepEqual(asked.filter((p) => p.startsWith("/bills/")), ["/bills/2025", "/bills/2027"]);
  });

  test(`prefiles: an odd year fetches no next session (${tz} host)`, { skip }, () => {
    const asked = fetchData({ types: "bills", startYear: "current", frozen: "2027-11-20T12:00:00-05:00", tz });
    assert.deepEqual(asked.filter((p) => p.startsWith("/bills/")), ["/bills/2027"]);
  });
}

// #177 review (C, LOW): odd/even session math written by hand drifts from the clock. The
// "even year minus one" idiom lives only in the clock; everything else calls it.
test("no hand-written 'even year minus one' session math outside the clock", () => {
  const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : /\.(ts|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : []);
  const skipFiles = new Set(["src/sessionClock.ts", "scripts/lib/session-clock.js", "src/betanyc-tools.ts"]);
  const offenders = [];
  for (const f of [...walk("src"), ...walk("scripts")]) {
    if (skipFiles.has(f)) continue;
    readFileSync(join(ROOT, f), "utf8").split("\n").forEach((line, i) => {
      if (/%\s*2\s*===\s*0\s*\?/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, [], "use sessionYearOf from src/sessionClock.ts or scripts/lib/session-clock.js");
});
