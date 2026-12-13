/**
 * scripts/assembly/parse/members.js
 *
 * The current Assembly member list, https://nyassembly.gov/mem/ (one page, one
 * `section.mem-item` per seat). The section `id` is the zero-padded district, not a person id; the
 * slug (`/mem/Alex-Bores`) is a name label and changes when a name does. The first address is the
 * district office, the second Albany (LOB). The site gives no party.
 *
 * Contract: exactly `expectedCount` members (150 seats; pass a smaller number after a known
 * vacancy), each with a name and a district that matches its section id, no district twice.
 */

import { attr, contract, elements, firstText, mainContent, preText, text } from "../html.js";

const PAGE = "members";
export const ASSEMBLY_SEATS = 150;

/**
 * @param {string} html
 * @param {{ expectedCount?: number }} [options]
 * @returns {{ district: number, name: string, slug: string|null, url: string|null, email: string|null, offices: string[] }[]}
 */
export function parseMemberList(html, options = {}) {
  const expected = options.expectedCount ?? ASSEMBLY_SEATS;
  const main = mainContent(html, PAGE);
  const out = [];
  for (const sec of elements(main, "section", "mem-item")) {
    const id = attr(sec.open, "id");
    const nameEl = elements(sec.inner, "h3", "mem-name")[0];
    contract(nameEl, PAGE, `member section ${id} has no h3.mem-name`);
    const a = /<a\b[^>]*>/i.exec(nameEl.inner);
    const href = a ? attr(a[0], "href") : null;
    const districtText = /<span\b[^>]*>([\s\S]*?)<\/span>/i.exec(nameEl.inner);
    const d = districtText ? /District\s+(\d+)/i.exec(text(districtText[1])) : null;
    const name = text(nameEl.inner.replace(/<span\b[\s\S]*?<\/span>/gi, ""));
    contract(name && d, PAGE, `member section ${id} has no name or district`);
    const district = Number(d[1]);
    contract(id === null || Number(id) === district, PAGE, `member section id ${id} does not match "District ${district}"`);
    const email = firstText(sec.inner, "div", "mem-email") || null;
    const offices = elements(sec.inner, "div", "full-addr").map((e) => preText(e.inner).split("\n").map((l) => l.trim()).filter(Boolean).join(", "));
    out.push({
      district,
      name,
      slug: href ? href.replace(/^\/mem\//, "").replace(/\/$/, "") : null,
      url: href ? new URL(href, "https://nyassembly.gov/mem/").href : null,
      email,
      offices,
    });
  }
  contract(out.length === expected, PAGE, `expected ${expected} section.mem-item, found ${out.length}`);
  contract(new Set(out.map((m) => m.district)).size === out.length, PAGE, "a district appears twice");
  return out;
}
