#!/usr/bin/env node
/**
 * scripts/fetch-state-sites.js
 *
 * Read the State's holiday calendars (cs.ny.gov, #298), the executive orders (#297) and the Governor's news
 * (#300, governor.ny.gov), and the Assembly's news (#303, nyassembly.gov/new/) into the local corpus. Build time only: the server never calls these sites.
 *
 * Usage:
 *   node scripts/fetch-state-sites.js [--part=holidays,orders,news,assembly-news] [--max-pages=N]
 *
 *   --part       which to read (default: all)
 *   --max-pages  the most order and news pages to read for their text in this run (default 300)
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

export const PARTS = ["holidays", "orders", "news", "assembly-news"];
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

/** The text of rows that have none yet, newest first; `where` picks them. Returns { read, empty, failed }. */
async function readTexts({ db, get, now, log, maxPages }, table, where, parse) {
  const again = daysBefore(nyWallTime(now()), RETRY_DAYS);
  const rows = db.prepare(`SELECT id, url FROM ${table} WHERE text IS NULL AND (text_tried_at IS NULL OR substr(text_tried_at, 1, 10) < ?) AND ${where} ORDER BY date DESC, id DESC LIMIT ?`)
    .all(again, maxPages);
  const n = { read: 0, empty: 0, failed: 0 };
  for (const r of rows) {
    try {
      const body = parse((await get(r.url)).body);
      saveText(db, table, r.id, body, nyStamp(now()));
      n[body.text || body.pdf_url ? "read" : "empty"]++;
      if (!body.text && !body.pdf_url) log(`no readable text on ${r.url}`);
    } catch (e) {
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
  const orders = new Map();
  let total = null;
  let governor = null;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const { body } = await get(`${ORDERS_URL}?items_per_page=${PAGE_SIZE}&page=${page}`);
    const p = parseOrderList(body);
    governor ??= /<title>[^<]*\|\s*Governor ([^|<]+?)\s*[|<]/i.exec(body)?.[1] ?? null;
    total = p.total;
    for (const o of p.orders) orders.set(o.url, o);
    if (p.orders.length < PAGE_SIZE) break;
  }
  if (!governor) throw new Error("the orders list does not name its Governor");
  if (orders.size !== total) throw new Error(`read ${orders.size} orders and the site says it has ${total}; nothing saved`);
  const past = parsePastOrders((await get(PAST_ORDERS_URL)).body);
  const added = saveOrders(db, { governor, orders: [...orders.values()], past }, nyStamp(now()));
  for (const o of orders.values()) if (!o.number) log(`order with no number in its title: ${o.title}`);
  log(`orders: ${orders.size} by Governor ${governor}, ${past.length} of earlier governors, ${added} new`);
  const t = await readTexts(ctx, "executive_orders", "listed = 1 AND url LIKE '%/executive-order/%'", parseOrderPage);
  log(`order texts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

/** The list pages from the first one on: every one, or until `enough` says so of a page. */
async function newsPages(get, enough = () => false) {
  const items = new Map();
  let total = Infinity; // the least the site said while it was read: an item can be posted or removed meanwhile
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) throw new Error(`more than ${MAX_LIST_PAGES} news pages; nothing saved`);
    const p = parseNewsList((await get(`${NEWS_URL}?items_per_page=${PAGE_SIZE}&page=${page}`)).body);
    total = Math.min(total, p.total);
    for (const n of p.items) if (!items.has(n.url)) items.set(n.url, n);
    const last = (page + 1) * PAGE_SIZE >= p.total;
    if (!last && p.items.length < PAGE_SIZE) throw new Error(`news page ${page} has ${p.items.length} of ${PAGE_SIZE} items; nothing saved`);
    if (last || enough(p.items)) return { items, total };
  }
}

export async function readNews(ctx) {
  const { db, get, now, log } = ctx;
  const listed = new Set(db.prepare("SELECT url FROM state_news WHERE source = 'governor' AND listed = 1").all().map((r) => r.url));
  const last = state(db, "fetched_at_governor_news");
  const fullAt = state(db, "governor_news_full_at");
  const until = last && daysBefore(last, OVERLAP_DAYS);
  let full = !fullAt || fullAt.slice(0, 10) < daysBefore(nyWallTime(now()), FULL_DAYS);
  // The order is not strictly by date, so an old date alone does not end the daily read: nothing on the page is new either.
  let { items, total } = await newsPages(get, full ? undefined : (page) => page.every((n) => listed.has(n.url) && n.date < until));
  const have = new Set([...listed, ...items.keys()]).size;
  if (!full && have !== total) {
    log(`news: the copy would have ${have} items and the site says it has ${total}; reading every page`);
    full = true;
    ({ items, total } = await newsPages(get));
  }
  if (full && items.size < total) throw new Error(`read ${items.size} news items and the site says it has ${total}; nothing saved`);
  const added = saveNews(db, "governor", [...items.values()], { total, full }, nyStamp(now()));
  const stored = db.prepare("SELECT count(*) AS n FROM state_news WHERE source = 'governor'").get().n;
  log(`news: ${items.size} rows read${full ? " (every page)" : ""}, ${added} new, ${stored} stored, the site says ${total}`);
  const t = await readTexts(ctx, "state_news", `source = 'governor' AND date >= '${NEWS_TEXT_FROM}'`, parseNewsPage);
  log(`news texts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

export async function readAssemblyNews(ctx) {
  const { db, get, now, log } = ctx;
  const posts = parseAssemblyNews((await get(ASSEMBLY_NEWS_URL)).body);
  const added = saveNews(db, "assembly", posts, { total: posts.length, full: false }, nyStamp(now()));
  log(`Assembly news: ${posts.length} posts on the page, ${added} new`);
  const t = await readTexts(ctx, "state_news", "source = 'assembly' AND pdf_url IS NULL", parseAssemblyPost);
  log(`Assembly posts: ${t.read} read, ${t.empty} with no readable text, ${t.failed} failed`);
}

const READERS = { holidays: readHolidays, orders: readOrders, news: readNews, "assembly-news": readAssemblyNews };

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
  if (args.some((a) => !/^--(part|max-pages)=/.test(a)) || parts.some((p) => !PARTS.includes(p)) || !Number.isInteger(maxPages) || maxPages < 0) {
    console.error(`Usage: node scripts/fetch-state-sites.js [--part=${PARTS.join(",")}] [--max-pages=N]`);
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
    return await run(parts, { db, maxPages, now: () => new Date(), log: (s) => console.log(s), get: (url) => sites[new URL(url).hostname].get(url) });
  } finally {
    db.close();
  }
}

if (isMain(import.meta.url)) process.exitCode = await main();
