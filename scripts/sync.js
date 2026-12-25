#!/usr/bin/env node
/**
 * scripts/sync.js
 *
 * Incremental sync for the nys-openlegislation-mcp local corpus.
 * Fetches only records that changed since the last sync, from every update feed the API has
 * (4.0.0, #75):
 *   /updates                     bills, agendas, calendars (the aggregate feed)
 *   /laws/updates?detail=true    changed law documents: each law's tree is fetched again, and,
 *                                on a copy built with --include-law-text, each changed document
 *   /laws/tree/updates           laws whose structure changed: that tree is fetched again
 *   /laws/repealed               repeals: law_sections.repealed_date is set
 *   /transcripts/updates         floor transcripts: each one is fetched again (its text kept only
 *                                on a copy built with --include-transcript-text)
 *   /hearings/updates            hearing transcripts: the same
 * Members and committees have no feed; fetch-data.js downloads them again.
 *
 * For each type whose feed had no failed item, and whose window follows on from the type's
 * previous date, it writes sync_state.fresh_at_<type> (scripts/lib/freshness.js). The watermark,
 * last_synced_at, advances only when every feed worked, so a failed window is read again.
 * Run nightly via cron.
 *
 * Usage:
 *   NYS_LEGISLATION_API_KEY=your-key node scripts/sync.js [options]
 *
 * Options:
 *   --from=YYYY-MM-DDTHH:MM:SS   Override the start, in New York local time (default: last_synced_at from DB)
 *   --delay-ms=N                  Extra pause after each API call in ms (default: 150). Requests
 *                                 are also paced by scripts/lib/api-client.js: one at a time, at
 *                                 least NYS_API_MIN_INTERVAL_MS apart (default 500)
 *   --dry-run                     Print what would be synced without writing to DB
 */

import { existsSync } from "fs";
import { START_OFFSET, nextOffset, isLastPage, basePrintNo } from "./lib/api-helpers.js";
import { backfillMemberFullNames } from "./lib/members.js";
import { nyStamp, nyWallTime, nyWallToInstant, parseStoredSyncTime, rangeEnd, resolveFrom } from "./lib/ny-time.js";
import { createApiClient } from "./lib/api-client.js";
import { ensureDetailLevel } from "./lib/detail-level.js";
import { flattenLawTree } from "./lib/law-tree.js";
import { SCHEMA_VERSION, ensureColumn } from "./lib/corpus-schema.js";
import { ensureAssemblyTables } from "./lib/assembly-store.js";
import { ensureAssemblyTranscriptTables } from "./assembly/store-transcripts.js";
import { SYNCED_TYPES, freshAtKey, typeDate } from "./lib/freshness.js";
import { ensureAssemblySchema } from "./lib/assembly-site-store.js";
import { ensureMachineTranscriptTables } from "./lib/machine-transcripts.js";
import { ensureAssemblyCaptionTables } from "./lib/assembly-captions.js";

let Database;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  console.error(
    "Error: better-sqlite3 is not installed or failed to build on this machine.\n" +
      "The corpus scripts require it: npm install better-sqlite3"
  );
  process.exit(1);
}
import { fileURLToPath } from "url";
import { dirname, join } from "path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "..", "data");
const DB_PATH = process.env.NYS_CORPUS_DB ?? join(DATA_DIR, "corpus.db");

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const getArg = (prefix) => args.find((a) => a.startsWith(prefix))?.split("=")[1];
const DELAY_MS = parseInt(getArg("--delay-ms=") ?? "150");
const DRY_RUN = args.includes("--dry-run");
const FROM_OVERRIDE = getArg("--from=");

const API_KEY = process.env.NYS_LEGISLATION_API_KEY;
if (!API_KEY) {
  console.error("Error: NYS_LEGISLATION_API_KEY environment variable is not set.");
  process.exit(1);
}

if (!existsSync(DB_PATH)) {
  console.error(`Error: Corpus database not found at ${DB_PATH}`);
  console.error("Run fetch-data.js first to build the initial corpus.");
  process.exit(1);
}

// ─── DB setup ─────────────────────────────────────────────────────────────────

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");

// Read sync config
const syncState = Object.fromEntries(
  db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value])
);

const INCLUDE_LAW_TEXT = syncState.include_law_text === "1";
const INCLUDE_TRANSCRIPT_TEXT = syncState.include_transcript_text === "1";

// The API reads every time as New York local time with no offset, and ignores an offset it is
// sent (conventions.html, "Dates and times"). Each range ends at New York now minus 2 minutes,
// and that end, stored with its offset, is the next range's start (keeping_up.html). A stored
// value with no zone was written by a version before 3.0.0 as UTC with its Z cut off, and is
// read as UTC: see scripts/lib/ny-time.js.
let fromDateTime;
try {
  fromDateTime = resolveFrom(FROM_OVERRIDE, syncState.last_synced_at);
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
const rangeEndInstant = rangeEnd();
const toDateTime = nyWallTime(rangeEndInstant); // New York wall time, as the API wants it

// ─── Helpers ──────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Every request goes through the shared client (#87): one at a time, paced, 429/503 retried,
// the key kept out of every message. It throws ApiError on a non-2xx answer or success: false.
const api = createApiClient({ apiKey: API_KEY });

async function apiFetch(path, params = {}) {
  const data = await api.get(path, params);
  // Top-level `total` is the full match count; result.size is just the page size.
  return { result: data.result, total: data.total ?? null };
}

// ─── Upsert statements ────────────────────────────────────────────────────────

// Ensure schema additions exist on older corpora (cheap, idempotent).
ensureColumn(db, "bills", "active_version", "TEXT");
ensureColumn(db, "law_trees", "tree_json", "TEXT");
ensureColumn(db, "law_sections", "repealed_date", "TEXT");
// A dry run writes nothing, so it prepares none of the writing statements below that name
// detail_level, which an older corpus lacks until ensureDetailLevel adds it.
// Each item the sync saves is fetched on its own, so it is the full record: detail_level 'full'
// (#73). Older rows get their level from their shape, once (scripts/lib/detail-level.js).
if (!DRY_RUN) ensureDetailLevel(db);
if (!DRY_RUN) ensureAssemblyTables(db); // schema 3: filled by scripts/fetch-assembly-bills.js
if (!DRY_RUN) ensureAssemblyTranscriptTables(db); // schema 3: scripts/fetch-assembly-transcripts.js (#97)
if (!DRY_RUN) ensureAssemblySchema(db); // schema 3: the nyassembly.gov tables, filled by fetch-assembly-site.js
if (!DRY_RUN) ensureMachineTranscriptTables(db); // schema 4: machine transcripts, filled only by import-machine-transcripts.js (#199)
if (!DRY_RUN) ensureAssemblyCaptionTables(db); // schema 5: the Assembly's video captions and index, filled only by import-assembly-captions.js (#183)

const upsertBill = DRY_RUN ? null : db.prepare(`
  INSERT INTO bills (session_year, print_no, base_print_no, title, summary, sponsor_name, status_desc, committee, published_date, last_updated, active_version, raw_json, detail_level)
  VALUES (@session_year, @print_no, @base_print_no, @title, @summary, @sponsor_name, @status_desc, @committee, @published_date, @last_updated, @active_version, @raw_json, 'full')
  ON CONFLICT(session_year, print_no) DO UPDATE SET
    title=excluded.title, summary=excluded.summary, sponsor_name=excluded.sponsor_name,
    status_desc=excluded.status_desc, committee=excluded.committee,
    last_updated=excluded.last_updated, active_version=excluded.active_version,
    raw_json=excluded.raw_json, detail_level='full'
`);

const upsertMember = db.prepare(`
  INSERT INTO members (member_id, session_year, chamber, short_name, district, raw_json)
  VALUES (@member_id, @session_year, @chamber, @short_name, @district, @raw_json)
  ON CONFLICT(member_id, session_year, chamber) DO UPDATE SET
    short_name=excluded.short_name, raw_json=excluded.raw_json
`);

const upsertAgenda = DRY_RUN ? null : db.prepare(`
  INSERT INTO agendas (year, agenda_no, week_of, raw_json, detail_level)
  VALUES (@year, @agenda_no, @week_of, @raw_json, 'full')
  ON CONFLICT(year, agenda_no) DO UPDATE SET week_of=excluded.week_of, raw_json=excluded.raw_json, detail_level='full'
`);

const upsertCalendar = DRY_RUN ? null : db.prepare(`
  INSERT INTO calendars (year, calendar_no, cal_date, raw_json, detail_level)
  VALUES (@year, @calendar_no, @cal_date, @raw_json, 'full')
  ON CONFLICT(year, calendar_no) DO UPDATE SET cal_date=excluded.cal_date, raw_json=excluded.raw_json, detail_level='full'
`);

// A law tree fetched again: new documents are added and every document's title and type are
// refreshed. A row that holds a document's text (has_text = 1) keeps that text: the tree has
// none, and the document itself is fetched again when the law updates feed names it.
const upsertLawTree = db.prepare(`
  INSERT INTO law_trees (law_id, name, law_type, raw_json, tree_json)
  VALUES (@law_id, @name, @law_type, @raw_json, @tree_json)
  ON CONFLICT(law_id) DO UPDATE SET tree_json=excluded.tree_json,
    name=COALESCE(excluded.name, law_trees.name), law_type=COALESCE(excluded.law_type, law_trees.law_type)
`);

const upsertLawTreeSection = db.prepare(`
  INSERT INTO law_sections (law_id, location_id, title, doc_type, has_text, raw_json)
  VALUES (@law_id, @location_id, @title, @doc_type, 0, @raw_json)
  ON CONFLICT(law_id, location_id) DO UPDATE SET
    title=excluded.title, doc_type=excluded.doc_type,
    raw_json=CASE WHEN law_sections.has_text = 1 THEN law_sections.raw_json ELSE excluded.raw_json END
`);

const upsertLawDocument = db.prepare(`
  INSERT INTO law_sections (law_id, location_id, title, doc_type, has_text, raw_json)
  VALUES (@law_id, @location_id, @title, @doc_type, @has_text, @raw_json)
  ON CONFLICT(law_id, location_id) DO UPDATE SET
    title=excluded.title, doc_type=excluded.doc_type, has_text=excluded.has_text, raw_json=excluded.raw_json
`);

const markRepealed = db.prepare(`
  UPDATE law_sections SET repealed_date=@repealed_date WHERE law_id=@law_id AND location_id=@location_id
`);

const upsertFloorTranscript = db.prepare(`
  INSERT INTO floor_transcripts (date_time, year, has_text, raw_json)
  VALUES (@date_time, @year, @has_text, @raw_json)
  ON CONFLICT(date_time) DO UPDATE SET has_text=excluded.has_text, raw_json=excluded.raw_json
`);

const upsertHearingTranscript = db.prepare(`
  INSERT INTO hearing_transcripts (filename, year, has_text, raw_json)
  VALUES (@filename, @year, @has_text, @raw_json)
  ON CONFLICT(filename) DO UPDATE SET has_text=excluded.has_text, raw_json=excluded.raw_json
`);

const setSyncState = db.prepare(`
  INSERT INTO sync_state (key, value) VALUES (?, ?)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value
`);

// ─── Sync logic ───────────────────────────────────────────────────────────────

/** Failed items per type in this window. A type with any failure gets no fresh_at. */
const failures = Object.fromEntries(SYNCED_TYPES.map((t) => [t, 0]));
let processedCount = 0;
let failedItems = 0;
let failedLists = 0;

/** An update list that could not be read: none of its types is fresh, and the watermark stays. */
function listFailed(what, types, e) {
  console.error(`\n✖ ${what} could not be read: ${e.message}`);
  failedLists++;
  for (const t of types) failures[t]++;
}

const enc = encodeURIComponent;
const RANGE = `${enc(fromDateTime)}/${enc(toDateTime)}`;

/** Every item of a paged update list (offsets are 1-based; `total` is the whole count). */
async function allPages(path, params = {}) {
  const items = [];
  let offset = START_OFFSET;
  const limit = 1000;
  while (true) {
    const { result, total } = await apiFetch(path, { ...params, limit, offset });
    const page = result?.items ?? [];
    items.push(...page);
    if (page.length === 0 || isLastPage(page.length, limit, items.length, total)) break;
    offset = nextOffset(offset, page.length);
    await sleep(DELAY_MS);
  }
  return items;
}

/** One item: count it as processed, or as a failure of its type, and keep going. */
async function item(type, label, work) {
  try {
    await work();
    processedCount++;
  } catch (e) {
    failures[type]++;
    failedItems++;
    console.warn(`  ⚠ Skipped ${label}: ${e.message}`);
  }
  await sleep(DELAY_MS);
}

async function syncUpdates() {
  console.log(`\nBills, agendas and calendars (/updates)…`);
  let offset = START_OFFSET; // API offsets are 1-based (offsetStart)
  const limit = 1000;
  let fetchedCount = 0;

  while (true) {
    let result, total;
    try {
      ({ result, total } = await apiFetch(`/updates/${RANGE}`, { limit, offset, order: "asc" }));
    } catch (e) {
      // The updates list could not be read (after the client's retries): nothing past this
      // point is known, so none of its three types is fresh and the watermark stays.
      listFailed("The updates list", ["bills", "agendas", "calendars"], e);
      return;
    }
    const items = result.items ?? [];
    if (items.length === 0) break;
    fetchedCount += items.length;

    console.log(`  Processing ${items.length} updates (offset ${offset})…`);

    for (const update of items) {
      const type = update.contentType?.toLowerCase();
      const id = update.id ?? {};
      const label = `${type} ${JSON.stringify(id)}`;

      if (type === "bill" && id.basePrintNo && id.session) {
        await item("bills", label, async () => {
          const { result: bill } = await apiFetch(`/bills/${id.session}/${id.basePrintNo}`);
          if (DRY_RUN) return;
          // Key on the BASE print number. Amended bills report printNo with
          // the active amendment letter (e.g. S1234A) while the corpus row
          // is keyed S1234 — using printNo here froze base rows forever.
          upsertBill.run({
            session_year: bill.session,
            print_no: basePrintNo(bill.basePrintNo ?? bill.printNo),
            active_version: bill.activeVersion ?? null,
            base_print_no: bill.basePrintNo,
            title: bill.title ?? null,
            summary: bill.summary ?? null,
            sponsor_name: bill.sponsor?.member?.fullName ?? null,
            status_desc: bill.status?.statusDesc ?? null,
            committee: bill.status?.committeeName ?? null,
            published_date: bill.publishedDateTime ?? null,
            last_updated: new Date().toISOString(),
            raw_json: JSON.stringify(bill),
          });
        });
      } else if (type === "agenda" && id.number && id.year) {
        await item("agendas", label, async () => {
          const { result: agenda } = await apiFetch(`/agendas/${id.year}/${id.number}`);
          if (DRY_RUN) return;
          upsertAgenda.run({
            year: id.year,
            agenda_no: id.number,
            week_of: agenda.weekOf ?? null,
            raw_json: JSON.stringify(agenda),
          });
        });
      } else if (type === "calendar" && id.calendarNumber && id.year) {
        // A calendar update's id is { year, calendarNumber } (recorded 2026-12-09). Reading
        // id.calNo matched nothing, so the sync never stored a calendar (#63).
        await item("calendars", label, async () => {
          const { result: cal } = await apiFetch(`/calendars/${id.year}/${id.calendarNumber}`);
          if (DRY_RUN) return;
          upsertCalendar.run({
            year: id.year,
            calendar_no: id.calendarNumber,
            cal_date: cal.calDate ?? null,
            raw_json: JSON.stringify(cal),
          });
        });
      }
      // LAW items here are handled by the law feeds below, which name each changed document.
      // Committees never appear in any feed; fetch-data.js downloads them again.
    }

    if (isLastPage(items.length, limit, fetchedCount, total)) break;
    offset = nextOffset(offset, items.length);
    await sleep(DELAY_MS);
  }
}

/** YYYY-MM-DD plus `days`, by the calendar. */
function addDays(ymd, days) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// /laws/repealed filters on the date LBDC published a repeal, not the date OpenLeg processed it
// (laws.html, "Get repealed laws"), and law updates arrive in a weekly batch. So the repeal range
// reaches back this many days before the window: marking a repeal again is harmless.
const REPEAL_LOOKBACK_DAYS = 31;

async function syncLaws() {
  console.log(`\nLaws (/laws/updates, /laws/tree/updates, /laws/repealed)…`);
  // laws.html: "Law updates are received in a batch update on a weekly basis." Both lists filter
  // on the date OpenLeg processed an update (type=processed, the default), like the window.
  let docs = [];
  let trees = [];
  let repeals = [];
  try {
    docs = await allPages(`/laws/updates/${RANGE}`, { detail: true });
    trees = await allPages(`/laws/tree/updates/${RANGE}`);
    // Not paged: the answer lists every repeal in the range (recorded 2026-12-13: limit 0).
    const fromDate = addDays(fromDateTime.slice(0, 10), -REPEAL_LOOKBACK_DAYS);
    const toDate = addDays(toDateTime.slice(0, 10), 1); // toDate is excluded
    const { result, total } = await apiFetch("/laws/repealed", { fromDate, toDate });
    repeals = result?.items ?? [];
    if (total != null && repeals.length < total) {
      throw new Error(`/laws/repealed listed ${repeals.length} of ${total} repeals`);
    }
  } catch (e) {
    listFailed("A law updates list", ["laws"], e);
    return;
  }

  // Changed documents, once each; and every law whose tree changed or holds a changed document.
  const changed = new Map();
  for (const u of docs) {
    if (u.id?.lawId && u.id?.locationId) changed.set(`${u.id.lawId}\u0000${u.id.locationId}`, u.id);
  }
  const lawIds = new Set([...trees.map((u) => u.id?.lawId), ...[...changed.values()].map((id) => id.lawId)].filter(Boolean));
  console.log(`  ${changed.size} changed documents in ${lawIds.size} laws; ${repeals.length} repeals`);
  if (DRY_RUN) return;

  for (const lawId of lawIds) {
    await item("laws", `law tree ${lawId}`, async () => {
      const { result: tree } = await apiFetch(`/laws/${enc(lawId)}`);
      const sections = flattenLawTree(tree.documents, lawId);
      db.transaction(() => {
        upsertLawTree.run({
          law_id: lawId,
          name: tree.info?.name ?? null,
          law_type: tree.info?.lawType ?? null,
          raw_json: JSON.stringify(tree.info ?? { lawId }),
          tree_json: JSON.stringify(tree),
        });
        for (const sec of sections) {
          upsertLawTreeSection.run({
            law_id: lawId,
            location_id: sec.locationId,
            title: sec.title ?? null,
            doc_type: sec.docType ?? null,
            raw_json: JSON.stringify(sec),
          });
        }
      })();
    });
  }

  if (INCLUDE_LAW_TEXT) {
    // A copy built with --include-law-text keeps each document's text: fetch each changed one.
    for (const { lawId, locationId } of changed.values()) {
      await item("laws", `law ${lawId} ${locationId}`, async () => {
        const { result: doc } = await apiFetch(`/laws/${enc(lawId)}/${enc(locationId)}`);
        upsertLawDocument.run({
          law_id: lawId,
          location_id: locationId,
          title: doc.title ?? null,
          doc_type: doc.docType ?? null,
          has_text: typeof doc.text === "string" ? 1 : 0,
          raw_json: JSON.stringify(doc),
        });
      });
    }
  }

  let marked = 0;
  for (const r of repeals) {
    if (!r.lawId || !r.locationId) continue;
    marked += markRepealed.run({ law_id: r.lawId, location_id: r.locationId, repealed_date: r.repealedDate ?? null }).changes;
  }
  if (repeals.length) console.log(`  Repeals marked: ${marked} of ${repeals.length} (the rest are not in this copy)`);
}

/** The single item, with its text kept only on a copy built with --include-transcript-text. */
const stored = (t) => JSON.stringify(INCLUDE_TRANSCRIPT_TEXT ? t : { ...t, text: undefined });
const hasText = (t) => (INCLUDE_TRANSCRIPT_TEXT && typeof t.text === "string" && t.text.length > 0 ? 1 : 0);

async function syncFloorTranscripts() {
  console.log(`\nFloor transcripts (/transcripts/updates)…`);
  let updates;
  try {
    updates = await allPages(`/transcripts/updates/${RANGE}`);
  } catch (e) {
    listFailed("The floor transcript updates list", ["floor_transcripts"], e);
    return;
  }
  // Each item's id is { dateTime, sessionType } (transcripts_floor.html; recorded 2026-12-13).
  const ids = new Map();
  for (const u of updates) {
    const id = u.transcriptId;
    if (id?.dateTime) ids.set(`${id.dateTime}\u0000${id.sessionType ?? ""}`, id);
  }
  console.log(`  ${ids.size} changed`);
  if (DRY_RUN) return;
  for (const id of ids.values()) {
    await item("floor_transcripts", `floor transcript ${id.dateTime}`, async () => {
      // There is no single-transcript call without the text, so it is downloaded and, on a copy
      // built without --include-transcript-text, dropped before storing.
      const path = id.sessionType
        ? `/transcripts/${enc(id.dateTime)}/${enc(id.sessionType)}`
        : `/transcripts/${enc(id.dateTime)}`;
      const { result: t } = await apiFetch(path);
      const dateTime = t.dateTime ?? id.dateTime;
      upsertFloorTranscript.run({
        date_time: dateTime,
        year: Number(String(dateTime).slice(0, 4)),
        has_text: hasText(t),
        raw_json: stored(t),
      });
    });
  }
}

async function syncHearingTranscripts() {
  console.log(`\nHearing transcripts (/hearings/updates)…`);
  let updates;
  try {
    updates = await allPages(`/hearings/updates/${RANGE}`);
  } catch (e) {
    listFailed("The hearing updates list", ["hearing_transcripts"], e);
    return;
  }
  // Each item's id is { id, filename } (transcripts_ph.html; recorded 2026-12-13).
  const ids = new Map();
  for (const u of updates) {
    const id = u.hearingId;
    if (id?.id != null || id?.filename) ids.set(String(id.id ?? id.filename), id);
  }
  console.log(`  ${ids.size} changed`);
  if (DRY_RUN) return;
  for (const id of ids.values()) {
    await item("hearing_transcripts", `hearing ${id.id ?? id.filename}`, async () => {
      const { result: h } = await apiFetch(`/hearings/${enc(String(id.id ?? id.filename))}`);
      const filename = h.filename ?? id.filename;
      const year = /^\d{4}/.test(h.date ?? "") ? Number(h.date.slice(0, 4)) : null;
      if (!filename) throw new Error("the hearing has no filename");
      upsertHearingTranscript.run({ filename, year, has_text: hasText(h), raw_json: stored(h) });
    });
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

console.log("NYS Open Legislation — incremental sync");
if (DRY_RUN) console.log("  [DRY RUN — no writes]");
console.log(`  From: ${fromDateTime}`);
console.log(`  To:   ${toDateTime}`);
console.log(`  DB:   ${DB_PATH}`);

const startTime = Date.now();
await syncUpdates();
await syncLaws();
await syncFloorTranscripts();
await syncHearingTranscripts();

const failed = failedItems + failedLists;
const count = processedCount;

// Where this window starts, as an instant, to tell whether it follows on from each type's
// previous date. A gap (an older copy whose laws were never dated, or a --from later than a
// type's date) means changes before the window may be missing, so that type gets no fresh_at.
const fromInstant = FROM_OVERRIDE ? nyWallToInstant(fromDateTime) : parseStoredSyncTime(syncState.last_synced_at);

if (!DRY_RUN) {
  // Fill members.full_name from bill sponsor blocks (issue #17). Adds the
  // column on older corpora; a no-op once every row is named.
  const { filled, missing } = backfillMemberFullNames(db);
  if (filled || missing) {
    console.log(`  Member full names: ${filled} filled, ${missing} without a sponsored bill`);
  }
  const stamp = nyStamp(rangeEndInstant); // the window's end, with its offset
  const fresh = [];
  for (const type of SYNCED_TYPES) {
    if (failures[type] > 0) continue;
    const prior = typeDate(type, syncState).at;
    if (!prior || !fromInstant || prior.getTime() < fromInstant.getTime()) {
      console.warn(
        `  ⚠ ${type}: this window starts ${fromDateTime}, but the copy's ${type} are dated ` +
          `${prior ? nyWallTime(prior) : "nowhere (not recorded)"}, so changes in between may be missing. ` +
          `fresh_at_${type} was not written. Download them once (\`npm run fetch-data -- --types=${type.endsWith("transcripts") ? "transcripts" : type}\`); ` +
          "the sync keeps them current after that."
      );
      continue;
    }
    setSyncState.run(freshAtKey(type), stamp);
    fresh.push(type);
  }
  setSyncState.run("schema_version", String(SCHEMA_VERSION));
  if (failed === 0) {
    setSyncState.run("last_synced_at", stamp);
  } else {
    // Leave the watermark where it was so the next run retries the window
    // that contained the failed items.
    const which = Object.entries(failures).filter(([, n]) => n > 0).map(([t]) => t).join(", ");
    console.warn(
      `\n⚠ ${failedItems} item(s) and ${failedLists} update list(s) failed (${which}) — last_synced_at NOT advanced; ` +
        `next run will retry from ${fromDateTime}`
    );
  }
  console.log(`  Fresh as of ${stamp}: ${fresh.length ? fresh.join(", ") : "none"}`);
}

db.close();

const elapsed = Math.round((Date.now() - startTime) / 1000);
if (failed) {
  // A failed item fails the run (#54), so a scheduled job sees it. The watermark was not
  // advanced, so the next run retries the same window.
  console.error(
    `\n✖ Synced ${count} records in ${elapsed}s; ${failedItems} failed` +
      (failedLists ? `; ${failedLists} update list(s) could not be read` : "")
  );
  process.exitCode = 1;
} else {
  console.log(`\n✅ Synced ${count} records in ${elapsed}s`);
}
if (DRY_RUN) console.log("   (dry run — DB not updated)");
