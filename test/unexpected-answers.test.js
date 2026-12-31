// An answer the server cannot read is a plain error, never a crash text or a made-up answer, and
// a 400 says what was wrong in words (#61). Offline: recorded API answers (test/fixtures/live) and
// shapes the API's docs rule out, built by hand where no recording can exist (a maintenance page).
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-unexpected-test-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serveFixtures, fixture, reply } from "./helpers/fixtures.js";
import { timing } from "../dist/http.js";

const { callTool, badRequestSentence } = await import("../dist/handlers.js");
const { apiFetch } = await import("../dist/api.js");
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const realSleep = timing.sleep;
const realGap = timing.minGapMs;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; timing.minGapMs = 0; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; timing.minGapMs = realGap; });

const answer200 = (json) => ({ ok: true, status: 200, headers: new Headers(), json });
const BROKEN = {
  "an HTML page": answer200(async () => JSON.parse("<html>maintenance</html>")),
  "cut-off JSON": answer200(async () => JSON.parse('{"success":true,"result":{"items":[{"a":')),
  "JSON null": answer200(async () => null),
  "a bare array": answer200(async () => [1, 2, 3]),
  "success with result null": answer200(async () => ({ success: true, message: "", responseType: "bill", result: null })),
  "success with an empty result": answer200(async () => ({ success: true, message: "", responseType: "bill", result: {} })),
  "a list without items": answer200(async () => ({ success: true, message: "", responseType: "bill-info list", total: 5, result: { size: 0 } })),
};

const TOOLS = [
  ["get_bill", { print_no: "S11", session_year: 2025 }],
  ["list_bills", { session_year: 2025, limit: 1 }],
  ["get_law_section", { law_id: "EDN", location_id: "6233" }],
  ["search", { term: "x" }],
];

for (const [what, r] of Object.entries(BROKEN)) {
  test(`${what}: every tool gives a plain error, no JavaScript message and no data`, async () => {
    for (const [tool, args] of TOOLS) {
      mock.restoreAll();
      mock.method(globalThis, "fetch", async () => r);
      const out = await callTool(KEY, tool, args);
      assert.equal(out.isError, true, `${tool}: ${what} must be an error`);
      assert.match(text(out), /could not read .*so there is no data to give/);
      assert.doesNotMatch(text(out), /Unexpected token|Unexpected end|Cannot read properties|is not valid JSON|undefined/);
      assert.doesNotMatch(text(out), /nysenate\.gov\/legislation\/bills/, "no bill link built from nothing");
    }
  });
}

test("the old fabricated answer: an empty result used to come back as a bill holding only a link", async () => {
  mock.method(globalThis, "fetch", async () => BROKEN["success with an empty result"]);
  const out = await callTool(KEY, "get_bill", { print_no: "S11", session_year: 2025 });
  assert.equal(out.isError, true);
  assert.doesNotMatch(text(out), /"url":/);
});

// Every real 200 answer recorded for this pass must still be read as data. Run over the whole
// fixture folder, so a check that is too strict fails here before it fails a staff member.
const FIXTURES = readdirSync(fileURLToPath(new URL("./fixtures/live/", import.meta.url))).map((f) => f.replace(/\.json$/, ""));
test(`every recorded 200 answer (${FIXTURES.length} files) passes the answer checks`, async () => {
  let checked = 0;
  for (const name of FIXTURES) {
    const f = fixture(name);
    if (f.status !== 200 || f.body?.__notJson) continue;
    mock.restoreAll();
    mock.method(globalThis, "fetch", async () => reply(name));
    await assert.doesNotReject(apiFetch("https://legislation.nysenate.gov/api/3/x"), name);
    checked++;
  }
  assert.ok(checked >= 50, `checked ${checked}`);
});

test("an empty list is data, not an error: the 2027 session before it starts", async () => {
  serveFixtures(() => "bills-list-2027");
  const out = await callTool(KEY, "list_bills", { session_year: 2027 });
  assert.equal(out.isError, undefined);
  assert.match(text(out), /No results\./);
});

// ── 400s in words ─────────────────────────────────────────────────────────────

const SAYS = [
  ["bill-X1-2025", ["get_bill", { print_no: "X1", session_year: 2025 }], /did not accept the value 'X1' for printNo \(HTTP 400\)\. It must match: \(\[ASLREJKBC\]\)/],
  ["updates-agg-reversed", ["get_updates", { from: "2025-03-05T00:00:00", to: "2025-03-04T00:00:00" }], /for from, to \(HTTP 400\)\. It must match: Range start must not exceed range end/],
  ["updates-agg-invalid-date", ["get_updates", { from: "2025-02-30T00:00:00", to: "2025-03-05T00:00:00" }], /value '2025-02-30T00:00:00' for from/],
  ["bills-search-unbalanced", ["search_bills", { term: "(tenant", session_year: 2025 }], /could not run this search \(HTTP 400\): the term is not valid search syntax/],
  ["bills-search-slash", ["search_bills", { term: "a/b", session_year: 2025 }], /not valid search syntax.*such as \/ that must be inside quotes/],
  ["bills-list-past-end", ["list_bills", { session_year: 2025, offset: 600000 }], /pages only through its first 500000 results/],
];

for (const [name, [tool, args], pattern] of SAYS) {
  test(`${tool}: the API's 400 (${name}, recorded) is said in words`, async () => {
    serveFixtures(() => name);
    const out = await callTool(KEY, tool, args);
    assert.equal(out.isError, true);
    assert.match(text(out), pattern);
  });
}

test("a 400 whose body says nothing more keeps the general sentence", () => {
  for (const body of [undefined, "", "not json", "null", '{"errorCode":1}', '{"errorDataType":"invalid-parameter","errorData":{}}']) {
    assert.match(badRequestSentence(body), /did not accept this request \(HTTP 400\)\. Check the arguments/, String(body));
  }
});

test("a 401 still names the key, and is not read as an unreadable answer", async () => {
  serveFixtures(() => "bills-search-no-key");
  const out = await callTool(KEY, "search_bills", { term: "tenant", session_year: 2025 });
  assert.match(text(out), /refused the API key \(HTTP 401\)/);
});
