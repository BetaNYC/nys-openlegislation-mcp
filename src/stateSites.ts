/**
 * get_state_holidays (#298), find_executive_orders (#297) and search_governor_news (#300): the State's holiday
 * calendars (cs.ny.gov) and the Governor's executive orders and news (governor.ny.gov), as read into the local
 * copy by scripts/fetch-state-sites.js. Local only: a question never reaches those sites.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { provenance, toolError, type ChangedByBetanyc } from "./betanyc-tools.js";
import { ANSWER_BUDGET, BUDGET_WORDS, answerBytes, dataAnswer, fitText, withTextPage } from "./limits.js";
import { getSyncState, queryCorpus } from "./db.js";
import { syncedAtWithZone } from "./syncTime.js";
import { toFts5 } from "./searchTerms.js";

type Row = Record<string, any>;
type Page = { limit: number; offset: number; lowered?: boolean };
const GOVERNOR_SITE = "https://www.governor.ny.gov";
const HOLIDAYS_PAGE = (year: number) => `https://www.cs.ny.gov/attendance_leave/${year}_legal_holidays.cfm`;
const NO_COPY = (what: string) => `This server's local copy has no ${what}. It is read into one by scripts/fetch-state-sites.js (see the README); BetaNYC's hosted server has it.`;

const copied = (detail: string): ChangedByBetanyc => ({ kind: "modified-by-betanyc", detail });
const SOURCES = {
  holidays: {
    sourceName: "Calendar of Legal Holidays for State Employees in the Classified Service of the Executive Branch",
    publisher: "New York State Department of Civil Service",
    sourceUrl: "https://www.cs.ny.gov/attendance_leave/",
    changedByBetanyc: copied("a copy of the Department's web page for each year, its table read into rows with full dates, and each footnote put beside the day it marks; names and footnotes are as published"),
  },
  orders: {
    sourceName: "Executive Orders, and Past Executive Orders",
    publisher: "Office of the Governor of New York State",
    sourceUrl: `${GOVERNOR_SITE}/executiveorders`,
    changedByBetanyc: copied("a copy of the Governor's web pages, read into rows; BetaNYC took each order's number out of its title, grouped orders with the same whole number as a family, and dropped the layout of the text; the words are as published"),
  },
  news: {
    sourceName: "Pressroom",
    publisher: "Office of the Governor of New York State",
    sourceUrl: `${GOVERNOR_SITE}/news`,
    changedByBetanyc: copied("a copy of the Governor's web pages, read into rows, without the layout, pictures and contact lines; the words are as published"),
  },
};

/** sync_state dates written by scripts/lib/state-sites.js, for the answers and for about_data. */
const readAt = async (key: string): Promise<string | null> => syncedAtWithZone((await getSyncState().catch(() => null))?.[key]) ?? null;
export const ordersReadAt = () => readAt("fetched_at_executive_orders");
export const newsReadAt = () => readAt("fetched_at_governor_news");
export const holidaysReadAt = () => readAt("fetched_at_state_holidays");

/** The JSON, then the lines and the source. A list too long for one answer loses rows from its end, and says so. */
function answerOf(source: keyof typeof SOURCES, asOf: string | null, payload: Row, lines: (string | null | false)[]): CallToolResult {
  const p = provenance({ ...SOURCES[source], kind: "snapshot", asOf });
  const link = payload.url ? `Link to this record: ${payload.url}` : null;
  const build = (pl: Row, extra: string[] = []) =>
    dataAnswer(JSON.stringify(pl, null, 2), [...lines, ...extra, link, p.text].filter(Boolean).join("\n"));
  const items = payload.items as unknown[] | undefined;
  const whole = build(payload);
  if (!items || items.length < 2 || answerBytes(whole) <= ANSWER_BUDGET) return whole;
  let k = items.length - 1;
  while (k > 1 && answerBytes(build({ ...payload, items: items.slice(0, k) }, ["x".repeat(200)])) > ANSWER_BUDGET) k--;
  return build({ ...payload, items: items.slice(0, k) }, [`Only the first ${k} of the ${items.length} on this page are shown, to keep the answer under ${BUDGET_WORDS}. For the next ones, call again with offset ${Number(payload.offset ?? 0) + k}.`]);
}

function pagingLine(what: string, shown: number, total: number, page: Page): string {
  const lowered = page.lowered ? ` (limit lowered to ${page.limit}, the most this tool returns)` : "";
  const last = page.offset + shown;
  if (!shown) return total ? `No ${what} at offset ${page.offset}: there are ${total} in all${lowered}.` : `No ${what} found.`;
  return `Showing ${what} ${page.offset + 1}–${last} of ${total}, newest first${last < total ? `. For the next ones, call again with offset ${last}` : ""}${lowered}.`;
}

// ─── State holidays ───────────────────────────────────────────────────────────

const HOLIDAY_SCOPE = "This calendar is for State employees in the classified service of the Executive Branch. It is not the calendar of the " +
  "Legislature, the courts, New York City, schools or private employers. A State holiday does not by itself mean the " +
  "Legislature is out: get_legislature_schedule has its session days.";
const holidayRow = (h: Row) => ({ date: h.date, weekday: h.weekday, name: h.name, observed: h.observed === 1, footnote: h.footnote ?? null });
const baseName = (name: string) => name.replace(/\s*\(observed\)\s*/i, "");

/** The State holidays from one day to another, for get_legislature_schedule; null when this copy has none of their years. */
export async function holidaysBetween(from: string, to: string): Promise<{ date: string; name: string; footnote: string | null }[] | null> {
  return queryCorpus((db) => {
    const years = db.prepare("SELECT count(*) AS n FROM state_holiday_years WHERE year IN (?, ?)").get(Number(from.slice(0, 4)), Number(to.slice(0, 4))) as { n: number };
    if (years.n < (from.slice(0, 4) === to.slice(0, 4) ? 1 : 2)) return null;
    return db.prepare("SELECT date, name, footnote FROM state_holidays WHERE date BETWEEN ? AND ? ORDER BY date, name").all(from, to) as any[];
  });
}

export async function stateHolidays(year: number | undefined, date: string | undefined, thisYear: number): Promise<CallToolResult> {
  if (date && year !== undefined && Number(date.slice(0, 4)) !== year) return toolError("get_state_holidays: date and year name different years. Give one of them.");
  const y = date ? Number(date.slice(0, 4)) : year ?? thisYear;
  const found = await queryCorpus((db) => ({
    years: db.prepare("SELECT year FROM state_holiday_years ORDER BY year").all().map((r: Row) => r.year) as number[],
    page: db.prepare("SELECT * FROM state_holiday_years WHERE year = ?").get(y) as Row | undefined,
    rows: db.prepare("SELECT * FROM state_holidays WHERE year = ? ORDER BY date, name").all(y) as Row[],
  }));
  if (!found || found.years.length === 0) return toolError(NO_COPY("State holiday calendars"));
  const { years, page, rows } = found;
  if (!page) {
    const late = y > years[years.length - 1];
    return answerOf("holidays", await holidaysReadAt(), { year: y, ...(date ? { date } : {}), posted: late ? false : null, items: [], years_in_copy: years }, [
      late ? `The Department had not posted a ${y} calendar when BetaNYC last looked. This does not mean there are no State holidays in ${y}.`
        : `This copy has no ${y} calendar (it has ${years.join(", ")}). This does not mean there were no State holidays in ${y}.`,
      "The law that names the public holidays is General Construction Law section 24 (get_law_section, law_id GCN, location_id 24).",
    ]);
  }
  const notes = { applies_to: page.applies_to, page_notes: page.notes };
  const at = syncedAtWithZone(page.fetched_at) ?? null;
  if (!date) return answerOf("holidays", at, { year: y, title: page.title, url: page.url, items: rows.map(holidayRow), ...notes }, [HOLIDAY_SCOPE]);
  const on = rows.filter((h) => h.date === date);
  const names = new Set(on.map((h) => baseName(h.name)));
  const also = rows.filter((h) => h.date !== date && names.has(baseName(h.name)));
  return answerOf("holidays", at, {
    date, on_the_calendar: on.length > 0, items: on.map(holidayRow),
    ...(also.length ? { same_holiday_on_another_day: also.map(holidayRow) } : {}), year: y, url: page.url, ...notes,
  }, [
    on.length ? null : `${date} is not on the Department's ${y} calendar.`,
    on.some((h) => h.footnote) && "Read the footnote: a holiday on a weekend, or a floating one, is not a day off for everyone.",
    HOLIDAY_SCOPE,
  ]);
}

// ─── Executive orders ─────────────────────────────────────────────────────────

const ORDER_CAUTION = "These pages do not say whether an order is in force today. Say so only if the order's own words do, and quote them.";
const PAST_CAUTION = "Of earlier governors, only the orders the Governor's site lists are here, not every order they signed. Their text is only in the linked PDF.";
/** 65, 65.1, 65.2, … 65.10: by whole number, then by the part after the point, which is a count and not a decimal. */
const numberKey = (n: string | null) => (n ?? "").split(".").map(Number);
const byNumber = (a: Row, b: Row) => {
  const [x, y] = [numberKey(a.number), numberKey(b.number)];
  return x[0] - y[0] || (x[1] ?? -1) - (y[1] ?? -1);
};
const orderRow = (o: Row) => ({
  number: o.number, governor: o.governor, title: o.title, date: o.date, summary: o.summary,
  ...(o.also_json && o.also_json !== "[]" ? { also_names_orders: JSON.parse(o.also_json) } : {}),
  url: o.url, pdf_url: o.pdf_url, has_text: o.has_text === 1,
  ...(o.listed === 0 ? { no_longer_listed: true } : {}),
});
const ORDER_COLUMNS = "t.id, t.number, t.governor, t.title, t.date, t.summary, t.also_json, t.url, t.pdf_url, t.listed, t.text IS NOT NULL AS has_text";

/** WHERE parts and their values for a term, or null when the term has nothing to look for. */
function matching(table: string, term: string | undefined): { join: string; where: string[]; args: unknown[]; rank: string } | null {
  if (term === undefined || !term.trim()) return { join: "", where: [], args: [], rank: "NULL" };
  const q = toFts5(term);
  if (!q || /\bsponsor_name:/.test(q.query)) return null;
  return {
    join: `JOIN ${table}_fts f ON f.rowid = t.id`, where: [`${table}_fts MATCH ?`], args: [q.query],
    // In the title or summary before only in the text.
    rank: `t.id NOT IN (SELECT rowid FROM ${table}_fts WHERE ${table}_fts MATCH ?)`,
  };
}

export interface OrderQuery { term?: string; number?: string; governor?: string; from?: string; to?: string; text_offset?: number }

export async function executiveOrders(q: OrderQuery, page: Page): Promise<CallToolResult> {
  const at = await ordersReadAt();
  if (!at) return toolError(NO_COPY("executive orders"));
  const number = q.number === undefined ? null : /\d+(?:\.\d+)?/.exec(q.number)?.[0];
  if (number === undefined) return toolError("find_executive_orders: number must be an order's number, such as 62 or 65.3.");
  const where: string[] = [];
  const args: unknown[] = [];
  // "Governor Andrew M. Cuomo", "Andrew Cuomo" and "cuomo" all find Andrew M Cuomo.
  for (const w of (q.governor ?? "").replace(/^gov(?:ernor|\.)?\s+/i, "").split(/[^\p{L}]+/u).filter((w) => w.length > 1)) { where.push("t.governor LIKE ?"); args.push(`%${w}%`); }
  if (q.from) { where.push("t.date >= ?"); args.push(q.from); }
  if (q.to) { where.push("t.date <= ?"); args.push(q.to); }

  if (number !== null) {
    const whole = number.split(".")[0];
    const rows = await queryCorpus((db) => db.prepare(
      `SELECT ${ORDER_COLUMNS}, t.text, t.text_tried_at FROM executive_orders t WHERE (t.number = ? OR t.number LIKE ? OR EXISTS (SELECT 1 FROM json_each(t.also_json) j WHERE j.value = ?)) ${where.map((w) => `AND ${w}`).join(" ")}`,
    ).all(whole, `${whole}.%`, number, ...args) as Row[]);
    if (!rows) return toolError(NO_COPY("executive orders"));
    const exact = rows.filter((o) => o.number === number || JSON.parse(o.also_json).includes(number));
    const governors = [...new Set((exact.length ? exact : rows).map((o) => o.governor as string))];
    const family = (g: string) => rows.filter((o) => o.governor === g).sort(byNumber).map((o) => ({ number: o.number, title: o.title, date: o.date, url: o.url }));
    if (exact.length !== 1) {
      return answerOf("orders", at, { number, items: exact.map(orderRow), ...(exact.length ? {} : { same_whole_number: Object.fromEntries(governors.map((g) => [g, family(g)])) }) }, [
        exact.length ? `${exact.length} orders have this number: numbers start over with each governor. To read one, call again with its governor.`
          : `The Governor's site lists no order with the number ${number}${q.governor ? " by that governor" : ""}. It does not list every order of earlier governors.`,
        ORDER_CAUTION,
      ]);
    }
    const [o] = exact;
    const past = o.url === o.pdf_url;
    return (await fitText(async (size) => answerOf("orders", at, withTextPage({
      ...orderRow(o), family: family(o.governor), text: o.text ?? null,
    } as Row, "text", q.text_offset ?? 0, size, `find_executive_orders with number ${number}, this governor and text_offset`), [
      o.text ? null : past ? PAST_CAUTION : o.text_tried_at ? "BetaNYC found no text it could read on this order's page. Its PDF is linked."
        : "This copy does not have this order's text yet. Its page and PDF are linked.",
      "date is the one the Governor's site gives the order; the order's last lines say when it was signed.",
      ORDER_CAUTION,
    ])))!;
  }

  const m = matching("executive_orders", q.term);
  if (!m) return toolError("find_executive_orders: term has nothing to search for. Use words, or a phrase in double quotes.");
  const found = await queryCorpus((db) => {
    const cond = [...m.where, ...where].join(" AND ") || "1";
    const total = (db.prepare(`SELECT count(*) AS n FROM executive_orders t ${m.join} WHERE ${cond}`).get(...m.args, ...args) as { n: number }).n;
    const rank = m.args.length ? [`{title summary} : (${m.args[0]})`] : [];
    return { total, rows: db.prepare(`SELECT ${ORDER_COLUMNS} FROM executive_orders t ${m.join} WHERE ${cond} ORDER BY ${m.rank}, t.date IS NULL, t.date DESC, t.id LIMIT ? OFFSET ?`)
      .all(...m.args, ...args, ...rank, page.limit, page.offset) as Row[] };
  });
  if (!found) return toolError("find_executive_orders: this search could not be read. Use words, or a phrase in double quotes.");
  return answerOf("orders", at, { ...(q.term ? { term: q.term } : {}), total: found.total, offset: page.offset, items: found.rows.map(orderRow) }, [
    pagingLine("orders", found.rows.length, found.total, page) + (q.term && found.total ? " Orders with the words in their title or summary come first, then those with them only in their text." : ""),
    found.total ? "To read an order, or see the orders that extend it, call again with its number." : null,
    PAST_CAUTION, ORDER_CAUTION,
  ]);
}

// ─── The Governor's news ──────────────────────────────────────────────────────

const NEWS_CAUTION = "This is the Governor's office's own account, not independent reporting.";
const newsRow = (n: Row) => ({
  title: n.title, types: JSON.parse(n.types_json), language: n.language, date: n.date, time: n.time, summary: n.summary,
  url: n.url, has_text: n.has_text === 1,
});
const NEWS_COLUMNS = "t.id, t.title, t.types_json, t.language, t.date, t.time, t.summary, t.url, t.text IS NOT NULL AS has_text";

export interface NewsQuery { term?: string; from?: string; to?: string; type?: string; language?: string; url?: string; text_offset?: number }

export async function governorNews(q: NewsQuery, page: Page): Promise<CallToolResult> {
  const at = await newsReadAt();
  if (!at) return toolError(NO_COPY("Governor's news"));
  if (q.url) {
    let path: string;
    try { path = new URL(q.url, GOVERNOR_SITE).pathname.replace(/\/$/, ""); } catch { path = ""; }
    const n = await queryCorpus((db) => db.prepare(`SELECT ${NEWS_COLUMNS}, t.text FROM governor_news t WHERE t.url = ?`).get(`${GOVERNOR_SITE}${path}`) as Row | undefined);
    if (!n) return toolError("search_governor_news: no news item with that url in this copy. Use a url from a search result.");
    return (await fitText(async (size) => answerOf("news", at, withTextPage({ ...newsRow(n), text: n.text ?? null } as Row, "text", q.text_offset ?? 0, size, "search_governor_news with this url and text_offset"), [
      n.text ? null : "This copy has only the summary of this item, not its full text. The link has the whole page.", NEWS_CAUTION,
    ])))!;
  }
  const m = matching("governor_news", q.term);
  if (!m) return toolError("search_governor_news: term has nothing to search for. Use words, or a phrase in double quotes.");
  const where = [...m.where];
  const args = [...m.args];
  if (q.from) { where.push("t.date >= ?"); args.push(q.from); }
  if (q.to) { where.push("t.date <= ?"); args.push(q.to); }
  if (q.language) { where.push("t.language = ?"); args.push(q.language.toLowerCase()); }
  if (q.type) { where.push("EXISTS (SELECT 1 FROM json_each(t.types_json) j WHERE lower(j.value) = ?)"); args.push(q.type.toLowerCase()); }
  const found = await queryCorpus((db) => {
    const cond = where.join(" AND ") || "1";
    return {
      total: (db.prepare(`SELECT count(*) AS n FROM governor_news t ${m.join} WHERE ${cond}`).get(...args) as { n: number }).n,
      rows: db.prepare(`SELECT ${NEWS_COLUMNS} FROM governor_news t ${m.join} WHERE ${cond} ORDER BY t.date DESC, t.id LIMIT ? OFFSET ?`).all(...args, page.limit, page.offset) as Row[],
      types: [...new Set((db.prepare("SELECT DISTINCT types_json FROM governor_news").all() as Row[]).flatMap((r) => JSON.parse(r.types_json) as string[]))].sort(),
    };
  });
  if (!found) return toolError("search_governor_news: this search could not be read. Use words, or a phrase in double quotes.");
  const summaryOnly = found.rows.some((n) => n.has_text !== 1);
  return answerOf("news", at, { ...(q.term ? { term: q.term } : {}), total: found.total, offset: page.offset, items: found.rows.map(newsRow), ...(found.total ? {} : { types_in_copy: found.types }) }, [
    pagingLine("items", found.rows.length, found.total, page),
    (summaryOnly || !found.total) && "Items dated before 2027 have only their title and summary here, so words that are only in an older item's text are not found.",
    found.rows.some((n) => n.language !== "en") ? "An item with a language other than en is usually a translation of another item." : null,
    NEWS_CAUTION,
  ]);
}
