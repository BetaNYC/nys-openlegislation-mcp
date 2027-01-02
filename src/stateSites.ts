/**
 * get_state_holidays (#298), find_executive_orders (#297) and search_state_news (#300, #303): the State's holiday
 * calendars (cs.ny.gov), the Governor's executive orders and news (governor.ny.gov) and the Assembly's news
 * (nyassembly.gov/new/), as read into the local copy by scripts/fetch-state-sites.js. Local only: a question never
 * reaches those sites.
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
  governorNews: {
    sourceName: "Pressroom",
    publisher: "Office of the Governor of New York State",
    sourceUrl: `${GOVERNOR_SITE}/news`,
    changedByBetanyc: copied("a copy of the Governor's web pages, read into rows, without the layout, pictures and contact lines; the words are as published"),
  },
  assemblyNews: {
    sourceName: "What's New",
    publisher: "New York State Assembly",
    sourceUrl: "https://nyassembly.gov/new/",
    changedByBetanyc: copied("a copy of the Assembly's web pages, read into rows, without the layout; BetaNYC labeled each post with the part of the site it is from; the words are as published"),
  },
};
type SourceKey = keyof typeof SOURCES;
const SOURCE_OF: Record<string, SourceKey> = { governor: "governorNews", assembly: "assemblyNews" };

/** sync_state dates written by scripts/lib/state-sites.js, for the answers and for about_data. */
const readAt = async (key: string): Promise<string | null> => syncedAtWithZone((await getSyncState().catch(() => null))?.[key]) ?? null;
export const ordersReadAt = () => readAt("fetched_at_executive_orders");
export const governorNewsReadAt = () => readAt("fetched_at_governor_news");
export const assemblyNewsReadAt = () => readAt("fetched_at_assembly_news");
export const holidaysReadAt = () => readAt("fetched_at_state_holidays");

/** Ask with the term as written; when FTS5 cannot parse it (a parenthesis never closed), once more in its plainer form. */
async function searched<T>(m: { args: unknown[]; plainer?: string | null }, ask: (term: unknown[]) => Promise<T | null>): Promise<T | null> {
  return (await ask(m.args)) ?? (m.plainer ? await ask([m.plainer]) : null);
}

/** The JSON, then the lines and the source. A list too long for one answer loses rows from its end, and says so; a line
 * given as a function gets how many rows are shown. */
type Line = string | null | false | undefined | ((shown: number) => string);
function answerOf(source: SourceKey | SourceKey[], asOf: string | null | (string | null)[], payload: Row, lines: Line[]): CallToolResult {
  const from = [source].flat().map((k, i) => provenance({ ...SOURCES[k], kind: "snapshot", asOf: [asOf].flat()[i] }).text);
  const link = payload.url ? `Link to this record: ${payload.url}` : null;
  const build = (pl: Row, extra: string[] = []) =>
    dataAnswer(JSON.stringify(pl, null, 2), [...lines.map((l) => (typeof l === "function" ? l((pl.items as unknown[] | undefined)?.length ?? 0) : l)), ...extra, link, ...from].filter(Boolean).join("\n"));
  const items = payload.items as unknown[] | undefined;
  const whole = build(payload);
  if (!items || items.length < 2 || answerBytes(whole) <= ANSWER_BUDGET) return whole;
  let k = items.length - 1;
  while (k > 1 && answerBytes(build({ ...payload, items: items.slice(0, k) }, ["x".repeat(200)])) > ANSWER_BUDGET) k--;
  return build({ ...payload, items: items.slice(0, k) }, [`Fewer are shown than were asked for (${k} of ${items.length}), to keep the answer under ${BUDGET_WORDS}.`]);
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
    noPage: String((db.prepare("SELECT value FROM sync_state WHERE key = 'state_holidays_no_page'").get() as Row | undefined)?.value ?? "").split(",").map(Number),
    page: db.prepare("SELECT * FROM state_holiday_years WHERE year = ?").get(y) as Row | undefined,
    rows: db.prepare("SELECT * FROM state_holidays WHERE year = ? ORDER BY date, name").all(y) as Row[],
  }));
  if (!found || found.years.length === 0) return toolError(NO_COPY("State holiday calendars"));
  const { years, noPage, page, rows } = found;
  if (!page) {
    const late = noPage.includes(y);
    return answerOf("holidays", await holidaysReadAt(), { year: y, ...(date ? { date } : {}), posted: late ? false : null, items: [], years_in_copy: years }, [
      late ? `The Department had not posted a ${y} calendar when BetaNYC last looked. This does not mean there are no State holidays in ${y}.`
        : `This copy has no ${y} calendar (it has ${years.join(", ")}), and BetaNYC did not look for one. This does not mean there are no State holidays in ${y}.`,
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

/** What a term must be, for the answer to one that cannot be searched. */
const TERM_RULE = "term needs a word or a phrase in double quotes to look for. AND, OR, NOT after a word, a * at a word's end, and title: or summary: before one also work.";

/** WHERE parts and their values for a term, or null when it cannot be searched. */
function matching(table: string, term: string | undefined): { join: string; where: string[]; args: unknown[]; rank: string; plainer?: string | null } | null {
  if (term === undefined || !term.trim()) return { join: "", where: [], args: [], rank: "NULL" };
  const q = toFts5(term);
  if (!q || /sponsor_name:"/.test(q.query)) return null; // toFts5 is the bills' too, and there is no sponsor here
  return {
    join: `JOIN ${table}_fts f ON f.rowid = t.id`, where: [`${table}_fts MATCH ?`], args: [q.query], plainer: q.fallback,
    // In the title or summary before only in the text.
    rank: `t.id NOT IN (SELECT rowid FROM ${table}_fts WHERE ${table}_fts MATCH ?)`,
  };
}

export interface OrderQuery { term?: string; number?: string; governor?: string; from?: string; to?: string; text_offset?: number }

export async function executiveOrders(q: OrderQuery, page: Page): Promise<CallToolResult> {
  const at = await ordersReadAt();
  if (!at) return toolError(NO_COPY("executive orders"));
  const number = q.number === undefined ? null : /^(?:e\.?o\.?|executive order)?\s*(?:no\.?|number|#)?\s*0*([1-9]\d*(?:\.\d+)?)$/i.exec(q.number.trim())?.[1];
  if (number === undefined) return toolError("find_executive_orders: number must be an order's number, such as 62 or 65.3.");
  if (number !== null && q.term) return toolError("find_executive_orders: give term to search, or number to read one order, not both.");
  if (q.from && q.to && q.from > q.to) return toolError("find_executive_orders: from is after to.");
  const where: string[] = [];
  const args: unknown[] = [];
  if (q.governor !== undefined) {
    // "Governor Andrew M. Cuomo", "A. Cuomo" and "cuomo" find Andrew M Cuomo: each word starts one of the name's.
    // The first initial is the first name's ("M. Cuomo" is Mario), unless that name is given: a middle
    // initial the site leaves out ("Kathy C. Hochul") does not hide the governor.
    const asked = q.governor.toLowerCase().split(/[^\p{L}]+/u).filter((w) => w && !/^gov(ernor)?$/.test(w));
    const all = ((await queryCorpus((db) => db.prepare("SELECT DISTINCT governor AS g FROM executive_orders ORDER BY g").all() as Row[])) ?? []).map((r) => r.g as string);
    const words = asked.filter((w) => w.length > 1);
    const initial = asked.find((w) => w.length === 1);
    const named = !words.length ? [] : all.filter((g) => {
      const name = g.toLowerCase().split(/[^\p{L}]+/u);
      return words.every((w) => name.some((n) => n.startsWith(w))) &&
        (initial === undefined || name[0].startsWith(initial) || words.some((w) => name[0].startsWith(w)));
    });
    if (!named.length) return toolError(`find_executive_orders: no governor by that name in this copy. It has ${all.join(", ")}.`);
    where.push(`t.governor IN (${named.map(() => "?").join(", ")})`);
    args.push(...named);
  }

  if (number !== null) {
    const whole = number.split(".")[0];
    const rows = await queryCorpus((db) => db.prepare(
      `SELECT ${ORDER_COLUMNS}, t.text, t.text_tried_at FROM executive_orders t WHERE (t.number = ? OR t.number LIKE ? OR EXISTS (SELECT 1 FROM json_each(t.also_json) j WHERE j.value = ?)) ${where.map((w) => `AND ${w}`).join(" ")}`,
    ).all(whole, `${whole}.%`, number, ...args) as Row[]);
    if (!rows) return toolError(NO_COPY("executive orders"));
    // Its own row before one that only names it in its title.
    const own = rows.filter((o) => o.number === number);
    const numbered = own.length ? own : rows.filter((o) => JSON.parse(o.also_json).includes(number));
    const exact = numbered.filter((o) => (!q.from || (o.date ?? "") >= q.from) && (!q.to || (o.date && o.date <= q.to)));
    if (numbered.length && !exact.length) {
      return answerOf("orders", at, { number, items: [], outside_the_dates: numbered.map(orderRow) }, [
        !own.length ? `The Governor's site has no entry of its own for ${number}. No. ${numbered[0].number} names it in its title, and No. ${numbered[0].number} is not in the dates asked for: see outside_the_dates.`
          : own.every((o) => !o.date) ? `The Governor's site lists an order with the number ${number} and gives it no date, so whether it is in the dates asked for is not known: see outside_the_dates.`
          : `The Governor's site lists an order with the number ${number}, but not in the dates asked for: see outside_the_dates.`, ORDER_CAUTION]);
    }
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
    const past = !o.url.includes("/executive-order/");
    return (await fitText(async (size) => answerOf("orders", at, withTextPage({
      ...orderRow(o), family: family(o.governor), text: o.text ?? null,
    } as Row, "text", q.text_offset ?? 0, size, `find_executive_orders with number ${number}, this governor and text_offset`), [
      o.number !== number && `The site has no entry of its own for ${number}: this one, No. ${o.number}, names it in its title, and the date is No. ${o.number}'s.`,
      o.text ? null : past ? PAST_CAUTION : `${o.text_tried_at ? "BetaNYC found no text it could read on this order's page." : "This copy does not have this order's text yet."} Its page${o.pdf_url ? " and PDF are" : " is"} linked.`,
      "date is the one the Governor's site gives the order; the order's last lines say when it was signed.",
      ORDER_CAUTION,
    ])))!;
  }

  if (q.from) { where.push("t.date >= ?"); args.push(q.from); }
  if (q.to) { where.push("t.date <= ?"); args.push(q.to); }
  const m = matching("executive_orders", q.term);
  if (!m) return toolError(`find_executive_orders: ${TERM_RULE}`);
  const found = await searched(m, (term) => queryCorpus((db) => {
    const cond = [...m.where, ...where].join(" AND ") || "1";
    const total = (db.prepare(`SELECT count(*) AS n FROM executive_orders t ${m.join} WHERE ${cond}`).get(...term, ...args) as { n: number }).n;
    const rank = term.length ? [`{title summary} : (${term[0]})`] : [];
    return { total, rows: db.prepare(`SELECT ${ORDER_COLUMNS} FROM executive_orders t ${m.join} WHERE ${cond} ORDER BY ${m.rank}, t.date IS NULL, t.date DESC, t.id LIMIT ? OFFSET ?`)
      .all(...term, ...args, ...rank, page.limit, page.offset) as Row[] };
  }));
  if (!found) return toolError(`find_executive_orders: this search could not be read. ${TERM_RULE}`);
  return answerOf("orders", at, { ...(q.term ? { term: q.term } : {}), total: found.total, offset: page.offset, items: found.rows.map(orderRow) }, [
    (shown) => pagingLine("orders", shown, found.total, page),
    q.term && found.total > 1 && "Orders with the words in their title or summary come first, then those with them only in their text.",
    found.total ? "To read an order, or see the orders that extend it, call again with its number." : null,
    PAST_CAUTION, ORDER_CAUTION,
  ]);
}

// ─── News: the Governor and the Assembly (#300, #303) ─────────────────────────

const NEWS_CAUTION: Record<string, string> = {
  governor: "The Governor's items are the Governor's office's own account, not independent reporting.",
  assembly: "The Assembly's posts are its own account (most are from the Speaker's office), not independent reporting.",
};
export const SENATE_NEWS_URL = "https://www.nysenate.gov/news-and-issues";
const SENATE_NEWS = `Senate news is not included: the Senate's website does not let programs read it, and BetaNYC does not work around that. This does not mean the Senate published nothing. See ${SENATE_NEWS_URL}`;
const newsRow = (n: Row, committees: Map<number, string>) => {
  const id = n.source === "assembly" ? Number(/\/comm\/\?(?:.*&)?id=(\d+)/.exec(n.url)?.[1]) : NaN;
  return {
    source: n.source, title: n.title, types: JSON.parse(n.types_json), ...(committees.has(id) ? { committee: committees.get(id) } : {}),
    language: n.language, date: n.date, ...(n.time ? { time: n.time } : {}), summary: n.summary, url: n.url,
    ...(n.pdf_url ? { pdf_url: n.pdf_url } : {}), has_text: n.has_text === 1,
  };
};
const NEWS_COLUMNS = "t.id, t.source, t.title, t.types_json, t.language, t.date, t.time, t.summary, t.url, t.pdf_url, t.text IS NOT NULL AS has_text";
/** "04:50 PM EST" as minutes of the day; an item with no time comes after those with one. */
const NEWS_MINUTE = "(CAST(substr(t.time, 1, 2) AS INTEGER) % 12 + 12 * (substr(t.time, 7, 2) = 'PM')) * 60 + CAST(substr(t.time, 4, 2) AS INTEGER)";
/** The Assembly's committees by the site's id, from BetaNYC's copy of nyassembly.gov (#98); empty without one. */
const assemblyCommittees = async (): Promise<Map<number, string>> =>
  new Map(((await queryCorpus((db) => db.prepare("SELECT committee_id AS id, name FROM assembly_committees WHERE committee_id IS NOT NULL ORDER BY version").all() as Row[])) ?? [])
    .map((r) => [r.id as number, r.name as string]));

export interface NewsQuery { term?: string; source?: string; from?: string; to?: string; type?: string; language?: string; url?: string; text_offset?: number }

export async function stateNews(q: NewsQuery, page: Page): Promise<CallToolResult> {
  const read: Record<string, string | null> = { governor: await governorNewsReadAt(), assembly: await assemblyNewsReadAt() };
  if (q.source === "senate") {
    return answerOf([], null, { source: "senate", included: false, items: [], page: SENATE_NEWS_URL }, [SENATE_NEWS,
      "What the Senate does as a body is here in other tools: list_floor_transcripts, search_remarks, get_legislature_schedule and search_bills."]);
  }
  const here = Object.keys(read).filter((k) => read[k]);
  if (here.length === 0 || (q.source && !read[q.source])) return toolError(NO_COPY(q.source === "assembly" ? "Assembly news" : q.source === "governor" ? "Governor's news" : "State news"));
  if (q.from && q.to && q.from > q.to) return toolError("search_state_news: from is after to.");
  const committees = await assemblyCommittees();
  if (q.url) {
    const n = await queryCorpus((db) => db.prepare(`SELECT ${NEWS_COLUMNS}, t.text FROM state_news t WHERE t.url IN (?, ?)`).get(q.url, q.url!.replace(/#.*$/, "").replace(/\/$/, "")) as Row | undefined);
    if (!n) return toolError("search_state_news: no news item with that url in this copy. Use a url from a search result.");
    return (await fitText(async (size) => answerOf([SOURCE_OF[n.source]], read[n.source], withTextPage({ ...newsRow(n, committees), text: n.text ?? null } as Row, "text", q.text_offset ?? 0, size, "search_state_news with this url and text_offset"), [
      n.text ? null : n.pdf_url ? "This post is a PDF. BetaNYC does not read its text; pdf_url links it." : "This copy has only the title and summary of this item, not its full text. The link has the whole page.",
      NEWS_CAUTION[n.source],
    ])))!;
  }
  const sources = q.source ? [q.source] : here;
  const m = matching("state_news", q.term);
  if (!m) return toolError(`search_state_news: ${TERM_RULE}`);
  const where = [...m.where];
  const args: unknown[] = [];
  if (q.source) { where.push("t.source = ?"); args.push(q.source); }
  if (q.from) { where.push("t.date >= ?"); args.push(q.from); }
  if (q.to) { where.push("t.date <= ?"); args.push(q.to); }
  if (q.language) { where.push("t.language = ?"); args.push(q.language.toLowerCase()); }
  if (q.type) { where.push("EXISTS (SELECT 1 FROM json_each(t.types_json) j WHERE lower(j.value) = ?)"); args.push(q.type.toLowerCase()); }
  const found = await searched(m, (term) => queryCorpus((db) => {
    const cond = where.join(" AND ") || "1";
    return {
      total: (db.prepare(`SELECT count(*) AS n FROM state_news t ${m.join} WHERE ${cond}`).get(...term, ...args) as { n: number }).n,
      rows: db.prepare(`SELECT ${NEWS_COLUMNS} FROM state_news t ${m.join} WHERE ${cond} ORDER BY t.date DESC, ${NEWS_MINUTE} DESC, t.id LIMIT ? OFFSET ?`).all(...term, ...args, page.limit, page.offset) as Row[],
      types: [...new Set((db.prepare("SELECT DISTINCT types_json FROM state_news WHERE source IN (SELECT value FROM json_each(?))").all(JSON.stringify(sources)) as Row[]).flatMap((r) => JSON.parse(r.types_json) as string[]))].sort(),
      noText: (db.prepare("SELECT count(*) AS n FROM state_news WHERE source = 'governor' AND text IS NULL AND date >= ? AND date <= ?").get(q.from ?? "", q.to ?? "9999") as { n: number }).n,
      assemblyFrom: (db.prepare("SELECT min(date) AS d FROM state_news WHERE source = 'assembly'").get() as { d: string | null }).d,
    };
  }));
  if (!found) return toolError(`search_state_news: this search could not be read. ${TERM_RULE}`);
  return answerOf(sources.map((k) => SOURCE_OF[k]), sources.map((k) => read[k]), {
    ...(q.term ? { term: q.term } : {}), sources, total: found.total, offset: page.offset, items: found.rows.map((n) => newsRow(n, committees)), ...(found.total ? {} : { types_in_copy: found.types }),
  }, [
    (shown) => pagingLine("items", shown, found.total, page),
    sources.includes("governor") && q.term && found.noText > 0 && `${found.noText.toLocaleString("en-US")} of the Governor's items from the dates searched have only their title and summary here, so words that are only in their text are not found.`,
    sources.includes("assembly") && found.assemblyFrom && (!q.from || q.from < found.assemblyFrom) && `The Assembly's site keeps no archive of its posts: this copy starts with ${found.assemblyFrom}.`,
    found.rows.some((n) => n.language !== "en") ? "An item with a language other than en is usually a translation of another item." : null,
    ...sources.map((k) => NEWS_CAUTION[k]),
    q.source ? null : SENATE_NEWS,
    !q.source && here.length < 2 ? `This copy has no ${here.includes("governor") ? "Assembly" : "Governor's"} news yet.` : null,
  ]);
}
