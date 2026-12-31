// An answer about one record links that record, not only the dataset's home page: an assistant gave
// the Open Legislation home page as the link of S7694 (reported 2026-12-30). Offline.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-record-links-no-corpus", "corpus.db");
const { callTool, recordLinkLine } = await import("../dist/handlers.js");
const { billRows } = await import("../dist/limits.js");
const { timing } = await import("../dist/http.js");

const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });
const mockFetch = (result) => mock.method(globalThis, "fetch", async () =>
  ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", result }) }));

const S7694 = "https://www.nysenate.gov/legislation/bills/2025/S7694";
const BILL = { basePrintNo: "S7694", printNo: "S7694", session: 2025, votes: { items: [], size: 0 } };

for (const tool of ["get_bill", "get_bill_votes"]) {
  test(`${tool} links the bill itself, before the dataset's link`, async () => {
    mockFetch(BILL);
    const [json, footer] = (await callTool("test-key", tool, { print_no: "S7694", session_year: 2025 })).content[0].text.split("\n\n---\n");
    assert.equal(JSON.parse(json).url, S7694);
    assert.ok(footer.startsWith(`Link to this record: ${S7694}\n`), footer);
    assert.ok(footer.includes("Official record: Open Legislation API"), "the source line stays");
  });
}

test("a law section links its own page", async () => {
  mockFetch({ lawId: "PEN", locationId: "125.25", docType: "SECTION", text: "x" });
  const r = await callTool("test-key", "get_law_section", { law_id: "PEN", location_id: "125.25" });
  assert.match(r.content[0].text, /^Link to this record: https:\/\/www\.nysenate\.gov\/legislation\/laws\/PEN\/125\.25$/m);
});

test("a list points to each result's own url; no link is made up", () => {
  assert.match(recordLinkLine({ items: [{ url: S7694 }] }), /result's own url/);
  assert.match(recordLinkLine({ items: [{ result: { url: S7694 } }] }), /result's own url/);
  for (const none of [null, {}, { url: null }, { url: "x" }, { items: [] }, { items: [{ name: "Finance" }] }]) assert.equal(recordLinkLine(none), null);
});

test("a bill row from the local copy gets its link; one with no session does not get a guessed one", () => {
  const { url, ...bare } = { ...BILL, url: undefined };
  assert.equal(billRows({ items: [{ result: bare }] }).items[0].result.url, S7694);
  assert.equal(billRows({ items: [{ basePrintNo: "S1" }] }).items[0].url, undefined);
});
