#!/usr/bin/env node
/**
 * scripts/lib/corpus-release.js
 *
 * Shared pieces of the corpus data releases (`corpus-*` GitHub releases, #89 and #90):
 * the manifest contract, checksums, row-count floors, which release is newest, which
 * releases to prune, and the small steps scripts/pull-corpus.sh needs from Node
 * (quick_check, reading the build id in place, the atomic symlink swap).
 *
 * The manifest (format 1) is a contract other scripts and workflows read. Keep these keys:
 *
 *   {
 *     "format": 1,
 *     "build_id": "corpus-YYYY-MM-DD-<sha7>",      // date in New York, commit of the build;
 *                                                   // "-2", "-3"... added when that tag is taken (#148)
 *     "created_at": "2026-12-13T03:41:00-05:00",    // ISO 8601 with offset
 *     "source_commit": "<40-hex sha>",
 *     "schema_version": "<sync_state.schema_version>" | null,
 *     "sync_state": { "<key>": "<value>", ... },    // every row, after build_id is written
 *     "row_counts": { "<table>": n, ... },          // ordinary tables (no FTS internals)
 *     "session_days": { "<year>": ["YYYY-MM-DD", ...] }, // since #232; may be missing or {}
 *     "files": {
 *       "compressed": { "name": "corpus-<id>.db.zst", "sha256": "...", "bytes": n },
 *       "raw":        { "name": "corpus-<id>.db",     "sha256": "...", "bytes": n }
 *     }
 *   }
 *
 * Used as a library by build-release.js and verify-release.js, and as a CLI by
 * pull-corpus.sh and .github/workflows/corpus-build.yml:
 *
 *   node scripts/lib/corpus-release.js latest-release <releases.json>
 *   node scripts/lib/corpus-release.js site-latest <latest.json>
 *   node scripts/lib/corpus-release.js manifest-get <manifest.json> <key>
 *   node scripts/lib/corpus-release.js current-build <db>
 *   node scripts/lib/corpus-release.js check-newer <manifest.json> <db>
 *   node scripts/lib/corpus-release.js quick-check <db>
 *   node scripts/lib/corpus-release.js serves <db>   (the columns the server reads; run quick-check first)
 *   node scripts/lib/corpus-release.js swap <link> <target> [--checked]   (--checked: quick_check just passed on it)
 *   node scripts/lib/corpus-release.js prune-plan <releases.json> <new-tag> [--now=ISO]
 *   node scripts/lib/corpus-release.js text-flags <db>
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { isMain } from "./is-main.js";

export const MANIFEST_FORMAT = 1;
export const MANIFEST_KEYS = [
  "format",
  "build_id",
  "created_at",
  "source_commit",
  "schema_version",
  "sync_state",
  "row_counts",
  "files",
];
// corpus-<New York date>-<sha7>, plus "-N" (N >= 2) on a second build of the same day and commit
// (#148). The first build of a day keeps the plain shape, which older clones of pull-corpus.sh
// still accept; they skip suffixed tags and install the day's first build instead.
export const BUILD_ID = /^corpus-(\d{4}-\d{2}-\d{2})-([0-9a-f]{7})(?:-([2-9]|[1-9]\d+))?$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const SHA256 = /^[0-9a-f]{64}$/;

// zstd settings. --long=27 is a 128 MiB window, which is also the largest window zstd will
// decompress without being told (ZSTD_WINDOWLOG_LIMIT_DEFAULT), so `zstd -d --long=27` (or
// plain `zstd -d`) reads these files and needs about 128 MiB of memory to do it.
export const ZSTD_LONG = 27;
export const ZSTD_DECOMPRESS = `zstd -d --long=${ZSTD_LONG}`;

/** SHA-256 of a file, streamed (the corpus is over a gigabyte). */
export function sha256File(path) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("error", reject)
      .on("data", (chunk) => h.update(chunk))
      .on("end", () => resolve(h.digest("hex")));
  });
}

/**
 * The build id: New York date of the build, and the first 7 characters of its commit. `taken`
 * is the tags that already exist; when the plain id is among them the next free "-N" (from 2)
 * is added, so a second build on the same day and commit gets its own release (#148).
 */
export function makeBuildId(nyDate, commit, taken = []) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(nyDate)) throw new Error(`bad date "${nyDate}"`);
  if (!/^[0-9a-f]{7,40}$/.test(commit ?? "")) throw new Error(`bad commit "${commit}"`);
  const base = `corpus-${nyDate}-${commit.slice(0, 7)}`;
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * Tag names from a GitHub "list releases" or "matching refs" answer, or a plain list of names.
 * Anything else in the list is skipped.
 */
export function tagNames(list) {
  return (Array.isArray(list) ? list : [])
    .map((x) => (typeof x === "string" ? x : x?.tag_name ?? (typeof x?.ref === "string" ? x.ref.replace(/^refs\/tags\//, "") : null)))
    .filter((t) => typeof t === "string" && t.length > 0);
}

/**
 * Order two corpus tags for Array.prototype.sort: by date, then commit, then the "-N" suffix as a
 * number (a plain tag counts as 1), so corpus-D-abc-10 sorts after corpus-D-abc-9.
 */
export function compareTags(a, b) {
  const x = BUILD_ID.exec(a);
  const y = BUILD_ID.exec(b);
  if (!x || !y) return a < b ? -1 : a > b ? 1 : 0;
  if (x[1] !== y[1]) return x[1] < y[1] ? -1 : 1;
  if (x[2] !== y[2]) return x[2] < y[2] ? -1 : 1;
  return Number(x[3] ?? 1) - Number(y[3] ?? 1);
}

/** Every row of sync_state, as { key: value }. Empty when the table is missing. */
export function readSyncState(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'sync_state'").get();
  if (!has) return {};
  return Object.fromEntries(db.prepare("SELECT key, value FROM sync_state ORDER BY key").all().map((r) => [r.key, r.value]));
}

/**
 * Rows in each ordinary table. FTS5 tables and their internal tables are left out: their
 * counts follow the tables they index and only add noise to the floors.
 */
export function rowCounts(db) {
  const tables = db
    .prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const out = {};
  for (const t of tables) out[t] = db.prepare(`SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}"`).get().n;
  return out;
}

/** What is wrong with a manifest, as a list of plain sentences. Empty means it keeps the contract. */
export function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== "object" || Array.isArray(m)) return ["the manifest is not a JSON object"];
  for (const k of MANIFEST_KEYS) if (!(k in m)) errors.push(`missing key "${k}"`);
  if (m.format !== MANIFEST_FORMAT) errors.push(`format is ${JSON.stringify(m.format)}, expected ${MANIFEST_FORMAT}`);
  if (typeof m.build_id !== "string" || !BUILD_ID.test(m.build_id)) errors.push(`build_id ${JSON.stringify(m.build_id)} is not corpus-YYYY-MM-DD-<sha7>`);
  if (typeof m.created_at !== "string" || !ISO_WITH_OFFSET.test(m.created_at)) errors.push(`created_at ${JSON.stringify(m.created_at)} is not ISO 8601 with an offset`);
  if (typeof m.source_commit !== "string" || !/^[0-9a-f]{40}$/.test(m.source_commit)) errors.push("source_commit is not a 40-character commit");
  else if (typeof m.build_id === "string" && BUILD_ID.test(m.build_id) && !m.source_commit.startsWith(BUILD_ID.exec(m.build_id)[2])) errors.push("build_id does not end with the source commit");
  if (m.schema_version !== null && m.schema_version !== undefined && typeof m.schema_version !== "string") errors.push("schema_version is neither a string nor null");
  if (!m.sync_state || typeof m.sync_state !== "object") errors.push("sync_state is not an object");
  else if (m.sync_state.build_id !== m.build_id) errors.push("sync_state.build_id does not match build_id");
  if (!m.row_counts || typeof m.row_counts !== "object") errors.push("row_counts is not an object");
  else for (const [t, n] of Object.entries(m.row_counts)) if (!Number.isInteger(n) || n < 0) errors.push(`row_counts.${t} is not a count`);
  for (const which of ["compressed", "raw"]) {
    const f = m.files?.[which];
    if (!f) { errors.push(`files.${which} is missing`); continue; }
    if (typeof f.name !== "string" || f.name !== basename(f.name) || f.name.startsWith(".")) errors.push(`files.${which}.name is not a plain file name`);
    if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) errors.push(`files.${which}.sha256 is not a SHA-256`);
    if (!Number.isInteger(f.bytes) || f.bytes <= 0) errors.push(`files.${which}.bytes is not a size`);
  }
  return errors;
}

/**
 * Tables that grow many times over by design, so growth is not judged for them (shrinking still
 * is): the Assembly tables (#95, #96) fill a part each night while the backfill of a session's
 * passed bills works through about 1,850 bill pages.
 */
export const GROWS_BY_DESIGN = new Set([
  "assembly_bill_reads", "assembly_votes", "assembly_vote_members", "assembly_memos",
  "assembly_transcripts", "assembly_transcript_bills", // #97: filled as the bill pages link them
  // #199: machine transcripts arrive in batches as the backlog is transcribed.
  "video_sittings", "video_recordings", "machine_transcripts", "machine_transcript_segments",
  // #183: the Assembly's older years come after 2025 and 2026.
  "assembly_clips", "assembly_caption_segments", "assembly_index_points",
  // #300, #303: one source can be there some days before the other, 53 posts and then 12,000 items.
  "state_news",
]);

/**
 * Tables whose count follows another table's rows and may drop for a good reason, so a smaller
 * count is noted, not failed: a re-transcribed recording can have fewer segments (#199). The table
 * they follow (machine_transcripts) is still judged.
 */
export const MAY_SHRINK = new Set([
  "machine_transcript_segments", "assembly_caption_segments", "assembly_index_points",
  // #298: a year is replaced by what its page says now, and a page with fewer than 10 holidays is refused before this.
  "state_holidays",
]);

/**
 * Recordings can be retracted, and the import has already refused a mass drop, so a small drop is
 * noted, not failed (#192): one recording, or up to 5 and no more than 20% of them. This is
 * isMassRetract in machine-transcripts.js (a test keeps the two in step). A bigger drop still fails;
 * after an approved mass retraction, run the build by hand with allow_size_change.
 */
export const RETRACTABLE = new Set(["machine_transcripts", "video_recordings", "video_sittings", "assembly_clips"]);
const smallDrop = (before, after) => after > 0 && (before - after < 2 || (before - after <= 5 && (before - after) * 100 <= before * 20));

/**
 * Row-count floors against the previous release (the charter repo's rule): no table may shrink
 * or disappear, and none may grow past `maxGrowth` times its old size. Growth is only judged for
 * tables that had at least `minRowsForGrowth` rows, so a small table (sync_state) can gain keys,
 * and never for GROWS_BY_DESIGN. `allowSizeChange` turns every finding into a note.
 * Returns { errors, notes }.
 */
export function compareRowCounts(previous, next, { allowSizeChange = false, maxGrowth = 4, minRowsForGrowth = 100 } = {}) {
  const findings = [];
  const notes = [];
  for (const [table, before] of Object.entries(previous ?? {})) {
    if (!(table in (next ?? {}))) { findings.push(`table ${table} is gone (had ${before} rows)`); continue; }
    const after = next[table];
    if (after < before && MAY_SHRINK.has(table)) notes.push(`table ${table} has fewer rows, ${before} to ${after} (allowed: its source gave fewer)`);
    else if (after < before && RETRACTABLE.has(table) && smallDrop(before, after)) notes.push(`table ${table} has fewer rows, ${before} to ${after} (allowed: retracted recordings)`);
    else if (after < before) findings.push(`table ${table} shrank from ${before} to ${after} rows`);
    else if (before >= minRowsForGrowth && !GROWS_BY_DESIGN.has(table) && after > before * maxGrowth) findings.push(`table ${table} grew from ${before} to ${after} rows, more than ${maxGrowth} times`);
  }
  for (const table of Object.keys(next ?? {})) if (!(table in (previous ?? {}))) notes.push(`table ${table} is new (${next[table]} rows)`);
  if (allowSizeChange) return { errors: [], notes: [...notes, ...findings.map((f) => `allowed by --allow-size-change: ${f}`)] };
  return { errors: findings, notes };
}

/** Milliseconds of an ISO time, or NaN. */
const instant = (s) => (typeof s === "string" ? Date.parse(s) : NaN);

/**
 * Is the release newer than the corpus in place? `current` is { build_id, build_created_at }
 * from that corpus's sync_state (either may be missing on a copy built by hand).
 * Returns "newer", "same" or "older". A corpus with no build id is a hand-built copy: any
 * release is newer.
 */
export function compareBuilds(manifest, current) {
  const cur = current ?? {};
  if (!cur.build_id) return "newer";
  if (cur.build_id === manifest.build_id) return "same";
  const a = instant(manifest.created_at);
  const b = instant(cur.build_created_at);
  if (!Number.isNaN(a) && !Number.isNaN(b)) return a > b ? "newer" : "older";
  // The one in place has a time and this one has none we can read: never take that for newer (#232).
  if (Number.isNaN(a) && !Number.isNaN(b)) return "older";
  // No time recorded in place: fall back to the dates in the build ids.
  const da = BUILD_ID.exec(manifest.build_id)?.[1];
  const db = BUILD_ID.exec(cur.build_id)?.[1];
  if (!da || !db) return "newer";
  return da >= db ? "newer" : "older";
}

/** Corpus release tags only: corpus-YYYY-MM-DD-<sha7>, with or without a "-N" suffix. */
export const isCorpusTag = (tag) => typeof tag === "string" && BUILD_ID.test(tag);

/**
 * The newest published, non-draft, non-prerelease corpus release from a GitHub
 * "list releases" answer (https://docs.github.com/en/rest/releases/releases#list-releases),
 * with the URLs of its manifest and compressed corpus. null when there is none.
 */
export function pickLatestRelease(releases) {
  const usable = (Array.isArray(releases) ? releases : [])
    .filter((r) => r && r.draft === false && r.prerelease === false && isCorpusTag(r.tag_name) && r.published_at)
    .map((r) => ({ r, manifest: r.assets?.find((a) => a.name === "manifest.json"), zst: r.assets?.find((a) => /\.db\.zst$/.test(a.name)) }))
    .filter((x) => x.manifest && x.zst)
    .sort((x, y) => instant(y.r.published_at) - instant(x.r.published_at) || compareTags(y.r.tag_name, x.r.tag_name));
  if (!usable.length) return null;
  const { r, manifest, zst } = usable[0];
  return {
    tag: r.tag_name,
    published_at: r.published_at,
    manifest_url: manifest.browser_download_url,
    zst_name: zst.name,
    zst_url: zst.browser_download_url,
    zst_digest: typeof zst.digest === "string" ? zst.digest.replace(/^sha256:/, "") : null,
  };
}

/** The most releases one run deletes; the rest wait for the next. The publish job refuses a longer list. */
export const PRUNE_AT_ONCE = 10;

/**
 * Which corpus releases to delete (#89, by day since #232, when session days got several builds).
 * What remains: every release of the newest `keepAllDays` days that have one, the last release of
 * each of the newest `keepDaily` days, and the first release of each month for the last
 * `monthsBack` months. `newTag` is the release this run publishes; it counts as the newest and is
 * never deleted. Only corpus-* tags are considered. Returns the tags to delete, oldest first, at
 * most PRUNE_AT_ONCE of them.
 */
export function prunePlan(releases, newTag, { keepAllDays = 8, keepDaily = 14, monthsBack = 12, now = new Date() } = {}) {
  // When each was published: two builds of one day can come from different commits, whose order
  // the tag does not show. A tag with no time (this run's) is the newest of its day.
  const at = new Map();
  for (const r of Array.isArray(releases) ? releases : []) {
    // A prerelease is never downloaded, so it never stands in for a day; a person made it, and removes it.
    if (r && r.draft === false && r.prerelease !== true && isCorpusTag(r.tag_name)) at.set(r.tag_name, instant(r.published_at));
  }
  if (isCorpusTag(newTag)) at.set(newTag, Infinity);
  const dated = [...at.keys()]
    .map((tag) => ({ tag, date: BUILD_ID.exec(tag)[1] }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : at.get(a.tag) - at.get(b.tag) || compareTags(a.tag, b.tag)));
  const days = [...new Set(dated.map((d) => d.date))];
  const recent = new Set(days.slice(-keepAllDays));
  const lastOfDay = new Map(dated.map((d) => [d.date, d.tag]));
  const keep = new Set(dated.filter((d) => recent.has(d.date)).map((d) => d.tag));
  for (const day of days.slice(-keepDaily)) keep.add(lastOfDay.get(day));
  if (isCorpusTag(newTag)) keep.add(newTag);
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack + 1, 1)).toISOString().slice(0, 7);
  const firstOfMonth = new Map();
  for (const d of dated) {
    const month = d.date.slice(0, 7);
    if (month >= cutoff && !firstOfMonth.has(month)) firstOfMonth.set(month, d.tag);
  }
  for (const tag of firstOfMonth.values()) keep.add(tag);
  return dated.filter((d) => !keep.has(d.tag)).map((d) => d.tag).slice(0, PRUNE_AT_ONCE);
}

/**
 * The Legislature's scheduled session days in a corpus, as { "<year>": ["YYYY-MM-DD", ...] }, the
 * latest version of each year's list. In the manifest, so the extra builds (scripts/extra-build.js,
 * #232) know what day it is without the corpus. {} when the table is missing.
 */
export function sessionDaysOf(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'legislature_session_days'").get();
  const out = {};
  if (!has) return out;
  const rows = db.prepare(`SELECT year, date FROM legislature_session_days t
    WHERE version = (SELECT MAX(version) FROM legislature_session_days u WHERE u.year = t.year) ORDER BY date`).all();
  for (const r of rows) (out[r.year] ??= []).push(r.date);
  return out;
}

/** latest.json on data.beta.nyc (BetaNYC/mcp-server#100): { build_id, manifest } or null. */
export function siteLatest(latest) {
  const id = latest?.build_id;
  return isCorpusTag(id) && latest.manifest === `${id}.manifest.json` ? { tag: id, manifest: latest.manifest } : null;
}

async function openDb(path, { readonly = true } = {}) {
  const { default: Database } = await import("better-sqlite3");
  return new Database(path, { readonly, fileMustExist: true });
}

/** { build_id, build_created_at } of a corpus file, or {} when it has none or cannot be read. */
export async function currentBuild(path) {
  if (!existsSync(path)) return {};
  let db;
  try {
    db = await openDb(path);
    const s = readSyncState(db);
    return { build_id: s.build_id ?? null, build_created_at: s.build_created_at ?? null };
  } catch {
    return {};
  } finally {
    db?.close();
  }
}

/**
 * The fetch-data.js flags a corpus was built with. fetch-data.js rewrites include_law_text and
 * include_transcript_text from its own flags on every run, so a partial re-fetch must pass them
 * again or the corpus would claim to lack text it has.
 */
export function textFlags(syncState) {
  const flags = [];
  if (syncState.include_law_text === "1") flags.push("--include-law-text");
  if (syncState.include_transcript_text === "1") flags.push("--include-transcript-text");
  return flags;
}

/** PRAGMA quick_check (or integrity_check). Returns the list of problems; empty means "ok". */
export async function sqliteCheck(path, pragma = "quick_check") {
  const db = await openDb(path);
  try {
    const rows = db.pragma(pragma).map((r) => r[pragma]);
    return rows.length === 1 && rows[0] === "ok" ? [] : rows;
  } finally {
    db.close();
  }
}

/** Why a file cannot be served as the corpus, or null: a whole SQLite database (quick_check, unless
 * `checked`: the caller just ran it on these bytes) with rows in the columns the server reads first
 * (src/db.ts, CORE_TABLES). Opened read-only. */
export async function notACorpus(path, { checked = false } = {}) {
  try {
    if (!lstatSync(path).isFile()) return "not a file";
    const problems = checked ? [] : await sqliteCheck(path);
    if (problems.length) return `quick_check: ${problems[0]}`;
    const db = await openDb(path);
    try {
      return db.prepare("SELECT session_year, print_no, raw_json FROM bills LIMIT 1").get() && db.prepare("SELECT key, value FROM sync_state LIMIT 1").get() ? null : "no bills or no sync_state";
    } finally {
      db.close();
    }
  } catch (err) {
    return err.message;
  }
}

/**
 * Point `link` at `target` atomically: make the symlink under a temporary name in the same
 * folder, then rename(2) it over `link`. Readers see the old file or the new one, never neither.
 * `target` should be a name relative to the link's folder, so the folder can move.
 */
export function swapSymlink(link, target) {
  const tmp = join(dirname(link), `.${basename(link)}.tmp-${process.pid}`);
  if (isSymlink(tmp) || existsSync(tmp)) unlinkSync(tmp);
  symlinkSync(target, tmp);
  renameSync(tmp, link);
}

function isSymlink(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// ─── CLI ────────────────────────────────────────────────────────────────────

async function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = Object.fromEntries(rest.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")));
  const pos = rest.filter((a) => !a.startsWith("--"));
  const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
  switch (cmd) {
    case "latest-release": {
      const pick = pickLatestRelease(readJson(pos[0]));
      if (!pick) return 3;
      console.log(JSON.stringify(pick));
      return 0;
    }
    case "site-latest": {
      const pick = siteLatest(readJson(pos[0]));
      if (!pick) return 3;
      console.log(JSON.stringify(pick));
      return 0;
    }
    case "manifest-get": {
      const m = readJson(pos[0]);
      const v = pos[1].split(".").reduce((o, k) => (o == null ? undefined : o[k]), m);
      if (v === undefined) return 1;
      console.log(typeof v === "object" ? JSON.stringify(v) : String(v));
      return 0;
    }
    case "current-build": {
      console.log(JSON.stringify(await currentBuild(pos[0])));
      return 0;
    }
    case "check-newer": {
      // 0 newer (or nothing in place), 10 the same build, 4 older.
      const result = compareBuilds(readJson(pos[0]), await currentBuild(pos[1]));
      console.log(result);
      return result === "newer" ? 0 : result === "same" ? 10 : 4;
    }
    case "text-flags": {
      const db = await openDb(pos[0]);
      try {
        console.log(textFlags(readSyncState(db)).join(" "));
      } finally {
        db.close();
      }
      return 0;
    }
    case "quick-check": {
      const problems = await sqliteCheck(pos[0], flags.integrity !== undefined ? "integrity_check" : "quick_check");
      for (const p of problems) console.error(p);
      return problems.length ? 1 : 0;
    }
    case "serves": {
      const why = await notACorpus(pos[0], { checked: true });
      if (why) console.error(why);
      return why ? 1 : 0;
    }
    case "swap": {
      // The target must be the plain file name of a corpus beside the link, not the link itself
      // (in any case: Corpus.db is corpus.db on some disks), another link, a folder or a manifest:
      // anything else leaves corpus.db with no copy to serve. The name checked is the name installed.
      const [link, name] = pos;
      const plain = link && /^[A-Za-z0-9._-]+\.db$/.test(name ?? "") && name.toLowerCase() !== basename(link).toLowerCase();
      const why = plain ? await notACorpus(join(dirname(link), name), { checked: flags.checked !== undefined }) : "not the plain name of another .db file";
      if (why) {
        console.error(`corpus-release: swap: ${name} is not a corpus database beside ${link} (${why}); nothing changed`);
        return 1;
      }
      swapSymlink(link, name);
      return 0;
    }
    case "prune-plan": {
      const now = flags.now ? new Date(flags.now) : new Date();
      for (const t of prunePlan(readJson(pos[0]), pos[1], { now })) console.log(t);
      return 0;
    }
    default:
      console.error(`unknown command "${cmd ?? ""}"`);
      return 2;
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`corpus-release: ${err.message}`);
      process.exit(1);
    }
  );
}
