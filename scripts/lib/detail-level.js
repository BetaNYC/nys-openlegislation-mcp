/**
 * scripts/lib/detail-level.js
 *
 * Summary rows and full rows in the local copy (#72, #73), for the corpus scripts. The rules are
 * src/detailLevel.ts's (where each is explained); test/detail-level.test.js keeps the two equal.
 *
 * bills, agendas and calendars carry `detail_level`: 'summary' for a list item
 * (fetch-data.js's list downloads), 'full' for an item fetched on its own (sync.js and
 * `fetch-data.js --detail`).
 */

export const DETAIL_TABLES = ["bills", "agendas", "calendars"];
const KIND = { bills: "bill", agendas: "agenda", calendars: "calendar" };

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const values = (items) => (Array.isArray(items) ? items : isObj(items) ? Object.values(items) : []);

/** 'full' or 'summary', from a record's shape. kind: bill | agenda | calendar | committee. */
export function inferDetailLevel(kind, rec) {
  if (!isObj(rec)) return "summary";
  switch (kind) {
    case "bill":
      return isObj(rec.amendments) ? "full" : "summary";
    case "agenda":
      return isObj(rec.committeeAgendas) ? "full" : "summary";
    case "committee":
      return isObj(rec.committeeMembers) ? "full" : "summary";
    case "calendar": {
      if (isObj(rec.floorCalendar) && "entriesBySection" in rec.floorCalendar) return "full";
      const supp = isObj(rec.supplementalCalendars) ? values(rec.supplementalCalendars.items) : [];
      if (supp.some((s) => isObj(s) && "entriesBySection" in s)) return "full";
      const active = isObj(rec.activeLists) ? values(rec.activeLists.items) : [];
      return active.some((a) => isObj(a) && "entries" in a) ? "full" : "summary";
    }
    default:
      throw new Error(`inferDetailLevel: unknown kind ${kind}`);
  }
}

/** The sync_state key set once every older row has been given a detail level. */
export const INFERRED_KEY = "detail_level_inferred";

/**
 * Add `detail_level` to bills, agendas and calendars where it is missing, then, once per corpus,
 * fill it for rows written before the column existed, from each record's shape. Idempotent: it
 * only touches rows whose detail_level is NULL, and after the first full pass it records
 * sync_state.detail_level_inferred so later runs skip the scan (231,000 bills is about 800 MB of
 * JSON to read). Rows a later, older script writes with NULL are still read right: the server
 * judges a NULL by shape too (src/db.ts).
 *
 * Bills are judged in SQL (json_type, the same test as inferDetailLevel's: `amendments` is an
 * object), so their JSON is never parsed in JavaScript; agendas and calendars are small.
 *
 * @returns {{ inferred: Record<string, number>, skipped: boolean }}
 */
export function ensureDetailLevel(db) {
  for (const table of DETAIL_TABLES) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes("detail_level")) db.exec(`ALTER TABLE ${table} ADD COLUMN detail_level TEXT`);
  }
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const done = db.prepare("SELECT value FROM sync_state WHERE key = ?").get(INFERRED_KEY);
  if (done) return { inferred: {}, skipped: true };

  const inferred = {};
  db.transaction(() => {
    inferred.bills = db.prepare(`
      UPDATE bills SET detail_level =
        CASE WHEN json_valid(raw_json) AND json_type(raw_json, '$.amendments') = 'object' THEN 'full' ELSE 'summary' END
      WHERE detail_level IS NULL`).run().changes;
    for (const table of ["agendas", "calendars"]) {
      const key = table === "agendas" ? "agenda_no" : "calendar_no";
      const set = db.prepare(`UPDATE ${table} SET detail_level = ? WHERE year = ? AND ${key} = ?`);
      let n = 0;
      for (const r of db.prepare(`SELECT year, ${key} AS no, raw_json FROM ${table} WHERE detail_level IS NULL`).all()) {
        let rec = null;
        try { rec = JSON.parse(r.raw_json); } catch { rec = null; }
        set.run(inferDetailLevel(KIND[table], rec), r.year, r.no);
        n++;
      }
      inferred[table] = n;
    }
    db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(INFERRED_KEY, new Date().toISOString());
  })();
  return { inferred, skipped: false };
}
