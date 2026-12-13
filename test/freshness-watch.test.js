// freshness-watch.js (#92): what the daily watcher does with its one data-stale issue. Pure
// decisions from the releases list (GitHub's "list releases" shape), check-freshness.js's JSON,
// the open issue, and CORPUS_AUTO_PUBLISH. The CLI is run once to check its wiring.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT } from "./helpers/corpus-release.js";
import { ISSUE_TITLE, decide } from "../scripts/freshness-watch.js";

const rel = (tag, published_at) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at,
  assets: [
    { name: `${tag}.db.zst`, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${tag}.db.zst` },
    { name: "manifest.json", browser_download_url: `https://github.com/o/r/releases/download/${tag}/manifest.json` },
  ],
});
const NOW = new Date("2026-12-20T13:53:00Z");
const fresh = rel("corpus-2026-12-20-aaaaaaa", "2026-12-20T09:30:00Z"); // 4 hours old
const old = rel("corpus-2026-12-18-bbbbbbb", "2026-12-18T09:30:00Z"); // 52 hours old
const npm = rel("v3.0.2", "2026-12-20T12:00:00Z");
const okRows = { ok: true, rows: [{ label: "bills", date: "2026-12-20T03:41:00-05:00", ageDays: 0.4, limitDays: 2, ok: true }] };
const staleRows = { ok: false, rows: [{ label: "members", date: "2026-12-06T04:00:00-05:00", ageDays: 14.4, limitDays: 9, ok: false }, { label: "laws", date: null, ageDays: null, limitDays: 3, ok: false }] };
const on = { autoPublish: "true", now: NOW };

test("quiet while publishing is off, and before the first release", () => {
  for (const autoPublish of ["", "false", "TRUE"]) {
    const d = decide({ releases: [old], freshness: staleRows, openIssue: null, autoPublish, now: NOW });
    assert.equal(d.action, "none");
    assert.match(d.reason, /CORPUS_AUTO_PUBLISH/);
  }
  const d = decide({ releases: [npm], ...on });
  assert.equal(d.action, "none");
  assert.match(d.reason, /No corpus-\* release/);
  // Off even with an issue open: never closes or comments while off.
  assert.equal(decide({ releases: [fresh], openIssue: 5, autoPublish: "false", now: NOW }).action, "none");
});

test("fresh with no issue: nothing; fresh with an open issue: comment and close", () => {
  assert.equal(decide({ releases: [old, fresh, npm], freshness: okRows, ...on }).action, "none");
  const d = decide({ releases: [old, fresh], freshness: okRows, openIssue: 12, ...on, runUrl: "https://github.com/o/r/actions/runs/1" });
  assert.equal(d.action, "close");
  assert.match(d.body, /corpus-2026-12-20-aaaaaaa/);
  assert.match(d.body, /every type in its manifest is within its limit/);
  assert.match(d.body, /\[this run\]\(https:\/\/github.com\/o\/r\/actions\/runs\/1\)/);
});

test("no release in 36 hours is stale: open an issue, then comment on it", () => {
  const d = decide({ releases: [old], freshness: okRows, ...on });
  assert.equal(d.action, "open");
  assert.equal(d.title, ISSUE_TITLE);
  assert.match(d.body, /corpus-2026-12-18-bbbbbbb`, was published 52 hours ago/);
  assert.match(d.body, /60 days/);
  const c = decide({ releases: [old], freshness: okRows, openIssue: 7, ...on });
  assert.equal(c.action, "comment");
  assert.match(c.body, /52 hours ago/);
  assert.doesNotMatch(c.body, /60 days/, "a comment carries only what is wrong now");
  // Exactly 36 hours is still fresh.
  assert.equal(decide({ releases: [rel("corpus-2026-12-19-ccccccc", "2026-12-19T01:53:00Z")], freshness: okRows, ...on }).action, "none");
});

test("a type over its limit, or a manifest that could not be read, is stale", () => {
  const d = decide({ releases: [fresh], freshness: staleRows, ...on });
  assert.equal(d.action, "open");
  assert.match(d.body, /members: last refreshed 2026-12-06T04:00:00-05:00, 14.4 days ago \(limit 9 days\)/);
  assert.match(d.body, /laws: no date recorded \(limit 3 days\)/);
  const e = decide({ releases: [fresh], freshness: { error: "cannot read the manifest" }, ...on });
  assert.equal(e.action, "open");
  assert.match(e.body, /could not read the manifest/);
});

test("without check-freshness.js only the release's age is judged, and the issue says so", () => {
  assert.equal(decide({ releases: [fresh], freshness: null, ...on }).action, "none");
  const d = decide({ releases: [old], freshness: null, ...on });
  assert.equal(d.action, "open");
  assert.match(d.body, /only the release's age was checked/);
});

test("the CLI prints the decision as JSON", () => {
  const tmp = mkdtempSync(join(tmpdir(), "nys-watch-"));
  try {
    writeFileSync(join(tmp, "releases.json"), JSON.stringify([old]));
    writeFileSync(join(tmp, "fresh.json"), JSON.stringify(okRows));
    const r = spawnSync(process.execPath, [join(ROOT, "scripts", "freshness-watch.js"), "--releases", join(tmp, "releases.json"), "--freshness", join(tmp, "fresh.json"), "--open-issue", "3", "--auto-publish", "true", "--now", NOW.toISOString()], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const d = JSON.parse(r.stdout);
    assert.equal(d.action, "comment");
    assert.equal(d.release, "corpus-2026-12-18-bbbbbbb");
    const bad = spawnSync(process.execPath, [join(ROOT, "scripts", "freshness-watch.js"), "--nope"], { encoding: "utf8" });
    assert.equal(bad.status, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
