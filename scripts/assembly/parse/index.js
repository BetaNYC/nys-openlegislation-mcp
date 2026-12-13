/**
 * scripts/assembly/parse/index.js — every nyassembly.gov page parser, in one import.
 * Each is a pure function (html -> records) that checks its page's contract first and throws a
 * ContractError (from ../html.js) when the page does not look as expected. A failed contract
 * writes nothing: callers parse every page of a step before writing any of it.
 */
export { ContractError, recordHash } from "../html.js";
export { parseBillPage, billPageUrl, transcriptFileInfo, BILL_SECTIONS } from "./bill.js";
export { parseMemberList, ASSEMBLY_SEATS } from "./members.js";
export { parseCommitteeIndex, parseCommitteeRoster, parseCommitteeHearings, STANDING_COMMITTEES, COMMITTEE_GROUPS } from "./committees.js";
export { parseLeadership } from "./leadership.js";
export { parseAgendaIndex, parseAgenda, AGENDA_INDEX_URL } from "./agendas.js";
export { parseCalendarIndex, parseFloorCalendar, CALENDAR_INDEX_URL } from "./calendars.js";
export { parseHearingCalendar, parseReleaseDate, hearingDate, HEARING_CALENDAR_URL } from "./hearings.js";
export { parseSessionCalendar, SESSION_CALENDAR_URL } from "./session-calendar.js";
export { parseFloorTranscript } from "./transcript.js";

import { ContractError as _ContractError } from "../html.js";

/**
 * Parse every page of a step before anything is written: returns all results, or throws the first
 * ContractError (with `.url` set) and returns nothing, so a caller that writes only after this
 * returns never writes part of a step.
 * @template T
 * @param {{ url: string, html: string }[]} pages
 * @param {(html: string, page: { url: string, html: string }) => T} parse
 * @returns {T[]}
 */
export function parseAllOrNothing(pages, parse) {
  const out = [];
  for (const page of pages) {
    try {
      out.push(parse(page.html, page));
    } catch (e) {
      if (e instanceof _ContractError) e.url = page.url;
      throw e;
    }
  }
  return out;
}
