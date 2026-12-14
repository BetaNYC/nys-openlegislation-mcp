/**
 * scripts/assembly/parse/calendars.js
 *
 * Assembly floor calendars. Current session only (no year parameter), so a caller that wants
 * history must snapshot each calendar version while it is posted.
 *
 *  - parseCalendarIndex: https://nyassembly.gov/leg/?sh=sked — `table.cal_table` rows: a link
 *    (`?sh=sked2&calnum=63&calver=C`; versions '', A, B, C; resolutions use calnum=903), the
 *    weekday, the calendar date and the time posted. An empty table (out of session) is valid.
 *  - parseFloorCalendar: https://nyassembly.gov/leg/?sh=sked2&calnum=N&calver=V — the cover is
 *    written by script ("Friday June 5 , 2026", "NO. 63 C"); the body is a courier table with
 *    section headings (RESOLUTIONS, RULES COMMITTEE REPORT, ...), a column-heading row per section
 *    ("Date | Assembly No. | Senate No. | INTRODUCER & TITLE" or
 *    "Bill No. | R.R. No. | Rec. No. | INTRODUCER & TITLE"), then one entry per bill link
 *    (`/leg/?bn=A01755&hascal=Y`), followed by a sponsor line "(Otis, Bores)" and the title.
 *
 * A resolutions calendar (calnum 903, posted most session days) is a different page: its cover is
 * "ASSEMBLY RESOLUTIONS / Wednesday June 3 , 2026" with no calendar number, and its body has no
 * section headings or column headings, just one resolution per bill link (`K01588`: the
 * sponsor in the row, the title in the row below). It is parsed as `kind: "resolutions"`, one
 * section "RESOLUTIONS", `number: null`, and never passed off as a regular calendar.
 *
 * Contract: the cover has a calendar number (a resolutions cover says ASSEMBLY RESOLUTIONS
 * instead) and a date; every bill link in the body became exactly
 * one entry; every entry has a section, column headings and a title.
 */

import { attr, contract, elements, links, mainContent, monthNumber, isoOrNull, tableRows, text, usDateToIso } from "../html.js";

export const CALENDAR_INDEX_URL = "https://nyassembly.gov/leg/?sh=sked";

/**
 * @returns {{ calnum: number, calver: string, label: string, weekday: string, date: string|null,
 *             postedDate: string|null, postedTime: string|null, url: string }[]}
 */
export function parseCalendarIndex(html) {
  const PAGE = "calendar index";
  const main = mainContent(html, PAGE);
  contract(/Assembly Calendar/i.test(main), PAGE, 'no "Assembly Calendar" heading');
  const table = elements(main, "table", "cal_table")[0];
  if (!table) {
    contract(elements(main, "ul", "normfont").length > 0, PAGE, "no table.cal_table and no ul.normfont list");
    return [];
  }
  return tableRows(table.inner).filter((cells) => cells.length >= 4).map((cells) => {
    const a = /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(cells[0].html);
    contract(a, PAGE, "a calendar row has no link");
    const href = attr(a[0], "href") ?? "";
    const q = new URLSearchParams(href.replace(/^[^?]*\?/, ""));
    contract(q.get("sh") === "sked2" && /^\d+$/.test(q.get("calnum") ?? ""), PAGE, `calendar link not understood: ${href}`);
    const posted = /(\d{2}\/\d{2}\/\d{4})\s+(\d{1,2}:\d{2}\s*[AP]M)/i.exec(text(cells[3].html));
    return {
      calnum: Number(q.get("calnum")),
      calver: (q.get("calver") ?? "").trim(),
      label: text(a[1]),
      weekday: text(cells[1].html).replace(/^for\s+/i, ""),
      date: usDateToIso(text(cells[2].html)),
      postedDate: posted ? usDateToIso(posted[1]) : null,
      postedTime: posted ? posted[2].replace(/\s+/, " ") : null,
      url: new URL(href.replace(/\s+$/, ""), CALENDAR_INDEX_URL).href,
    };
  });
}

/**
 * @returns {{ kind: "calendar"|"resolutions", number: string|null, date: string|null, sections: string[], entries: {
 *   section: string, printNo: string, amendment: string|null, marks: string[],
 *   columns: Record<string,string>, introducer: string, sponsors: string|null, title: string }[] }}
 */
export function parseFloorCalendar(html) {
  const PAGE = "floor calendar";
  const main = mainContent(html, PAGE);
  const cover = /caltext_div'\)\.innerHTML='([\s\S]*?)'<\/script>/i.exec(main);
  contract(cover, PAGE, "no calendar cover (caltext_div script)");
  const coverText = text(cover[1]);
  // The whole cover must read "ASSEMBLY RESOLUTIONS <weekday> <Month> <day> , <year>"; anything
  // else without a "NO. 63 C" is still not understood.
  const resolutions = /^ASSEMBLY\s+RESOLUTIONS\s+[A-Z][a-z]+\s+[A-Z][a-z]+\s+\d{1,2}\s*,\s*\d{4}$/.test(coverText);
  const no = resolutions ? null : /NO\.\s*(\d+(?:\s+[A-Z])?)\s*$/.exec(coverText);
  const d = /([A-Z][a-z]+)\s+(\d{1,2})\s*,\s*(\d{4})/.exec(coverText.replace(/^.*BILLS\s*/i, ""));
  contract((resolutions || no) && d && monthNumber(d[1]), PAGE, `calendar cover not understood: "${coverText.slice(0, 160)}"`);

  const body = main.slice(cover.index + cover[0].length);
  const sections = [];
  const entries = [];
  // A resolutions calendar has one implicit section and no column headings.
  let section = resolutions ? "RESOLUTIONS" : null;
  if (resolutions) sections.push(section);
  let lastWasHeading = false;
  let headers = resolutions ? [] : null;
  let entry = null;
  for (const cells of tableRows(body)) {
    const vals = cells.map((c) => text(c.html));
    const bodyHtml = cells.map((c) => c.html).join(" ");
    const billLinks = links(bodyHtml).filter((l) => /\/leg\/\?bn=/i.test(l.href));
    if (cells.length === 1 && /text-align:\s*center/i.test(cells[0].attrs) && vals[0]) {
      section = lastWasHeading && section ? `${section} / ${vals[0]}` : vals[0];
      if (lastWasHeading) sections[sections.length - 1] = section;
      else sections.push(section);
      lastWasHeading = true;
      headers = null;
      continue;
    }
    lastWasHeading = false;
    if (vals.some((v) => /^INTRODUCER/i.test(v))) {
      headers = vals;
      continue;
    }
    if (billLinks.length) {
      contract(billLinks.length === 1, PAGE, `a calendar row has ${billLinks.length} bill links`);
      contract(section && headers, PAGE, `entry ${billLinks[0].text} comes before any section or column headings`);
      const at = cells.findIndex((c) => /\/leg\/\?bn=/i.test(c.html));
      const cellText = vals[at];
      const am = new RegExp(`${billLinks[0].text}\\s*-\\s*([A-Z])\\b`).exec(cellText);
      const columns = {};
      headers.forEach((h, i) => {
        if (i !== at && i < vals.length && !/^INTRODUCER/i.test(h)) columns[h] = vals[i];
      });
      entry = {
        section,
        printNo: /[?&]bn=([A-Z]\d+)/i.exec(billLinks[0].href)[1].toUpperCase(),
        amendment: am ? am[1] : null,
        marks: [...cellText.matchAll(/\(([^)]+)\)/g)].map((m) => m[1]),
        columns,
        introducer: vals[vals.length - 1].replace(/--\s*$/, "").trim(),
        sponsors: null,
        title: "",
      };
      entries.push(entry);
      continue;
    }
    if (!entry || cells.length < 2) continue;
    const last = vals.filter(Boolean).pop() ?? "";
    if (!last || cells.some((c) => /<hr\b/i.test(c.html))) continue;
    if (/^\(.*\)$/.test(last) && !entry.sponsors && !entry.title) entry.sponsors = last.slice(1, -1).trim();
    else if (vals.slice(0, -1).every((v) => v === "")) entry.title = entry.title ? `${entry.title} ${last}` : last;
  }
  const linkCount = (body.match(/<a\b[^>]*href=["']?\/leg\/\?bn=/gi) ?? []).length;
  contract(entries.length === linkCount, PAGE, `${linkCount} bill links but ${entries.length} entries`);
  for (const e of entries) contract(e.title, PAGE, `entry ${e.printNo} has no title`);
  return {
    kind: resolutions ? "resolutions" : "calendar",
    number: no ? no[1].replace(/\s+/, " ") : null,
    date: isoOrNull(Number(d[3]), monthNumber(d[1]), Number(d[2])),
    sections,
    entries,
  };
}
