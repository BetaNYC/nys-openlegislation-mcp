// A frozen clock for child processes (#191 Tier 0). `frozenClockArgs()` returns the node arguments
// that load a preload which pins `new Date()` and `Date.now()` to FROZEN_NOW (an ISO instant), with
// time still moving forward from there so timeouts work. Pair it with TZ=UTC or
// TZ=America/New_York in the child's env to test both kinds of host. No flag is added to any
// script: the clock is replaced from outside, as the pinning tests did.

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

let preload = null;

export function frozenClockPreload() {
  if (preload) return preload;
  const dir = mkdtempSync(join(tmpdir(), "nys-frozen-clock-"));
  preload = join(dir, "frozen-clock.mjs");
  writeFileSync(preload, `
const RealDate = Date;
const start = RealDate.now();
if (!process.env.FROZEN_NOW) throw new Error("FROZEN_NOW is not set");
const NOW = new RealDate(process.env.FROZEN_NOW).getTime();
if (Number.isNaN(NOW)) throw new Error("FROZEN_NOW is not a time: " + process.env.FROZEN_NOW);
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(NOW + (RealDate.now() - start)); else super(...a); }
  static now() { return NOW + (RealDate.now() - start); }
};
`);
  return preload;
}

export function frozenClockArgs() {
  return ["--import", pathToFileURL(frozenClockPreload()).href];
}
