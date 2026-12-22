// scripts/lib/frozen-clock.js
//
// A frozen clock for child processes (#191 Tier 0: "frozen New York clock"). The pinning tests
// replaced the clock from outside instead of adding a --now flag to each script, and so does
// this: frozenClockPreload(dir) writes a preload that pins `new Date()` and `Date.now()` to the
// instant in FROZEN_NOW (time still moves forward from there, so timeouts work). Load it with
// `node --import <file URL>`, or for every node child of a shell script, with
// NODE_OPTIONS="--import=<file URL>". Pair it with TZ=UTC or TZ=America/New_York.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const FROZEN_CLOCK_SOURCE = `
const RealDate = Date;
const start = RealDate.now();
if (!process.env.FROZEN_NOW) throw new Error("FROZEN_NOW is not set");
const NOW = new RealDate(process.env.FROZEN_NOW).getTime();
if (Number.isNaN(NOW)) throw new Error("FROZEN_NOW is not a time: " + process.env.FROZEN_NOW);
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW + (RealDate.now() - start)); else super(...a); }
  static now() { return NOW + (RealDate.now() - start); }
};
`;

/** Write the preload into `dir` (default: a new temporary folder) and return its path. */
export function frozenClockPreload(dir = mkdtempSync(join(tmpdir(), "nys-frozen-clock-"))) {
  const file = join(dir, "frozen-clock.mjs");
  writeFileSync(file, FROZEN_CLOCK_SOURCE);
  return file;
}

/** `--import=<file URL>` for a preload path. */
export function importFlag(file) {
  return `--import=${pathToFileURL(file).href}`;
}
