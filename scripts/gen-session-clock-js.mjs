#!/usr/bin/env node
// scripts/gen-session-clock-js.mjs
//
// Writes scripts/lib/session-clock.js from src/sessionClock.ts (#197). The corpus scripts run
// without a build, so they cannot import dist/; this keeps their copy the same code.
// `--check` exits 1 when the copy differs (test/session-clock.test.js runs it).
//   node scripts/gen-session-clock-js.mjs [--check]

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(import.meta.url)("typescript");
const HEADER = `// scripts/lib/session-clock.js
//
// GENERATED from src/sessionClock.ts by scripts/gen-session-clock-js.mjs; do not edit by hand.
// The corpus scripts run without a build, so they cannot import dist/ (#197).
// test/session-clock.test.js checks this file is current and runs it against
// test/fixtures/session-clock.json.

`;

export function generate() {
  const src = readFileSync(join(ROOT, "src", "sessionClock.ts"), "utf8");
  const out = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  return HEADER + out;
}

const target = join(ROOT, "scripts", "lib", "session-clock.js");
if (process.argv.includes("--check")) {
  if (readFileSync(target, "utf8") !== generate()) {
    console.error("scripts/lib/session-clock.js is out of date: run node scripts/gen-session-clock-js.mjs");
    process.exit(1);
  }
} else {
  writeFileSync(target, generate());
}
