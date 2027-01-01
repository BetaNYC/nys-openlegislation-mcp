// Tool annotations (#31) and the tool-list size budget (#39).

import { test } from "node:test";
import assert from "node:assert/strict";
import { TOOLS, SERVER_INSTRUCTIONS, LOCAL_ONLY_TOOLS } from "../dist/tools.js";
import { assertEveryToolAnnotated, toolListSize } from "../dist/betanyc-tools.js";

const SHARED = new Set(["whats_changed", "about_betanyc", "about_data"]);

test("every tool is annotated: read-only, with openWorldHint and a title", () => {
  assertEveryToolAnnotated(TOOLS);
  for (const t of TOOLS) {
    assert.equal(t.annotations.readOnlyHint, true, t.name);
    assert.ok(t.annotations.title, `${t.name} has no title`);
    // The Open Legislation tools may call the live API; the shared tools read this repo's files,
    // and find_district and get_bill_lobbying read only the local copy (#102, #101).
    assert.equal(t.annotations.openWorldHint, !SHARED.has(t.name) && !LOCAL_ONLY_TOOLS.has(t.name), t.name);
  }
});

// Every tool definition is sent to the model on every turn, so its size is a cost. Measure:
// tools/list JSON plus the server instructions (shared module toolListSize, the nyc-311-mcp
// measure). Text several tools share belongs once in the instructions, not in each description.
// Raise the budget only on purpose, with a dated line here saying why.
// 2026-11-18: measured 28,077 characters (27 tools, annotations added); budget set just above.
// 2026-11-18: 28,121 after the shared conventions moved into the instructions (#42); budget unchanged.
// 2026-11-18: 28,362 after the session-year hint went back on its 11 parameters (review of #46; some
// AI apps ignore server instructions) and shared module 1.5.1; budget unchanged.
// 2026-12-09: 28,499 after the coverage notes of #60 (Senate-only agendas and floor transcripts,
// missing Assembly hearings, list_members summaries), 1 character under the budget, so the next
// description fix would have had to cut another. Raised by 1,000 (about 3.5%) on the operator's
// decision (#57), to leave room for one or two such fixes; it is still a ceiling, not a target.
// 2026-12-13: +700 for find_district (#102), epic #79: the new tool's own definition measures 693
// characters (29,442 without it, 30,135 with it), rounded up to the next 100.
// 2026-12-13: +1,000 for get_bill_lobbying (#101), epic #79: its definition is 907 characters
// (rounded up to the next 100).
// 2026-12-13: +700 for find_bill_discussion (#103), epic #79: its definition is 647 characters,
// rounded up to the next 100. The chamber parameter on list_floor_transcripts and
// get_floor_transcript (#97) and the assembly-transcripts topic were paid for by shorter wording.
// 2026-12-13: +800 for get_legislature_schedule (#99, #100), epic #79: its definition is 722
// characters, rounded up to the next 100. The Assembly wording on list_committees, get_committee
// and get_committee_meetings (#98, #99) fit the old budget.
// Merged: 29,500 + 700 + 1,000 + 700 + 800.
// 2026-12-13: +700 for find_bill_video and +700 for find_video_by_date (#123, epic #134): their
// definitions are 653 and 656 characters, each rounded up to the next 100. The pointer added to
// find_bill_discussion's description fit inside the rounding.
// 2026-12-13: +1,000 for get_member_bills (#124, epic #134): its definition is 968 characters,
// rounded up to the next 100.
// 2026-12-13: +700 for get_member_profile (#125, epic #134): its definition is 657 characters,
// rounded up to the next 100.
// 2026-12-13: +1,100 for search_remarks (#126, epic #134): its definition is 1,024 characters,
// rounded up to the next 100.
// 2026-12-23: +400 for get_agenda's committee and offset and get_calendar's section and offset
// (bench loop 1): 363 characters, rounded up to the next 100.
// Shared module 1.7.0 says how to get the short and the full answers (about 250 characters).
// 2026-12-31: +600 for list_bills' committee and chamber and get_member_bills' voter role and vote (#131, #127):
// 539 characters over, rounded up to the next 100. Two new tools would have cost about 1,500.
// 2027-01-01: +200 for the State Constitution's law_id on get_law_tree, get_law_section and search (#299):
// 134 characters over, rounded up to the next 100.
// 2027-01-01: +3,100 for find_executive_orders, search_state_news and get_state_holidays (#301): 3,057 characters over,
// rounded up to the next 100. Both houses' and the Governor's news share one tool.
const BUDGET_CHARS = 41_600;

test("tool definitions plus server instructions stay within the size budget", () => {
  const size = toolListSize(TOOLS, SERVER_INSTRUCTIONS);
  assert.ok(size <= BUDGET_CHARS, `tools/list JSON + instructions is ${size} characters, over the ${BUDGET_CHARS} budget`);
});

// Text several tools share is said once, in the server instructions (#42).
test("shared guidance lives once in the server instructions, not in each tool", async () => {
  const { BETANYC_INSTRUCTIONS } = await import("../dist/betanyc-tools.js");
  assert.ok(SERVER_INSTRUCTIONS.endsWith(BETANYC_INSTRUCTIONS), "the shared about_data paragraph is kept");
  for (const said of ["ElasticSearch syntax", "odd year a two-year session starts", "the number of results to skip", "Every data answer ends with its source"]) {
    assert.ok(SERVER_INSTRUCTIONS.includes(said), `instructions say: ${said}`);
  }
  const everyText = (t) => [t.description, ...Object.values(t.inputSchema.properties ?? {}).map((p) => p.description ?? "")].join(" ");
  for (const t of TOOLS) {
    // The phrases moved out of the descriptions must not creep back in.
    assert.doesNotMatch(everyText(t), /boolean operators|odd-numbered|Pagination offset/, t.name);
  }
  const seen = new Map();
  for (const t of TOOLS) {
    for (const s of t.description.split(/(?<=\.)\s+/).filter((x) => x.length >= 30)) {
      assert.ok(!seen.has(s), `"${s}" is in both ${seen.get(s)} and ${t.name}: say it once in the instructions`);
      seen.set(s, t.name);
    }
  }
});

// Some AI apps ignore server instructions, so each session_year parameter carries the hint too.
test("every session_year parameter says it is an odd year, e.g. 2025", () => {
  const params = TOOLS.flatMap((t) => (t.inputSchema.properties?.session_year ? [[t.name, t.inputSchema.properties.session_year]] : []));
  assert.ok(params.length >= 10, `found ${params.length}`);
  for (const [name, p] of params) assert.match(p.description, /\(odd year, e\.g\. 2025[;)]/, name);
});
