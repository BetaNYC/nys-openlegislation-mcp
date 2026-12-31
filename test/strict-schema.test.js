// Tests for strict tool schemas — issue #11.
//
// Regression target: unknown parameters used to be silently dropped. zod strips
// unrecognized keys by default, so a call like
//
//   search_members(term="Gonzalez", chamber="senate", bogus_unknown_param="x")
//
// returned real, correctly-sourced member records with nothing in the response
// signalling that a filter had been discarded. A consuming model cannot detect
// that, and will summarize the result as if it answered the question asked.
//
// Two layers are covered here:
//   1. every advertised inputSchema sets `additionalProperties: false`, which is
//      what makes the *calling* model aware the parameter is invalid;
//   2. `parseArgs` is strict, so anything slipping through raises server-side.
//
// Hermetic: `fetch` is mocked and no local corpus is touched (search_members
// always goes to the API — there is no local FTS for members), so these run
// offline with no API key and with or without data/corpus.db present.

import { test, mock, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { TOOLS } from "../dist/tools.js";
import { callTool } from "../dist/handlers.js";

const API_KEY = "test-key";

// Two real Gonzalez members, shaped like a /members/search envelope.
function installFetchMock() {
  const calls = [];
  mock.method(globalThis, "fetch", async (url) => {
    calls.push(url);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({
        success: true,
        message: "",
        responseType: "member search results",
        result: {
          size: 2,
          items: [
            { rank: 1, result: { memberId: 1, shortName: "GONZALEZ", fullName: "Kristen Gonzalez", chamber: "senate" } },
            { rank: 2, result: { memberId: 2, shortName: "GONZALEZ A", fullName: "Alex Gonzalez", chamber: "senate" } },
          ],
        },
      }),
    };
  });
  return calls;
}

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

// ─── Layer 1: the advertised contract ────────────────────────────────────────

test("every advertised tool schema sets additionalProperties: false", () => {
  assert.ok(TOOLS.length > 0, "expected at least one tool");
  for (const tool of TOOLS) {
    assert.equal(
      tool.inputSchema.additionalProperties,
      false,
      `${tool.name} must set additionalProperties:false so unknown params are rejected`
    );
  }
});

// ─── Layer 2: server-side enforcement ────────────────────────────────────────

test("an unknown parameter is refused, not silently dropped", async () => {
  const calls = installFetchMock();
  const res = await callTool(API_KEY, "search_members", {
    term: "Gonzalez",
    chamber: "senate",
    bogus_unknown_param: "SHOULD_REJECT",
  });
  const text = res.content[0].text;
  assert.equal(res.isError, true, `expected an error result, got: ${text}`);
  assert.match(text, /unrecognized|unknown|not permitted/i);
  assert.match(text, /bogus_unknown_param/, "the error must name the offending parameter");
  assert.doesNotMatch(text, /Gonzalez/, "must not return member records for a rejected call");
  assert.equal(calls.length, 0, "a rejected call must not reach the upstream API");
});

test("the error names the parameters the tool does accept", async () => {
  installFetchMock();
  const res = await callTool(API_KEY, "search_members", {
    term: "Gonzalez",
    bogus_unknown_param: "x",
  });
  const text = res.content[0].text;
  for (const accepted of ["term", "chamber", "session_year", "limit", "offset"]) {
    assert.match(text, new RegExp(`\\b${accepted}\\b`), `error should list '${accepted}'`);
  }
});

test("the unknown-parameter message is passed on once, not wrapped in '<tool> failed:'", async () => {
  installFetchMock();
  const res = await callTool(API_KEY, "search_bills", { term: "x", bogus_unknown_param: "x" });
  const text = res.content[0].text;
  assert.equal(res.isError, true);
  assert.match(text, /^Error: search_bills does not accept 'bogus_unknown_param'\. /);
  assert.doesNotMatch(text, /failed:/);
  assert.equal(text.split("search_bills does not accept").length - 1, 1, text);
});

test("a tool that takes no parameters still refuses unknown ones", async () => {
  const res = await callTool(API_KEY, "list_laws", { bogus_unknown_param: "x" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /unrecognized|unknown|not permitted/i);
});

// ─── Regression guards: do not over-correct into rejecting valid calls ───────

test("the same call without the bogus key still returns members", async () => {
  const calls = installFetchMock();
  const res = await callTool(API_KEY, "search_members", {
    term: "Gonzalez",
    chamber: "senate",
  });
  assert.notEqual(res.isError, true, `expected success, got: ${res.content[0].text}`);
  assert.match(res.content[0].text, /Gonzalez/);
  assert.equal(calls.length, 1, "a valid call must reach the upstream API");
});

test("declared-field validation is unchanged: chamber 'SENATE' still fails the enum", async () => {
  const calls = installFetchMock();
  const res = await callTool(API_KEY, "search_members", {
    term: "Gonzalez",
    chamber: "SENATE",
  });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /invalid|expected|enum/i);
  assert.equal(calls.length, 0);
});

test("optional parameters may still be omitted", async () => {
  installFetchMock();
  const res = await callTool(API_KEY, "search_members", { term: "Gonzalez" });
  assert.notEqual(res.isError, true, `expected success, got: ${res.content[0].text}`);
});

// ─── The same rules and words since zod 4 ────────────────────────────────────

test("bad input is told in the same plain sentences, one for each parameter", async () => {
  installFetchMock();
  const said = async (tool, args) => (await callTool(API_KEY, tool, args)).content[0].text;
  assert.match(await said("search_members", {}), /term: Required\. Fix them/);
  assert.match(await said("search_members", { term: 5 }), /term: Expected string, received number\. Fix them/);
  assert.match(await said("search_members", { term: null }), /term: Expected string, received null\. Fix them/);
  assert.match(await said("get_member", { member_id: 1, chamber: "Senate" }), /chamber: Invalid enum value\. Expected 'senate' \| 'assembly', received 'Senate'\. Fix them/);
  assert.match(await said("get_member", { chamber: "senate" }), /member_id: Required\. Fix them/);
  assert.match(await said("get_bill", { print_no: "S1", session_year: 1.5 }), /: session_year: must be a whole four-digit year, such as 2025\. Fix them/, "said once");
});

test("a whole number of any size is taken as before, and a fraction never is", async () => {
  installFetchMock();
  for (const limit of [2 ** 53, 1e308]) assert.notEqual((await callTool(API_KEY, "search_members", { term: "Gonzalez", limit })).isError, true, String(limit));
  for (const limit of [1.5, 1.0000000000000002]) assert.equal((await callTool(API_KEY, "search_members", { term: "Gonzalez", limit })).isError, true, String(limit));
});

// In a process of its own, with a time limit: before the fix this never came back.
test("get_law_tree with an enormous depth answers with the whole tree", () => {
  const code = `
    // Too big to fit at any depth, as many laws are: only then are other depths tried.
    const items = Array.from({ length: 3000 }, (_, i) => ({ locationId: "A" + i, title: "t".repeat(200), documents: { items: [], size: 0 } }));
    const tree = { lawId: "ABC", documents: { locationId: "ABC", documents: { items, size: items.length } } };
    globalThis.fetch = async () => ({ ok: true, status: 200, statusText: "OK", json: async () => ({ success: true, message: "", responseType: "law tree", result: tree }) });
    const { callTool } = await import(${JSON.stringify(new URL("../dist/handlers.js", import.meta.url).href)});
    const say = async (depth) => (await callTool("k", "get_law_tree", { law_id: "ABC", depth })).content[0].text.split("\\n---")[0];
    const whole = await say(300);
    for (const depth of [2 ** 53, 1e16, 1e308]) if (await say(depth) !== whole) throw new Error("not the whole tree at " + depth);
    console.log(whole.length);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH, NYS_CORPUS_DB: "/nonexistent.db" } });
  assert.equal(r.status, 0, r.error?.message ?? r.stderr);
  assert.ok(Number(r.stdout) > 1000);
});
