/**
 * scripts/assembly/parse/committees.js
 *
 * Assembly committees on nyassembly.gov:
 *  - parseCommitteeIndex: https://nyassembly.gov/comm/ — four <h2> groups (Standing Committees,
 *    Subcommittees, Legislative Commissions, Task Forces and Other Entities); each entry is
 *    `li.comm-item > div.comm-title > a[href="?id=N"]`, with `div.comm-chair` (role and member link)
 *    when the site lists a chair. Most subcommittees list none.
 *  - parseCommitteeRoster: https://nyassembly.gov/comm/?id=N&sec=membership — a Chair section and
 *    a Members section, each `li.mem-item` with `a.mem-name` (name, "District N"). No vice chair,
 *    ranking member or party exists on the site.
 *  - parseCommitteeHearings: https://nyassembly.gov/comm/?id=N&sec=hearings — past and upcoming
 *    hearings of one committee (`section.hrg-info`). Video links point to Granicus: links only,
 *    never fetched.
 *
 * Our own committee key is `asm-comm-<id>` (the API has no Assembly committees).
 */

import { attr, contract, elements, firstText, links, longDateToIso, mainContent, text } from "../html.js";

export const STANDING_COMMITTEES = 39;
export const COMMITTEE_GROUPS = ["Standing Committees", "Subcommittees", "Legislative Commissions", "Task Forces and Other Entities"];

const memberLink = (href) => (href && /^\/mem\//.test(href) ? href.replace(/^\/mem\//, "").replace(/\/$/, "") : null);

/**
 * @param {string} html
 * @param {{ expectedStanding?: number }} [options]
 * @returns {{ group: string, id: number, key: string, name: string, chairs: { role: string, name: string, slug: string|null }[] }[]}
 */
export function parseCommitteeIndex(html, options = {}) {
  const PAGE = "committee index";
  const expectedStanding = options.expectedStanding ?? STANDING_COMMITTEES;
  const main = mainContent(html, PAGE);
  const heads = [...main.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi)];
  const out = [];
  const seenGroups = [];
  heads.forEach((h, i) => {
    const group = text(h[1]);
    if (!COMMITTEE_GROUPS.includes(group)) return;
    seenGroups.push(group);
    const body = main.slice(h.index + h[0].length, i + 1 < heads.length ? heads[i + 1].index : main.length);
    for (const li of elements(body, "li", "comm-item")) {
      const title = elements(li.inner, "div", "comm-title")[0];
      contract(title, PAGE, `an entry under "${group}" has no div.comm-title`);
      const a = /<a\b[^>]*>([\s\S]*?)<\/a>/i.exec(title.inner);
      const id = a ? /[?&]id=(\d+)/.exec(attr(a[0], "href") ?? "") : null;
      contract(id, PAGE, `an entry under "${group}" has no ?id= link`);
      const chairs = [];
      for (const ch of elements(li.inner, "div", "comm-chair")) {
        const role = (/<strong>([\s\S]*?)<\/strong>/i.exec(ch.inner)?.[1] ?? "").trim();
        for (const l of links(ch.inner)) chairs.push({ role: text(role) || "Chair", name: l.text, slug: memberLink(l.href) });
      }
      out.push({ group, id: Number(id[1]), key: `asm-comm-${Number(id[1])}`, name: text(a[1]), chairs });
    }
  });
  for (const g of COMMITTEE_GROUPS) contract(seenGroups.includes(g), PAGE, `no "${g}" heading`);
  const standing = out.filter((c) => c.group === "Standing Committees");
  contract(standing.length === expectedStanding, PAGE, `expected ${expectedStanding} standing committees, found ${standing.length}`);
  for (const c of standing) contract(c.chairs.length > 0, PAGE, `standing committee ${c.name} (id ${c.id}) lists no chair`);
  return out;
}

/**
 * @param {string} html
 * @param {{ subcommittee?: boolean }} [options]  a subcommittee page may list no chair, and no
 *   members when it says so ("No Members at this time", read on /comm/?id=144&sec=membership,
 *   2026-12-13); a standing committee's may not.
 * @returns {{ name: string, chairs: Member[], members: Member[] }}
 *   where Member = { name: string, district: number, slug: string|null }
 */
export function parseCommitteeRoster(html, options = {}) {
  const PAGE = "committee roster";
  const main = mainContent(html, PAGE);
  const name = text(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html)?.[1] ?? "");
  const read = (cls) => {
    const wrap = elements(main, "section", cls)[0];
    if (!wrap) return null;
    return elements(wrap.inner, "li", "mem-item").map((li) => {
      const a = elements(li.inner, "a", "mem-name")[0];
      contract(a, PAGE, `a ${cls} entry has no a.mem-name`);
      const d = /District\s+(\d+)/i.exec(text(a.inner));
      const nm = text(a.inner.replace(/<div\b[\s\S]*?<\/div>/gi, ""));
      contract(nm && d, PAGE, `a ${cls} entry has no name or district`);
      return { name: nm, district: Number(d[1]), slug: memberLink(attr(a.open, "href")) };
    });
  };
  const chairs = read("comm-chair-wrapper");
  const members = read("comm-memlist-wrapper");
  contract(name, PAGE, "no <h1> committee name");
  if (options.subcommittee) {
    contract(members, PAGE, "no Members section");
    const saysNone = /No\s*(?:<em>)?\s*Members\s*(?:<\/em>)?\s*at this time/i.test(elements(main, "section", "comm-memlist-wrapper")[0].inner);
    contract(members.length > 0 || saysNone, PAGE, 'the Members section lists nobody and does not say "No Members at this time"');
    return { name, chairs: chairs ?? [], members };
  }
  contract(chairs && chairs.length > 0, PAGE, "no Chair section, or it lists nobody");
  contract(members && members.length > 0, PAGE, "no Members section, or it lists nobody");
  return { name, chairs, members };
}

/**
 * @param {string} html
 * @returns {{ subject: string, date: string|null, dateText: string, noticeUrl: string|null, storyId: number|null, videoUrl: string|null }[]}
 */
export function parseCommitteeHearings(html) {
  const PAGE = "committee hearings";
  const main = mainContent(html, PAGE);
  contract(/id=["']comm-hearings["']/.test(main), PAGE, 'no section#comm-hearings');
  return elements(main, "section", "hrg-info").map((s) => {
    const subject = text(/<h4\b[^>]*>([\s\S]*?)<\/h4>/i.exec(s.inner)?.[1] ?? "");
    const dateText = firstText(s.inner, "div", "comm-hrg-date");
    const notice = links(elements(s.inner, "li", "comm-hrg-notice")[0]?.inner ?? "")[0];
    const video = links(elements(s.inner, "li", "comm-hrg-video")[0]?.inner ?? "")[0];
    contract(subject && dateText, PAGE, "a hearing has no subject or date");
    const story = notice ? /[?&]story=(\d+)/.exec(notice.href) : null;
    return {
      subject,
      date: longDateToIso(dateText),
      dateText,
      noticeUrl: notice ? new URL(notice.href, "https://nyassembly.gov/comm/").href : null,
      storyId: story ? Number(story[1]) : null,
      videoUrl: video ? video.href : null,
    };
  });
}
