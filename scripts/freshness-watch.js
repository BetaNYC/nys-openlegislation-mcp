#!/usr/bin/env node
/**
 * scripts/freshness-watch.js
 *
 * Decide what the daily freshness watcher (.github/workflows/freshness-watch.yml, #92; epic #79)
 * does with its one `data-stale` issue: open it, comment on it, close it, or nothing. The
 * workflow gathers the inputs and acts; this script only decides, so the rules can be tested.
 *
 * Rules:
 *   - Nothing at all while the repository variable CORPUS_AUTO_PUBLISH is not "true" (no
 *     releases are published yet, so "stale" would be noise), or while no corpus-* release exists.
 *   - Stale when the newest corpus release was published more than 36 hours ago, or when
 *     scripts/check-freshness.js (#88) says a type in its manifest is over its limit, or could not
 *     read the manifest.
 *   - Stale with no open issue: open one. Stale with one open: comment on it. Fresh with one
 *     open: comment and close it. Fresh with none: nothing.
 *
 * Usage:
 *   node scripts/freshness-watch.js --releases <releases.json> [--freshness <check.json>]
 *        [--open-issue <number>] [--auto-publish <value>] [--now <ISO 8601>] [--run-url <url>]
 *
 *   --releases      GitHub's "list releases" answer, as one JSON array
 *                   (https://docs.github.com/en/rest/releases/releases#list-releases).
 *   --freshness     `node scripts/check-freshness.js --manifest <m> --json` output, or
 *                   {"error": "<sentence>"} when it could not run. Leave it out when this commit
 *                   has no scripts/check-freshness.js: only the 36-hour rule applies then.
 *   --open-issue    The number of the open data-stale issue, if there is one.
 *   --auto-publish  The value of the CORPUS_AUTO_PUBLISH variable.
 *   --now           The time to judge against (default: now). For tests.
 *   --run-url       A link to this workflow run, for the issue text.
 *
 * Prints one JSON object: { action: "open" | "comment" | "close" | "none", reason, title, body,
 * release }. Exit 0, or 2 on a usage error.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pickLatestRelease } from "./lib/corpus-release.js";

export const MAX_RELEASE_AGE_HOURS = 36;
export const ISSUE_TITLE = "Corpus data is stale";
export const LABEL = "data-stale";

/** The decision, from plain inputs. See the rules at the top of this file. */
export function decide({ releases, freshness = null, openIssue = null, autoPublish = "", now = new Date(), runUrl = null }) {
  const none = (reason) => ({ action: "none", reason, title: ISSUE_TITLE, body: null, release: null });
  if (autoPublish !== "true") return none('CORPUS_AUTO_PUBLISH is not "true": corpus releases are not being published yet, so there is nothing to watch.');
  const latest = pickLatestRelease(releases);
  if (!latest) return none("No corpus-* release has been published yet.");

  const problems = [];
  const ageHours = (now.getTime() - Date.parse(latest.published_at)) / 3_600_000;
  if (!(ageHours <= MAX_RELEASE_AGE_HOURS)) problems.push(`The newest corpus release, \`${latest.tag}\`, was published ${Math.floor(ageHours)} hours ago (${latest.published_at}); a new one is expected every day, and the limit is ${MAX_RELEASE_AGE_HOURS} hours.`);
  let checked = "scripts/check-freshness.js is not in this commit, so only the release's age was checked.";
  if (freshness && typeof freshness.error === "string") {
    problems.push(`scripts/check-freshness.js could not read the manifest of \`${latest.tag}\`: ${freshness.error}`);
    checked = null;
  } else if (freshness && Array.isArray(freshness.rows)) {
    checked = `scripts/check-freshness.js read the manifest of \`${latest.tag}\`.`;
    for (const r of freshness.rows.filter((x) => !x.ok)) {
      problems.push(r.date ? `${r.label}: last refreshed ${r.date}, ${r.ageDays} days ago (limit ${r.limitDays} days).` : `${r.label}: no date recorded (limit ${r.limitDays} days).`);
    }
  }
  const stale = problems.length > 0;
  const stamp = now.toISOString();
  const run = runUrl ? ` ([this run](${runUrl}))` : "";

  if (stale) {
    const head = [`The freshness watcher found the corpus data stale on ${stamp}${run}.`, "", ...problems.map((p) => `- ${p}`)];
    const lines = [
      ...head,
      "",
      checked,
      "",
      "Where to look: the Corpus build workflow's recent runs (Actions > Corpus build). A build that failed its freshness check or its row-count floors publishes nothing. On a public repository, GitHub turns scheduled workflows off after 60 days with no repository activity; if the schedule is off, turn it back on from the Actions tab.",
      "",
      "This issue is opened, updated and closed by `.github/workflows/freshness-watch.yml` (#92). It closes itself when a fresh release appears.",
    ].filter((l) => l !== null);
    if (openIssue) return { action: "comment", reason: "still stale", title: ISSUE_TITLE, body: head.join("\n"), release: latest.tag };
    return { action: "open", reason: "stale", title: ISSUE_TITLE, body: lines.join("\n"), release: latest.tag };
  }
  if (openIssue) {
    return {
      action: "close",
      reason: "fresh again",
      title: ISSUE_TITLE,
      body: `Fresh again on ${stamp}${run}: the newest corpus release, \`${latest.tag}\`, was published ${Math.floor(ageHours)} hours ago${freshness?.rows ? " and every type in its manifest is within its limit" : ""}. Closing.`,
      release: latest.tag,
    };
  }
  return { ...none("Fresh: nothing to do."), release: latest.tag };
}

function main(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(releases|freshness|open-issue|auto-publish|now|run-url)(?:=(.*))?$/.exec(argv[i]);
    if (!m) {
      console.error(`freshness-watch: unknown argument ${JSON.stringify(argv[i])}`);
      return 2;
    }
    opts[m[1]] = m[2] ?? argv[++i] ?? "";
  }
  if (!opts.releases) {
    console.error("freshness-watch: --releases is required");
    return 2;
  }
  const releases = JSON.parse(readFileSync(opts.releases, "utf8"));
  const freshness = opts.freshness ? JSON.parse(readFileSync(opts.freshness, "utf8")) : null;
  const n = opts["open-issue"] ? Number(opts["open-issue"]) : null;
  if (opts["open-issue"] && !Number.isInteger(n)) {
    console.error("freshness-watch: --open-issue must be an issue number");
    return 2;
  }
  const now = opts.now ? new Date(opts.now) : new Date();
  if (Number.isNaN(now.getTime())) {
    console.error("freshness-watch: --now is not a date");
    return 2;
  }
  console.log(JSON.stringify(decide({ releases, freshness, openIssue: n, autoPublish: opts["auto-publish"] ?? "", now, runUrl: opts["run-url"] || null })));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main(process.argv.slice(2));
