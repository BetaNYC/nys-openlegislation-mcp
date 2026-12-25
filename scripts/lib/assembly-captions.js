// scripts/lib/assembly-captions.js
//
// The Assembly's own video captions and video index in the corpus (#183). Two things the Assembly
// publishes with each video on its video host (Granicus), saved by BetaNYC's archive
// (pipeline/archive/, one folder per clip):
//   captions.vtt  live captions: the words, typed while people spoke. Not an official record.
//   index.json    the video index: a title and a second for each point, such as "A11570" at 381.
//                 Its point ids are the meta_id of the time-stamped links on nyassembly.gov's bill
//                 pages (480 of 480 links checked, 2026-12-25), so each point is a link that opens
//                 the video at that moment.
// These are the Assembly's, not BetaNYC's speech recognition: they never go in the
// machine_transcripts tables, and answers name the Assembly as their publisher.
//
// One file carries the whole set, assembly-captions.ndjson.gz: a header line, then one line per
// clip. An import replaces everything with it in one transaction (docs/assembly-captions.md).
//
// Tables (schema version 5, scripts/lib/corpus-schema.js):
//   assembly_clips             one row per video: date, session, kind, title, link, captions
//   assembly_caption_segments  passages of captions with their start and end second
//   assembly_caption_fts       full-text index on the passages (FTS5, external content)
//   assembly_index_points      the video index: second, point id, title, and the bill it names

import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { calendarYearOf, sessionYearForDate } from "./session-clock.js";
import { isMassRetract, MASS_RETRACT_PERCENT, normalizeBillNumbers } from "./machine-transcripts.js";
import { nyStamp } from "./ny-time.js";
import { SCHEMA_VERSION } from "./corpus-schema.js";

export const CAPTIONS_FORMAT = 1;
export const CAPTIONS_KIND = "assembly-captions";
export const CAPTIONS_FILE = "assembly-captions.ndjson.gz";
export const CAPTION_TABLES = ["assembly_clips", "assembly_caption_segments", "assembly_index_points"];
export const KIND_OF_FOLDER = { sessions: "floor", hearings: "hearing", events: "event" };
/** Budget conference committees meet on video the host files under events. */
const kindOf = (folder, title) => (folder === "events" && /\b(?:sub-?)?committees?\b/i.test(title) ? "committee" : KIND_OF_FOLDER[folder]);
const KINDS = [...Object.values(KIND_OF_FOLDER), "committee"];
/** Fewer caption words than this per minute of video: only part of it is captioned (the same
 * limit as pipeline/audio/assembly.py THIN_WPM; a floor session runs about 100 to 130). */
export const PARTIAL_WPM = 30;

// ─── Reading one clip's folder ────────────────────────────────────────────────

/** "2-27-25 Revenue Forecasting Conference" → "2025-02-27"; null when the title opens with no date. */
export function titleDate(title) {
  const m = /^\s*(\d{1,2})[-./](\d{1,2})[-./](\d{4}|\d{2})\b/.exec(title ?? "");
  if (!m) return null;
  const d = `${m[3].length === 2 ? `20${m[3]}` : m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
  try {
    calendarYearOf(d);
    return d;
  } catch {
    return null;
  }
}

/**
 * The day a clip was filmed. The video host lists the day a clip was posted, which can be days
 * after the hearing (11 of the 288 clips of 2025 and 2026), so the date in the title wins when it
 * is the same day or up to 30 days before. Anything else ("12-18-16" on a 2026 clip) is a typing
 * mistake, and the listed date stands.
 */
export function clipDate(listed, title) {
  const t = titleDate(title);
  const days = t ? (Date.parse(listed) - Date.parse(t)) / 86_400_000 : -1;
  return days >= 0 && days <= 30 ? t : listed;
}

const CUE = /(?:(\d+):)?(\d\d):(\d\d)\.(\d{3})[ \t]+-->[ \t]+(?:(\d+):)?(\d\d):(\d\d)\.(\d{3})/;
const seconds = (h, m, s, ms) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;

/** The timed lines of a WebVTT file: [[start, end, text]], in file order. */
export function parseVtt(vtt) {
  const out = [];
  let cur = null;
  for (const line of vtt.split(/\r?\n/)) {
    const m = CUE.exec(line);
    if (m) out.push((cur = [seconds(...m.slice(1, 5)), seconds(...m.slice(5, 9)), ""]));
    else if (!line.trim()) cur = null; // a blank line ends the cue
    else if (cur) cur[2] += `${cur[2] ? " " : ""}${line.trim()}`;
  }
  return out;
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&nbsp;": " ", "&quot;": "\"", "&#39;": "'" };
const cleanCue = (t) => t.replace(/&(?:amp|lt|gt|nbsp|quot|#39);/g, (e) => ENTITIES[e]).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();

const PASSAGE_SECONDS = 30;
const PASSAGE_CHARS = 1200;

/**
 * Cues joined into passages of about half a minute that end where a sentence does, so "ASSEMBLY
 * NUMBER" and "7442" on two caption lines are read together. A live caption can end before it
 * starts or step back a moment; the passages never do. Each keeps where its lines start, as
 * [character, second, character, second, ...], so a bill's own second can be given.
 */
export function passagesFromCues(cues) {
  const out = [];
  let cur = null;
  for (const [start, end, raw] of cues) {
    const text = cleanCue(raw);
    if (!text) continue;
    // Close at a sentence end once long enough; a very long one with no full stop closes anywhere.
    if (cur && ((start - cur[0] >= PASSAGE_SECONDS && (/[.?!\])]$/.test(cur[2]) || text.startsWith(">>"))) || cur[2].length > PASSAGE_CHARS)) {
      out.push(cur);
      cur = null;
    }
    const from = Math.max(start, cur ? cur[1] : out.at(-1)?.[1] ?? 0);
    const to = Math.max(end, from);
    if (cur) cur = [cur[0], to, `${cur[2]} ${text}`, [...cur[3], cur[2].length + 1, Math.floor(from)]];
    else cur = [from, to, text, [0, Math.floor(from)]];
  }
  if (cur) out.push(cur);
  return out.map(([a, b, t, lines]) => [Math.round(a * 1000) / 1000, Math.round(b * 1000) / 1000, t, lines]);
}

/** The bill an index point's title is ("A11570", "S09051B" → "S9051"), or null (resolutions, names, headings). */
export function billOfPoint(title) {
  const m = /^\s*([AS])0*([1-9]\d{0,4})[A-Z]?\s*$/i.exec(title ?? "");
  return m ? `${m[1].toUpperCase()}${m[2]}` : null;
}

/** The length the host lists ("06h 22m") in seconds, or null. To the minute, so only for telling a partly captioned video. */
function listedSeconds(text) {
  const m = /^\s*(?:(\d+)h)?\s*(\d+)m\s*$/.exec(text ?? "");
  return (m && Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60) || null; // "00h 00m": the host lists none
}

/**
 * One clip folder as a record for the file. Throws when a file that should be there cannot be read.
 * `names` is the folder's own listing: a listing fails when a network drive drops out, where
 * existsSync would only say "not there" and the video would go missing without a word.
 */
export function readClip(folder, kindFolder, names = readdirSync(folder)) {
  const m = JSON.parse(readFileSync(join(folder, "media.json"), "utf8"));
  const title = String(m.name ?? "").replace(/\s+/g, " ").trim();
  if (!/^\d{1,9}$/.test(String(m.clip_id)) || !/^\d{1,4}$/.test(String(m.view_id)) || !title) throw new Error(`${folder}: media.json has no clip id, view id or name`);
  const vttPath = join(folder, "captions.vtt");
  // "pending" with a file there is the host's empty answer; "yes" without one is a broken archive.
  if (m.captions === "yes" && !names.includes("captions.vtt")) throw new Error(`${folder}: media.json says there are captions, but captions.vtt is not there`);
  const passages = m.captions === "yes" ? passagesFromCues(parseVtt(readFileSync(vttPath, "utf8"))) : [];
  const indexPath = join(folder, "index.json");
  if (m.index_points > 0 && !names.includes("index.json")) throw new Error(`${folder}: media.json says there are ${m.index_points} index points, but index.json is not there`);
  const points = names.includes("index.json") ? JSON.parse(readFileSync(indexPath, "utf8")) : [];
  if (m.index_points > points.length) throw new Error(`${folder}: media.json says there are ${m.index_points} index points, but index.json has ${points.length}`);
  const seen = new Set();
  const index = points
    .filter((p) => Number.isFinite(p.time) && p.time >= 0 && /^\d{1,12}$/.test(String(p.id)) && String(p.title ?? "").trim() && !seen.has(String(p.id)) && seen.add(String(p.id)))
    .map((p) => [p.time, String(p.id), String(p.title).replace(/\s+/g, " ").trim().slice(0, 500)])
    .sort((a, b) => a[0] - b[0]);
  if (m.index_points > 0 && !index.length) throw new Error(`${folder}: none of the ${m.index_points} index points can be read`);
  const duration = [m.files?.mp3?.seconds, m.files?.mp4?.seconds].find((s) => s > 0) ?? null;
  const words = passages.reduce((n, p) => n + p[2].split(" ").length, 0);
  // A clip still being saved has its captions before its media, so no length of its own yet.
  const length = duration ?? listedSeconds(m.listed_duration) ?? passages.at(-1)?.[1] ?? 0;
  return {
    source_id: `granicus:${m.clip_id}`,
    event_date: clipDate(m.date, title),
    listed_date: m.date,
    chamber: /\bjoint\b|\bNYS Legislature\b|\bBudget Conference\b|\bRevenue Forecasting\b/i.test(title) ? "joint" : "assembly",
    kind: kindOf(kindFolder, title),
    title,
    url: `https://nystateassembly.granicus.com/MediaPlayer.php?view_id=${m.view_id}&clip_id=${m.clip_id}`,
    duration_s: duration,
    captions: !passages.length ? "none" : length >= 300 && words / (length / 60) < PARTIAL_WPM ? "partial" : "yes",
    passages,
    index,
  };
}

/** Every clip of the archive from `fromYear` on that has captions or an index, by date. */
export function readArchive(root, { fromYear }) {
  const clips = [];
  for (const kind of Object.keys(KIND_OF_FOLDER)) {
    // A missing folder is an unmounted drive or the wrong place, never "no videos".
    for (const year of readdirSync(join(root, kind)).filter((y) => /^\d{4}$/.test(y) && Number(y) >= fromYear).sort()) {
      const entries = readdirSync(join(root, kind, year), { withFileTypes: true });
      for (const clip of entries.filter((e) => !e.name.startsWith(".") && !e.isFile()).map((e) => e.name).sort()) {
        const folder = join(root, kind, year, clip);
        const names = readdirSync(folder); // throws when the drive drops out, even for the last folder
        if (names.includes("media.json")) clips.push(readClip(folder, kind, names));
      }
    }
  }
  return clips.filter((c) => calendarYearOf(c.event_date) >= fromYear && (c.passages.length || c.index.length))
    .sort((a, b) => a.event_date.localeCompare(b.event_date) || a.source_id.localeCompare(b.source_id));
}

// ─── The file ─────────────────────────────────────────────────────────────────

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const counts = (clips) => ({
  clips: clips.length,
  segments: clips.reduce((n, c) => n + c.passages.length, 0),
  points: clips.reduce((n, c) => n + c.index.length, 0),
});

/** The file's bytes: gzip of a header line and one line per clip. */
export function encodeCaptions(clips, { generation, now = new Date(), allowMassRetract = false }) {
  const body = clips.map((c) => `${JSON.stringify(c)}\n`).join("");
  const header = {
    format: CAPTIONS_FORMAT, kind: CAPTIONS_KIND, generation, created_at: nyStamp(now), counts: counts(clips), content_sha256: sha256(body),
    ...(allowMassRetract ? { allow_mass_retract: true } : {}),
  };
  return gzipSync(`${JSON.stringify(header)}\n${body}`, { level: 9 });
}

const PRIVATE = /\/Users\/|\/home\/|\/Volumes\/|\/private\/|[\w.+-]+@[\w-]+\.[a-z]{2,}/i;
const isTime = (x) => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 172_800;

/** What is wrong with one clip record, or null. */
export function clipError(c) {
  const id = /^granicus:(\d{1,9})$/.exec(c?.source_id ?? "")?.[1];
  if (!id) return "source_id is not granicus:<clip id>";
  try {
    sessionYearForDate(c.event_date);
  } catch {
    return `event_date ${JSON.stringify(c.event_date)} is not a date`;
  }
  if (!["assembly", "joint"].includes(c.chamber)) return "chamber is not assembly or joint";
  if (!KINDS.includes(c.kind)) return `kind is not one of ${KINDS.join(", ")}`;
  if (typeof c.title !== "string" || !c.title || c.title.length > 300) return "title is empty or too long";
  if (PRIVATE.test(c.title)) return "title holds a file path or an email address";
  if (!new RegExp(`^https://nystateassembly\\.granicus\\.com/MediaPlayer\\.php\\?view_id=\\d{1,4}&clip_id=${id}$`).test(c.url)) return "url is not the clip's public page";
  if (c.duration_s !== null && !isTime(c.duration_s)) return "duration_s is not a length";
  if (!["yes", "partial", "none"].includes(c.captions) || (c.captions === "none") !== (c.passages?.length === 0)) return "captions does not agree with the passages";
  let end = 0;
  for (const p of c.passages) {
    if (!Array.isArray(p) || p.length !== 4 || !isTime(p[0]) || !isTime(p[1]) || typeof p[2] !== "string" || !p[2].trim()) return "a passage is not [start, end, text, lines]";
    if (!Array.isArray(p[3]) || p[3].length < 2 || p[3].length % 2 || !p[3].every((x) => Number.isInteger(x) && x >= 0)) return "a passage's lines are not pairs of whole numbers";
    if (p[0] < end || p[1] < p[0]) return `a passage at ${p[0]} s is out of order`;
    end = p[1];
  }
  if (!Array.isArray(c.index)) return "index is not a list";
  for (const p of c.index) if (!Array.isArray(p) || p.length !== 3 || !isTime(p[0]) || !/^\d{1,12}$/.test(p[1]) || typeof p[2] !== "string" || !p[2] || PRIVATE.test(p[2])) return "an index point is not [second, id, title]";
  return null;
}

/** Read and check the file: { header, clips }. Throws a plain Error on anything wrong: all or nothing. */
export function decodeCaptions(bytes) {
  let text;
  try {
    text = gunzipSync(bytes).toString("utf8");
  } catch (err) {
    throw new Error(`the file is not gzip: ${err.message}`);
  }
  const cut = text.indexOf("\n");
  const header = JSON.parse(text.slice(0, cut));
  const body = text.slice(cut + 1);
  if (header.format !== CAPTIONS_FORMAT || header.kind !== CAPTIONS_KIND) throw new Error(`not a format ${CAPTIONS_FORMAT} ${CAPTIONS_KIND} file`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(header.generation ?? "")) throw new Error("generation is not a plain id");
  if (Number.isNaN(Date.parse(header.created_at))) throw new Error("created_at is not a time");
  if (sha256(body) !== header.content_sha256) throw new Error("content_sha256 does not match the clips");
  const clips = body.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  if (JSON.stringify(counts(clips)) !== JSON.stringify(header.counts)) throw new Error("counts do not add up");
  const seen = new Set();
  for (const c of clips) {
    const e = clipError(c) ?? (seen.has(c.source_id) ? "listed twice" : null);
    if (e) throw new Error(`${c?.source_id}: ${e}`);
    seen.add(c.source_id);
  }
  return { header, clips };
}

// ─── Tables and import ────────────────────────────────────────────────────────

/** Bill numbers joined as in the machine transcripts, and one broken before its companion print:
 * "S 167 1-A 5355" is "S1671 / A5355". The companion's letter is set apart from the first number,
 * or it reads as an amended print (S1671-A) and a bare 5355. */
export const captionNumbers = (t) =>
  normalizeBillNumbers(t).replace(/(?<!\w)([SA][ .-]?\d{2,4}) (\d{1,2})(?=\s?-\s?[SA]\s?\d{3,5}\b)/g, "$1$2")
    .replace(/(?<!\w)(?:(S[ .-]?\d{2,5})\s?-\s?(A)|(A[ .-]?\d{2,5})\s?-\s?(S))\s?(\d{3,5})\b/g, (_, s, a, a2, s2, n) => `${(s ?? a2).replace(/[ .-]/, "")} / ${a ?? s2}${n}`);

/** A passage's line starts, moved to where they are once captionNumbers has joined its numbers. */
const movedLines = (t, lines) => lines.map((x, k) => (k % 2 ? x : captionNumbers(t.slice(0, x)).length));

/** Create the tables when missing (idempotent). Empty until an import. */
export function ensureAssemblyCaptionTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assembly_clips (
      source_id    TEXT PRIMARY KEY,
      event_date   TEXT NOT NULL,
      session_year INTEGER NOT NULL,
      listed_date  TEXT,
      chamber      TEXT NOT NULL CHECK (chamber IN ('assembly', 'joint')),
      kind         TEXT NOT NULL CHECK (kind IN ('floor', 'hearing', 'event', 'committee')),
      title        TEXT NOT NULL,
      url          TEXT NOT NULL,
      duration_s   REAL,
      captions     TEXT NOT NULL CHECK (captions IN ('yes', 'partial', 'none'))
    );
    CREATE INDEX IF NOT EXISTS assembly_clips_date ON assembly_clips (event_date);
    CREATE TABLE IF NOT EXISTS assembly_caption_segments (
      seg_id    INTEGER PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES assembly_clips (source_id),
      i         INTEGER NOT NULL,
      start_s   REAL NOT NULL,
      end_s     REAL NOT NULL,
      text      TEXT NOT NULL,
      lines     TEXT NOT NULL,
      UNIQUE (source_id, i)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS assembly_caption_fts USING fts5(
      text, content='assembly_caption_segments', content_rowid='seg_id'
    );
    CREATE TABLE IF NOT EXISTS assembly_index_points (
      source_id TEXT NOT NULL REFERENCES assembly_clips (source_id),
      time_s    REAL NOT NULL,
      point_id  TEXT NOT NULL,
      title     TEXT NOT NULL,
      bill      TEXT,
      PRIMARY KEY (source_id, point_id)
    );
    CREATE INDEX IF NOT EXISTS assembly_index_points_bill ON assembly_index_points (bill);
  `);
}

/**
 * Replace the corpus's Assembly captions and index with a checked file's, in one transaction.
 * Returns { status: "imported" | "unchanged", ...counts }. Throws, with nothing written, when the
 * file is older than the one imported, or drops many clips and does not say it means to (the
 * machine transcripts' rule, isMassRetract).
 */
export function importCaptions(db, { header, clips }, { now = new Date() } = {}) {
  ensureAssemblyCaptionTables(db);
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const state = (k) => db.prepare("SELECT value FROM sync_state WHERE key = ?").get(k)?.value;
  const stored = db.prepare("SELECT source_id FROM assembly_clips").all().map((r) => r.source_id);
  if (state("assembly_captions_sha256") === header.content_sha256 && stored.length === clips.length) return { status: "unchanged", ...header.counts };
  const last = state("assembly_captions_created_at");
  if (last && Date.parse(header.created_at) < Date.parse(last)) throw new Error(`${header.generation} (made ${header.created_at}) is older than the one already imported (made ${last})`);
  const listed = new Set(clips.map((c) => c.source_id));
  const dropped = stored.filter((id) => !listed.has(id)).length;
  if (header.allow_mass_retract !== true && isMassRetract(dropped, stored.length, clips.length)) {
    throw new Error(`${header.generation} would remove ${dropped} of ${stored.length} stored videos; export it with --allow-mass-retract if that is meant`);
  }
  // A half-read archive can keep every video and lose what is in them, so those are counted too.
  // Bill points by themselves: they are a sixth of the index, so all of them can go within its limit.
  const total = (of) => clips.reduce((n, c) => n + of(c), 0);
  for (const [table, what, next] of [
    ["assembly_caption_segments", "caption passages", total((c) => c.passages.length)],
    ["assembly_index_points", "index points", total((c) => c.index.length)],
    ["assembly_index_points WHERE bill IS NOT NULL", "index points that name a bill", total((c) => c.index.filter((p) => billOfPoint(p[2])).length)],
  ]) {
    const had = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    if (header.allow_mass_retract !== true && (had - next) * 100 > had * MASS_RETRACT_PERCENT) {
      throw new Error(`${header.generation} would cut the ${what} from ${had} to ${next}; export it with --allow-mass-retract if that is meant`);
    }
  }
  db.transaction(() => {
    db.exec("INSERT INTO assembly_caption_fts (assembly_caption_fts) VALUES ('delete-all'); DELETE FROM assembly_caption_segments; DELETE FROM assembly_index_points; DELETE FROM assembly_clips;");
    const clip = db.prepare("INSERT INTO assembly_clips VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const seg = db.prepare("INSERT INTO assembly_caption_segments (source_id, i, start_s, end_s, text, lines) VALUES (?, ?, ?, ?, ?, ?)");
    const point = db.prepare("INSERT INTO assembly_index_points VALUES (?, ?, ?, ?, ?)");
    for (const c of clips) {
      clip.run(c.source_id, c.event_date, sessionYearForDate(c.event_date), c.listed_date ?? null, c.chamber, c.kind, c.title, c.url, c.duration_s, c.captions);
      c.passages.forEach(([a, b, t, lines], i) => seg.run(c.source_id, i, a, b, captionNumbers(t), movedLines(t, lines).join(",")));
      for (const [t, id, title] of c.index) point.run(c.source_id, t, id, title, billOfPoint(title));
    }
    db.exec("INSERT INTO assembly_caption_fts (assembly_caption_fts) VALUES ('rebuild')");
    const set = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    set.run("assembly_captions_generation", header.generation);
    set.run("assembly_captions_created_at", header.created_at);
    set.run("assembly_captions_sha256", header.content_sha256);
    set.run("assembly_captions_imported_at", nyStamp(now));
    set.run("assembly_captions_count", String(clips.length));
    if (Number(state("schema_version") ?? 0) < SCHEMA_VERSION) set.run("schema_version", String(SCHEMA_VERSION));
  })();
  return { status: "imported", ...header.counts };
}
