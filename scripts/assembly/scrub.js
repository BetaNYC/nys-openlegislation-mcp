/**
 * scripts/assembly/scrub.js
 *
 * Remove contact details the parsers do not need from a saved nyassembly.gov page before it is
 * committed as a test fixture (test/fixtures/nyassembly/). The structure stays the same, so the
 * parsers read a scrubbed page exactly as they read the live one:
 *  - every email address becomes `redacted@example.invalid` (also inside mailto: links);
 *  - every phone or fax number keeps its shape with zeros (`518-455-5414` -> `000-000-0000`,
 *    `(518) 455-4313` -> `(000) 000-0000`);
 *  - hearing contact names (`cont1-txt`, the committee staff person) become "Committee staff".
 *
 *   node scripts/assembly/scrub.js <in.html> <out.html>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const REDACTED_EMAIL = "redacted@example.invalid";

export function scrubFixture(html) {
  return String(html)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, REDACTED_EMAIL)
    .replace(/\(\d{3}\)\s?\d{3}-\d{4}|\b\d{3}[-.]\d{3}[-.]\d{4}\b/g, (m) => m.replace(/\d/g, "0"))
    .replace(/(<div class="cont1-txt[^"]*">)[^<]*(<\/div>)/g, "$1Committee staff (000) 000-0000$2");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error("usage: node scripts/assembly/scrub.js <in.html> <out.html>");
    process.exit(2);
  }
  writeFileSync(output, scrubFixture(readFileSync(input, "utf8")));
}
