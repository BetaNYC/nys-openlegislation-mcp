// scripts/sync.js (#54, #87): an item that fails to download leaves the watermark where it was
// and now also makes the run exit non-zero, so a scheduled job sees the failure. A list of
// updates that cannot be read at all fails the run the same way. Offline: every request goes to
// a fake fetch in a preload; the key is a dummy. The corpus is built by fetch-data.js first.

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
const tmp = mkdtempSync(join(tmpdir(), "nys-sync-fail-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const KEY = "not-a-real-key-offline-SYNC";

// FAKE_MODE: "ok" (the bill downloads), "item" (the bill fails, 500), "list" (the updates list 400s).
const PRELOAD = join(tmp, "fake-api.mjs");
writeFileSync(PRELOAD, `
const mode = process.env.FAKE_MODE;
const ok = (body) => ({ ok: true, status: 200, statusText: "OK", text: async () => JSON.stringify({ success: true, message: "", ...body }) });
const fail = (status) => ({ ok: false, status, statusText: "Failed", text: async () => JSON.stringify({ success: false, message: "fake" }) });
globalThis.fetch = async (url) => {
  const p = new URL(String(url)).pathname.replace(/^\\/api\\/3/, "");
  if (/^\\/(agendas)\\/\\d{4}$/.test(p)) return ok({ total: 0, result: { items: [] } });
  // The law, floor transcript and hearing feeds (#75): nothing changed in the window.
  if (/^\\/(laws\\/updates|laws\\/tree\\/updates|transcripts\\/updates|hearings\\/updates)\\//.test(p) || p === "/laws/repealed") {
    return ok({ total: 0, result: { items: [] } });
  }
  if (p.startsWith("/updates/")) {
    if (mode === "list") return fail(400);
    return ok({ total: 1, result: { items: [{ contentType: "BILL", id: { basePrintNo: "S1", session: 2025 } }] } });
  }
  if (p === "/bills/2025/S1") {
    if (mode === "item") return fail(500);
    return ok({ result: { session: 2025, basePrintNo: "S1", printNo: "S1", title: "t" } });
  }
  throw new Error("unexpected request " + p);
};
`);

const env = (db, mode) => ({ ...process.env, NYS_LEGISLATION_API_KEY: KEY, NYS_CORPUS_DB: db, NYS_API_MIN_INTERVAL_MS: "0", FAKE_MODE: mode });
const node = (script, args, db, mode) =>
  spawnSync(process.execPath, ["--import", pathToFileURL(PRELOAD).href, join(ROOT, "scripts", script), ...args], { env: env(db, mode), encoding: "utf8" });

function syncWith(mode) {
  const db = join(tmp, `${mode}-${Math.random().toString(36).slice(2)}.db`);
  const built = node("fetch-data.js", ["--types=agendas", `--start-year=${nyCalendarYear()}`, "--delay-ms=0"], db, "ok");
  assert.equal(built.status, 0, built.stderr);
  // An old watermark, so a run that advances it visibly changes it.
  const w = new Database(db);
  w.prepare("UPDATE sync_state SET value = '2026-12-01T00:00:00-05:00' WHERE key = 'last_synced_at'").run();
  w.close();
  const read = () => {
    const c = new Database(db, { readonly: true });
    const v = c.prepare("SELECT value FROM sync_state WHERE key = 'last_synced_at'").get()?.value;
    c.close();
    return v;
  };
  const before = read();
  const run = node("sync.js", ["--delay-ms=0"], db, mode);
  return { ...run, before, after: read() };
}

test("sync: every item downloads: exit 0 and the watermark moves", { skip }, () => {
  const r = syncWith("ok");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.before, "2026-12-01T00:00:00-05:00");
  assert.notEqual(r.after, r.before);
  assert.match(r.stdout, /✅ Synced 1 records/);
});

test("sync: a failed item: non-zero exit, watermark unchanged, the key never printed", { skip }, () => {
  const r = syncWith("item");
  assert.notEqual(r.status, 0, "a failed item must not exit 0");
  assert.equal(r.after, r.before);
  assert.match(r.stderr, /✖ Synced 0 records in \d+s; 1 failed/);
  assert.match(r.stderr, /API 500/);
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
});

test("sync: the updates list cannot be read (a 400): non-zero exit, watermark unchanged", { skip }, () => {
  const r = syncWith("list");
  assert.notEqual(r.status, 0);
  assert.equal(r.after, r.before);
  assert.match(r.stderr, /✖ The updates list could not be read: API 400/);
  assert.ok(!(r.stdout + r.stderr).includes(KEY));
});
