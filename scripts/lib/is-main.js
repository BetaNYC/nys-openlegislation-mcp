// scripts/lib/is-main.js
//
// True when the module at `metaUrl` is the script node was asked to run. Both paths are resolved
// through symlinks first: node gives process.argv[1] as typed (made absolute), while
// import.meta.url is the real path. Compared as typed, a script run through a symlinked folder
// (macOS /tmp is /private/tmp; a host's /srv may be a link) never ran its main code: it printed
// nothing and exited 0, so pull-corpus.sh read an empty build id from corpus-release.js.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
