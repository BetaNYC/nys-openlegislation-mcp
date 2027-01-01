// scripts/check-freshness.js and scripts/lib/freshness.js (#88): every type's date from
// sync_state (a corpus) or a release manifest's sync_state, its limit, and an exit code a build,
// a watcher or a host can act on: 0 fresh, 1 stale or undated, 2 usage or unreadable. Hermetic.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { checkFreshness, inSeatingWindow, limitDays, typeDate, FRESHNESS_TYPES, SYNCED_TYPES } from "../scripts/lib/freshness.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts", "check-freshness.js");
const tmp = mkdtempSync(join(tmpdir(), "nys-freshness-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const NOW = "2026-12-13T12:00:00-05:00";
const DAY = "2026-12-13T02:00:00-05:00"; // 10 hours before NOW
/** A sync_state where every type is a few hours old. */
const fresh = (over = {}) => ({
  last_synced_at: DAY,
  fresh_at_bills: DAY, fresh_at_agendas: DAY, fresh_at_calendars: DAY, fresh_at_laws: DAY,
  fresh_at_floor_transcripts: DAY, fresh_at_hearing_transcripts: DAY,
  fetched_at_members: "2026-12-10T03:00:00-05:00", fetched_at_committees: "2026-12-10T03:00:00-05:00",
  fetched_at_districts: "2026-12-10T03:00:00-05:00", fetched_at_lobbying: DAY,
  fetched_at_executive_orders: DAY, fetched_at_governor_news: DAY, fetched_at_assembly_news: DAY, fetched_at_state_holidays: DAY,
  ...over,
});

const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
function manifest(state, name = `m-${Math.random().toString(36).slice(2)}.json`) {
  const p = join(tmp, name);
  writeFileSync(p, JSON.stringify({ format: 1, build_id: "corpus-2026-12-13-abc1234", created_at: DAY, source_commit: "abc1234def",
    schema_version: "2", sync_state: { build_id: "corpus-2026-12-13-abc1234", ...state }, row_counts: {}, files: [] }));
  return p;
}

test("lib: a type's date is the latest of its keys", () => {
  assert.equal(typeDate("bills", { last_synced_at: DAY, fresh_at_bills: "2026-12-01T00:00:00-05:00" }).key, "last_synced_at");
  assert.equal(typeDate("laws", { fetched_at_laws: "2026-12-12T00:00:00-05:00", fresh_at_laws: DAY }).key, "fresh_at_laws");
  assert.equal(typeDate("floor_transcripts", { fetched_at_transcripts: DAY }).key, "fetched_at_transcripts");
  assert.equal(typeDate("laws", { last_synced_at: DAY }).at, null, "the sync time is not a date for laws");
  assert.equal(typeDate("members", { fetched_at_members: "2026-06-01T14:00:00" }).at.toISOString(), "2026-06-01T14:00:00.000Z", "an unmarked value is UTC");
  assert.deepEqual(SYNCED_TYPES, ["bills", "agendas", "calendars", "laws", "floor_transcripts", "hearing_transcripts"]);
});

test("lib: limits, with the seating window of an odd year in New York time", () => {
  const at = (s) => new Date(s);
  for (const t of ["bills", "agendas", "calendars"]) assert.equal(limitDays(t, at(NOW)), 2);
  for (const t of ["laws", "floor_transcripts", "hearing_transcripts"]) assert.equal(limitDays(t, at(NOW)), 3);
  assert.equal(limitDays("members", at(NOW)), 9);
  assert.equal(limitDays("committees", at("2027-01-10T12:00:00-05:00")), 2);
  assert.equal(inSeatingWindow(at("2027-01-01T00:30:00-05:00")), true, "starts January 1 in New York");
  assert.equal(inSeatingWindow(at("2027-01-01T03:00:00Z")), false, "still December 31 in New York");
  assert.equal(inSeatingWindow(at("2027-02-15T23:30:00-05:00")), true, "through February 15");
  assert.equal(inSeatingWindow(at("2027-02-16T00:30:00-05:00")), false);
  assert.equal(inSeatingWindow(at("2028-01-10T12:00:00-05:00")), false, "even years are not a new Legislature");
  assert.equal(inSeatingWindow(at("2029-01-10T12:00:00-05:00")), true, "a dated rule, not one year");
});

test("lib: checkFreshness flags a stale type and an undated one", () => {
  const ok = checkFreshness(fresh(), new Date(NOW));
  assert.equal(ok.ok, true);
  assert.equal(ok.rows.length, FRESHNESS_TYPES.length);
  const stale = checkFreshness(fresh({ fresh_at_laws: "2026-12-09T12:00:00-05:00", fetched_at_committees: undefined }), new Date(NOW));
  assert.equal(stale.ok, false);
  assert.deepEqual(stale.rows.filter((r) => !r.ok).map((r) => r.type), ["laws", "committees"]);
  assert.equal(stale.rows.find((r) => r.type === "laws").ageDays, 4);
});

test("CLI --manifest: fresh → exit 0 and a row per type", () => {
  const r = run([`--manifest=${manifest(fresh())}`, `--now=${NOW}`]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /corpus-2026-12-13-abc1234/);
  for (const label of ["bills", "agendas", "calendars", "laws", "floor transcripts", "hearing transcripts", "members", "committees", "district shapes", "lobbying registrations"]) {
    assert.match(r.stdout, new RegExp(`^${label}\\s+2026-12-1\\d`, "m"), label);
  }
  assert.match(r.stdout, /Every type is fresh\./);
});

test("CLI: members 5 days old pass in December and fail in the January 2027 window", () => {
  const p = manifest(fresh({ fetched_at_members: "2026-12-08T12:00:00-05:00", fetched_at_committees: DAY }));
  assert.equal(run(["--manifest", p, "--now", NOW]).status, 0);
  const jan = fresh({ fetched_at_members: "2027-01-05T12:00:00-05:00" });
  // jan's other keys move to January 10 below; district shapes keep their 9-day limit then.
  for (const k of Object.keys(jan)) if (k !== "fetched_at_members") jan[k] = "2027-01-10T02:00:00-05:00";
  const r = run(["--manifest", manifest(jan), "--now=2027-01-10T12:00:00-05:00", "--json"]);
  assert.equal(r.status, 1, r.stdout);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.build_id, "corpus-2026-12-13-abc1234");
  const m = out.rows.find((x) => x.type === "members");
  assert.deepEqual([m.ok, m.limitDays, m.ageDays], [false, 2, 5]);
});

test("#301: a stale Governor's page is reported, and does not stop a build", () => {
  const state = fresh({ fetched_at_governor_news: "2026-12-01T12:00:00-05:00", fetched_at_state_holidays: undefined });
  const r = checkFreshness(state, new Date(NOW));
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.filter((x) => !x.ok).map((x) => [x.type, x.watched]), [["governor_news", true], ["state_holidays", true]]);
  const cli = run([`--manifest=${manifest(state)}`, `--now=${NOW}`]);
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Stale or undated, and not a reason to stop: the Governor's news, State holidays\./);
  assert.doesNotMatch(cli.stdout, /Every type is fresh/);
});

test("lib: district shapes have a 9-day limit, seating window or not (#102)", () => {
  assert.equal(limitDays("districts", new Date(NOW)), 9);
  assert.equal(limitDays("districts", new Date("2027-01-10T12:00:00-05:00")), 9);
  const r = checkFreshness(fresh({ fetched_at_districts: "2026-12-03T12:00:00-05:00" }), new Date(NOW));
  assert.deepEqual(r.rows.filter((x) => !x.ok).map((x) => x.type), ["districts"]);
  assert.equal(checkFreshness(fresh({ fetched_at_districts: undefined }), new Date(NOW)).ok, false, "never fetched: stale");
});

test("lib: lobbying registrations have a 9-day limit (#101)", () => {
  assert.equal(limitDays("lobbying", new Date("2027-01-10T12:00:00-05:00")), 9);
  const r = checkFreshness(fresh({ fetched_at_lobbying: "2026-12-03T12:00:00-05:00" }), new Date(NOW));
  assert.deepEqual(r.rows.filter((x) => !x.ok).map((x) => x.type), ["lobbying"]);
});

test("CLI: an undated type is stale (exit 1)", () => {
  const r = run([`--manifest=${manifest(fresh({ fresh_at_hearing_transcripts: undefined }))}`, `--now=${NOW}`]);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^hearing transcripts\s+not recorded\s+-\s+3\s+STALE$/m);
  assert.match(r.stdout, /Stale or undated: hearing transcripts\./);
});

test("CLI: usage errors and unreadable input exit 2", () => {
  assert.equal(run([]).status, 2, "neither --db nor --manifest");
  const p = manifest(fresh());
  assert.equal(run([`--db=${p}`, `--manifest=${p}`]).status, 2, "both");
  assert.equal(run(["--manifest"]).status, 2, "no value");
  assert.equal(run([`--manifest=${p}`, "--now=2026-12-13T12:00:00"]).status, 2, "--now without a zone");
  assert.equal(run([`--manifest=${p}`, "--bogus"]).status, 2);
  assert.equal(run([`--manifest=${join(tmp, "missing.json")}`]).status, 2);
  const bad = join(tmp, "bad.json");
  writeFileSync(bad, "{ not json");
  assert.equal(run([`--manifest=${bad}`]).status, 2);
  writeFileSync(bad, JSON.stringify({ format: 1 }));
  assert.match(run([`--manifest=${bad}`]).stderr, /no sync_state object/);
  assert.equal(run([`--db=${join(tmp, "missing.db")}`]).status, 2);
});

test("CLI --db: reads sync_state from a corpus", { skip: Database ? false : "better-sqlite3 unavailable" }, () => {
  const p = join(tmp, "corpus.db");
  const db = new Database(p);
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const ins = db.prepare("INSERT INTO sync_state VALUES (?, ?)");
  for (const [k, v] of Object.entries(fresh())) ins.run(k, v);
  db.close();
  assert.equal(run([`--db=${p}`, `--now=${NOW}`]).status, 0);
  assert.equal(run([`--db=${p}`, "--now=2026-12-16T12:00:00-05:00"]).status, 1, "three days later bills are stale");
  const empty = join(tmp, "empty.db");
  new Database(empty).close();
  assert.equal(run([`--db=${empty}`]).status, 2, "no sync_state table");
});

test("the server's type table (src/corpusDates.ts) matches scripts/lib/freshness.js", async () => {
  const { TYPE_KEYS, SYNCED_TYPES: serverSynced } = await import("../dist/corpusDates.js");
  assert.deepEqual(Object.fromEntries(FRESHNESS_TYPES.map((t) => [t.type, t.keys])), { ...TYPE_KEYS });
  assert.deepEqual([...serverSynced], SYNCED_TYPES);
});
