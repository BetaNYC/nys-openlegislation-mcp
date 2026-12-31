/**
 * scripts/assembly/parse/bill.js
 *
 * The nyassembly.gov bill page:
 *   https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=A06453&term=2025&Summary=Y&Actions=Y
 *     &Committee%26nbspVotes=Y&Floor%26nbspVotes=Y&Memo=Y[&Text=Y][&Chamber%26nbspVideo%2FTranscript=Y]
 *
 * One request carries every section asked for. Sections start at `<h3 id='jump_to_<Name>'>`
 * ("Summary", "Actions", "Committee&nbspVotes", "Floor&nbspVotes", "Memo", "Text",
 * "Chamber&nbspVideo/Transcript"); the page's own checkboxes say which were asked for.
 *
 * Contract (fails loudly, writes nothing):
 *  - the page has `<main id="page-content">` and `<div id="legcontent">`;
 *  - every section whose checkbox is checked, and every section in `options.expect`, is present;
 *  - a committee vote's Aye and Nay counts equal its caption's AYE/NAY;
 *  - a floor vote's Yes and No counts equal its caption's YEA/NAY.
 *
 * Site codes are kept as the site prints them. Floor votes: `Yes`, `No`, `ER` (not defined on the
 * page; do not map it), with `‡` (`&#8225`) meaning "voting via videoconference" (remote: true).
 * Floor-vote names are short names cut at 15 characters.
 */

import { sessionYearOf } from "../../lib/session-clock.js";
import {
  ContractError, contract, attr, elements, links, mainContent, preText, tableRows, text, usDateToIso,
} from "../html.js";

const PAGE = "bill";

/** Site section name -> record key. */
export const BILL_SECTIONS = {
  Summary: "summary",
  Actions: "actions",
  "Committee&nbspVotes": "committeeVotes",
  "Floor&nbspVotes": "floorVotes",
  Memo: "memo",
  Text: "text",
  "Chamber&nbspVideo/Transcript": "transcripts",
};
const KEY_TO_SECTION = Object.fromEntries(Object.entries(BILL_SECTIONS).map(([s, k]) => [k, s]));

/**
 * The bill page URL for a print number and session, with the sections asked for. Section keys are
 * those of BILL_SECTIONS' values. Print numbers are zero-padded to five digits, as the site does.
 */
export function billPageUrl(printNo, session, sections = ["summary", "actions", "committeeVotes", "floorVotes", "memo"]) {
  const m = /^([AS])0*(\d{1,5})$/i.exec(String(printNo).trim());
  if (!m) throw new Error(`not an Assembly or Senate base print number: ${printNo}`);
  const term = sessionYearOf(Number(session));
  const flags = sections.map((k) => {
    const s = KEY_TO_SECTION[k];
    if (!s) throw new Error(`unknown bill page section: ${k}`);
    return `${encodeURIComponent(s)}=Y`;
  });
  return `https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=${m[1].toUpperCase()}${m[2].padStart(5, "0")}&term=${term}&${flags.join("&")}`;
}

/**
 * @param {string} html
 * @param {{ expect?: string[] }} [options]  record keys that must be present (beyond the checked ones)
 * @returns {{
 *   billNo: string|null,           // "A06453" (from the section headings)
 *   requested: string[],           // record keys whose checkbox is checked
 *   sections: string[],            // record keys present on the page
 *   summary: object|null, actions: object[]|null, committeeVotes: object[]|null,
 *   floorVotes: object[]|null, memo: object|null, text: object|null, transcripts: object[]|null,
 * }}
 */
export function parseBillPage(html, options = {}) {
  const main = mainContent(html, PAGE);
  contract(/id=["']legcontent["']/.test(main), PAGE, 'no <div id="legcontent">');

  const requested = [];
  for (const m of main.matchAll(/<input\b[^>]*>/gi)) {
    const name = attr(m[0], "name");
    if (attr(m[0], "type") === "checkbox" && /\schecked\b/i.test(m[0]) && name && BILL_SECTIONS[name]) {
      requested.push(BILL_SECTIONS[name]);
    }
  }

  const heads = [...main.matchAll(/<h3\b[^>]*\bid=['"]jump_to_([^'"]+)['"][^>]*>([\s\S]*?)<\/h3>/gi)];
  const bodies = {};
  let billNo = null;
  heads.forEach((h, i) => {
    const key = BILL_SECTIONS[h[1]];
    const end = i + 1 < heads.length ? heads[i + 1].index : main.length;
    if (key) bodies[key] = main.slice(h.index + h[0].length, end);
    const bn = /^\s*([A-Z]\d{5})\b/.exec(text(h[2]));
    if (bn && !billNo) billNo = bn[1];
  });

  for (const key of new Set([...requested, ...(options.expect ?? [])])) {
    contract(bodies[key] !== undefined, PAGE, `section "${KEY_TO_SECTION[key] ?? key}" was asked for but is missing`);
  }
  contract(heads.length > 0, PAGE, "no jump_to_* sections at all");

  return {
    billNo,
    requested,
    sections: Object.keys(bodies),
    summary: bodies.summary !== undefined ? parseSummary(bodies.summary) : null,
    actions: bodies.actions !== undefined ? parseActions(bodies.actions) : null,
    committeeVotes: bodies.committeeVotes !== undefined ? parseCommitteeVotes(bodies.committeeVotes) : null,
    floorVotes: bodies.floorVotes !== undefined ? parseFloorVotes(bodies.floorVotes) : null,
    memo: bodies.memo !== undefined ? parseMemo(bodies.memo) : null,
    text: bodies.text !== undefined ? parsePreSection(bodies.text, "text") : null,
    transcripts: bodies.transcripts !== undefined ? parseTranscriptLinks(bodies.transcripts) : null,
  };
}

/** Cut a section body at the "Go to top" link that ends every section. */
function sectionBody(body) {
  const i = body.search(/<a href=['"]#['"][^>]*>Go to top<\/a>/i);
  return i === -1 ? body : body.slice(0, i);
}

const SPLIT_LIST = (s) => s.split(",").map((x) => x.trim()).filter(Boolean);

/**
 * Summary table: label/value rows (BILL NO, SAME AS, SPONSOR, COSPNSR, MLTSPNSR), then two
 * full-width rows: the law section and the title.
 */
function parseSummary(body) {
  const rows = tableRows(sectionBody(body));
  const out = { billNo: null, sameAs: [], sponsor: null, cosponsors: [], multiSponsors: [], lawSection: null, title: null };
  const wide = [];
  for (const cells of rows) {
    if (cells.length === 1 && /colspan=["']?2/i.test(cells[0].attrs)) {
      const t = text(cells[0].html);
      if (t) wide.push(t);
      continue;
    }
    if (cells.length < 2) continue;
    const label = text(cells[0].html);
    const value = text(cells[1].html);
    if (label === "BILL NO") out.billNo = value;
    else if (label === "SAME AS") {
      for (const l of links(cells[1].html)) {
        const bn = /[?&]bn=([A-Z]\d+)/i.exec(l.href);
        const term = /[?&]term=(\d{4})/.exec(l.href);
        const am = /-([A-Z])$/.exec(l.text);
        out.sameAs.push({ printNo: bn ? bn[1].toUpperCase() : l.text.replace(/-.*/, ""), amendment: am ? am[1] : null, text: l.text, term: term ? Number(term[1]) : null });
      }
    } else if (label === "SPONSOR") out.sponsor = value || null;
    else if (label === "COSPNSR") out.cosponsors = SPLIT_LIST(value);
    else if (label === "MLTSPNSR") out.multiSponsors = SPLIT_LIST(value);
  }
  [out.lawSection = null, out.title = null] = wide;
  contract(out.billNo, PAGE, 'Summary has no "BILL NO" row');
  return out;
}

/**
 * Actions: the bill's own actions, then, for each same-as bill, a header row
 * ("S06953  AMEND=B  GOUNARDES") and its actions indented one cell.
 * `chamber` is a hint from the site's lettering, observed on 2026-12-12: Assembly actions are lower
 * case, Senate actions upper case. Compare action text case-insensitively.
 */
function parseActions(body) {
  const out = [];
  let printNo = null;
  for (const cells of tableRows(sectionBody(body))) {
    const vals = cells.map((c) => text(c.html));
    if (vals[0] === "BILL NO") {
      printNo = vals[1]?.replace(/[A-Z]$/, "") ?? null;
      continue;
    }
    const dateAt = vals.findIndex((v) => usDateToIso(v));
    if (dateAt === -1) {
      const hdr = vals.length === 2 && vals[0] === "" ? /^([A-Z]\d{5})\b/.exec(vals[1]) : null;
      if (hdr) printNo = hdr[1];
      continue;
    }
    const actionText = vals[dateAt + 1] ?? "";
    out.push({
      printNo,
      date: usDateToIso(vals[dateAt]),
      text: actionText,
      chamber: actionText === actionText.toLowerCase() ? "assembly" : actionText === actionText.toUpperCase() ? "senate" : null,
    });
  }
  return out;
}

/**
 * Committee votes: inside <pre>, one <table> per vote. The caption holds
 * "Committee: SCIENCE AND TECHNOLOGY Chair:Otis DATE: 05/29/2025 AYE/NAY: 9/0 Action: Favorable refer to committee Codes".
 * Rows are name/vote pairs (Aye, Nay, Excused, Absent, ...).
 */
function parseCommitteeVotes(body) {
  const out = [];
  for (const table of elements(sectionBody(body), "table")) {
    const cap = /<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(table.inner);
    if (!cap) continue;
    const c = text(cap[1]);
    const m = /Committee:\s*(.+?)\s+Chair:\s*(.*?)\s+DATE:\s*(\d{2}\/\d{2}\/\d{4})\s+AYE\/NAY:\s*(\d+)\s*\/\s*(\d+)\s*(?:Action:\s*(.*?))?\s*$/i.exec(c);
    if (!m) throw new ContractError(PAGE, `committee vote caption not understood: "${c.slice(0, 120)}"`);
    const members = [];
    for (const cells of tableRows(table.inner.slice(cap.index + cap[0].length))) {
      for (let i = 0; i + 1 < cells.length; i += 2) {
        const name = text(cells[i].html);
        const vote = text(cells[i + 1].html);
        if (name || vote) members.push({ name, vote });
      }
    }
    const vote = {
      committee: m[1].trim(),
      chair: m[2].trim() || null,
      date: usDateToIso(m[3]),
      ayes: Number(m[4]),
      nays: Number(m[5]),
      action: m[6]?.trim() || null,
      members,
    };
    const ayes = members.filter((x) => /^aye/i.test(x.vote)).length;
    const nays = members.filter((x) => /^nay/i.test(x.vote)).length;
    contract(ayes === vote.ayes && nays === vote.nays, PAGE,
      `committee vote ${vote.committee} ${m[3]}: caption says ${vote.ayes}/${vote.nays}, rows give ${ayes}/${nays}`);
    out.push(vote);
  }
  // Every tally on the page must have been read: votes that moved out of the captions we know must
  // fail the page, never pass as "no votes" and erase the ones saved before (#228 review).
  const tallies = (text(sectionBody(body)).match(/AYE\s*\/\s*NAY\s*:|Committee:/gi) ?? []).length;
  contract(tallies <= 2 * out.length, PAGE, `Committee Votes section has votes we cannot read (${out.length} read)`);
  return out;
}

const NO_FLOOR_VOTES = /There are no Assembly votes for this bill/i;

/**
 * Floor votes: `div.floor-vote-container` holds, per vote, a caption
 * ("DATE: 06/12/2025 Assembly Vote YEA/NAY: 119/22") and one `div.vote-name` per member
 * (`div.vote` + `div.name`). Returns [] for "There are no Assembly votes for this bill".
 */
function parseFloorVotes(body) {
  const containers = elements(body, "div", "floor-vote-container");
  contract(containers.length > 0, PAGE, "Floor Votes section has no div.floor-vote-container");
  const out = [];
  for (const { inner } of containers) {
    const caps = [...inner.matchAll(/<caption\b[^>]*>([\s\S]*?)<\/caption>/gi)];
    if (!caps.length) {
      contract(NO_FLOOR_VOTES.test(text(inner)), PAGE, "floor vote container has neither a vote caption nor the no-votes notice");
      continue;
    }
    caps.forEach((cap, i) => {
      const c = text(cap[1]);
      const m = /DATE:\s*(\d{2}\/\d{2}\/\d{4})\s*(.*?)\s*YEA\/NAY:\s*(\d+)\s*\/\s*(\d+)/i.exec(c);
      if (!m) throw new ContractError(PAGE, `floor vote caption not understood: "${c.slice(0, 120)}"`);
      const segment = inner.slice(cap.index, i + 1 < caps.length ? caps[i + 1].index : inner.length);
      const members = elements(segment, "div", "vote-name").map(({ inner: vn }) => {
        const raw = elements(vn, "div", "vote")[0]?.inner ?? "";
        const remote = /&#8225;?|‡/.test(raw);
        return { name: text(elements(vn, "div", "name")[0]?.inner ?? ""), vote: text(raw.replace(/&#8225;?|‡/g, "")), remote };
      });
      const vote = { date: usDateToIso(m[1]), label: m[2].trim() || null, yeas: Number(m[3]), nays: Number(m[4]), members };
      const yes = members.filter((x) => x.vote === "Yes").length;
      const no = members.filter((x) => x.vote === "No").length;
      contract(yes === vote.yeas && no === vote.nays, PAGE,
        `floor vote ${m[1]}: caption says ${vote.yeas}/${vote.nays}, members give ${yes}/${no}`);
      out.push(vote);
    });
  }
  return out;
}

/** The memo, or null when the page says "Memo not available" (common on new bills, #227). */
function parseMemo(body) {
  const memo = parsePreSection(body, "memo");
  return /^memo not available\.?$/i.test(memo.text.trim()) ? null : memo;
}

/**
 * Memo or Text: legacy HTML inside <pre> (`<B><U>BILL NUMBER:</U></B>`, `<BASEFONT>`). Kept as text
 * with its line breaks; `headings` lists the bold-underlined headings in order. Not parsed into fields.
 */
function parsePreSection(body, which) {
  const b = sectionBody(body);
  const headings = [...b.matchAll(/<B>\s*<U>([\s\S]*?)<\/U>\s*<\/B>/gi)].map((m) => text(m[1]).replace(/:$/, "")).filter(Boolean);
  const out = { text: preText(b), headings };
  contract(out.text.length > 0, PAGE, `${which} section is empty`);
  return out;
}

/**
 * Chamber Video/Transcript: one row per mention of the bill on the floor: the day ("6-4-26"), a
 * Granicus video link with its offset (link only; never fetched), and the www2 transcript links
 * (`.../transcripts/<session>/<M-D-YY>.pdf#search=...` and `.html#<anchor>`).
 * `date` comes from the transcript file name (the transcript's own header date can be wrong).
 * A bill never taken up on the floor has the section with an empty table: [] (#227). Rows we cannot
 * read, or no table, still fail the contract.
 */
function parseTranscriptLinks(body) {
  const out = [];
  for (const cells of tableRows(sectionBody(body))) {
    if (cells.length < 2) continue;
    const day = text(cells[0].html);
    const row = cells.map((c) => c.html).join(" ");
    const video = /window\.open\('([^']+)'/.exec(row);
    const offset = /\(@\s*([\d:]+)\)/.exec(text(row));
    const ls = links(row);
    const pdf = ls.find((l) => /\/transcripts\/.+\.pdf/i.test(l.href));
    const html = ls.find((l) => /\/transcripts\/.+\.html?/i.test(l.href));
    // A transcript link of another kind is kept, so the store can quarantine it for a person to see.
    const other = !html && !pdf ? ls.find((l) => /\/transcripts\//i.test(l.href)) : null;
    const file = html ?? pdf;
    const f = file ? transcriptFileInfo(file.href) : null;
    out.push({
      day,
      date: f?.date ?? null,
      session: f?.session ?? null,
      anchor: html && html.href.includes("#") ? html.href.split("#")[1] : null,
      htmlUrl: html ? html.href : null,
      pdfUrl: pdf ? pdf.href : null,
      ...(other ? { otherUrl: other.href } : {}),
      videoUrl: video ? video[1] : null,
      videoOffset: offset ? offset[1] : null,
    });
  }
  contract(out.length === 0 || out.some((r) => r.videoUrl || r.htmlUrl || r.pdfUrl || r.otherUrl), PAGE, "Chamber Video/Transcript rows have no video or transcript link we can read");
  const emptyTable = /^\s*<table\b[^>]*>\s*(?:<tbody>\s*<\/tbody>\s*)?<\/table>\s*$/i.test(sectionBody(body));
  contract(out.length > 0 || emptyTable || /no\s+video|no\s+transcript/i.test(text(body)), PAGE, "Chamber Video/Transcript section has no rows");
  return out;
}

/**
 * Session folder and calendar date from a www2 transcript URL:
 * ".../write/upload/transcripts/2025/6-4-26.html#11560" -> { session: 2025, date: "2026-06-04", fileName: "6-4-26" }.
 * The file name wins over the date printed inside the transcript.
 */
export function transcriptFileInfo(url) {
  const m = /\/transcripts\/(\d{4})\/(\d{1,2})-(\d{1,2})-(\d{2})\.(?:html?|pdf)/i.exec(String(url));
  if (!m) return null;
  const y = 2000 + Number(m[4]);
  const mo = String(Number(m[2])).padStart(2, "0");
  const d = String(Number(m[3])).padStart(2, "0");
  return { session: Number(m[1]), date: `${y}-${mo}-${d}`, fileName: `${Number(m[2])}-${Number(m[3])}-${m[4]}` };
}
