// #140: an answer's first text block is its JSON alone, so a strict parser can read it; its source
// lines are the next block; a notice from BetaNYC, when there is one, is last. For every tool, for an
// answer cut to fit, and for errors.
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-answer-blocks-no-corpus", "corpus.db");

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { timing } from "../dist/http.js";
import { ANSWER_BUDGET, answerBytes, capAnswer, dataAnswer } from "../dist/limits.js";

const { callTool } = await import("../dist/handlers.js");
const { TOOLS } = await import("../dist/tools.js");
const real = { gap: timing.minGapMs, sleep: timing.sleep };
beforeEach(() => { timing.minGapMs = 0; timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.minGapMs = real.gap; timing.sleep = real.sleep; });

const MEMBER = { memberId: 1, shortName: "GOUNARDES", fullName: "A Gounardes", chamber: "SENATE", sessionYear: 2025, districtCode: 26 };
const long = (n) => Array.from({ length: n }, (_, i) => ({ basePrintNo: `S${i}`, printNo: `S${i}`, session: 2025, note: "x".repeat(300) }));
/** One pretend API for all tools: a list for a list's address, else one record. */
function api(rows = 2) {
  mock.method(globalThis, "fetch", async (url) => {
    const p = decodeURIComponent(new URL(url).pathname).replace("/api/3", "");
    let result = { items: long(rows), size: rows };
    if (/^\/bills\/2025\/S1$/.test(p)) result = { basePrintNo: "S1", printNo: "S1", session: 2025, title: "t", billType: { chamber: "SENATE" }, activeVersion: "", amendments: { items: {}, size: 0 }, actions: { items: [], size: 0 } };
    if (/^\/bills\/.*search$/.test(p)) result = { items: long(rows).map((r) => ({ result: r, rank: 1 })), size: rows };
    if (/^\/laws\/EDN$/.test(p)) result = { lawVersion: { lawId: "EDN" }, info: {}, documents: { lawId: "EDN", locationId: "-CH1", documents: { items: long(rows), size: rows } } };
    if (/^\/laws\/EDN\/1$/.test(p)) result = { lawId: "EDN", locationId: "1", docType: "SECTION", text: "Text\\n" };
    if (/^\/members\/2025\/1$/.test(p)) result = MEMBER;
    if (/^\/members\/.*(search|senate)$/.test(p)) result = { items: Array.from({ length: rows }, () => MEMBER), size: rows };
    if (/^\/committees\/2025\/senate\/Finance$/.test(p)) result = { name: "Finance", members: long(rows) };
    if (/^\/(agendas|calendars)\/2025\/1$/.test(p)) result = { id: 1, notes: long(rows) };
    if (/^\/(transcripts|hearings)\/2025-01-01T11:00$|^\/hearings\/h\.txt$/.test(p)) result = { dateTime: "2025-01-01T11:00", text: "Hello." };
    if (/meetings/.test(p)) result = { items: [], size: 0 };
    return { ok: true, status: 200, headers: new Headers(), json: async () => ({ success: true, message: "", responseType: "x", total: rows, offsetStart: 1, offsetEnd: rows, limit: rows, result }) };
  });
}
const S = { session_year: 2025 };
const CALLS = {
  search_bills: { term: "x", ...S }, get_bill: { print_no: "S1", ...S }, list_bills: S, get_bill_votes: { print_no: "S1", ...S },
  get_bill_updates: { from: "2025-01-01T00:00:00", to: "2025-01-02T00:00:00" }, list_laws: {}, get_law_tree: { law_id: "EDN" },
  get_law_section: { law_id: "EDN", location_id: "1" }, list_members: { chamber: "senate", ...S }, get_member: { member_id: 1, chamber: "senate", ...S },
  get_member_bills: { member_id: 1, chamber: "senate", ...S }, get_member_profile: { member_id: 1, chamber: "senate", ...S },
  search_remarks: { member_id: 1, chamber: "senate", ...S }, search_members: { term: "x", ...S }, list_committees: { chamber: "senate", ...S },
  get_committee: { committee_name: "Finance", chamber: "senate", ...S }, get_committee_meetings: { committee_name: "Finance", chamber: "senate", ...S },
  list_calendars: { year: 2025 }, get_calendar: { year: 2025, calendar_no: 1 }, list_agendas: { year: 2025 }, get_agenda: { year: 2025, agenda_no: 1 },
  list_floor_transcripts: { year: 2025 }, get_floor_transcript: { date_time: "2025-01-01T11:00" }, list_hearing_transcripts: { year: 2025 },
  get_hearing_transcript: { filename: "h.txt" }, find_bill_discussion: { print_no: "S1", ...S }, find_bill_video: { print_no: "S1", ...S },
  find_video_by_date: { date: "2025-01-01" }, get_updates: { from: "2025-01-01T00:00:00", to: "2025-01-02T00:00:00" }, search: { term: "x" },
};
/** Answered from a local copy only; their own test files read the first block with a strict JSON.parse too. */
const LOCAL_ONLY = ["get_bill_lobbying", "find_district", "get_legislature_schedule", "find_executive_orders", "search_governor_news", "get_state_holidays"];
const SHARED = ["whats_changed", "about_betanyc", "about_data"]; // text and structuredContent, from the shared module

const strict = (r, what) => {
  assert.notEqual(r.isError, true, `${what}: ${r.content[0].text.slice(0, 300)}`);
  assert.deepEqual(r.content.map((c) => c.type), ["text", "text"], what);
  assert.equal(typeof JSON.parse(r.content[0].text), "object", what);
  assert.doesNotMatch(r.content[0].text, /Official record: |\n---\n/, `${what}: source lines in the JSON block`);
  assert.match(r.content[1].text, /legislation\.nysenate\.gov/, `${what}: the source lines are the second block`);
  assert.doesNotMatch(r.content[1].text, /^\s*[{[]|^---/, what);
  assert.ok(answerBytes(r) <= ANSWER_BUDGET, `${what}: ${answerBytes(r)} bytes`);
};

test("every tool is covered here", () => {
  assert.deepEqual(TOOLS.map((t) => t.name).sort(), [...Object.keys(CALLS), ...LOCAL_ONLY, ...SHARED].sort());
});

for (const [tool, args] of Object.entries(CALLS)) {
  test(`${tool}: the first block is JSON alone, the source lines are the second`, async () => {
    api();
    strict(await callTool("k", tool, args), tool);
    mock.restoreAll();
    api(400); // far over the size limit
    strict(await callTool("k", tool, args), `${tool}, cut to fit`);
  });
}

test("the size backstop: whatever it cuts, the first block still parses and the footer is kept whole", () => {
  for (const [what, body] of [
    ["long lists", JSON.stringify({ items: long(400) })],
    ["one long text", JSON.stringify({ text: "é\"\n".repeat(30_000) })],
    ["too many keys to cut", JSON.stringify(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`key${i}`, "v"])))],
    ["not an object", JSON.stringify("\"quoted\"".repeat(6000))],
  ]) {
    const r = capAnswer("search", dataAnswer(body, "Source line, https://legislation.nysenate.gov/"));
    strict(r, what);
    assert.ok(JSON.parse(r.content[0].text).betanyc.cut.note, what);
    assert.match(r.content[1].text, /^BetaNYC cut this answer to fit.*\nSource line/, what);
  }
});

test("an error is one plain sentence marked isError, never JSON with a footer", async () => {
  mock.method(globalThis, "fetch", async () => ({ ok: false, status: 404, headers: new Headers(), text: async () => "{}", json: async () => ({}) }));
  for (const [key, tool, args] of [["k", "get_bill", { print_no: "S1", ...S }], [null, "get_bill_votes", { print_no: "A1", ...S }], ["k", "get_bill", { nope: 1 }], [null, "find_district", { lat: 40.7, lon: -74 }], ["k", "no_such_tool", {}]]) {
    const r = await callTool(key, tool, args);
    assert.equal(r.isError, true, tool);
    assert.equal(r.content.length, 1, tool);
    assert.doesNotMatch(r.content[0].text, /^\s*\{/, tool);
  }
});

test("the real server: JSON, then the source lines, then BetaNYC's notice, last", async () => {
  const list = JSON.stringify({ version: 1, latest: {}, notices: [{ level: "urgent", servers: ["all"], text: "The source is down.", start: "2020-01-01T00:00:00Z", end: "2099-01-01T00:00:00Z" }] });
  const law = JSON.stringify({ success: true, message: "", responseType: "law", result: { lawId: "EDN", locationId: "1", docType: "SECTION", text: "Text" } });
  const preload = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = async (u) => new Response(/notices/.test(String(u)) ? ${JSON.stringify(list)} : ${JSON.stringify(law)}, { headers: { "content-type": "application/json" } });`)}`;
  const home = mkdtempSync(join(tmpdir(), "nys-answer-blocks-"));
  const child = spawn(process.execPath, ["--import", preload, fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    { env: { ...process.env, HOME: home, NYS_LEGISLATION_API_KEY: "test-key", NYS_CORPUS_DB: "/nonexistent/corpus.db", BETANYC_NOTICES: "urgent" }, stdio: ["pipe", "pipe", "ignore"] });
  try {
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    const ask = async (id, method, params) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      for (let i = 0; i < 300; i++) {
        const hit = out.split("\n").slice(0, -1).map((l) => JSON.parse(l)).find((m) => m.id === id);
        if (hit) return hit.result;
        await new Promise((ok) => setTimeout(ok, 50));
      }
      throw new Error(`no answer to ${method}`);
    };
    await ask(1, "initialize", { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "0" } });
    await ask(2, "tools/call", { name: "about_betanyc", arguments: {} }); // the list has been read by now
    const { content } = await ask(3, "tools/call", { name: "get_law_section", arguments: { law_id: "EDN", location_id: "1" } });
    assert.equal(content.length, 3, JSON.stringify(content));
    assert.equal(JSON.parse(content[0].text).lawId, "EDN");
    assert.match(content[1].text, /Official record/);
    assert.match(content[2].text, /The source is down/);
  } finally {
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
});
