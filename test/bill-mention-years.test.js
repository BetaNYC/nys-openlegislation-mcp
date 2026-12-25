/**
 * Which year beside a bill's number dates the bill (#208). Both sides of every rule: sentences
 * about another session's bill, which must never confirm, and ordinary mentions of this session's
 * bill with a year near them, which must. The session here is 2027; the bill is S1234.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { attachedYearsAfter, attachedYearsBefore, confirmedAt, explicitYearAfter, mentionsLoosely, passagesIn, segmentMention, yearsNear } = await import("../dist/billDiscussion.js");
const { normalizeBillNumbers: ts } = await import("../dist/machineTranscripts.js");
const { normalizeBillNumbers: js } = await import("../scripts/lib/machine-transcripts.js");

const status = (t) => segmentMention("", t, "", "S", "1234", 2027);
const confirms = (list) => { for (const t of list) { assert.equal(status(t), "confirmed", t); assert.equal(passagesIn(t, "S", "1234", { session: 2027 }).length, 1, t); } };
/** Never confirmed, and still listed as possible. */
const possible = (list) => { for (const t of list) { assert.equal(status(t), "possible", t); assert.deepEqual(passagesIn(t, "S", "1234", { session: 2027 }), [], t); assert.ok(mentionsLoosely(t, "S", "1234"), t); } };

test("a clause about another law, or a date the bill sets, does not date the bill", () => {
  confirms([
    "Senate Bill 1234, which amends the tax credit enacted in 2019, is before us.",
    "Senate Bill 1234, which would extend the program adopted in 2019, is before us.",
    "Senate Bill 1234 that repeals the law passed in 2019 is before us.",
    "SENATE BILL 1234, WHICH AMENDS THE TAX CREDIT ENACTED IN 2019, IS BEFORE US.",
    "Senate Bill 1234, which I support, amends a law enacted in 2019.",
    "Senate Bill 1234, which I support, would amend the law enacted in 2019.",
    "Senate Bill 1234, the bill that amends the credit enacted in 2019, is before us.",
    "Senate Print 1234, introduced by Senator Lee, takes effect in 2029.",
    "Senate Print 1234, introduced by Senator Lee takes effect in 2024.",
    "Senate Print 1234, introduced by Senator Lee, amends the law of 2019.",
    "Senate Print 1234, sponsored by Senator Lee, an act to amend a chapter of the laws of 2019.",
    "Senate Print 1234, reported from the committee after the fire in 2019.",
  ]);
  possible([
    "Senate Bill 1234, which we passed in June 2025, was signed.",
    "Senate Bill 1234, which this house passed in 2025, was signed.",
    "Senate Bill 1234, which Senator Smith carried in 2023, is gone.",
    "Senate Bill 1234, which Ramos sponsored in 2023, is gone.",
    "Senate Bill 1234, which my colleague from Queens passed in 2023, is gone.",
    "Senate Bill 1234, which had been introduced by Senator Lee in 2023, is gone.",
    "Senate Bill 1234, which was signed into law on June 3, 2025, did this.",
    "Senate Bill 1234 was vetoed by the governor in 2025.",
    "Senate Bill 1234, the bill I sponsored in 2023.",
    "Senate Bill 1234, the bill that we passed in 2023, is gone.",
    "Senate Bill 1234, a bill Senator Smith carried in 2023, is gone.",
    "Senate Bill 1234, the same bill passed in 2025.",
    "Senate Bill 1234, which, when the Assembly passed it in 2023, was new.",
    "Senate Bill 1234, which we passed, I believe, in 2025.",
    "Senate Bill 1234, introduced in 2025 by Senator Lee.",
    "Senate Bill 1234-A of 2025 was signed.",
    "We passed Senate Bill 1234 back in 2025.",
    "SENATE BILL 1234, WHICH RAMOS SPONSORED IN 2023, IS GONE.",
    "We passed Senate Bill 1234 in 2025, the year before.",
    "We passed Senate Bill 1234 in 2025, our last budget year.",
    "It is Senate Bill 1234 in 2025, I believe.",
    "Senate Bill 1234, signed 2025.",
    "Senate Bill 1234 (passed in 2025) was good.",
    "Senate Bill 1234, as it passed in 2025, was weaker.",
    "Senate Bill 1234 became law in 2025.",
    "Senate Bill 1234 died in committee in 2025.",
  ]);
});

test("a time said with a past act on another bill, before 'and today', does not date this one", () => {
  confirms([
    "In 2025 we passed a similar bill, and today Senate Print 1234 improves on it.",
    "In 2025 we passed a similar bill, and Senate Print 1234 improves on it.",
    "In 2025 we passed a similar bill, but now we take up Senate Print 1234.",
    "In 2019 the Legislature enacted the law that Senate Print 1234 amends.",
    "In 2019 my son died, and that is why I introduced Senate Print 1234.",
    "In 2019 we adopted a program similar to Senate Print 1234.",
    "In 2025 this house voted for a pilot, so Senate Print 1234 makes it permanent.",
  ]);
  possible([
    "Back in 2025 Senator Smith carried Senate Bill 1234 too.",
    "In 2025 we passed Senate Bill 77 and Senate Bill 1234.",
    "In 2025 we passed the budget, Senate Bill 77, and Senate Bill 1234 with it.",
    "In June 2025 the governor vetoed Senate Bill 1234.",
    "In 2025 we voted on Senate Bill 1234.",
    "In the 2025-26 session we had Senate Bill 1234.",
  ]);
});

test("a time said first dates the bill when what the bill did is in the past", () => {
  possible([
    "In the 2025 session, Senate Print 1234 was our bill.",
    "Back in 2023, Senator Smith's S1234 passed this house.",
    "Back in 2023, Mr. Smith's S1234 passed this house.",
    "In 2025 Senate Bill 1234 passed.",
    "It was in 2025 that Senate Bill 1234 passed.",
    "In 2025, Senate Bill 1234-A was vetoed.",
    "In 2025, Senate Bill 1234, by Senator Smith, was vetoed.",
    "In 2025, when I was chair, Senate Bill 1234 died in committee.",
    "On June 3, 2025, Senate Bill 1234 passed this house.",
    "During the 2025-26 session Senate Bill 1234 never came to the floor.",
    "In 2025 a new governor came in and Senate Bill 1234 was vetoed.",
  ]);
  confirms([
    "In 2029, Senate Print 1234 takes effect.",
    "In 2019, the rent laws were changed, and today Senate Print 1234 was read.",
    "The budget in 2025 was late, and Senate Print 1234 was read by the Secretary.",
    "In the 2027 session, Senate Print 1234 was our bill.",
    "In 2028, Senate Print 1234 passed this house.",
    "Since 2019 we have waited, and Senate Print 1234 was read.",
    "We lost the vote in 2025. Senate Print 1234 was read.",
    "In 2025 we passed Plan B. S1234 is next.",
  ]);
});

test("a fiscal year or a date before the mention is not the bill's year", () => {
  confirms([
    "For fiscal year 2029 Senate Print 1234 appropriates ten dollars.",
    "For fiscal year 2025 Senate Print 1234 appropriates ten dollars.",
    "For fiscal 2025 Senate Print 1234 appropriates ten dollars.",
    "For FY 2025 Senate Print 1234 appropriates ten dollars.",
    "For the school year 2025-26 Senate Print 1234 sets aid.",
    "an act to amend chapter 260 of the laws of 1969 Senate Print 1234 by Senator Lee",
    "announce the results, calendar for 2018 Senate Print 1234 by Senator Lee",
    "Effective January 1, 2026 Senate Print 1234 sets aid.",
  ]);
  possible(["We passed the 2025 Senate Bill 1234.", "The 2025-26 session's Senate Bill 1234 was signed.", "2025's Senate Bill 1234 was signed.", "the text of the 2025 Senate Bill 1234"]);
});

test("the next segment's own sentence does not date a bill that closes this one", () => {
  const at = (prev, cur, next) => segmentMention(prev, cur, next, "S", "1234", 2027);
  for (const next of ["In 2029 it takes effect.", "In 2025 we had no such law.", "In 2019, the state set up this fund.", "in 2024 the program will end"]) {
    assert.equal(at("", "We take up Senate Print 1234", next), "confirmed", next);
  }
  assert.equal(at("", "We just passed Senate Print 1234", "In 2019 the state set up this fund."), "confirmed");
  for (const next of ["of 2025 was signed.", "from the 2025 session.", "in 2025 was vetoed.", "in 2025.", "In 2025 we passed it.", "which we passed in 2025."]) {
    assert.equal(at("", "We recall Senate Print 1234", next), "possible", next);
  }
  assert.equal(at("", "In the 2025 session, Senate Print 1234", "was our bill."), "possible", "the verb is in the next segment");
  assert.equal(at("", "In 2025 we passed a similar bill, and Senate Print 1234", "improves on it."), "confirmed");
  assert.equal(at("In the 2025 session,", "Senate Print 1234 was our bill.", ""), "possible", "the time is in the segment before");
  assert.equal(at("In 2025 we lost.", "Senate Print 1234 was read.", ""), "confirmed");
  assert.equal(confirmedAt("", "Senate Bill 1234 of 2025, now Senate Bill 1234", "is here", "S", "1234", 2027), 30, "the second mention confirms");
});

test("the exported year rules", () => {
  assert.equal(explicitYearAfter(" in 2025 was vetoed"), 2025);
  assert.equal(explicitYearAfter(" In 2029 it takes effect"), null);
  assert.equal(explicitYearAfter(" of 2029 it takes effect"), 2029, "a citation stays a citation");
  assert.deepEqual(attachedYearsAfter(", which we passed in June 2025"), [2025]);
  assert.deepEqual(attachedYearsAfter(", which amends the credit enacted in 2019"), []);
  assert.deepEqual(attachedYearsBefore("the 2025 "), [2025]);
  assert.deepEqual(attachedYearsBefore("fiscal year 2025 "), []);
  const t = "In 2025, Senate Bill 1234 passed";
  assert.deepEqual(yearsNear(t, 9, 25), [2025]);
});

test("a citation of a later session never confirms; with no session, no year confirms", () => {
  possible(["Senate Bill 1234 of 2029 will follow.", "S1234-2029 will follow."]);
  for (const t of ["In 2025, Senate Bill 1234 passed.", "Senate Bill 1234 in 2025.", "Senate Bill 1234 of 2027."]) assert.deepEqual(passagesIn(t, "S", "1234"), [], t);
});

test("thousands commas: a list of bills is joined one by one, and a count is never made a year", () => {
  for (const f of [ts, js]) {
    assert.equal(f("bills 1,234,5,678"), "bills 1234,5678");
    assert.equal(f("bills 1,234,10,571 and 5"), "bills 1234,10571 and 5");
    assert.equal(f("bills 1,234, 5,678"), "bills 1234, 5678");
    assert.equal(f("in 2,027, 3,000 people"), "in 2,027, 3000 people");
    assert.equal(f("S1234 of 2,025 people"), "S1234 of 2,025 people");
    assert.equal(f("Senate Print 2,027 and S2,025"), "Senate Print 2027 and S2025", "a bill number that looks like a year");
    for (const same of ["1,234,567 dollars", "1,234,567,890", "12,345,678"]) assert.equal(f(same), same);
  }
  assert.equal(segmentMention("", ts("Senate Print 1234 in 2,025 homes"), "", "S", "1234", 2027), "confirmed");
});

test("a 1 MB transcript stays fast, whatever fills it", () => {
  const fill = (s) => s.repeat(Math.ceil(1_000_000 / s.length));
  for (const s of ["In 2025 we passed Senate Bill 1234, which we and ", "in 2025 in 2025 ", "Senate Print 1234 ", "which passed passed ", "1,234,5,678,", "a", ", ", "Senate "]) {
    const t = fill(s);
    const start = process.hrtime.bigint();
    passagesIn(t, "S", "1234", { session: 2027 });
    segmentMention(t, t, t, "S", "1234", 2027);
    ts(t);
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    assert.ok(ms < 5000, `${JSON.stringify(s)}: ${Math.round(ms)} ms`);
  }
});
