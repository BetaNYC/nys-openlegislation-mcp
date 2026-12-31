// scripts/load-assembly-pages.js (#227): bill pages read on another machine, into a corpus. Offline:
// the pages are the saved fixtures, and the script has no way to ask the site for anything.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: the corpus scripts need it";
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (n) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", n), "utf8");
const tmp = mkdtempSync(join(tmpdir(), "nys-load-pages-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const HASH = "a".repeat(64);

let n = 0;
function setup(bills = ["S6953", "A6453"]) {
  const base = join(tmp, String(n++));
  const dir = join(base, "pages");
  mkdirSync(dir, { recursive: true });
  const file = join(base, "corpus.db");
  const db = new Database(file);
  db.exec("CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT); CREATE TABLE members (session_year INTEGER, chamber TEXT, member_id INTEGER, short_name TEXT); CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  for (const b of bills) db.prepare("INSERT INTO bills VALUES (2025, ?, '{}')").run(b);
  db.close();
  const put = (name, html, meta = {}) => {
    const printNo = `${name[5]}${Number(name.slice(6))}`;
    if (html !== null) writeFileSync(join(dir, `${name}.html`), html);
    writeFileSync(join(dir, `${name}.json`), JSON.stringify({ printNo, session: 2025, url: `https://nyassembly.gov/leg/?bn=${name.slice(5)}&term=2025`, readAt: "2026-12-12T05:00:00.000Z", apiHash: HASH, ...meta }));
  };
  const run = () => spawnSync(process.execPath, [join(ROOT, "scripts", "load-assembly-pages.js"), `--db=${file}`, `--dir=${dir}`], { encoding: "utf8" });
  const all = (sql) => { const d = new Database(file, { readonly: true }); try { return d.prepare(sql).all(); } finally { d.close(); } };
  return { put, run, all, file };
}
const done = (r) => JSON.parse(r.stdout.trim().split("\n").at(-1));

test("saved pages are written as the build writes them, with the time and API hash they were read with", { skip }, () => {
  const c = setup();
  c.put("2025-S06953", page("bill_S06953.html"));
  c.put("2025-A06453", page("bill_A06453.html"));
  const r = c.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(done(r).written, 2);
  assert.deepEqual(c.all("SELECT yeas, nays FROM assembly_votes WHERE print_no = 'S6953' AND kind = 'floor'"), [{ yeas: 119, nays: 22 }]);
  assert.equal(c.all("SELECT * FROM assembly_votes WHERE print_no = 'A6453' AND kind = 'committee'").length, 3);
  assert.equal(c.all("SELECT * FROM assembly_memos").length, 1);
  for (const row of c.all("SELECT read_at, api_hash FROM assembly_bill_reads")) assert.deepEqual(row, { read_at: "2026-12-12T05:00:00.000Z", api_hash: HASH });
  const again = c.run();
  assert.equal(again.status, 0);
  assert.equal(done(again).written, 0);
  assert.equal(done(again).already_read, 2);
});

test("a newer read in the corpus is kept, and a bill the corpus lacks is left out", { skip }, () => {
  const c = setup(["S6953"]);
  c.put("2025-S06953", page("bill_S06953.html"), { readAt: "2026-12-14T05:00:00.000Z" });
  assert.equal(c.run().status, 0);
  c.put("2025-S06953", page("bill_S06953.html"), { readAt: "2026-12-13T05:00:00.000Z" });
  c.put("2025-A06453", page("bill_A06453.html"));
  const r = c.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([done(r).written, done(r).already_read, done(r).unknown_bills], [0, 1, 1]);
  assert.deepEqual(c.all("SELECT read_at FROM assembly_bill_reads"), [{ read_at: "2026-12-14T05:00:00.000Z" }]);
});

test("one bad facts file stops the load before anything is written", { skip }, () => {
  const bad = [{ url: "https://example.com/x" }, { readAt: "2999-01-01T00:00:00Z" }, { apiHash: "x" }, { printNo: "S1" }, { session: 2026 }];
  for (const meta of bad) {
    const c = setup();
    c.put("2025-A06453", page("bill_A06453.html"));
    c.put("2025-S06953", page("bill_S06953.html"), meta);
    const r = c.run();
    assert.equal(r.status, 1, JSON.stringify(meta));
    assert.match(r.stderr, /nothing was written/);
    assert.equal(c.all("SELECT name FROM sqlite_master WHERE name = 'assembly_votes'").length, 0);
  }
});

test("another bill's page is never stored under this bill", { skip }, () => {
  const c = setup();
  c.put("2025-A06453", page("bill_S06953.html"));
  c.put("2025-S06953", page("bill_S06953.html"));
  const r = c.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([done(r).written, done(r).failed], [1, 1]);
  assert.deepEqual(c.all("SELECT print_no FROM assembly_bill_reads"), [{ print_no: "S6953" }]);
});

test("loading saved pages never counts as asking the site today (#203)", { skip }, () => {
  const c = setup(["S6953"]);
  c.put("2025-S06953", page("bill_S06953.html"), { readAt: "2026-12-10T05:00:00.000Z" });
  assert.equal(c.run().status, 0);
  c.put("2025-S06953", page("bill_S06953.html"), { readAt: "2026-12-12T05:00:00.000Z" });
  assert.equal(c.run().status, 0);
  assert.deepEqual(c.all("SELECT read_at, tried_at FROM assembly_bill_reads"), [{ read_at: "2026-12-12T05:00:00.000Z", tried_at: null }]);
  c.put("2025-S06953", "<html>not a bill page</html>", { readAt: "2026-12-14T05:00:00.000Z" });
  c.run();
  assert.deepEqual(c.all("SELECT read_at, tried_at FROM assembly_bill_reads"), [{ read_at: "2026-12-12T05:00:00.000Z", tried_at: "2026-12-14T05:00:00.000Z" }], "a saved page that does not parse: when it was read, not now");
});
