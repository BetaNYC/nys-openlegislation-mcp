#!/usr/bin/env node
/**
 * scripts/fetch-state-sites.js
 *
 * Read the State's holiday calendars (cs.ny.gov, #298), the executive orders (#297) and the Governor's news
 * (#300, governor.ny.gov), and the Assembly's news (#303, nyassembly.gov/new/) into the local corpus. Build time only: the server never calls these sites.
 *
 * Usage:
 *   node scripts/fetch-state-sites.js [--part=holidays,news,assembly-news,orders,older-news] [--max-pages=N]
 *
 *   --part       which to read (default: all but older-news)
 *   --max-pages  the most pages each part reads for their text in this run (default 300)
 *
 * The sites are read with scripts/assembly/fetch.js: one request at a time, at least 5 seconds apart (4 on the
 * Assembly's site, in one budget with its other readers), robots.txt obeyed, an honest User-Agent, and a full stop on a
 * 403, a 429 or a robot check.
 * The Senate's news is not read: nysenate.gov answers scripts with 403, and BetaNYC does not work around that.
 *
 *   holidays  last year's, this year's and next year's page. A year with no page is skipped.
 *   orders    every list page and the page of earlier governors' orders, then the text of each order that has none
 *             yet. The lists are saved only when as many orders were read as the site says it has.
 *   news      the first time, and again after 30 days, every list page (about 121); otherwise the newest pages, until a
 *             page has nothing new and is a week older than the last read. When the copy then has another number of
 *             items than the site says it has, every page is read at once. Then the text of items dated 2027-01-01 or later.
 *
 *   assembly-news  the one page of posts, and each new post's text. Posts that leave the page stay in the copy.
 *
 *   older-news     only when asked for: the text of the Governor's items dated before 2027-01-01 that have none yet, those in
 *             English first, then the newest. No list page is read.
 *
 * Each part is saved whole or not at all, except texts, which are saved one by one: a stopped run goes on where it
 * left off. Running it twice adds nothing twice. Exit: 0 all read; 1 a part failed (the others are saved, the
 * earlier copy of that part stays); 2 usage; 3 a site refused a request.
 */

import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssemblyFetcher, AssemblyStopError } from "./assembly/fetch.js";
import { nyStamp, nyWallTime } from "./lib/ny-time.js";
import { isMain } from "./lib/is-main.js";
import {
  ORDERS_URL, PAST_ORDERS_URL, NEWS_URL, ASSEMBLY_NEWS_URL, NEWS_TEXT_FROM, PAGE_SIZE, holidaysUrl,
  parseHolidays, parseOrderList, parseOrderPage, parsePastOrders, parseNewsList, parseNewsPage, parseAssemblyNews, parseAssemblyPost,
  ensureStateSitesSchema, saveHolidays, saveOrders, saveNews, saveText, state,
} from "./lib/state-sites.js";

// The orders come last: their many texts are saved one by one, and a run that is cut short goes on with them.
export const PARTS = ["holidays", "news", "assembly-news", "orders"];
const MAX_LIST_PAGES = 400;
const OVERLAP_DAYS = 7;
const RETRY_DAYS = 7;
const FULL_DAYS = 30;
const daysBefore = (day, n) => new Date(Date.parse(`${day.slice(0, 10)}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

/** @param {{ db: any, get: (url: string) => Promise<{ body: string }>, now: () => Date, log: (s: string) => void, maxPages: number }} ctx */
export async function readHolidays({ db, get, now, log }) {
  const year = Number(nyWallTime(now()).slice(0, 4));
  const pages = [];
  const missing = [];
  for (const y of [year - 1, year, year + 1]) {
    try {
      pages.push(parseHolidays((await get(holidaysUrl(y))).body, y));
    } catch (e) {
      if (e.status !== 404) throw e;
      missing.push(y);
    }
  }
  if (!pages.length) throw new Error("no year's holiday page was found");
  saveHolidays(db, pages, missing, nyStamp(now()));
  for (const p of pages) log(`holidays ${p.year}: ${p.holidays.length} rows`);
  for (const y of missing) log(`holidays ${y}: no page yet`);
}

/** A list's pages from the first one on: every one, or until `enough` says so of the rows so far.
 * @returns {Promise<{ rows: Map<string, any>, totals: number[], first: string }>} `totals`: what each page said it has */
async function listPages(get, url, parse, enough = () => false) {
  const rows = new Map();
  const totals = [];
  let first = "";
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) throw new Error(`more than ${MAX_LIST_PAGES} pages of ${url}; nothing saved`);
    const { body } = await get(`${url}?items_per_page=${PAGE_SIZE}&page=${page}`);
    first ||= body;
    const { total, items } = parse(body);
    // Something was removed: what came after it slipped to a page already read, unseen. The next run reads it again.
    if (total < totals.at(-1)) throw new Error(`${url} had ${totals.at(-1)} rows and then ${total} while it was read; nothing saved`);
    totals.push(total);
    for (const r of items) if (!rows.has(r.url)) rows.set(r.url, r);
    const last = (page + 1) * PAGE_SIZE >= total;
    if (!last && items.length < PAGE_SIZE) throw new Error(`page ${page} of ${url} has ${items.length} of ${PAGE_SIZE} rows; nothing saved`);
    if (last || enough(items, rows)) return { rows, totals, first };
  }
}

/** The text of rows that have none yet, newest first and those asked for before last, so pages that keep failing never hold up the rest; `where` picks them and `first` is a sort key put before the date. Returns { read, empty, failed }. */
async function readTexts({ db, get, now, log, maxPages }, table, where, parse, first = "") {
  const again = daysBefore(nyWallTime(now()), RETRY_DAYS);
  const rows = db.prepare(`SELECT id, url FROM ${table} WHERE text IS NULL AND (text_tried_at IS NULL OR substr(text_tried_at, 1, 10) < ?) AND ${where} ORDER BY coalesce(text_failed_at, text_tried_at) IS NOT NULL, coalesce(text_failed_at, text_tried_at), ${first} date DESC, id DESC LIMIT ?`)
    .all(again, maxPages);
  const n = { read: 0, empty: 0, failed: 0 };
  for (const r of rows) {
    try {
      const body = parse((await get(r.url)).body);
      saveText(db, table, r.id, body, nyStamp(now()));
      n[body.text || body.pdf_url ? "read" : "empty"]++;
      if (!body.text && !body.pdf_url) log(`no readable text on ${r.url}`);
    } catch (e) {
      // Marked before the stop, so that a page that is always refused is not the first one asked for every day.
      db.prepare(`UPDATE ${table} SET text_failed_at = ? WHERE id = ?`).run(nyStamp(now()), r.id);
      if (e instanceof AssemblyStopError) throw e;
      n.failed++;
      log(`${r.url}: ${e.message}`);
      if (e.status === 404) saveText(db, table, r.id, { text: null }, nyStamp(now()));
      if (n.failed >= 5) throw new Error(`${n.failed} pages of ${table} could not be read; stopped`);
    }
  }
  return n;
}

export async function readOrders(ctx) {
  const { db, get, now, log } = ctx;
  const { rows: orders, totals, first } = await listPages(get, ORDERS_URL, (body) => { const { total, orders: items } = parseOrderList(body); return { total, items }; });
  const governor = /<title>[^<]*\|\s*Governor ([^|<]+?)\s*[|<]/i.exec(first)?.[1];
  if (!governor) throw new Error("the orders list does not name its Governor");
  // A few pages, so a list that changed while it was read waits for the next run.
  if (totals.some((t) => t !== orders.size)) throw new Error(`read ${orders.size} orders and the site says it has ${[...new Set(totals)].join(", then ")}; nothing saved`);
  const past = parsePastOrders((await get(PAST_ORDERS_URL)).body);
  const added = saveOrders(db, { governor, orders: [...orders.values()], past }, nyStamp(now()));
  for (const o of orders.values()) if (!o.number) log(`order with no number in its title: ${o.title}`);
  log(`orders: ${orders.size} by Governor ${governor}, ${past.length} of earlier governors, ${added} new`);
  const t = await readTexts(ctx, "executive_orders", "listed = 1 AND url LIKE '%/executive-order/%'", parseOrderPage);
  log(`order texts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

export async function readNews(ctx) {
  const { db, get, now, log } = ctx;
  const listed = new Set(db.prepare("SELECT url FROM state_news WHERE source = 'governor' AND listed = 1").all().map((r) => r.url));
  const last = state(db, "fetched_at_governor_news");
  const fullAt = state(db, "governor_news_full_at");
  const until = last && daysBefore(last, OVERLAP_DAYS);
  let full = !fullAt || fullAt.slice(0, 10) < daysBefore(nyWallTime(now()), FULL_DAYS);
  // The order is not strictly by date, so an old date alone does not end the daily read: nothing on the page is new either.
  let { rows: items, totals } = await listPages(get, NEWS_URL, parseNewsList, full ? undefined : (page) => page.every((n) => listed.has(n.url) && n.date < until));
  const have = new Set([...listed, ...items.keys()]).size;
  if (!full && have !== totals.at(-1)) {
    log(`news: the copy would have ${have} items and the site says it has ${totals.at(-1)}; reading every page`);
    full = true;
    ({ rows: items, totals } = await listPages(get, NEWS_URL, parseNewsList));
  }
  // Items can be posted or moved in the quarter of an hour this takes. What the site said at first must be there; one
  // that slipped from a page not read yet to one already read is looked for once more from the top.
  const total = totals[0];
  if (full && items.size < total) {
    log(`news: ${items.size} of ${total} items; looking for the rest`);
    const again = await listPages(get, NEWS_URL, parseNewsList, (_, rows) => new Set([...items.keys(), ...rows.keys()]).size >= total);
    for (const [url, n] of again.rows) items.set(url, n);
    if (items.size < total) throw new Error(`read ${items.size} news items and the site says it has ${total}; nothing saved`);
  }
  const added = saveNews(db, "governor", [...items.values()], { total, full }, nyStamp(now()));
  const stored = db.prepare("SELECT count(*) AS n FROM state_news WHERE source = 'governor'").get().n;
  log(`news: ${items.size} rows read${full ? " (every page)" : ""}, ${added} new, ${stored} stored, the site says ${total}`);
  const t = await readTexts(ctx, "state_news", `source = 'governor' AND listed = 1 AND date >= '${NEWS_TEXT_FROM}'`, parseNewsPage);
  log(`news texts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

/** The text of the Governor's older items, `maxPages` a run (#300). */
export async function readOlderNews(ctx) {
  // Old pages do not change: one with no text, or gone, is asked for once, and one that failed again after a week.
  const where = `source = 'governor' AND listed = 1 AND date < '${NEWS_TEXT_FROM}' AND text_tried_at IS NULL`;
  const again = daysBefore(nyWallTime(ctx.now()), RETRY_DAYS);
  const t = await readTexts(ctx, "state_news", `${where} AND (text_failed_at IS NULL OR substr(text_failed_at, 1, 10) <= '${again}')`, parseNewsPage, "language <> 'en',");
  const left = ctx.db.prepare(`SELECT count(*) AS n FROM state_news WHERE ${where} AND text IS NULL`).get().n;
  ctx.log(`older news texts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed, ${left} still to read`);
}

export async function readAssemblyNews(ctx) {
  const { db, get, now, log } = ctx;
  const posts = parseAssemblyNews((await get(ASSEMBLY_NEWS_URL)).body);
  const added = saveNews(db, "assembly", posts, { total: posts.length, full: false }, nyStamp(now()));
  log(`Assembly news: ${posts.length} posts on the page, ${added} new`);
  const t = await readTexts(ctx, "state_news", "source = 'assembly' AND pdf_url IS NULL", parseAssemblyPost);
  log(`Assembly posts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

const READERS = { holidays: readHolidays, orders: readOrders, news: readNews, "assembly-news": readAssemblyNews, "older-news": readOlderNews };

/** Read the parts asked for, each on its own. Returns the exit code. */
export async function run(parts, ctx) {
  ensureStateSitesSchema(ctx.db);
  let code = 0;
  for (const part of parts) {
    try {
      await READERS[part](ctx);
    } catch (e) {
      // The fetcher of a site that refused answers every later request with the same stop.
      code = e instanceof AssemblyStopError ? 3 : code || 1;
      ctx.log(`✖ ${part}: ${e.message}. What was saved before stays.`);
    }
  }
  return code;
}

async function main() {
  const args = process.argv.slice(2);
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const parts = (value("part") ?? PARTS.join(",")).split(",");
  const maxPages = Number(value("max-pages") ?? 300);
  if (args.some((a) => !/^--(part|max-pages)=/.test(a)) || parts.some((p) => !Object.hasOwn(READERS, p)) || !Number.isInteger(maxPages) || maxPages < 0) {
    console.error(`Usage: node scripts/fetch-state-sites.js [--part=${Object.keys(READERS).join(",")}] [--max-pages=N]`);
    return 2;
  }
  const { default: Database } = await import("better-sqlite3");
  const path = process.env.NYS_CORPUS_DB ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data", "corpus.db");
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  const site = (name, host) => createAssemblyFetcher({
    hosts: new Set([host]), site: name, minIntervalMs: 5000,
    lockDir: join(process.env.NYS_STATE_SITES_LOCK_DIR ?? tmpdir(), `betanyc-${host}-fetch`),
  });
  const sites = { "www.governor.ny.gov": site("governor.ny.gov", "www.governor.ny.gov"), "www.cs.ny.gov": site("cs.ny.gov", "www.cs.ny.gov"), "nyassembly.gov": createAssemblyFetcher() };
  try {
    return await run(parts, { db, maxPages, now: () => new Date(), log: (s) => console.log(s), // Any other address goes to the Assembly's reader, which refuses what is not the Assembly's.
      get: (url) => (sites[new URL(url).hostname] ?? sites["nyassembly.gov"]).get(url) });
  } finally {
    db.close();
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
