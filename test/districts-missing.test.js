// find_district on a corpus without the district shapes, and with no corpus at all (#102).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — cannot build a fixture corpus";

const CORPUS = join(mkdtempSync(join(tmpdir(), "nys-districts-missing-")), "corpus.db");
if (Database) {
  const db = new Database(CORPUS);
  db.exec(`CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT);
           CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);`);
  db.prepare("INSERT INTO members VALUES (1, 2025, 'SENATE', 'PALUMBO', 1, ?)").run(JSON.stringify({ memberId: 1, shortName: "PALUMBO", sessionYear: 2025, chamber: "SENATE", districtCode: 1 }));
  db.close();
}
process.env.NYS_CORPUS_DB = CORPUS;
const { callTool } = await import("../dist/handlers.js");
const { betanycTools, districtsFetchedAt } = await import("../dist/tools.js");

test("find_district says how to get the shapes when the local copy has none", { skip }, async () => {
  const r = await callTool(null, "find_district", { lat: 40.7, lon: -74 });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /no district shapes.*node scripts\/fetch-districts\.js/s);
});

test("member answers are unchanged when the copy has no district shapes", { skip }, async () => {
  const r = await callTool(null, "get_member", { member_id: 1, chamber: "senate", session_year: 2025 });
  assert.ok(!r.isError, r.content[0].text);
  assert.doesNotMatch(r.content[0].text, /"party"/);
});

test("about_data: districts not fetched on a copy without them; not available with no copy", { skip }, async () => {
  assert.equal((await districtsFetchedAt()).notFetched, true);
  const withCopy = await betanycTools({ hasKey: false, hasCorpus: true }).callAsync("about_data", { topic: "districts" });
  const s = withCopy.structuredContent.sources.find((x) => x.topic === "districts");
  assert.notEqual(s.as_of_status, "unavailable");
  const none = await betanycTools({ hasKey: false, hasCorpus: false }).callAsync("about_data", { topic: "districts" });
  const n = none.structuredContent.sources.find((x) => x.topic === "districts");
  assert.equal(n.as_of_status, "unavailable");
  assert.match(n.as_of, /scripts\/fetch-districts\.js/);
});
