// scripts/lib/corpus-schema.js
//
// The corpus schema version, written by fetch-data.js and sync.js as sync_state.schema_version
// (a string, as every sync_state value is). A corpus release copies it into its manifest.
//
//   (none)  a copy made before 4.0.0
//   2       law_sections.repealed_date (set from /laws/repealed by sync.js), and the sync's
//           per-type fresh_at_<type> dates in sync_state; detail_level ('summary' | 'full') on
//           bills, agendas and calendars, and the committee_versions table (#72, #73)
//   3       the Assembly tables assembly_bill_reads, assembly_votes, assembly_vote_members and
//           assembly_memos (scripts/lib/assembly-store.js; filled by scripts/fetch-assembly-bills.js,
//           created empty by fetch-data.js and sync.js), and sync_state.fetched_at_assembly_bills;
//           assembly_transcripts and assembly_transcript_bills (scripts/assembly/store-transcripts.js,
//           #97; also created by fetch-data.js and sync.js), sync_state.fetched_at_assembly_transcripts;
//           and the nyassembly.gov tables of scripts/lib/assembly-site-store.js (assembly_committees,
//           assembly_committee_members, assembly_leadership, assembly_members_site,
//           assembly_agendas and _items, assembly_floor_calendars and _entries, assembly_hearings,
//           legislature_session_days) and sync_state.fetched_at_assembly_<part> (#98, #99, #100)
//
//   4       machine transcripts (#199, scripts/lib/machine-transcripts.js; filled only by
//           scripts/import-machine-transcripts.js, created empty by fetch-data.js and sync.js):
//           video_sittings, video_recordings, machine_transcripts, machine_transcript_segments and
//           the FTS5 index machine_transcript_fts, and sync_state.machine_transcripts_imported_at,
//           _generation and _count. Also counted in this bump: assembly_transcript_link_quarantine
//           (#202, M5; scripts/assembly/store-transcripts.js), bill-page transcript links whose
//           file is not in the bill's session, which shipped without one.
//
//   5       the Assembly's video captions and video index (#183, scripts/lib/assembly-captions.js;
//           filled only by scripts/import-assembly-captions.js, created empty by fetch-data.js and
//           sync.js): assembly_clips, assembly_caption_segments, assembly_index_points and the FTS5
//           index assembly_caption_fts, and sync_state.assembly_captions_imported_at, _generation,
//           _created_at, _sha256 and _count.
//
//   6       assembly_bill_reads.tried_at (#203): when a bill's page was last asked for and gave nothing usable.
//           Null in a copy from before; no table or row is added.
//
//   7       governor.ny.gov, cs.ny.gov and nyassembly.gov/new/ (#301, scripts/lib/state-sites.js; made and filled only by
//           scripts/fetch-state-sites.js): executive_orders, state_news and their FTS5 indexes, state_holiday_years,
//           state_holidays, and sync_state.fetched_at_executive_orders, fetched_at_governor_news,
//           fetched_at_assembly_news, fetched_at_state_holidays.
//
// Bump it when a table or column the server or a script relies on is added, and say here what
// the new number adds. Every change is additive: an older copy still opens.

export const SCHEMA_VERSION = 7;

/** Add a column to a table when an older corpus lacks it (idempotent). */
export function ensureColumn(db, table, column, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
}
