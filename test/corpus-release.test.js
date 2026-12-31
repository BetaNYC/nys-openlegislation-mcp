// scripts/lib/corpus-release.js (#89, #90): which release is newest, which releases to prune,
// whether a build is newer than the one in place, and the row-count floors. Pure functions;
// the release list is shaped like GitHub's "list releases" answer
// (https://docs.github.com/en/rest/releases/releases#list-releases: tag_name, draft,
// prerelease, published_at, assets[].name, assets[].browser_download_url, assets[].digest).

import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compareBuilds, compareRowCounts, compareTags, isCorpusTag, makeBuildId, pickLatestRelease, prunePlan, siteLatest, swapSymlink, tagNames, textFlags, validateManifest } from "../scripts/lib/corpus-release.js";

const Database = await import("better-sqlite3").then((m) => m.default, () => null);

const rel = (tag, published_at, { draft = false, prerelease = false, assets = true } = {}) => ({
  tag_name: tag,
  draft,
  prerelease,
  published_at: draft ? null : published_at,
  assets: assets
    ? [
        { name: `${tag}.db.zst`, browser_download_url: `https://github.com/o/r/releases/download/${tag}/${tag}.db.zst`, digest: `sha256:${"a".repeat(64)}` },
        { name: "manifest.json", browser_download_url: `https://github.com/o/r/releases/download/${tag}/manifest.json` },
      ]
    : [],
});

test("pickLatestRelease: newest published corpus release, skipping drafts, prereleases, npm releases and incomplete ones", () => {
  const list = [
    rel("corpus-2026-12-14-1111111", "2026-12-14T09:00:00Z", { draft: true }),
    rel("v3.1.0", "2026-12-13T20:00:00Z"),
    rel("corpus-2026-12-13-2222222", "2026-12-13T19:00:00Z", { prerelease: true }),
    rel("corpus-2026-12-13-3333333", "2026-12-13T09:00:00Z", { assets: false }),
    rel("corpus-2026-12-12-4444444", "2026-12-12T09:00:00Z"),
    rel("corpus-2026-12-11-5555555", "2026-12-11T09:00:00Z"),
  ];
  const pick = pickLatestRelease(list);
  assert.equal(pick.tag, "corpus-2026-12-12-4444444");
  assert.equal(pick.manifest_url, "https://github.com/o/r/releases/download/corpus-2026-12-12-4444444/manifest.json");
  assert.equal(pick.zst_name, "corpus-2026-12-12-4444444.db.zst");
  assert.equal(pick.zst_digest, "a".repeat(64));
  assert.equal(pickLatestRelease([rel("v3.0.1", "2026-12-09T00:00:00Z")]), null);
  assert.equal(pickLatestRelease({ message: "Not Found" }), null);
});

test("compareBuilds: by build time, then by the date in the id; a hand-built copy is always older", () => {
  const m = { build_id: "corpus-2026-12-13-abcdef0", created_at: "2026-12-13T03:41:00-05:00" };
  assert.equal(compareBuilds(m, {}), "newer");
  assert.equal(compareBuilds(m, { build_id: null }), "newer");
  assert.equal(compareBuilds(m, { build_id: m.build_id }), "same");
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-13-1234567", build_created_at: "2026-12-13T09:00:00Z" }), "older");
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-12-1234567", build_created_at: "2026-12-12T08:41:00Z" }), "newer");
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-14-1234567" }), "older");
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-12-1234567" }), "newer");
});

test("compareRowCounts: shrink, disappear and 4x growth fail; small tables may grow; override reports", () => {
  const prev = { bills: 1000, members: 200, sync_state: 4, gone: 1 };
  const { errors, notes } = compareRowCounts(prev, { bills: 999, members: 801, sync_state: 40, extra: 3 });
  assert.deepEqual(errors, ["table bills shrank from 1000 to 999 rows", "table members grew from 200 to 801 rows, more than 4 times", "table gone is gone (had 1 rows)"]);
  assert.deepEqual(notes, ["table extra is new (3 rows)"]);
  assert.deepEqual(compareRowCounts(prev, { bills: 1000, members: 800, sync_state: 4, gone: 1 }).errors, []);
  const allowed = compareRowCounts(prev, { bills: 1 }, { allowSizeChange: true });
  assert.deepEqual(allowed.errors, []);
  assert.ok(allowed.notes.every((n) => n.startsWith("allowed by --allow-size-change")));
});

test("prunePlan: keeps the newest 14 days and the first release of each of the last 12 months", () => {
  const releases = [];
  // Daily releases from 2025-10-01 to 2026-12-13.
  for (let d = new Date("2025-10-01T00:00:00Z"); d <= new Date("2026-12-13T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
    const day = d.toISOString().slice(0, 10);
    releases.push(rel(`corpus-${day}-abcdef0`, `${day}T09:00:00Z`));
  }
  releases.push(rel("v3.0.1", "2026-12-09T00:00:00Z"));
  releases.push(rel("corpus-2026-12-14-fffffff", null, { draft: true }));
  const now = new Date("2026-12-14T09:00:00Z");
  // Ten at a time: run it until nothing is left to delete, as the daily builds do.
  const del = new Set();
  for (let left = releases; ; left = left.filter((r) => !del.has(r.tag_name))) {
    const now10 = prunePlan(left, "corpus-2026-12-14-1234567", { now });
    assert.ok(now10.length <= 10);
    if (!now10.length) break;
    now10.forEach((t) => del.add(t));
  }
  const kept = releases.filter((r) => !r.draft).map((r) => r.tag_name).filter((t) => t.startsWith("corpus-") && !del.has(t));
  const keptDaily = kept.filter((t) => t >= "corpus-2026-12-01");
  // The new one plus the 13 before it, then first-of-month for 2026-01 .. 2026-12.
  assert.ok(!del.has("corpus-2026-12-14-1234567"));
  assert.equal(keptDaily.length, 13, keptDaily.join(","));
  for (let mo = 1; mo <= 12; mo++) assert.ok(!del.has(`corpus-2026-${String(mo).padStart(2, "0")}-01-abcdef0`), `month ${mo}`);
  assert.ok(del.has("corpus-2025-12-01-abcdef0"), "older than a year");
  assert.ok(del.has("corpus-2026-06-02-abcdef0"));
  assert.ok(!del.has("v3.0.1") && !del.has("corpus-2026-12-14-fffffff"), "npm releases and drafts are never touched");
  // 2026-12-01 is both a recent daily and a first-of-month.
  assert.equal(kept.length, 13 + 11);
});

test("validateManifest: a well-formed manifest passes; the build id must match the commit", () => {
  const good = {
    format: 1,
    build_id: makeBuildId("2026-12-13", "abcdef0123456789abcdef0123456789abcdef01"),
    created_at: "2026-12-13T03:41:00-05:00",
    source_commit: "abcdef0123456789abcdef0123456789abcdef01",
    schema_version: null,
    sync_state: { build_id: "corpus-2026-12-13-abcdef0" },
    row_counts: { bills: 1 },
    files: {
      compressed: { name: "corpus-2026-12-13-abcdef0.db.zst", sha256: "a".repeat(64), bytes: 10 },
      raw: { name: "corpus-2026-12-13-abcdef0.db", sha256: "b".repeat(64), bytes: 20 },
    },
  };
  assert.deepEqual(validateManifest(good), []);
  assert.match(validateManifest({ ...good, source_commit: "1".repeat(40) }).join(), /does not end with the source commit/);
  assert.match(validateManifest({ ...good, files: { ...good.files, raw: { ...good.files.raw, name: "../x.db" } } }).join(), /plain file name/);
  assert.match(validateManifest({ ...good, created_at: "2026-12-13T03:41:00" }).join(), /with an offset/);
});

test("swapSymlink replaces a symlink with a relative one in a single rename", () => {
  const dir = mkdtempSync(join(tmpdir(), "nys-swap-"));
  try {
    writeFileSync(join(dir, "a.db"), "a");
    writeFileSync(join(dir, "b.db"), "b");
    swapSymlink(join(dir, "corpus.db"), "a.db");
    assert.equal(readlinkSync(join(dir, "corpus.db")), "a.db");
    swapSymlink(join(dir, "corpus.db"), "b.db");
    assert.equal(readlinkSync(join(dir, "corpus.db")), "b.db");
    assert.ok(lstatSync(join(dir, "corpus.db")).isSymbolicLink());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the swap command takes only the plain name of a whole corpus beside the link", { skip: !Database && "better-sqlite3 is not installed" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "nys-swap-"));
  try {
    const make = (name, sql) => {
      const db = new Database(join(dir, name));
      db.exec(sql);
      db.close();
    };
    const corpus = "CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT); CREATE TABLE sync_state (key TEXT, value TEXT); INSERT INTO sync_state VALUES ('build_id', 'x');" +
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500) INSERT INTO bills SELECT 2025, 'S' || i, hex(randomblob(200)) FROM n;";
    make("a.db", corpus);
    make("b.db", corpus);
    make("other.db", "CREATE TABLE notes (x); INSERT INTO notes VALUES (1)");
    make("nokey.db", corpus.replace("(key TEXT, value TEXT)", "(name TEXT, value TEXT)"));
    make("oldbills.db", corpus.replace("raw_json TEXT", "raw TEXT"));
    make("empty.db", "CREATE TABLE bills (x); CREATE TABLE sync_state (x)");
    const whole = readFileSync(join(dir, "a.db"));
    writeFileSync(join(dir, "cut.db"), whole.subarray(0, Math.floor(whole.length / 2)));
    writeFileSync(join(dir, "header.db"), whole.subarray(0, 16));
    writeFileSync(join(dir, "short.db"), whole.subarray(0, 15));
    writeFileSync(join(dir, "a.manifest.json"), "{}");
    const link = join(dir, "corpus.db");
    swapSymlink(link, "a.db");
    const swap = (name) => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/lib/corpus-release.js", import.meta.url)), "swap", link, name], { encoding: "utf8" });
    for (const bad of ["other.db", "nokey.db", "oldbills.db", "empty.db", "cut.db", "header.db", "short.db", "a.manifest.json", "missing/../b.db", "corpus.db", "Corpus.db", "gone.db"]) {
      const r = swap(bad);
      assert.equal(r.status, 1, bad);
      assert.match(r.stderr, /is not a corpus database beside/);
      assert.equal(readlinkSync(link), "a.db", bad);
    }
    // --checked leaves out only the whole-file check: the shape is looked at all the same
    const checked = (name) => spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/lib/corpus-release.js", import.meta.url)), "swap", link, name, "--checked"]).status;
    assert.equal(checked("nokey.db"), 1);
    assert.equal(swap("b.db").status, 0);
    assert.equal(readlinkSync(link), "b.db");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("textFlags: a partial re-fetch keeps the text the corpus was built with", () => {
  assert.deepEqual(textFlags({}), []);
  assert.deepEqual(textFlags({ include_law_text: "0", include_transcript_text: "0" }), []);
  assert.deepEqual(textFlags({ include_law_text: "1", include_transcript_text: "1" }), ["--include-law-text", "--include-transcript-text"]);
});

// #148: a second build on the same New York day and commit took the same tag, and its publish
// failed. The build now adds the next free "-N"; every reader of tags must accept and order it.
test("makeBuildId: the plain id first, then the next free -N when the tag is taken (#148)", () => {
  const sha = "6eab5f8" + "0".repeat(33);
  assert.equal(makeBuildId("2026-12-13", sha), "corpus-2026-12-13-6eab5f8");
  assert.equal(makeBuildId("2026-12-13", sha, ["corpus-2026-12-12-6eab5f8", "corpus-2026-12-13-1234567"]), "corpus-2026-12-13-6eab5f8");
  assert.equal(makeBuildId("2026-12-13", sha, ["corpus-2026-12-13-6eab5f8"]), "corpus-2026-12-13-6eab5f8-2");
  assert.equal(makeBuildId("2026-12-13", sha, ["corpus-2026-12-13-6eab5f8", "corpus-2026-12-13-6eab5f8-2"]), "corpus-2026-12-13-6eab5f8-3");
  // A gap is filled: -3 was pruned or never published.
  assert.equal(makeBuildId("2026-12-13", sha, ["corpus-2026-12-13-6eab5f8", "corpus-2026-12-13-6eab5f8-2", "corpus-2026-12-13-6eab5f8-4"]), "corpus-2026-12-13-6eab5f8-3");
  const nine = ["corpus-2026-12-13-6eab5f8", ...[2, 3, 4, 5, 6, 7, 8, 9].map((n) => `corpus-2026-12-13-6eab5f8-${n}`)];
  assert.equal(makeBuildId("2026-12-13", sha, nine), "corpus-2026-12-13-6eab5f8-10");
});

test("tag shape: -N from 2 is a corpus tag; -0, -1, -01 and other suffixes are not (#148)", () => {
  for (const t of ["corpus-2026-12-13-6eab5f8", "corpus-2026-12-13-6eab5f8-2", "corpus-2026-12-13-6eab5f8-10"]) assert.ok(isCorpusTag(t), t);
  for (const t of ["corpus-2026-12-13-6eab5f8-1", "corpus-2026-12-13-6eab5f8-0", "corpus-2026-12-13-6eab5f8-02", "corpus-2026-12-13-6eab5f8-x", "corpus-2026-12-13-6eab5f8-", "corpus-2026-12-13-6eab5f"]) assert.ok(!isCorpusTag(t), t);
});

test("tagNames reads release objects, tag refs and plain names", () => {
  assert.deepEqual(tagNames([{ tag_name: "corpus-a" }, { ref: "refs/tags/corpus-b" }, "corpus-c", null, 3, {}]), ["corpus-a", "corpus-b", "corpus-c"]);
  assert.deepEqual(tagNames({ message: "Not Found" }), []);
});

test("compareTags orders by date, commit, then -N as a number (-10 after -9)", () => {
  const tags = ["corpus-2026-12-13-6eab5f8-10", "corpus-2026-12-14-0000000", "corpus-2026-12-13-6eab5f8-2", "corpus-2026-12-13-6eab5f8", "corpus-2026-12-13-6eab5f8-9", "corpus-2026-12-12-fffffff"];
  assert.deepEqual([...tags].sort(compareTags), [
    "corpus-2026-12-12-fffffff", "corpus-2026-12-13-6eab5f8", "corpus-2026-12-13-6eab5f8-2",
    "corpus-2026-12-13-6eab5f8-9", "corpus-2026-12-13-6eab5f8-10", "corpus-2026-12-14-0000000",
  ]);
});

test("pickLatestRelease: two releases on one date, the later-published -2 wins; on a tie, the higher -N (#148)", () => {
  const list = [
    rel("corpus-2026-12-13-6eab5f8", "2026-12-13T14:00:00Z"),
    rel("corpus-2026-12-13-6eab5f8-2", "2026-12-13T18:30:00Z"),
    rel("corpus-2026-12-12-6eab5f8", "2026-12-12T09:00:00Z"),
  ];
  assert.equal(pickLatestRelease(list).tag, "corpus-2026-12-13-6eab5f8-2");
  assert.equal(pickLatestRelease(list).zst_name, "corpus-2026-12-13-6eab5f8-2.db.zst");
  const tie = [rel("corpus-2026-12-13-6eab5f8-10", "2026-12-13T18:30:00Z"), rel("corpus-2026-12-13-6eab5f8-9", "2026-12-13T18:30:00Z")];
  assert.equal(pickLatestRelease(tie).tag, "corpus-2026-12-13-6eab5f8-10");
});

test("prunePlan: a prerelease never stands in for a day's last build, and is never deleted", () => {
  const releases = Array.from({ length: 10 }, (_, i) => ({ tag_name: `corpus-2026-12-${10 + i}-abcdef${i}`, draft: false, prerelease: false, published_at: `2026-12-${10 + i}T09:00:00Z` }));
  releases.push({ tag_name: "corpus-2026-12-11-fffffff", draft: false, prerelease: true, published_at: "2026-12-11T20:00:00Z" });
  assert.deepEqual(prunePlan(releases, null, { now: new Date("2026-12-19T12:00:00Z") }), []);
});

test("prunePlan keeps the newest -N of a day and never deletes this run's suffixed tag (#148)", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const releases = [];
  for (let d = 1; d <= 14; d++) releases.push(rel(`corpus-2026-12-${String(d).padStart(2, "0")}-abcdef0`, null));
  releases.push(rel("corpus-2026-12-14-abcdef0-2", null));
  const del = prunePlan(releases, "corpus-2026-12-14-abcdef0-3", { keepAllDays: 1, keepDaily: 3, now });
  assert.ok(!del.includes("corpus-2026-12-14-abcdef0-3"));
  assert.ok(!del.includes("corpus-2026-12-14-abcdef0-2"), "the newest day keeps every build");
  assert.ok(!del.includes("corpus-2026-12-14-abcdef0"), "the newest day keeps every build");
  assert.ok(!del.includes("corpus-2026-12-12-abcdef0"), "one of the newest 3 days");
  assert.ok(del.includes("corpus-2026-12-11-abcdef0"));
  assert.ok(!del.includes("corpus-2026-12-01-abcdef0"), "first of the month");
});

// #232: six builds on a session day would push a 14-release limit down to two or three days.
test("prunePlan by day: all builds of 8 days, then the last published of each day, whatever its commit", () => {
  const releases = [];
  for (let d = 1; d <= 20; d++) {
    const day = `2027-02-${String(d).padStart(2, "0")}`;
    // The later build has the "smaller" commit, so the tag alone would pick the wrong one.
    releases.push(rel(`corpus-${day}-fffffff`, `${day}T09:00:00Z`), rel(`corpus-${day}-aaaaaaa`, `${day}T21:00:00Z`));
  }
  const now = new Date("2027-02-20T22:00:00Z");
  let left = releases;
  for (let del; (del = prunePlan(left, "corpus-2027-02-20-aaaaaaa-2", { now })).length; ) {
    assert.ok(del.length <= 10 && !del.includes("corpus-2027-02-20-aaaaaaa-2"));
    left = left.filter((r) => !del.includes(r.tag_name));
  }
  const kept = left.map((r) => r.tag_name);
  for (let d = 13; d <= 20; d++) assert.equal(kept.filter((t) => t.includes(`-02-${d}-`)).length, 2, `Feb ${d}: every build`);
  for (let d = 7; d <= 12; d++) assert.deepEqual(kept.filter((t) => t.includes(`-02-${String(d).padStart(2, "0")}-`)), [`corpus-2027-02-${String(d).padStart(2, "0")}-aaaaaaa`]);
  assert.deepEqual(kept.filter((t) => /-02-0[1-6]-/.test(t)), ["corpus-2027-02-01-fffffff"], "the first of the month");
});

test("compareBuilds: a build whose time cannot be read never replaces one with a time (#232)", () => {
  const current = { build_id: "corpus-2027-01-06-abcdef0", build_created_at: "2027-01-06T18:00:00-05:00" };
  for (const created_at of [undefined, "", "2027-01-06T25:00:00Z"]) {
    assert.equal(compareBuilds({ build_id: "corpus-2027-01-06-1234567", created_at }, current), "older");
  }
});

test("siteLatest takes only a plain latest.json", () => {
  const id = "corpus-2027-01-06-abcdef0-2";
  assert.deepEqual(siteLatest({ build_id: id, manifest: `${id}.manifest.json` }), { tag: id, manifest: `${id}.manifest.json` });
  for (const bad of [null, {}, { build_id: id }, { build_id: id, manifest: "../x" }, { build_id: "../x", manifest: "../x.manifest.json" }]) assert.equal(siteLatest(bad), null);
});

test("validateManifest takes a suffixed build id and still matches it to the commit (#148)", () => {
  const id = "corpus-2026-12-13-abcdef0-2";
  const m = {
    format: 1, build_id: id, created_at: "2026-12-13T13:41:00-05:00", source_commit: "abcdef0123456789abcdef0123456789abcdef01",
    schema_version: "3", sync_state: { build_id: id }, row_counts: { bills: 1 },
    files: { compressed: { name: `${id}.db.zst`, sha256: "a".repeat(64), bytes: 10 }, raw: { name: `${id}.db`, sha256: "b".repeat(64), bytes: 20 } },
  };
  assert.deepEqual(validateManifest(m), []);
  assert.deepEqual(validateManifest({ ...m, source_commit: "1234567123456789abcdef0123456789abcdef01" }), ["build_id does not end with the source commit"]);
});

test("compareBuilds: a -2 build later the same day is newer than the plain one (#148)", () => {
  const m = { build_id: "corpus-2026-12-13-6eab5f8-2", created_at: "2026-12-13T13:00:00-05:00" };
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-13-6eab5f8", build_created_at: "2026-12-13T09:00:00-05:00" }), "newer");
  assert.equal(compareBuilds(m, { build_id: "corpus-2026-12-13-6eab5f8-2", build_created_at: "2026-12-13T13:00:00-05:00" }), "same");
});
