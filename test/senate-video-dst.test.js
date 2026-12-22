// The YouTube candidate search covers exactly one New York day, also on the days the clocks
// change (#202, M3). Pinning tests DST_start and DST_end from the 2026-12-22 session review: on
// 2027-03-14 New York's midnight is 05:00 UTC (EST) and the next is 04:00 UTC (EDT), a 23-hour
// day; on 2027-11-07 midnight is 04:00 UTC and the next 05:00 UTC, a 25-hour day.
import { test } from "node:test";
import assert from "node:assert/strict";

const { searchUrl, nyMidnight } = await import("../dist/senateVideo.js");
const range = (d) => {
  const u = searchUrl(d, "fixture-channel");
  return [u.searchParams.get("publishedAfter"), u.searchParams.get("publishedBefore")];
};

test("DST_start: 2027-03-14 runs from 05:00 UTC to 04:00 UTC the next day (23 hours)", () => {
  assert.deepEqual(range("2027-03-14"), ["2027-03-14T05:00:00.000Z", "2027-03-15T04:00:00.000Z"]);
});

test("DST_end: 2027-11-07 runs from 04:00 UTC to 05:00 UTC the next day (25 hours)", () => {
  assert.deepEqual(range("2027-11-07"), ["2027-11-07T04:00:00.000Z", "2027-11-08T05:00:00.000Z"]);
});

test("ordinary days, the day before each change, and a year's end", () => {
  assert.deepEqual(range("2027-01-06"), ["2027-01-06T05:00:00.000Z", "2027-01-07T05:00:00.000Z"]);
  assert.deepEqual(range("2027-07-01"), ["2027-07-01T04:00:00.000Z", "2027-07-02T04:00:00.000Z"]);
  assert.deepEqual(range("2027-03-13"), ["2027-03-13T05:00:00.000Z", "2027-03-14T05:00:00.000Z"]);
  assert.deepEqual(range("2027-11-06"), ["2027-11-06T04:00:00.000Z", "2027-11-07T04:00:00.000Z"]);
  assert.deepEqual(range("2027-12-31"), ["2027-12-31T05:00:00.000Z", "2028-01-01T05:00:00.000Z"]);
  assert.equal(nyMidnight("2028-03-12").toISOString(), "2028-03-12T05:00:00.000Z");
});

test("the host's own time zone does not matter", () => {
  const was = process.env.TZ;
  try {
    for (const tz of ["UTC", "Asia/Tokyo", "America/Los_Angeles"]) {
      process.env.TZ = tz;
      assert.deepEqual(range("2027-03-14"), ["2027-03-14T05:00:00.000Z", "2027-03-15T04:00:00.000Z"], tz);
    }
  } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
});
