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
const skip = !sqlite ? "better-sqlite3 unavailable" : !zstd ? "zstd not installed" : false;

test("the local MCP rehearsal passes every check (quick form)", { skip, timeout: 300_000 }, () => {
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
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("the rehearsal refuses a scratch folder that is not empty", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "rehearse-local-mcp.js"), `--scratch=${ROOT}`], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /must be a new or empty folder/);
});
