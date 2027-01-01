// One session clock (#197, WS5): the TypeScript helper (src/sessionClock.ts), the scripts' copy
// (scripts/lib/session-clock.js) and the pipeline's Python helper
// (pipeline/common/session_clock.py) must give the same answers for every date in ONE shared
// fixture, test/fixtures/session-clock.json. Each is checked under a UTC host and a New York
// host, so the host's zone can never decide the session year.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "session-clock.json"), "utf8"));

// Run the fixture checks inside a child process so TZ really is the host zone the helper sees.
const CHECK = `
import { readFileSync } from "node:fs";
const [modPath, fixturePath] = process.argv.slice(-2);
const m = await import(modPath);
const f = JSON.parse(readFileSync(fixturePath, "utf8"));
const out = [];
const eq = (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) out.push(name + ": got " + JSON.stringify(got) + " want " + JSON.stringify(want)); };
for (const c of f.instants) {
  const t = new Date(c.instant);
  eq("nyDate " + c.instant, m.nyDate(t), c.ny_date);
  eq("nyCalendarYear " + c.instant, m.nyCalendarYear(t), c.calendar_year);
  eq("currentSessionYear " + c.instant, m.currentSessionYear(t), c.session_year);
}
for (const c of f.event_dates) {
  eq("sessionYearForDate " + c.event_date, m.sessionYearForDate(c.event_date), c.session_year);
  eq("calendarYearOf " + c.event_date, m.calendarYearOf(c.event_date), c.calendar_year);
  eq("termYear " + c.event_date, m.termYear(c.session_year, c.event_date), c.term_year);
}
for (const c of f.ids) {
  eq("sessionYearOf " + c.kind + c.calendar_year, m.sessionYearOf(c.calendar_year), c.session_year);
  eq("sameTerm " + c.kind + c.calendar_year + "/" + c.bill_session_year, m.sameTerm(c.calendar_year, c.bill_session_year), c.same_term);
}
for (const c of f.years_through) {
  eq("sessionYearsThrough " + c.start_year + " " + c.now, m.sessionYearsThrough(c.start_year, new Date(c.now)), c.session_years);
  eq("calendarYearsThrough " + c.start_year + " " + c.now, m.calendarYearsThrough(c.start_year, new Date(c.now)), c.calendar_years);
}
for (const c of f.first_session_days) eq("firstSessionDay " + c.calendar_year, m.firstSessionDay(c.calendar_year), c.first_session_day);
for (const c of f.session_phases) eq("sessionPhase " + c.instant, m.sessionPhase(new Date(c.instant)), c.expect);
for (const c of f.session_phase_dates) eq("sessionPhaseForDate " + c.event_date, m.sessionPhaseForDate(c.event_date), c.expect);
for (const c of f.data_keys) eq("dataKey " + c.about, m.dataKey(c.input), c.expect);
for (const c of f.invalid_data_keys) {
  try { m.dataKey(c.input); out.push("dataKey accepted: " + c.about); } catch (e) { if (!(e instanceof RangeError)) out.push("dataKey threw " + e.name + ": " + c.about); }
}
process.stdout.write(JSON.stringify(out));
`;

function runChecks(modPath, tz) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", CHECK, pathToFileURL(modPath).href, join(ROOT, "test", "fixtures", "session-clock.json")], {
    env: { PATH: process.env.PATH, TZ: tz },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

for (const [label, rel] of [["TypeScript (dist/sessionClock.js)", "dist/sessionClock.js"], ["scripts/lib/session-clock.js", "scripts/lib/session-clock.js"]]) {
  for (const tz of ["UTC", "America/New_York", "Pacific/Kiritimati"]) {
    test(`${label} matches every case in the shared fixture on a ${tz} host`, () => {
      assert.deepEqual(runChecks(join(ROOT, rel), tz), []);
    });
  }
}

test("scripts/lib/session-clock.js is generated from src/sessionClock.ts and is current", () => {
  const r = spawnSync(process.execPath, [join(ROOT, "scripts", "gen-session-clock-js.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("the shared fixture holds the plan's four New York controls", () => {
  const byDate = Object.fromEntries(FIXTURE.event_dates.map((c) => [c.event_date, c.session_year]));
  assert.equal(byDate["2026-12-31"], 2025);
  assert.equal(byDate["2027-01-01"], 2027);
  assert.equal(byDate["2027-01-06"], 2027);
  assert.equal(byDate["2028-12-31"], 2027);
});

const python = spawnSync("python3", ["--version"], { encoding: "utf8" });
test("the pipeline's Python helper passes the same fixture (python3 -m unittest)", { skip: python.status === 0 ? false : "python3 not on PATH" }, () => {
  for (const tz of ["UTC", "America/New_York"]) {
    const r = spawnSync("python3", ["-B", "-m", "unittest", "-q", "pipeline.common.test_session_clock"], {
      cwd: ROOT,
      env: { PATH: process.env.PATH, TZ: tz },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, `TZ=${tz}\n${r.stdout}\n${r.stderr}`);
  }
});
