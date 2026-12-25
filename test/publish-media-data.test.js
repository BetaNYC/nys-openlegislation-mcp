// The nightly publisher (#192), scripts/publish-media-data.js, end to end: the real exporters on a
// tiny pipeline folder and a tiny Assembly archive, the real importers, and a stand-in `gh` on the
// PATH whose "GitHub" is a folder. No network, and nothing real is ever published.

import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { decodeCaptions } from "../scripts/lib/assembly-captions.js";
import { nyStamp } from "../scripts/lib/ny-time.js";
import { freeName, privateIn, releaseName, tarProblem } from "../scripts/publish-media-data.js";

const ROOT = join(import.meta.dirname, "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "89abcdef0123456789abcdef0123456789abcdef";
const tmp = mkdtempSync(join(tmpdir(), "nys-publish-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable";
const json = (p) => JSON.parse(readFileSync(p, "utf8"));
const put = (p, v) => writeFileSync(p, typeof v === "string" ? v : JSON.stringify(v));

// ─── A pretend GitHub ─────────────────────────────────────────────────────────

const GH = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const hub = process.env.FAKE_HUB, fail = process.env.FAKE_FAIL ?? "";
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("gh version 0.0.0 (fake)"); process.exit(0); }
fs.appendFileSync(path.join(hub, "calls.txt"), a.join(" ").replace(/\\n/g, " ") + "\\n");
const die = (m) => { console.error(m); process.exit(1); };
const file = path.join(hub, "releases.json");
const all = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(all, null, 1));
const opt = (n) => a[a.indexOf(n) + 1];
if (fail === "network") die("error connecting to api.github.com");
const [cmd, sub, tag] = a;
if (cmd === "api") {
  const p = a.find((x) => x.startsWith("repos/"));
  if (p.includes("/releases?")) { if (!a.includes("--paginate")) die("one page only"); all.forEach((r) => console.log(JSON.stringify({ tag_name: r.tag_name, draft: r.draft, prerelease: false, published_at: r.published_at }))); }
  else if (p.includes("/matching-refs/tags/")) all.filter((r) => !r.draft && r.tag_name.startsWith(p.split("/tags/")[1])).forEach((r) => console.log("refs/tags/" + r.tag_name));
  else if (p.includes("/commits/")) {
    if (fail === "moved") { all.push({ ...all[0], tag_name: "mt-2099-01-01-fffffff", published_at: "2099-01-01T00:00:00Z" }); save(); }
    console.log(p.split("/commits/")[1]);
  } else die("HTTP 404");
  process.exit(0);
}
if (cmd !== "release") die("unknown command");
const r = all.find((x) => x.tag_name === tag);
const dir = path.join(hub, "files", String(tag));
if (sub === "create") {
  if (r) die("a release with the same tag name already exists: " + tag);
  if (!a.includes("--draft")) die("not a draft");
  all.push({ tag_name: tag, draft: true, published_at: null, target: opt("--target"), title: opt("--title"), notes: fs.readFileSync(opt("--notes-file"), "utf8") });
  fs.mkdirSync(dir, { recursive: true });
  save();
} else if (!r) die("release not found");
else if (sub === "upload") {
  if (!r.draft) die("not a draft");
  const files = a.slice(3, a.indexOf("--repo"));
  if (fail === "upload:" + tag.split("-")[0]) { fs.copyFileSync(files[0], path.join(dir, path.basename(files[0]))); die("HTTP 502: Bad Gateway (https://uploads.github.com/x)"); }
  files.forEach((f) => fs.copyFileSync(f, path.join(dir, path.basename(f))));
} else if (sub === "download") {
  for (const f of fs.readdirSync(dir)) fs.copyFileSync(path.join(dir, f), path.join(opt("--dir"), f));
  if (fail === "garble" && r.draft) for (const f of fs.readdirSync(opt("--dir"))) fs.writeFileSync(path.join(opt("--dir"), f), "0".repeat(64));
} else if (sub === "edit") {
  if (fail === "edit") die("HTTP 500");
  r.draft = false; r.published_at = new Date().toISOString(); save();
  if (fail === "lost") die("unexpected EOF");
} else if (sub === "view") console.log(String(r.draft));
else die("never: " + sub);
`;

// ─── A tiny machine ───────────────────────────────────────────────────────────

const NAMES = ["Aging", "Banks", "Cities", "Codes", "Energy", "Health", "Housing", "Labor"];
const vid = (i) => `pubVid${String(i).padStart(5, "0")}`;
function video(w, i, text = `Good morning from the committee on ${NAMES[i]}.`) {
  const id = vid(i);
  const out = join(w.home, "out");
  const title = `Senate Standing Committee on ${NAMES[i]} 03/05/2025`;
  put(join(w.audio, "2025", `${id}.info.json`), { id, title, duration: 600, timestamp: Date.parse("2025-03-05T23:00:00Z") / 1000 });
  put(join(out, `${id}.asr.json`), { id, model: "test engine", words: [{ s: 0, e: 5, w: "x" }] });
  put(join(out, `${id}.named.thr0.6.json`), { turns: [{ s: 0, e: 5, text, voice: 0 }] });
  put(join(out, `${id}.meta.json`), { id, title, hours: 0.17, date_source: "title", chamber: "senate", kind: "committee", source_id: `yt:${id}`, event_date: "2025-03-05", session_year: 2025 });
  put(join(out, `${id}.manifest.json`), { id, files: [] });
  put(join(out, "done", id), "");
}
const unfile = (w, i) => renameSync(join(w.home, "out", `${vid(i)}.meta.json`), join(w.dir, `${vid(i)}.gone`));
function clip(w, n, cues = 12) {
  const dir = join(w.archive, "sessions", "2025", `2025-03-${10 + n}-x-c${9000 + n}`);
  mkdirSync(dir, { recursive: true });
  put(join(dir, "media.json"), { view_id: "6", clip_id: String(9000 + n), name: `3-${10 + n}-25 Session`, date: `2025-03-${10 + n}`, captions: "yes", files: { mp3: { seconds: 600 } } });
  const at = (s) => `00:${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}.000`;
  put(join(dir, "captions.vtt"), `WEBVTT\n\n${Array.from({ length: cues }, (_, k) => `${at(k * 40)} --> ${at(k * 40 + 4)}\n>> ASSEMBLY NUMBER ${100 + n * 20 + k} WAS LAID ASIDE.\n`).join("\n")}`);
  put(join(dir, "index.json"), [{ time: 0, id: `${n}1`, title: `A00${100 + n * 20}` }]);
}

function world(name) {
  const dir = join(tmp, name);
  return { dir, home: join(dir, "home"), audio: join(dir, "audio"), archive: join(dir, "archive"), hub: join(dir, "hub"), state: join(dir, "state"), bin: join(dir, "bin") };
}
/** A copy of the machine and GitHub after the first two releases. */
function copyOf(name) {
  const w = world(name);
  cpSync(world("first").dir, w.dir, { recursive: true, preserveTimestamps: true });
  put(join(w.hub, "calls.txt"), "");
  return w;
}

function run(w, args = ["--publish"], { fail = "", commit = COMMIT, env = {} } = {}) {
  return new Promise((ok) => {
    execFile(process.execPath, [join(ROOT, "scripts/publish-media-data.js"), `--state=${w.state}`, ...(args.some((a) => a.startsWith("--archive=")) ? [] : [`--archive=${w.archive}`]), `--commit=${commit}`, ...args], {
      env: { ...process.env, PATH: `${w.bin}:${process.env.PATH}`, FAKE_HUB: w.hub, FAKE_FAIL: fail, PUBLISH_MEDIA_RETRY_MS: "0", SENATE_DIARIZE_HOME: w.home, SENATE_AUDIO_ROOT: w.audio, ASSEMBLY: "", PYTHONDONTWRITEBYTECODE: "1", ...env },
    }, (err, stdout, stderr) => ok({ code: err ? err.code : 0, text: stdout + stderr }));
  });
}
const hub = (w) => json(join(w.hub, "releases.json"));
const release = (w, tag) => hub(w).find((r) => r.tag_name === tag);
const publicTags = (w) => hub(w).filter((r) => !r.draft).map((r) => r.tag_name);
const calls = (w) => readFileSync(join(w.hub, "calls.txt"), "utf8").trim().split("\n");
const status = (w, f = "status.json") => json(join(w.state, f));
const today = nyStamp(new Date()).slice(0, 10); // the run asks for the date again: do not run this at midnight
const [MT, CAP] = [`mt-${today}-0123456`, `cap-${today}-0123456`];
const FILE = { mt: "machine-transcripts.tar.gz", cap: "assembly-captions.ndjson.gz" };

before(async () => {
  if (skip) return;
  const w = world("first");
  for (const d of [join(w.home, "out", "done"), join(w.audio, "2025"), w.hub, w.bin, ...["sessions", "hearings", "events"].map((k) => join(w.archive, k, "2025"))]) mkdirSync(d, { recursive: true });
  put(join(w.home, ".pipeline-folder"), "pipeline\n");
  put(join(w.audio, ".pipeline-folder"), "audio\n");
  put(join(w.hub, "releases.json"), []);
  put(join(w.bin, "gh"), GH);
  chmodSync(join(w.bin, "gh"), 0o755);
  NAMES.slice(0, 7).forEach((_, i) => video(w, i));
  for (let n = 0; n < 7; n++) clip(w, n);
  // Nothing published yet: that needs a person's word, one kind at a time.
  const no = await run(w);
  assert.equal(no.code, 3, no.text);
  assert.match(no.text, /no published mt-\* release to compare with/);
  for (const k of ["mt", "cap"]) {
    const r = await run(w, ["--publish", `--only=${k}`, `--allow-shrink=${k}`]);
    assert.equal(r.code, 0, r.text);
  }
  assert.deepEqual(publicTags(w), [MT, CAP]);
});

describe("publish-media-data", { concurrency: 3, skip }, () => {
  test("the releases look like the first ones made by hand: names, titles, notes, files", () => {
    const w = world("first");
    const [mt, cap] = [release(w, MT), release(w, CAP)];
    assert.equal(mt.title, `Machine transcripts ${today} (0123456)`);
    assert.equal(cap.title, `Assembly video captions ${today}`);
    assert.equal(mt.target, COMMIT);
    assert.match(mt.notes, /^Machine-made transcripts of 7 New York State legislative videos, for the corpus build \(#192\)\.\n\n- 7 recordings are from the Senate's YouTube channel and 0 from the Assembly's video library, about 1 hours in all\.\n- Made by speech recognition\./);
    assert.match(cap.notes, /video index for 7 Assembly videos from March 2025 to March 2025, collected by BetaNYC/);
    for (const [k, tag] of [["mt", MT], ["cap", CAP]]) {
      const dir = join(w.hub, "files", tag);
      assert.deepEqual(readdirSync(dir).sort(), [FILE[k], `${FILE[k]}.sha256`]);
      assert.equal(readFileSync(join(dir, `${FILE[k]}.sha256`), "utf8"), `${createHash("sha256").update(readFileSync(join(dir, FILE[k]))).digest("hex")}  ${FILE[k]}\n`);
    }
  });

  test("a dry run is the default: every check, no write to GitHub, and it never counts as a good night", async () => {
    const w = copyOf("dry");
    video(w, 7);
    clip(w, 7);
    const r = await run(w, []);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, new RegExp(`dry run: machine transcripts would publish: ${MT}-2, 8 recordings \\(1 added, 0 changed, 0 removed\\)`));
    assert.match(r.text, new RegExp(`dry run: Assembly captions would publish: ${CAP}-2, 8 videos \\(1 added, 0 changed, 0 removed\\)`));
    assert.match(r.text, new RegExp(`Replaces \`${MT}\``));
    assert.ok(calls(w).every((c) => /^(api|release download)/.test(c)), calls(w).join("\n"));
    assert.equal(status(w, "last-dry-run.json").kinds.mt.result, "would publish");
    assert.deepEqual(status(w), status(world("first")), "the publisher's own record is untouched");
  });

  test("nothing new: nothing is published, by the same commit or another", async () => {
    const w = copyOf("same");
    const r = await run(w, ["--publish"], { commit: OTHER });
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /machine transcripts unchanged: nothing new since/);
    assert.match(r.text, /Assembly captions unchanged: nothing new since/);
    assert.equal(hub(w).length, 2);
    assert.deepEqual([status(w).kinds.mt.tag, status(w).kinds.cap.tag], [MT, CAP]);
  });

  test("an archive on another machine: a fresh copy over ssh, and any trouble publishes nothing", async () => {
    const w = copyOf("remote");
    clip(w, 7);
    const odd = join(w.archive, "sessions", "2025");
    mkdirSync(join(odd, "@eaDir", "x"), { recursive: true }); // what a NAS adds beside its files
    put(join(odd, "2025-03-10-x-c9000", "video.mp4"), "big");
    mkdirSync(join(w.archive, "hearings", "2019", "2019-01-01-old-c1"), { recursive: true });
    // ssh, pretend: the last argument runs here, as sshd would hand it to a shell.
    put(join(w.bin, "ssh"), `#!/bin/bash
echo "\${@: -2:1}" >> "$FAKE_HUB/ssh.txt"
case "$FAKE_SSH" in down) echo "ssh: connect to host nas port 22: Operation timed out" >&2; exit 255;;
half) bash -c "\${@: -1}" | head -c 9000; exit 255;; esac
exec sh -c "\${@: -1}"
`);
    chmodSync(join(w.bin, "ssh"), 0o755);
    const args = ["--publish", "--only=cap", `--archive=nas:${w.archive}`];
    for (const FAKE_SSH of ["down", "half"]) {
      const r = await run(w, args, { env: { FAKE_SSH } });
      assert.equal(r.code, 1, r.text);
      assert.match(r.text, /Assembly captions failed: the archive's captions could not be copied \(exit \d+\)/);
      assert.ok(!r.text.includes(w.archive), "no folder names in the log");
    }
    renameSync(join(w.archive, "events"), join(w.dir, "events-gone")); // the wrong folder, or half a disk
    assert.equal((await run(w, args)).code, 1);
    renameSync(join(w.dir, "events-gone"), join(w.archive, "events"));
    assert.equal((await run(w, [...args.slice(0, 2), `--archive=nas:${w.dir}/not-there`])).code, 1);
    if (process.getuid?.() !== 0) { // root reads everything
      for (const locked of ["events", join("sessions", "2025"), join("sessions", "2025", "2025-03-10-x-c9000")]) {
        chmodSync(join(w.archive, locked), 0o000);
        const no = await run(w, args);
        chmodSync(join(w.archive, locked), 0o755);
        assert.equal(no.code, 1, `${locked}: ${no.text}`);
      }
      chmodSync(join(w.archive, "sessions", "2025", "2025-03-11-x-c9001"), 0o555); // read-only: copied, and cleaned up after
    }
    assert.deepEqual(publicTags(w), [MT, CAP], "nothing new is public");
    const temp = join(w.dir, "temp");
    mkdirSync(temp);
    const r = await run(w, args, { env: { TMPDIR: temp } });
    chmodSync(join(w.archive, "sessions", "2025", "2025-03-11-x-c9001"), 0o755);
    assert.deepEqual(readdirSync(temp).filter((f) => f.startsWith("publish-media-")), []);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, new RegExp(`Assembly captions published: ${CAP}-2, 8 videos \\(1 added, 0 changed, 0 removed\\)`));
    assert.ok(readFileSync(join(w.hub, "ssh.txt"), "utf8").trim().split("\n").every((h) => h === "nas"));
  });

  test("new content the same day gets the next free name; draft, upload, read back, then publish", async () => {
    const w = copyOf("again");
    video(w, 0, "Good morning. The words changed.");
    clip(w, 0, 13);
    unfile(w, 6);
    const r = await run(w);
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(publicTags(w), [MT, CAP, `${MT}-2`, `${CAP}-2`]);
    assert.match(release(w, `${MT}-2`).title, /\(0123456-2\)$/);
    assert.match(release(w, `${CAP}-2`).title, new RegExp(`${today} \\(2\\)$`));
    assert.match(release(w, `${MT}-2`).notes, new RegExp(`Replaces \`${MT}\`\\.\n\n- Recordings since then: 0 added, 1 changed, 1 removed\\.`));
    assert.equal(decodeCaptions(readFileSync(join(w.hub, "files", `${CAP}-2`, FILE.cap))).header.generation, `${CAP}-2`);
    const steps = calls(w).filter((c) => c.includes(`${MT}-2`)).map((c) => c.split(" ").slice(0, 2).join(" "));
    assert.deepEqual(steps, ["release create", "release upload", "release download", "release edit", "release view"]);
    assert.ok(calls(w).every((c) => !/delete/.test(c) && !(/upload/.test(c) && /clobber/.test(c))));
  });

  test("a name taken on GitHub: the generation is packed under the next one, its own drops too", async () => {
    const w = copyOf("taken");
    rmSync(join(w.home, "machine-transcripts"), { recursive: true }); // a new exports folder names it MT again
    unfile(w, 6);
    video(w, 7);
    const r = await run(w, ["--publish", "--only=mt"]);
    assert.equal(r.code, 0, r.text);
    assert.equal(readFileSync(join(w.home, "machine-transcripts", "LATEST"), "utf8").trim(), MT);
    const files = join(w.dir, "un");
    mkdirSync(files);
    await new Promise((ok) => execFile("tar", ["-xzf", join(w.hub, "files", `${MT}-2`, FILE.mt), "-C", files], ok));
    assert.equal(json(join(files, `${MT}-2`, "manifest.json")).generation, `${MT}-2`);
  });

  test("an upload that fails halfway: nothing public, a draft left, the other kind goes on, the next run works", async () => {
    const w = copyOf("halfway");
    video(w, 7);
    clip(w, 7);
    const last = status(w).kinds.mt.last_ok;
    const r = await run(w, ["--publish"], { fail: "upload:mt" });
    assert.equal(r.code, 6, r.text);
    assert.match(r.text, new RegExp(`machine transcripts github: could not upload the files: HTTP 502.*an unfinished draft ${MT}-2 may be on GitHub`));
    assert.deepEqual(publicTags(w), [MT, CAP, `${CAP}-2`]);
    assert.equal(release(w, `${MT}-2`).draft, true);
    assert.equal(status(w).kinds.mt.last_ok, last, "a failed night is not a good one");
    assert.equal(status(w).kinds.mt.result, "github");
    const next = await run(w);
    assert.equal(next.code, 0, next.text);
    assert.ok(publicTags(w).includes(`${MT}-3`));
    assert.match(next.text, new RegExp(`1 unfinished draft on GitHub to delete: ${MT}-2`));
    assert.equal(release(w, `${MT}-2`).draft, true, "a person deletes it");
  });

  test("the network is down: exit 6, nothing exported or lost", async () => {
    const w = copyOf("down");
    video(w, 7);
    const last = status(w).kinds.cap.last_ok;
    const r = await run(w, ["--publish"], { fail: "network" });
    assert.equal(r.code, 6, r.text);
    assert.match(r.text, /could not list the releases: error connecting/);
    assert.deepEqual([status(w).exit, status(w).kinds.cap.last_ok], [6, last]);
    assert.equal(hub(w).length, 2);
  });

  test("a file that comes back different is not published; a lost answer after publishing is looked up", async () => {
    const w = copyOf("garble");
    clip(w, 7);
    const r = await run(w, ["--publish", "--only=cap"], { fail: "garble" });
    assert.equal(r.code, 6, r.text);
    assert.match(r.text, /does not match its SHA-256\. Nothing new is public/);
    const failed = await run(w, ["--publish", "--only=cap"], { fail: "edit" });
    assert.equal(failed.code, 6, failed.text);
    assert.match(failed.text, /could not publish the draft: HTTP 500\. .*-3 is still a draft/);
    assert.deepEqual(publicTags(w), [MT, CAP]);
    const lost = await run(w, ["--publish", "--only=cap"], { fail: "lost" });
    assert.equal(lost.code, 0, lost.text);
    assert.ok(publicTags(w).includes(`${CAP}-4`));
  });

  test("three unfinished drafts: a person must look before a fourth", async () => {
    const w = copyOf("drafts");
    video(w, 7);
    put(join(w.hub, "releases.json"), [...hub(w), ...[2, 3, 4].map((n) => ({ tag_name: `${MT}-${n}`, draft: true, published_at: null }))]);
    const r = await run(w, ["--publish", "--only=mt"]);
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /3 unfinished drafts/);
    assert.equal(hub(w).length, 5);
  });

  test("another machine published while this ran: this run stops", async () => {
    const w = copyOf("moved");
    video(w, 7);
    const r = await run(w, ["--publish", "--only=mt"], { fail: "moved" });
    assert.equal(r.code, 6, r.text);
    assert.match(r.text, /changed while this ran/);
    assert.ok(!calls(w).some((c) => c.startsWith("release create")));
  });

  test("a big shrink is refused, even when the exporter did not see it; a person can allow one kind", async () => {
    const w = copyOf("shrink");
    rmSync(join(w.home, "machine-transcripts"), { recursive: true }); // the exporter has nothing to compare with
    for (const i of [0, 1, 2]) unfile(w, i);
    for (const n of [0, 1, 2]) renameSync(join(w.archive, "sessions", "2025", `2025-03-${10 + n}-x-c${9000 + n}`), join(w.dir, `clip${n}`));
    const r = await run(w);
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /machine transcripts refused: it would remove 3 of the 7 recordings/);
    assert.match(r.text, /Assembly captions refused: it would remove 3 of the 7 videos/);
    assert.equal(hub(w).length, 2);
    const ok = await run(w, ["--publish", "--allow-shrink=mt"]);
    assert.equal(ok.code, 3, ok.text);
    assert.deepEqual(publicTags(w), [MT, CAP, `${MT}-2`]);
  });

  test("the exporter's own refusal, and videos that lost their words, are refused too", async () => {
    const w = copyOf("thin");
    for (const i of [0, 1, 2]) unfile(w, i);
    for (let n = 0; n < 7; n++) clip(w, n, 2);
    const r = await run(w);
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /the exporter refused a big drop \(exit 4\)/);
    assert.match(r.text, /Assembly captions refused: .*would cut the caption passages/);
    assert.equal(hub(w).length, 2);
  });

  test("damaged files: a generation that does not match its manifest, and a newest release that does not match its SHA-256", async () => {
    const w = copyOf("damaged");
    appendFileSync(join(w.home, "machine-transcripts", MT, `yt_${vid(0)}.machine-transcript.json`), " ");
    appendFileSync(join(w.hub, "files", CAP, FILE.cap), "x");
    const r = await run(w);
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /machine transcripts refused: generation .* does not match its manifest/);
    assert.match(r.text, /Assembly captions github: .* does not match its SHA-256/);
    assert.equal(hub(w).length, 2);
  });

  test("a secret or a private path in the words is never published, and never printed", async () => {
    const w = copyOf("secret");
    const token = `ghp_${"a1B2".repeat(9)}`;
    video(w, 7, `The token is ${token} today.`);
    clip(w, 7);
    appendFileSync(join(w.archive, "sessions", "2025", "2025-03-17-x-c9007", "captions.vtt"), "\n00:09:00.000 --> 00:09:04.000\nSEE /Users/someone/notes.txt\n");
    const r = await run(w);
    assert.equal(r.code, 3, r.text);
    assert.match(r.text, /holds a GitHub token/);
    assert.match(r.text, /holds a private path/);
    assert.ok(!r.text.includes(token) && !r.text.includes("someone"));
    assert.equal(hub(w).length, 2);
  });

  test("one kind failing does not stop the other: a missing archive, an unmarked pipeline folder", async () => {
    const w = copyOf("one");
    video(w, 7);
    renameSync(w.archive, `${w.archive}-unmounted`);
    const r = await run(w);
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, /Assembly captions failed: the captions export failed \(exit 1\)/);
    assert.ok(publicTags(w).includes(`${MT}-2`));
    assert.ok(!status(w).kinds.cap.note.includes(w.dir), "no folder names in the status");
    renameSync(`${w.archive}-unmounted`, w.archive);
    renameSync(join(w.home, ".pipeline-folder"), join(w.dir, "marker"));
    clip(w, 7);
    const other = await run(w);
    assert.equal(other.code, 1, other.text);
    assert.match(other.text, /machine transcripts failed: the transcript export failed \(exit 2\)/);
    assert.ok(publicTags(w).includes(`${CAP}-2`));
  });

  test("a second run at the same time stops at once and touches nothing (exit 10)", async () => {
    const w = copyOf("lock");
    const held = new Database(join(w.state, "publish.lock"));
    held.exec("BEGIN EXCLUSIVE");
    const r = await run(w);
    held.close();
    assert.equal(r.code, 10, r.text);
    assert.match(r.text, /another run holds the lock/);
    assert.equal(calls(w).join(), "");
    assert.deepEqual(status(w), status(world("first")));
    assert.equal((await run(w)).code, 0, "free again once the other one is gone");
  });

  test("a tar without the Mac-only flag is used without it", async () => {
    const w = copyOf("tar");
    video(w, 7);
    put(join(w.bin, "tar"), `#!/usr/bin/env bash
if [ "$1" != --version ] && [[ " $* " == *" --no-mac-metadata "* ]]; then echo "tar: unrecognized option" >&2; exit 64; fi
PATH="\${PATH#*:}" exec tar "$@"
`);
    chmodSync(join(w.bin, "tar"), 0o755);
    const r = await run(w, ["--publish", "--only=mt"]);
    assert.equal(r.code, 0, r.text);
  });

  test("usage errors do nothing (exit 2)", async () => {
    const w = copyOf("usage");
    for (const args of [["--publsh"], ["--publish", "--dry-run"], ["--only=both"], ["--repo=x"], ["--commit=main"]]) {
      const r = await run(w, args, args[0].startsWith("--commit") ? { commit: "main" } : {});
      assert.equal(r.code, 2, `${args}: ${r.text}`);
    }
    assert.equal(calls(w).join(), "");
  });
});

// ─── The small parts ──────────────────────────────────────────────────────────

test("tarProblem reads the headers Mac tar hides: ._ twins, extra entries, a login name", () => {
  const entry = (name, { type = "0", user = "", uid = 0, body = "x" } = {}) => {
    const h = Buffer.alloc(512);
    h.write(name, 0); h.write("000644 \0", 100); h.write(`${uid.toString(8).padStart(6, "0")} \0`, 108); h.write("000000 \0", 116);
    h.write(`${body.length.toString(8).padStart(11, "0")} `, 124); h.write(type, 156); h.write("ustar\x0000", 257); h.write(user, 265);
    return Buffer.concat([h, Buffer.from(body.padEnd(512, "\0"))]);
  };
  const tar = (...e) => gzipSync(Buffer.concat([...e, Buffer.alloc(1024)]));
  const good = [entry("g/", { type: "5", body: "" }).subarray(0, 512), entry("g/a.json")];
  assert.equal(tarProblem(tar(...good), "g", ["a.json"]), null);
  assert.match(tarProblem(tar(...good, entry("g/._a.json")), "g", ["a.json"]), /not in the manifest/);
  assert.match(tarProblem(tar(...good, entry("._g")), "g", ["a.json"]), /not in the manifest/);
  assert.match(tarProblem(tar(entry("PaxHeader/a", { type: "x" }), ...good), "g", ["a.json"]), /Mac extras/);
  assert.match(tarProblem(tar(good[0], entry("g/a.json", { user: "someone" })), "g", ["a.json"]), /login/);
  assert.match(tarProblem(tar(good[0], entry("g/a.json", { uid: 501 })), "g", ["a.json"]), /login/);
  assert.match(tarProblem(tar(good[0]), "g", ["a.json"]), /0 files, not 1/);
});

test("a generation is never published under the name of an unpublished one that dropped something", () => {
  const g = "mt-2027-01-07-abcdef0";
  const retracted = [{ source_id: "yt:aaaaaaaaaaa", generation: `${g}-2` }, { source_id: "yt:bbbbbbbbbbb", generation: `${g}-3` }];
  // -3 is taken on GitHub and -2 was made here only: -4, so the two drops stay in two generations.
  assert.equal(releaseName(`${g}-3`, retracted, new Set([g, `${g}-3`])), `${g}-4`);
  assert.equal(releaseName(`${g}-3`, retracted, new Set([g])), `${g}-3`, "its own drops never stop its own name");
  assert.equal(releaseName(g, undefined, new Set()), g);
});

test("freeName and privateIn", () => {
  assert.equal(freeName("mt-2027-01-07-abcdef0", new Set()), "mt-2027-01-07-abcdef0");
  assert.equal(freeName("mt-2027-01-07-abcdef0", new Set(["mt-2027-01-07-abcdef0", "mt-2027-01-07-abcdef0-2"])), "mt-2027-01-07-abcdef0-3");
  assert.equal(freeName("mt-2027-01-07-abcdef0-2", new Set(["mt-2027-01-07-abcdef0-2"])), "mt-2027-01-07-abcdef0-3");
  for (const s of ["-----BEGIN OPENSSH PRIVATE KEY-----", "github_pat_11ABCDEFG0123456789abcd", "https://me:secret@example.org/", "file:///x", "/Volumes/Disk/x"]) assert.ok(privateIn(s), s);
  for (const s of ["Reset your password at the home/office page.", "Write to the clerk at clerk@example.gov.", "https://www.youtube.com/watch?v=abc", "task-force risk-based"]) assert.equal(privateIn(s), null, s);
});

test("the example job and the runbook hold placeholders only, and nothing schedules a publish by itself", () => {
  const plist = readFileSync(join(ROOT, "pipeline/audio/launchd/publish-media-data.plist.example"), "utf8");
  assert.match(plist, /<string>org\.example\./);
  assert.doesNotMatch(plist, /<string>--publish<\/string>/, "the example starts as a dry run");
  for (const f of ["pipeline/audio/launchd/publish-media-data.plist.example", "docs/runbooks/publish-media-data.md"]) assert.equal(privateIn(readFileSync(join(ROOT, f), "utf8")), null, f);
  assert.ok(existsSync(join(ROOT, "scripts/publish-media-data.js")));
});
