// #52: an answer's source line names only what BetaNYC did to that answer; about_data keeps the
// full list, and the two agree. #51: the Senate's \n markers in law text are said to be the Senate's.
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-changes-test-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { timing } from "../dist/http.js";

const { callTool } = await import("../dist/handlers.js");
const { DID, liveChanges, localChanges } = await import("../dist/changes.js");
const { LAW_TEXT_NOTE } = await import("../dist/laws.js");
const { TOOLS } = await import("../dist/tools.js");
const realGap = timing.minGapMs;
beforeEach(() => { timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.minGapMs = realGap; });

const api = (result, extra = {}) => mock.method(globalThis, "fetch", async () =>
  ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "x", result, ...extra }) }));
const run = async (tool, args) => {
  const all = (await callTool("k", tool, args)).content.map((c) => c.text).join("\n");
  return { all, source: /^BetaNYC modified this data: .*$/m.exec(all)?.[0] ?? "" };
};
const SECTION = { lawId: "PEN", locationId: "125.25", docType: "SECTION", text: "§ 125.25 Murder.\\n  A person is guilty\\n" };

test("a law section: its link, and nothing about votes, totals or members", async () => {
  api(SECTION);
  const { source } = await run("get_law_section", { law_id: "PEN", location_id: "125.25" });
  assert.match(source, /links to nysenate\.gov/);
  assert.doesNotMatch(source, /vote|total|member|parts|cut/i);
});

test("only get_bill_votes names the empty vote list, and only when it added one", async () => {
  const bill = { basePrintNo: "S1", printNo: "S1", session: 2025, billType: { chamber: "SENATE" }, activeVersion: "", amendments: { items: {}, size: 0 } };
  api(bill);
  assert.match((await run("get_bill_votes", { print_no: "S1", session_year: 2025 })).source, /empty vote list/);
  assert.doesNotMatch((await run("get_bill", { print_no: "S1", session_year: 2025 })).source, /empty vote list|total/);
  mock.restoreAll();
  api({ ...bill, votes: { items: [], size: 0 } });
  assert.doesNotMatch((await run("get_bill_votes", { print_no: "S1", session_year: 2025 })).source, /empty vote list/);
});

test("a member list: paging totals, and read as of the session asked only when it was", async () => {
  const m = { memberId: 1, shortName: "GOUNARDES", fullName: "A Gounardes", chamber: "SENATE", sessionYear: 2025, districtCode: 26 };
  api({ items: [m], size: 1 }, { total: 1, offsetStart: 1, offsetEnd: 1, limit: 25 });
  const args = { term: "Gounardes", chamber: "senate", session_year: 2025 };
  const same = (await run("search_members", args)).source;
  assert.match(same, /paging totals/);
  assert.doesNotMatch(same, /vote|as of the session|nysenate\.gov,/);
  mock.restoreAll();
  api({ items: [{ ...m, sessionYear: 2027, sessionShortNameMap: { 2025: [{ sessionMemberId: 9, shortName: "GOUNARDES", districtCode: 26 }] } }], size: 1 });
  assert.match((await run("search_members", args)).source, /as of the session asked/);
});

test("nothing added: the line says only that the API's wrapper is gone", () => {
  assert.match(liveChanges({ calendarNumber: 1 }).detail, /returns it, without the wrapper the API puts around each answer$/);
  assert.match(localChanges({ basePrintNo: "S1" }).detail, /on this machine$/);
  assert.match(localChanges({ items: [] }).detail, /order of this list is BetaNYC's own/);
  assert.match(localChanges({ items: [] }, [], true).detail, /the search and the order of its results/);
});

test("about_data's full list covers everything an answer's line can say", () => {
  const ds = JSON.parse(readFileSync("DATA-SOURCES.json", "utf8"));
  const detail = (id) => ds.sources.find((s) => s.id === id).changes.detail;
  const live = detail("live");
  const full = {
    totals: /paging totals/, links: /link to its page on nysenate\.gov/, noLink: /nysenate_url, null/, emptyVotes: /empty vote list/,
    assemblyVotes: /nyassembly\.gov \(topic nyassembly\), whose votes and memos/, assemblyMemo: /whose votes and memos/, notes: /betanyc\.note/,
    fields: /some fields are left out/, parts: /long text comes in parts/, levels: /get_law_tree gives as many levels as fit/, lists: /still too large is cut/,
    asked: /only the part asked for/, asOf: /read as of the session asked/, meetings: /one row for each meeting/,
    passages: /passages picked out of transcripts and cut short/, profile: /member's profile/, events: /a day's events/,
  };
  for (const k of Object.keys(DID)) {
    if (k === "filled") assert.match(detail("corpus"), /betanyc\.filled/);
    else if (k === "schedule") assert.match(detail("corpus"), /get_legislature_schedule lists the committee meetings/);
    else assert.match(live, full[k] ?? /never/, k);
  }
  assert.match(live, /without the wrapper the API puts around each answer/);
  for (const id of ["live", "corpus"]) assert.match(detail(id), /names only the changes above that were made to that answer/, id);
});

test("#51: the text is passed on as sent; the note is there only when it has a \\n marker", async () => {
  api(SECTION);
  const body = (all) => JSON.parse(all.slice(0, all.search(/\n}\n/) + 2));
  const marked = body((await run("get_law_section", { law_id: "PEN", location_id: "125.25" })).all);
  assert.equal(marked.text, SECTION.text);
  assert.equal(marked.betanyc.note, LAW_TEXT_NOTE);
  assert.match(LAW_TEXT_NOTE, /The \\n markers in text are the Senate's own/);
  mock.restoreAll();
  api({ ...SECTION, text: "One line.\nA real line break." });
  assert.equal(body((await run("get_law_section", { law_id: "PEN", location_id: "125.25" })).all).betanyc.note, undefined);
  assert.match(TOOLS.find((t) => t.name === "get_law_section").description, /\\n markers in the text are the Senate's own/);
});
