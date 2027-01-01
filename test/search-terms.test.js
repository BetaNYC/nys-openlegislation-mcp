// search_bills reads a term the same way whichever search answers it (#77).
//
// `e-commerce` threw in the local FTS5 search ("no such column: commerce"), db.ts swallowed the
// error, and the term went to the Senate's search, where the hyphen was read as NOT: 21,981 bills,
// none about e-commerce, though S10754 ("e-commerce certified New York manufacturer credit") was in
// the local copy. The local search now writes its own FTS5 query from the term, and the live search
// gets a hyphenated word in quotes.
//
// Hermetic: a fixture corpus with the real bills_fts schema (scripts/fetch-data.js) in a temp dir,
// and a mocked fetch that records what reached the Senate's search.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — cannot build a fixture corpus";

const CORPUS = join(mkdtempSync(join(tmpdir(), "nys-search-terms-")), "corpus.db");
const BILLS = [
  [1, "S10754", "e-commerce certified New York manufacturer credit", "Creates a credit for e-commerce sales.", "MARTINEZ"],
  [2, "S200", "Interstate commerce study", "Studies commerce.", "KRUEGER"],
  [3, "A300", "Electronic signatures", "Relates to e signatures.", "BORES"],
  [4, "S400", "Paid family leave", "Relates to paid family leave.", "GOUNARDES"],
];
if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, title TEXT, summary TEXT, sponsor_name TEXT, raw_json TEXT, published_date TEXT);
    CREATE VIRTUAL TABLE bills_fts USING fts5(title, summary, sponsor_name, content='bills', content_rowid='rowid', tokenize='porter ascii');
    CREATE TABLE sync_state (key TEXT, value TEXT);
  `);
  const ins = db.prepare("INSERT INTO bills (rowid, session_year, print_no, title, summary, sponsor_name, raw_json, published_date) VALUES (?, 2025, ?, ?, ?, ?, ?, '2025-01-01')");
  for (const [id, pn, title, summary, sponsor] of BILLS) ins.run(id, pn, title, summary, sponsor, JSON.stringify({ printNo: pn, session: 2025, title }));
  db.exec("INSERT INTO bills_fts(bills_fts) VALUES('rebuild')");
  db.prepare("INSERT INTO sync_state VALUES (?, ?)").run("last_synced_at", "2026-12-12T00:00:00-05:00");
  db.close();
}

process.env.NYS_CORPUS_DB = CORPUS;
const { callTool } = await import("../dist/handlers.js");
const { localSearchBills } = await import("../dist/db.js");
const { acrossLines, toFts5, quoteHyphenated } = await import("../dist/searchTerms.js");
const { timing } = await import("../dist/http.js");

const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const printNos = (rows) => rows.items.map((i) => i.result.printNo);

test("#77 e-commerce: the local copy answers with S10754, and nothing reaches the Senate's search", { skip }, async () => {
  const urls = serveFixtures(() => "bills-search-2025");
  const r = await callTool("test-key", "search_bills", { term: "e-commerce", session_year: 2025 });
  assert.notEqual(r.isError, true, text(r));
  const p = payload(r);
  assert.deepEqual(p.items.map((i) => i.result.printNo), ["S10754"]);
  assert.equal(urls.length, 0, "the local match answers; no live call");
  assert.match(p.betanyc.note, /read this term as "e-commerce"/);
  assert.match(p.betanyc.note, /titles, summaries and sponsor names, not full text/);
});

test("#77 e-commerce keyless: the local match, not 'not found'", { skip }, async () => {
  const p = payload(await callTool(null, "search_bills", { term: "e-commerce" }));
  assert.deepEqual(p.items.map((i) => i.result.printNo), ["S10754"]);
});

test("#77 FTS5-special characters and words never throw: each gives rows or null, never a crash", { skip }, async () => {
  const terms = ['"e-commerce', "e-commerce)", "(e-commerce", "commerce:", "foo:bar", "c++", "*", "-", "NEAR", "AND", "OR commerce",
    "commerce AND", "NOT AND (", '"', "e-commerce*", "commerce NEAR study", "x\"y", "--commerce", "title:", "^commerce~2"];
  for (const t of terms) {
    const rows = await localSearchBills(t, 2025);
    assert.ok(rows === null || Array.isArray(rows.items), `${t}: ${JSON.stringify(rows)}`);
  }
  // The unbalanced quote still finds the bill; the stray parenthesis falls back to the words.
  assert.deepEqual(printNos(await localSearchBills('"e-commerce', 2025)), ["S10754"]);
  assert.deepEqual(printNos(await localSearchBills("(e-commerce", 2025)), ["S10754"]);
  assert.deepEqual(printNos(await localSearchBills("OR commerce", 2025)).sort(), ["S10754", "S200"]);
});

test("#77 the Senate's syntax keeps its meaning locally: phrases, AND/OR/NOT, -word, prefix*, fields", { skip }, async () => {
  assert.deepEqual(printNos(await localSearchBills('"paid family leave"', 2025)), ["S400"]);
  assert.deepEqual(printNos(await localSearchBills("commerce NOT credit", 2025)), ["S200"]);
  assert.deepEqual(printNos(await localSearchBills("commerce -credit", 2025)), ["S200"], "-word is NOT, as in the Senate's syntax");
  assert.deepEqual(printNos(await localSearchBills("-credit commerce", 2025)), ["S200"], "a leading -word is moved after");
  assert.deepEqual(printNos(await localSearchBills("signatures OR leave", 2025)).sort(), ["A300", "S400"]);
  assert.deepEqual(printNos(await localSearchBills("electr*", 2025)), ["A300"]);
  assert.deepEqual(printNos(await localSearchBills("sponsor:Krueger", 2025)), ["S200"]);
  assert.deepEqual(printNos(await localSearchBills('title:"family leave"', 2025)), ["S400"]);
  assert.equal(await localSearchBills("status.statusType:SIGNED_BY_GOV", 2025), null, "an unindexed field goes live");
  // A plain term says nothing about how it was read.
  assert.equal((await localSearchBills("commerce", 2025)).betanyc, undefined);
});

test("#77 toFts5 writes FTS5 strings", () => {
  assert.deepEqual(toFts5("e-commerce"), { query: '"e-commerce"', fallback: null });
  assert.equal(toFts5('say "hi there" now*').query, '"say" AND "hi there" AND "now"*');
  assert.equal(toFts5("a -b").query, '"a" NOT "b"');
  assert.equal(toFts5("-b a").query, '"a" NOT "b"');
  assert.equal(toFts5("NOT AND ("), null, "nothing to search for");
  assert.equal(toFts5("unknown:field"), null);
});

test("#77 the live search gets a hyphenated word in quotes, and the answer says how it was sent", { skip }, async () => {
  const urls = serveFixtures(() => "bills-search-2025");
  // Matches nothing in the local copy, so the Senate's search answers.
  const r = await callTool("test-key", "search_bills", { term: "zz-top revival", session_year: 2025 });
  assert.notEqual(r.isError, true, text(r));
  assert.equal(urls.length, 1);
  assert.equal(urls[0].searchParams.get("term"), '"zz-top" revival');
  assert.match(payload(r).betanyc.note, /Sent to the Senate's search as "zz-top" revival/);
});

test("#77 quoteHyphenated leaves quotes, a leading - and plain terms alone", () => {
  assert.equal(quoteHyphenated("e-commerce"), '"e-commerce"');
  assert.equal(quoteHyphenated('"e-commerce act" x-ray'), '"e-commerce act" "x-ray"');
  assert.equal(quoteHyphenated("climate -tax"), "climate -tax");
  assert.equal(quoteHyphenated("(e-commerce OR co-op)"), '("e-commerce" OR "co-op")');
  assert.equal(quoteHyphenated("title:e-commerce"), 'title:"e-commerce"', "a field value too");
  assert.equal(quoteHyphenated("climate"), "climate");
});

test("#77 the search_bills description says what each search covers and how phrases work", async () => {
  const { TOOLS } = await import("../dist/tools.js");
  const d = TOOLS.find((t) => t.name === "search_bills").description;
  assert.match(d, /double quotes/);
  assert.match(d, /titles, summaries and sponsor\s+names/);
  assert.doesNotMatch(d, /Searches bill titles, summaries, and full text/);
});

/** A term's length in the address, as buildUrl writes it. */
const sent = (term) => new URLSearchParams({ t: term }).toString().length;

test("#299 a law phrase is also looked for across a line break, and nothing else changes", () => {
  assert.equal(acrossLines('"clean air and water"').term,
    '("clean air and water" OR "clean nair and water" OR "clean air nand water" OR "clean air and nwater")');
  for (const t of ["clean air", "water", '"water"', 'title:"housing plan"', '"clean air"~3', '"clean air"^2', "climate AND emissions", '""']) {
    assert.deepEqual(acrossLines(t), { term: t, tried: false, cut: false, skipped: [] }, t);
  }
  assert.equal(acrossLines('"clean air" AND NOT ("bank holiday" OR title:"a b")').term,
    '("clean air" OR "clean nair") AND NOT (("bank holiday" OR "bank nholiday") OR title:"a b")');
  assert.equal(acrossLines('-"clean air"').term, '-("clean air" OR "clean nair")');
});

test("#299 a phrase longer than a line is tried with two breaks, and a very long one says it was cut", () => {
  const two = acrossLines('"known as Washington\'s birthday; the last Monday in May, known as Memorial day; the second"');
  assert.match(two.term, /"known as nWashington's birthday; the last Monday in May, known as Memorial nday; the second"/);
  assert.equal(two.cut, false);
  const long = acrossLines(`"${"the people of the state ".repeat(20).trim()}"`);
  assert.equal(long.cut, true);
  assert.ok(sent(long.term) < 5100, String(long.term.length));
  assert.ok(long.term.startsWith('("the people of the state'), "the phrase as written is always sent");
});

test("#299 a break never turns a word into another, breaks the syntax, drops the phrase or makes the address too long", () => {
  const either = acrossLines('"by either party"');
  assert.equal(either.term, '("by either party" OR "by either nparty")');
  assert.deepEqual(either.skipped, ["either"]);
  assert.deepEqual(acrossLines('"buy or"'), { term: '"buy or"', tried: false, cut: false, skipped: ["or"] });
  const escaped = '"known as \\"clean air\\" act"';
  assert.equal(acrossLines(escaped).term, escaped);
  for (const [t, w] of [['"is ever-present"', "ever"], ['"in either’s absence"', "either"], ["\"in either's absence\"", "either"]]) {
    const r = acrossLines(t);
    assert.doesNotMatch(r.term, /never|neither/, t);
    assert.deepEqual(r.skipped, [w], t);
  }
  for (const t of ['"under subdivision (o) of"', '"under paragraph (one) of"', '"a 1-on-1 meeting"', '"within 2-or-3 days"']) assert.deepEqual(acrossLines(t).skipped, [], t);
  const range = 'title:["clean air" TO "safe water"]';
  assert.equal(acrossLines(range).term, range);
  const many = acrossLines(Array(35).fill('"under subdivision (a)(1)(ii)"').join(" OR "));
  assert.ok(sent(many.term) <= 5100, String(sent(many.term)));
  assert.equal(many.cut, true);
  const wide = `"${"x".repeat(6000)} b"`;
  assert.deepEqual(acrossLines(wide), { term: wide, tried: false, cut: true, skipped: [] });
  const s19 = '"Each person shall have a right to clean air and water, and a healthful environment"';
  const four = acrossLines([s19, s19, s19, s19].join(" OR "));
  assert.ok(sent(four.term) <= 5100, String(sent(four.term)));
  assert.equal(four.cut, true);
  assert.equal(four.term.split(s19).length - 1, 4, "each phrase as written is still there");
  const began = performance.now();
  acrossLines(`"${"water ".repeat(5000).trim()}"`);
  assert.ok(performance.now() - began < 200, "a very long phrase is quick");
});

test("#299 quotes are read in pairs: what stands between two phrases is never touched", () => {
  const open = '("clean air" OR "clean nair")';
  for (const [t, want] of [
    ['title:"housing plan " AND NOT "clean air"', `title:"housing plan " AND NOT ${open}`],
    ['"pure water "~3 AND NOT "clean air"', `"pure water "~3 AND NOT ${open}`],
    ['"grade A+"^2 AND NOT "clean air"', `"grade A+"^2 AND NOT ${open}`],
    ['title:"section 1-" AND "clean air"', `title:"section 1-" AND ${open}`],
    ['!"clean air"', `!${open}`], ['"clean air"&&"clean air"', `${open}&&${open}`], ['("clean air"||"x")', `(${open}||"x")`],
    ['"clean air AND "pure water"', '"clean air AND "pure water"'], ['"clean air', '"clean air'],
  ]) assert.equal(acrossLines(t).term, want, t);
});

test("#299 a long phrase leaves room for a short one, and the limit holds", () => {
  const long = `"${"word1 word2 word3 word4 word5 ".repeat(8).trim()}"`;
  assert.match(acrossLines(`${long} AND "x y"`).term, /AND \("x y" OR "x ny"\)$/);
  for (const n of [4970, 4976, 4980]) assert.ok(sent(acrossLines(`${"a".repeat(n)} "x y"`).term) <= 5010, String(n));
});

test("toFts5: every short search finds what its words say", { skip: !Database && "better-sqlite3 not installed" }, () => {
  const db = new Database(":memory:");
  db.exec("CREATE VIRTUAL TABLE f USING fts5(t)");
  const words = ["a", "b", "c"];
  for (let m = 0; m < 8; m++) db.prepare("INSERT INTO f (rowid, t) VALUES (?, ?)").run(m + 1, ["x", ...words.filter((_, i) => (m >> i) & 1)].join(" x "));
  const find = db.prepare("SELECT rowid FROM f WHERE f MATCH ? ORDER BY rowid");
  // A reader of its own: NOT first, then AND (written or not), then OR. Throws when it is not a whole search.
  const read = (tokens) => {
    let i = 0;
    const or = () => { let v = and(); while (tokens[i] === "OR") { i++; const l = v, r = and(); v = (m) => l(m) || r(m); } return v; };
    const and = () => { let v = one(); while (i < tokens.length && !["OR", ")"].includes(tokens[i])) { if (tokens[i] === "AND") i++; const l = v, r = one(); v = (m) => l(m) && r(m); } return v; };
    const one = () => {
      const t = tokens[i++];
      if (t === "NOT" || t === "-") { const r = one(); return (m) => !r(m); }
      if (t === "(") { const v = or(); if (tokens[i++] !== ")") throw new Error(); return v; }
      const k = words.indexOf(t);
      if (k < 0) throw new Error();
      return (m) => Boolean((m >> k) & 1);
    };
    const v = or();
    if (i !== tokens.length) throw new Error();
    return v;
  };
  const all = [...words, "AND", "OR", "NOT", "-", "(", ")"];
  let checked = 0;
  for (let c = 0; c < all.length ** 4; c++) {
    const tokens = [0, 1, 2, 3].map((k) => all[Math.floor(c / all.length ** k) % all.length]);
    if (tokens.some((t, i) => t === "-" && !/^[abc(]$/.test(tokens[i + 1] ?? ""))) continue;
    let want;
    try { want = read(tokens); } catch { continue; }
    const term = tokens.join(" ").replaceAll("- ", "-");
    const made = toFts5(term);
    let got = null;
    for (const q of made ? [made.query, made.fallback] : []) {
      if (q === null || got) continue;
      try { got = find.all(q).map((r) => r.rowid - 1); } catch { /* FTS5 cannot parse it: the plainer one is next */ }
    }
    if (!got) continue; // not answered here, which is not a wrong answer
    assert.deepEqual(got, [0, 1, 2, 3, 4, 5, 6, 7].filter(want), term);
    checked++;
  }
  assert.ok(checked > 100, String(checked));
  db.close();
});

test("toFts5: what stands after NOT is never looked for, in any form", () => {
  assert.equal(toFts5("tax AND NOT income").query, '"tax" NOT "income"');
  assert.equal(toFts5("NOT income tax").query, '"tax" NOT "income"');
  assert.equal(toFts5('(tax AND NOT "income tax"').fallback, '"tax" NOT "income tax"');
  // A plainer search would mean something else: never one that turns "not" into "with".
  for (const t of ["tax OR NOT income", "tax OR -income", "tax OR (NOT income)", "tax OR (income NOT sales", "tax NOT NOT income", "tax NOT AND income", "tax -(income OR sales)"]) assert.equal(toFts5(t).fallback, null, t);
  for (const t of ["-tax OR income", "NOT tax OR income"]) assert.equal(toFts5(t), null, t);
  assert.equal(toFts5('tax -"income tax"').query, '"tax" NOT "income tax"');
  assert.equal(toFts5("tax -(income OR sales)").query, '"tax" NOT ( "income" OR "sales" )');
  assert.equal(toFts5("(tax NOT income").fallback, '"tax" NOT "income"');
  assert.equal(toFts5("tax AND (NOT income)").fallback, '"tax" NOT "income"');
  assert.equal(toFts5("(tax OR sales) AND -income").query, '( "tax" OR "sales" ) NOT "income"');
  assert.equal(toFts5("tax !income && sales||fee").query, '"tax" NOT "income" AND "sales" OR "fee"');
  assert.equal(toFts5("tax NOT (income OR sales)").fallback, null);
  assert.equal(toFts5("NOT income"), null);
  assert.equal(toFts5("NOT (income) tax"), null);
});
