// scripts/lib/assembly-cross-check.js
//
// The weekly cross-check of recent bills against nyassembly.gov (#86): the comparisons and the
// report, with no I/O, so tests run them on saved pages.
//
// For each bill: the API's record (as the corpus holds it from the sync) against the bill's page
// on nyassembly.gov. Compared: sponsor, cosponsor count, same-as bills, the bill's own action
// count and its last action (date and text, without case: the site prints Assembly actions in
// lower case). Recorded, not compared: the Assembly's vote totals from the site, and the Senate's
// from the API (each chamber publishes only its own). Matching rules follow the design notes:
// zero-padded print numbers on the site, short names cut at 15 characters, site vote codes kept
// as printed.

import { basePrint, sitePrint } from "./assembly-store.js";

const itemsOf = (block) => (Array.isArray(block?.items) ? block.items : []);
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toUpperCase();

/** The active version's amendment record, or null. */
function activeAmendment(bill) {
  const items = bill?.amendments?.items;
  if (!items || typeof items !== "object") return null;
  return items[bill.activeVersion ?? ""] ?? null;
}

/** One comparison: { field, api, site, result: "match" | "mismatch" | "not-comparable", why? }. */
const cmp = (field, api, site, same) => {
  if (api === undefined || site === undefined) return { field, api: api ?? null, site: site ?? null, result: "not-comparable" };
  return { field, api, site, result: same ? "match" : "mismatch" };
};

/** The API's sponsor as the site would print it: a member's short name, "Rules (...)", or "Budget". */
function apiSponsor(bill) {
  const s = bill?.sponsor;
  if (!s) return undefined;
  if (s.budget) return "BUDGET";
  const name = s.member?.shortName ?? null;
  if (s.rules) return name ? `RULES (${name})` : "RULES";
  return name ?? undefined;
}

/**
 * Compare one bill. `bill` is the API record (null when the corpus has none), `page` a parsed
 * bill page (parseBillPage). A summary row from a list download lacks actions and amendments:
 * those fields are then not comparable, never a mismatch.
 */
export function compareBill(bill, page, printNo) {
  const own = sitePrint(printNo);
  const checks = [];
  const s = page?.summary;
  const amend = activeAmendment(bill);

  // Sponsor: the site cuts short names at 15 characters.
  const sp = apiSponsor(bill);
  const siteSp = s ? norm(s.sponsor) : undefined;
  checks.push(cmp("sponsor", sp, siteSp, sp !== undefined && siteSp !== undefined &&
    (siteSp === norm(sp) || siteSp === norm(sp).slice(0, 15) || (sp === "BUDGET" && /BUDGET/.test(siteSp)))));

  const co = amend && amend.coSponsors ? itemsOf(amend.coSponsors).length : undefined;
  checks.push(cmp("cosponsor count", co, s ? s.cosponsors.length : undefined, co === s?.cosponsors.length));

  const sameApi = amend && amend.sameAs ? itemsOf(amend.sameAs).map((x) => basePrint(x.basePrintNo ?? x.printNo)).filter(Boolean).sort() : undefined;
  const sameSite = s ? s.sameAs.map((x) => basePrint(x.printNo)).filter(Boolean).sort() : undefined;
  checks.push(cmp("same as", sameApi?.join(", "), sameSite?.join(", "), sameApi?.join() === sameSite?.join()));

  const apiActions = Array.isArray(bill?.actions?.items) ? bill.actions.items : undefined;
  const siteActions = page?.actions ? page.actions.filter((a) => a.printNo === own) : undefined;
  checks.push(cmp("action count", apiActions?.length, siteActions?.length, apiActions?.length === siteActions?.length));

  const la = apiActions?.at(-1);
  const ls = siteActions?.at(-1);
  const fmt = (a) => (a ? `${a.date} ${norm(a.text)}` : undefined);
  checks.push(cmp("last action", apiActions ? fmt(la) ?? "none" : undefined, siteActions ? fmt(ls) ?? "none" : undefined,
    (fmt(la) ?? "none") === (fmt(ls) ?? "none")));

  const assemblyVotes = [
    ...(page?.committeeVotes ?? []).map((v) => `${v.date} ${v.committee} ${v.ayes}/${v.nays}`),
    ...(page?.floorVotes ?? []).map((v) => `${v.date} floor ${v.yeas}/${v.nays}${erCount(v)}`),
  ];
  const senateVotes = itemsOf(bill?.votes).map((v) => {
    const groups = v?.memberVotes?.items ?? {};
    const n = (code) => groups[code]?.size ?? itemsOf(groups[code]).length;
    return `${v.voteDate} ${v.voteType === "COMMITTEE" ? v.committee?.name ?? "committee" : "floor"} ${n("AYE") + n("AYEWR")}/${n("NAY")}`;
  });

  return {
    printNo: basePrint(printNo),
    session: bill?.session ?? null,
    checks,
    mismatches: checks.filter((c) => c.result === "mismatch").length,
    assemblyVotes,
    senateVotes,
  };
}

function erCount(v) {
  const er = v.members.filter((m) => m.vote === "ER").length;
  return er ? `, ${er} ER` : "";
}

const cell = (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

/**
 * The dated markdown report. `meta`: { date (YYYY-MM-DD), generatedAt (ISO), corpus, window,
 * pagesRead, pagesReused, failures: [{ bill, why }] }.
 */
export function renderReport(rows, meta) {
  const mism = rows.filter((r) => r.mismatches > 0);
  const lines = [
    "---",
    `title: Assembly cross-check ${meta.date}`,
    `created: ${meta.date}`,
    "type: report",
    "tags: [cross-check, nyassembly]",
    "---",
    "",
    `# Assembly cross-check, ${meta.date}`,
    "",
    `Report generated: ${meta.generatedAt}. Data current as of: the corpus (${meta.corpus}) and nyassembly.gov pages read ${meta.date}.`,
    "",
    `Compared ${rows.length} recent bill${rows.length === 1 ? "" : "s"} with Assembly action (${meta.window}): the Senate's Open Legislation API record, as the corpus holds it, against the bill's page on nyassembly.gov. ` +
      `${meta.pagesRead} page${meta.pagesRead === 1 ? "" : "s"} read, ${meta.pagesReused} reused from this run's Assembly step.`,
    "",
    `**${mism.length} of ${rows.length} bill${rows.length === 1 ? "" : "s"} had a mismatch.**`,
    "",
    "Compared: sponsor, cosponsor count, same-as bills, the bill's own action count and last action (without case). " +
      "Recorded only: each chamber's vote totals (each publishes only its own; the site's ER code is not defined on the site and is not mapped).",
    "",
    "| Bill | Sponsor | Cosponsors | Same as | Actions | Last action | Assembly votes (site) | Senate votes (API) |",
    "|---|---|---|---|---|---|---|---|",
  ];
  const mark = (c) => (c.result === "match" ? "match" : c.result === "mismatch" ? "**MISMATCH**" : "n/a");
  for (const r of rows) {
    const by = Object.fromEntries(r.checks.map((c) => [c.field, c]));
    lines.push(`| ${r.printNo}-${r.session} | ${mark(by.sponsor)} | ${mark(by["cosponsor count"])} | ${mark(by["same as"])} | ${mark(by["action count"])} | ${mark(by["last action"])} | ${cell(r.assemblyVotes.join("; ") || "none")} | ${cell(r.senateVotes.join("; ") || "none")} |`);
  }
  if (mism.length) {
    lines.push("", "## Mismatches", "");
    for (const r of mism) {
      for (const c of r.checks.filter((x) => x.result === "mismatch")) {
        lines.push(`- ${r.printNo}-${r.session}, ${c.field}: API \`${cell(c.api)}\`, site \`${cell(c.site)}\``);
      }
    }
  }
  if (meta.failures?.length) {
    lines.push("", "## Not compared", "");
    for (const f of meta.failures) lines.push(`- ${f.bill}: ${cell(f.why)}`);
  }
  lines.push("", "Sources: New York State Senate, Open Legislation API (https://legislation.nysenate.gov/); New York State Assembly, nyassembly.gov bill pages. BetaNYC compared them; nothing here changes either record.", "");
  return lines.join("\n");
}
