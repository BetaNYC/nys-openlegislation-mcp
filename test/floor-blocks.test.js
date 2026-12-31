// Floor moments (#155, step 1): blocksFor and printsToFind on recorded Senate floor transcripts.
//
// No network, no server, no key. The transcripts are the Open Legislation API's own text
// (test/fixtures/transcripts/, recorded 2026-12-18 by record.mjs from a local copy of the corpus,
// whole pages only, so every page:line below is the transcript's own). Each expected value was
// read in the transcript text at that page and line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { blocksFor, printsToFind, allBlocks, numberedLines } from "../dist/floorBlocks.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "transcripts");
const fixture = (name) => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
const JAN12 = fixture("2026-01-12T1540").text;
const JUN04 = fixture("2026-06-04T1351").text;
const JUN12 = fixture("2025-06-12T1338").text;
const S10642 = fixture("bill-S10642-2025").bill;

// The 13 senators with a turn between 7877:13 and 7938:9, where the vote closes (counted in the
// text with a separate script, 2026-12-18). A debated moment ends at its vote: the farewell
// speeches after it, up to the next bill read at 7977:3, are left out.
const S10642_DEBATE_SPEAKERS = ["BORRELLO", "FAHY", "GIANARIS", "GONZALEZ", "HELMING", "MATTERA", "MAY", "RIVERA", "STEC",
  "WALCZYK", "WEBB", "WEBER", "ZELLNER"];

test("printsToFind: the bill, its amendments, same-as and substitute (S10642 was substituted by A11560)", () => {
  assert.deepEqual(printsToFind(S10642), ["A11560", "S10642"]);
  assert.deepEqual(printsToFind({}), []);
  assert.deepEqual(printsToFind(null), []);
});

test("1. S10642 on 2026-06-04: read as A11560, calendar 1787, laid aside 7763:16, debated 7877:13 to 7938:9, Ayes 44, Nays 16", () => {
  const blocks = blocksFor(JUN04, printsToFind(S10642));
  assert.deepEqual(blocks, [
    // 7763:16-17 "THE SECRETARY: Calendar Number 1787, Assembly Bill Number 11560"; 7763:20 "SENATOR LANZA: Lay it aside."
    { status: "laid aside", calendar_no: 1787, print_no: "A11560", substitutes_for: "S10642", pages: "7763:16-7763:24", speakers: ["LANZA"] },
    // 7938:7 "Ayes, 44.  Nays, 16."; 7938:8-9 "ACTING PRESIDENT BAILEY: The bill / is passed."
    { status: "debated", calendar_no: 1787, print_no: "A11560", substitutes_for: "S10642", pages: "7877:13-7938:9",
      result: "passed, Ayes 44, Nays 16", speakers: S10642_DEBATE_SPEAKERS },
  ]);
});

test("the substitution comes from that day's transcript: 7672:3-6 \"Assembly Bill Number 11560 and substitute it for the identical Senate Bill 10642, Third Reading Calendar 1787\"", () => {
  const lines = numberedLines(JUN04).filter((l) => l.page === 7672 && l.line >= 3 && l.line <= 6).map((l) => l.text).join(" ");
  assert.match(lines, /Assembly Bill Number 11560 and substitute it for the identical Senate Bill 10642, Third Reading Calendar 1787\./);
  // Asked as A11560 the moments are the same: both prints are looked for either way.
  assert.deepEqual(blocksFor(JUN04, ["A11560"]), blocksFor(JUN04, ["S10642", "A11560"]));
  // Without its same-as print, S10642 alone is never read on the floor that day.
  assert.deepEqual(blocksFor(JUN04, ["S10642"]), []);
});

test("2. S8646A on 2026-01-12: laid aside 52:4, debated 88:9 to 125:17, passed 40 to 19", () => {
  const blocks = blocksFor(JAN12, ["A10221", "S8646", "S8646A"]);
  assert.deepEqual(blocks, [
    // 52:4-5 "Calendar Number 7, Senate Print 8646A"; 52:7 "SENATOR LANZA: Lay it aside."
    { status: "laid aside", calendar_no: 7, print_no: "S8646A", pages: "52:4-52:15", speakers: ["GIANARIS", "LANZA"] },
    // 88:9 "Calendar Number 7,"; 125:15 "Ayes, 40.  Nays, 19."; 125:16-17 "The bill / is passed."
    { status: "debated", calendar_no: 7, print_no: "S8646A", pages: "88:9-125:17", result: "passed, Ayes 40, Nays 19",
      speakers: ["BORRELLO", "FAHY", "GIANARIS", "GONZALEZ", "RHOADS", "SKOUFIS", "STEC", "WALCZYK", "WEIK"] },
  ]);
});

test("3. S6954 on 2025-06-12 finds both blocks: laid aside, then debated (the bill that broke the prototype's video times)", () => {
  const blocks = blocksFor(JUN12, ["A6540C", "A6540E", "S6954", "S6954A", "S6954B"]);
  assert.deepEqual(blocks.map(({ speakers, ...b }) => ({ ...b, speakers: speakers.length })), [
    { status: "laid aside", calendar_no: 1509, print_no: "S6954A", pages: "5877:17-5877:22", speakers: 1 },
    // 6249:11 "Ayes, 58.  Nays, 1."; 6249:12-13 "The bill / is passed."
    { status: "debated", calendar_no: 1509, print_no: "S6954A", pages: "6237:1-6249:13", result: "passed, Ayes 58, Nays 1", speakers: 2 },
  ]);
});

test("4. calendar 7 does not match \"Nays 7\": calendar 6's vote is \"Ayes, 52.  Nays, 7.\" (51:20, recapped at 52:2), calendar 7 starts at 52:4", () => {
  const nays7 = numberedLines(JAN12).find((l) => l.page === 52 && l.line === 2);
  assert.equal(nays7.text, "Ayes, 52.  Nays, 7.");
  const all = allBlocks(JAN12);
  const six = all.find((b) => b.calendar_no === 6);
  assert.equal(six.pages, "49:6-51:21"); // 51:20 "Ayes, 52.  Nays, 7."; 51:21 "The bill is passed."
  assert.equal(six.result, "passed, Ayes 52, Nays 7");
  assert.deepEqual(all.filter((b) => b.calendar_no === 7).map((b) => b.pages), ["52:4-52:15", "88:9-125:17"]);
});

test("4b. a calendar number is not a print number: S1787 does not match \"Calendar Number 1787, Assembly Bill Number 11560\"", () => {
  // The prototype matched the bare number, so S1169 matched "Calendar Number 1169, Assembly Bill Number 4502B" (2025-06-12, 6311:21).
  assert.equal(allBlocks(JUN04).filter((b) => b.calendar_no === 1787).length, 2);
  assert.deepEqual(blocksFor(JUN04, ["S1787", "A1787"]), []);
  // Nor the other chamber's bill with the same number.
  assert.deepEqual(blocksFor(JUN04, ["S11560"]), []);
});

test("5. five-digit numbers with a comma (\"11,560\", as machine transcripts write them) still match", () => {
  const withCommas = JUN04.replaceAll("11560", "11,560").replaceAll("10642", "10,642");
  assert.notEqual(withCommas, JUN04);
  assert.deepEqual(blocksFor(withCommas, ["A11560", "S10642"]), blocksFor(JUN04, ["A11560", "S10642"]));
});

test("6. a bill with no floor action: no moments and no error", () => {
  // S6995 (2025) was never read on the floor (prototype run 2026-12-16).
  for (const t of [JAN12, JUN04, JUN12]) assert.deepEqual(blocksFor(t, ["S6995"]), []);
  assert.deepEqual(blocksFor("", ["S10642"]), []);
  assert.deepEqual(blocksFor(undefined, ["S10642"]), []);
  assert.deepEqual(blocksFor(JUN04, []), []);
  assert.deepEqual(blocksFor(JUN04, ["not a print"]), []);
});

test("statuses: laid aside, voted (a roll call with no debate), and a taken-back \"Lay it aside\" is a vote", () => {
  const all = allBlocks(JAN12);
  const byCal = (n) => all.find((b) => b.calendar_no === n);
  assert.equal(byCal(1).status, "laid aside"); // 47:15 S324, laid aside, debated later at 52:16
  assert.equal(byCal(6).status, "voted"); // 49:6 S8604, read the last section, roll call
  // 48:10 S1085: "Lay it aside." (48:16), then "Oh, he didn't say it", "Read the last section", "Ayes, 59."
  assert.deepEqual({ status: byCal(5).status, result: byCal(5).result }, { status: "voted", result: "passed, Ayes 59" });
});

test("numberedLines: page numbers after form feeds, CRLF lines, the transcript's own line numbers", () => {
  const lines = numberedLines(JAN12);
  assert.deepEqual(lines[0], { page: 38, line: 1, text: "NEW YORK STATE SENATE" });
  const l = lines.find((x) => x.page === 88 && x.line === 9);
  assert.equal(l.text, "THE SECRETARY:   Calendar Number 7,");
});

test("moments stay small: S10642's two blocks are under 1,000 bytes of JSON", () => {
  const size = Buffer.byteLength(JSON.stringify(blocksFor(JUN04, printsToFind(S10642))));
  assert.ok(size < 1000, `${size} bytes`);
});

test("the gold set agrees: every Senate floor row of eval/moments/known-moments.json with transcript pages matches a block", () => {
  const known = JSON.parse(readFileSync(join(DIR, "..", "..", "..", "eval", "moments", "known-moments.json"), "utf8"));
  const texts = { "2026-01-12": JAN12, "2026-06-04": JUN04 };
  const prints = { S8646A: ["A10221", "S8646", "S8646A"], S10642: printsToFind(S10642) };
  const rows = known.moments.filter((m) => m.kind.startsWith("floor-") && m.transcript_pages);
  assert.equal(rows.length, 4);
  for (const m of rows) {
    const blocks = blocksFor(texts[m.date], prints[m.bill]);
    const pageRange = (b) => b.pages.replace(/:\d+/g, "").split("-");
    const want = m.transcript_pages.split("-");
    const b = blocks.find((x) => pageRange(x)[0] === want[0] && pageRange(x)[1] === (want[1] ?? want[0]));
    assert.ok(b, `${m.bill} ${m.kind} pages ${m.transcript_pages}: ${JSON.stringify(blocks.map((x) => x.pages))}`);
    assert.equal(b.status, m.kind === "floor-debate" ? "debated" : "laid aside");
    if (m.result) {
      const [, ayes, nays] = /passed (\d+)-(\d+)/.exec(m.result);
      assert.equal(b.result, `passed, Ayes ${ayes}, Nays ${nays}`);
    }
    if (m.debated_as) assert.equal(b.print_no, m.debated_as);
  }
});

// Found by the 98-bill holdout run against the prototype (eval/moments/README.md), 2026-12-18.
test("several bills read in one turn of the Secretary: each is found, with its own calendar number (2026-05-04, 3965:16)", () => {
  const MAY04 = fixture("2026-05-04T1122").text;
  // 3965:16-24: "Calendar Number 147, Senate Print 7328A ... Calendar Number 289, Senate Print 2280B ...
  // Calendar Number 627, Senate Print 120A", then the votes are reconsidered ("Ayes, 59.", 3966:6).
  const [b] = blocksFor(MAY04, ["A4899C", "S2280", "S2280A", "S2280B", "S2280C"]);
  assert.deepEqual({ calendar_no: b.calendar_no, print_no: b.print_no, start: b.pages.split("-")[0] }, { calendar_no: 289, print_no: "S2280B", start: "3965:16" });
  assert.equal(blocksFor(MAY04, ["S120"])[0].calendar_no, 627);
  assert.equal(blocksFor(MAY04, ["S7328"])[0].calendar_no, 147);
  // A reconsideration's roll call is not followed by "The bill is passed": no result.
  assert.equal(b.result, undefined);
});

test("a show of hands on a ruling is not the bill's result; the bill's own roll call is (2026-02-24, 921:10)", () => {
  const FEB24 = fixture("2026-02-24T1539").text;
  // 924:22 "Ayes, 18." (appeal of the ruling of the chair); 925:17 "Ayes, 56."; 925:18-19 "The bill is passed."
  const [b] = blocksFor(FEB24, ["S2280B"]);
  assert.equal(b.calendar_no, 289);
  assert.equal(b.result, "passed, Ayes 56");
});

test("a debated or voted moment ends at its vote; a laid-aside one runs to the next bill read (maintainer decision, 2026-12-18)", () => {
  const all = allBlocks(JUN04);
  const debate = all.find((b) => b.calendar_no === 1787 && b.status === "debated");
  // 7938:10 "Senator Gianaris, that completes the ..." is after the vote: not in the moment.
  assert.equal(debate.pages.split("-")[1], "7938:9");
  const after = numberedLines(JUN04).find((l) => l.page === 7938 && l.line === 10);
  assert.match(after.text, /^Senator Gianaris, that completes the/);
  // Senators who spoke only after the vote (farewells, a resolution) are not speakers.
  for (const s of ["RAMOS", "CHAN", "LIU", "KAVANAGH"]) assert.ok(!debate.speakers.includes(s), s);
  // A laid-aside block keeps its end: up to the next bill read (7763:25, calendar 1788).
  assert.equal(all.find((b) => b.calendar_no === 1787 && b.status === "laid aside").pages, "7763:16-7763:24");
});

// ── Whose vote it is (2026-12-31) ─────────────────────────────────────────────
// Short copies of real readings, as the transcripts print them; the page is the test's own.
const page = (...said) => said.join(" ").replace(/\s+/g, " ").match(/.{1,60}(?:\s|$)/g).map((l, i) => `${String(i % 25 + 1).padStart(2)}                 ${l}`).join("\n");
const VOTE = (ayes) => `ACTING PRESIDENT BAILEY: Read the last section. THE SECRETARY: Section 2. This act shall take effect immediately. ACTING PRESIDENT BAILEY: Call the roll. (The Secretary called the roll.) ACTING PRESIDENT BAILEY: Announce the results. THE SECRETARY: ${ayes} ACTING PRESIDENT BAILEY: The bill is passed.`;
const seen = (text) => allBlocks(text, 2025).map((b) => [b.print_no, b.status, b.result]);

test("a bill never takes the vote of the next one, read under another label or after a correction", () => {
  // 2026-05-13, 4490: S8272 passed 60-0, and the chair, not the Secretary, read S8294.
  assert.deepEqual(seen(page("THE SECRETARY: Calendar Number 649, Senate Print 8272, by Senator Stec, an act to amend the Executive Law.", VOTE("Ayes, 60."),
    "Calendar 663 is high and will be laid aside for the day. ACTING PRESIDENT BAILEY: Calendar Number 674, Senate Print 8294, by Senator Sepulveda, an act to amend the Civil Practice Law and Rules.", VOTE("Ayes, 54. Nays, 6."))),
  [["S8272", "voted", "passed, Ayes 60"], ["S8294", "voted", "passed, Ayes 54, Nays 6"]]);
  // 2025-01-28, 415: S747 was begun by mistake; the vote that follows is A1020's.
  assert.deepEqual(seen(page("THE SECRETARY: Calendar Number 22, Senate Print 747, by Senator Scarcella-Spanton, an act to amend the Education Law. ACTING PRESIDENT BAILEY: Read the last section.",
    "THE SECRETARY: Oh, excuse me, actually. I'm sorry. Calendar Number 11 -- pardon me -- Assembly Bill 1020, by Assemblymember Taylor, an act to amend the Executive Law.", VOTE("Ayes, 61."))),
  [["S747", "voted", undefined], ["A1020", "voted", "passed, Ayes 61"]]);
});

test("a count in capitals is read like any other", () => {
  for (const count of ["Ayes, 60.", "Ayes, 37. Nays, 21.", "Ayes, 37. Ayes, 21.", "Ayes, 61. Ayes, 60. Nays, 1."]) {
    const read = (said) => seen(page("THE SECRETARY: Calendar Number 649, Senate Print 8272, by Senator Stec, an act to amend the Executive Law.", VOTE(said)));
    assert.deepEqual(read(count.toUpperCase()), read(count), count);
    assert.match(read(count)[0][2], /^passed, Ayes/);
  }
});

test("a later vote in the block is not the bill's: a nomination after it, or anything after an earlier vote is reconsidered", () => {
  // 2026-04-27, 3759: S2022 passed 59-0; a nomination, 38-21, came later that day.
  assert.deepEqual(seen(page("THE SECRETARY: Calendar Number 709, Senate Print 2022, by Senator Cooney, an act to amend the Social Services Law.", VOTE("Ayes, 59."),
    "Senator Gianaris. SENATOR GIANARIS: On the nomination. THE SECRETARY: In relation to the nomination, voting in the negative are Senators Ortt and Weik. Ayes, 38. Nays, 21. ACTING PRESIDENT BAILEY: The nominee is confirmed."))[0],
  ["S2022", "voted", "passed, Ayes 59"]);
  // 2025-05-21, 3801: S607's vote was reconsidered, and the bill restored to the calendar.
  assert.deepEqual(seen(page("THE SECRETARY: Calendar Number 899, Senate Print 607, by Senator Stavisky, an act to amend the Education Law. SENATOR GIANARIS: Move to reconsider the vote by which the bill was passed.",
    "THE SECRETARY: Ayes, 59. ACTING PRESIDENT BAILEY: The bill is restored to its place on the Third Reading Calendar. THE SECRETARY: On the resolution. Ayes, 47. Nays, 12."))[0],
  ["S607", "read", undefined]);
});

test("the Secretary's correction is the vote, before or after the outcome is announced", () => {
  const read = "THE SECRETARY: Calendar Number 93, Senate Print 819, by Senator Gonzalez, an act to amend the Labor Law.";
  // 2025-02-10, 598: announced 61-0, then 60-1, then 59-2.
  assert.deepEqual(seen(page(read, VOTE("Ayes, 61."), "THE SECRETARY: Oh, excuse me. In relation to Calendar 93, voting in the negative: Senator Walczyk. Ayes, 60. Nays, 1. ACTING PRESIDENT BAILEY: The bill is passed.",
    "THE SECRETARY: Sorry. Also Senator Rhoads. Ayes, 59. Nays, 2. ACTING PRESIDENT BAILEY: The bill remains passed.")), [["S819", "voted", "passed, Ayes 59, Nays 2"]]);
  // 2025-04-29, 2209: corrected in the same breath.
  assert.deepEqual(seen(page(read, VOTE("Ayes, 45. Nays, 16. Oh, excuse me. Also Senator Rhoads. Ayes, 44. Nays, 17."))), [["S819", "voted", "passed, Ayes 44, Nays 17"]]);
});

test("\"Ayes, 37. Ayes, 21.\" is given as printed, never as 21 to 0 (S3974A, 2026-04-22, 3669)", () => {
  const read = "THE SECRETARY: Calendar Number 290, Senate Print 3974A, by Senator Hinchey, an act to amend the Labor Law.";
  assert.deepEqual(seen(page(read, VOTE("In relation to Calendar 290, voting in the negative are Senators Borrello and Weik. Ayes, 37. Ayes, 21."))),
    [["S3974A", "voted", "passed, Ayes 37, Ayes 21 (as printed; the second is likely the nays)"]]);
});

test("a count corrected in the same breath to a full one keeps its nays: \"Ayes, 61. Ayes, 60. Nays, 1.\"", () => {
  const read = "THE SECRETARY: Calendar Number 290, Senate Print 3974A, by Senator Hinchey, an act to amend the Labor Law.";
  assert.deepEqual(seen(page(read, VOTE("Ayes, 61. Ayes, 60. Nays, 1."))), [["S3974A", "voted", "passed, Ayes 60, Nays 1"]]);
});
