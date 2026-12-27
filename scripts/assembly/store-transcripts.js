/**
 * scripts/assembly/store-transcripts.js
 *
 * Assembly floor transcripts in the local corpus (#97, part of #85). The Open Legislation API has
 * none (transcripts_floor.html: "Assembly transcripts are not available at this time"); the
 * Assembly publishes each day as a file on www2.assembly.state.ny.us:
 *   https://www2.assembly.state.ny.us/write/upload/transcripts/<session>/<M-D-YY>.html (and .pdf)
 *
 * File names are discovered ONLY from links on nyassembly.gov bill pages (the "Chamber
 * Video/Transcript" section, parseBillPage(...).transcripts). Nothing here guesses a file name or
 * reads a directory listing. Two tables:
 *
 *   assembly_transcripts        one row per file: where it is, its date (from the file name: the
 *                               header date inside a file can be wrong, so it is kept apart as
 *                               header_date), and, once read, its ETag, size, the bills taken up
 *                               (anchors_json) and, when the corpus keeps transcript text
 *                               (sync_state include_transcript_text = "1"), its text.
 *   assembly_transcript_bills   one row per mention of a bill in a file: from the bill page
 *                               (source 'bill-page', with the Granicus video link and its time
 *                               stamp, stored as links, never fetched) or from the bill's anchor in
 *                               the file (source 'transcript-anchor', with its place in the text).
 *
 * The bill-page reader (#95, scripts/fetch-assembly-bills.js) calls storeAssemblyTranscriptLinks
 * once per bill page it reads; scripts/fetch-assembly-transcripts.js then reads the linked files.
 */

import { decodeEntities, dropNonContent } from "./html.js";
import { transcriptFileInfo } from "./parse/bill.js";
import { nyDate, sessionYearOf } from "../lib/session-clock.js";

/** The `transcript-anchor` and `bill-page` rows' source names. */
export const SOURCE_BILL_PAGE = "bill-page";
export const SOURCE_TRANSCRIPT_ANCHOR = "transcript-anchor";

const ensured = new WeakSet();

/** Create the two tables and their indexes if they are missing (idempotent). */
export function ensureAssemblyTranscriptTables(db) {
  if (ensured.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS assembly_transcripts (
      session       INTEGER NOT NULL,
      file_name     TEXT NOT NULL,
      date          TEXT NOT NULL,
      header_date   TEXT,
      html_url      TEXT NOT NULL,
      pdf_url       TEXT,
      linked_at     TEXT,
      etag          TEXT,
      last_modified TEXT,
      fetched_at    TEXT,
      checked_at    TEXT,
      byte_size     INTEGER,
      has_text      INTEGER NOT NULL DEFAULT 0,
      text          TEXT,
      anchors_json  TEXT,
      last_error    TEXT,
      PRIMARY KEY (session, file_name)
    );
    CREATE INDEX IF NOT EXISTS assembly_transcripts_date ON assembly_transcripts (date);
    CREATE TABLE IF NOT EXISTS assembly_transcript_bills (
      print_no     TEXT NOT NULL,
      session      INTEGER NOT NULL,
      file_name    TEXT NOT NULL,
      source       TEXT NOT NULL,
      seq          INTEGER NOT NULL,
      anchor       TEXT,
      text_offset  INTEGER,
      video_url    TEXT,
      video_offset TEXT,
      read_at      TEXT,
      PRIMARY KEY (print_no, session, file_name, source, seq)
    );
    CREATE INDEX IF NOT EXISTS assembly_transcript_bills_file ON assembly_transcript_bills (session, file_name);
    CREATE TABLE IF NOT EXISTS assembly_transcript_link_quarantine (
      print_no  TEXT NOT NULL,
      session   INTEGER NOT NULL,
      html_url  TEXT NOT NULL,
      reason    TEXT NOT NULL,
      first_seen_at TEXT,
      last_seen_at  TEXT,
      PRIMARY KEY (print_no, session, html_url)
    );
  `);
  ensured.add(db);
}

/**
 * The print number the corpus keys a bill on: its letter and number with no zero padding and no
 * amendment letter, as the Open Legislation API writes a base print number (A06453 -> A6453,
 * "a 11560b" -> A11560). Null when it is not a letter followed by digits.
 */
export function basePrintNo(printNo) {
  const m = /^([A-Z])\.?\s*0*(\d{1,5})[A-Z]?$/.exec(String(printNo ?? "").replace(/\s+/g, "").toUpperCase());
  return m ? `${m[1]}${m[2] === "" ? "0" : m[2]}` : null;
}

/**
 * The bill an anchor's clerk line names, as a base print number. parseFloorTranscript reads
 * "Assembly No. A11560"; the files also say "Assembly No. 10207-A" (no letter before the number)
 * and "Senate No. S09907" (a Senate bill the Assembly takes up), seen in 2025/6-4-26.html on
 * 2026-12-13. Resolutions ("ASSEMBLY RESOLUTION NO. 1573") are not bills: null.
 */
export function anchorPrintNo(a) {
  const given = basePrintNo(a?.printNo);
  if (given) return given;
  const m = /\b(Assembly|Senate)\s+No\.\s*([AS])?\s*0*(\d{1,5})\b/i.exec(String(a?.line ?? ""));
  return m ? `${m[1][0].toUpperCase()}${m[3]}` : null;
}

/** A transcript URL without its #fragment (the anchor or the PDF search). */
const bare = (url) => (url ? String(url).replace(/#.*$/, "") : null);

/** The html URL for a file, on https (the bill page links the html on https and the PDF on http). */
function htmlUrlFor(info, given) {
  const u = bare(given);
  if (u && /\.html?$/i.test(u)) return u.replace(/^http:/i, "https:");
  return `https://www2.assembly.state.ny.us/write/upload/transcripts/${info.session}/${info.fileName}.html`;
}

const insertFile = (db) => db.prepare(`
  INSERT INTO assembly_transcripts (session, file_name, date, html_url, pdf_url, linked_at)
  VALUES (@session, @file_name, @date, @html_url, @pdf_url, @linked_at)
  ON CONFLICT(session, file_name) DO UPDATE SET
    pdf_url = COALESCE(assembly_transcripts.pdf_url, excluded.pdf_url),
    linked_at = excluded.linked_at
`);

/**
 * Store the Chamber Video/Transcript links from one bill page (#95 calls this once per bill page
 * read). `transcripts` is parseBillPage(html).transcripts: [{ day, date, session, anchor, htmlUrl,
 * pdfUrl, videoUrl, videoOffset }] (null or [] when the page had no such links). It records each
 * linked file (so scripts/fetch-assembly-transcripts.js reads it) and replaces this bill's
 * bill-page rows, so reading a page again changes nothing. A row with no transcript links at all
 * is skipped. Video links are stored as links only, never fetched. Idempotent.
 *
 * Each link is checked before it replaces anything (#202, M5): the file's session folder must be
 * the bill's session, the file's date must be a real date in that Legislature's two calendar
 * years, the HTML and PDF links must name the same file, and a link naming no file is unreadable. A
 * link that fails is not stored; it goes to assembly_transcript_link_quarantine with the reason,
 * for a person to look at. When the page has links and none passes, the bill's earlier links are
 * kept, never wiped by a bad page; so are they when the page has rows but no link it recognizes. A
 * page with no rows still clears them.
 *
 * @param {import("better-sqlite3").Database} db
 * @param {string} printNo   the bill's print number as the page gives it (A11560, A06453, S06953)
 * @param {number} session   the bill's session (odd year)
 * @param {Array<{ anchor?: string|null, htmlUrl?: string|null, pdfUrl?: string|null,
 *                 videoUrl?: string|null, videoOffset?: string|null }>|null} transcripts
 * @param {string} readAt    when the bill page was read (ISO 8601)
 * @returns {{ files: number, links: number, quarantined: number }}
 */
export function storeAssemblyTranscriptLinks(db, printNo, session, transcripts, readAt) {
  ensureAssemblyTranscriptTables(db);
  const pn = basePrintNo(printNo);
  if (!pn) throw new Error(`storeAssemblyTranscriptLinks: not a print number: ${printNo}`);
  if (!Number.isInteger(session)) throw new Error(`storeAssemblyTranscriptLinks: session must be a year, got ${session}`);
  const sess = sessionYearOf(session);
  const upsert = insertFile(db);
  const del = db.prepare("DELETE FROM assembly_transcript_bills WHERE print_no = ? AND session = ? AND source = ?");
  const ins = db.prepare(`
    INSERT INTO assembly_transcript_bills (print_no, session, file_name, source, seq, anchor, video_url, video_offset, read_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const quarantine = db.prepare(`
    INSERT INTO assembly_transcript_link_quarantine (print_no, session, html_url, reason, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(print_no, session, html_url) DO UPDATE SET reason = excluded.reason, last_seen_at = excluded.last_seen_at
  `);
  const run = db.transaction(() => {
    const good = [];
    let quarantined = 0;
    for (const t of transcripts ?? []) {
      const given = [t?.htmlUrl, t?.pdfUrl, t?.otherUrl].filter((u) => typeof u === "string" && u.trim());
      if (given.length === 0) continue; // a row with no transcript links at all
      // The whole path must be a transcript file ("/transcripts/2027/1-6-27.html"), nothing after it.
      const infos = given.map((u) => (/\/transcripts\/\d{4}\/\d{1,2}-\d{1,2}-\d{2}\.(?:html?|pdf)$/i.test(bare(u) ?? "") ? transcriptFileInfo(u) : null));
      const info = infos.find(Boolean) ?? null;
      let reason = null;
      if (infos.some((i) => !i)) reason = "unreadable link: names no transcript file (M-D-YY in a session folder)";
      else if (infos.length === 2 && (infos[0].session !== infos[1].session || infos[0].fileName !== infos[1].fileName)) {
        reason = `session mismatch: the HTML and PDF links name different files (${infos[0].session}/${infos[0].fileName}, ${infos[1].session}/${infos[1].fileName})`;
      } else reason = linkMismatch(info, sess);
      if (reason) {
        quarantine.run(pn, sess, bare(given[0]), reason, readAt, readAt);
        quarantined++;
      } else good.push({ t, info });
    }
    // A page whose links all mismatch keeps the earlier links (never wiped by a bad page), and so
    // does a page with rows but no transcript link it can recognize (a changed link format;
    // #177 review, round 3). Only a page with no rows at all clears them.
    if (good.length === 0 && (quarantined > 0 || (transcripts ?? []).length > 0)) return { files: 0, links: 0, quarantined };
    del.run(pn, sess, SOURCE_BILL_PAGE);
    const files = new Set();
    const seqs = new Map();
    let links = 0;
    for (const { t, info } of good) {
      upsert.run({
        session: info.session,
        file_name: info.fileName,
        date: info.date,
        html_url: htmlUrlFor(info, t.htmlUrl),
        pdf_url: bare(t.pdfUrl),
        linked_at: readAt,
      });
      files.add(`${info.session}/${info.fileName}`);
      const seq = seqs.get(info.fileName) ?? 0;
      seqs.set(info.fileName, seq + 1);
      ins.run(pn, sess, info.fileName, SOURCE_BILL_PAGE, seq, t.anchor ?? null, t.videoUrl ?? null, t.videoOffset ?? null, readAt);
      links++;
    }
    return { files: files.size, links, quarantined };
  });
  return run();
}

/**
 * Why a linked file cannot belong to a bill of session `sess` (odd year), or null when it can:
 * its session folder must be `sess`, and its date (from the file name) must fall in that
 * Legislature's two calendar years.
 *
 * @param {{ session: number, date: string, fileName: string }} info  transcriptFileInfo's answer
 * @param {number} sess
 * @returns {string|null}
 */
export function linkMismatch(info, sess) {
  const d = new Date(`${info.date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== info.date) return `the file name's date ${info.date} is not a real date`;
  if (info.session !== sess) return `session mismatch: the file is in the ${info.session} folder, the bill is of session ${sess}`;
  const year = Number(info.date.slice(0, 4));
  if (year !== sess && year !== sess + 1) return `session mismatch: the file's date ${info.date} is outside the ${sess}-${sess + 1} Legislature`;
  return null;
}

/**
 * A transcript file as plain text, and where each bill anchor falls in it. Lines keep their
 * order; the page's 16-space left margin and the blank line after every line are dropped, so a
 * day's file of about 970,000 characters keeps about 730,000. `offsets[i]` is the character
 * offset of the i-th `<a name="...">` in the file, in the order parseFloorTranscript lists them.
 *
 * @param {string} html
 * @returns {{ text: string, offsets: number[] }}
 */
export function transcriptText(html) {
  let i = 0;
  const marked = dropNonContent(html).replace(/<a\s+name=["']?[^"'\s>]+["']?\s*>\s*<\/a>/gi, () => `\u0000${i++}\u0000`);
  const raw = decodeEntities(marked.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""))
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t ]+$/g, "").replace(/^ {1,16}/, ""))
    .filter((l) => l !== "")
    .join("\n")
    .trim();
  const offsets = [];
  let text = "";
  let last = 0;
  const re = /\u0000(\d+)\u0000/g;
  let m;
  while ((m = re.exec(raw))) {
    text += raw.slice(last, m.index);
    offsets[Number(m[1])] = text.length;
    last = m.index + m[0].length;
  }
  text += raw.slice(last);
  return { text, offsets };
}

/**
 * Store one transcript file after it was read and parsed: its metadata, its anchors (each with its
 * place in the text) and, when `keepText`, its text; and replace the file's transcript-anchor rows.
 * Nothing is written for a file that failed to parse: call this only with a parse in hand.
 *
 * @param {import("better-sqlite3").Database} db
 * @param {{ url: string, parsed: ReturnType<typeof import("./parse/transcript.js").parseFloorTranscript>,
 *           html: string, etag: string|null, lastModified: string|null, fetchedAt: string,
 *           keepText: boolean }} f
 * @returns {{ anchors: number, bills: number }}
 */
export function storeAssemblyTranscriptFile(db, f) {
  ensureAssemblyTranscriptTables(db);
  const { parsed } = f;
  const { text, offsets } = transcriptText(f.html);
  const anchors = parsed.anchors.map((a, i) => ({ anchor: a.anchor, printNo: anchorPrintNo(a), line: a.line, textOffset: offsets[i] ?? null }));
  const run = db.transaction(() => {
    insertFile(db).run({
      session: parsed.session,
      file_name: parsed.fileName,
      date: parsed.date,
      html_url: bare(f.url).replace(/^http:/i, "https:"),
      pdf_url: null,
      linked_at: null,
    });
    db.prepare(`
      UPDATE assembly_transcripts SET
        date = @date, header_date = @header_date, etag = @etag, last_modified = @last_modified,
        fetched_at = @fetched_at, checked_at = @fetched_at, byte_size = @byte_size,
        has_text = @has_text, text = @text, anchors_json = @anchors_json, last_error = NULL,
        linked_at = COALESCE(linked_at, @fetched_at)
      WHERE session = @session AND file_name = @file_name
    `).run({
      session: parsed.session,
      file_name: parsed.fileName,
      date: parsed.date,
      header_date: parsed.headerDate,
      etag: f.etag,
      last_modified: f.lastModified,
      fetched_at: f.fetchedAt,
      byte_size: Buffer.byteLength(f.html, "utf8"),
      has_text: f.keepText ? 1 : 0,
      text: f.keepText ? text : null,
      anchors_json: JSON.stringify(anchors),
    });
    db.prepare("DELETE FROM assembly_transcript_bills WHERE session = ? AND file_name = ? AND source = ?")
      .run(parsed.session, parsed.fileName, SOURCE_TRANSCRIPT_ANCHOR);
    const ins = db.prepare(`
      INSERT INTO assembly_transcript_bills (print_no, session, file_name, source, seq, anchor, text_offset, read_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // A bill can be taken up twice in a day (A11560 in 2025/6-4-26): each mention is its own row.
    const seqs = new Map();
    let bills = 0;
    for (const a of anchors) {
      const pn = basePrintNo(a.printNo);
      if (!pn) continue; // a resolution, or a clerk line naming no bill: kept in anchors_json only
      const seq = seqs.get(pn) ?? 0;
      seqs.set(pn, seq + 1);
      ins.run(pn, parsed.session, parsed.fileName, SOURCE_TRANSCRIPT_ANCHOR, seq, a.anchor, a.textOffset, f.fetchedAt);
      bills++;
    }
    return { anchors: anchors.length, bills };
  });
  return run();
}

/** A 304 (or any check that found the file unchanged): record when it was checked. */
export function markAssemblyTranscriptChecked(db, session, fileName, checkedAt) {
  ensureAssemblyTranscriptTables(db);
  db.prepare("UPDATE assembly_transcripts SET checked_at = ?, last_error = NULL WHERE session = ? AND file_name = ?").run(checkedAt, session, fileName);
}

/** A read or parse that failed: record why, so the next run tries again and a person can see it. */
export function markAssemblyTranscriptError(db, session, fileName, message, at) {
  ensureAssemblyTranscriptTables(db);
  db.prepare("UPDATE assembly_transcripts SET last_error = ?, checked_at = ? WHERE session = ? AND file_name = ?").run(String(message).slice(0, 500), at, session, fileName);
}

/**
 * The files to read this run: every linked file not yet read, oldest date first, then (when
 * `revalidateDays` > 0) files dated within that many days of `today` (the New York day, never the UTC one) that were read before, so a
 * transcript the Assembly posts again or corrects is picked up (asked with If-None-Match: an
 * unchanged file costs a 304 and no body).
 *
 * @returns {{ session: number, file_name: string, date: string, html_url: string, etag: string|null,
 *             last_modified: string|null, fetched_at: string|null }[]}
 */
export function transcriptsToRead(db, { revalidateDays = 0, today = nyDate(), limit = 200 } = {}) {
  ensureAssemblyTranscriptTables(db);
  const fresh = db.prepare(`
    SELECT session, file_name, date, html_url, etag, last_modified, fetched_at FROM assembly_transcripts
    WHERE fetched_at IS NULL ORDER BY date, file_name LIMIT ?
  `).all(limit);
  if (revalidateDays <= 0 || fresh.length >= limit) return fresh;
  const since = new Date(Date.parse(`${today}T00:00:00Z`) - revalidateDays * 86_400_000).toISOString().slice(0, 10);
  const again = db.prepare(`
    SELECT session, file_name, date, html_url, etag, last_modified, fetched_at FROM assembly_transcripts
    WHERE fetched_at IS NOT NULL AND date >= ? ORDER BY date, file_name LIMIT ?
  `).all(since, limit - fresh.length);
  return [...fresh, ...again];
}
