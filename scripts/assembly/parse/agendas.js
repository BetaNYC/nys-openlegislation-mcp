/**
 * scripts/assembly/parse/agendas.js
 *
 * Assembly committee agendas. The site keeps only the current ones; there is no archive, so a
 * caller that wants history must snapshot each agenda while it is posted.
 *
 *  - parseAgendaIndex: https://nyassembly.gov/leg/?sh=agen — `ul.normfont` of
 *    `<li><a href="?sh=agen2&agenda=<timestamp>&ano=<n>&com=<name>">NAME</a> &nbsp; MM/DD/YYYY</li>`.
 *    An empty list (out of session) is valid.
 *  - parseAgenda: https://nyassembly.gov/leg/?sh=agen2&agenda=...&ano=...&com=... — a courier
 *    <table>. Its first row is "Committee (CHAIR) / 01:00 PM, Thursday October 15,2026 / Room 423 LOB";
 *    the rest are items. The page heading is written by script, so the table is read, not the heading.
 *    Bill items link to `/leg/?bn=...` (no saved sample has one yet; `printNo` is read from such a link).
 *
 * Contract: the index has its heading and list, and every entry a ?sh=agen2 link and a date; an
 * agenda has its table, a "Committee (CHAIR)" line and a time and date.
 */

import { attr, contract, elements, links, mainContent, monthNumber, isoOrNull, tableRows, text, usDateToIso } from "../html.js";

export const AGENDA_INDEX_URL = "https://nyassembly.gov/leg/?sh=agen";

/**
 * @returns {{ committee: string, date: string|null, url: string, agenda: string|null, ano: number|null, com: string|null }[]}
 */
export function parseAgendaIndex(html) {
  const PAGE = "agenda index";
  const main = mainContent(html, PAGE);
  const list = elements(main, "ul", "normfont")[0];
  contract(list, PAGE, "no ul.normfont list");
  contract(/Committee Agenda/i.test(main), PAGE, 'no "Committee Agenda" heading');
  const out = [];
  for (const li of list.inner.split(/<li\b[^>]*>/i).slice(1)) {
    const body = li.split(/<\/li>/i)[0];
    const a = /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(body);
    if (!a) continue;
    const href = attr(a[0], "href") ?? "";
    contract(/[?&]sh=agen2\b/.test(href), PAGE, `agenda link is not ?sh=agen2: ${href}`);
    const q = new URLSearchParams(href.replace(/^[^?]*\?/, ""));
    const date = /(\d{2}\/\d{2}\/\d{4})/.exec(text(body.slice(a.index + a[0].length)));
    contract(date, PAGE, `agenda entry ${text(a[1])} has no date`);
    out.push({
      committee: text(a[1]),
      date: usDateToIso(date[1]),
      url: new URL(href, AGENDA_INDEX_URL).href,
      agenda: q.get("agenda"),
      ano: q.get("ano") ? Number(q.get("ano")) : null,
      com: q.get("com"),
    });
  }
  return out;
}

/**
 * @returns {{ committee: string, chair: string|null, time: string|null, date: string|null, place: string|null,
 *             heading: string, items: { text: string, printNo: string|null }[] }}
 */
export function parseAgenda(html) {
  const PAGE = "agenda";
  const main = mainContent(html, PAGE);
  const table = elements(main, "table")[0];
  contract(table, PAGE, "no agenda <table>");
  const rows = tableRows(table.inner);
  const first = rows[0]?.[0];
  contract(first, PAGE, "agenda table has no rows");
  const lines = first.html.split(/<br\s*\/?>/i).map(text).filter(Boolean);
  const head = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(lines[0] ?? "");
  contract(head, PAGE, `agenda header not understood: "${lines.join(" / ")}"`);
  const when = /^(\d{1,2}:\d{2}\s*[AP]M),?\s*[A-Za-z]+\s+([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})/.exec(lines[1] ?? "");
  contract(when && monthNumber(when[2]), PAGE, `agenda time and date not understood: "${lines[1] ?? ""}"`);
  const items = [];
  for (const cells of rows.slice(1)) {
    const t = text(cells.map((c) => c.html).join(" "));
    if (!t) continue;
    const bill = links(cells.map((c) => c.html).join(" ")).map((l) => /[?&]bn=([A-Z]\d+)/i.exec(l.href)).find(Boolean);
    items.push({ text: t, printNo: bill ? bill[1].toUpperCase() : null });
  }
  return {
    committee: head[1].trim(),
    chair: head[2].trim() || null,
    time: when[1],
    date: isoOrNull(Number(when[4]), monthNumber(when[2]), Number(when[3])),
    place: lines[2] ?? null,
    heading: lines.join(" / "),
    items,
  };
}
