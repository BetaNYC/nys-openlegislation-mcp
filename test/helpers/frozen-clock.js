// A frozen clock for child processes in tests (#191 Tier 0). The preload itself lives in
// scripts/lib/frozen-clock.js, shared with scripts/rehearse-local-mcp.js. Pair the arguments
// with TZ=UTC or TZ=America/New_York and FROZEN_NOW=<ISO instant> in the child's env.

import { frozenClockPreload, importFlag } from "../../scripts/lib/frozen-clock.js";

let preload = null;

export function frozenClockArgs() {
  preload ??= frozenClockPreload();
  return [importFlag(preload)];
}
