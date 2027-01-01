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
const { run } = await import("../scripts/fetch-state-sites.js");
const { createAssemblyFetcher, AssemblyStopError, AssemblyFetchError, checkUrl } = await import("../scripts/assembly/fetch.js");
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
  assert.equal(past.length, 105);
  assert.deepEqual(Object.entries(Object.groupBy(past, (o) => o.governor)).map(([g, x]) => [g, x.length]),
    [["Andrew M Cuomo", 42], ["David A Paterson", 14], ["Eliot L Spitzer", 5], ["George E Pataki", 12], ["Mario M Cuomo", 31], ["Nelson A Rockefeller", 1]]);
  const find = (g, n) => past.find((o) => o.governor.startsWith(g) && o.number === n);
  assert.deepEqual([find("Andrew", "147.28").date, find("Andrew", "147.28").title], ["2019-10-04", "Executive Order No. 147.28, issued October 4, 2019"]);
  assert.deepEqual(find("Andrew", "26").also, ["26.1"]);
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
  assert.equal(sizes[1], 105 + S.parseOrderList(P.orders).orders.length);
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

test("the daily news read goes past a page of old dates when something on it is new", async () => {
  const o = fresh("pages");
  const row = (i, date) => `<div class="views-row"><h3 class="content-title"><a href="/news/i${i}">Item ${i}</a></h3><div class="content-category">Press Release</div><div class="content-dates">${date} | 01:00 PM EST</div></div>`;
  const listing = (ids) => (url) => {
    const p = Number(new URL(url).searchParams.get("page"));
    return `<span class="count">${ids.length}</span>${ids.slice(p * 100, p * 100 + 100).map((i) => row(i, i >= 400 ? "Jan 04, 2027" : "Mar 01, 2020")).join("")}`;
  };
  const old = Array.from({ length: 350 }, (_, i) => i);
  const a = await read(["news"], { "/news?": listing(old) }, o);
  assert.deepEqual([a.code, a.n("state_news"), a.asked.length], [0, 350, 4], a.log);
  a.close();
  const b = await read(["news"], { "/news?": listing(old) }, { ...o, at: "2027-01-01T02:00:00-05:00" });
  assert.equal(b.asked.length, 1, "nothing new: one page");
  b.close();
  // One new item at the top, and an old-dated one, new to us, on the second page.
  const c = await read(["news"], { "/news?": listing([400, ...old.slice(0, 120), 399, ...old.slice(120)]) }, { ...o, at: "2027-01-05T08:00:00-05:00" });
  assert.equal(c.n("state_news"), 352, c.log);
  c.close();
});

test("a page that changed, a count that does not match or a refusal writes nothing of that part", async () => {
  const o = fresh("bad");
  const a = await read(["orders", "news", "holidays"], { "/executiveorders?": P.orders, "/news?": P.news, "2027_legal": "<html>new design</html>" }, o);
  assert.equal(a.code, 1);
  assert.match(a.log, /the site says it has 243; nothing saved/);
  assert.match(a.log, /news items and the site says it has 12086; nothing saved/);
  assert.deepEqual([a.n("executive_orders"), a.n("state_news")], [0, 0]);
  a.close();
  const stop = (url) => { throw new AssemblyStopError(`403 Forbidden from ${url}`, { url, status: 403, kind: "blocked" }); };
  (await read(["orders"], {}, o)).close();
  const b = await read(["orders", "holidays"], { "governor.ny.gov": stop }, { ...o, at: "2027-01-09T08:00:00-05:00" });
  assert.equal(b.code, 3);
  assert.ok(b.n("executive_orders") > 105, "the earlier copy stays");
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
  assert.match((await ask("get_state_holidays", { year: 2019 })).text, /This copy has no 2019 calendar/);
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
  assert.equal((await ask("find_executive_orders", { number: "26.1", governor: "Andrew Cuomo" })).body.number, "26");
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
