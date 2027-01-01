// No answer is larger than a chat client can take (#76, #53). Before this, list_bills with limit 5
// from the local copy was 110,769 characters (each synced bill carried its full text), a floor
// transcript 912,806, a law tree up to 3 MB. Now bill rows leave out text, get_bill gives text only
// when asked and in parts, transcripts and law sections come in parts, a law tree shows as many
// levels as fit, and every answer is capped at ANSWER_BUDGET with a note.
//
// Hermetic: a fixture corpus in a temp dir (keyless, so nothing goes live), and recorded API
// answers (test/fixtures/live) for the live paths. The large records are built from recorded ones
// (bill-S11-2025-default, transcript-2025-06-12T13:38, hearing-by-id-324, law-EDN-6233), with
// their text made long: the real transcript was 765,699 characters, the hearing 223,645.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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

const CORPUS = join(mkdtempSync(join(tmpdir(), "nys-answer-size-")), "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load

const { callTool, answer } = await import("../dist/handlers.js");
const limits = await import("../dist/limits.js");
const { ANSWER_BUDGET } = limits;
const { timing } = await import("../dist/http.js");

const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const bytes = (r) => Buffer.byteLength(r.content.map((c) => c.text).join(""), "utf8");
const json = (r) => JSON.parse(r.content[0].text);
const clone = (o) => JSON.parse(JSON.stringify(o));

// ── Large records, from recorded ones ───────────────────────────────────────────

const S11 = fixture("bill-S11-2025-default").body.result; // a whole bill: text, memo, 4 votes
const LONG = (n, seed) => Array.from({ length: Math.ceil(n / seed.length) }, () => seed).join("").slice(0, n);
const BILL_TEXT = LONG(417_906, "Section 1. The public health law is amended by adding a new section. ");

/** S11 with two versions, each with a 417,906-character text (S2026-2025's size) and a memo,
 * the second active, and eight votes (S1327-2025 has eight). */
function bigBill(printNo, publishedDateTime) {
  const b = clone(S11);
  const base = b.amendments.items[""];
  b.basePrintNo = printNo;
  b.printNo = `${printNo}A`;
  b.publishedDateTime = publishedDateTime;
  b.activeVersion = "A";
  b.amendments.items[""] = { ...base, printNo, fullText: BILL_TEXT, memo: LONG(10_000, "Memo of the first version. ") };
  b.amendments.items.A = { ...base, printNo: `${printNo}A`, version: "A", fullText: BILL_TEXT, memo: LONG(10_000, "Memo of version A. ") };
  b.amendments.size = 2;
  b.votes.items = Array.from({ length: 8 }, (_, i) => clone(S11.votes.items[i % S11.votes.items.length]));
  b.votes.size = 8;
  return b;
}

const TRANSCRIPT = { ...fixture("transcript-2025-06-12T13:38").body.result, text: LONG(912_806, "SENATOR X: Thank you, Madam President. ") };
const HEARING = { ...fixture("hearing-by-id-324").body.result, text: LONG(223_645, "MS. Y: Good morning, Chair. ") };
const SECTION = { ...fixture("law-EDN-6233").body.result, text: LONG(533_852, "1. The commissioner shall establish a program. ") };

// A law tree with the API's node fields (GET /laws/{lawId}, recorded in the local copy): one
// chapter, 40 articles, 60 sections each, so about 1.2 MB like the biggest laws.
const node = (locationId, docType, title, kids = []) => ({
  lawId: "PBA", lawName: "Public Authorities", locationId, title, docType,
  publishedDates: ["2014-09-22", "2019-10-25", "2024-05-03"], docLevelId: locationId,
  activeDate: "2024-05-03", sequenceNo: 1, repealedDate: null, fromSection: "1", toSection: "4002",
  text: null, documents: { items: kids, size: kids.length }, repealed: false,
});
const TREE = {
  lawVersion: { lawId: "PBA", activeDate: "2024-05-03" },
  info: { lawId: "PBA", name: "Public Authorities", lawType: "CONSOLIDATED", chapter: "43-A" },
  publishedDates: ["2014-09-22", "2024-05-03"],
  documents: node("-CH43-A", "CHAPTER", "Public Authorities",
    Array.from({ length: 40 }, (_, a) => node(`A${a + 1}`, "ARTICLE", `Article ${a + 1}`,
      Array.from({ length: 60 }, (_, s) => node(`${a + 1}0${s}`, "SECTION", `Section ${a + 1}0${s}`))))
      // An article with 150 sections, too many to show with every field (HAY A12 has 421).
      .concat([node("A99", "ARTICLE", "Article 99", Array.from({ length: 150 }, (_, s) => node(`990${s}`, "SECTION", `Section 990${s}`)))])),
};

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT, published_date TEXT);
    CREATE VIRTUAL TABLE bills_fts USING fts5(title);
    CREATE TABLE law_trees (law_id TEXT, raw_json TEXT, tree_json TEXT);
    CREATE TABLE law_sections (law_id TEXT, location_id TEXT, title TEXT, doc_type TEXT, has_text INTEGER, raw_json TEXT);
    CREATE TABLE floor_transcripts (year INTEGER, date_time TEXT, has_text INTEGER, raw_json TEXT);
    CREATE TABLE hearing_transcripts (year INTEGER, filename TEXT, date TEXT, has_text INTEGER, raw_json TEXT);
    CREATE TABLE sync_state (key TEXT, value TEXT);
  `);
  const bill = db.prepare("INSERT INTO bills (rowid, session_year, print_no, raw_json, published_date) VALUES (?, ?, ?, ?, ?)");
  const fts = db.prepare("INSERT INTO bills_fts (rowid, title) VALUES (?, ?)");
  for (let i = 1; i <= 25; i++) {
    const b = bigBill(`S${9000 + i}`, `2026-12-${String(i).padStart(2, "0")}T10:00:00`);
    bill.run(i, 2025, b.basePrintNo, JSON.stringify(b), b.publishedDateTime);
    fts.run(i, `clean water act ${b.title}`);
  }
  // A small bill whose text fits in one part, to read it whole.
  const small = bigBill("S1", "2025-01-01T00:00:00");
  small.amendments.items.A.fullText = LONG(30_000, "Short bill text. ");
  bill.run(100, 2025, "S1", JSON.stringify(small), small.publishedDateTime);
  db.prepare("INSERT INTO law_trees VALUES (?, ?, ?)").run("PBA", JSON.stringify(TREE.info), JSON.stringify(TREE));
  db.prepare("INSERT INTO law_sections VALUES (?, ?, ?, ?, ?, ?)").run("EDN", "6233", SECTION.title, SECTION.docType, 1, JSON.stringify(SECTION));
  db.prepare("INSERT INTO floor_transcripts VALUES (?, ?, ?, ?)").run(2026, "2026-06-04T13:51:00", 1, JSON.stringify(TRANSCRIPT));
  db.prepare("INSERT INTO hearing_transcripts VALUES (?, ?, ?, ?, ?)").run(2025, "324", "2025-01-01", 1, JSON.stringify(HEARING));
  db.prepare("INSERT INTO sync_state VALUES ('last_sync', '2026-12-12T09:30:00-05:00')").run();
  db.close();
}

const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

const under = (r, what) => {
  assert.notEqual(r.isError, true, `${what}: ${text(r).slice(0, 300)}`);
  assert.ok(bytes(r) <= ANSWER_BUDGET, `${what}: ${bytes(r)} bytes, over ${ANSWER_BUDGET}`);
};

// ── Bill rows ────────────────────────────────────────────────────────────────

test("list_bills rows from the local copy carry no text, memo, votes or actions, and fit", { skip }, async () => {
  const r = await callTool(null, "list_bills", { session_year: 2025, limit: 5 });
  under(r, "list_bills limit 5");
  const p = json(r);
  assert.equal(p.items.length, 5);
  for (const row of p.items) {
    for (const k of ["amendments", "votes", "actions", "milestones"]) assert.equal(row[k], undefined, `${row.basePrintNo} has ${k}`);
    for (const k of ["basePrintNo", "session", "printNo", "title", "sponsor", "summary", "status"]) assert.ok(k in row, `${row.basePrintNo} lacks ${k}`);
  }
  assert.match(p.betanyc.rows, /get_bill gives the bill's record/);
  assert.doesNotMatch(text(r), /Section 1\. The public health law/, "no bill text");
});

test("search_bills rows are cut the same way, the local search score kept", { skip }, async () => {
  const r = await callTool(null, "search_bills", { term: "clean water", session_year: 2025, limit: 3 });
  under(r, "search_bills");
  const p = json(r);
  assert.equal(p.items.length, 3);
  for (const it of p.items) {
    assert.equal(it.result.amendments, undefined);
    assert.equal(typeof it.betanyc.search_score, "number");
  }
});

test("billRow keeps the fields of the API's own list row (bills-list-2025, recorded) that identify a bill", () => {
  const live = fixture("bills-list-2025").body.result.items[0];
  const row = limits.billRow(live);
  for (const k of ["basePrintNo", "session", "printNo", "title", "sponsor", "summary", "status", "signed"]) assert.deepEqual(row[k], live[k], k);
  assert.equal(row.actions, undefined);
  assert.ok(Object.keys(row).every((k) => limits.BILL_ROW_FIELDS.includes(k)));
});

test("a live page too large for one answer shows the results that fit and the next offset", async () => {
  // A recorded list row has actions and milestones: about 5,700 bytes, so 500 cannot fit even cut.
  const row = fixture("bills-list-2025").body.result.items[0];
  const items = Array.from({ length: 500 }, (_, i) => ({ ...row, basePrintNo: `S${i + 1}`, printNo: `S${i + 1}`, summary: LONG(600, "Relates to things. ") }));
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "bill-info list", total: 25520, offsetStart: 1, offsetEnd: 500, limit: 500, result: { items, size: 500 } }) }));
  // 2023 is not in the fixture copy, so this goes live.
  const r = await callTool("test-key", "list_bills", { session_year: 2023, limit: 500 });
  under(r, "list_bills limit 500");
  const p = json(r);
  const n = p.items.length;
  assert.ok(n > 1 && n < 500, `${n} shown`);
  assert.equal(p.size, n, "size says how many are shown");
  assert.match(text(r), new RegExp(`^Showing results 1–${n}: ${n} of the 500 on this page, to keep the answer under 25,000 bytes\\. There are 25520 in all\\. For the next ones, call again with offset ${n}\\.$`, "m"));
});

// ── get_bill ────────────────────────────────────────────────────────────────────

test("get_bill gives the record without text, the active memo only, and vote counts", { skip }, async () => {
  const r = await callTool(null, "get_bill", { print_no: "S9001", session_year: 2025 });
  under(r, "get_bill");
  const b = json(r);
  for (const a of Object.values(b.amendments.items)) {
    for (const k of ["fullText", "fullTextHtml", "fullTextTemplate"]) assert.equal(a[k], undefined, k);
  }
  assert.ok(b.amendments.items.A.memo.startsWith("Memo of version A."), "active memo kept");
  assert.equal(b.amendments.items[""].memo, undefined, "earlier memo left out");
  assert.equal(b.votes.size, 8);
  for (const v of b.votes.items) {
    for (const g of Object.values(v.memberVotes.items)) {
      assert.equal(g.items, undefined, "no member lists");
      assert.equal(typeof g.size, "number");
    }
  }
  const aye = S11.votes.items[1].memberVotes.items.AYE;
  assert.equal(b.votes.items[1].memberVotes.items.AYE.size, aye.size, "the API's count is kept");
  assert.ok(b.betanyc.left_out.some((s) => /full_text true/.test(s)));
  assert.ok(b.betanyc.left_out.some((s) => /get_bill_votes/.test(s)));
});

test("get_bill full_text gives the active version's text in parts that join back to the whole", { skip }, async () => {
  let r = await callTool(null, "get_bill", { print_no: "S9001", session_year: 2025, full_text: true });
  under(r, "get_bill full_text");
  let b = json(r);
  assert.deepEqual(Object.keys(b.amendments.items), ["A"], "the active version only");
  const page = b.betanyc.text_page;
  assert.equal(page.text_offset, 0);
  assert.equal(page.characters_total, 417_906);
  assert.equal(page.characters_shown, b.amendments.items.A.fullText.length);
  assert.equal(page.next_text_offset, page.characters_shown);
  assert.match(page.note, /call get_bill with full_text true and text_offset \d+/);

  // The last part.
  r = await callTool(null, "get_bill", { print_no: "S9001", session_year: 2025, full_text: true, text_offset: 410_000 });
  under(r, "get_bill last part");
  b = json(r);
  assert.equal(b.amendments.items.A.fullText, BILL_TEXT.slice(410_000));
  assert.equal(b.betanyc.text_page.next_text_offset, null);
  assert.match(b.betanyc.text_page.note, /This is the last part/);

  // A 30,000-character text read part by part comes back whole.
  let offset = 0;
  let whole = "";
  for (let i = 0; i < 10 && offset !== null; i++) {
    r = await callTool(null, "get_bill", { print_no: "S1", session_year: 2025, full_text: true, text_offset: offset });
    under(r, `get_bill S1 at ${offset}`);
    b = json(r);
    whole += b.amendments.items.A.fullText;
    offset = b.betanyc.text_page.next_text_offset;
  }
  assert.equal(whole, LONG(30_000, "Short bill text. "));
});

test("get_bill: text_offset without full_text is refused with what to do", { skip }, async () => {
  const r = await callTool(null, "get_bill", { print_no: "S9001", session_year: 2025, text_offset: 100 });
  assert.equal(r.isError, true);
  assert.match(text(r), /needs full_text: true/);
});

test("get_bill asks the API for view=no_fulltext unless full_text is true (#53)", async () => {
  const urls = serveFixtures(() => "bill-S11-2025-default");
  let r = await callTool("test-key", "get_bill", { print_no: "S11", session_year: 2025 });
  assert.equal(urls[0].searchParams.get("view"), "no_fulltext");
  assert.equal(json(r).amendments.items[""].fullText, undefined);
  r = await callTool("test-key", "get_bill", { print_no: "S11", session_year: 2025, full_text: true });
  assert.equal(urls[1].searchParams.get("view"), null, "the default view carries the text");
  const t = json(r).amendments.items[""].fullText;
  assert.equal(t, S11.amendments.items[""].fullText, "the recorded text, whole: it fits");
  assert.match(json(r).betanyc.text_page.note, /^The whole text: \d+ characters\.$/);
});

test("get_bill_votes lists each member by who they are, and says what it left out", async () => {
  serveFixtures(() => "bill-S11-2025-default");
  const r = await callTool("test-key", "get_bill_votes", { print_no: "S11", session_year: 2025 });
  const v = json(r);
  const rec = S11.votes.items[1].memberVotes.items.AYE.items[0];
  const got = v.items[1].memberVotes.items.AYE.items[0];
  assert.deepEqual(got, { memberId: rec.memberId, shortName: rec.shortName, fullName: rec.fullName, districtCode: rec.districtCode });
  assert.equal(v.items[1].memberVotes.items.AYE.size, S11.votes.items[1].memberVotes.items.AYE.size);
  assert.match(v.betanyc.members, /get_member has them/);
});

// ── Transcripts and law sections ────────────────────────────────────────────────

for (const [tool, args, total] of [
  ["get_floor_transcript", { date_time: "2026-06-04T13:51:00" }, 912_806],
  ["get_hearing_transcript", { filename: "324" }, 223_645],
  ["get_law_section", { law_id: "EDN", location_id: "6233" }, 533_852],
]) {
  test(`${tool}: a ${total}-character text comes in parts, each under the budget`, { skip }, async () => {
    let r = await callTool(null, tool, args);
    under(r, tool);
    let p = json(r);
    assert.equal(p.betanyc.text_page.characters_total, total);
    assert.equal(p.text.length, p.betanyc.text_page.characters_shown);
    const next = p.betanyc.text_page.next_text_offset;
    assert.match(p.betanyc.text_page.note, new RegExp(`call ${tool} with text_offset ${next}\\.$`));

    r = await callTool(null, tool, { ...args, text_offset: next });
    under(r, `${tool} part 2`);
    p = json(r);
    assert.equal(p.betanyc.text_page.text_offset, next);

    r = await callTool(null, tool, { ...args, text_offset: total + 5 });
    p = json(r);
    assert.equal(p.text, "");
    assert.match(p.betanyc.text_page.note, new RegExp(`past the end: the text has ${total} characters`));
  });
}

test("text_offset must be a whole number, 0 or more", { skip }, async () => {
  const r = await callTool(null, "get_floor_transcript", { date_time: "2026-06-04T13:51:00", text_offset: -1 });
  assert.equal(r.isError, true);
  assert.match(text(r), /text_offset/);
});

// ── Law trees ───────────────────────────────────────────────────────────────────

test("get_law_tree shows as many levels as fit, and how to open the rest", { skip }, async () => {
  const r = await callTool(null, "get_law_tree", { law_id: "PBA" });
  under(r, "get_law_tree");
  const t = json(r);
  assert.equal(t.betanyc.depth_shown, 1);
  assert.equal(t.betanyc.depth_total, 2);
  const a1 = t.documents.documents.items[0];
  assert.equal(a1.documents, undefined);
  assert.equal(a1.betanyc.documents_not_shown, 60);
  assert.match(t.betanyc.tree, /call get_law_tree again with its location_id/);
});

test("get_law_tree with location_id opens one document; depth picks the levels", { skip }, async () => {
  let r = await callTool(null, "get_law_tree", { law_id: "PBA", location_id: "a3" });
  under(r, "get_law_tree A3");
  let t = json(r);
  assert.equal(t.documents.locationId, "A3", "found without case");
  assert.equal(t.documents.documents.items.length, 60);
  assert.match(t.betanyc.tree, /^The whole tree below the document A3: 1 level\.$/);

  r = await callTool(null, "get_law_tree", { law_id: "PBA", depth: 1 });
  assert.equal(json(r).betanyc.depth_shown, 1);

  // A depth too large for one answer is cut by the backstop, which says so.
  r = await callTool(null, "get_law_tree", { law_id: "PBA", depth: 2 });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  // The backstop keeps the JSON whole (bench 2026-12-23): lists cut, named under betanyc.cut.
  const cut = json(r).betanyc.cut;
  assert.match(cut.note, /^This answer was [\d,]+ bytes, more than the 25,000 bytes .*Call get_law_tree with a location_id from this answer, or a smaller depth\.$/s);
  assert.ok(cut.lists.length > 0);
  assert.match(text(r), /\n---\nBetaNYC cut this answer to fit: [^\n]+\nBetaNYC modified this data/, "the source lines are kept, after the cut is said (#52)");
});

test("get_law_tree gives slim documents when every field does not fit, and says so", { skip }, async () => {
  const r = await callTool(null, "get_law_tree", { law_id: "PBA", location_id: "A99" });
  under(r, "get_law_tree A99");
  const t = json(r);
  assert.equal(t.documents.documents.items.length, 150, "every section is listed");
  assert.deepEqual(Object.keys(t.documents.documents.items[0]).sort(), [...limits.LAW_NODE_FIELDS].sort());
  assert.match(t.betanyc.documents_note, /get_law_section gives a document's full record/);
});

test("get_law_tree: a location_id not in the law is refused (keyless)", { skip }, async () => {
  const r = await callTool(null, "get_law_tree", { law_id: "PBA", location_id: "NOPE" });
  assert.equal(r.isError, true);
  assert.match(text(r), /no document with location_id 'NOPE'/);
});

// ── The backstop ────────────────────────────────────────────────────────────────

test("capAnswer cuts an answer over the budget, keeps its source lines, and says how to ask for less", () => {
  const body = JSON.stringify({ items: [{ a: LONG(60_000, "x") }] }, null, 2);
  const r = limits.capAnswer("get_calendar", { content: [{ type: "text", text: body }, { type: "text", text: "Source line\nCaveat" }] });
  assert.ok(bytes(r) <= ANSWER_BUDGET, `${bytes(r)}`);
  // One long text: the JSON stays whole, the text is shortened, and the note says so.
  const cut = json(r).betanyc.cut;
  assert.match(cut.note, /^This answer was 60,\d{3} bytes, more than the 25,000 bytes this server sends at once\. To fit, each text over [\d,]+ characters is shortened/);
  assert.match(cut.note, /The whole calendar is at https:\/\/legislation\.nysenate\.gov\/\.$/);
  assert.equal(cut.texts_shortened, 1);
  assert.match(json(r).items[0].a, /x…$/);
  assert.match(text(r), /\n\n---\nBetaNYC cut this answer to fit: its data says what was left out\.\nSource line\nCaveat$/);
});

test("capAnswer passes on errors and answers under the budget unchanged", () => {
  const small = { content: [{ type: "text", text: "{}" }, { type: "text", text: "Source" }] };
  assert.equal(limits.capAnswer("get_bill", small), small);
  const err = { content: [{ type: "text", text: LONG(60_000, "e") }], isError: true };
  assert.equal(limits.capAnswer("get_bill", err), err);
});

test("cutToBytes never splits a character", () => {
  assert.equal(limits.cutToBytes("ab😀cd", 3), "ab");
  assert.equal(limits.cutToBytes("ab😀cd", 6), "ab😀");
  assert.equal(limits.cutToBytes("é".repeat(10), 5), "éé");
});

test("an answer over the budget is first shown as compact JSON, whole", async () => {
  // 250 rows of about 100 bytes: over the budget indented, under it compact.
  const items = Array.from({ length: 250 }, (_, i) => ({ dateTime: `2025-06-${i}`, sessionType: "REGULAR SESSION", filename: `t${i}.txt` }));
  const r = await answer({ items, size: 250 }, "live", { limit: 250, offset: 0 });
  assert.ok(bytes(r) <= ANSWER_BUDGET);
  assert.equal(json(r).items.length, 250);
  assert.ok(!text(r).startsWith("{\n"), "not indented");
});

test("whats_changed is BetaNYC's shared tool and is not cut", async () => {
  const r = await callTool(null, "whats_changed", {});
  assert.doesNotMatch(text(r), /\[Cut:/);
});
