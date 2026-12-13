// What the Senate's API does not carry for the Assembly is said in the answer (#80, #84, #83).
//
// #80 get_bill_votes: every vote in the API is a Senate vote, so for a bill that has been in the
//     Assembly an empty list, or Senate votes alone, read as "the Assembly did not vote". The
//     answer now says so in betanyc.note and links the Assembly's votes on nyassembly.gov.
// #84 get_bill: the API has sponsor memos for Senate bills only (bills.html: "Only available for
//     senate bills"); an Assembly bill's answer says so and links its memo on nyassembly.gov.
// #83 get_committee_meetings: an Assembly committee has no meetings in any year, so the
//     "Try another year" hint sent the assistant on a useless search.
//
// Offline: fetch answers with recorded API answers (test/fixtures/live) and no local corpus.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { serveFixtures } from "./helpers/fixtures.js";

process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-assembly-notes-test-no-corpus", "corpus.db");
const { callTool } = await import("../dist/handlers.js");
const { timing } = await import("../dist/http.js");
const a = await import("../dist/assembly.js");

const KEY = "test-key";
const realSleep = timing.sleep;
beforeEach(() => { mock.restoreAll(); timing.sleep = async () => {}; });
afterEach(() => { mock.restoreAll(); timing.sleep = realSleep; });

const text = (r) => r.content[0].text;
const payload = (r) => JSON.parse(text(r).slice(0, text(r).indexOf("\n---")).trim());

/** Serve one recorded bill for every request. */
const serveBill = (name) => serveFixtures(() => name);

// ─── #80 get_bill_votes ──────────────────────────────────────────────────────

test("#80 an Assembly bill with a Senate vote only: the note says the Assembly's votes are not here and links them", async () => {
  // A10140-2023, recorded: passed the Assembly 2024-06-07; the API has only the Senate floor vote.
  serveBill("bill-A10140-2023-vetoed-novotes");
  const r = await callTool(KEY, "get_bill_votes", { print_no: "A10140", session_year: 2023 });
  assert.notEqual(r.isError, true, text(r));
  const p = payload(r);
  assert.equal(p.items.length, 1, "the Senate's vote is passed on unchanged");
  assert.match(p.betanyc.note, /Senate committee and floor votes only, not Assembly votes/);
  assert.match(p.betanyc.note, /the Assembly may have voted too/);
  assert.ok(
    p.betanyc.note.includes("https://nyassembly.gov/leg/?bn=A10140&term=2023&Committee%26nbspVotes=Y&Floor%26nbspVotes=Y"),
    p.betanyc.note
  );
});

test("#80 a Senate bill that went to the Assembly gets the note, with the Senate bill's page on nyassembly.gov", async () => {
  // S11-2025, recorded: status IN_ASSEMBLY_COMM, four Senate votes.
  serveBill("bill-S11-2025-default");
  const r = await callTool(KEY, "get_bill_votes", { print_no: "S11", session_year: 2025 });
  const p = payload(r);
  assert.ok(p.items.length > 0);
  assert.ok(p.betanyc.note.includes("bn=S00011&term=2025"), p.betanyc.note);
});

test("#80 a Senate bill never in the Assembly gets no note", async () => {
  // S12-2025, recorded: a Senate bill with no Assembly status, milestone or action.
  serveBill("bill-S12-2025-novotes");
  const p = payload(await callTool(KEY, "get_bill_votes", { print_no: "S12", session_year: 2025 }));
  assert.equal(p.betanyc?.note, undefined); // betanyc.members (#76) may be there; no Assembly note
});

test("#80 an empty list for an Assembly bill says it does not mean no votes", () => {
  const bill = { basePrintNo: "A768", session: 2025, billType: { chamber: "ASSEMBLY" } };
  const note = a.assemblyVotesNote(bill, { items: [], size: 0 }, "A768", 2025);
  assert.match(note, /An empty vote list here does not mean the Assembly did not vote/);
  assert.ok(note.includes("bn=A00768&term=2025&"), "five digits, zero-padded; term is the odd year");
});

test("#80 the note turns itself off once the votes include an Assembly vote", () => {
  const bill = { basePrintNo: "A768", session: 2025, billType: { chamber: "ASSEMBLY" } };
  const committeeVote = { committee: { chamber: "ASSEMBLY", name: "Rules" } };
  const floorVote = { committee: null, memberVotes: { items: { AYE: { items: [{ chamber: "ASSEMBLY" }] } } } };
  assert.equal(a.assemblyVotesNote(bill, { items: [committeeVote] }, "A768", 2025), null);
  assert.equal(a.assemblyVotesNote(bill, { items: [floorVote] }, "A768", 2025), null);
});

test("#80 the nyassembly.gov link: letter and five digits, no amendment letter, the odd year", () => {
  assert.equal(a.nyassemblyBillUrl("A768", 2026, "votes"), "https://nyassembly.gov/leg/?bn=A00768&term=2025&Committee%26nbspVotes=Y&Floor%26nbspVotes=Y");
  assert.equal(a.nyassemblyBillUrl("s6953b", 2025, "memo"), "https://nyassembly.gov/leg/?bn=S06953&term=2025&Memo=Y");
  assert.equal(a.nyassemblyBillUrl("A11560", 2025, "memo"), "https://nyassembly.gov/leg/?bn=A11560&term=2025&Memo=Y");
  assert.equal(a.nyassemblyBillUrl("J1075", 2025, "votes"), null, "a resolution's page form was not checked");
});

test("#80 the get_bill_votes description promises Senate votes only", async () => {
  const { TOOLS } = await import("../dist/tools.js");
  const d = TOOLS.find((t) => t.name === "get_bill_votes").description;
  assert.match(d, /Senate committee and floor votes/);
  assert.doesNotMatch(d, /all recorded votes/);
});

// ─── #84 get_bill ────────────────────────────────────────────────────────────

test("#84 an Assembly bill says its sponsor memo is not in the API and links it", async () => {
  // A10051A-2023, recorded (view=info answers the same bill record without full text).
  serveBill("bill-A10051A-2023-info");
  const r = await callTool(KEY, "get_bill", { print_no: "A10051A", session_year: 2023 });
  assert.notEqual(r.isError, true, text(r));
  const p = payload(r);
  assert.equal(p.printNo, "A10051A", "the bill record is passed on");
  assert.match(p.betanyc.note, /sponsor memos for Senate bills only/);
  assert.ok(p.betanyc.note.includes("https://nyassembly.gov/leg/?bn=A10051&term=2023&Memo=Y"), p.betanyc.note);
  // It has been on the Assembly floor and the API has no votes for it: the votes note too.
  assert.match(p.betanyc.note, /An empty vote list here does not mean the Assembly did not vote/);
});

test("#84 a Senate bill gets no memo note", async () => {
  serveBill("bill-S12-2025-novotes");
  const p = payload(await callTool(KEY, "get_bill", { print_no: "S12", session_year: 2025 }));
  assert.equal(p.betanyc?.note, undefined); // betanyc.left_out (#76) may be there; no memo note
});

// ─── #83 get_committee_meetings ──────────────────────────────────────────────

const MEETINGS = JSON.parse(readFileSync(new URL("./fixtures/agenda-meetings-2025-01.json", import.meta.url), "utf8"));
function mockMeetings() {
  mock.method(globalThis, "fetch", async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => MEETINGS }));
}

test("#83 an Assembly committee's empty answer has the Assembly note and no 'Try another year'", async () => {
  mockMeetings();
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "Codes", chamber: "assembly" });
  assert.match(payload(r).betanyc.note, /Senate committees only/);
  assert.doesNotMatch(text(r), /Try another year/);
});

test("#83 a Senate committee asked with no year still gets the hint", async () => {
  mockMeetings();
  const r = await callTool(KEY, "get_committee_meetings", { committee_name: "No Such Committee", chamber: "senate" });
  assert.match(text(r), /Try another year/);
});
