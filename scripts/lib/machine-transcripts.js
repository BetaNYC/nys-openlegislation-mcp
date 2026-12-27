// scripts/lib/machine-transcripts.js
//
// Machine transcripts in the corpus (#199): the export format's checks, its generation manifest,
// and the tables the importer fills. A machine transcript is made by speech recognition from a
// video; it is never the official record, and every row says so (label 'machine').
//
// The format: schema/machine-transcript-export.v1.schema.json. The rules the schema cannot say are
// checked here (validateExport) and written down in docs/machine-transcripts.md. The data key is
// built by the shared session clock (scripts/lib/session-clock.js dataKey), never re-implemented.
//
// Tables (schema version 4, scripts/lib/corpus-schema.js):
//   video_sittings              one row per sitting: a floor session, committee meeting, hearing
//                               or event on one day. A joint hearing is one sitting, chamber 'joint'.
//   video_recordings            one row per recording (source_id yt:<id> or granicus:<clip>); a
//                               joint hearing filmed by both chambers has two, one sitting.
//   machine_transcripts         one row per recording's machine transcript: engine, when made,
//                               hashes, counts, the generation it came in.
//   machine_transcript_segments one row per spoken segment, with its start and end second and the
//                               machine's speaker label (and name guess, labeled by its source).
//   machine_transcript_fts      full-text index on the segments' text_index: the text with bill
//                               numbers normalized (normalizeBillNumbers; FTS5, external content).
// Official transcript tables (floor_transcripts, hearing_transcripts, assembly_transcripts) are
// never read or written here.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { dataKey, sessionYearForDate, sourceIdOf } from "./session-clock.js";
import { nyStamp } from "./ny-time.js";
import { SCHEMA_VERSION } from "./corpus-schema.js";

export const EXPORT_FORMAT = 1;
export const MANIFEST_FORMAT = 1;
export const MANIFEST_KIND = "machine-transcript-export";
export const KIND_OF_TEXT = "machine transcript";
export const LABEL = "machine";
export const FILE_SUFFIX = ".machine-transcript.json";
export const MACHINE_TABLES = ["video_sittings", "video_recordings", "machine_transcripts", "machine_transcript_segments"];
export const NAME_SOURCES = ["cue", "voiceprint", "official-transcript-alignment"];

const SHA256 = /^[0-9a-f]{64}$/;
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?([+-]\d{2}:\d{2}|Z)$/;
const SITTING_ID = /^(senate|assembly|joint):(\d{4}-\d{2}-\d{2}):(floor|committee|hearing|event):(regular|extraordinary):([1-9]\d?)$/;
const GENERATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The export file name for a source id: `yt:abc` → `yt_abc.machine-transcript.json`. */
export function exportFileName(sourceId) {
  return `${String(sourceId).replace(":", "_")}${FILE_SUFFIX}`;
}

/** The public video page of a source id. Granicus needs its view id, which only the export knows. */
function urlMatchesSource(url, sourceId) {
  if (typeof url !== "string") return false;
  let m;
  if ((m = /^yt:([A-Za-z0-9_-]{11})$/.exec(sourceId))) return url === `https://www.youtube.com/watch?v=${m[1]}`;
  if ((m = /^granicus:(\d{1,9})$/.exec(sourceId))) {
    return new RegExp(`^https://nystateassembly\\.granicus\\.com/MediaPlayer\\.php\\?view_id=\\d{1,4}&clip_id=${m[1]}$`).test(url);
  }
  return false;
}

// ─── Canonical segments and their hash ────────────────────────────────────────

const ms = (x) => Math.round(x * 1000);
const wholeMs = (x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x * 1000 - Math.round(x * 1000)) < 1e-6;

/**
 * The canonical text of a segment list: a JSON array, one array per segment, in this order:
 *   [i, start ms, end ms, text, speaker label, name guess, name source, confidence in thousandths]
 * with no spaces, keys never written, times and confidence as integers. Python makes the same bytes
 * with json.dumps(rows, separators=(",", ":"), ensure_ascii=False) (docs/machine-transcripts.md).
 */
export function canonicalSegments(segments) {
  return JSON.stringify(segments.map((s) => [
    s.i, ms(s.start_s), ms(s.end_s), s.text,
    s.speaker?.label ?? null, s.speaker?.name_guess ?? null, s.speaker?.name_source ?? null,
    s.speaker?.confidence === null || s.speaker?.confidence === undefined ? null : ms(s.speaker.confidence),
  ]));
}

/** SHA-256 (hex) of the canonical segments, UTF-8. */
export function contentSha256(segments) {
  return createHash("sha256").update(canonicalSegments(segments), "utf8").digest("hex");
}

/** Unicode code points, the way Python's len() counts a str. */
const codePoints = (s) => [...s].length;

// ─── Checks ───────────────────────────────────────────────────────────────────

const SHAPE = {
  "": ["format", "kind_of_text", "label", "source_id", "sitting_id", "data_key", "media", "asr", "segments", "checks"],
  data_key: ["session_year", "event_date", "calendar_year", "chamber", "chambers", "kind", "session_type", "source_id", "term_year", "fiscal_year"],
  media: ["url", "duration_s", "title", "published_at", "sha256_audio"],
  asr: ["engine", "engine_version", "pipeline_commit", "made_at", "language", "chunked"],
  segment: ["i", "start_s", "end_s", "text", "speaker"],
  speaker: ["label", "name_guess", "name_source", "confidence"],
  checks: ["segments", "chars", "content_sha256"],
};

/** Keys missing from, and keys not allowed in, an object. */
function shape(errors, obj, where, keys) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    errors.push(`${where || "the export"} is not an object`);
    return false;
  }
  for (const k of keys) if (!(k in obj)) errors.push(`${where ? `${where}.` : ""}${k} is missing`);
  for (const k of Object.keys(obj)) if (!keys.includes(k)) errors.push(`${where ? `${where}.` : ""}${k} is not a field of format 1`);
  return true;
}

// Strings that must never reach the public corpus: file paths, emails, home folders, logins.
const PRIVATE = [
  [/(^|[\s"'(=])(\/Users\/|\/home\/|\/Volumes\/|\/private\/|\/var\/folders\/|~\/|[A-Za-z]:\\)/, "a file path"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, "an email address"],
  [/\bfile:\/\//i, "a file URL"],
  [/cookie|password|passwd|token=|api[_-]?key/i, "a login or credential word"],
];
function privateIn(value) {
  for (const [re, what] of PRIVATE) if (re.test(value)) return what;
  return null;
}

/** Every string field except segment text (spoken words, which are the public record). */
function* metaStrings(rec) {
  for (const k of ["source_id", "sitting_id"]) yield [k, rec[k]];
  for (const part of ["media", "asr"]) for (const [k, v] of Object.entries(rec[part] ?? {})) yield [`${part}.${k}`, v];
  for (const [j, s] of (Array.isArray(rec.segments) ? rec.segments : []).entries()) {
    for (const k of ["label", "name_guess", "name_source"]) yield [`segments[${j}].speaker.${k}`, s?.speaker?.[k]];
  }
}

const isStr = (v, max = Infinity) => typeof v === "string" && v.length > 0 && v.length <= max;
const strOrNull = (v, max = Infinity) => v === null || isStr(v, max);

/**
 * Check one export. Returns { errors, record }: errors is a list of plain sentences (empty when
 * the file may be imported); record is the export, unchanged. `fileName` is the file's own name.
 */
export function validateExport(rec, { fileName } = {}) {
  const errors = [];
  if (!shape(errors, rec, "", SHAPE[""])) return { errors, record: rec };
  if (rec.format !== EXPORT_FORMAT) errors.push(`format is ${JSON.stringify(rec.format)}, not ${EXPORT_FORMAT}`);
  if (rec.kind_of_text !== KIND_OF_TEXT) errors.push(`kind_of_text is ${JSON.stringify(rec.kind_of_text)}, not "${KIND_OF_TEXT}"`);
  if (rec.label !== LABEL) errors.push(`label is ${JSON.stringify(rec.label)}: only "${LABEL}" is imported (official text never comes this way)`);

  let sourceId = null;
  try {
    sourceId = sourceIdOf(rec.source_id);
    if (sourceId !== rec.source_id) errors.push(`source_id ${JSON.stringify(rec.source_id)} is not in its stable form (${sourceId})`);
  } catch (err) {
    errors.push(`source_id: ${err.message}`);
  }
  if (fileName !== undefined && sourceId && basename(fileName) !== exportFileName(sourceId)) {
    errors.push(`file name ${basename(fileName)} is not ${exportFileName(sourceId)}`);
  }

  // The data key: exactly what the shared session clock builds from the same fields.
  const okKey = shape(errors, rec.data_key, "data_key", SHAPE.data_key);
  const okMedia = shape(errors, rec.media, "media", SHAPE.media);
  if (okKey) {
    try {
      const want = dataKey({ ...rec.data_key, title: okMedia ? rec.media.title : undefined });
      for (const k of SHAPE.data_key) {
        if (JSON.stringify(rec.data_key[k]) !== JSON.stringify(want[k])) errors.push(`data_key.${k} is ${JSON.stringify(rec.data_key[k])}, the session clock says ${JSON.stringify(want[k])}`);
      }
    } catch (err) {
      errors.push(`data_key: ${err.message}`);
    }
    // A recording belongs to the Legislature sitting on its date. The clock lets a bill's record
    // name the next session (a prefile) or the one before (late action); a video never (#177 review).
    try {
      const own = sessionYearForDate(rec.data_key.event_date);
      if (rec.data_key.session_year !== own) errors.push(`data_key.session_year is ${JSON.stringify(rec.data_key.session_year)}, but a recording on ${rec.data_key.event_date} belongs to session ${own}`);
    } catch {
      // the event_date error is reported by dataKey above
    }
    if (sourceId && rec.data_key.source_id !== sourceId) errors.push(`data_key.source_id is not the file's source_id`);
    const sm = SITTING_ID.exec(typeof rec.sitting_id === "string" ? rec.sitting_id : "");
    if (!sm) errors.push(`sitting_id ${JSON.stringify(rec.sitting_id)} is not <chamber>:<date>:<kind>:<session type>:<ordinal>`);
    else if (sm[1] !== rec.data_key.chamber || sm[2] !== rec.data_key.event_date || sm[3] !== rec.data_key.kind || sm[4] !== rec.data_key.session_type) {
      errors.push(`sitting_id ${rec.sitting_id} does not agree with the data key (${rec.data_key.chamber}, ${rec.data_key.event_date}, ${rec.data_key.kind}, ${rec.data_key.session_type})`);
    }
  }

  if (okMedia) {
    const m = rec.media;
    if (sourceId && !urlMatchesSource(m.url, sourceId)) errors.push(`media.url ${JSON.stringify(m.url)} is not the public video page of ${sourceId}`);
    if (!(typeof m.duration_s === "number" && m.duration_s > 0 && m.duration_s <= 86400 && wholeMs(m.duration_s))) errors.push("media.duration_s is not a length in whole milliseconds up to a day");
    if (!isStr(m.title, 300)) errors.push("media.title is not a title (1 to 300 characters)");
    if (!(m.published_at === null || (typeof m.published_at === "string" && ISO_WITH_OFFSET.test(m.published_at)))) errors.push("media.published_at is neither null nor ISO 8601 with an offset");
    if (!(m.sha256_audio === null || (typeof m.sha256_audio === "string" && SHA256.test(m.sha256_audio)))) errors.push("media.sha256_audio is neither null nor a SHA-256");
  }

  if (shape(errors, rec.asr, "asr", SHAPE.asr)) {
    const a = rec.asr;
    if (!isStr(a.engine, 80)) errors.push("asr.engine is not a name (1 to 80 characters)");
    if (!strOrNull(a.engine_version, 80)) errors.push("asr.engine_version is neither null nor up to 80 characters");
    if (!(a.pipeline_commit === null || (typeof a.pipeline_commit === "string" && /^[0-9a-f]{40}$/.test(a.pipeline_commit)))) errors.push("asr.pipeline_commit is neither null nor a 40-character commit");
    if (!(typeof a.made_at === "string" && ISO_WITH_OFFSET.test(a.made_at))) errors.push("asr.made_at is not ISO 8601 with an offset");
    if (a.language !== "en") errors.push("asr.language is not \"en\"");
    if (typeof a.chunked !== "boolean") errors.push("asr.chunked is not true or false");
  }

  // Segments: numbered 0..n-1, in order, never overlapping, inside the recording.
  const segs = rec.segments;
  let segsOk = Array.isArray(segs) && segs.length > 0;
  if (!segsOk) errors.push("segments is not a non-empty list");
  else {
    const assembly = typeof sourceId === "string" && sourceId.startsWith("granicus:");
    const duration = okMedia && typeof rec.media.duration_s === "number" ? rec.media.duration_s : Infinity;
    let prevEnd = -Infinity;
    for (const [j, s] of segs.entries()) {
      const at = `segments[${j}]`;
      const before = errors.length;
      if (!shape(errors, s, at, SHAPE.segment)) { segsOk = false; continue; }
      if (s.i !== j) errors.push(`${at}.i is ${JSON.stringify(s.i)}: segments must be numbered 0, 1, 2... in order`);
      for (const k of ["start_s", "end_s"]) {
        if (!(typeof s[k] === "number" && s[k] >= 0 && Number.isFinite(s[k]))) errors.push(`${at}.${k} is not a time in seconds`);
        else if (!wholeMs(s[k])) errors.push(`${at}.${k} is finer than a millisecond`);
      }
      if (typeof s.start_s === "number" && typeof s.end_s === "number") {
        if (!(s.end_s > s.start_s)) errors.push(`${at} ends before it starts`);
        if (s.start_s < prevEnd) errors.push(`${at} starts at ${s.start_s} s, before segment ${j - 1} ends (${prevEnd} s): segments overlap or are out of order`);
        if (s.end_s > duration) errors.push(`${at} ends at ${s.end_s} s, after the recording's duration (${duration} s)`);
        prevEnd = Math.max(prevEnd, s.end_s);
      }
      if (!(typeof s.text === "string" && s.text.trim().length > 0 && s.text.length <= 20000)) errors.push(`${at}.text is empty or too long`);
      else if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s.text)) errors.push(`${at}.text holds control characters`);
      if (shape(errors, s.speaker, `${at}.speaker`, SHAPE.speaker)) {
        const sp = s.speaker;
        if (!(sp.label === null || (typeof sp.label === "string" && /^SPEAKER_\d{1,4}$/.test(sp.label)))) errors.push(`${at}.speaker.label is neither null nor SPEAKER_<n>`);
        if (!strOrNull(sp.name_guess, 120)) errors.push(`${at}.speaker.name_guess is neither null nor a name`);
        if (!(sp.name_source === null || NAME_SOURCES.includes(sp.name_source))) errors.push(`${at}.speaker.name_source is not one of ${NAME_SOURCES.join(", ")} or null`);
        if ((sp.name_guess === null) !== (sp.name_source === null)) errors.push(`${at}.speaker: a name_guess needs its name_source, and a name_source its name_guess`);
        if (assembly && sp.name_guess !== null) errors.push(`${at}.speaker.name_guess: an Assembly recording carries no speaker name guesses yet (no Assembly voiceprint library, #189)`);
        if (!(sp.confidence === null || (typeof sp.confidence === "number" && sp.confidence >= 0 && sp.confidence <= 1 && wholeMs(sp.confidence)))) errors.push(`${at}.speaker.confidence is neither null nor 0 to 1 in thousandths`);
      }
      if (errors.length > before) segsOk = false;
      if (errors.length > 50) { errors.push("(more errors not listed)"); break; }
    }
  }

  if (shape(errors, rec.checks, "checks", SHAPE.checks) && segsOk) {
    const c = rec.checks;
    if (c.segments !== segs.length) errors.push(`checks.segments is ${c.segments}, the file has ${segs.length}`);
    const chars = segs.reduce((n, s) => n + codePoints(s.text), 0);
    if (c.chars !== chars) errors.push(`checks.chars is ${c.chars}, the segments hold ${chars}`);
    if (c.content_sha256 !== contentSha256(segs)) errors.push("checks.content_sha256 does not match the canonical segments");
  }

  for (const [where, v] of metaStrings(rec)) {
    if (typeof v !== "string") continue;
    const what = privateIn(v);
    if (what) errors.push(`${where} holds ${what}; nothing personal or machine-specific may be exported`);
  }
  return { errors, record: rec };
}

// ─── The generation manifest ──────────────────────────────────────────────────

/** The mass retraction guard's limits, the exporter's MASS_RETRACT_COUNT and _SHARE. */
export const MASS_RETRACT_PERCENT = 20;
export const MASS_RETRACT_MAX = 5;

/** The exporter's is_mass_retract: `dropped` of `before` stored recordings, `after` in the new
 * generation. Every record dropping always counts; one record dropping never does. */
export function isMassRetract(dropped, before, after) {
  if (before > 0 && after === 0) return true;
  return dropped >= 2 && (dropped > MASS_RETRACT_MAX || dropped * 100 > before * MASS_RETRACT_PERCENT);
}

/** What is wrong with a manifest's "retracted" list: [{ source_id, generation }], every recording an
 * earlier or this generation dropped and the generation that dropped it. Never one listed in files. */
function retractedErrors(list, listed) {
  if (!Array.isArray(list)) return ["manifest.retracted is not a list"];
  const errors = [];
  const seen = new Set();
  for (const x of list) {
    if (!x || typeof x.source_id !== "string" || typeof x.generation !== "string" || !/^(yt:[A-Za-z0-9_-]{11}|granicus:\d{1,9})$/.test(x.source_id) || !GENERATION.test(x.generation) || Object.keys(x).length !== 2) {
      errors.push(`manifest.retracted holds ${JSON.stringify(x)}, not a source_id and the generation that dropped it`);
    } else if (seen.has(x.source_id)) errors.push(`manifest.retracted names ${x.source_id} twice`);
    else if (listed.includes(exportFileName(x.source_id))) errors.push(`manifest.retracted names ${x.source_id}, which the manifest also lists`);
    seen.add(x?.source_id);
  }
  return errors;
}

const sha256Bytes = (b) => createHash("sha256").update(b).digest("hex");
const exportFiles = (dir) => readdirSync(dir).filter((f) => f.endsWith(FILE_SUFFIX) && !f.startsWith(".")).sort();

/**
 * Check a folder against its manifest.json: the folder's export files are exactly the listed ones,
 * each with its SHA-256, size and segment count, and the counts add up. Returns
 * { errors, manifest }. Any error means the whole generation is refused.
 */
export function verifyGeneration(dir) {
  const errors = [];
  const path = join(dir, "manifest.json");
  if (!existsSync(path)) return { errors: ["no manifest.json in the folder"], manifest: null };
  let m;
  try {
    m = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return { errors: [`manifest.json does not parse: ${err.message}`], manifest: null };
  }
  if (!m || typeof m !== "object") return { errors: ["manifest.json is not an object"], manifest: null };
  for (const k of Object.keys(m)) if (!["format", "kind", "generation", "created_at", "files", "counts", "allow_mass_retract", "retracted", "retracted_from"].includes(k)) errors.push(`manifest.${k} is not a manifest field`);
  if ("allow_mass_retract" in m && typeof m.allow_mass_retract !== "boolean") errors.push("manifest.allow_mass_retract must be true or false");
  if (m.format !== MANIFEST_FORMAT) errors.push(`manifest.format is ${JSON.stringify(m.format)}, not ${MANIFEST_FORMAT}`);
  if (m.kind !== MANIFEST_KIND) errors.push(`manifest.kind is not "${MANIFEST_KIND}"`);
  if (!(typeof m.generation === "string" && GENERATION.test(m.generation))) errors.push("manifest.generation is not a plain id (letters, digits, . _ -)");
  if (!(typeof m.created_at === "string" && ISO_WITH_OFFSET.test(m.created_at))) errors.push("manifest.created_at is not ISO 8601 with an offset");
  if (!Array.isArray(m.files)) return { errors: [...errors, "manifest.files is not a list"], manifest: m };
  const listed = m.files.map((f) => f?.name);
  const present = exportFiles(dir);
  for (const f of present) if (!listed.includes(f)) errors.push(`${f} is in the folder but not in the manifest`);
  let segments = 0;
  for (const f of m.files) {
    if (!f || typeof f.name !== "string" || f.name !== basename(f.name) || !f.name.endsWith(FILE_SUFFIX)) { errors.push(`manifest lists ${JSON.stringify(f?.name)}, not an export file name`); continue; }
    if (!present.includes(f.name)) { errors.push(`${f.name} is in the manifest but not in the folder`); continue; }
    const bytes = readFileSync(join(dir, f.name));
    if (bytes.length !== f.bytes) errors.push(`${f.name} is ${bytes.length} bytes, the manifest says ${f.bytes}`);
    const sha = sha256Bytes(bytes);
    if (sha !== f.sha256) errors.push(`${f.name} has SHA-256 ${sha}, the manifest says ${f.sha256}`);
    if (!Number.isInteger(f.segments) || f.segments < 1) errors.push(`${f.name}: manifest segments is not a count`);
    else segments += f.segments;
  }
  if (new Set(listed).size !== listed.length) errors.push("the manifest lists a file twice");
  if ("retracted" in m) errors.push(...retractedErrors(m.retracted, listed));
  if ("retracted_from" in m) {
    // The generation before held what this one dropped, and at most that and everything listed now.
    const own = Array.isArray(m.retracted) ? m.retracted.filter((x) => x?.generation === m.generation).length : 0;
    if (!Number.isInteger(m.retracted_from) || own === 0 || m.retracted_from < own || m.retracted_from > own + m.files.length) {
      errors.push(`manifest.retracted_from is ${JSON.stringify(m.retracted_from)}, not how many recordings the generation before held`);
    }
  }
  if (!m.counts || m.counts.files !== m.files.length || m.counts.segments !== segments) errors.push(`manifest.counts does not add up (files ${m.files.length}, segments ${segments})`);
  return { errors, manifest: m };
}

/** Write manifest.json for a folder of export files (fixtures, and the exporter's reference). */
export function writeGenerationManifest(dir, { generation, now = new Date(), overwrite = false, allowMassRetract = false, retracted = [] }) {
  if (!GENERATION.test(generation ?? "")) throw new Error(`generation ${JSON.stringify(generation)} is not a plain id`);
  const path = join(dir, "manifest.json");
  if (existsSync(path) && !overwrite) throw new Error(`${path} already exists`);
  const files = exportFiles(dir).map((name) => {
    const bytes = readFileSync(join(dir, name));
    let segments = 1;
    try {
      const n = JSON.parse(bytes.toString("utf8"))?.checks?.segments;
      if (Number.isInteger(n) && n > 0) segments = n;
    } catch {
      // an unreadable file still gets listed; the importer rejects it by itself
    }
    return { name, sha256: sha256Bytes(bytes), bytes: bytes.length, segments };
  });
  const m = { format: MANIFEST_FORMAT, kind: MANIFEST_KIND, generation, created_at: nyStamp(now), files, counts: { files: files.length, segments: files.reduce((n, f) => n + f.segments, 0) } };
  if (allowMassRetract) m.allow_mass_retract = true;
  if (retracted.length) m.retracted = retracted;
  writeFileSync(`${path}.tmp`, `${JSON.stringify(m, null, 2)}\n`);
  renameSync(`${path}.tmp`, path);
  return m;
}

// ─── Bill numbers as speech recognition writes them ───────────────────────────

/**
 * Bill numbers joined at the thousands (#177 review): "S10,571" -> "S10571", "10,571A" ->
 * "10571A", so the index and the match see one number, never S10 followed by 571. A number with
 * two separators (1,234,567) or a comma and a space (a list) is left alone. The amendment letter
 * stays on the number ("10571a" in the index; the query asks for the number as a prefix).
 * src/machineTranscripts.ts has the same function for the query side (a test keeps them equal).
 * A thousands group is exactly 3 digits after the comma; a comma after it that does not start
 * another such group ends the number ("Senate Print 10,571, by Senator Smith" is S10571;
 * #177 review, round 3), and the next number of a list may start there ("1,234,5,678" is 1234 and
 * 5678). A count after "in" or "of" that would read as a year stays apart ("in 2,027 homes"; #208).
 * Speech recognition also breaks a number in two right after its bill words: "Senate Print 10,000
 * 167" is 10167, "Assembly number 10 325" is 10325 and "Assembly Bill Number 94 36" or "94-36" is 9436, also
 * before "3" or "30" ("third reading", as it is heard); "S-91-10" and "S10-210" are S9110 and
 * S10210 (never "S1-2025", a year). Joined only there, never in other text.
 */
export function normalizeBillNumbers(text) {
  return String(text)
    .replace(/(?<=^|[^\d,]|\d{3},)(?<!\b(?:in|of|since|from|by|until|through|during)\s+(?=1,9|2,0))(\d{1,2}),(\d{3})(?!\d|,\d{3}(?!\d))/gi, "$1$2")
    .replace(/\b((?:Senate|Assembly)\s+(?:(?:Bill|Print)(?:\s+(?:Number|No\.?))?|Number|No\.?)\s+)(?:(\d{1,2})000 (\d{2,3})|(1\d|\d)(?:,? |-)(\d{3})|(\d{2})(?:,? |-)(?!30,?\s+(?:and|en|in|th))(\d{2}))(?!\d|[.,]\d|%|,?\s+(?!3(?:0|rd)?\b)\d)/gi,
      (_m, words, thousands, rest, a, b, c, d) => words + (thousands ? thousands + rest.padStart(3, "0") : a ? a + b : c + d))
    .replace(/\b((?:Senate|Assembly)\s+)(?:(1\d|\d)-(\d{3})|(\d{2})-(\d{2}))(?=(?:-?[A-Z])?,?\s+(?:calendar\s+(?:(?:number|no\.?)\s+)?\d|rules\s+report\b|an\s+act\b|(?:also\s+)?by\s+(?:Senator|Assembly\s?(?:member|man|woman)|M[rs]s?\b|myself)|(?:M[rs]s?\b|Senator|Committee\s+on)[^;!?]{1,40}?\ban\s+act\b))/gi, (_m, words, a, b, c, d) => words + (a ? a + b : c + d))
    .replace(/(?<![\w-])([SA])-?(\d{1,2})-(\d{1,3})(?=[A-Z]?\b)(?!-)/g, "$1$2$3");
}

// ─── Tables ───────────────────────────────────────────────────────────────────

/** Create the machine-transcript tables when missing (idempotent). Empty until an import. */
export function ensureMachineTranscriptTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS video_sittings (
      sitting_id    TEXT PRIMARY KEY,
      session_year  INTEGER NOT NULL,
      event_date    TEXT NOT NULL,
      calendar_year INTEGER NOT NULL,
      chamber       TEXT NOT NULL CHECK (chamber IN ('senate', 'assembly', 'joint')),
      chambers      TEXT NOT NULL,
      kind          TEXT NOT NULL CHECK (kind IN ('floor', 'committee', 'hearing', 'event')),
      session_type  TEXT NOT NULL CHECK (session_type IN ('regular', 'extraordinary')),
      ordinal       INTEGER NOT NULL,
      term_year     INTEGER,
      fiscal_year   TEXT
    );
    CREATE INDEX IF NOT EXISTS video_sittings_date ON video_sittings (event_date);
    CREATE INDEX IF NOT EXISTS video_sittings_session ON video_sittings (session_year);
    CREATE TABLE IF NOT EXISTS video_recordings (
      source_id    TEXT PRIMARY KEY,
      sitting_id   TEXT NOT NULL REFERENCES video_sittings (sitting_id),
      url          TEXT NOT NULL,
      duration_s   REAL NOT NULL,
      published_at TEXT,
      title        TEXT NOT NULL,
      sha256_audio TEXT
    );
    CREATE INDEX IF NOT EXISTS video_recordings_sitting ON video_recordings (sitting_id);
    CREATE TABLE IF NOT EXISTS machine_transcripts (
      source_id       TEXT PRIMARY KEY REFERENCES video_recordings (source_id),
      label           TEXT NOT NULL CHECK (label = 'machine'),
      kind_of_text    TEXT NOT NULL CHECK (kind_of_text = 'machine transcript'),
      engine          TEXT NOT NULL,
      engine_version  TEXT,
      pipeline_commit TEXT,
      made_at         TEXT NOT NULL,
      language        TEXT NOT NULL,
      chunked         INTEGER NOT NULL,
      content_sha256  TEXT NOT NULL,
      record_sha256   TEXT NOT NULL,
      segments        INTEGER NOT NULL,
      chars           INTEGER NOT NULL,
      generation      TEXT,
      imported_at     TEXT
    );
    CREATE TABLE IF NOT EXISTS machine_transcript_segments (
      seg_id              INTEGER PRIMARY KEY,
      source_id           TEXT NOT NULL REFERENCES machine_transcripts (source_id),
      i                   INTEGER NOT NULL,
      start_s             REAL NOT NULL,
      end_s               REAL NOT NULL,
      text                TEXT NOT NULL,
      text_index          TEXT NOT NULL,
      speaker_label       TEXT,
      speaker_name_guess  TEXT,
      speaker_name_source TEXT,
      speaker_confidence  REAL,
      UNIQUE (source_id, i)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS machine_transcript_fts USING fts5(
      text_index, content='machine_transcript_segments', content_rowid='seg_id'
    );
  `);
  migrateTextIndex(db);
}

/**
 * Bring a database made with this branch's earlier table shape up to date (#177 review, round 3):
 * machine_transcript_segments had no text_index and the index was fts5(text). CREATE ... IF NOT
 * EXISTS leaves such tables as they are, so add the column, fill it with each segment's
 * normalized text, and rebuild the index over it, in one transaction.
 */
function migrateTextIndex(db) {
  const cols = db.prepare("PRAGMA table_info(machine_transcript_segments)").all().map((c) => c.name);
  const ftsCols = db.prepare("PRAGMA table_info(machine_transcript_fts)").all().map((c) => c.name);
  if (cols.includes("text_index") && ftsCols.includes("text_index")) return;
  db.transaction(() => {
    if (!cols.includes("text_index")) {
      db.exec("ALTER TABLE machine_transcript_segments ADD COLUMN text_index TEXT NOT NULL DEFAULT ''");
      const set = db.prepare("UPDATE machine_transcript_segments SET text_index = ? WHERE seg_id = ?");
      for (const r of db.prepare("SELECT seg_id, text FROM machine_transcript_segments").all()) set.run(normalizeBillNumbers(r.text), r.seg_id);
    }
    db.exec(`DROP TABLE IF EXISTS machine_transcript_fts;
      CREATE VIRTUAL TABLE machine_transcript_fts USING fts5(text_index, content='machine_transcript_segments', content_rowid='seg_id');
      INSERT INTO machine_transcript_fts (machine_transcript_fts) VALUES ('rebuild');`);
  })();
}

/** SHA-256 of the whole export as imported (its fields in a fixed order), for the no-op test. */
function recordSha256(rec) {
  const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return createHash("sha256").update(JSON.stringify(sorted({ ...rec, segments: null })), "utf8").digest("hex") + ":" + rec.checks.content_sha256;
}

function sittingRow(rec) {
  const k = rec.data_key;
  return {
    sitting_id: rec.sitting_id, session_year: k.session_year, event_date: k.event_date, calendar_year: k.calendar_year,
    chamber: k.chamber, chambers: k.chambers.join(","), kind: k.kind, session_type: k.session_type,
    ordinal: Number(rec.sitting_id.split(":")[4]), term_year: k.term_year, fiscal_year: k.fiscal_year,
  };
}
const SITTING_COLS = ["sitting_id", "session_year", "event_date", "calendar_year", "chamber", "chambers", "kind", "session_type", "ordinal", "term_year", "fiscal_year"];

/**
 * Import one checked export (inside the caller's transaction). Returns "imported", "unchanged"
 * or "metadata" (the segments were the same; only the recording's details changed). Throws an
 * Error with a plain message when the file conflicts with what is stored (a shared sitting with
 * another key).
 */
function importOne(db, rec, { generation, importedAt }) {
  const recSha = recordSha256(rec);
  const prev = db.prepare("SELECT record_sha256, content_sha256 FROM machine_transcripts WHERE source_id = ?").get(rec.source_id);
  if (prev && prev.record_sha256 === recSha) return "unchanged";

  const sit = sittingRow(rec);
  const have = db.prepare("SELECT * FROM video_sittings WHERE sitting_id = ?").get(sit.sitting_id);
  if (have && SITTING_COLS.some((c) => have[c] !== sit[c])) {
    const others = db.prepare("SELECT COUNT(*) AS n FROM video_recordings WHERE sitting_id = ? AND source_id <> ?").get(sit.sitting_id, rec.source_id).n;
    if (others > 0) {
      const diff = SITTING_COLS.filter((c) => have[c] !== sit[c]).map((c) => `${c} ${JSON.stringify(have[c])} vs ${JSON.stringify(sit[c])}`).join(", ");
      throw new Error(`sitting ${sit.sitting_id} is already stored from another recording with a different data key (${diff})`);
    }
  }
  db.prepare(`INSERT INTO video_sittings (${SITTING_COLS.join(", ")}) VALUES (${SITTING_COLS.map((c) => `@${c}`).join(", ")})
    ON CONFLICT (sitting_id) DO UPDATE SET ${SITTING_COLS.slice(1).map((c) => `${c} = excluded.${c}`).join(", ")}`).run(sit);
  const m = rec.media;
  db.prepare(`INSERT INTO video_recordings (source_id, sitting_id, url, duration_s, published_at, title, sha256_audio) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id) DO UPDATE SET sitting_id = excluded.sitting_id, url = excluded.url, duration_s = excluded.duration_s,
      published_at = excluded.published_at, title = excluded.title, sha256_audio = excluded.sha256_audio`)
    .run(rec.source_id, rec.sitting_id, m.url, m.duration_s, m.published_at, m.title, m.sha256_audio);
  const a = rec.asr;
  db.prepare(`INSERT INTO machine_transcripts (source_id, label, kind_of_text, engine, engine_version, pipeline_commit, made_at, language, chunked,
      content_sha256, record_sha256, segments, chars, generation, imported_at) VALUES (?, 'machine', 'machine transcript', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_id) DO UPDATE SET engine = excluded.engine, engine_version = excluded.engine_version, pipeline_commit = excluded.pipeline_commit,
      made_at = excluded.made_at, language = excluded.language, chunked = excluded.chunked, content_sha256 = excluded.content_sha256,
      record_sha256 = excluded.record_sha256, segments = excluded.segments, chars = excluded.chars, generation = excluded.generation,
      imported_at = excluded.imported_at`)
    .run(rec.source_id, a.engine, a.engine_version, a.pipeline_commit, a.made_at, a.language, a.chunked ? 1 : 0,
      rec.checks.content_sha256, recSha, rec.checks.segments, rec.checks.chars, generation, importedAt);
  // A recording that moved to another sitting leaves no empty sitting behind.
  db.prepare("DELETE FROM video_sittings WHERE sitting_id NOT IN (SELECT sitting_id FROM video_recordings)").run();

  if (prev && prev.content_sha256 === rec.checks.content_sha256) return "metadata";
  // Replace the segments, keeping the external-content index in step: old rows out by their text.
  const old = db.prepare("SELECT seg_id, text_index FROM machine_transcript_segments WHERE source_id = ?").all(rec.source_id);
  const unindex = db.prepare("INSERT INTO machine_transcript_fts (machine_transcript_fts, rowid, text_index) VALUES ('delete', ?, ?)");
  for (const o of old) unindex.run(o.seg_id, o.text_index);
  db.prepare("DELETE FROM machine_transcript_segments WHERE source_id = ?").run(rec.source_id);
  const ins = db.prepare(`INSERT INTO machine_transcript_segments (source_id, i, start_s, end_s, text, text_index, speaker_label, speaker_name_guess, speaker_name_source, speaker_confidence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const index = db.prepare("INSERT INTO machine_transcript_fts (rowid, text_index) VALUES (?, ?)");
  for (const s of rec.segments) {
    const sp = s.speaker;
    const norm = normalizeBillNumbers(s.text);
    const r = ins.run(rec.source_id, s.i, s.start_s, s.end_s, s.text, norm, sp.label, sp.name_guess, sp.name_source, sp.confidence);
    index.run(r.lastInsertRowid, norm);
  }
  return "imported";
}

/** Remove one recording's machine transcript (inside the caller's transaction): its segments and
 * their index entries, the transcript, the recording, and its sitting when no recording is left. */
function removeOne(db, sourceId) {
  const old = db.prepare("SELECT seg_id, text_index FROM machine_transcript_segments WHERE source_id = ?").all(sourceId);
  const unindex = db.prepare("INSERT INTO machine_transcript_fts (machine_transcript_fts, rowid, text_index) VALUES ('delete', ?, ?)");
  for (const o of old) unindex.run(o.seg_id, o.text_index);
  db.prepare("DELETE FROM machine_transcript_segments WHERE source_id = ?").run(sourceId);
  db.prepare("DELETE FROM machine_transcripts WHERE source_id = ?").run(sourceId);
  db.prepare("DELETE FROM video_recordings WHERE source_id = ?").run(sourceId);
  db.prepare("DELETE FROM video_sittings WHERE sitting_id NOT IN (SELECT sitting_id FROM video_recordings)").run();
}

/** The exporter's reasons for retracted recordings: unexportable.json beside the generation folder
 * (lane 4's format: { retracted: [{ source_id, reason }] }). Empty when absent or unreadable; a
 * reason only, never what decides a retraction. */
function retractionReasons(dir) {
  try {
    const u = JSON.parse(readFileSync(join(dir, "..", "unexportable.json"), "utf8"));
    const out = new Map();
    for (const x of Array.isArray(u?.retracted) ? u.retracted : []) {
      if (x && typeof x.source_id === "string" && typeof x.reason === "string") out.set(x.source_id, x.reason.slice(0, 200));
    }
    return out;
  } catch {
    return new Map();
  }
}

/**
 * Import a folder of export files into an open database. The folder's manifest.json must verify
 * (verifyGeneration); otherwise nothing is written and `refused` lists why. Each file is then
 * checked and imported in its own transaction: a bad file is rejected whole (its earlier rows, if
 * any, are kept) and the others go on.
 *
 * A generation is cumulative (docs/machine-transcripts-transport.md): it lists every recording the
 * exporter can vouch for. A recording stored from an earlier generation and missing from this one
 * was retracted, and is removed (#177 review): its reason comes from the exporter's
 * unexportable.json beside the folder when there, else "not in generation <id>". So a generation
 * older than the one already imported is refused whole: it would retract newer records.
 * Returns { refused, generation, imported: [], unchanged: [], metadata: [], retracted: [{ source_id, reason }],
 * rejected: [{ file, errors }] }.
 */
export function importDirectory(db, dir, { now = new Date() } = {}) {
  const out = { refused: null, generation: null, imported: [], unchanged: [], metadata: [], retracted: [], rejected: [] };
  const gen = verifyGeneration(dir);
  if (gen.errors.length) {
    out.refused = gen.errors;
    return out;
  }
  const hasState = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
  const lastCreated = hasState ? db.prepare("SELECT value FROM sync_state WHERE key = 'machine_transcripts_created_at'").get()?.value : null;
  const made = Date.parse(gen.manifest.created_at);
  if (lastCreated && made < Date.parse(lastCreated)) {
    out.refused = [`generation ${gen.manifest.generation} (made ${gen.manifest.created_at}) is older than the generation already imported (made ${lastCreated}); importing it would retract newer records`];
    return out;
  }
  // What this cumulative generation would retract, decided before anything is written.
  const listed = new Set(gen.manifest.files.map((f) => f.name));
  const hasStore = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_transcripts'").get();
  const stored = hasStore ? db.prepare("SELECT source_id FROM machine_transcripts ORDER BY source_id").all().map((r) => r.source_id) : [];
  const toRemove = stored.filter((id) => !listed.has(exportFileName(id)));
  // Stored recordings but no saved date (an import cut short, or a corpus whose sync_state was lost):
  // what is stored still says how old the generation can be. Older than a stored transcript, or than
  // the day in a stored generation's name, is refused; on that same day only when it would retract.
  if (!lastCreated && stored.length) {
    const rows = db.prepare("SELECT DISTINCT made_at, generation FROM machine_transcripts").all();
    const day = nyStamp(new Date(made)).slice(0, 10);
    const days = rows.map((r) => /^mt-(\d{4}-\d{2}-\d{2})-/.exec(r.generation ?? "")?.[1]).filter(Boolean).sort();
    const last = days.at(-1) ?? "";
    if (rows.some((r) => Date.parse(r.made_at) > made) || day < last || (day === last && toRemove.length > 0)) {
      out.refused = [`generation ${gen.manifest.generation} (made ${gen.manifest.created_at}) is not newer than the recordings already stored${last ? ` (generation of ${last})` : ""}, whose own date is not known; importing it could retract newer records`];
      return out;
    }
  }
  // Same time as the one imported: fine when it retracts nothing (a repeat import); refused when it
  // would retract, since it cannot be shown newer (#177 review, round 3).
  if (lastCreated && made === Date.parse(lastCreated) && toRemove.length > 0) {
    out.refused = [`generation ${gen.manifest.generation} (made ${gen.manifest.created_at}) is not newer than the generation already imported (made ${lastCreated}); it would retract ${toRemove.length} recording(s)`];
    return out;
  }
  // Mass retraction guard, the exporter's own rule (pipeline/audio/export_transcripts.py
  // is_mass_retract; docs/machine-transcripts-transport.md, "Retraction"; #177 review, round 3):
  // an empty generation after stored recordings, or one dropping 2 or more AND (more than 5 or more
  // than 20% of the stored ones), is refused unless its manifest says "allow_mass_retract": true
  // (the operator's explicit choice). One recording dropping never needs the flag.
  // The exporter counts what each generation drops from the one before. This corpus may have missed
  // some, so a drop the manifest's "retracted" list puts in an earlier generation (it passed the
  // exporter's guard there) is not counted again (#209). Any other drop counts, and an empty
  // generation is always refused.
  // What this generation itself dropped is measured against the set it was dropped from
  // ("retracted_from"), which can be bigger than what this corpus holds.
  const list = gen.manifest.retracted ?? [];
  const from = gen.manifest.retracted_from;
  const own = from === undefined ? [] : list.filter((x) => x.generation === gen.manifest.generation).map((x) => x.source_id);
  const earlier = new Set(list.filter((x) => x.generation !== gen.manifest.generation).map((x) => x.source_id).concat(own));
  const counted = toRemove.filter((id) => !earlier.has(id));
  if (gen.manifest.allow_mass_retract !== true && own.length && isMassRetract(own.length, from, gen.manifest.files.length)) {
    out.refused = [`generation ${gen.manifest.generation} drops ${own.length} of the ${from} recordings of the generation before it (2 or more, and more than ${MASS_RETRACT_MAX} or more than ${MASS_RETRACT_PERCENT}%). The exporter sets "allow_mass_retract": true in the manifest when this is meant`];
    return out;
  }
  if (gen.manifest.allow_mass_retract !== true && isMassRetract(counted.length, stored.length, gen.manifest.files.length)) {
    out.refused = [gen.manifest.files.length === 0
      ? `generation ${gen.manifest.generation} is an empty generation (no files); it would remove all ${stored.length} stored recordings. The exporter sets "allow_mass_retract": true in the manifest when this is meant`
      : `generation ${gen.manifest.generation} would remove ${counted.length} of ${stored.length} stored recordings${counted.length < toRemove.length ? ` (besides ${toRemove.length - counted.length} the manifest accounts for)` : ""} (2 or more, and more than ${MASS_RETRACT_MAX} or more than ${MASS_RETRACT_PERCENT}%). The exporter sets "allow_mass_retract": true in the manifest when this is meant`];
    return out;
  }
  out.generation = gen.manifest.generation;
  ensureMachineTranscriptTables(db);
  const importedAt = nyStamp(now);
  for (const f of gen.manifest.files) {
    let rec;
    try {
      rec = JSON.parse(readFileSync(join(dir, f.name), "utf8"));
    } catch (err) {
      out.rejected.push({ file: f.name, errors: [`not JSON: ${err.message}`] });
      continue;
    }
    const v = validateExport(rec, { fileName: f.name });
    if (v.errors.length) {
      out.rejected.push({ file: f.name, errors: v.errors });
      continue;
    }
    try {
      const what = db.transaction(() => importOne(db, rec, { generation: out.generation, importedAt }))();
      out[what].push(f.name);
    } catch (err) {
      out.rejected.push({ file: f.name, errors: [err.message] });
    }
  }
  // Retract what this cumulative generation no longer lists. A file listed but rejected keeps its
  // earlier rows (above); only a recording the manifest does not name at all is removed.
  const reasons = retractionReasons(dir);
  for (const { source_id } of db.prepare("SELECT source_id FROM machine_transcripts ORDER BY source_id").all()) {
    if (listed.has(exportFileName(source_id))) continue;
    db.transaction(() => removeOne(db, source_id))();
    out.retracted.push({ source_id, reason: reasons.get(source_id) ?? `not in generation ${out.generation}` });
  }
  const changed = out.imported.length || out.metadata.length || out.retracted.length;
  // A newer generation's date is saved even when nothing changed, so an older one after it is
  // still refused (#177 review, round 3). A repeat import writes nothing.
  const newer = !lastCreated || made > Date.parse(lastCreated);
  if (changed || newer) {
    db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
    const set = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value");
    db.transaction(() => {
      if (newer) {
        set.run("machine_transcripts_generation", out.generation);
        set.run("machine_transcripts_created_at", gen.manifest.created_at);
      }
      if (!changed) return;
      set.run("machine_transcripts_imported_at", importedAt);
      set.run("machine_transcripts_count", String(db.prepare("SELECT COUNT(*) AS n FROM machine_transcripts").get().n));
      const cur = db.prepare("SELECT value FROM sync_state WHERE key = 'schema_version'").get()?.value;
      if (!cur || Number(cur) < SCHEMA_VERSION) set.run("schema_version", String(SCHEMA_VERSION));
    })();
  }
  return out;
}

