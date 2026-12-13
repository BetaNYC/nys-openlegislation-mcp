/**
 * Summary rows and full rows in the local copy (#72, #73).
 *
 * scripts/fetch-data.js saves what the Senate's list endpoints return (/bills/{year},
 * /agendas/{year}, /calendars/{year}): list summaries. The daily sync and
 * `fetch-data.js --detail` save each item from its own endpoint: the full record. The bills,
 * agendas and calendars tables carry `detail_level` ('summary' or 'full'); a corpus written by an
 * older version has no such column, or NULL in it, and then the record's own shape decides:
 *  - bill: a full record (GET /bills/{session}/{printNo}) has `amendments`; a list item does not
 *    (recorded: bills-list-2025.json, bill-S11-2025-default.json).
 *  - agenda: a full record (GET /agendas/{year}/{no}) has `committeeAgendas`; a list item has
 *    counts only (agendas-2025.json, agenda-2025-1.json).
 *  - calendar: a full record (GET /calendars/{year}/{no}) has the entries: `entriesBySection` in
 *    the floor and supplemental calendars, `entries` in each active list; a list item has their
 *    totals only (calendars-2026.json, calendar-2025-6.json).
 *  - committee: a full record has `committeeMembers`; a list summary has name, session and
 *    reference date only (committees.html; committees-2025-senate.json). The committees table has
 *    no detail_level column: fetch-data.js saves full records since #72, and older rows are told
 *    apart by shape.
 *
 * scripts/lib/detail-level.js holds the same rules for the scripts; a test keeps the two equal.
 */

export type DetailKind = "bill" | "agenda" | "calendar" | "committee";
export type DetailLevel = "summary" | "full";

/** Where db.ts puts a local record's detail level. A symbol, so JSON.stringify never shows it. */
export const DETAIL = Symbol("detail_level");

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function values(items: unknown): unknown[] {
  if (Array.isArray(items)) return items;
  return isObj(items) ? Object.values(items) : [];
}

/** The detail level a record's shape shows. */
export function inferDetailLevel(kind: DetailKind, rec: unknown): DetailLevel {
  if (!isObj(rec)) return "summary";
  switch (kind) {
    case "bill":
      return isObj(rec.amendments) ? "full" : "summary";
    case "agenda":
      return isObj(rec.committeeAgendas) ? "full" : "summary";
    case "committee":
      return isObj(rec.committeeMembers) ? "full" : "summary";
    case "calendar": {
      const floor = rec.floorCalendar;
      if (isObj(floor) && "entriesBySection" in floor) return "full";
      const supp = isObj(rec.supplementalCalendars) ? values(rec.supplementalCalendars.items) : [];
      if (supp.some((s) => isObj(s) && "entriesBySection" in s)) return "full";
      const active = isObj(rec.activeLists) ? values(rec.activeLists.items) : [];
      return active.some((a) => isObj(a) && "entries" in a) ? "full" : "summary";
    }
  }
}

/** The stored level when it is one of the two, else the record's shape. */
export function detailLevelOf(kind: DetailKind, stored: unknown, rec: unknown): DetailLevel {
  return stored === "summary" || stored === "full" ? stored : inferDetailLevel(kind, rec);
}

/** True when a record from db.ts is a list summary. Records from anywhere else are not marked. */
export function isSummaryRecord(rec: unknown): boolean {
  return isObj(rec) && (rec as { [DETAIL]?: DetailLevel })[DETAIL] === "summary";
}

/** What a summary leaves out, per kind, for the answer's note. */
const MISSING: Record<DetailKind, string> = {
  bill: "its amendment versions (text, cosponsors, same-as bills), votes, veto and approval messages and past committees",
  agenda: "its committee meetings, bills and votes (it has counts only)",
  calendar: "the bills on its floor calendar, active lists and supplemental calendars (it has totals only)",
  committee: "its members and their titles (chair, vice chair), and where and when it meets",
};

/** How the copy's keeper gets the full records, per kind. */
function refreshCommand(kind: DetailKind, session: number): string {
  if (kind === "committee") return `node scripts/fetch-data.js --types=committees --start-year=${session}`;
  return `node scripts/fetch-data.js --detail --session=${session} --types=${kind}s`;
}

/**
 * The note on a summary answered with no API key (#72, #73): it is a summary, what it leaves
 * out, and how to get the whole record.
 */
export function summaryNote(kind: DetailKind, session: number): string {
  return `This is the Senate's list summary of this ${kind}, not the whole record: it leaves out ${MISSING[kind]}. ` +
    "For the whole record, set NYS_LEGISLATION_API_KEY (free: https://legislation.nysenate.gov/register) and ask again, " +
    `or have whoever keeps this local copy run ${refreshCommand(kind, session)}.`;
}

/** A summary record with its note under `betanyc`, kept with any note already there. */
export function withSummaryNote<T extends object>(rec: T, kind: DetailKind, session: number): T {
  const prev = (rec as { betanyc?: Record<string, unknown> }).betanyc ?? {};
  return { ...rec, betanyc: { ...prev, detail_level: "summary", summary_note: summaryNote(kind, session) } };
}

// ─── List rows ────────────────────────────────────────────────────────────────
// A full record in a list answer would be far bigger than the list item the Senate sends (#76),
// so local lists give each row in the list item's shape.

/** A committee as the list endpoint gives it without `full` (committees-2025-senate.json). */
export function committeeListRow(rec: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const k of ["chamber", "name", "sessionYear", "referenceDate"]) if (rec[k] !== undefined) row[k] = rec[k];
  return row;
}

/** An agenda as /agendas/{year} gives it: everything but `committeeAgendas` (agendas-2025.json). */
export function agendaListRow(rec: Record<string, unknown>): Record<string, unknown> {
  const { committeeAgendas: _drop, ...rest } = rec;
  return rest;
}

/** A calendar as /calendars/{year} gives it: no `entriesBySection` or `entries` (calendars-2026.json). */
export function calendarListRow(rec: Record<string, unknown>): Record<string, unknown> {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!isObj(v)) return v;
    return Object.fromEntries(
      Object.entries(v).filter(([k]) => k !== "entriesBySection" && k !== "entries").map(([k, x]) => [k, strip(x)])
    );
  };
  return strip(rec) as Record<string, unknown>;
}

/**
 * True when a full bill record was saved without its text: `fetch-data.js --detail --no-text`
 * asks view=no_fulltext, whose active version has `fullTextFormats: []` and an empty `fullText`
 * (recorded: bill-S11-2025-no-fulltext.json; the default view lists the formats it carries, such
 * as ["PLAIN"], in bill-S11-2025-default.json).
 */
export function billTextOmitted(rec: unknown): boolean {
  if (!isObj(rec) || !isObj(rec.amendments) || !isObj(rec.amendments.items)) return false;
  const active = typeof rec.activeVersion === "string" ? rec.activeVersion : "";
  const version = (rec.amendments.items as Record<string, unknown>)[active];
  return isObj(version) && Array.isArray(version.fullTextFormats) && version.fullTextFormats.length === 0;
}

/** The note on a bill from a copy saved without text, asked for its text with no API key. */
export const BILL_TEXT_OMITTED_NOTE =
  "This local copy saved the bill without its text. For the text, set NYS_LEGISLATION_API_KEY " +
  "(free: https://legislation.nysenate.gov/register) and ask again, or read it on the bill's page (url).";
