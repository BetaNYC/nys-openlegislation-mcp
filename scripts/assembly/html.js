/**
 * scripts/assembly/html.js
 *
 * Small, dependency-free HTML helpers for the Assembly site parsers (scripts/assembly/parse/).
 *
 * Why regular expressions and not an HTML parser: the pages are server-rendered PHP with a few
 * explicit hooks (`jump_to_*` section ids, `floor-vote-container`, `mem-item`, `comm-item`,
 * `hrg-info-list`), and they are malformed in ways a forgiving parser "repairs" unpredictably (a
 * stray `</b>` inside committee-vote captions, nested `<PRE>`, a raw PHP block leaked into the
 * hearing calendar). Reading only between the hooks, with a depth-aware matcher where elements
 * nest, keeps each contract explicit and adds no dependency to a build-time step. The same
 * approach is used by BetaNYC's newsletter scanner, whose hearing parser parse/hearings.js ports.
 */

import { createHash } from "node:crypto";

/** A page that does not look the way its parser expects. A failed contract writes nothing. */
export class ContractError extends Error {
  /**
   * @param {string} page   which parser ("bill", "members", ...)
   * @param {string} check  which check failed, in plain words
   */
  constructor(page, check, site = "nyassembly.gov") {
    super(`${site} ${page} page failed its contract: ${check}`);
    this.name = "ContractError";
    this.page = page;
    this.check = check;
  }
}

/** Throw a ContractError unless `ok`. */
export function contract(ok, page, check) {
  if (!ok) throw new ContractError(page, check);
}

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“", sect: "§", hellip: "…", copy: "©", middot: "·",
};

/**
 * Decode HTML entities. The site writes some without the closing semicolon (`&nbsp`, `&#8225`),
 * so the semicolon is optional for numeric entities and for the named ones above.
 */
export function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);?/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);?/gi, (m, n) => (Object.hasOwn(NAMED, n.toLowerCase()) ? NAMED[n.toLowerCase()] : m));
}

/** Remove <script>, <style> and HTML comments with their contents. */
export function dropNonContent(html) {
  return String(html)
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

/** Visible text of a fragment, whitespace collapsed to single spaces. */
export function text(fragment) {
  return decodeEntities(dropNonContent(fragment).replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Text of a fragment that keeps its line structure (for <pre> memos and transcripts): <br> becomes
 * a newline, tags are dropped, trailing spaces are trimmed, and runs of blank lines collapse to one.
 */
export function preText(fragment) {
  const raw = decodeEntities(dropNonContent(fragment).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, ""));
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t ]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const classRe = (cls) => new RegExp(`(^|\\s)${cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);

/**
 * Every `<tag ... class="... cls ...">` in `html`, with its inner HTML. Depth-aware, because the
 * pages nest same-tag elements (a `div.hrg-txt` wraps a `div.hrg-link`). Accepts single or double
 * quoted class attributes (the bill page uses both). An unclosed element runs to the end.
 *
 * @returns {{ open: string, inner: string, start: number, end: number }[]}
 */
export function elements(html, tag, cls) {
  const out = [];
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const want = cls ? classRe(cls) : null;
  let m;
  while ((m = openRe.exec(html))) {
    if (want) {
      const c = attr(m[0], "class");
      if (c === null || !want.test(c)) continue;
    }
    const innerStart = m.index + m[0].length;
    const tagRe = new RegExp(`<(/?)${tag}\\b[^>]*>`, "gi");
    tagRe.lastIndex = innerStart;
    let depth = 1;
    let t;
    let end = html.length;
    let innerEnd = html.length;
    while ((t = tagRe.exec(html))) {
      depth += t[1] ? -1 : 1;
      if (depth === 0) {
        innerEnd = t.index;
        end = t.index + t[0].length;
        break;
      }
    }
    out.push({ open: m[0], inner: html.slice(innerStart, innerEnd), start: m.index, end });
  }
  return out;
}

/** Inner HTML of every matching element (see elements()). */
export function inners(html, tag, cls) {
  return elements(html, tag, cls).map((e) => e.inner);
}

/** Text of the first matching element, or "" when none. */
export function firstText(html, tag, cls) {
  const got = elements(html, tag, cls);
  return got.length ? text(got[0].inner) : "";
}

/** Value of attribute `name` in an opening tag (entity-decoded), or null. */
export function attr(openTag, name) {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(openTag);
  if (!m) return null;
  return decodeEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

/** All `<a href>` links in a fragment: `{ href, text }`. */
export function links(fragment) {
  const out = [];
  for (const m of String(fragment).matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = attr(m[0].slice(0, m[0].indexOf(">") + 1), "href");
    if (href !== null) out.push({ href, text: text(m[1]) });
  }
  return out;
}

/** Content of `<main id="page-content">`, where every Assembly page keeps its content. */
export function mainContent(html, page) {
  const m = /<main\b[^>]*\bid=["']page-content["'][^>]*>([\s\S]*?)<\/main>/i.exec(html);
  contract(m, page, 'no <main id="page-content"> element');
  return m[1];
}

/** Rows of every <table> in a fragment, as arrays of cell inner HTML. Unclosed cells are allowed. */
export function tableRows(fragment) {
  const rows = [];
  for (const tr of String(fragment).split(/<tr\b[^>]*>/i).slice(1)) {
    const body = tr.split(/<\/tr>/i)[0];
    const cells = [];
    for (const td of body.split(/<td\b/i).slice(1)) {
      const open = td.slice(0, td.indexOf(">") + 1);
      cells.push({ attrs: open, html: td.slice(open.length).split(/<\/td>/i)[0] });
    }
    rows.push(cells);
  }
  return rows;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "06/12/2025" -> "2025-06-12"; null when it is not a date. */
export function usDateToIso(s) {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{4})\s*$/.exec(String(s));
  if (!m) return null;
  return isoOrNull(Number(m[3]), Number(m[1]), Number(m[2]));
}

/** "December 1, 2026" -> "2026-12-01"; null when it is not a date. */
export function longDateToIso(s) {
  const m = /^\s*([A-Za-z]+)\.?\s+(\d{1,2}),?\s*(\d{4})\s*$/.exec(String(s));
  if (!m) return null;
  const month = monthNumber(m[1]);
  return month ? isoOrNull(Number(m[3]), month, Number(m[2])) : null;
}

/** "January" / "Jan" / "Sep." -> 1..12, or null. */
export function monthNumber(name) {
  const n = String(name).toLowerCase().replace(/\.$/, "");
  if (n.length < 3) return null;
  const i = MONTHS.findIndex((m) => m.startsWith(n.slice(0, 3)) && m.startsWith(n));
  return i === -1 ? null : i + 1;
}

/** ISO date for a real calendar day, or null (Feb 30 is null). */
export function isoOrNull(y, mo, d) {
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Hash of one parsed record, for change detection on PHP pages (which send no validators).
 * Keys are sorted and strings normalized (trimmed, spaces collapsed), so a re-render that changes
 * only whitespace or key order does not look like a change. Hash records, not pages: a page hash
 * would churn on headshot query strings and the leaked PHP.
 */
export function recordHash(record) {
  return createHash("sha256").update(stableJson(record)).digest("hex");
}

function stableJson(v) {
  if (v === null || typeof v !== "object") {
    return JSON.stringify(typeof v === "string" ? v.replace(/\s+/g, " ").trim() : v ?? null);
  }
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  return `{${Object.keys(v)
    .filter((k) => v[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`)
    .join(",")}}`;
}
