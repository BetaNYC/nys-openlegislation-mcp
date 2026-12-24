// The extra builds of a session day (#232): scripts/extra-build.js decides whether one is needed.
// Offline: the count of updates is passed in.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FEEDS, countAll, decide, isSessionDay } from "../scripts/extra-build.js";
import { ensureAssemblySchema } from "../scripts/lib/assembly-site-store.js";
import { sessionDaysOf } from "../scripts/lib/corpus-release.js";
import { Database, buildRelease, makeCorpus, skipReason } from "./helpers/corpus-release.js";

const manifest = {
  build_id: "corpus-2027-01-06-abcdef0",
  sync_state: { last_synced_at: "2027-01-06T10:12:00-05:00" },
  session_days: { 2027: ["2027-01-06", "2027-01-11"] },
};
const never = () => assert.fail("no question to the API on a day off");
const at = (s) => ({ now: new Date(s) });

test("a day off is no, without asking the API anything", async () => {
  const r = await decide(manifest, { ...at("2027-01-07T18:10:00Z"), countUpdates: never });
  assert.deepEqual(r, { run: false, why: "2027-01-07 is not a session day" });
});

test("a session day is yes when something was updated since the sync, no when nothing was", async () => {
  const asked = [];
  const count = (n) => async (from, to) => (asked.push([from, to]), n);
  const now = at("2027-01-06T18:10:00Z");
  assert.equal((await decide(manifest, { ...now, countUpdates: count(12) })).run, true);
  assert.equal((await decide(manifest, { ...now, countUpdates: count(0) })).run, false);
  assert.deepEqual(asked[0], ["2027-01-06T10:12:00", "2027-01-06T13:08:00"], "New York times, as the sync asks");
});

test("every list the sync reads counts: a new transcript alone is a reason to build", async () => {
  const sync = readFileSync(new URL("../scripts/sync.js", import.meta.url), "utf8");
  const read = [...sync.matchAll(/`(\/[a-z/]*updates)\/\$\{RANGE\}`/g)].map((m) => m[1]);
  assert.deepEqual([...FEEDS].sort(), [...new Set(read)].sort(), "the same lists as scripts/sync.js");
  const asked = [];
  const only = (feed, n) => async (path) => (asked.push(path), path.startsWith(`${feed}/`) ? n : 0);
  for (const f of FEEDS) assert.equal(await countAll(only(f, 1), "A", "B"), 1, f);
  assert.equal(await countAll(only("none", 1), "A", "B"), 0);
  assert.equal(await countAll(only("/hearings/updates", undefined), "A", "B"), undefined, "no count is not zero");
  asked.length = 0;
  await countAll(only("/updates", 7), "A", "B");
  assert.deepEqual(asked, ["/updates/A/B"], "stops at the first with any");
});

test("the day is New York's: 10:10 pm is still the session day, though it is tomorrow in UTC", async () => {
  assert.equal((await decide(manifest, { ...at("2027-01-07T03:10:00Z"), countUpdates: async () => 1 })).run, true);
});

test("when it cannot tell, it builds", async () => {
  const now = at("2027-01-07T18:10:00Z");
  const yes = async (m, countUpdates) => assert.equal((await decide(m, { ...now, countUpdates })).run, true);
  await yes({ ...manifest, session_days: { 2026: ["2026-06-01"] } }, async () => 3);
  await yes({ ...manifest, session_days: undefined }, async () => 3);
  const today = { ...manifest, session_days: { 2027: ["2027-01-07"] } };
  await yes(today, async () => { throw new Error("503"); });
  await yes(today, async () => undefined);
  await yes({ ...today, sync_state: {} }, async () => 0);
  assert.equal(isSessionDay({ session_days: { 2027: [] } }, "2027-01-07"), null);
  // No calendar for the year, but nothing changed either: no need.
  assert.equal((await decide({ ...manifest, session_days: {} }, { ...now, countUpdates: async () => 0 })).run, false);
});

test("a release's manifest carries the newest version of each year's session days", { skip: skipReason }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nys-extra-build-"));
  const src = makeCorpus(join(dir, "corpus.db"));
  const db = new Database(src);
  assert.deepEqual(sessionDaysOf(db), {}, "no table yet");
  ensureAssemblySchema(db);
  const ins = db.prepare("INSERT INTO legislature_session_days (year, version, date, observed_at, record_hash, source_url) VALUES (?, ?, ?, 'x', ?, 'u')");
  for (const [y, v, d] of [[2026, 1, "2026-06-04"], [2027, 1, "2027-01-05"], [2027, 2, "2027-01-11"], [2027, 2, "2027-01-06"]]) ins.run(y, v, d, `h${v}`);
  db.close();
  const r = buildRelease(src, join(dir, "out"));
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(join(dir, "out", "manifest.json"), "utf8"));
  assert.deepEqual(m.session_days, { 2026: ["2026-06-04"], 2027: ["2027-01-06", "2027-01-11"] });
});
