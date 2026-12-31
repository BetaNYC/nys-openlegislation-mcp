// Small corpora and releases for the corpus release tests (#89, #90). Offline: everything is
// made in a temporary folder; build-release.js and pull-corpus.sh run as child processes.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
export { Database };

const hasZstd = spawnSync("zstd", ["--version"], { stdio: "ignore" }).status === 0;
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;

/** A node:test skip reason, or false when the release scripts can run here. */
export const skipReason = !Database
  ? "better-sqlite3 unavailable: the release scripts need it"
  : !hasZstd
    ? "the zstd command is not installed (CI installs it; macOS: brew install zstd)"
    : false;
export const skipPull = skipReason || (hasBash ? false : "bash is not installed");

/** A tiny corpus shaped like the real one: bills (+ FTS), members, sync_state. */
export function makeCorpus(path, { bills = 150, members = 5, syncState = {}, wal = false } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  if (wal) db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE bills (print_no TEXT, session_year INTEGER, title TEXT, raw_json TEXT, PRIMARY KEY (print_no, session_year));
    CREATE VIRTUAL TABLE bills_fts USING fts5(title);
    CREATE TABLE members (member_id INTEGER PRIMARY KEY, short_name TEXT);
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
  const b = db.prepare("INSERT INTO bills VALUES (?, 2025, ?, '{}')");
  const f = db.prepare("INSERT INTO bills_fts (title) VALUES (?)");
  for (let i = 0; i < bills; i++) {
    b.run(`S${i}`, `An act about item ${i}`);
    f.run(`An act about item ${i}`);
  }
  const m = db.prepare("INSERT INTO members VALUES (?, ?)");
  for (let i = 0; i < members; i++) m.run(i + 1, `MEMBER${i}`);
  const s = db.prepare("INSERT INTO sync_state VALUES (?, ?)");
  for (const [k, v] of Object.entries({ last_synced_at: "2026-12-12T04:00:00-05:00", ...syncState })) s.run(k, v);
  db.close();
  return path;
}

export const COMMIT = "abcdef0123456789abcdef0123456789abcdef01";

/** Run build-release.js; returns the spawn result. */
export function buildRelease(src, outdir, { now = "2026-12-13T08:41:00Z", commit = COMMIT, level = 3, extra = [] } = {}) {
  return spawnSync(process.execPath, [join(ROOT, "scripts", "build-release.js"), src, outdir, `--commit=${commit}`, `--level=${level}`, `--now=${now}`, ...extra], {
    encoding: "utf8",
  });
}

/** Run verify-release.js with extra flags. */
export function verifyRelease(...flags) {
  return spawnSync(process.execPath, [join(ROOT, "scripts", "verify-release.js"), ...flags], { encoding: "utf8" });
}

/** Run pull-corpus.sh with flags; `env` adds to (and can override) the environment. */
export function pullCorpus(flags, env = {}) {
  return spawnSync("bash", [join(ROOT, "scripts", "pull-corpus.sh"), ...flags], {
    encoding: "utf8",
    env: { ...process.env, GITHUB_TOKEN: "", PULL_CORPUS_FRESHNESS_SCRIPT: join(ROOT, "test", "no-such-freshness-script.js"), ...env },
  });
}
