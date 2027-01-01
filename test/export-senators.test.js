// The senators list a corpus release carries for the audio pipeline (scripts/export-senators.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

const ROOT = new URL("..", import.meta.url).pathname;

function run(t, seats) {
  const dir = mkdtempSync(join(tmpdir(), "senators-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Database(join(dir, "c.db"));
  db.exec("CREATE TABLE member_sessions (member_id INTEGER, chamber TEXT, session_year INTEGER, district INTEGER, short_name TEXT, full_name TEXT)");
  const add = db.prepare("INSERT INTO member_sessions VALUES (?, ?, ?, ?, ?, ?)");
  for (const [session, n] of Object.entries(seats)) for (let i = 1; i <= n; i++) add.run(i, "SENATE", Number(session), i, `NAME${i}`, `First Name${i}`);
  if (seats[2027]) add.run(1, "SENATE", 2027, 40, "NAME1", "First Name1"); // moved district: still one person
  add.run(999, "ASSEMBLY", 2027, 1, "ASM", "An Assemblymember");
  db.close();
  const out = join(dir, "senators.json");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/export-senators.js"), join(dir, "c.db"), out], { encoding: "utf8" });
  return { code: r.status, err: r.stderr, rows: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null };
}

test("the senators of every session, and no one from the Assembly", (t) => {
  const { code, rows } = run(t, { 2025: 63, 2027: 62 });
  assert.equal(code, 0);
  assert.equal(rows.length, 125);
  assert.deepEqual(rows.find((r) => r.session === 2027 && r.id === 1), { session: 2027, id: 1, district: 1, short: "NAME1", full: "First Name1" });
  assert.ok(!rows.some((r) => r.id === 999));
});

test("no file when a session is not a whole chamber", (t) => {
  for (const seats of [{}, { 2025: 63, 2027: 57 }]) {
    const { code, err, rows } = run(t, seats);
    assert.equal(code, 1);
    assert.equal(rows, null);
    assert.match(err, /No senators file/);
  }
});

test("the corpus build publishes the file next to the manifest, and can do without it", () => {
  const wf = readFileSync(join(ROOT, ".github/workflows/corpus-build.yml"), "utf8");
  assert.match(wf, /export-senators\.js .*"\$OUT\/senators\.json" \|\| echo "::warning::/);
  assert.match(wf, /if \[ -f senators\.json \]; then FILES\+=\(senators\.json\); fi[\s\S]*gh release create [\s\S]*"\$\{FILES\[@\]\}"/);
});
