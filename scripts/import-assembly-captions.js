#!/usr/bin/env node
/**
 * scripts/import-assembly-captions.js
 *
 * Load the Assembly's video captions and video index into a corpus being built (#183).
 *
 *   node scripts/import-assembly-captions.js --db=<corpus.db> --dir=<folder>     a local file
 *   node scripts/import-assembly-captions.js --db=<corpus.db> --latest [--repo=OWNER/NAME]
 *
 * --db is required and must exist: never a server's live copy (NYS_CORPUS_DB is ignored). --latest
 * takes the newest published cap-YYYY-MM-DD-<sha7> release of the repository (no key needed;
 * GITHUB_TOKEN, if set, is sent to the GitHub API only). The file's SHA-256 is checked, then every
 * clip in it; one bad clip refuses the whole file. An import replaces the captions already there.
 *
 * Exit codes: 0 imported, unchanged, or no cap-* release yet; 2 usage error; 3 the file was
 * refused, nothing written; 6 a download failed, nothing written.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CAPTIONS_FILE, decodeCaptions, importCaptions } from "./lib/assembly-captions.js";

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const log = (msg) => console.log(`import-assembly-captions: ${msg}`);
const fail = (rc, msg) => { console.error(`import-assembly-captions: ${msg}`); process.exit(rc); };

const dbPath = flag("db");
const dir = flag("dir");
const latest = args.includes("--latest");
const repo = flag("repo") ?? "BetaNYC/nys-openlegislation-mcp";
if (!dbPath || !existsSync(dbPath)) fail(2, "--db must name an existing corpus (there is no default)");
if (Boolean(dir) === latest) fail(2, "give one of --dir=<folder> or --latest");
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(2, "--repo must be OWNER/NAME");

const AGENT = "nys-openlegislation-mcp-import-assembly-captions";
async function get(url, headers = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": AGENT, ...headers }, signal: AbortSignal.timeout(300_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    } catch (err) {
      if (attempt === 3) fail(6, `could not download ${url}: ${err.message}`);
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
}

let bytes, sum, tag = null;
if (dir) {
  for (const f of [CAPTIONS_FILE, `${CAPTIONS_FILE}.sha256`]) if (!existsSync(join(dir, f))) fail(3, `no ${f} in ${dir}`);
  bytes = readFileSync(join(dir, CAPTIONS_FILE));
  sum = readFileSync(join(dir, `${CAPTIONS_FILE}.sha256`), "utf8");
} else {
  const auth = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};
  // Every page: corpus-* releases come daily, so the newest cap-* one can be far down the list.
  const all = [];
  for (let page = 1; all.length === (page - 1) * 100; page++) {
    all.push(...JSON.parse(await get(`https://api.github.com/repos/${repo}/releases?per_page=100&page=${page}`, { Accept: "application/vnd.github+json", ...auth })));
  }
  const release = all.filter((r) => !r.draft && !r.prerelease && /^cap-\d{4}-\d{2}-\d{2}-[0-9a-f]{7}(-\d+)?$/.test(r.tag_name))
    .sort((a, b) => b.published_at.localeCompare(a.published_at))[0];
  if (!release) { log(`no cap-* release in ${repo}; nothing to import`); process.exit(0); }
  tag = release.tag_name;
  const url = (n) => release.assets.find((a) => a.name === n)?.browser_download_url ?? fail(3, `release ${tag} has no ${n}`);
  [bytes, sum] = [await get(url(CAPTIONS_FILE)), String(await get(url(`${CAPTIONS_FILE}.sha256`)))];
}
if (createHash("sha256").update(bytes).digest("hex") !== sum.slice(0, 64)) fail(3, `${CAPTIONS_FILE} does not match its SHA-256; nothing was written`);

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  fail(2, "better-sqlite3 is not installed (npm install)");
}
const db = new Database(dbPath, { fileMustExist: true });
try {
  const file = decodeCaptions(bytes);
  if (tag && file.header.generation !== tag) throw new Error(`release ${tag} holds ${file.header.generation}`);
  const r = importCaptions(db, file);
  log(`${file.header.generation}: ${r.status}, ${r.clips} videos, ${r.segments} passages, ${r.points} index points`);
} catch (err) {
  fail(3, `refused, nothing written: ${err.message}`);
} finally {
  db.close();
}
