// The Governor's orders, State news and the State's holidays (#297, #298, #300, #303): parsers, the reading script and the
// three tools. Offline: real pages read 2027-01-01 and trimmed (test/fixtures/state-sites), served by a stub.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";

const dir = mkdtempSync(join(tmpdir(), "state-sites-"));
process.env.NYS_CORPUS_DB = join(dir, "corpus.db");
after(() => rmSync(dir, { recursive: true, force: true }));

const S = await import("../scripts/lib/state-sites.js");
const { run, PARTS } = await import("../scripts/fetch-state-sites.js");
const { createAssemblyFetcher, AssemblyStopError, AssemblyFetchError, checkUrl, looksLikeChallenge } = await import("../scripts/assembly/fetch.js");
const { callTool } = await import("../dist/handlers.js");

const page = (f) => readFileSync(new URL(`./fixtures/state-sites/${f}`, import.meta.url), "utf8");
const P = { h26: page("holidays-2026.html"), h27: page("holidays-2027.html"), orders: page("orders-list.html"), past: page("past-orders.html"), o62: page("order-62.html"), o653: page("order-65.3.html"), news: page("news-list.html"), es: page("news-item-es.html"), en: page("news-item-en.html"), asm: page("assembly-news.html"), post: page("assembly-post.html"), pdf: page("assembly-post-pdf.html") };
const counted = (html, n) => html.replace(/(<span class="count">)[\d,]+/g, `$1${n}`);
const missing = (url) => { throw new AssemblyFetchError(`404 from ${url}`, { url, status: 404, kind: "status" }); };

/** The sites, as they answer: a list of 7 orders and 10 news items. `over` replaces single pages. */
function site(over = {}) {
  const asked = [];
  const get = async (url) => {
    asked.push(url);
    for (const [k, v] of Object.entries(over)) if (url.includes(k)) return { body: typeof v === "function" ? v(url) : v };
    if (url.endsWith("2026_legal_holidays.cfm")) return { body: P.h26 };
    if (url.endsWith("2027_legal_holidays.cfm")) return { body: P.h27 };
    if (url.includes("_legal_holidays")) return missing(url);
    if (url.includes("/executiveorders?")) return { body: counted(P.orders, S.parseOrderList(P.orders).orders.length) };
    if (url.endsWith("/past-executive-orders")) return { body: P.past };
    if (url.includes("/executive-order/no-62-")) return { body: P.o62 };
    if (url.includes("/executive-order/")) return { body: P.o653 };
    if (url === "https://nyassembly.gov/new/") return { body: P.asm };
    if (url.startsWith("https://nyassembly.gov/Press/")) return { body: P.post };
    if (url.startsWith("https://nyassembly.gov/")) return { body: P.pdf };
    if (url.includes("/news?")) return { body: counted(P.news, 10) };
    if (url.includes("/news/")) return { body: P.en };
    throw new Error(`not expected: ${url}`);
  };
  return { asked, get };
}
async function read(parts, over = {}, { at = "2027-01-01T01:00:00-05:00", path = process.env.NYS_CORPUS_DB, maxPages = 300 } = {}) {
  const db = new Database(path);
  const { asked, get } = site(over);
  const log = [];
  const code = await run(parts, { db, get, maxPages, now: () => new Date(at), log: (s) => log.push(s) });
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  return { code, asked, log: log.join("\n"), all, n: (t) => all(`SELECT count(*) AS n FROM ${t}`)[0].n, close: () => db.close() };
}
const fresh = (name) => ({ path: join(dir, `${name}.db`) });
const ask = async (tool, args = {}) => {
  const r = await callTool("", tool, args);
  const text = r.content.map((c) => c.text).join("\n");
  return { r, text, body: r.isError ? null : JSON.parse(r.content[0].text) };
};

test("older news: only when asked for, a slice a run, English first, then newest, and no list page", async () => {
  const o = fresh("older");
  const a = await read(["news"], { "/news?": newsSite(OLD.slice(0, 6)) }, o);
  a.all("UPDATE state_news SET language = 'es', date = '2026-12-30' WHERE id = 1 RETURNING id");
  a.all("UPDATE state_news SET date = '2020-05-0' || id WHERE id > 1 RETURNING id");
  a.all("UPDATE state_news SET date = '2027-01-01' WHERE id = 6 RETURNING id");
  a.all("UPDATE state_news SET listed = 0 WHERE id = 5 RETURNING id");
  a.all("UPDATE state_news SET text = NULL, text_tried_at = NULL RETURNING id");
  const url = Object.fromEntries(a.all("SELECT id, url FROM state_news").map((r) => [r.url, r.id]));
  a.close();
  const ids = (r) => r.asked.map((u) => url[u]);
  const b = await read(["older-news"], {}, { ...o, maxPages: 2 });
  assert.deepEqual([b.code, ids(b)], [0, [4, 3]], b.log);
  assert.match(b.log, /2 read, 0 with no readable text, 0 failed, 2 still to read/);
  b.close();
  const c = await read(["older-news"], {}, { ...o, maxPages: 2, at: "2027-01-02T01:00:00-05:00" });
  assert.deepEqual([c.code, ids(c)], [0, [2, 1]], c.log);
  assert.equal(c.all("SELECT count(*) AS n FROM state_news_fts WHERE state_news_fts MATCH 'text : a*'")[0].n, 4, "the text is searchable");
  c.close();
  const d = await read(["older-news"], {}, { ...o, at: "2027-01-03T01:00:00-05:00" });
  assert.deepEqual([d.code, d.asked], [0, []], "done: nothing is asked");
  d.close();
  assert.ok(!PARTS.includes("older-news"), "a plain run does not read them");
});

test("older news: pages that keep failing never hold up the ones behind them", async () => {
  const o = fresh("stuck");
  (await read(["news"], { "/news?": newsSite(OLD.slice(0, 50)) }, o)).close();
  const db = new Database(o.path);
  db.exec("UPDATE state_news SET date = '2026-01-01', text = NULL, text_tried_at = NULL; UPDATE state_news SET date = '2020-05-01' WHERE id = 1");
  const good = db.prepare("SELECT url FROM state_news WHERE id = 1").get().url;
  db.close();
  for (const status of [404, 503]) {
    const set = new Database(o.path);
    set.exec("UPDATE state_news SET text = NULL, text_tried_at = NULL, text_failed_at = NULL");
    set.close();
    const bad = (url) => { if (url === good) return P.en; throw new AssemblyFetchError(`${status} from ${url}`, { url, status, kind: "status" }); };
    let got = 0;
    for (let day = 1; day <= 20 && !got; day++) {
      const r = await read(["older-news"], { "/news/": bad }, { ...o, at: `2027-01-${String(day).padStart(2, "0")}T07:00:00-05:00` });
      got = r.all("SELECT count(*) AS n FROM state_news WHERE text IS NOT NULL")[0].n;
      r.close();
    }
    assert.equal(got, 1, `${status}: the page behind 49 bad ones is read`);
    const late = await read(["older-news"], { "/news/": bad }, { ...o, at: "2027-03-01T07:00:00-05:00" });
    assert.equal(late.asked.length, status === 404 ? 0 : 5, `${status}: a page that is gone is asked for once; one that failed, again after a week`);
    const next = await read(["older-news"], { "/news/": bad }, { ...o, at: "2027-03-02T07:00:00-05:00" });
    assert.ok(!next.asked.some((u) => late.asked.includes(u)));
    late.close(); next.close();
  }
});

test("older news: a page that is always refused stops that day's run, and not the next one's", async () => {
  const o = fresh("refused");
  (await read(["news"], { "/news?": newsSite(OLD.slice(0, 4)) }, o)).close();
  const db = new Database(o.path);
  db.exec("UPDATE state_news SET date = '2026-01-0' || id, text = NULL, text_tried_at = NULL");
  const bad = db.prepare("SELECT url FROM state_news WHERE id = 4").get().url;
  db.close();
  const refuse = (url) => { if (url === bad) throw new AssemblyStopError("403", { url, status: 403, kind: "blocked" }); return P.en; };
  const day = async (d) => { const r = await read(["older-news"], { "/news/": refuse }, { ...o, at: `2027-01-${d}T07:00:00-05:00` }); r.close(); return [r.code, r.asked.length]; };
  assert.deepEqual([await day("09"), await day("10"), await day("15"), await day("16")], [[3, 1], [0, 3], [0, 0], [3, 1]], "asked again after seven days");
});

// ── Parsers, on the real pages ───────────────────────────────────────────────

test("holidays: both years row by row, with the observed day and each footnote", () => {
  const a = S.parseHolidays(P.h26, 2026);
  assert.deepEqual(a.holidays.map((h) => h.date.slice(5)), ["01-01", "01-19", "02-12", "02-16", "05-25", "06-19", "07-04", "09-07", "10-12", "11-03", "11-11", "11-26", "12-25"]);
  const b = S.parseHolidays(P.h27, 2027);
  assert.deepEqual(b.holidays.map((h) => `${h.date.slice(5)} ${h.weekday} ${h.name}`), [
    "01-01 Friday New Year’s Day", "01-18 Monday Dr. Martin Luther King, Jr. Day", "02-12 Friday Lincoln's Birthday", "02-15 Monday Washington’s Birthday (Observed)",
    "05-31 Monday Memorial Day", "06-19 Saturday Juneteenth", "07-04 Sunday Independence Day", "07-05 Monday Independence Day (Observed)", "09-06 Monday Labor Day",
    "10-11 Monday Columbus Day", "11-02 Tuesday Election Day", "11-11 Thursday Veterans’ Day", "11-25 Thursday Thanksgiving Day", "12-25 Saturday Christmas Day",
  ]);
  const note = (d) => b.holidays.find((h) => h.date === d).footnote;
  assert.match(note("2027-06-19"), /^The State has not designated an alternate day of observance for Juneteenth/);
  assert.equal(note("2027-12-25"), note("2027-06-19"));
  assert.match(note("2027-07-04"), /falls on a Sunday it is observed on the following Monday/);
  assert.match(note("2027-11-02"), /not yet designated Election Day/);
  assert.equal(note("2027-07-05"), null);
  assert.match(b.applies_to, /applies only to classified service employees in the Executive Branch/);
  assert.match(b.notes, /\*\*All eligible full-time employees/);
});

test("holidays: a page that changed shape, or names another year or weekday, is refused", () => {
  for (const [bad, why] of [
    [P.h27.replace("Legal Holiday</td>", "Holiday</td>"), /columns/], [P.h27.replace("<td>Monday</td>", "<td>Tuesday</td>"), /is a Monday, and the page says Tuesday/],
    [P.h27.replace(/<table[\s\S]*<\/table>/, ""), /table/], [P.h27.replace(/<p><strong>\(c\)[\s\S]*?<\/p>/, ""), /footnote \(c\)/], ["<html>Down for maintenance</html>", /heading/],
  ]) assert.throws(() => S.parseHolidays(bad, 2027), why);
  assert.throws(() => S.parseHolidays(P.h26, 2027), /heading says 2027/);
});

test("orders: the list, two order pages and the page of earlier governors", () => {
  const { total, orders } = S.parseOrderList(P.orders);
  assert.equal(total, 243);
  const by = Object.fromEntries(orders.map((o) => [o.number, o]));
  for (const n of ["66", "65", "65.1", "65.2", "65.3", "62", "47.25", "40"]) assert.ok(by[n], `No. ${n}`); // "No 62:", "No.40:", "Executive Order 47.25:"
  assert.equal(by["65.3"].date, "2026-12-31");
  assert.equal(by["65.3"].pdf_url, "https://www.governor.ny.gov/sites/default/files/2026-12/eo_65.3.pdf");
  assert.match(S.parseOrderPage(P.o653).text, /^No\. 65\.3\nEXECUTIVE ORDER\n[\s\S]*until January 30, 2027\.[\s\S]*BY THE GOVERNOR\nSecretary to the Governor$/);
  assert.match(S.parseOrderPage(P.o62).text, /data center/i);
  const past = S.parsePastOrders(P.past);
  assert.equal(past.length, 106);
  assert.equal(new Set(past.map((o) => o.pdf_url)).size, 105, "two orders share one PDF");
  assert.equal(new Set(past.map((o) => o.url)).size, 106);
  assert.deepEqual([...new Set(past.map((o) => o.governor))].map((g) => [g, past.filter((o) => o.governor === g).length]),
    [["Andrew M Cuomo", 43], ["David A Paterson", 14], ["Eliot L Spitzer", 5], ["George E Pataki", 12], ["Mario M Cuomo", 31], ["Nelson A Rockefeller", 1]]);
  const find = (g, n) => past.find((o) => o.governor.startsWith(g) && o.number === n);
  assert.deepEqual([find("Andrew", "147.28").date, find("Andrew", "147.28").title], ["2019-10-04", "Executive Order No. 147.28, issued October 4, 2019"]);
  assert.deepEqual([find("Andrew", "26").also, find("Andrew", "26").date, find("Andrew", "26.1").date], [[], "2011-10-06", "2021-03-23"]);
  assert.match(find("Andrew", "26.1").title, /^Executive Order No\. 26\.1, issued March 23, 2021 \(Statewide/);
  assert.deepEqual(find("Andrew", "211").also, ["211.1"]);
  assert.equal(find("Andrew", "198.19").date, null); // the page gives none
  assert.throws(() => S.parsePastOrders(P.past.replace("Executive Order No. 95, issued March", "The order of March")), /order number/);
  assert.throws(() => S.parseOrderPage("<html>x</html>"), /contract/);
});

test("news: the list with its labels and languages, and two items' text without the contact lines", () => {
  const { total, items } = S.parseNewsList(P.news);
  assert.deepEqual([total, items.length], [12086, 10]);
  assert.deepEqual([items[1].language, items[1].types], ["es", ["Español", "Press Release"]]);
  assert.deepEqual([items[0].date, items[0].time], ["2026-12-31", "04:50 PM EST"]);
  assert.match(S.parseNewsPage(P.es).text, /^Inversión Conjunta/);
  assert.doesNotMatch(S.parseNewsPage(P.en).text, /474-8418|Contact us/);
  assert.throws(() => S.parseNewsList(P.news.replace(/<span class="count">/g, "<span>")), /number of results/);
  assert.throws(() => S.parseNewsList(P.news.replace("Dec 31, 2026", "yesterday")), /a date in every row/);
});

test("the Assembly's page of posts, a story and a PDF post", () => {
  const posts = S.parseAssemblyNews(P.asm);
  assert.equal(posts.length, 53);
  assert.deepEqual(posts[0].types, ["Speaker's Press"]);
  assert.equal(posts[0].url, "https://nyassembly.gov/Press/?sec=story&story=120171");
  assert.deepEqual([...new Set(posts.flatMap((p) => p.types))].sort(), ["Committee", "Grants Action News", "Public Hearing", "Speaker's Press"]);
  assert.match(S.parseAssemblyPost(P.post).text, /^Speaker Carl Heastie announced today/);
  assert.deepEqual([S.parseAssemblyPost(P.pdf).text, /20261208\.pdf/.test(S.parseAssemblyPost(P.pdf).pdf_url)], [null, true]);
  assert.throws(() => S.parseAssemblyNews(P.asm.replaceAll("post-link", "card")), /at least 10 posts/);
  assert.throws(() => S.parseAssemblyPost("<html>x</html>"), /nyassembly\.gov Assembly post page/);
});

test("an Assembly post that leaves the page stays in the copy", async () => {
  const o = fresh("asm");
  (await read(["assembly-news"], {}, o)).close();
  const b = await read(["assembly-news"], { "/new/": P.asm.replace(/<a class="post-link[\s\S]*?<\/a>/, "") }, { ...o, at: "2027-01-01T02:00:00-05:00" });
  assert.deepEqual([b.code, b.n("state_news"), b.asked.length], [0, 53, 1], b.log);
  b.close();
});

// ── The reading script ───────────────────────────────────────────────────────

test("a whole read, then the same read again: nothing is added or asked twice", async () => {
  const a = await read(["holidays", "orders", "news", "assembly-news"]);
  assert.equal(a.code, 0, a.log);
  const sizes = ["state_holidays", "executive_orders", "state_news", "executive_orders_fts", "state_news_fts"].map(a.n);
  assert.deepEqual([sizes[0], sizes[2]], [27, 63]);
  assert.equal(sizes[1], 106 + S.parseOrderList(P.orders).orders.length);
  assert.ok(a.all("SELECT 1 FROM executive_orders WHERE text IS NOT NULL").length, "orders have their text");
  assert.equal(a.all("SELECT 1 FROM state_news WHERE source = 'governor' AND text IS NOT NULL").length, 0, "items of 2026 keep the summary only");
  a.close();
  const b = await read(["holidays", "orders", "news", "assembly-news"], {}, { at: "2027-01-01T02:00:00-05:00" });
  assert.equal(b.code, 0, b.log);
  assert.deepEqual(["state_holidays", "executive_orders", "state_news", "executive_orders_fts", "state_news_fts"].map(b.n), sizes);
  assert.ok(!b.asked.some((u) => /\/(executive-order|news)\/|story=/.test(u)), "no order or item page is read again");
  b.close();
});

test("a new item is added with its full text, and a changed order is read again", async () => {
  const o = fresh("new");
  (await read(["orders", "news"], {}, o)).close();
  const item = P.news.split('<div class="views-row">')[1].replace(/\/news\/[^"]+/, "/news/a-new-one").replace("Dec 31, 2026", "Jan 04, 2027");
  const news = counted(P.news, 11).replace('<div class="views-row">', `<div class="views-row">${item}<div class="views-row">`);
  const orders = counted(P.orders, S.parseOrderList(P.orders).orders.length).replace("until January 30, 2027.", "until January 31, 2027.");
  const b = await read(["orders", "news"], { "/news?": news, "/executiveorders?": orders }, { ...o, at: "2027-01-05T08:00:00-05:00" });
  assert.equal(b.code, 0, b.log);
  assert.equal(b.n("state_news"), 11);
  assert.deepEqual(b.asked.filter((u) => /\/(executive-order|news)\//.test(u)).map((u) => u.split("/").pop().slice(0, 12)), ["no-653-exten", "a-new-one"]);
  assert.match(b.all("SELECT text FROM state_news WHERE url LIKE '%a-new-one'")[0].text, /Largest AI Developers/);
  b.close();
});

/** /news as a list of ids: newest (400 and up) dated 2027, the rest 2020. `count` can say something else. */
const newsSite = (ids, count = ids.length) => (url) => {
  const p = Number(new URL(url).searchParams.get("page"));
  const row = (i) => `<div class="views-row"><h3 class="content-title"><a href="/news/i${i}">Item ${i}</a></h3><div class="content-category">Press Release</div><div class="content-dates">${i >= 400 ? "Jan 04, 2027" : "Mar 01, 2020"} | 1:05 PM EST</div></div>`;
  return `<span class="count">${count}</span>${ids.slice(p * 100, p * 100 + 100).map(row).join("")}`;
};
const OLD = Array.from({ length: 350 }, (_, i) => i);

test("the daily news read: one page when nothing is new, and every page when the count does not match", async () => {
  const o = fresh("pages");
  const a = await read(["news"], { "/news?": newsSite(OLD) }, o);
  assert.deepEqual([a.code, a.n("state_news"), a.asked.length], [0, 350, 4], a.log);
  assert.equal(a.all("SELECT time FROM state_news LIMIT 1")[0].time, "01:05 PM EST");
  a.close();
  const b = await read(["news"], { "/news?": newsSite(OLD) }, { ...o, at: "2027-01-01T02:00:00-05:00" });
  assert.equal(b.asked.length, 1, "nothing new: one page");
  b.close();
  // An old-dated item, new to us, on page two, with nothing new on page one.
  const c = await read(["news"], { "/news?": newsSite([...OLD.slice(0, 120), 399, ...OLD.slice(120)]) }, { ...o, at: "2027-01-01T03:00:00-05:00" });
  assert.deepEqual([c.code, c.n("state_news")], [0, 351], c.log);
  assert.match(c.log, /would have 350 items and the site says it has 351; reading every page/);
  c.close();
  // One item is gone from the site: it stays, marked, and the next day is one page again.
  const gone = [...OLD.slice(0, 120), ...OLD.slice(120)];
  const d = await read(["news"], { "/news?": newsSite(gone) }, { ...o, at: "2027-01-01T04:00:00-05:00" });
  assert.deepEqual([d.code, d.n("state_news"), d.all("SELECT url FROM state_news WHERE listed = 0").length], [0, 351, 1], d.log);
  d.close();
  const e = await read(["news"], { "/news?": newsSite(gone) }, { ...o, at: "2027-01-01T05:00:00-05:00" });
  assert.equal(e.asked.length, 1, e.log);
  e.close();
  const f = await read(["news"], { "/news?": newsSite(gone) }, { ...o, at: "2027-02-15T05:00:00-05:00" });
  assert.ok(f.asked.length >= 4, "every page again after 30 days");
  f.close();
});

test("news that does not add up is not saved, and its date does not move", async () => {
  const o = fresh("short");
  for (const [what, site, why] of [["one item short", newsSite(OLD.slice(0, 99), 100), /has 99 of 100|read 99 news items/], ["a page with no rows", newsSite([], 352), /rows \(it says it has 352, and shows 0\)/], ["an empty list", newsSite([]), /rows \(it says it has 0/]]) {
    const r = await read(["news"], { "/news?": site }, o);
    assert.deepEqual([r.code, r.n("state_news"), r.all("SELECT 1 FROM sync_state WHERE key LIKE '%governor_news%'").length], [1, 0, 0], what);
    assert.match(r.log, why, what);
    r.close();
  }
});

test("an Assembly post whose title changed is read again, its PDF too", async () => {
  const o = fresh("asmchanged");
  const a = await read(["assembly-news"], {}, o);
  assert.match(a.all("SELECT pdf_url FROM state_news WHERE title LIKE '%Deed Theft%'")[0].pdf_url, /20261208\.pdf/);
  a.close();
  const b = await read(["assembly-news"], { "/new/": P.asm.replaceAll("Deed Theft", "Deed Theft (new date)"), "/comm/?id=22&sec=story&story=120116": P.post }, { ...o, at: "2027-01-01T02:00:00-05:00" });
  assert.equal(b.asked.length, 2, b.log);
  const row = b.all("SELECT pdf_url, text FROM state_news WHERE title LIKE '%new date%'")[0];
  assert.equal(row.pdf_url, null);
  assert.match(row.text, /^Speaker Carl Heastie/);
  b.close();
});

test("a page that changed, a count that does not match or a refusal writes nothing of that part", async () => {
  const o = fresh("bad");
  const a = await read(["orders", "news", "holidays"], { "/executiveorders?": P.orders, "/news?": P.news, "2027_legal": "<html>new design</html>" }, o);
  assert.equal(a.code, 1);
  assert.match(a.log, /page 0 of \S+executiveorders has 8 of 100 rows; nothing saved/);
  assert.match(a.log, /page 0 of \S+\/news has 10 of 100 rows; nothing saved/);
  assert.deepEqual([a.n("executive_orders"), a.n("state_news")], [0, 0]);
  assert.equal(a.n("state_holidays"), 0, "2026 was good and 2027 was not: neither is saved");
  assert.equal(a.all("SELECT 1 FROM sync_state WHERE key LIKE 'fetched_at_%'").length, 0);
  a.close();
  const stop = (url) => { throw new AssemblyStopError(`403 Forbidden from ${url}`, { url, status: 403, kind: "blocked" }); };
  (await read(["orders"], {}, o)).close();
  const b = await read(["orders", "holidays"], { "governor.ny.gov": stop }, { ...o, at: "2027-01-09T08:00:00-05:00" });
  assert.equal(b.code, 3);
  assert.ok(b.n("executive_orders") > 106, "the earlier copy stays");
  assert.equal(b.all("SELECT value FROM sync_state WHERE key = 'fetched_at_executive_orders'")[0].value.slice(0, 10), "2027-01-01", "and keeps its date");
  assert.equal(b.n("state_holidays"), 27, "the other site is still read");
  b.close();
});

test("an order page with no readable text is reported and not stored as empty", async () => {
  const o = fresh("empty");
  const a = await read(["orders"], { "/executive-order/no-62-": P.o62.replace(/<div class="a-text__html[\s\S]*$/, "</div>") }, o);
  assert.equal(a.code, 0);
  assert.match(a.log, /no readable text on .*no-62-/);
  assert.equal(a.all("SELECT text FROM executive_orders WHERE number = '62'")[0].text, null);
  a.close();
});

test("the reader keeps to its own site and waits", async () => {
  assert.throws(() => checkUrl("https://nyassembly.gov/", new Set(["www.cs.ny.gov"])), /not www\.cs\.ny\.gov/);
  let t = 0;
  const waits = [];
  const f = createAssemblyFetcher({
    hosts: new Set(["www.governor.ny.gov"]), site: "governor.ny.gov", minIntervalMs: 5000, lockDir: join(dir, "lock"), now: () => t, sleep: async (ms) => { waits.push(ms); t += ms; },
    fetchImpl: async (url) => new Response(url.endsWith("robots.txt") ? "User-agent: *\nDisallow: /search/" : "no", { status: url.endsWith("/news") ? 403 : 200 }),
  });
  await assert.rejects(f.get("https://www.governor.ny.gov/news"), /stop the governor\.ny\.gov step/);
  assert.ok(waits.some((ms) => ms === 5000), String(waits));
  await assert.rejects(f.get("https://www.governor.ny.gov/executiveorders"), AssemblyStopError, "and asks nothing more");
  const named = (title) => looksLikeChallenge(200, new Headers(), `<html><title>${title}</title>`);
  for (const t of ["Just a moment...", "Attention Required! | Cloudflare", "Access Denied", "Security check", "Are you a robot?"]) assert.equal(named(t), true, t);
  for (const t of ["Governor Hochul Announces New Security Checkpoints at JFK", "Statement on Patients Who Were Access Denied Care", "Attorney General Warns of Fake Captcha Scams"]) assert.equal(named(`${t} | Governor Kathy Hochul`), false, t);
});

// ── The tools, on the copy made above ────────────────────────────────────────

test("get_state_holidays: July 4 and 5 and June 19, 2027, a day that is not one, and a year not posted", async () => {
  const j4 = await ask("get_state_holidays", { date: "2027-07-04" });
  assert.equal(j4.body.items[0].name, "Independence Day");
  assert.equal(j4.body.same_holiday_on_another_day[0].date, "2027-07-05");
  assert.match(j4.text, /does not by itself mean the Legislature is out/);
  assert.match(j4.text, /2027_legal_holidays\.cfm/);
  assert.equal((await ask("get_state_holidays", { date: "2027-07-05" })).body.items[0].observed, true);
  assert.match((await ask("get_state_holidays", { date: "2027-06-19" })).body.items[0].footnote, /not designated an alternate day/);
  assert.equal((await ask("get_state_holidays", { date: "2027-07-06" })).body.on_the_calendar, false);
  const y = await ask("get_state_holidays", { year: 2028 });
  assert.match(y.text, /had not posted a 2028 calendar/);
  assert.equal(y.body.posted, false);
  for (const year of [2019, 2030]) {
    const r = await ask("get_state_holidays", { year });
    assert.match(r.text, /BetaNYC did not look for one/, String(year));
    assert.equal(r.body.posted, null);
  }
  assert.equal((await ask("get_state_holidays", { year: 2027 })).body.items.length, 14);
  assert.equal((await ask("get_state_holidays", { year: 2027, date: "2026-01-01" })).r.isError, true);
  assert.equal((await ask("get_state_holidays", { date: "2027-02-30" })).r.isError, true);
});

test("get_legislature_schedule names a holiday beside the session days", async () => {
  const db = new Database(process.env.NYS_CORPUS_DB);
  const { ensureAssemblySiteSchema } = await import("../scripts/lib/assembly-site-store.js");
  ensureAssemblySiteSchema?.(db);
  db.close();
  const { holidaysBetween } = await import("../dist/stateSites.js");
  assert.deepEqual((await holidaysBetween("2027-01-15", "2027-01-20")).map((h) => [h.date, h.name]), [["2027-01-18", "Dr. Martin Luther King, Jr. Day"]]);
  assert.deepEqual(await holidaysBetween("2027-01-19", "2027-01-20"), []);
  assert.equal(await holidaysBetween("2027-12-28", "2028-01-03"), null, "a year with no calendar is not \"no holidays\"");
});

test("find_executive_orders: the latest on measles, its family, and its text", async () => {
  const m = await ask("find_executive_orders", { term: "measles" });
  assert.deepEqual(m.body.items.map((o) => o.number).slice(0, 4), ["65.3", "65.2", "65.1", "65"]);
  const o = await ask("find_executive_orders", { number: "No. 65.3" });
  assert.deepEqual(o.body.family.map((f) => f.number), ["65", "65.1", "65.2", "65.3"]);
  assert.match(o.body.text, /until January 30, 2027/);
  assert.match(o.text, /do not say whether an order is in force/);
  assert.match(o.text, /Link to this record: https:\/\/www\.governor\.ny\.gov\/executive-order\/no-653/);
  const d = await ask("find_executive_orders", { term: "data centers" });
  assert.equal(d.body.items[0].number, "62");
  const part = await ask("find_executive_orders", { number: "62", text_offset: 9000 });
  assert.equal(part.body.betanyc.text_page.text_offset, 9000);
});

test("find_executive_orders: a number two governors used lists both; earlier governors are said to be partial", async () => {
  const two = await ask("find_executive_orders", { number: "147" });
  assert.ok(two.body, two.text);
  assert.deepEqual(two.body.items.map((o) => o.governor).sort(), ["Andrew M Cuomo", "Mario M Cuomo"]);
  assert.match(two.text, /numbers start over with each governor/);
  for (const governor of ["Governor Andrew M. Cuomo", "andrew cuomo"]) {
    const one = await ask("find_executive_orders", { number: "147", governor });
    assert.deepEqual(one.body.family.map((f) => f.number), ["147", "147.28", "147.36", "147.37", "147.38", "147.40", "147.41", "147.42"], governor);
    assert.equal(one.body.text, null);
    assert.match(one.text, /not every order they signed/);
  }
  const own = await ask("find_executive_orders", { number: "26.1", governor: "Andrew Cuomo", from: "2021-01-01" });
  assert.deepEqual([own.body.number, own.body.date], ["26.1", "2021-03-23"]);
  const named = await ask("find_executive_orders", { number: "211.1" });
  assert.equal(named.body.number, "211");
  assert.match(named.text, /no entry of its own for 211\.1[\s\S]*the date is No\. 211's/);
  const late = await ask("find_executive_orders", { number: "65.3", to: "2020-01-01" });
  assert.equal(late.body.outside_the_dates[0].number, "65.3");
  assert.match(late.text, /lists an order with the number 65\.3, but not in the dates asked for/);
  assert.doesNotMatch(late.text, /lists no order/);
  assert.match((await ask("find_executive_orders", { number: "211.1", from: "2022-01-01" })).text, /no entry of its own for 211\.1\. No\. 211 names it in its title, and No\. 211 is not in the dates/);
  assert.match((await ask("find_executive_orders", { number: "198.19", from: "2022-01-01" })).text, /198\.19 and gives it no date, so whether it is in the dates asked for is not known/);
  const none = await ask("find_executive_orders", { number: "147.99" });
  assert.deepEqual(Object.keys(none.body.same_whole_number).sort(), ["Andrew M Cuomo", "Mario M Cuomo"]);
  assert.match((await ask("find_executive_orders", { term: "zebra" })).text, /No orders found/);
  assert.equal((await ask("find_executive_orders", { number: "sixty" })).r.isError, true);
  assert.equal((await ask("find_executive_orders", { term: '"' })).r.isError, true);
  const some = await ask("find_executive_orders", { from: "2011-01-01", to: "2011-12-31", governor: "Cuomo", limit: 2 });
  assert.equal(some.body.items.length, 2);
  assert.match(some.text, /call again with offset 2/);
});

test("search_state_news: newest first, both sources, Spanish labelled, filters, one item, and what it is", async () => {
  const gov = await ask("search_state_news", { source: "governor", from: "2026-12-28", to: "2027-01-03" });
  assert.equal(gov.body.total, 10);
  assert.ok(gov.body.items.some((n) => n.language === "es"));
  assert.match(gov.text, /own account, not independent reporting/);
  assert.match(gov.text, /As of 2027-01-01T02/);
  assert.doesNotMatch(gov.text, /nyassembly\.gov|Senate news/);
  const all = await ask("search_state_news");
  assert.equal(all.body.total, 63);
  assert.deepEqual([...new Set(all.body.items.map((n) => n.source))].sort(), ["assembly", "governor"]);
  assert.deepEqual(all.body.items.map((n) => n.date), all.body.items.map((n) => n.date).sort().reverse());
  assert.match(all.text, /Official record: Pressroom[\s\S]*Official record: What's New/);
  assert.match(all.text, /Senate news is not included[\s\S]*nysenate\.gov\/news-and-issues/);
  assert.match(all.text, /this copy starts with 2026-07-14/);
  const day = gov.body.items.filter((n) => n.date === "2026-12-31").map((n) => n.time);
  const minute = (t) => (Number(t.slice(0, 2)) % 12 + (t.includes("PM") ? 12 : 0)) * 60 + Number(t.slice(3, 5));
  assert.deepEqual(day.map(minute), day.map(minute).sort((a, b) => b - a), "the latest of a day first");
  const en = await ask("search_state_news", { term: "housing", language: "EN", type: "press release" });
  assert.ok(en.body.total >= 1 && en.body.items.every((n) => n.language === "en"));
  const one = await ask("search_state_news", { url: gov.body.items[0].url });
  assert.equal(one.body.text, null);
  assert.match(one.text, /only the title and summary of this item/);
  assert.match((await ask("search_state_news", { type: "Tweet" })).text, /No items found/);
  assert.equal((await ask("search_state_news", { url: "https://example.com/news/x" })).r.isError, true);
});

test("search_state_news: what the Assembly announced in December, a post's text, a PDF post, and its committee", async () => {
  const db = new Database(process.env.NYS_CORPUS_DB);
  db.exec("CREATE TABLE IF NOT EXISTS assembly_committees (key TEXT, version INTEGER, committee_id INTEGER, name TEXT)");
  db.prepare("INSERT INTO assembly_committees (key, version, committee_id, name) VALUES ('x', 1, 22, 'Housing (test)')").run();
  db.close();
  const dec = await ask("search_state_news", { source: "assembly", from: "2026-12-01", to: "2026-12-31", limit: 50 });
  assert.ok(dec.body.total >= 9 && dec.body.items.every((n) => n.source === "assembly" && n.url.startsWith("https://nyassembly.gov/")));
  const cruz = dec.body.items.find((n) => /Catalina Cruz Majority Leader/.test(n.title));
  const post = await ask("search_state_news", { url: cruz.url });
  assert.match(post.body.text, /39th Assembly District/);
  assert.doesNotMatch(post.body.text, /FOR IMMEDIATE RELEASE/);
  const theft = dec.body.items.find((n) => /Deed Theft/.test(n.title));
  assert.equal(theft.committee, "Housing (test)");
  assert.match((await ask("search_state_news", { url: theft.url })).text, /This post is a PDF/);
});

test("search_state_news: Senate news gives the plain reason and the link, never an empty list alone", async () => {
  const r = await ask("search_state_news", { source: "senate", term: "budget" });
  assert.equal(r.body.included, false);
  assert.match(r.text, /does not let programs read it[\s\S]*does not mean the Senate published nothing[\s\S]*https:\/\/www\.nysenate\.gov\/news-and-issues/);
});

test("a list cut to fit gives one offset for the next page, the right one", async () => {
  const db = new Database(process.env.NYS_CORPUS_DB);
  const add = db.prepare("INSERT INTO state_news (source, url, title, types_json, language, date, summary, first_seen_at, last_seen_at) VALUES ('governor', ?, 'Long', '[]', 'xx', '2020-01-01', ?, '', '')");
  for (let i = 0; i < 50; i++) add.run(`https://www.governor.ny.gov/news/long-${i}`, "word ".repeat(300));
  db.close();
  const r = await ask("search_state_news", { language: "xx", limit: 50 });
  const offsets = [...r.text.matchAll(/with offset (\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(offsets, [r.body.items.length]);
  assert.ok(r.body.items.length < 50);
  assert.match(r.text, /to keep the answer under/);
  assert.equal((await ask("search_state_news", { language: "xx", limit: 50, offset: offsets[0] })).body.items[0].url === r.body.items.at(-1).url, false);
});

test("a holiday taken off the State's page does not stop the corpus release", async () => {
  const { compareRowCounts } = await import("../scripts/lib/corpus-release.js");
  const before = { bills: 100, state_holidays: 27, state_news: 12139, executive_orders: 349 };
  assert.deepEqual(compareRowCounts(before, { ...before, state_holidays: 26 }).errors, []);
  assert.equal(compareRowCounts(before, { ...before, state_news: 12138 }).errors.length, 1, "news and orders are never deleted");
  assert.deepEqual(compareRowCounts({ bills: 100 }, before).errors, [], "the first build with these tables");
  assert.deepEqual(compareRowCounts({ ...before, state_news: 105 }, before).errors, [], "the Assembly's posts some days before the Governor's");
});

// ── What the second outside review found ─────────────────────────────────────

/** /executiveorders as a list of numbers. */
const orderSite = (numbers, count = () => numbers.length) => (url) => {
  const p = Number(new URL(url).searchParams.get("page"));
  const row = (n) => `<div class="views-row"><h3 class="content-title"><a href="/executive-order/no-${n}">No. ${n}: Order ${n}</a></h3><div class="content-dates">Mar 01, 2020 | 01:05 PM EST</div></div>`;
  return `<title>Executive Orders | Governor Test Person | New York State</title><span class="count">${count(p)}</span>${numbers.slice(p * 100, p * 100 + 100).map(row).join("")}`;
};

test("orders: exactly 100 is one page, and a list that changed while it was read waits", async () => {
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  const a = await read(["orders"], { "/executiveorders?": orderSite(hundred) }, { ...fresh("hundred"), maxPages: 0 });
  assert.deepEqual([a.code, a.n("executive_orders"), a.asked.length], [0, 206, 2], a.log);
  assert.equal(a.all("SELECT DISTINCT governor AS g FROM executive_orders WHERE url LIKE '%/executive-order/%'")[0].g, "Test Person");
  a.close();
  // No. 1 is removed after page 0: No. 101 slips to page 0 and is never seen, and the count agrees with what was read.
  const all = Array.from({ length: 105 }, (_, i) => i + 1);
  const moved = (url) => orderSite(url.endsWith("page=0") ? all : all.slice(1))(url);
  const b = await read(["orders"], { "/executiveorders?": moved }, { ...fresh("moved"), maxPages: 0 });
  assert.deepEqual([b.code, b.n("executive_orders")], [1, 0]);
  assert.match(b.log, /had 105 rows and then 104 while it was read; nothing saved/);
  b.close();
});

test("news: an item that slips to a page already read is looked for from the top", async () => {
  let asked = 0;
  // After the first page is read, item 150 moves to the front.
  const site = (url) => newsSite(asked++ === 0 ? OLD : [150, ...OLD.filter((i) => i !== 150)])(url);
  const a = await read(["news"], { "/news?": site }, fresh("slip"));
  assert.deepEqual([a.code, a.n("state_news"), a.asked.length], [0, 350, 5], a.log);
  assert.match(a.log, /349 of 350 items; looking for the rest/);
  a.close();
});

test("news: an item removed while the list is read means nothing is saved", async () => {
  const ids = OLD.slice(0, 105);
  const a = await read(["news"], { "/news?": (url) => newsSite(url.endsWith("page=0") ? ids : ids.slice(1))(url) }, fresh("removed"));
  assert.deepEqual([a.code, a.n("state_news")], [1, 0]);
  assert.match(a.log, /had 105 rows and then 104 while it was read; nothing saved/);
  a.close();
});

test("one list is never read as the other, nor a list as an item", () => {
  assert.throws(() => S.parseNewsList(P.orders), /links under \/news\//);
  assert.throws(() => S.parseOrderList(P.news), /links under \/executive-order\//);
  assert.throws(() => S.parseNewsPage(P.news), /a news item's own page/);
  assert.throws(() => S.parseOrderPage(P.orders), /an executive order's own page/);
  assert.equal(S.isoDay("Dec 32, 2026"), null);
  assert.equal(S.isoDay("Jan 00, 2026"), null);
  const row = (t) => `<span class="count">1</span><div class="views-row"><h3 class="content-title"><a href="/news/a">A</a></h3><div class="content-dates">Dec 31, 2026 | ${t}</div></div>`;
  assert.equal(S.parseNewsList(row("4:50 PM ET")).items[0].time, "04:50 PM ET");
});

test("pages that fail do not hold up the older ones", async () => {
  const o = fresh("starve");
  const numbers = [1, 2, 3, 4, 5, 6, 7];
  const bad = (url) => { if (/no-[3-7]$/.test(url)) throw new AssemblyFetchError(`500 from ${url}`, { url, status: 500, kind: "server" }); return P.o653; };
  const over = { "/executiveorders?": orderSite(numbers), "/executive-order/": bad };
  const a = await read(["orders"], over, o);
  assert.equal(a.code, 1);
  const first = a.all("SELECT count(text) AS n FROM executive_orders")[0].n;
  a.close();
  const b = await read(["orders"], over, { ...o, at: "2027-01-01T02:00:00-05:00" });
  assert.equal(first, 0);
  assert.equal(b.all("SELECT count(text) AS n FROM executive_orders")[0].n, 2, "the two that were never tried come first");
  b.close();
});

test("the tools say no to what they cannot do, in place of a wrong answer", async () => {
  const names = async (governor, from = "2011-01-01", to = "2021-08-23") => [...new Set((await ask("find_executive_orders", { governor, limit: 50, from, to })).body.items.map((o) => o.governor))];
  for (const g of ["A. Cuomo", "Governor, Andrew Cuomo", "andrew m. cuomo"]) assert.deepEqual(await names(g), ["Andrew M Cuomo"], g);
  assert.equal((await ask("find_executive_orders", { number: "65", governor: "Kathy C. Hochul" })).body.governor, "Kathy Hochul");
  for (const g of ["M. Cuomo", "Cuomo, M.", "Mario Cuomo"]) assert.deepEqual(await names(g, "1983-01-01"), ["Mario M Cuomo"], g);
  for (const governor of ["___", "Governor", "Lincoln", "J. Cuomo", "C. Cuomo", "C. Hochul", "K. C."]) assert.match((await ask("find_executive_orders", { governor })).text, /no governor by that name[\s\S]*Andrew M Cuomo/, governor);
  for (const number of ["65.3.1", "2026-65.3", "x62"]) assert.equal((await ask("find_executive_orders", { number })).r.isError, true, number);
  for (const number of ["065", "EO 65", "Executive Order No. 65", "#65"]) assert.equal((await ask("find_executive_orders", { number })).body.number, "65", number);
  assert.match((await ask("find_executive_orders", { number: "65", term: "measles" })).text, /not both/);
  for (const tool of ["find_executive_orders", "search_state_news"]) {
    assert.match((await ask(tool, { from: "2027-01-02", to: "2027-01-01" })).text, /from is after to/);
    for (const term of ["NOT measles", "NOT (measles)", "text:measles", "sponsor:x", "disaster OR NOT measles", "disaster OR -measles", "disaster OR (NOT measles)"]) assert.match((await ask(tool, { term })).text, /needs a word or a phrase/, term);
  }
  const total = async (term) => (await ask("find_executive_orders", { term })).body.total;
  assert.equal(await total("(measles"), await total("measles"));
  assert.ok((await total("disaster NOT measles")) < (await total("disaster")));
  for (const t of ["disaster AND NOT measles", "NOT measles disaster", "disaster -measles", "(disaster NOT measles", "disaster AND NOT (measles)"]) {
    const r = (await ask("find_executive_orders", { term: t, limit: 50 })).body;
    assert.equal(r.total, await total("disaster NOT measles"), t);
    assert.ok(!r.items.some((o) => /measles/i.test(o.title)), t);
  }
  assert.equal((await ask("find_executive_orders", { term: '"sponsor_name:foo"' })).body.total, 0);
});

test("search_state_news: the note on older items only when they are asked for, labels of the source asked, a url with a #", async () => {
  assert.doesNotMatch((await ask("search_state_news", { source: "governor", term: "housing", from: "2027-01-01" })).text, /only their title and summary/);
  const noText = new Database(process.env.NYS_CORPUS_DB, { readonly: true }).prepare("SELECT count(*) AS n FROM state_news WHERE source = 'governor' AND text IS NULL").get().n;
  assert.ok(noText > 0);
  assert.ok((await ask("search_state_news", { source: "governor", term: "housing" })).text.includes(`${noText} of the Governor's items searched have only their title and summary`));
  for (const q of [{ language: "fr" }, { type: "No such label" }, { source: "assembly" }, { term: " " }])
    assert.doesNotMatch((await ask("search_state_news", { source: "governor", term: "housing", ...q })).text, /only their title and summary/, JSON.stringify(q));
  const r = await ask("search_state_news", { source: "assembly", type: "Press Release" });
  assert.ok(r.body.types_in_copy.includes("Committee") && !r.body.types_in_copy.includes("Press Release"));
  const url = (await ask("search_state_news", { source: "governor", limit: 1 })).body.items[0].url;
  assert.equal((await ask("search_state_news", { url: `${url}#top` })).body.url, url);
});
