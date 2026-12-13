#!/usr/bin/env node
/**
 * scripts/assembly/canary.js
 *
 * A manual check a person runs before a release: read three live nyassembly.gov pages through the
 * shared fetcher (paced, under the cross-process lock, robots.txt obeyed) and compare what the
 * parsers make of them with what they make of the saved fixtures in test/fixtures/nyassembly/.
 * Never run in tests or CI. Four requests in all (robots.txt plus three pages), about 16 seconds.
 *
 *   node scripts/assembly/canary.js
 *
 * Exit codes: 0 every page parsed and matched its fixture; 2 every page parsed but some data
 * differs (read the list: a new member or chair is normal, a changed old vote is not);
 * 1 a page failed its contract or could not be read (the parsers need work before the next build).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssemblyFetcher } from "./fetch.js";
import { billPageUrl, parseBillPage, parseCommitteeIndex, parseMemberList } from "./parse/index.js";
import { isMain } from "../lib/is-main.js";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "test", "fixtures", "nyassembly");

/** The three pages, each with how to reduce a parse to comparable lines. */
export const CANARY_PAGES = [
  {
    name: "members",
    url: "https://nyassembly.gov/mem/",
    fixture: "mem.html",
    lines: (html) => parseMemberList(html).map((m) => `AD-${m.district} ${m.name}`),
  },
  {
    name: "committees",
    url: "https://nyassembly.gov/comm/",
    fixture: "comm.html",
    lines: (html) => parseCommitteeIndex(html).map((c) => `${c.group} | ${c.id} ${c.name} | ${c.chairs.map((x) => `${x.role}: ${x.name}`).join("; ")}`),
  },
  {
    name: "bill S06953-2025 (Assembly floor vote 06/12/2025)",
    url: billPageUrl("S06953", 2025, ["summary", "actions", "committeeVotes", "floorVotes"]),
    fixture: "bill_S06953.html",
    lines: (html) => {
      const b = parseBillPage(html, { expect: ["summary", "actions", "floorVotes"] });
      return [
        `billNo ${b.summary.billNo}`,
        ...b.actions.map((a) => `action ${a.printNo} ${a.date} ${a.text}`),
        ...b.floorVotes.flatMap((v) => [`floor ${v.date} ${v.yeas}/${v.nays}`, ...v.members.map((m) => `  ${m.name}: ${m.vote}${m.remote ? " (remote)" : ""}`)]),
        ...b.committeeVotes.map((v) => `committee ${v.committee} ${v.date} ${v.ayes}/${v.nays}`),
      ];
    },
  },
];

/** Lines only in `a`, and only in `b`. */
export function diffLines(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  return { removed: a.filter((x) => !sb.has(x)), added: b.filter((x) => !sa.has(x)) };
}

/**
 * Run the canary with a given fetcher (so a caller can share one fetcher and its robots.txt reads).
 * @returns {Promise<{ code: 0|1|2, report: string[] }>}
 */
export async function runCanary({ fetcher = createAssemblyFetcher(), pages = CANARY_PAGES } = {}) {
  const report = [];
  let code = 0;
  for (const p of pages) {
    let want;
    let got;
    try {
      want = p.lines(readFileSync(join(fixtures, p.fixture), "utf8"));
    } catch (e) {
      report.push(`FAIL ${p.name}: the saved fixture no longer parses: ${e.message}`);
      code = 1;
      continue;
    }
    try {
      const res = await fetcher.get(p.url);
      got = p.lines(res.body);
    } catch (e) {
      report.push(`FAIL ${p.name}: ${e.name}: ${e.message}`);
      code = 1;
      if (e.name === "AssemblyStopError") break;
      continue;
    }
    const d = diffLines(want, got);
    if (!d.removed.length && !d.added.length) {
      report.push(`ok   ${p.name}: ${got.length} lines match the fixture`);
      continue;
    }
    if (code === 0) code = 2;
    report.push(`DIFF ${p.name}: ${d.removed.length} line(s) only in the fixture, ${d.added.length} only live`);
    for (const l of d.removed.slice(0, 20)) report.push(`  - ${l}`);
    for (const l of d.added.slice(0, 20)) report.push(`  + ${l}`);
  }
  return { code, report };
}

if (isMain(import.meta.url)) {
  const { code, report } = await runCanary();
  for (const l of report) console.log(l);
  process.exit(code);
}
