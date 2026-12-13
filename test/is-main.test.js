// A script run through a symlinked folder still runs its main code (scripts/lib/is-main.js).
// Before, corpus-release.js compared process.argv[1] as typed with its real path, so through a
// link (macOS /tmp is /private/tmp) it printed nothing and exited 0, and pull-corpus.sh read an
// empty build id. Found in the end-to-end run of epic #79.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const ROOT = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

test("corpus-release.js answers when run through a symlinked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "nys-ismain-"));
  const link = join(dir, "repo");
  symlinkSync(ROOT, link);
  const manifest = join(dir, "manifest.json");
  writeFileSync(manifest, JSON.stringify({ build_id: "corpus-2026-12-13-abcdef0" }));
  const out = execFileSync("node", [join(link, "scripts", "lib", "corpus-release.js"), "manifest-get", manifest, "build_id"], { encoding: "utf8" });
  assert.equal(out.trim(), "corpus-2026-12-13-abcdef0");
});

test("isMain is false for a module that was imported, not run", async () => {
  const { isMain } = await import("../scripts/lib/is-main.js");
  assert.equal(isMain(import.meta.url.replace("is-main.test.js", "nope.js")), false);
});
