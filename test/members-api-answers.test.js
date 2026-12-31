// Members, live (no local copy): list rows read as of the session asked, with incumbent; a seat
// lookup from the full list; search_members' forward hint (#82). Recorded answers only
// (test/fixtures/live/, recorded 2026-12-13); the clock is fixed.

import { test, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveFixtures } from "./helpers/fixtures.js";

process.env.NYS_CORPUS_DB = join(tmpdir(), "nys-members-api-no-such-corpus.db");
const { callTool } = await import("../dist/handlers.js");
const { timing } = await import("../dist/http.js");
timing.minGapMs = 0;
const KEY = "test-key";
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const payload = (r) => JSON.parse(r.content[0].text);
const DEC_2026 = new Date("2026-12-13T12:00:00-05:00");
afterEach(() => { mock.timers.reset(); mock.restoreAll(); });

test("live list_members asks for full records and returns summary rows with incumbent", async () => {
  mock.timers.enable({ apis: ["Date"], now: DEC_2026 });
  const urls = serveFixtures(() => "members-2025-assembly-full-all");
  const p = payload(await callTool(KEY, "list_members", { chamber: "assembly", session_year: 2025, limit: 200 }));
  assert.equal(urls[0].searchParams.get("full"), "true");
  assert.equal(p.total, 153);
  const mamdani = p.items.find((i) => i.shortName === "MAMDANI");
  assert.deepEqual(mamdani, { memberId: 1469, shortName: "MAMDANI", fullName: "Zohran Mamdani", chamber: "ASSEMBLY",
    sessionYear: 2025, districtCode: 36, incumbent: false, sessionYearsServed: [2021, 2023, 2025] });
  assert.match(p.betanyc.note, /no longer serves/);
});

test("live list_members for a past session reads each row as of that session (Pretlow 2009: AD-87)", async () => {
  mock.timers.enable({ apis: ["Date"], now: DEC_2026 });
  // The recorded 2025 list stands in for the 2009 one: the API gives the same latest records.
  serveFixtures(() => "members-2025-assembly-full-all");
  const p = payload(await callTool(KEY, "list_members", { chamber: "assembly", session_year: 2009, limit: 200 }));
  // 153 summaries are over the answer budget (#76), so the page is cut; a seat lookup finds Pretlow.
  assert.ok(p.items.length > 0 && p.items.length < 153);
  const seat = payload(await callTool(KEY, "list_members", { chamber: "assembly", session_year: 2009, district: 87 }));
  const pretlow = seat.items.find((i) => i.memberId === 539);
  assert.equal(pretlow.sessionYear, 2009);
  assert.equal(pretlow.districtCode, 87);
  assert.equal("incumbent" in pretlow, false);
});

test("live seat lookup: AD-36 in 2025 is Mamdani then Moreno, with the mid-session note", async () => {
  mock.timers.enable({ apis: ["Date"], now: DEC_2026 });
  const urls = serveFixtures(() => "members-2025-assembly-full-all");
  const p = payload(await callTool(KEY, "list_members", { chamber: "assembly", session_year: 2025, district: 36 }));
  assert.equal(urls.length, 1);
  assert.deepEqual(p.items.map((i) => [i.shortName, i.incumbent]), [["MAMDANI", false], ["MORENO", true]]);
  assert.match(p.betanyc.note, /2 members held AD-36 .* nyassembly\.gov, not in the API/);
});

test("live search_members with no match this session points forward when a later session has the name", async () => {
  mock.timers.enable({ apis: ["Date"], now: DEC_2026 });
  const urls = serveFixtures((u) => u.pathname === "/api/3/members/2025/search" ? "members-search-2025-jereis" : "members-search-jereis-all");
  const r = await callTool(KEY, "search_members", { term: "Jereis" });
  assert.deepEqual(urls.map((u) => u.pathname), ["/api/3/members/2025/search", "/api/3/members/search"]);
  assert.match(text(r), /The name is in session 2027: ask with session_year 2027\./);
  assert.doesNotMatch(text(r), /such as 2023/);
});

test("a summary record from another session (a copy made before 4.0.0) says which session it is from", async () => {
  const { forSession, memberSummary } = await import("../dist/members.js");
  const old = { memberId: 539, shortName: "PRETLOW", sessionYear: 2025, districtCode: 89 };
  const r = forSession(old, 2009, 2025);
  assert.equal(r.districtCode, 89, "the value is not changed: there is no 2009 entry to read");
  assert.match(r.betanyc.note, /This is the member's session 2025 record, not session 2009's, and its district is that session's\. Ask with session_year 2025/);
  assert.match(memberSummary(old, 2009, 2025).betanyc.note, /session 2025 record/);
  // A record for the session asked gets no note.
  assert.equal(forSession({ ...old, incumbent: true }, 2025, 2025).betanyc, undefined);
});
