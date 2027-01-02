/**
 * scripts/lib/state-sites.js
 *
 * Pages of the Governor's, the Department of Civil Service's and the Assembly's websites, read into the local corpus by
 * scripts/fetch-state-sites.js (#301): State holidays (#298), executive orders (#297), the Governor's news (#300) and the
 * Assembly's news (#303). Parsers, tables and writers; no network here. (Its other Assembly pages: scripts/assembly/.)
 *
 * Each parser checks the page's shape and throws ContractError when it is not the one it knows, so a
 * page that changed writes nothing and the earlier copy stays. Names, titles and text are kept as
 * published: entities are decoded and runs of spaces closed, nothing else.
 */

import { ContractError, dropNonContent, elements, attr, decodeEntities, text } from "../assembly/html.js";

export const GOVERNOR = "https://www.governor.ny.gov";
export const ORDERS_URL = `${GOVERNOR}/executiveorders`;
export const PAST_ORDERS_URL = `${GOVERNOR}/past-executive-orders`;
export const NEWS_URL = `${GOVERNOR}/news`;
export const holidaysUrl = (year) => `https://www.cs.ny.gov/attendance_leave/${year}_legal_holidays.cfm`;
export const ASSEMBLY = "https://nyassembly.gov";
export const ASSEMBLY_NEWS_URL = `${ASSEMBLY}/new/`;
export const PAGE_SIZE = 100;
/** The daily read gets the full text of the Governor's news dated from this day on; `older-news` reads that of older items, a slice a run (#300). */
export const NEWS_TEXT_FROM = "2027-01-01";

const need = (ok, page, check) => {
  if (!ok) throw new ContractError(page, check, page === "holidays" ? "cs.ny.gov" : page.startsWith("Assembly") ? "nyassembly.gov" : "governor.ny.gov");
};
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const pad = (n) => String(n).padStart(2, "0");

/** "Dec 31, 2026" or "December 31, 2026" as 2026-12-31, or null. */
export function isoDay(s) {
  const m = /\b([A-Z][a-z]{2,8})\.? (\d{1,2}), (\d{4})\b/.exec(s ?? "");
  const month = m ? MONTHS.findIndex((x) => x.startsWith(m[1].toLowerCase())) + 1 : 0;
  if (!month) return null;
  const iso = `${m[3]}-${pad(month)}-${pad(m[2])}`;
  const day = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(iso) ? iso : null;
}

/** The text of an article, one line for each paragraph, heading, list item and line break. */
export function articleText(html) {
  return decodeEntities(dropNonContent(html).replace(/\s+/g, " ").replace(/<br\s*\/?>|<\/(?:p|h[1-6]|li|div|tr)>/gi, "\n").replace(/<[^>]*>/g, ""))
    .split("\n").map((l) => l.replace(/[\s\u00a0]+/g, " ").trim()).filter(Boolean).join("\n");
}

const first = (html, tag, cls) => elements(html, tag, cls)[0]?.inner ?? null;
const absolute = (href, site = GOVERNOR) => new URL(decodeEntities(href), site).href;

// ─── State holidays (#298) ────────────────────────────────────────────────────

/** One year's page: { year, title, applies_to, notes, holidays: [{ date, weekday, name, observed, footnote }] }. */
export function parseHolidays(html, year) {
  const page = dropNonContent(html);
  const start = page.search(/<h1[^>]*>\s*\d{4} Calendar of Legal Holidays/i);
  need(start >= 0, "holidays", "a heading \"<year> Calendar of Legal Holidays\"");
  const body = page.slice(start);
  const title = text(/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body)[1]);
  need(title.startsWith(`${year} `), "holidays", `the heading says ${year} (it says "${title}")`);
  const table = elements(body, "table", "dcs_table")[0];
  need(table, "holidays", "a table of holidays");
  const rows = elements(table.inner, "tr").map((r) => elements(r.inner, "td").map((c) => text(c.inner)));
  need(JSON.stringify(rows[0]) === JSON.stringify(["Month", "Date", "Day of Week", "Legal Holiday"]), "holidays", "the columns Month, Date, Day of Week, Legal Holiday");

  const paragraphs = (part) => elements(part, "p").map((p) => text(p.inner)).filter(Boolean);
  const before = paragraphs(body.slice(0, table.start));
  const after = paragraphs(body.slice(table.end).split(/<!-- end of body content|<!-- === footer|class="nys-global-footer"/i)[0]);
  const footnotes = new Map();
  const stars = [];
  for (const p of after) {
    const mark = /^\(\s*([a-z])\s*\)\s*(.+)$/s.exec(p);
    if (mark) footnotes.set(mark[1], mark[2]);
    else stars.push(p);
  }
  let month = 0;
  const holidays = rows.slice(1).map((cells) => {
    need(cells.length === 4, "holidays", "four cells in every row");
    if (cells[0]) month = MONTHS.indexOf(cells[0].toLowerCase()) + 1;
    need(month > 0 && /^\d{1,2}$/.test(cells[1]), "holidays", `a month and a day in the row "${cells.join(" | ")}"`);
    const date = `${year}-${pad(month)}-${pad(cells[1])}`;
    const weekday = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
    need(weekday === cells[2], "holidays", `${date} is a ${weekday}, and the page says ${cells[2]}`);
    const marks = [...cells[3].matchAll(/\(\s*([a-z])\s*\)/g)].map((m) => m[1]);
    for (const m of marks) need(footnotes.has(m), "holidays", `a footnote (${m})`);
    const name = cells[3].replace(/\(\s*[a-z]\s*\)/g, "").replace(/\s+/g, " ").trim();
    need(name, "holidays", `a name for ${date}`);
    return { date, weekday, name, observed: /\(observed\)/i.test(name), footnote: marks.map((m) => footnotes.get(m)).join(" ") || null };
  });
  need(holidays.length >= 10, "holidays", `at least 10 holidays (found ${holidays.length})`);
  need(before.some((p) => /applies only to/i.test(p)), "holidays", "who the calendar applies to");
  return { year, title, applies_to: before.find((p) => /applies only to/i.test(p)), notes: [...before.filter((p) => !/applies only to/i.test(p)), ...stars].join("\n"), holidays };
}

// ─── Lists on governor.ny.gov ─────────────────────────────────────────────────

/** What a list page says it has, and its rows' HTML. */
function listPage(html, page) {
  const count = /<span class="count">([\d,]+)<\/span>/i.exec(html)?.[1];
  need(count, page, "the number of results");
  const total = Number(count.replace(/,/g, ""));
  const rows = elements(html, "div", "views-row").map((r) => r.inner);
  need(rows.length && total, page, `rows (it says it has ${total}, and shows ${rows.length})`);
  return { total, rows };
}

/** The fields every list row has; `path`: what its link must start with, so one list is never read as the other. */
function listRow(row, page, path) {
  const h3 = first(row, "h3", "content-title");
  const href = h3 && attr(/<a\b[^>]*>/i.exec(h3)?.[0] ?? "", "href");
  const dates = first(row, "div", "content-dates");
  const title = h3 && text(h3);
  const date = isoDay(text(dates ?? ""));
  need(href && title && date, page, `a link, a title and a date in every row ("${text(row).slice(0, 80)}")`);
  const url = absolute(href);
  need(url.startsWith(`${GOVERNOR}${path}`), page, `links under ${path} (${url})`);
  const description = first(row, "div", "content-description");
  return {
    url, title, date,
    time: /(\d{1,2}:\d{2} [AP]M [A-Z]{2,4})/.exec(text(dates))?.[1].replace(/^(\d):/, "0$1:") ?? null,
    summary: text(description ?? "") || null,
  };
}

// ─── Executive orders (#297) ──────────────────────────────────────────────────

const ORDER_TITLE = /^(?:Executive Order(?: No\.?)?|No\.?)\s*(\d+(?:\.\d+)?)\s*:?\s+(.*)$/i;

/** A page of /executiveorders: { total, orders }. An order whose title has no number keeps it as null. */
export function parseOrderList(html) {
  const { total, rows } = listPage(html, "orders list");
  const orders = rows.map((row) => {
    const r = listRow(row, "orders list", "/executive-order/");
    const m = ORDER_TITLE.exec(r.title);
    const pdf = /<a\b[^>]*href="([^"]+\.pdf[^"]*)"/i.exec(row)?.[1];
    return { ...r, number: m?.[1] ?? null, pdf_url: pdf ? absolute(pdf) : null };
  });
  return { total, orders };
}

/** An order's own page: its text, or null when the page has none that can be read. */
export function parseOrderPage(html) {
  const page = dropNonContent(html);
  need(/class="[^"]*-executiveOrderPage/.test(page), "order", "an executive order's own page");
  const body = elements(page, "div", "executive_order").map((d) => articleText(d.inner)).join("\n");
  return { text: body.length >= 200 ? body : null };
}

/** /past-executive-orders: one row for each order it names with a date, under its governor. Two orders can share a PDF
 * ("No. 26, issued October 6, 2011 (…) and Executive Order No. 26.1, issued March 23, 2021 (…)"); the second one's url is
 * then the PDF's with #26.1. `also`: orders a title only mentions ("and its successors up to and including … 211.1"). */
export function parsePastOrders(html) {
  const page = dropNonContent(html);
  const heads = [...page.matchAll(/<h2[^>]*>\s*(Governor [^<]+?)\s*<\/h2>/g)];
  need(heads.length >= 6, "past orders", `a heading for each of six governors (found ${heads.length})`);
  const orders = [];
  heads.forEach((h, i) => {
    const governor = text(h[1]).replace(/^Governor /, "");
    const part = page.slice(h.index + h[0].length, heads[i + 1]?.index ?? page.length);
    for (const p of elements(part, "p")) {
      const links = elements(p.inner, "a").filter((a) => /\.pdf/i.test(attr(a.open, "href") ?? ""));
      links.forEach((a, k) => {
        const pdf_url = absolute(attr(a.open, "href"));
        // "147.28</a>, issued October 4, 2019": the date can follow the link.
        const beside = text(p.inner.slice(a.end, links[k + 1]?.start ?? p.inner.length)).replace(/^[;,\s]+|[;\s]+$/g, "");
        text(a.inner).split(/ and (?=Executive Order No\. ?[\d.]+, issued)/).forEach((label, part) => {
          const numbers = [...label.matchAll(/(?:^|No\. ?)(\d+(?:\.\d+)?)/g)].map((m) => m[1]);
          need(numbers.length, "past orders", `an order number in "${label.slice(0, 80)}"`);
          orders.push({
            governor, number: numbers[0], also: numbers.slice(1),
            title: /^\d/.test(label) ? `Executive Order No. ${label}${beside ? `, ${beside}` : ""}` : label,
            date: isoDay(/issued ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(label)?.[1] ?? /issued ([A-Z][a-z]+ \d{1,2}, \d{4})/.exec(beside)?.[1]),
            url: part ? `${pdf_url}#${numbers[0]}` : pdf_url, pdf_url,
          });
        });
      });
    }
  });
  const shown = new Set([...page.matchAll(/href="([^"]+\.pdf[^"]*)"/gi)].map((m) => absolute(m[1]))).size;
  need(new Set(orders.map((o) => o.pdf_url)).size === shown && shown >= 50, "past orders", `every PDF on the page read (${orders.length} read, ${shown} shown)`);
  return orders;
}

// ─── The Governor's news (#300) ───────────────────────────────────────────────

/** A page of /news: { total, items }. */
export function parseNewsList(html) {
  const { total, rows } = listPage(html, "news list");
  const items = rows.map((row) => {
    const types = text(first(row, "div", "content-category") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
    return { ...listRow(row, "news list", "/news/"), types, language: /<div lang="([a-z-]+)" class="content-right"/i.exec(row)?.[1] ?? "en" };
  });
  return { total, items };
}

/** A news item's own page: its text, or null when the page has none that can be read. */
export function parseNewsPage(html) {
  const page = dropNonContent(html);
  need(/class="[^"]*-newsPage/.test(page), "news item", "a news item's own page");
  const under = articleText(first(page, "div", "p-subheadline") ?? "");
  const body = elements(page, "div", "a-text__html").filter((d) => !/contactDetail/.test(d.open)).map((d) => articleText(d.inner)).join("\n");
  return { text: body.length >= 80 ? [under, body].filter(Boolean).join("\n\n") : null };
}

// ─── The Assembly's news (#303) ───────────────────────────────────────────────

/** Where a post on /new/ comes from, by the first part of its address. */
const ASSEMBLY_SECTIONS = { press: "Speaker's Press", comm: "Committee", publichearing: "Public Hearing", gan: "Grants Action News" };

/** nyassembly.gov/new/: one page of dated posts, newest first. */
export function parseAssemblyNews(html) {
  const posts = elements(dropNonContent(html), "a", "post-link").map((a) => {
    const href = attr(a.open, "href");
    const title = text(first(a.inner, "h3", "post-item-title") ?? "");
    const date = isoDay(text(first(a.inner, "div", "post-date") ?? ""));
    need(href && title && date, "Assembly news", `a link, a title and a date in every post ("${text(a.inner).slice(0, 80)}")`);
    const url = absolute(href, ASSEMBLY);
    const where = new URL(url).pathname.split("/")[1].toLowerCase();
    return { url, title, date, time: null, summary: text(first(a.inner, "div", "post-blurb") ?? "") || null, types: [ASSEMBLY_SECTIONS[where] ?? where], language: "en" };
  });
  need(posts.length >= 10, "Assembly news", `at least 10 posts (found ${posts.length})`);
  return posts;
}

/** A post's own page: its text, or the PDF it is. */
export function parseAssemblyPost(html) {
  const page = dropNonContent(html);
  const story = first(page, "article", "storytext");
  const pdf = story === null && /<a\b[^>]*href="([^"]+\.pdf[^"]*)"/i.exec(page)?.[1];
  need(story !== null || /id="storytitle"/.test(page), "Assembly post", "a story or a PDF's page");
  const body = story === null ? "" : articleText(story.replace(/<header>[\s\S]*?<\/header>/i, ""));
  return { text: body.length >= 40 ? body : null, pdf_url: pdf ? absolute(pdf, ASSEMBLY) : null };
}

// ─── Tables ───────────────────────────────────────────────────────────────────

export function ensureStateSitesSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS state_holiday_years (
      year INTEGER PRIMARY KEY, title TEXT NOT NULL, applies_to TEXT NOT NULL, notes TEXT, url TEXT NOT NULL, fetched_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS state_holidays (
      year INTEGER NOT NULL, date TEXT NOT NULL, weekday TEXT NOT NULL, name TEXT NOT NULL, observed INTEGER NOT NULL, footnote TEXT,
      PRIMARY KEY (date, name)
    );
    CREATE TABLE IF NOT EXISTS executive_orders (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL UNIQUE, governor TEXT NOT NULL, number TEXT, also_json TEXT NOT NULL DEFAULT '[]',
      title TEXT NOT NULL, date TEXT, summary TEXT, pdf_url TEXT, text TEXT, listed INTEGER NOT NULL DEFAULT 1,
      text_tried_at TEXT, text_failed_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS executive_orders_number ON executive_orders (number);
    CREATE VIRTUAL TABLE IF NOT EXISTS executive_orders_fts USING fts5(title, summary, text, tokenize='porter unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS state_news (
      id INTEGER PRIMARY KEY, source TEXT NOT NULL, url TEXT NOT NULL UNIQUE, title TEXT NOT NULL, types_json TEXT NOT NULL, language TEXT NOT NULL,
      date TEXT NOT NULL, time TEXT, summary TEXT, text TEXT, pdf_url TEXT, listed INTEGER NOT NULL DEFAULT 1,
      text_tried_at TEXT, text_failed_at TEXT, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS state_news_date ON state_news (source, date);
    CREATE VIRTUAL TABLE IF NOT EXISTS state_news_fts USING fts5(title, summary, text, tokenize='porter unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
}

const setState = (db, key, value) =>
  db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
export const state = (db, key) => db.prepare("SELECT value FROM sync_state WHERE key = ?").get(key)?.value ?? null;

/** Replace the years read, all of them together. `missing`: the years asked for that had no page. */
export function saveHolidays(db, pages, missing, at) {
  db.transaction(() => {
    for (const page of pages) {
      db.prepare("DELETE FROM state_holidays WHERE year = ?").run(page.year);
      db.prepare("INSERT OR REPLACE INTO state_holiday_years (year, title, applies_to, notes, url, fetched_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(page.year, page.title, page.applies_to, page.notes, holidaysUrl(page.year), at);
      const add = db.prepare("INSERT INTO state_holidays (year, date, weekday, name, observed, footnote) VALUES (?, ?, ?, ?, ?, ?)");
      for (const h of page.holidays) add.run(page.year, h.date, h.weekday, h.name, h.observed ? 1 : 0, h.footnote);
    }
    setState(db, "fetched_at_state_holidays", at);
    setState(db, "state_holidays_no_page", missing.join(","));
  })();
}

function index(db, table, id) {
  db.prepare(`DELETE FROM ${table}_fts WHERE rowid = ?`).run(id);
  db.prepare(`INSERT INTO ${table}_fts (rowid, title, summary, text) SELECT id, title, summary, text FROM ${table} WHERE id = ?`).run(id);
}

/** Add or update rows by url. A row whose title, summary or PDF changed has its text read again. Returns how many are new. */
function upsert(db, table, rows, at) {
  let added = 0;
  for (const r of rows) {
    const cols = Object.keys(r);
    const old = db.prepare(`SELECT * FROM ${table} WHERE url = ?`).get(r.url);
    if (!old) {
      const info = db.prepare(`INSERT INTO ${table} (${cols.join(", ")}, first_seen_at, last_seen_at) VALUES (${cols.map(() => "?").join(", ")}, ?, ?)`)
        .run(...Object.values(r), at, at);
      index(db, table, info.lastInsertRowid);
      added++;
      continue;
    }
    const changed = cols.some((c) => (old[c] ?? null) !== (r[c] ?? null));
    db.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(", ")}, last_seen_at = ? WHERE id = ?`).run(...Object.values(r), at, old.id);
    if (["title", "summary", "pdf_url"].some((c) => c in r && (old[c] ?? null) !== (r[c] ?? null))) {
      // A news row's PDF comes from its own page, so it is read again too.
      db.prepare(`UPDATE ${table} SET text = NULL, text_tried_at = NULL${"pdf_url" in r ? "" : ", pdf_url = NULL"} WHERE id = ?`).run(old.id);
    }
    if (changed) index(db, table, old.id);
  }
  return added;
}

/** Save both lists of orders together: the Governor's own, and the earlier governors' page. */
export function saveOrders(db, { governor, orders, past }, at) {
  return db.transaction(() => {
    const rows = [
      ...orders.map((o) => ({ url: o.url, governor, number: o.number, also_json: "[]", title: o.title, date: o.date, summary: o.summary, pdf_url: o.pdf_url, listed: 1 })),
      ...past.map((o) => ({ url: o.url, governor: o.governor, number: o.number, also_json: JSON.stringify(o.also), title: o.title, date: o.date, summary: null, pdf_url: o.pdf_url, listed: 1 })),
    ];
    const added = upsert(db, "executive_orders", rows, at);
    db.prepare("UPDATE executive_orders SET listed = 0 WHERE last_seen_at <> ?").run(at);
    setState(db, "fetched_at_executive_orders", at);
    setState(db, "executive_orders_governor", governor);
    setState(db, "executive_orders_shown", orders.length);
    return added;
  })();
}

/** Save one source's news rows ("governor", "assembly"). Rows that are no longer on the site's page stay.
 * `full` when every page was read; `total` is the number the site showed. */
export function saveNews(db, source, items, { total, full }, at) {
  return db.transaction(() => {
    const added = upsert(db, "state_news", items.map((n) => ({
      source, url: n.url, title: n.title, types_json: JSON.stringify(n.types), language: n.language, date: n.date, time: n.time, summary: n.summary, listed: 1,
    })), at);
    if (full) db.prepare("UPDATE state_news SET listed = 0 WHERE source = ? AND last_seen_at <> ?").run(source, at);
    setState(db, `fetched_at_${source}_news`, at);
    setState(db, `${source}_news_shown`, total);
    if (full) setState(db, `${source}_news_full_at`, at);
    return added;
  })();
}

/** Save what a row's own page gave: its text, or that it has none (null), and a PDF when the page gives one. */
export function saveText(db, table, id, { text: body, pdf_url }, at) {
  db.transaction(() => {
    db.prepare(`UPDATE ${table} SET text = ?, pdf_url = coalesce(?, pdf_url), text_tried_at = ?, text_failed_at = NULL WHERE id = ?`).run(body, pdf_url ?? null, at, id);
    index(db, table, id);
  })();
}
