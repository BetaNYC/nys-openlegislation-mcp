#!/usr/bin/env node
/**
 * scripts/publish-media-data.js
 *
 * The nightly publisher (#192): new machine transcripts and new Assembly captions, as the mt-* and
 * cap-* data releases that .github/workflows/corpus-build.yml reads. Made for a scheduler on the
 * machine that holds the videos. How to install, check and undo: docs/runbooks/publish-media-data.md.
 *
 *   node scripts/publish-media-data.js --state=<folder> --archive=<Assembly archive root>
 *        [--publish] [--only=mt|cap] [--allow-shrink=mt|cap] [--from-year=2025]
 *        [--exports=<folder>] [--repo=OWNER/NAME] [--commit=<40 hex>]
 *
 * WITHOUT --publish NOTHING IS PUBLISHED: a dry run does every step up to the release and says what
 * it would do. (It does run the transcript exporter, which writes a new generation folder locally.)
 *
 *   --state         this script's own folder on a local disk: the lock, status.json (read by
 *                   pipeline/status/morning.py), last-dry-run.json and publish.log
 *   --exports       the transcript exporter's folder (default $SENATE_DIARIZE_HOME/machine-transcripts)
 *   --archive       the Assembly archive root (pipeline/archive/), read only: a folder, or HOST:/folder to
 *                   copy its captions and index over ssh first (a scheduled job on macOS cannot read a
 *                   network drive until a person allows it on the screen, and waits without a word)
 *   --allow-shrink  a person's word, for one run and one kind, that a set much smaller than the newest
 *                   release (or one with no release to compare with) is meant
 *   --commit        the commit these scripts are at, when this folder is not a git clone
 * The transcript exporter also needs SENATE_DIARIZE_HOME, SENATE_AUDIO_ROOT and ASSEMBLY.
 *
 * For each kind, by itself, so trouble with one never stops the other:
 *   1. Export, with the exporters that are there (export_transcripts.py, export-assembly-captions.js).
 *   2. Download the newest published release and compare. The same content: nothing to do. A new
 *      commit of the scripts alone is not new content.
 *   3. Pack, with no Mac extras and no login name, and read the packed file back.
 *   4. Look for secrets and private paths. Refuse a big drop (the importers' own rule).
 *   5. Import the newest release, then the packed file, into a scratch database, the way the corpus
 *      build does, and check the counts.
 *   6. --publish only: create a draft, upload, download it back, compare the SHA-256, publish.
 * A release or tag that exists is never changed or deleted: a taken name gets -2, -3... A run that
 * stops halfway leaves a draft, which nobody else can see; a person deletes it.
 *
 * Exit codes: 0 done (published, nothing new, or a dry run that would publish); 1 an export failed;
 * 2 usage or setup, nothing was tried; 3 refused, a person must look; 6 GitHub or the network
 * failed; 10 another run holds the lock. With two kinds: 3 before 1 before 6.
 */
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { isMassRetract, verifyGeneration } from "./lib/machine-transcripts.js";
import { CAPTIONS_FILE, decodeCaptions } from "./lib/assembly-captions.js";
import { isMain } from "./lib/is-main.js";
import { nyStamp } from "./lib/ny-time.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TRANSCRIPTS_FILE = "machine-transcripts.tar.gz";
const KINDS = {
  mt: { what: "machine transcripts", file: TRANSCRIPTS_FILE, tag: /^mt-(\d{4}-\d{2}-\d{2})-([0-9a-f]{7})(-\d+)?$/ },
  cap: { what: "Assembly captions", file: CAPTIONS_FILE, tag: /^cap-(\d{4}-\d{2}-\d{2})-([0-9a-f]{7})(-\d+)?$/ },
};
/** Fewer words than this share of the newest release's is a big shrink, even with every recording there. */
const SHRINK_PERCENT = 20;
/** This many unfinished drafts of one kind means every night fails the same way. */
const MAX_DRAFTS = 3;
const EXIT = { published: 0, unchanged: 0, "would publish": 0, github: 6, failed: 1, refused: 3 };

/** One kind stops here. `result` is failed (an export), github (GitHub, the network) or refused. */
class Stop extends Error {
  constructor(result, message) {
    super(message);
    this.result = result;
  }
}

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const num = (n) => n.toLocaleString("en-US");
const count = (n, one, many = `${one}s`) => `${num(n)} ${n === 1 ? one : many}`;
/** The first line of a program's message, with no folder names in it (logs and status get copied around). */
const short = (text) => (String(text ?? "").split("\n").find((l) => l.trim()) ?? "no message").trim().replace(/(^|[\s"'(=:])(~|\.{1,2})?\/[^\s"');]+/g, "$1(a path)").slice(0, 240);

function run(cmd, args, { env = {}, cwd, minutes = 30 } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28, timeout: minutes * 60_000 });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr || (r.error ? r.error.message : ""), missing: r.error?.code === "ENOENT" };
}

// ─── What must never be published ─────────────────────────────────────────────

const PRIVATE = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY/, "a private key"],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub token"],
  [/\bAKIA[0-9A-Z]{16}\b/, "an AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}/, "a Google key"],
  [/\bxox[abeprs]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "an API key"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{20,}|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./, "a login token"],
  [/:\/\/[^\s/:@"]+:[^\s/@"]+@/, "a login in a link"],
  [/\/Users\/|\/home\/|\/Volumes\/|\/private\/|\/var\/folders\/|\bfile:\/\/|\b[A-Za-z]:\\\\?Users\\/i, "a private path"],
];

/** What private thing a text holds, or null. Never the thing itself. */
export function privateIn(text) {
  for (const [re, what] of PRIVATE) if (re.test(text)) return what;
  return homedir().length > 3 && text.includes(homedir()) ? "a private path" : null;
}

/**
 * What is wrong with a packed generation, or null, from the tar's own headers: Mac tar hides its
 * extras when it lists a file. Only the folder and the named files, owned by nobody: no ._ twins,
 * no extended attributes, no login name.
 */
export function tarProblem(gz, folder, names) {
  const tar = gunzipSync(gz);
  const text = (at, n) => tar.subarray(at, at + n).toString("utf8").replace(/\0.*$/s, "");
  const seen = new Set();
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const name = `${text(at + 345, 155) && text(at + 257, 5) === "ustar" && tar[at + 263] === 48 ? `${text(at + 345, 155)}/` : ""}${text(at, 100)}`;
    const type = String.fromCharCode(tar[at + 156] || 48);
    if (type !== "0" && type !== "5") return `it holds more than plain files (an entry of type ${type}: Mac extras?)`;
    if (type === "5" ? name.replace(/\/$/, "") !== folder : !names.includes(name.slice(folder.length + 1)) || !name.startsWith(`${folder}/`)) return `it holds ${short(name)}, which is not in the manifest`;
    if (text(at + 265, 32) || text(at + 297, 32) || parseInt(text(at + 108, 8), 8) || parseInt(text(at + 116, 8), 8)) return "it names the login of whoever packed it";
    if (type === "0") seen.add(name.slice(folder.length + 1));
    at += 512 + Math.ceil((parseInt(text(at + 124, 12), 8) || 0) / 512) * 512;
  }
  return seen.size === names.length ? null : `it holds ${seen.size} files, not ${names.length}`;
}

// macOS tar first; then without the flags another tar lacks. tarProblem decides whether one was good.
const TAR_FLAGS = [
  ["--no-xattrs", "--no-mac-metadata", "--uid", "0", "--gid", "0", "--uname", "", "--gname", ""],
  ["--no-xattrs", "--uid", "0", "--gid", "0", "--uname", "", "--gname", ""],
  ["--uid", "0", "--gid", "0", "--uname", "", "--gname", ""],
  ["--no-xattrs", "--owner=0", "--group=0", "--numeric-owner"],
  ["--owner=0", "--group=0", "--numeric-owner"],
];

function pack(cwd, folder, names, to) {
  let why = "";
  for (const flags of TAR_FLAGS) {
    const r = run("tar", [...flags, "-czf", to, folder], { cwd, env: { COPYFILE_DISABLE: "1" } });
    why = r.code === 0 ? tarProblem(readFileSync(to), folder, names) : short(r.err);
    if (!why) return;
  }
  throw new Stop("refused", `the transcripts could not be packed cleanly: ${why}`);
}

// ─── GitHub, through gh ───────────────────────────────────────────────────────

const RETRY_MS = Number(process.env.PUBLISH_MEDIA_RETRY_MS ?? 10_000); // tests set 0

class GitHub {
  constructor(repo) {
    this.repo = repo;
  }

  /** One gh call. Reads are tried 3 times; a write only once, since a repeat could do it twice. */
  call(args, what, { tries = 3 } = {}) {
    for (let n = 1; ; n++) {
      const r = run("gh", args, { env: { GH_PROMPT_DISABLED: "1", NO_COLOR: "1" } });
      if (r.code === 0) return r.out;
      if (n >= tries) throw new Stop("github", `could not ${what}: ${short(r.err)}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
    }
  }

  /** Every release, from every page, drafts included. */
  releases() {
    const out = this.call(["api", "--paginate", `repos/${this.repo}/releases?per_page=100`, "--jq", ".[] | {tag_name, draft, prerelease, published_at}"], "list the releases");
    return out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }

  look(kind) {
    const { tag } = KINDS[kind];
    const all = this.releases().filter((r) => tag.test(r.tag_name));
    const refs = this.call(["api", "--paginate", `repos/${this.repo}/git/matching-refs/tags/${kind}-`, "--jq", ".[].ref"], "list the tags");
    return {
      // The same pick as the corpus build's: the newest published one.
      newest: all.filter((r) => !r.draft && !r.prerelease).sort((a, b) => b.published_at.localeCompare(a.published_at))[0]?.tag_name ?? null,
      drafts: all.filter((r) => r.draft).map((r) => r.tag_name),
      taken: new Set([...all.map((r) => r.tag_name), ...refs.split("\n").filter(Boolean).map((r) => r.replace("refs/tags/", ""))]),
    };
  }

  /** A release's file and its .sha256 into a new folder, checked. Drafts too. */
  download(tag, file, dir, what) {
    mkdirSync(dir, { recursive: true });
    this.call(["release", "download", tag, "--repo", this.repo, "--dir", dir, "--clobber"], what);
    const got = readdirSync(dir).sort();
    if (got.join() !== [file, `${file}.sha256`].join()) throw new Stop("github", `release ${tag} holds ${got.length} files, not ${file} and its .sha256`);
    if (sha256(readFileSync(join(dir, file))) !== readFileSync(join(dir, `${file}.sha256`), "utf8").slice(0, 64)) throw new Stop("github", `${file} of ${tag} does not match its SHA-256`);
  }
}

/** The first free name: `base`, else base-2, base-3... */
export function freeName(base, taken) {
  if (!taken.has(base)) return base;
  const stem = /^(.*-\d{4}-\d{2}-\d{2}-[0-9a-f]{7})/.exec(base)?.[1] ?? base;
  for (let n = 2; ; n++) if (!taken.has(`${stem}-${n}`)) return `${stem}-${n}`;
}

/** The name a generation is published under. Never the name of another generation in its retracted
 * list, one made here and never published: its drops would then read as this one's. */
export const releaseName = (generation, retracted, taken) =>
  freeName(generation, new Set([...taken, ...(retracted ?? []).map((r) => r.generation).filter((g) => g !== generation)]));

// ─── The two kinds ────────────────────────────────────────────────────────────
// Each returns null when there is nothing new, else { tag, title, notes, dir, summary }: the release.

/** A new, empty corpus, and a way to run an importer on it and to ask it for numbers. */
function scratchDb(ctx, name) {
  const path = join(ctx.work, name);
  const db = new ctx.Database(path);
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  db.close();
  const ask = (sql) => {
    const d = new ctx.Database(path, { readonly: true });
    try {
      return d.prepare(sql).get();
    } finally {
      d.close();
    }
  };
  return { path, ask };
}

/** Two export files say the same: everything but when, and by which commit of the scripts, they were made. */
function sameRecord(a, b) {
  const text = (path) => {
    const r = JSON.parse(readFileSync(path, "utf8"));
    return JSON.stringify({ ...r, asr: { ...r.asr, pipeline_commit: null, made_at: null } });
  };
  return text(a) === text(b);
}

function transcripts(ctx, look) {
  if (!ctx.exports) throw new Stop("failed", "no exports folder: set SENATE_DIARIZE_HOME or give --exports");
  const x = run("python3", [join(ROOT, "pipeline/audio/export_transcripts.py"), "--out", ctx.exports, "--pipeline-commit", ctx.commit], { minutes: 60 });
  ctx.say(x.out.trimEnd());
  if (x.code === 4) throw new Stop("refused", "the exporter refused a big drop (exit 4); see its WARN line and unexportable.json");
  if (![0, 1, 3, 5].includes(x.code)) throw new Stop("failed", `the transcript export failed (exit ${x.code}): ${short(x.err)}`);
  if (x.code) ctx.notes.push(`the exporter ended with exit ${x.code}, see its log`);
  const latest = join(ctx.exports, "LATEST");
  if (!existsSync(latest)) throw new Stop("failed", "the exporter wrote no generation (every video is still pending)");
  const generation = readFileSync(latest, "utf8").trim();
  if (!KINDS.mt.tag.test(generation)) throw new Stop("refused", `the generation ${short(generation)} is not named mt-YYYY-MM-DD-<commit>`);
  const from = join(ctx.exports, generation);
  const { errors, manifest } = verifyGeneration(from);
  if (errors.length) throw new Stop("refused", `generation ${generation} does not match its manifest: ${short(errors[0])}`);

  // What changed since the newest release.
  const diff = { added: 0, changed: 0, removed: 0 };
  let old = null;
  if (look.newest) {
    ctx.github.download(look.newest, TRANSCRIPTS_FILE, join(ctx.work, "mt-newest"), `download ${look.newest}`);
    const un = join(ctx.work, "mt-newest-files");
    mkdirSync(un);
    const t = run("tar", ["--exclude=._*", "-xzf", join(ctx.work, "mt-newest", TRANSCRIPTS_FILE), "-C", un]);
    old = join(un, look.newest);
    const check = t.code === 0 ? verifyGeneration(old) : { errors: ["it could not be unpacked"] };
    if (check.errors.length) throw new Stop("refused", `the newest release, ${look.newest}, cannot be compared with: ${short(check.errors[0])}`);
    const before = new Map(check.manifest.files.map((f) => [f.name, f]));
    for (const f of manifest.files) {
      const b = before.get(f.name);
      if (!b) diff.added++;
      else if (b.sha256 !== f.sha256 && !sameRecord(join(old, f.name), join(from, f.name))) diff.changed++;
      before.delete(f.name);
    }
    diff.removed = before.size;
    if (!diff.added && !diff.changed && !diff.removed) return null;
    if (!ctx.allowShrink && isMassRetract(diff.removed, check.manifest.files.length, manifest.files.length)) {
      throw new Stop("refused", `it would remove ${diff.removed} of the ${check.manifest.files.length} recordings in ${look.newest}`);
    }
  }

  // Pack a copy: the name may be taken, and only what the manifest lists goes in.
  const tag = releaseName(generation, manifest.retracted, look.taken);
  const names = [...manifest.files.map((f) => f.name), "manifest.json"];
  mkdirSync(join(ctx.work, tag));
  for (const n of names.slice(0, -1)) copyFileSync(join(from, n), join(ctx.work, tag, n));
  const retracted = manifest.retracted?.map((r) => (r.generation === generation ? { ...r, generation: tag } : r));
  writeFileSync(join(ctx.work, tag, "manifest.json"), `${JSON.stringify({ ...manifest, generation: tag, ...(ctx.allowShrink ? { allow_mass_retract: true } : {}), ...(retracted ? { retracted } : {}) }, null, 2)}\n`);
  for (const n of names) {
    const what = privateIn(readFileSync(join(ctx.work, tag, n), "utf8"));
    if (what) throw new Stop("refused", `${n} holds ${what}`);
  }
  const dir = join(ctx.work, "mt-release");
  mkdirSync(dir);
  pack(ctx.work, tag, names, join(dir, TRANSCRIPTS_FILE));
  sumFile(dir, TRANSCRIPTS_FILE);

  // The corpus build's own steps, on a scratch database.
  const db = scratchDb(ctx, "mt.db");
  const load = (d) => run("bash", [join(ROOT, "scripts/pull-machine-transcripts.sh"), "--db", db.path, "--from-dir", d]);
  const chars = () => db.ask("SELECT COALESCE(SUM(chars), 0) AS n FROM machine_transcripts").n;
  let had = 0;
  if (old) {
    const r = load(join(ctx.work, "mt-newest"));
    if (r.code !== 0 && r.code !== 1) throw new Stop("refused", `the newest release, ${look.newest}, does not import into a scratch database: ${short(r.err)}`);
    had = chars();
  }
  const r = load(dir);
  if (r.code !== 0) throw new Stop("refused", `the packed file does not import into a scratch database (exit ${r.code}): ${importReason(r.err)}`);
  const got = db.ask("SELECT (SELECT COUNT(*) FROM machine_transcripts) AS files, (SELECT COUNT(*) FROM machine_transcript_segments) AS segments, (SELECT COUNT(*) FROM machine_transcript_fts) AS indexed");
  if (got.files !== manifest.counts.files || got.segments !== manifest.counts.segments || got.indexed !== got.segments) {
    throw new Stop("refused", `the scratch database holds ${got.files} recordings and ${got.segments} segments, not the manifest's ${manifest.counts.files} and ${manifest.counts.segments}`);
  }
  if (!ctx.allowShrink && (had - chars()) * 100 > had * SHRINK_PERCENT) throw new Stop("refused", `it holds ${num(chars())} characters of text, ${look.newest} holds ${num(had)}`);
  const v = db.ask("SELECT SUM(source_id LIKE 'yt:%') AS senate, SUM(source_id LIKE 'granicus:%') AS assembly, SUM(duration_s) / 3600 AS hours FROM video_recordings");
  const [, day, commit, again = ""] = KINDS.mt.tag.exec(tag);
  const since = `${num(diff.added)} added, ${num(diff.changed)} changed, ${num(diff.removed)} removed`;
  return {
    tag, dir, title: `Machine transcripts ${day} (${commit}${again})`, summary: `${count(got.files, "recording")} (${look.newest ? since : "the first release"})`,
    notes: `Machine-made transcripts of ${num(got.files)} New York State legislative videos, for the corpus build (#192).${look.newest ? ` Replaces \`${look.newest}\`.` : ""}

${look.newest ? `- Recordings since then: ${since}.\n` : ""}- ${num(v.senate)} recordings are from the Senate's YouTube channel and ${num(v.assembly)} from the Assembly's video library, about ${num(Math.round(v.hours))} hours in all.
- Made by speech recognition. They contain mistakes, and speaker names are guesses. They are not the official record.
- \`${TRANSCRIPTS_FILE}\` holds one folder with a file per recording and a \`manifest.json\`. Check it with \`${TRANSCRIPTS_FILE}.sha256\`.

This is a data release, not a new version of the server. How it is used: \`docs/machine-transcripts-transport.md\`.
`,
  };
}

const REMOTE = /^([A-Za-z0-9][\w.@-]*):(\/[\w./ -]+)$/;
/**
 * The small files of each clip from `year` on, as a tar. Any trouble is a non-zero exit: find reports a
 * folder it cannot read, where a shell pattern would only match nothing. Files only: a folder in the tar
 * would bring its permissions along, and one that cannot be written could not be cleaned up here.
 */
const PACK_CLIPS = (root, year) => `set -o pipefail; cd '${root}' || exit 9; y=$(find sessions hearings events -mindepth 1 -maxdepth 1 -type d -name '[0-9][0-9][0-9][0-9]') || exit 8; d=(); for f in $y; do if [ "\${f#*/}" -ge ${year} ]; then d+=("$f"); fi; done; [ "\${#d[@]}" -gt 0 ] || exit 7; find "\${d[@]}" -name @eaDir -prune -o -type f '(' -name media.json -o -name captions.vtt -o -name index.json ')' -print0 | tar --null -T - -cf -`;

/** The archive root to read: the folder itself, or this run's own fresh copy of one on another machine. */
function archiveRoot(ctx) {
  const [, host, root] = REMOTE.exec(ctx.archive) ?? [];
  if (!host) return ctx.archive;
  let r;
  for (let n = 1; n <= 3; n++) { // the archive job may be writing a file just then
    const to = join(ctx.work, `archive-${n}`);
    for (const kind of ["sessions", "hearings", "events"]) mkdirSync(join(to, kind), { recursive: true });
    const pull = 'set -o pipefail; ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 "$1" "$2" | tar -xf - -C "$3"';
    r = run("bash", ["-c", pull, "pull", host, `bash -c ${quote(PACK_CLIPS(root, ctx.fromYear))}`, to], { minutes: 15 });
    if (r.code === 0) return to;
  }
  throw new Stop("failed", `the archive's captions could not be copied (exit ${r.code}): ${short(r.err)}`);
}
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

function captions(ctx, look) {
  if (!ctx.archive) throw new Stop("failed", "no archive: give --archive (or --only=mt)");
  const archive = archiveRoot(ctx);
  const tag = freeName(`cap-${nyStamp(new Date()).slice(0, 10)}-${ctx.commit.slice(0, 7)}`, look.taken);
  const dir = join(ctx.work, "cap-release");
  const x = run(process.execPath, [join(ROOT, "scripts/export-assembly-captions.js"), `--archive=${archive}`, `--out=${dir}`, `--generation=${tag}`, `--from-year=${ctx.fromYear}`, ...(ctx.allowShrink ? ["--allow-mass-retract"] : [])], { minutes: 60 });
  if (x.code !== 0) throw new Stop("failed", `the captions export failed (exit ${x.code}): ${short(x.err)}`);
  ctx.say(x.out.trimEnd());
  const bytes = readFileSync(join(dir, CAPTIONS_FILE));
  const { header, clips } = decodeCaptions(bytes);

  const newestDir = join(ctx.work, "cap-newest");
  if (look.newest) {
    ctx.github.download(look.newest, CAPTIONS_FILE, newestDir, `download ${look.newest}`);
    let old;
    try {
      old = decodeCaptions(readFileSync(join(newestDir, CAPTIONS_FILE)));
    } catch (err) {
      throw new Stop("refused", `the newest release, ${look.newest}, cannot be compared with: ${short(err.message)}`);
    }
    if (old.header.content_sha256 === header.content_sha256) return null;
    const now = new Set(clips.map((c) => c.source_id));
    const removed = old.clips.filter((c) => !now.has(c.source_id)).length;
    if (!ctx.allowShrink && isMassRetract(removed, old.clips.length, clips.length)) throw new Stop("refused", `it would remove ${removed} of the ${old.clips.length} videos in ${look.newest}`);
    const before = new Map(old.clips.map((c) => [c.source_id, JSON.stringify(c)]));
    const changed = clips.filter((c) => before.has(c.source_id) && before.get(c.source_id) !== JSON.stringify(c)).length;
    ctx.summary = `${num(clips.length - old.clips.length + removed)} added, ${num(changed)} changed, ${num(removed)} removed`;
  }
  const what = privateIn(gunzipSync(bytes).toString("utf8"));
  if (what) throw new Stop("refused", `${CAPTIONS_FILE} holds ${what}`);

  const db = scratchDb(ctx, "cap.db");
  const load = (d) => run(process.execPath, [join(ROOT, "scripts/import-assembly-captions.js"), `--db=${db.path}`, `--dir=${d}`]);
  // The importer refuses a file that loses many videos, passages or index points against this one.
  if (look.newest && load(newestDir).code !== 0) throw new Stop("refused", `the newest release, ${look.newest}, does not import into a scratch database`);
  const r = load(dir);
  if (r.code !== 0) throw new Stop("refused", `the packed file does not import into a scratch database (exit ${r.code}): ${importReason(r.err)}`);
  const got = db.ask("SELECT (SELECT COUNT(*) FROM assembly_clips) AS clips, (SELECT COUNT(*) FROM assembly_caption_segments) AS segments, (SELECT COUNT(*) FROM assembly_index_points) AS points, (SELECT COUNT(*) FROM assembly_caption_fts) AS indexed");
  for (const k of ["clips", "segments", "points"]) if (got[k] !== header.counts[k]) throw new Stop("refused", `the scratch database holds ${got[k]} ${k}, not the file's ${header.counts[k]}`);
  if (got.indexed !== got.segments) throw new Stop("refused", "the scratch database's text index does not hold every passage");
  const month = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const [, day, , again = ""] = KINDS.cap.tag.exec(tag);
  return {
    tag, dir, title: `Assembly video captions ${day}${again && ` (${again.slice(1)})`}`, summary: `${count(got.clips, "video")} (${ctx.summary ?? "the first release"})`,
    notes: `The New York State Assembly's own video captions and video index for ${num(got.clips)} Assembly videos from ${month(clips[0].event_date)} to ${month(clips.at(-1).event_date)}, collected by BetaNYC from the Assembly's video host. Captions are typed live and are not an official transcript. How it is made: docs/assembly-captions.md`,
  };
}

/** The importers print a heading, then the reason: the reason is the useful line. */
const importReason = (err) => short(err.split("\n").filter((l) => l.trim() && !/refused, nothing written:$/.test(l)).join("\n"));
const sumFile = (dir, file) => writeFileSync(join(dir, `${file}.sha256`), `${sha256(readFileSync(join(dir, file)))}  ${file}\n`);

// ─── The release ──────────────────────────────────────────────────────────────

function publish(ctx, kind, look, rel) {
  const { github } = ctx;
  const { file } = KINDS[kind];
  if (look.drafts.length >= MAX_DRAFTS) throw new Stop("refused", `${look.drafts.length} unfinished drafts are on GitHub (${look.drafts.join(", ")}); find out why they stopped, delete them, then run again`);
  github.call(["api", `repos/${github.repo}/commits/${ctx.commit}`, "--jq", ".sha"], `find commit ${ctx.commit.slice(0, 7)} on GitHub`);
  // Another machine may have published while this ran.
  const now = github.look(kind);
  if (now.newest !== look.newest || now.taken.has(rel.tag)) throw new Stop("github", "the releases on GitHub changed while this ran; the next run starts from the new ones");

  const notes = join(ctx.work, `${kind}-notes.md`);
  writeFileSync(notes, rel.notes);
  const at = ["--repo", github.repo];
  let step = "create the draft";
  try {
    // Without files: gh deletes a draft it made itself when an upload fails, and nothing here deletes a release.
    github.call(["release", "create", rel.tag, ...at, "--target", ctx.commit, "--draft", "--title", rel.title, "--notes-file", notes], step, { tries: 1 });
    step = "upload the files";
    github.call(["release", "upload", rel.tag, join(rel.dir, file), join(rel.dir, `${file}.sha256`), ...at], step, { tries: 1 });
    step = "read the draft back";
    const back = join(ctx.work, `${kind}-back`);
    github.download(rel.tag, file, back, step);
    for (const f of [file, `${file}.sha256`]) {
      if (sha256(readFileSync(join(back, f))) !== sha256(readFileSync(join(rel.dir, f)))) throw new Stop("github", `${f} came back from GitHub different from what was sent`);
    }
  } catch (err) {
    throw new Stop("github", `${err.message}. Nothing new is public; an unfinished draft ${rel.tag} may be on GitHub, for a person to delete`);
  }
  let failed = null;
  try {
    github.call(["release", "edit", rel.tag, ...at, "--draft=false", "--latest=false"], "publish the draft", { tries: 1 });
  } catch (err) {
    failed = err; // the answer can be lost after the release went public, so look
  }
  let state;
  try {
    state = github.call(["release", "view", rel.tag, ...at, "--json", "isDraft", "--jq", ".isDraft"], "look at the new release").trim();
  } catch {
    throw new Stop("refused", `it is not known whether ${rel.tag} is public: GitHub stopped answering. Look at the Releases page`);
  }
  if (state !== "false") throw new Stop("github", `${failed?.message ?? "the draft did not become public"}. ${rel.tag} is still a draft, for a person to delete`);
}

// ─── The run ──────────────────────────────────────────────────────────────────

const HELP = () => readFileSync(fileURLToPath(import.meta.url), "utf8").split("*/")[0].split("\n").slice(2).map((l) => l.replace(/^ \* ?/, "")).join("\n");

export async function main(args) {
  const known = /^--(publish|dry-run|help|(state|exports|archive|only|allow-shrink|from-year|repo|commit)=.+)$/;
  const usage = (msg) => { console.error(`publish-media-data: ${msg}`); return 2; };
  const bad = args.find((a) => !known.test(a));
  if (bad) return usage(`unknown option '${bad}' (try --help)`);
  if (args.includes("--help")) { console.log(HELP()); return 0; }
  const flag = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const live = args.includes("--publish");
  if (live && args.includes("--dry-run")) return usage("give --publish or --dry-run, not both");
  const [state, only, shrink] = [flag("state"), flag("only"), flag("allow-shrink")];
  const repo = flag("repo") ?? "BetaNYC/nys-openlegislation-mcp";
  const fromYear = Number(flag("from-year") ?? 2025);
  if (!state) return usage("--state is required (a folder of this script's own, on a local disk)");
  for (const k of [only, shrink]) if (k !== undefined && !KINDS[k]) return usage("--only and --allow-shrink take mt or cap");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return usage("--repo must be OWNER/NAME");
  if (!Number.isInteger(fromYear)) return usage("--from-year is not a year");

  let commit = flag("commit");
  if (!commit) {
    commit = run("git", ["-C", ROOT, "rev-parse", "HEAD"]).out.trim();
    // A release is named for the commit that made it, so the scripts must be that commit.
    if (live && run("git", ["-C", ROOT, "status", "--porcelain", "--untracked-files=no"]).out.trim()) return usage("files in this clone were changed after its last commit; publish from a clean clone");
  }
  if (!/^[0-9a-f]{40}$/.test(commit)) return usage("the commit of these scripts is not known: run from a git clone, or give --commit=<40 hex>");
  for (const c of ["gh", "tar", "python3", "bash"]) if (run(c, ["--version"]).missing) return usage(`${c} is not on the PATH`);
  let Database;
  try {
    ({ default: Database } = await import("better-sqlite3"));
  } catch {
    return usage("better-sqlite3 is not installed (npm install)");
  }

  mkdirSync(state, { recursive: true });
  const log = (line) => {
    const text = `${nyStamp(new Date())} ${live ? "publish" : "dry run"}: ${line}`;
    console.log(text);
    appendFileSync(join(state, "publish.log"), `${text}\n`);
  };
  // The lock: an open transaction. The system lets go of it when the process ends, however it ends.
  const lock = new Database(join(state, "publish.lock"), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
  } catch (err) {
    lock.close();
    if (!String(err.code).startsWith("SQLITE_BUSY")) throw err;
    log("another run holds the lock; this one stopped");
    return 10;
  }

  // A dry run keeps its own record, so it can never make a missed night look like a good one.
  const statusFile = join(state, live ? "status.json" : "last-dry-run.json");
  let status = { kinds: {} };
  try {
    const s = JSON.parse(readFileSync(statusFile, "utf8"));
    if (s && typeof s.kinds === "object" && s.kinds) status = s;
  } catch {
    // the first run, or a damaged record: the kinds start with no last good night
  }
  const save = () => {
    writeFileSync(`${statusFile}.tmp`, `${JSON.stringify(status, null, 2)}\n`);
    renameSync(`${statusFile}.tmp`, statusFile);
  };
  status = { format: 1, ...status, started: nyStamp(new Date()), kinds: { ...status.kinds } };
  save();

  const github = new GitHub(repo);
  let exit = 0;
  const rank = [0, 6, 1, 3];
  for (const kind of only ? [only] : Object.keys(KINDS)) {
    const work = mkdtempSync(join(tmpdir(), `publish-media-${kind}-`));
    const ctx = {
      work, commit, fromYear, github, Database, allowShrink: shrink === kind, archive: flag("archive"), notes: [], say: (t) => t && console.log(t),
      exports: flag("exports") ?? (process.env.SENATE_DIARIZE_HOME ? join(process.env.SENATE_DIARIZE_HOME, "machine-transcripts") : null),
    };
    let result, note, tag = null;
    try {
      const look = github.look(kind);
      if (!look.newest && !ctx.allowShrink) throw new Stop("refused", `no published ${kind}-* release to compare with; if this is the first one, a person runs it with --allow-shrink=${kind}`);
      if (look.drafts.length) ctx.notes.push(`${count(look.drafts.length, "unfinished draft")} on GitHub to delete: ${look.drafts.join(", ")}`);
      const rel = kind === "mt" ? transcripts(ctx, look) : captions(ctx, look);
      if (!rel) [result, tag, note] = ["unchanged", look.newest, `nothing new since ${look.newest}`];
      else {
        const what = privateIn(`${rel.title}\n${rel.notes}`);
        if (what) throw new Stop("refused", `the release notes hold ${what}`);
        if (live) publish(ctx, kind, look, rel);
        else ctx.say(`--- ${rel.title}\n${rel.notes}\n---`);
        [result, tag, note] = [live ? "published" : "would publish", rel.tag, `${rel.tag}, ${rel.summary}`];
      }
    } catch (err) {
      result = err instanceof Stop ? err.result : "failed";
      note = err instanceof Stop ? err.message : `unexpected: ${short(err.message)}`;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    note = [note, ...ctx.notes].join("; ");
    const good = EXIT[result] === 0;
    const at = nyStamp(new Date());
    status.kinds[kind] = { ...status.kinds[kind], result, at, note, ...(good ? { last_ok: at, tag } : {}) };
    save();
    log(`${KINDS[kind].what} ${result}: ${note}`);
    if (rank.indexOf(EXIT[result]) > rank.indexOf(exit)) exit = EXIT[result];
  }
  status.finished = nyStamp(new Date());
  status.exit = exit;
  save();
  lock.close();
  return exit;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(`publish-media-data: ${err.message}`);
    process.exit(2);
  });
}
