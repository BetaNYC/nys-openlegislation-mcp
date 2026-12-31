// pull-corpus.sh (#90), driven with --from-dir and a temporary data folder: a good release is
// swapped in through the corpus.db symlink, a bad checksum or an older build changes nothing, a
// hand-built corpus.db is kept, older corpora go to .trash/ and nothing is deleted. Offline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Database, buildRelease, makeCorpus, pullCorpus, skipPull } from "./helpers/corpus-release.js";

const tmp = mkdtempSync(join(tmpdir(), "nys-pull-corpus-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** A release folder for a build made at `now` (UTC) with `bills` rows. */
function release(name, now, bills = 150, extra = []) {
  const src = makeCorpus(join(tmp, "src", `${name}.db`), { bills });
  const out = join(tmp, "rel", name);
  const r = buildRelease(src, out, { now, extra });
  assert.equal(r.status, 0, r.stderr);
  // A published release carries the manifest and the .zst only.
  const m = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  rmSync(join(out, m.files.raw.name));
  return { dir: out, manifest: m };
}

/** Every file under a folder, with its bytes' hash, so "nothing changed" can be checked. */
function snapshot(dir) {
  const out = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const p = join(e.parentPath ?? e.path, e.name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) out[p] = `-> ${readlinkSync(p)}`;
    else if (st.isFile()) out[p] = sha(p);
  }
  return out;
}

const corpusIn = (data) => {
  const db = new Database(join(data, "corpus.db"), { readonly: true });
  try {
    return db.prepare("SELECT value FROM sync_state WHERE key = 'build_id'").get()?.value ?? null;
  } finally {
    db.close();
  }
};

test("first run: the hand-built corpus.db is kept as corpus-legacy-<date>.db and corpus.db becomes a symlink to the new build", { skip: skipPull }, () => {
  const data = join(tmp, "first");
  makeCorpus(join(data, "corpus.db"), { bills: 3 });
  const legacySha = sha(join(data, "corpus.db"));
  const a = release("first-a", "2026-12-10T08:41:00Z");

  const r = pullCorpus(["--from-dir", a.dir, "--data-dir", data]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(lstatSync(join(data, "corpus.db")).isSymbolicLink());
  assert.equal(readlinkSync(join(data, "corpus.db")), `${a.manifest.build_id}.db`, "a relative link, so the folder can move");
  assert.equal(corpusIn(data), a.manifest.build_id);
  assert.equal(sha(join(data, `${a.manifest.build_id}.db`)), a.manifest.files.raw.sha256);
  assert.ok(existsSync(join(data, `${a.manifest.build_id}.manifest.json`)));

  const legacy = readdirSync(data).filter((f) => /^corpus-legacy-\d{4}-\d{2}-\d{2}\.db$/.test(f));
  assert.equal(legacy.length, 1, `legacy file kept: ${readdirSync(data)}`);
  assert.equal(sha(join(data, legacy[0])), legacySha, "the old corpus is moved, byte for byte");
  assert.ok(!readdirSync(data).some((f) => f.startsWith(".staging") || f === ".pull-corpus.lock"), "staging and lock are cleaned up");

  // The same release again: already in place, nothing to do.
  const again = pullCorpus(["--from-dir", a.dir, "--data-dir", data]);
  assert.equal(again.status, 0);
  assert.match(again.stdout, /already in place/);
});

test("a bad SHA-256 is refused and the data folder is untouched", { skip: skipPull }, () => {
  const data = join(tmp, "badsha");
  makeCorpus(join(data, "corpus.db"), { bills: 3 });
  const before = snapshot(data);
  const a = release("badsha-a", "2026-12-10T08:41:00Z");

  const tampered = join(tmp, "rel", "badsha-tampered");
  cpSync(a.dir, tampered, { recursive: true });
  const z = join(tampered, a.manifest.files.compressed.name);
  const bytes = readFileSync(z);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(z, bytes);

  const r = pullCorpus(["--from-dir", tampered, "--data-dir", data]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /has SHA-256 .* the manifest says/);
  assert.deepEqual(snapshot(data), before);
  assert.ok(!lstatSync(join(data, "corpus.db")).isSymbolicLink());

  // A manifest whose raw checksum is wrong fails after decompressing, still with no change.
  const rawWrong = join(tmp, "rel", "badsha-raw");
  cpSync(a.dir, rawWrong, { recursive: true });
  const m = { ...a.manifest, files: { ...a.manifest.files, raw: { ...a.manifest.files.raw, sha256: "0".repeat(64) } } };
  writeFileSync(join(rawWrong, "manifest.json"), JSON.stringify(m));
  const r2 = pullCorpus(["--from-dir", rawWrong, "--data-dir", data]);
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /decompressed corpus has SHA-256/);
  assert.deepEqual(snapshot(data), before);
});

test("an older build than the one in place is refused", { skip: skipPull }, () => {
  const data = join(tmp, "older");
  const newer = release("older-new", "2026-12-12T08:41:00Z");
  const older = release("older-old", "2026-12-11T08:41:00Z");
  assert.equal(pullCorpus(["--from-dir", newer.dir, "--data-dir", data]).status, 0);
  const before = snapshot(data);

  const r = pullCorpus(["--from-dir", older.dir, "--data-dir", data]);
  assert.equal(r.status, 4, r.stdout + r.stderr);
  assert.match(r.stderr, /older than the corpus in place/);
  assert.deepEqual(snapshot(data), before);
  assert.equal(corpusIn(data), newer.manifest.build_id);
});

test("swaps keep the previous corpus and move older ones (with their manifests) to .trash/, deleting nothing", { skip: skipPull }, () => {
  const data = join(tmp, "retain");
  makeCorpus(join(data, "corpus.db"), { bills: 3 });
  const a = release("retain-a", "2026-12-10T08:41:00Z");
  const b = release("retain-b", "2026-12-11T08:41:00Z");
  const c = release("retain-c", "2026-12-12T08:41:00Z");

  assert.equal(pullCorpus(["--from-dir", a.dir, "--data-dir", data]).status, 0);
  const rb = pullCorpus(["--from-dir", b.dir, "--data-dir", data]);
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(readlinkSync(join(data, "corpus.db")), `${b.manifest.build_id}.db`);
  assert.ok(existsSync(join(data, `${a.manifest.build_id}.db`)), "previous kept for rollback");
  assert.ok(readdirSync(join(data, ".trash")).some((f) => f.startsWith("corpus-legacy-")), "legacy moved to .trash, not deleted");

  const rc = pullCorpus(["--from-dir", c.dir, "--data-dir", data]);
  assert.equal(rc.status, 0, rc.stderr);
  assert.equal(readlinkSync(join(data, "corpus.db")), `${c.manifest.build_id}.db`);
  assert.equal(corpusIn(data), c.manifest.build_id);
  const top = readdirSync(data).filter((f) => f.endsWith(".db")).sort();
  assert.deepEqual(top, [`${b.manifest.build_id}.db`, `${c.manifest.build_id}.db`, "corpus.db"]);
  const trash = readdirSync(join(data, ".trash")).sort();
  assert.ok(trash.includes(`${a.manifest.build_id}.db`), trash.join(","));
  assert.ok(trash.includes(`${a.manifest.build_id}.manifest.json`), trash.join(","));
  assert.equal(sha(join(data, ".trash", `${a.manifest.build_id}.db`)), a.manifest.files.raw.sha256, "moved intact");

  // Rollback is pointing the link back; a later pull of the newest build reuses the file it has.
  rmSync(join(data, "corpus.db")); // the symlink only
  symlinkSync(`${b.manifest.build_id}.db`, join(data, "corpus.db"));
  const again = pullCorpus(["--from-dir", c.dir, "--data-dir", data]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already in .* with the same SHA-256/);
  assert.equal(readlinkSync(join(data, "corpus.db")), `${c.manifest.build_id}.db`);
});

test("a build the server cannot read is refused before anything moves, in a dry run too", { skip: skipPull }, () => {
  const data = join(tmp, "unreadable");
  makeCorpus(join(data, "corpus.db"), { bills: 3, syncState: { build_id: "hand-built" } });
  const src = makeCorpus(join(tmp, "unreadable-src", "corpus.db"));
  const db = new Database(src);
  db.exec("ALTER TABLE bills RENAME COLUMN raw_json TO raw");
  db.close();
  const dir = join(tmp, "unreadable-release");
  const built = buildRelease(src, dir, { now: "2026-12-10T08:41:00Z" });
  assert.equal(built.status, 0, built.stderr);
  const before = snapshot(data);
  for (const extra of [["--dry-run"], []]) {
    const r = pullCorpus(["--from-dir", dir, "--data-dir", data, ...extra]);
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stderr, /no such column: raw_json/);
    assert.doesNotMatch(r.stdout, /passed every check/);
    assert.deepEqual(snapshot(data), before, "corpus.db is still the old regular file");
    assert.equal(corpusIn(data), "hand-built", "and it still serves");
  }
});

test("--dry-run checks everything and changes nothing", { skip: skipPull }, () => {
  const data = join(tmp, "dry");
  makeCorpus(join(data, "corpus.db"), { bills: 3 });
  const before = snapshot(data);
  const a = release("dry-a", "2026-12-10T08:41:00Z");
  const r = pullCorpus(["--from-dir", a.dir, "--data-dir", data, "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /dry run: .* passed every check/);
  assert.deepEqual(snapshot(data), before);
});

test("freshness: a failing check-freshness.js refuses the build (exit 5) unless --allow-stale", { skip: skipPull }, () => {
  const data = join(tmp, "fresh");
  const a = release("fresh-a", "2026-12-10T08:41:00Z");
  const stub = join(tmp, "stale-check.js");
  const argsFile = join(tmp, "stale-check-args.json");
  writeFileSync(stub, `require("fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2))); process.exit(1);\n`);
  writeFileSync(join(tmp, "package.json"), "{}"); // the stub is CommonJS

  const r = pullCorpus(["--from-dir", a.dir, "--data-dir", data], { PULL_CORPUS_FRESHNESS_SCRIPT: stub });
  assert.equal(r.status, 5, r.stdout + r.stderr);
  const argv = JSON.parse(readFileSync(argsFile, "utf8"));
  assert.equal(argv[0], "--manifest");
  assert.match(argv[1], /manifest\.json$/);
  assert.ok(!existsSync(join(data, "corpus.db")), "nothing installed");

  const ok = pullCorpus(["--from-dir", a.dir, "--data-dir", data, "--allow-stale"], { PULL_CORPUS_FRESHNESS_SCRIPT: stub });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /failed the freshness check; installing anyway/);
});

test("usage errors and a folder with no release", { skip: skipPull }, () => {
  assert.equal(pullCorpus(["--bogus"]).status, 2);
  assert.equal(pullCorpus(["--release", "v3.0.1"]).status, 2);
  const empty = join(tmp, "empty-release");
  const data = join(tmp, "empty-data");
  const r = pullCorpus(["--from-dir", join(empty, "nope"), "--data-dir", data]);
  assert.equal(r.status, 3, r.stderr);
});

test("a -2 build later the same day installs over the day's first build (#148)", { skip: skipPull }, () => {
  const data = join(tmp, "suffix");
  const first = release("suffix-1", "2026-12-13T14:00:00Z");
  const takenFile = join(tmp, "suffix-taken.json");
  writeFileSync(takenFile, JSON.stringify([first.manifest.build_id]));
  const second = release("suffix-2", "2026-12-13T18:30:00Z", 160, [`--taken=${takenFile}`]);
  assert.equal(second.manifest.build_id, `${first.manifest.build_id}-2`);
  assert.equal(pullCorpus(["--from-dir", first.dir, "--data-dir", data]).status, 0);
  const r = pullCorpus(["--from-dir", second.dir, "--data-dir", data]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(corpusIn(data), second.manifest.build_id);
});

// ─── data.beta.nyc and GitHub (#232) ─────────────────────────────────────────
// curl is a stand-in that maps URLs to files in a folder and writes down what was asked.

const SITE = "https://data.beta.nyc/mcp/nys-corpus";
const API = "https://api.github.com/repos/BetaNYC/nys-openlegislation-mcp";

/** A pretend internet: `github` is a list of releases, `site` one release, or null when it is down. */
function web(name, { github, site, page1 }) {
  const dir = join(tmp, "web", name);
  mkdirSync(join(dir, "bin"), { recursive: true });
  const map = {};
  if (github) {
    const list = join(dir, "releases.json");
    writeFileSync(list, JSON.stringify(github.map((r) => {
      const id = r.manifest.build_id;
      const zst = r.manifest.files.compressed.name;
      map[`https://gh.test/${id}/manifest.json`] = join(r.dir, "manifest.json");
      map[`https://gh.test/${id}/${zst}`] = join(r.dir, zst);
      return { tag_name: id, draft: false, prerelease: false, published_at: r.manifest.created_at,
        assets: ["manifest.json", zst].map((n) => ({ name: n, browser_download_url: `https://gh.test/${id}/${n}` })) };
    })));
    map[`${API}/releases?per_page=100`] = list;
    if (page1) { // the real releases are on the second page
      map[`${API}/releases?per_page=100&page=2`] = list;
      writeFileSync((map[`${API}/releases?per_page=100`] = join(dir, "page1.json")), JSON.stringify(page1));
    }
  }
  if (site) {
    const id = site.manifest.build_id;
    const zst = site.manifest.files.compressed.name;
    const latest = join(dir, "latest.json");
    writeFileSync(latest, JSON.stringify({ build_id: id, manifest: `${id}.manifest.json` }));
    Object.assign(map, { [`${SITE}/latest.json`]: latest, [`${SITE}/${id}.manifest.json`]: join(site.dir, "manifest.json"), [`${SITE}/${zst}`]: join(site.dir, zst) });
  }
  writeFileSync(join(dir, "map.json"), JSON.stringify(map));
  writeFileSync(join(dir, "bin", "curl"), `#!/usr/bin/env node
const fs = require("fs"), a = process.argv.slice(2), url = a[a.length - 1], out = a[a.indexOf("-o") + 1];
fs.appendFileSync(${JSON.stringify(join(dir, "asked.txt"))}, url + "\\n");
const f = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "map.json"))}))[url];
if (!f || !fs.existsSync(f)) process.exit(22);
fs.copyFileSync(f, out);
`);
  chmodSync(join(dir, "bin", "curl"), 0o755);
  const data = join(dir, "data");
  return {
    data,
    pull: (...flags) => pullCorpus(["--data-dir", data, ...flags], { PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}` }),
    /** Where the big file was asked for, in order. */
    big: () => readFileSync(join(dir, "asked.txt"), "utf8").split("\n").filter((u) => u.endsWith(".zst")).map((u) => (u.startsWith(SITE) ? "site" : "github")),
    asked: () => readFileSync(join(dir, "asked.txt"), "utf8"),
  };
}
/** The same release with its packed file changed by `change`, as a site might hold it. */
function spoiled(r, name, change) {
  const dir = join(tmp, "spoiled", name);
  cpSync(r.dir, dir, { recursive: true });
  const zst = join(dir, r.manifest.files.compressed.name);
  writeFileSync(zst, change(readFileSync(zst)));
  return { dir, manifest: r.manifest };
}

test("two places: the big file comes from data.beta.nyc when it has the newest release", { skip: skipPull }, () => {
  const a = release("two-a", "2027-01-06T15:10:00Z");
  const w = web("both", { github: [a], site: a });
  const r = w.pull();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(corpusIn(w.data), a.manifest.build_id);
  assert.deepEqual(w.big(), ["site"]);
});

test("the newest corpus is found past the first page of releases", { skip: skipPull }, () => {
  const a = release("page-a", "2027-01-06T15:10:00Z");
  const others = Array.from({ length: 100 }, (_, i) => ({ tag_name: `asm-pages-${i}`, draft: false, prerelease: false, published_at: "2027-01-07T08:00:00Z", assets: [] }));
  const w = web("paged", { github: [a], site: null, page1: others });
  const r = w.pull("--source", "github");
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(corpusIn(w.data), a.manifest.build_id);
});

test("two places: a site that is down, behind, half uploaded or wrong is passed over for GitHub", { skip: skipPull }, () => {
  const old = release("over-old", "2027-01-06T08:41:00Z");
  const a = release("over-new", "2027-01-07T15:10:00Z");
  const noZst = { dir: join(tmp, "spoiled", "no-zst"), manifest: a.manifest };
  cpSync(a.dir, noZst.dir, { recursive: true });
  rmSync(join(noZst.dir, a.manifest.files.compressed.name));
  for (const [name, site, big] of [
    ["down", null, ["github"]],
    ["behind", old, ["github"]],
    ["no file yet", noZst, ["site", "github"]],
    ["half", spoiled(a, "half", (b) => b.subarray(0, b.length >> 1)), ["site", "github"]],
    ["wrong", spoiled(a, "wrong", (b) => Buffer.concat([b, Buffer.from("x")])), ["site", "github"]],
  ]) {
    const w = web(`over-${name}`, { github: [old, a], site });
    const r = w.pull();
    assert.equal(r.status, 0, `${name}: ${r.stderr}${r.stdout}`);
    assert.equal(corpusIn(w.data), a.manifest.build_id, name);
    assert.deepEqual(w.big(), big, name);
  }
});

test("two places: data.beta.nyc alone is enough when GitHub does not answer, with every check", { skip: skipPull }, () => {
  const a = release("alone-a", "2027-01-06T15:10:00Z");
  const good = web("alone", { github: null, site: a });
  const r = good.pull();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(corpusIn(good.data), a.manifest.build_id);

  const bad = web("alone-bad", { github: null, site: spoiled(a, "alone", (b) => Buffer.concat([b, Buffer.from("x")])) });
  assert.equal(bad.pull().status, 1, "wrong checksum");
  assert.ok(!existsSync(join(bad.data, "corpus.db")));

  // Never older than the one in place.
  const newer = release("alone-newer", "2027-01-08T15:10:00Z");
  assert.equal(pullCorpus(["--from-dir", newer.dir, "--data-dir", good.data]).status, 0);
  assert.equal(good.pull().status, 4);
  assert.equal(corpusIn(good.data), newer.manifest.build_id);

  // A manifest with no time cannot show it is newer than another build of the same day.
  const early = release("alone-early", "2027-01-09T15:10:00Z");
  const late = release("alone-late", "2027-01-09T18:10:00Z", 150, ["--commit=1234567890123456789012345678901234567890"]);
  const timeless = spoiled(early, "timeless", (b) => b);
  writeFileSync(join(timeless.dir, "manifest.json"), JSON.stringify({ ...early.manifest, created_at: undefined }));
  const t = web("alone-timeless", { github: null, site: timeless });
  assert.equal(pullCorpus(["--from-dir", late.dir, "--data-dir", t.data]).status, 0);
  const refused = t.pull();
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /no created_at/);
  assert.equal(corpusIn(t.data), late.manifest.build_id);

  assert.equal(web("none", { github: null, site: null }).pull().status, 6, "neither answers");
});

test("--source picks one place; another repository or a named release is GitHub's", { skip: skipPull }, () => {
  const a = release("pick-a", "2027-01-06T15:10:00Z");
  const g = web("pick-github", { github: [a], site: a });
  assert.equal(g.pull("--source", "github").status, 0);
  assert.ok(!g.asked().includes(SITE));
  const s = web("pick-site", { github: [a], site: a });
  assert.equal(s.pull("--source=site").status, 0);
  assert.ok(!s.asked().includes("github.com") && !s.asked().includes("gh.test"));
  const other = web("pick-other", { github: [a], site: a });
  assert.notEqual(other.pull("--repo", "someone/else").status, 0);
  assert.ok(!other.asked().includes(SITE));
  assert.equal(other.pull("--source", "ftp").status, 2);
  assert.equal(other.pull("--source", "site", "--repo", "someone/else").status, 2);
});
