// about_data: where this server's data comes from, answered from DATA-SOURCES.json by BetaNYC's
// shared module (src/betanyc-tools.ts, a copy: never edit it here; betanyc-ai-workspace
// platform/system/about-data-standard.md). These tests keep three promises: every tool has a
// documented source, the answer never says live data is fetched when the server has no API key,
// and how current the local copy is comes from the copy itself. No network: about_data reads
// only files, and the corpus here is a temporary database.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// db.ts binds its corpus path at module load: make the corpus and set it before the first import.
const dir = mkdtempSync(join(tmpdir(), "nys-about-data-"));
const CORPUS = join(dir, "corpus.db");
{
  const db = new Database(CORPUS);
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT)");
  db.prepare("INSERT INTO sync_state VALUES (?, ?)").run("last_synced_at", "2026-10-22T04:00:00");
  db.close();
}
process.env.NYS_CORPUS_DB = CORPUS;

const { TOOLS, betanycTools, SERVER_INSTRUCTIONS, LIVE_UNAVAILABLE_REASON, CORPUS_UNAVAILABLE_REASON, ASSEMBLY_UNAVAILABLE_REASON } =
  await import("../dist/tools.js");
const { assertEveryToolExplained } = await import("../dist/betanyc-tools.js");
const { syncedAtWithZone } = await import("../dist/syncTime.js");

const DS_TEXT = readFileSync("DATA-SOURCES.json", "utf8");
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const NAMES = TOOLS.map((t) => t.name);

const ask = async (args, ctx = { hasKey: true, hasCorpus: true }) => {
  const res = await betanycTools(ctx).callAsync("about_data", { topic: "all", ...args });
  return { res, body: res.structuredContent, text: res.content[0].text };
};
const one = (body, topic) => body.sources.find((s) => s.topic === topic);

test("every tool says where its data comes from, so a new tool cannot ship unexplained", () => {
  assertEveryToolExplained(DS_TEXT, NAMES);
  assert.throws(() => assertEveryToolExplained(DS_TEXT, [...NAMES, "brand_new_tool"]), /brand_new_tool/);
  assert.equal(NAMES.length, 39); // + the three of #301; + get_member_bills (#124), get_member_profile (#125), search_remarks (#126); + find_district (#102), get_bill_lobbying (#101), find_bill_discussion (#103), get_legislature_schedule (#99, #100), find_bill_video and find_video_by_date (#123)
});

test("every source: the Senate's official records twice (shared module 1.4.0), the State's district shapes (#102), COELIG's lobbying registrations (#101), nyassembly.gov bill pages (#95, #96), the Assembly's floor transcripts (#97), BetaNYC's copy of nyassembly.gov's committee and schedule pages (#98) and BetaNYC's machine transcripts (#199)", async () => {
  const { body } = await ask({});
  assert.deepEqual(body.topics, ["live", "corpus", "districts", "lobbying", "executive-orders", "governor-news", "assembly-news", "state-holidays", "nyassembly", "assembly-transcripts", "assembly-site", "assembly-captions", "machine-transcripts"]);
  // #199: made by BetaNYC, never official.
  const mt = one(body, "machine-transcripts");
  assert.equal(mt.publisher, "BetaNYC");
  assert.equal(mt.official, false);
  assert.deepEqual(mt.tools, ["find_video_by_date", "find_bill_video"]);
  const site = one(body, "assembly-site");
  assert.equal(site.publisher, "New York State Assembly");
  assert.equal(site.source_url, "https://nyassembly.gov/leg/"); // one upstream with nyassembly and assembly-transcripts
  assert.equal(site.official, true);
  assert.deepEqual(site.changed_by_betanyc.steps, ["reshaped", "fields-removed"]);
  assert.deepEqual(site.tools, ["list_committees", "get_committee", "get_committee_meetings", "get_legislature_schedule", "find_bill_video", "find_video_by_date", "get_member_profile"]);
  const d = one(body, "districts");
  assert.equal(d.publisher, "New York State Office of Information Technology Services");
  assert.equal(d.official, true);
  assert.equal(d.figures_official, false);
  assert.deepEqual(d.changed_by_betanyc.steps, ["fields-removed", "merged"]);
  // #97: the Assembly's own transcripts, read from its site into the local copy.
  const asm = one(body, "assembly-transcripts");
  assert.equal(asm.publisher, "New York State Assembly");
  assert.equal(asm.official, true);
  assert.equal(asm.figures_official, false);
  assert.deepEqual(asm.changed_by_betanyc.steps, ["reshaped", "fields-removed"]);
  for (const s of body.sources.filter((x) => !["districts", "lobbying", "executive-orders", "governor-news", "assembly-news", "state-holidays", "nyassembly", "assembly-transcripts", "assembly-site", "assembly-captions", "machine-transcripts"].includes(x.topic))) {
    assert.equal(s.publisher, "New York State Senate", s.topic);
    assert.equal(s.source_url, "https://legislation.nysenate.gov/", s.topic);
    assert.equal(s.official, true, s.topic);
    assert.equal(s.figures_official, false, `${s.topic}: from 1.4.0 any step, reshaping too, means BetaNYC modified the data`);
    // #76: answers leave some fields out to stay small.
    assert.deepEqual(s.changed_by_betanyc.steps, ["reshaped", "fields-removed"], s.topic);
  }
});

test("the Assembly's votes and memos (#95, #96): nyassembly.gov, collected and modified by BetaNYC", async () => {
  const s = one((await ask({ topic: "nyassembly" })).body, "nyassembly");
  assert.equal(s.publisher, "New York State Assembly");
  assert.equal(s.figures_official, false, "BetaNYC reshaped it: modified");
  assert.deepEqual(s.changed_by_betanyc.steps, ["reshaped", "filtered"]);
  // A copy that has read no bill page yet says so; it never gives a made-up date.
  assert.equal(s.as_of_status, "not-fetched");
  const none = one((await ask({ topic: "nyassembly" }, { hasKey: true, hasCorpus: false })).body, "nyassembly");
  assert.equal(none.as_of, `not available on this server: ${ASSEMBLY_UNAVAILABLE_REASON}`);
});

test("about_data gives BetaNYC's contact address, lab@beta.nyc", async () => {
  const { body, text } = await ask({});
  assert.equal(body.contact_email, "lab@beta.nyc");
  assert.match(text, /^Questions or error reports about this data, to BetaNYC: lab@beta\.nyc$/m);
});

test("with a key: the live source is fetched when you ask", async () => {
  const s = one((await ask({ topic: "live" })).body, "live");
  assert.equal(s.as_of_status, "live");
});

test("no key: the live source says it is not available here, not 'fetched when you ask'", async () => {
  const { body, text } = await ask({ topic: "live" }, { hasKey: false, hasCorpus: true });
  const s = one(body, "live");
  assert.equal(s.as_of_status, "unavailable");
  assert.equal(s.as_of, `not available on this server: ${LIVE_UNAVAILABLE_REASON}`);
  assert.match(s.as_of, /no NYS_LEGISLATION_API_KEY/);
  assert.doesNotMatch(text, /fetched from the source when you ask/);
  // only the live source: the local copy still gives its date
  const c = one((await ask({ topic: "corpus" }, { hasKey: false, hasCorpus: true })).body, "corpus");
  assert.equal(c.as_of, "2026-10-22T04:00:00Z");
});

test("the local copy's date is its last sync, read from the copy; an old unmarked value is UTC", async () => {
  const s = one((await ask({ topic: "corpus" })).body, "corpus");
  assert.equal(s.as_of_status, "read");
  assert.equal(s.as_of, "2026-10-22T04:00:00Z");
});

test("no local copy: the corpus source says it is not available here", async () => {
  const s = one((await ask({ topic: "corpus" }, { hasKey: true, hasCorpus: false })).body, "corpus");
  assert.equal(s.as_of_status, "unavailable");
  assert.equal(s.as_of, `not available on this server: ${CORPUS_UNAVAILABLE_REASON}`);
});

test("a corpus synced by 3.0.0 or later: the stored New York time, with its offset", () => {
  // corpusSyncedAt reads through syncedAtWithZone; test/sync-time.test.js covers it in full.
  assert.equal(syncedAtWithZone("2026-11-13T16:58:00-05:00"), "2026-11-13T16:58:00-05:00");
});

test("a tool name works as a topic: each source a tool answers from is listed", async () => {
  assert.deepEqual((await ask({ topic: "get_bill_votes" })).body.sources.map((s) => s.topic), ["live", "nyassembly"]);
  assert.deepEqual((await ask({ topic: "get_bill" })).body.sources.map((s) => s.topic), ["live", "corpus", "nyassembly"]);
  assert.deepEqual((await ask({ topic: "list_bills" })).body.sources.map((s) => s.topic), ["live", "corpus"]);
  // #98 #99 #100: the Assembly committee tools also answer from the copy of nyassembly.gov.
  assert.deepEqual((await ask({ topic: "get_committee" })).body.sources.map((s) => s.topic), ["live", "corpus", "assembly-site"]);
  assert.deepEqual((await ask({ topic: "get_legislature_schedule" })).body.sources.map((s) => s.topic), ["corpus", "state-holidays", "assembly-site"]);
});

test("an unknown topic is an error that lists the topics", async () => {
  const { res, text } = await ask({ topic: "weather" });
  assert.equal(res.isError, true);
  assert.match(text, /corpus/);
});

test("an unreadable DATA-SOURCES.json: the answer says so, with no error flag", async () => {
  const res = await betanycTools({ hasKey: true, hasCorpus: true, dataSourcesText: "{" }).callAsync("about_data", {});
  assert.notEqual(res.isError, true);
  assert.match(res.structuredContent.note, /cannot be read/);
  assert.equal(res.structuredContent.contact_email, null);
});

test("the server fails at startup when DATA-SOURCES.json names another repo", () => {
  const other = DS_TEXT.replace('"repository": "https://github.com/BetaNYC/nys-openlegislation-mcp"', '"repository": "https://github.com/BetaNYC/other"');
  assert.notEqual(other, DS_TEXT);
  assert.throws(() => betanycTools({ hasKey: true, hasCorpus: true, dataSourcesText: other }), /repository/);
});

test("the server's instructions say when to call about_data, about_betanyc and whats_changed", () => {
  assert.match(SERVER_INSTRUCTIONS, /call about_data/);
  assert.match(SERVER_INSTRUCTIONS, /Never call data official when BetaNYC modified or produced it/);
  assert.match(SERVER_INSTRUCTIONS, /call about_betanyc/);
});

test("the package ships DATA-SOURCES.json and data.json", () => {
  for (const f of ["DATA-SOURCES.json", "data.json"]) assert.ok(pkg.files.includes(f), f);
});

// Over MCP stdio, the way an AI app calls it: the built server, local-only mode (this corpus,
// no key, so no network). The SDK client checks structuredContent against the outputSchema.
test("about_data over stdio, with no key: live is not available, the copy gives its sync time", async () => {
  const env = { ...process.env, NYS_CORPUS_DB: CORPUS };
  delete env.NYS_LEGISLATION_API_KEY;
  const client = new Client({ name: "about-data-test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...env, BETANYC_NOTICES: "off" }, stderr: "ignore" }));
  try {
    const { tools } = await client.listTools();
    assert.equal(tools.length, 39); // + the three of #301; + get_member_bills (#124), get_member_profile (#125), search_remarks (#126); with find_district (#102), get_bill_lobbying (#101), find_bill_discussion (#103), get_legislature_schedule (#99, #100), find_bill_video and find_video_by_date (#123)
    const listed = tools.find((t) => t.name === "about_data");
    assert.match(listed.description, /Topics on this server: live, corpus, districts, lobbying, executive-orders, governor-news, assembly-news, state-holidays, nyassembly, assembly-transcripts, assembly-site/);
    assert.match(client.getInstructions() ?? "", /call about_data/);

    const r = await client.callTool({ name: "about_data", arguments: { topic: "all" } });
    const live = r.structuredContent.sources.find((s) => s.topic === "live");
    const corpus = r.structuredContent.sources.find((s) => s.topic === "corpus");
    assert.equal(live.as_of_status, "unavailable");
    assert.match(live.as_of, /no NYS_LEGISLATION_API_KEY/);
    // Each type gives its own date; on this old copy only the sync time is recorded, which dates
    // bills, agendas and calendars and no other type.
    const T = "2026-10-22T04:00:00Z";
    const NR = "not recorded (from the last full download)";
    assert.equal(corpus.as_of, `Last sync: ${T}. By type: bills: synced ${T}; agendas: synced ${T}; calendars: synced ${T}; ` +
      `laws: ${NR}; floor transcripts: ${NR}; hearing transcripts: ${NR}; members: ${NR}; committees: ${NR}`);
    assert.ok(r.content[0].text.includes(`How current on this server: ${corpus.as_of}`), "the text says the same");
    assert.equal(r.structuredContent.contact_email, "lab@beta.nyc");
    assert.match(r.content[0].text, /^BetaNYC modified this data: reshaped it and left some fields out\. This copy should not be considered the official record\. Official record: Open Legislation API \(New York State Senate\), https:\/\/legislation\.nysenate\.gov\/$/m);
  } finally {
    await client.close();
  }
});
