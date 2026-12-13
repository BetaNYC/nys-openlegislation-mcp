/**
 * scripts/assembly/parse/hearings.js
 *
 * The New York State Legislature Public Hearing Calendar, https://nyassembly.gov/leg/?sh=hear.
 * Ported from BetaNYC's newsletter scanner (its state hearing parser and tests), same structure:
 *
 *   ul.hrg-info-list#hrg-<id>
 *     li.hrg-date > span            "Dec. 16"        (outside flex-wrap)
 *     div.flex-wrap
 *       li.hrg-comm  > div.comm-info+   div.comm-txt / span.chair-txt
 *       li.hrg-title > div.hrg-txt      (may wrap a div.hrg-link anchor)
 *       li.hrg-loca  > div.loca-txt
 *       li.hrg-time  > div.time-txt     "10:00 A.M."
 *       li.hrg-invite> div.invite-txt   "ORAL TESTIMONY BY INVITATION ONLY"
 *
 * It is the joint calendar: Senate committee hearings appear too, tagged "Joint -- Senate Standing
 * Committee on ...". Senate-only hearings that never reach it are not here.
 *
 * The page leaks unrendered PHP: after each `</div> <!-- /.flex-wrap -->` it emits a raw `<? ... ?>`
 * block and a second, malformed copy of the same hearing. Parsing the whole <ul> yields every
 * hearing twice, so ONLY `div.flex-wrap` is read. Contact names and phone numbers are not read.
 *
 * Dates carry no year ("Dec. 16"). The year comes from `div#hdr-date` (the calendar's release
 * date), rolled forward when the month is more than six months before the release month, which is
 * how a December release lists January hearings.
 *
 * Contract: `div#hdr-date` has a date; every `ul.hrg-info-list` has a flex-wrap block, a date and a
 * title; the number of hearings equals the number of `ul.hrg-info-list` (the PHP leak did not leak
 * into the count). An empty calendar (out of session) is valid when the header is present.
 */

import { contract, elements, firstText, links, mainContent, monthNumber, isoOrNull, text } from "../html.js";

const PAGE = "hearing calendar";
export const HEARING_CALENDAR_URL = "https://nyassembly.gov/leg/?sh=hear";

/** { year, month } of the calendar's release date (div#hdr-date, "December 11, 2026"), or null. */
export function parseReleaseDate(html) {
  const m = /id=["']hdr-date["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
  if (!m) return null;
  const d = /([A-Za-z]+)\.?\s+(\d{1,2}),?\s+((?:19|20)\d{2})/.exec(text(m[1]));
  if (!d || !monthNumber(d[1])) return null;
  return { year: Number(d[3]), month: monthNumber(d[1]), iso: isoOrNull(Number(d[3]), monthNumber(d[1]), Number(d[2])) };
}

/** "Sep. 15" -> ISO date, rolling into the next year as described above; null if not a date. */
export function hearingDate(label, releaseYear, releaseMonth) {
  const m = /^\s*([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/.exec(String(label));
  if (!m) return null;
  const month = monthNumber(m[1]);
  if (!month) return null;
  const year = month < releaseMonth - 6 ? releaseYear + 1 : releaseYear;
  return isoOrNull(year, month, Number(m[2]));
}

/**
 * @param {string} html
 * @returns {{ released: string, hearings: {
 *   id: string, dateLabel: string, date: string|null, committees: string[], chairs: string[],
 *   joint: boolean, title: string, noticeUrl: string|null, storyId: number|null,
 *   place: string, time: string, invitationOnly: boolean }[] }}
 */
export function parseHearingCalendar(html) {
  const main = mainContent(html, PAGE);
  const release = parseReleaseDate(main);
  contract(release && release.iso, PAGE, "no release date in div#hdr-date");
  const lists = [...main.matchAll(/<ul\b[^>]*\bclass=["'][^"']*\bhrg-info-list\b[^"']*["'][^>]*\bid=["'](hrg-[^"']+)["'][^>]*>([\s\S]*?)<\/ul>/gi)];
  const listCount = (main.match(/class=["'][^"']*\bhrg-info-list\b/gi) ?? []).length;
  const hearings = [];
  for (const [, id, body] of lists) {
    const dateLabel = text(/<li\b[^>]*class=["'][^"']*\bhrg-date\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/i.exec(body)?.[1] ?? "");
    // ONLY the rendered copy: everything after <!-- /.flex-wrap --> is the leaked-PHP duplicate.
    const fw = /<div\b[^>]*class=["'][^"']*\bflex-wrap\b[^"']*["'][^>]*>([\s\S]*?)<!--\s*\/\.flex-wrap\s*-->/i.exec(body);
    contract(fw, PAGE, `hearing ${id} has no div.flex-wrap block`);
    const inner = fw[1];
    const committees = [];
    const chairs = [];
    for (const info of elements(inner, "div", "comm-info")) {
      const name = firstText(info.inner, "div", "comm-txt");
      if (name) committees.push(name.replace(/^Joint\s*--\s*/i, "").trim());
      const chair = firstText(info.inner, "span", "chair-txt") || firstText(info.inner, "div", "chair-txt");
      if (chair) chairs.push(chair);
    }
    const titleEl = elements(inner, "div", "hrg-txt")[0];
    let title = "";
    let noticeUrl = null;
    if (titleEl) {
      const link = links(elements(titleEl.inner, "div", "hrg-link")[0]?.inner ?? "")[0];
      if (link) noticeUrl = new URL(link.href, HEARING_CALENDAR_URL).href;
      title = text(titleEl.inner.replace(/<div\b[^>]*class=["'][^"']*\bhrg-link\b[\s\S]*/i, ""));
    }
    const date = hearingDate(dateLabel, release.year, release.month);
    contract(date && title, PAGE, `hearing ${id} has no date or no title`);
    const story = noticeUrl ? /[?&]story=(\d+)/.exec(noticeUrl) : null;
    hearings.push({
      id,
      dateLabel,
      date,
      committees,
      chairs,
      joint: committees.length > 1,
      title,
      noticeUrl,
      storyId: story ? Number(story[1]) : null,
      place: firstText(inner, "div", "loca-txt"),
      time: firstText(inner, "div", "time-txt"),
      invitationOnly: Boolean(firstText(inner, "div", "invite-txt")),
    });
  }
  contract(hearings.length === listCount, PAGE, `${listCount} ul.hrg-info-list but ${hearings.length} hearings read`);
  contract(new Set(hearings.map((h) => h.id)).size === hearings.length, PAGE, "a hearing id appears twice");
  return { released: release.iso, hearings };
}
