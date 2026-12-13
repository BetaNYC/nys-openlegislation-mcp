// The corpus build workflow's schedule and modes (#89, #93, #73): the plan job tells the daily
// cron line from the seating-window lines by the exact string, so the two must stay in step.
// Reads the workflow as text; no YAML parser, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WF = readFileSync(join(ROOT, ".github", "workflows", "corpus-build.yml"), "utf8");
const crons = [...WF.matchAll(/^\s+- cron: "([^"]+)"$/gm)].map((m) => m[1]);

test("the plan job names the daily cron line exactly; every other line is the seating window's weekly run", () => {
  assert.equal(crons[0], "41 8 * * *");
  assert.match(WF, new RegExp(`\\[ "\\$SCHEDULE" != "${crons[0].replace(/\*/g, "\\*")}" \\]`), "the plan compares against the daily line");
  assert.deepEqual(crons.slice(1), ["17 11 1-31 1 *", "17 11 1-15 2 *"], "January 1 to February 15 (#93); remove after 2027-02-15");
});

test("scheduled runs wait for CORPUS_AUTO_PUBLISH, whichever cron line started them", () => {
  assert.match(WF, /\(github\.event_name != 'schedule' \|\| vars\.CORPUS_AUTO_PUBLISH == 'true'\)/);
});

test("weekly refreshes the current session's members and committees; bill-detail runs the detail fetch", () => {
  assert.match(WF, /node scripts\/fetch-data\.js --types=members,committees --start-year=current/);
  assert.match(WF, /ARGS=\(--detail "--session=\$INPUT_SESSION" "--types=bills,agendas,calendars"\)/);
  assert.match(WF, /if \[ "\$NO_TEXT" = "1" \]; then ARGS\+=\(--no-text\); fi/);
  assert.match(WF, /no_text:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
  assert.doesNotMatch(WF, /not available yet/);
});
