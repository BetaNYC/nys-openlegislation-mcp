/**
 * scripts/assembly/parse/leadership.js
 *
 * Assembly leadership, https://nyassembly.gov/mem/leadership/ — an "Assembly Majority Leadership"
 * and an "Assembly Minority Leadership" heading (`h3.pagesub`), each followed by cards
 * (`li.mem-leader`) with a title (`h3.leader-title`, e.g. "Speaker", "Chair, Ways and Means
 * Committee") and `a.mem-name`.
 *
 * A card with a title and no member is a vacant post (2026-12-12: "Chair, Majority Steering" and two
 * minority posts): `name: null, vacant: true`.
 *
 * Contract: both headings present, each with at least one card, every card with a title, and a
 * named "Speaker" card in the majority group.
 */

import { attr, contract, elements, firstText, mainContent, text } from "../html.js";

const PAGE = "leadership";
const GROUPS = { "Assembly Majority Leadership": "majority", "Assembly Minority Leadership": "minority" };

/**
 * @param {string} html
 * @returns {{ group: "majority"|"minority", title: string, name: string|null, vacant: boolean, slug: string|null, email: string|null }[]}
 */
export function parseLeadership(html) {
  const main = mainContent(html, PAGE);
  const heads = [...main.matchAll(/<h3\b[^>]*class=["'][^"']*\bpagesub\b[^"']*["'][^>]*>([\s\S]*?)<\/h3>/gi)];
  const out = [];
  const seen = new Set();
  heads.forEach((h, i) => {
    const group = GROUPS[text(h[1])];
    if (!group) return;
    seen.add(group);
    const body = main.slice(h.index + h[0].length, i + 1 < heads.length ? heads[i + 1].index : main.length);
    const cards = elements(body, "li", "mem-leader");
    contract(cards.length > 0, PAGE, `no leaders under "${text(h[1])}"`);
    for (const li of cards) {
      const title = firstText(li.inner, "h3", "leader-title");
      const a = elements(li.inner, "a", "mem-name")[0];
      const name = a ? text(a.inner) : "";
      contract(title, PAGE, `a ${group} leadership card has no title`);
      const href = a ? attr(a.open, "href") : null;
      out.push({
        group,
        title,
        name: name || null,
        vacant: !name,
        slug: href && /^\/mem\//.test(href) ? href.replace(/^\/mem\//, "").replace(/\/$/, "") : null,
        email: firstText(li.inner, "div", "mem-email") || null,
      });
    }
  });
  for (const [label, g] of Object.entries(GROUPS)) contract(seen.has(g), PAGE, `no "${label}" heading`);
  contract(out.some((l) => l.group === "majority" && l.title === "Speaker" && l.name), PAGE, 'no "Speaker" card');
  return out;
}
