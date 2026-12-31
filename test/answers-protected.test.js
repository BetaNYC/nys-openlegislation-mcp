// Answers that keep what a reader needs, and say where things stand.
//
// #152 get_bill on a big Assembly bill (A6453B, 2025: 34,292 bytes) lost its memo and notes to the
//      size backstop. The bulk now shrinks, each cut named, and a long memo comes in parts.
// #151 about_data said nyassembly.gov data "downloads when first asked". It is read by the nightly
//      build only: about_data says how many bills have been read, and a bill not read says so.
// #49  about_data and the data answers give one Official record link.
// #50  unquoted words match any of them: the descriptions and a live answer say to quote a phrase.
//
// Hermetic: recorded API answers (test/fixtures/live) and a corpus in a temp dir.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, serveFixtures } from "./helpers/fixtures.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable: cannot build a fixture corpus";

const CORPUS = join(mkdtempSync(join(tmpdir(), "nys-answers-protected-")), "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

const store = await import("../scripts/lib/assembly-store.js");
if (Database) new Database(CORPUS).exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)").close(); // there before the server looks for it
const { callTool, answer, VERIFY_AT } = await import("../dist/handlers.js");
const { ANSWER_BUDGET } = await import("../dist/limits.js");
const { trimBill } = await import("../dist/billFit.js");
const { quoteHint } = await import("../dist/searchTerms.js");
const { TOOLS } = await import("../dist/tools.js");
const { ASSEMBLY_SITE_SOURCE } = await import("../dist/assemblySite.js");
const { assemblySourceLines } = await import("../dist/assemblyTranscripts.js");
const { ASSEMBLY_NOT_READ } = await import("../dist/assembly.js");
const { timing } = await import("../dist/http.js");

const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const json = (r) => JSON.parse(r.content[0].text);
const clone = (o) => JSON.parse(JSON.stringify(o));
const A6453 = fixture("bill-A6453-2025-assembly-committees").body.result;
const S11 = fixture("bill-S11-2025-no-fulltext").body.result;
const READ_AT = "2026-12-13T06:00:00.000Z";

const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

/** Emptied in place: the server keeps one read-only handle on this file. `assembly` false: a copy with no Assembly tables. */
function corpus({ bills = [], pages = [], assembly = true } = {}) {
  const db = new Database(CORPUS);
  db.exec(`
    DROP TABLE IF EXISTS bills; DROP TABLE IF EXISTS sync_state; DROP TABLE IF EXISTS members;
    DROP TABLE IF EXISTS assembly_bill_reads; DROP TABLE IF EXISTS assembly_votes; DROP TABLE IF EXISTS assembly_vote_members;
    DROP TABLE IF EXISTS assembly_memos;
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT, published_date TEXT);
    CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT);
    CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO sync_state VALUES ('last_synced_at', '2026-12-12T09:30:00-05:00');
  `);
  for (const b of bills) db.prepare("INSERT INTO bills VALUES (?, ?, ?, ?)").run(b.session, b.basePrintNo, JSON.stringify(b), b.publishedDateTime);
  if (assembly) store.ensureAssemblyTables(db);
  for (const p of pages) {
    store.writeBillPage(db, {
      printNo: p.printNo, session: p.session ?? 2025, url: `https://nyassembly.gov/leg/?bn=${p.printNo}&term=2025`, readAt: READ_AT,
      page: { sections: ["memo"], committeeVotes: [], floorVotes: [], memo: p.memo ? { text: p.memo, headings: ["PURPOSE"] } : null },
    });
  }
  db.close();
}

/** A6453 with `n` cosponsors and multisponsors in each version, and what `more` changes. */
function bigBill(n, more = () => {}) {
  const b = clone(A6453);
  const one = Object.values(b.amendments.items)[0].coSponsors.items[0];
  const list = (from) => ({ items: Array.from({ length: n }, (_, i) => ({ ...one, memberId: from + i, shortName: `MEMBER${from + i}` })), size: n });
  for (const a of Object.values(b.amendments.items)) { a.coSponsors = list(1000); a.multiSponsors = list(5000); }
  more(b);
  return b;
}

const MEMO = Array.from({ length: 900 }, (_, i) => `Line ${i} of the sponsor's memo, "quoted".\n`).join("");

/** The answer is under the budget, whole JSON, untouched by the backstop, with what must survive. */
function kept(r, bill) {
  assert.notEqual(r.isError, true, text(r).slice(0, 300));
  assert.ok(Buffer.byteLength(text(r)) <= ANSWER_BUDGET, `${Buffer.byteLength(text(r))} bytes`);
  const p = json(r);
  assert.equal(p.betanyc.cut, undefined, "the size backstop cut nothing");
  for (const k of ["basePrintNo", "printNo", "session", "activeVersion", "title"]) assert.equal(p[k], bill[k], k);
  assert.deepEqual(p.status, bill.status);
  assert.deepEqual(p.substitutedBy, bill.substitutedBy);
  for (const [v, a] of Object.entries(bill.amendments.items)) assert.deepEqual(p.amendments.items[v].sameAs, a.sameAs, `sameAs of ${v}`);
  assert.match(text(r), /Official record: /);
  return p;
}

// ─── #152 ────────────────────────────────────────────────────────────────────

test("#152 A6453B as recorded: whole JSON under the budget, notes kept, each cut named (live, page not read)", { skip }, async () => {
  corpus();
  serveFixtures(() => "bill-A6453-2025-assembly-committees");
  const p = kept(await callTool(KEY, "get_bill", { print_no: "A6453B", session_year: 2025 }), A6453);
  assert.ok(p.betanyc.note.startsWith(ASSEMBLY_NOT_READ));
  assert.match(p.betanyc.note, /bn=A06453&term=2025&Memo=Y/);
  const { items } = p.amendments;
  // Every cosponsor of the active version is still there; the others are counted.
  assert.deepEqual(items.B.coSponsors.items.map((m) => m.memberId), A6453.amendments.items.B.coSponsors.items.map((m) => m.memberId));
  assert.deepEqual(Object.keys(items.B.coSponsors.items[0]), ["memberId", "shortName", "fullName", "districtCode"]);
  assert.deepEqual(items.A.coSponsors, { size: A6453.amendments.items.A.coSponsors.size });
  const said = p.betanyc.left_out.join(" ");
  assert.match(said, /of the active version \(B\) is given by memberId, shortName, fullName, districtCode only/);
  assert.match(said, /other versions \(original, A\) are given as a count/);
  assert.deepEqual(p.actions, A6453.actions, "nothing the notes do not name is gone");
});

test("#152 200 cosponsors and a huge memo: a list cut to what fits, and the memo read whole with memo_offset", { skip }, async () => {
  const bill = bigBill(200);
  corpus({ bills: [bill], pages: [{ printNo: "A6453", memo: MEMO }] });
  const p = kept(await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025 }), bill);
  const co = p.amendments.items.B.coSponsors;
  assert.equal(co.size, 200);
  assert.ok(co.items.length >= 10 && co.items.length < 200, `${co.items.length} listed`);
  assert.ok(p.betanyc.left_out.some((s) => s.includes(`the first ${co.items.length} of 200 cosponsors`)));

  const m = p.betanyc.assembly_memo;
  assert.equal(m.characters_total, MEMO.length);
  assert.equal(m.next_memo_offset, m.text.length);
  assert.match(m.note, new RegExp(`call get_bill with memo_offset ${m.text.length}\\.`));
  let whole = m.text;
  for (let at = m.next_memo_offset, i = 0; at !== null && i < 20; i++) {
    const r = await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025, memo_offset: at });
    assert.ok(Buffer.byteLength(text(r)) <= ANSWER_BUDGET);
    const part = json(r);
    assert.equal(part.amendments, undefined, "only the memo");
    whole += part.betanyc.assembly_memo.text;
    at = part.betanyc.assembly_memo.next_memo_offset;
  }
  assert.equal(whole, MEMO);
});

test("#152 everything at once (26 versions, 200 sponsors, 500 actions, long texts, a huge memo) still fits", { skip }, async () => {
  const bill = bigBill(200, (b) => {
    const base = b.amendments.items.B;
    for (const c of "CDEFGHIJKLMNOPQRSTUVWXYZ") b.amendments.items[c] = { ...clone(base), version: c, printNo: `A6453${c}`, lawCode: "Amd §§1 & 2, Tax L; ".repeat(400) };
    b.activeVersion = "Z";
    b.printNo = "A6453Z";
    b.summary = "Relates to many things. ".repeat(600);
    b.actions.items = Array.from({ length: 500 }, (_, i) => ({ ...b.actions.items[0], sequenceNo: i + 1 }));
    b.actions.size = 500;
  });
  corpus({ bills: [bill], pages: [{ printNo: "A6453", memo: MEMO }] });
  const p = kept(await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025 }), bill);
  assert.ok(p.betanyc.assembly_memo.text.length >= 2000);
  assert.equal(p.actions.size, 500);
  assert.equal(p.actions.items.at(-1).sequenceNo, 500, "the latest actions are the ones kept");
  const said = p.betanyc.left_out.join(" ");
  assert.match(said, /the latest \d+ of 500 actions/);
  assert.match(said, /texts over 600 characters are shortened, ending in …: .*summary/);
  assert.match(said, /related laws are left out/);
});

test("#152 a Senate bill's long memo comes in parts too", { skip }, async () => {
  const bill = clone(S11);
  bill.amendments.items[bill.activeVersion].memo = MEMO;
  corpus({ bills: [bill] });
  const p = kept(await callTool(null, "get_bill", { print_no: "S11", session_year: 2025 }), bill);
  assert.equal(p.betanyc.memo_page.next_memo_offset, p.amendments.items[""].memo.length);
  const last = json(await callTool(null, "get_bill", { print_no: "S11", session_year: 2025, memo_offset: MEMO.length - 50 }));
  assert.equal(last.amendments.items[""].memo, MEMO.slice(-50));
  assert.equal(last.betanyc.memo_page.next_memo_offset, null);
  const past = json(await callTool(null, "get_bill", { print_no: "S11", session_year: 2025, memo_offset: MEMO.length + 1 }));
  assert.match(past.betanyc.memo_page.note, /^memo_offset \d+ is past the end.*Use a memo_offset below/);
});

test("#152 a bill that fits is given whole: nothing trimmed, nothing said about trimming", { skip }, async () => {
  corpus({ bills: [bigBill(2)], pages: [{ printNo: "A6453", memo: "Short memo." }] });
  const p = json(await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025 }));
  assert.equal(p.amendments.items.A.coSponsors.items.length, 2);
  assert.ok(!p.betanyc.left_out.some((s) => /To fit one answer/.test(s)));
  assert.deepEqual([p.betanyc.assembly_memo.text, p.betanyc.assembly_memo.note], ["Short memo.", undefined]);
});

test("#152 memo_offset with no memo says so; with full_text it is refused", { skip }, async () => {
  corpus({ bills: [bigBill(2)] });
  const p = json(await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025, memo_offset: 0 }));
  assert.match(p.betanyc.memo_note, /no sponsor's memo/);
  assert.match(p.betanyc.note, /Memo=Y/, "and links it");
  const r = await callTool(null, "get_bill", { print_no: "A6453", session_year: 2025, memo_offset: 0, full_text: true });
  assert.equal(r.isError, true);
});

test("#152 trimBill leaves a record with no lists as it was", () => {
  const b = { printNo: "A1", activeVersion: "", amendments: { items: {}, size: 0 } };
  assert.equal(trimBill(b, { sponsors: 5, history: Infinity, outline: false }), b);
  assert.equal(trimBill(null, { sponsors: 5, history: 5, outline: true }), null);
});

// ─── #151 ────────────────────────────────────────────────────────────────────

const about = async (key = null) => {
  const r = await callTool(key, "about_data", { topic: "all" });
  assert.doesNotMatch(text(r), /when first asked/);
  return { r, of: (t) => r.structuredContent.sources.find((s) => s.topic === t) };
};

test("#151 no Assembly rows, or no Assembly tables: filled by the nightly build, never when asked", { skip }, async () => {
  for (const assembly of [true, false]) {
    corpus({ assembly });
    const { r, of } = await about(KEY);
    for (const topic of ["nyassembly", "assembly-site"]) {
      assert.equal(of(topic).as_of_status, "unavailable");
      assert.match(of(topic).as_of, /the nightly build .*never downloaded when asked/, topic);
      assert.ok(text(r).includes(`How current on this server: ${of(topic).as_of}`), "the text says the same");
    }
    assert.match(of("nyassembly").as_of, /no bill has been read yet/);
  }
});

test("#151 a partial copy: how many bills have been read, for which session", { skip }, async () => {
  corpus({ pages: [{ printNo: "A1", memo: "M" }, { printNo: "S2" }, { printNo: "A3", session: 2027 }] });
  const { r, of } = await about();
  assert.match(of("nyassembly").as_of, /^last page read 2026-12-13T06:00:00\.000Z\. Bills read so far: 1 for the 2027 session, 2 for the 2025 session\. The nightly build reads more; none is read when asked/);
  assert.equal(of("nyassembly").as_of_status, "read");
  assert.ok(text(r).includes(`How current on this server: ${of("nyassembly").as_of}`));
});

test("#151 a bill not read says exactly that, with its link; a bill read with no memo or votes gives the date", { skip }, async () => {
  corpus({ pages: [{ printNo: "A1" }] });
  serveFixtures(() => "bill-A6453-2025-assembly-committees");
  for (const tool of ["get_bill", "get_bill_votes"]) {
    const { note } = json(await callTool(KEY, tool, { print_no: "A6453", session_year: 2025 })).betanyc;
    assert.equal(note.split(ASSEMBLY_NOT_READ).length, 2, `${tool} says it once`);
    assert.match(note, /https:\/\/nyassembly\.gov\/leg\/\?bn=A06453&term=2025&/);
  }
  corpus({ pages: [{ printNo: "A6453" }] });
  const { note } = json(await callTool(KEY, "get_bill", { print_no: "A6453", session_year: 2025 })).betanyc;
  assert.ok(!note.includes(ASSEMBLY_NOT_READ));
  assert.match(note, /showed no sponsor's memo when BetaNYC read it on 2026-12-13/);
  assert.match(note, /showed no Assembly votes when BetaNYC read it on 2026-12-13/);
});

test("#151 full_text on a bill whose memo the copy holds never says there is none", { skip }, async () => {
  corpus({ pages: [{ printNo: "A6453", memo: MEMO }] });
  serveFixtures(() => "bill-A6453-2025-assembly-committees");
  const { note } = json(await callTool(KEY, "get_bill", { print_no: "A6453", session_year: 2025, full_text: true })).betanyc;
  assert.match(note, /is in get_bill without full_text/);
  assert.doesNotMatch(note, /showed no sponsor's memo|has not read/);
});

test("#151 get_bill_votes with no key: still an error, and it says the bill's page is not read, with the link", { skip }, async () => {
  corpus();
  const r = await callTool(null, "get_bill_votes", { print_no: "A6453", session_year: 2025 });
  assert.equal(r.isError, true);
  assert.match(text(r), /NYS_LEGISLATION_API_KEY/);
  assert.ok(text(r).includes(ASSEMBLY_NOT_READ) && text(r).includes("bn=A06453&term=2025&"));
  corpus({ pages: [{ printNo: "A6453" }] });
  const read = text(await callTool(null, "get_bill_votes", { print_no: "A6453", session_year: 2025 }));
  assert.match(read, /showed no Assembly votes when BetaNYC read it/);
  assert.doesNotMatch(text(await callTool(null, "get_bill_votes", { print_no: "S11", session_year: 2025 })), /nyassembly/);
});

// ─── #49 ─────────────────────────────────────────────────────────────────────

test("#49 about_data and the data answers give the same Official record link", { skip }, async () => {
  corpus();
  const sources = JSON.parse(readFileSync("DATA-SOURCES.json", "utf8")).sources;
  const link = (t) => /Official record: .*?, (https:\S+)/.exec(t)?.[1];
  const { r } = await about();
  const inAbout = (topic) => link(text(r).split("\n\n").find((b) => b.split("\n")[0].endsWith(`[topic: ${topic}]`)));
  const date = { type: "bills", asOf: null, how: null, words: "", note: null, refresh: "" };
  const said = {
    live: link(text(await answer({}, "live"))),
    corpus: link(text(await answer({}, date))),
    "assembly-site": ASSEMBLY_SITE_SOURCE.sourceUrl,
    "assembly-transcripts": link(assemblySourceLines("2026-12-13T06:00:00Z").join("\n")),
  };
  assert.equal(said.live, VERIFY_AT);
  for (const [topic, url] of Object.entries(said)) {
    assert.ok(url, topic);
    assert.equal(inAbout(topic), url, `${topic}: about_data`);
    assert.equal(sources.find((s) => s.id === topic).verify_at, url, `${topic}: verify_at`);
  }
});

// ─── #50 ─────────────────────────────────────────────────────────────────────

test("#50 quoteHint: only for two or more plain words", () => {
  assert.match(quoteHint("congestion pricing"), /match any of them.*: "congestion pricing"$/);
  assert.match(quoteHint("  e-commerce   tax "), /"e-commerce tax"$/);
  assert.match(quoteHint("niños escuela"), /"niños escuela"$/);
  for (const t of ["", "congestion", "e-commerce", '"congestion pricing"', '"congestion pricing" toll', "congestion AND pricing", "climate -tax",
    "+climate tax", "(climate tax)", "title:climate tax", "environ* law", "climate &"]) assert.equal(quoteHint(t), null, t);
  assert.ok(quoteHint("word ".repeat(200)).length < 150, "a long term is not repeated");
});

test("#50 a live search_bills and search suggest the quoted phrase, and only then", { skip }, async () => {
  corpus();
  serveFixtures(() => "bills-search-2025");
  for (const tool of ["search_bills", "search"]) {
    const ask = async (term) => json(await callTool(KEY, tool, { term, session_year: 2025 })).betanyc?.note ?? "";
    assert.match(await ask("congestion pricing"), /"congestion pricing"/, tool);
    assert.doesNotMatch(await ask('"congestion pricing"'), /without quotes/, tool);
  }
  const both = json(await callTool(KEY, "search_bills", { term: "e-commerce tax", session_year: 2025 })).betanyc.note;
  assert.match(both, /Sent to the Senate's search as .*match any of them/, "both notes");
});

test("#50 both descriptions say to quote a phrase, with a quoted example", () => {
  for (const name of ["search_bills", "search"]) {
    const t = TOOLS.find((x) => x.name === name);
    const all = `${t.description} ${t.inputSchema.properties.term.description}`;
    assert.match(all, /any unquoted word|match any of them/, name);
    assert.match(t.inputSchema.properties.term.description, /"(congestion pricing|minimum wage)"/, name);
  }
});
