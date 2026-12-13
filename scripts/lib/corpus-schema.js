// scripts/lib/corpus-schema.js
//
// The corpus schema version, written by fetch-data.js and sync.js as sync_state.schema_version
// (a string, as every sync_state value is). A corpus release copies it into its manifest.
//
//   (none)  a copy made before 3.0.2
//   2       law_sections.repealed_date (set from /laws/repealed by sync.js), and the sync's
//           per-type fresh_at_<type> dates in sync_state; detail_level ('summary' | 'full') on
//           bills, agendas and calendars, and the committee_versions table (#72, #73)
//   3       the nyassembly.gov tables of scripts/lib/assembly-store.js (assembly_committees,
//           assembly_committee_members, assembly_leadership, assembly_members_site,
//           assembly_agendas and _items, assembly_floor_calendars and _entries, assembly_hearings,
//           legislature_session_days) and sync_state.fetched_at_assembly_<part> (#98, #99, #100)
//
// Bump it when a table or column the server or a script relies on is added, and say here what
// the new number adds. Every change is additive: an older copy still opens.

export const SCHEMA_VERSION = 3;

/** Add a column to a table when an older corpus lacks it (idempotent). */
export function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
