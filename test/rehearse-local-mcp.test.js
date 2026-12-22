// The Tier 0 local MCP rehearsal (#191) runs in npm test in its quick form (one host zone, the
// 2027 boundary days): import into a scratch database, repeat import, package, install, ask the
// built server over stdio on a frozen clock, refuse two corrupt generations while the previous
// one keeps answering, promote, read back and roll back. Offline: every network request is
// refused and counted. The full form is `npm run rehearse`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let sqlite = true;
try {
  await import("better-sqlite3");
} catch {
  sqlite = false;
}
const zstd = spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
const missing = !sqlite ? "better-sqlite3 unavailable" : !zstd ? "zstd not installed" : false;

// A missing tool FAILS (a CI run must not pass by skipping the rehearsal, #177 review round 2).
// ALLOW_MISSING_TOOLS=1 turns it into a skip, for a laptop without npm ci or zstd.
export function skipOrFail(missingWhat, env) {
  if (!missingWhat) return { skip: false, fail: null };
  if (env.ALLOW_MISSING_TOOLS === "1") return { skip: `${missingWhat} (ALLOW_MISSING_TOOLS=1)`, fail: null };
  return { skip: false, fail: `${missingWhat}: install it (npm ci; zstd), or set ALLOW_MISSING_TOOLS=1 to skip locally` };
}
const { skip, fail } = skipOrFail(missing, process.env);

test("a missing tool fails the rehearsal test unless ALLOW_MISSING_TOOLS=1", () => {
  assert.deepEqual(skipOrFail(false, {}), { skip: false, fail: null });
  assert.equal(skipOrFail("zstd not installed", {}).skip, false);
  assert.match(skipOrFail("zstd not installed", {}).fail, /zstd not installed/);
  assert.match(skipOrFail("zstd not installed", { ALLOW_MISSING_TOOLS: "1" }).skip, /zstd not installed/);
  assert.equal(skipOrFail("zstd not installed", { ALLOW_MISSING_TOOLS: "1" }).fail, null);
});

test("the local MCP rehearsal passes every check (quick form)", { skip, timeout: 300_000 }, () => {
  if (fail) assert.fail(fail);
  const parent = mkdtempSync(join(tmpdir(), "nys-rehearsal-test-"));
  try {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "rehearse-local-mcp.js"), "--quick", `--scratch=${join(parent, "scratch")}`], {
      cwd: ROOT,
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      timeout: 280_000,
    });
    const fails = r.stdout.split("\n").filter((l) => l.startsWith("FAIL"));
    assert.deepEqual(fails, [], r.stdout + r.stderr);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PASS offline: no process asked the network \(fetch, http, https, net, tls, curl, wget\)/);
    assert.match(r.stdout, /PASS reject: after the damaged database: the running server answers with generation A/);
    // #199: machine transcripts imported, asked, refused when corrupt, and rolled back.
    assert.match(r.stdout, /PASS machine transcripts: a repeat import is a no-op/);
    assert.match(r.stdout, /PASS machine transcripts: the Assembly floor clip gives the Granicus clip and its offset/);
    assert.match(r.stdout, /PASS machine transcripts: the joint budget hearing, asked from the assembly side, is one sitting with both recordings/);
    assert.match(r.stdout, /PASS reject: a corrupt machine-transcript generation is refused whole, nothing written/);
    assert.match(r.stdout, /PASS rollback: generation A's machine transcripts answer; the B-only one is gone/);
    // #177 review: the real nightly sync.js on frozen clocks against a fake API, around the rollover.
    assert.match(r.stdout, /PASS nightly sync 2026-12-30 .*: prefiled 2027 bills land under session 2027, none under 2025/);
    assert.match(r.stdout, /PASS nightly sync 2026-12-30 .*: get_bill S100 2027 answers from the synced copy; 2025 has no S100/);
    assert.match(r.stdout, /PASS nightly sync 2027-01-01 .*: the window from Dec 30 to just after midnight brings the Dec 31 and Jan 1 bills, under 2027/);
    assert.match(r.stdout, /PASS nightly sync 2027-01-06 .*: the first session day's bill action, floor calendar and floor transcript, all 2027/);
    assert.match(r.stdout, /PASS nightly sync .*: every window ends 2 minutes before the frozen New York time, and the watermark follows/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the rehearsal refuses a scratch folder that is not empty", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "rehearse-local-mcp.js"), `--scratch=${ROOT}`], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /must be a new or empty folder/);
});
