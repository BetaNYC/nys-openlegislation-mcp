/**
 * scripts/assembly/parse/session-calendar.js
 *
 * The joint legislative session calendar, https://nyassembly.gov/leg/calendar/. A
 * `p.visually-hidden` lists the session days in words: "2027 Session Days: January 6, January 11, ...".
 * (The same calendar is published as /write/upload/leg/session_cal/session_calendar_<year>.pdf.)
 *
 * Contract: at least one "<year> Session Days:" paragraph, each with at least one real date, dates
 * in ascending order with no repeats.
 */

import { contract, isoOrNull, mainContent, monthNumber, text } from "../html.js";

const PAGE = "session calendar";
export const SESSION_CALENDAR_URL = "https://nyassembly.gov/leg/calendar/";

/** @returns {{ year: number, days: string[] }[]}  days are ISO dates, ascending */
export function parseSessionCalendar(html) {
  const main = mainContent(html, PAGE);
  const out = [];
  for (const m of main.matchAll(/<p\b[^>]*class=["'][^"']*\bvisually-hidden\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = text(m[1]);
    const head = /^((?:19|20)\d{2})\s+Session Days:\s*(.*)$/i.exec(t);
    if (!head) continue;
    const year = Number(head[1]);
    const days = head[2].split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
      const d = /^([A-Za-z]+)\.?\s+(\d{1,2})$/.exec(s);
      const iso = d && monthNumber(d[1]) ? isoOrNull(year, monthNumber(d[1]), Number(d[2])) : null;
      contract(iso, PAGE, `"${s}" in the ${year} session days is not a date`);
      return iso;
    });
    contract(days.length > 0, PAGE, `${year} session days list is empty`);
    for (let i = 1; i < days.length; i++) contract(days[i] > days[i - 1], PAGE, `${year} session days are not in ascending order at ${days[i]}`);
    out.push({ year, days });
  }
  contract(out.length > 0, PAGE, 'no "<year> Session Days:" paragraph');
  return out;
}
