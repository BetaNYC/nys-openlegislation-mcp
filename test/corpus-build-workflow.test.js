// The corpus build workflow's schedule and modes (#89, #93, #73): the plan job tells the daily
// cron line from the seating-window lines by the exact string, so the two must stay in step.
// Reads the workflow as text; no YAML parser, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WF = readFileSync(join(ROOT, ".github", "workflows", "corpus-build.yml"), "utf8");
const crons = [...WF.matchAll(/^\s+- cron: "([^"]+)"$/gm)].map((m) => m[1]);

test("the plan job names the daily cron line exactly; every other line is the seating window's weekly run", () => {
  assert.equal(crons[0], "41 8 * * *");
  assert.match(WF, new RegExp(`\\[ "\\$SCHEDULE" != "${crons[0].replace(/\*/g, "\\*")}" \\]`), "the plan compares against the daily line");
  assert.deepEqual(crons.slice(1, 3), ["17 11 1-31 1 *", "17 11 1-15 2 *"], "January 1 to February 15 (#93); remove after 2027-02-15");
});

// #232: the plan job knows the extra builds by their exact cron line, and only they are ever skipped.
test("session-day builds: New York time, their own mode, and only the plan job's check can stop them", () => {
  const extra = crons[3];
  assert.equal(crons.length, 4);
  assert.match(WF, new RegExp(`cron: "${extra.replace(/\*/g, "\\*")}"\n\\s+timezone: "America/New_York"`));
  assert.ok(WF.includes(`[ "$SCHEDULE" = "${extra}" ]; then\n            MODE=session`));
  assert.ok(WF.indexOf(`"$SCHEDULE" = "${extra}"`) < WF.indexOf('"$SCHEDULE" != "41 8 * * *"'), "asked before the seating-window rule");
  assert.match(WF, /run: \$\{\{ steps\.extra\.outputs\.run \|\| 'true' \}\}/, "no answer means build");
  assert.match(WF, /needs: plan\n\s+if: needs\.plan\.outputs\.run == 'true'/);
  assert.equal(WF.match(/if: github\.event_name == 'schedule' && steps\.plan\.outputs\.mode == 'session'/g).length, 2, "a hand run is never skipped");
  assert.equal(WF.match(/env\.MODE == 'daily' \|\|/g).length, WF.match(/env\.MODE == 'daily' \|\| env\.MODE == 'session' \|\|/g).length, "every daily step runs on session days too");
  assert.match(WF, /&& \[ "\$MODE" != "session" \]; then\n\s+step --backfill/);
  assert.match(WF, /&& timeout 240 node scripts\/extra-build\.js/, "a slow API ends in a build, not in a job that ran out of time");
  assert.match(WF, /--source github --allow-stale/, "a build starts from the release itself");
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

// #148: a second run on the same day collided on the tag and the publish step failed with
// "already published; nothing to do".
test("the build passes every taken corpus tag to build-release, and every tag check accepts -N", () => {
  assert.match(WF, /matching-refs\/tags\/corpus-/);
  assert.match(WF, /node scripts\/build-release\.js "\$RUNNER_TEMP\/corpus\/corpus\.db" "\$RUNNER_TEMP\/release" "--taken=\$RUNNER_TEMP\/taken\.json"/);
  assert.doesNotMatch(WF, /\[0-9a-f\]\[0-9a-f\]\[0-9a-f\]\[0-9a-f\]\[0-9a-f\]\[0-9a-f\]\[0-9a-f\]\)/, "no tag check left in the old seven-hex-only glob");
  const shapes = [...WF.matchAll(/\^corpus-[^$\s"']*\$/g)].map((m) => m[0]);
  assert.ok(shapes.length >= 3, `tag regexes found: ${shapes.length}`);
  for (const re of shapes) {
    const r = new RegExp(re);
    assert.ok(r.test("corpus-2026-12-13-6eab5f8"), re);
    assert.ok(r.test("corpus-2026-12-13-6eab5f8-2"), re);
    assert.ok(r.test("corpus-2026-12-13-6eab5f8-10"), re);
    assert.ok(!r.test("corpus-2026-12-13-6eab5f8-1"), re);
  }
});

test("an already-published tag passes only when its file is this build's file", () => {
  assert.doesNotMatch(WF, /already published; nothing to do\."\n\s+fi\n\s+exit 1/);
  assert.match(WF, /published-manifest\.json"\)" = "\$\(jq -r \.files\.compressed\.sha256 manifest\.json\)"/);
  assert.match(WF, /::error::A different build is already published as \$TAG/);
  assert.match(WF, /if \[ "\$NEWEST" = "\$TAG" \]/);
});

// #227: pages read on another machine go in only when a person names their release, before the
// Assembly step, and the tag never reaches the shell unchecked.
test("Assembly pages from another machine: hand runs only, a checked tag and checksum, before the Assembly step", () => {
  const at = WF.indexOf("- name: Assembly bill pages read on another machine");
  const next = WF.indexOf("- name: Assembly votes and memos from nyassembly.gov");
  assert.ok(at > 0 && next > at);
  const step = WF.slice(at, next);
  assert.match(step, /if: github\.event_name == 'workflow_dispatch' && inputs\.assembly_pages != ''/);
  assert.match(step, /PAGES_TAG: \$\{\{ inputs\.assembly_pages \}\}/);
  assert.equal(WF.match(/\$\{\{ inputs\.assembly_pages \}\}/g).length, 1, "used only as an environment value");
  assert.match(step, /=~ \^asm-pages-/);
  assert.match(step, /sha256sum --check --strict/);
});

test("every step that lists releases reads every page", () => {
  const calls = WF.split("\n").filter((l) => l.includes("/releases?per_page="));
  assert.equal(calls.length, 4);
  for (const l of calls) assert.match(l, /gh api --paginate /, l.trim());
  // With --paginate, gh runs --jq on each page by itself, so "the newest" is picked by jq over all of them.
  assert.match(WF, /--paginate "repos\/\$GITHUB_REPOSITORY\/releases\?per_page=100" --jq '\.\[\]' \\\n\s+\| jq -rs '\[\.\[\] \| select\(\.draft == false/);
});

// The owner's rule: stop on a 403 or 429. Runs the workflow's own shell, step after step, as Actions
// does (bash -e), with a stand-in for node that writes down what it was asked and ends as told.
const CLEAR = "No Assembly refusal yet";
const ASSEMBLY_STEPS = [CLEAR, "Assembly votes and memos from nyassembly.gov", "Assembly floor transcripts", "nyassembly.gov (Assembly committees, agendas, floor calendars, hearings; session days)"];
function shellOf(name) {
  const step = WF.slice(WF.indexOf(`      - name: ${name}\n`));
  const run = /\n        run: \|\n((?:          .*\n|\n)+)/.exec(step.slice(0, step.indexOf("\n      - name:", 10)))[1];
  return run.replace(/^ {10}/gm, "");
}
function assemblySteps(mode, exits, leftover = false, names = ASSEMBLY_STEPS) {
  const dir = mkdtempSync(join(tmpdir(), "nys-wf-"));
  try {
    const asked = join(dir, "asked");
    writeFileSync(asked, "");
    if (leftover) writeFileSync(join(dir, "assembly-stopped"), "");
    writeFileSync(join(dir, "node"), `#!/bin/bash
case "$*" in *late-transcripts*) what=late ;; *backfill*) what=backfill ;; *assembly-bills*) what=bills ;; *assembly-transcripts*) what=files ;; *assembly-site*) what=site ;; *) what=other ;; esac
echo "$what" >> "${asked}"
v="EXIT_$what"; exit "\${!v:-0}"\n`);
    chmodSync(join(dir, "node"), 0o755);
    const ended = names.map((name) => spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", shellOf(name)], {
      encoding: "utf8",
      env: { PATH: `${dir}:${process.env.PATH}`, MODE: mode, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, "summary"), ...Object.fromEntries(Object.entries(exits).map(([k, v]) => [`EXIT_${k}`, String(v)])) },
    }));
    return { asked: readFileSync(asked, "utf8").trim().split("\n"), exits: ended.slice(1).map((r) => r.status), said: ended.slice(1).map((r) => r.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const noBash = spawnSync("bash", ["--version"]).status !== 0 && "bash is not installed";

test("a refusal by the Assembly's site stops every later Assembly step of the build, and never fails it", { skip: noBash }, () => {
  assert.deepEqual(assemblySteps("weekly", {}).asked, ["bills", "late", "backfill", "files", "site"]);
  assert.deepEqual(assemblySteps("daily", {}).asked, ["bills", "backfill", "files", "site"]);
  assert.deepEqual(assemblySteps("session", {}).asked, ["bills", "files", "site"]);
  for (const [mode, exits, asked] of [
    ["weekly", { bills: 2 }, ["bills"]], ["session", { bills: 2 }, ["bills"]],
    ["weekly", { late: 2 }, ["bills", "late"]], ["monthly", { backfill: 2 }, ["bills", "late", "backfill"]],
    ["daily", { files: 3 }, ["bills", "backfill", "files"]], ["daily", { site: 3 }, ["bills", "backfill", "files", "site"]],
  ]) {
    const r = assemblySteps(mode, exits);
    assert.deepEqual(r.asked, asked, JSON.stringify([mode, exits]));
    assert.deepEqual(r.exits, [0, 0, 0], "a warning, never a failed build");
    assert.match(r.said.join(""), /::warning::/);
    if (asked.at(-1) !== "site") assert.match(r.said[2], /::warning::.*not asked for/, "the step left out says so");
  }
});

test("a refusal in an earlier build on the same machine does not silence this one", { skip: noBash }, () => {
  assert.deepEqual(assemblySteps("daily", {}, true).asked, ["bills", "backfill", "files", "site"]);
  // A bootstrap build skips the first two Assembly steps: the flag is cleared in a step that always runs.
  assert.deepEqual(assemblySteps("bootstrap", {}, true, [CLEAR, ASSEMBLY_STEPS.at(-1)]).asked, ["site"]);
  const at = WF.indexOf(`      - name: ${CLEAR}\n`);
  assert.ok(at > 0 && at < WF.indexOf(`      - name: ${ASSEMBLY_STEPS[1]}\n`));
  assert.doesNotMatch(WF.slice(at, WF.indexOf("\n      - name:", at + 10)), /^        if:/m);
});

test("pages that do not parse are not a refusal, and a bug still fails its step", { skip: noBash }, () => {
  const many = assemblySteps("weekly", { bills: 3 });
  assert.deepEqual([many.asked, many.exits], [["bills", "files", "site"], [0, 0, 0]]);
  assert.deepEqual(assemblySteps("weekly", { late: 1 }).exits, [1, 0, 0]);
  assert.deepEqual(assemblySteps("daily", { files: 1 }).exits, [0, 1, 0]);
  assert.deepEqual(assemblySteps("daily", { site: 1 }).exits, [0, 0, 1]);
});

// #300: the slow read of older news belongs to the seating window's second build, never to the first one of the day.
test("older Governor's news is read only in the seating-window runs or when asked by hand, and not after a site refused", () => {
  const step = WF.split("      - name: ").find((s) => s.startsWith("Older Governor's news"));
  const prefix = /if: startsWith\(github\.event\.schedule, '([^']+)'\) \|\| inputs\.older_news\n/.exec(step)[1];
  assert.deepEqual(crons.filter((c) => c.startsWith(prefix)), crons.slice(1, 3));
  assert.ok(step.includes('[ -e "$RUNNER_TEMP/state-sites-stopped" ]') && WF.includes('3 | 124) touch "$RUNNER_TEMP/state-sites-stopped"'));
  assert.equal(WF.match(/--part=older-news/g).length, 1);
  assert.match(WF, /older_news:\n\s+description: [^\n]+\n\s+type: boolean\n\s+default: false/);
  // The plan's own script: asking for it gives a short mode the time it needs, and changes no longer one.
  const plan = WF.split("      - name: Mode and time limit")[1].split("        run: |\n")[1].split("\n\n")[0].replace(/^ {10}/gm, "");
  const limit = (mode, older) => {
    const dir = mkdtempSync(join(tmpdir(), "plan-"));
    try {
      const out = join(dir, "out");
      const env = { ...process.env, EVENT: "workflow_dispatch", SCHEDULE: "", INPUT_MODE: mode, INPUT_SESSION: "2025", OLDER_NEWS: older, GITHUB_OUTPUT: out, GITHUB_STEP_SUMMARY: join(dir, "sum") };
      const r = spawnSync("bash", ["-c", plan], { env, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      return Number(/^timeout=(\d+)$/m.exec(readFileSync(out, "utf8"))[1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  assert.deepEqual(["daily", "session", "weekly", "monthly"].map((m) => limit(m, "1")), [240, 240, 240, 330]);
  assert.deepEqual(["daily", "weekly"].map((m) => limit(m, "0")), [120, 240]);
});
