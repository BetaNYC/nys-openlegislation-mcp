// scripts/lib/assembly-bills.js
//
// Read nyassembly.gov bill pages into the corpus (#95, #96): the loop behind
// scripts/fetch-assembly-bills.js, with every dependency passed in so tests run it offline.
//
// One page per bill, with the sections Summary, Actions, Committee Votes, Floor Votes and Chamber
// Video/Transcript, plus Memo for an Assembly bill (a Senate bill's memo is in the API). The
// transcript links go to storeAssemblyTranscriptLinks (#97), which is what tells
// scripts/fetch-assembly-transcripts.js which floor transcript files to read; no extra request. Pages are read one at a time
// through scripts/assembly/fetch.js (4 s apart across processes, robots.txt obeyed). Each page is
// parsed whole before anything is written (the parse contract), and each bill is written in its
// own transaction (writeBillPage), so a stop or a failure keeps every bill written before it and
// never leaves half a bill.
//
//   AssemblyStopError (403, 429, CAPTCHA, challenge, robots): stop at once; nothing more is read.
//   AssemblyFetchError (404, 5xx after one retry, timeout) or ContractError (the page is not what
//   the parser expects): that bill is skipped and counted; its HTML (when there is some) is saved
//   for a person to look at.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AssemblyStopError, AssemblyFetchError } from "../assembly/fetch.js";
import { ContractError, billPageUrl, parseBillPage } from "../assembly/parse/index.js";
import { isAssemblyBill, markPageTried, sitePrint, writeBillPage } from "./assembly-store.js";
import { storeAssemblyTranscriptLinks } from "../assembly/store-transcripts.js";

/** The sections read for a bill: the memo only for an Assembly bill. */
export function sectionsFor(bill, printNo) {
  const s = ["summary", "actions", "committeeVotes", "floorVotes", "transcripts"];
  return isAssemblyBill(bill, printNo) ? [...s, "memo"] : s;
}

/** Where a page read in this run is kept for the cross-check (scripts/cross-check-assembly.js). */
export const cachedPagePath = (dir, session, printNo) => join(dir, `${session}-${sitePrint(printNo)}.html`);

/**
 * @param {{
 *   db: object, fetcher: { get(url: string): Promise<{ body: string|null, fetchedAt: string, url: string }> },
 *   bills: { printNo: string, session: number, bill: object, apiHash: string }[],
 *   now?: () => number, maxMinutes?: number|null, limit?: number|null,
 *   pageCache?: string|null, failedDir?: string|null, log?: (event: string, fields?: object) => void,
 * }} o
 * @returns {Promise<{ read: number, written: number, failed: number, skipped: number, left: number,
 *                     stopped: null|{ kind: string, url: string, status: number|null, message: string },
 *                     timedOut: boolean, votes: number, members: number, matched: number, memos: number,
 *                     transcriptLinks: number }>}
 */
export async function readBillPages(o) {
  const now = o.now ?? Date.now;
  const log = o.log ?? (() => {});
  const started = now();
  const deadline = o.maxMinutes ? started + o.maxMinutes * 60_000 : Infinity;
  const todo = o.limit ? o.bills.slice(0, o.limit) : o.bills;
  const out = { read: 0, written: 0, failed: 0, skipped: 0, left: 0, stopped: null, timedOut: false, votes: 0, members: 0, matched: 0, memos: 0, transcriptLinks: 0 };
  if (o.pageCache) mkdirSync(o.pageCache, { recursive: true });

  for (let i = 0; i < todo.length; i++) {
    const { printNo, session, bill, apiHash } = todo[i];
    if (now() >= deadline) {
      out.timedOut = true;
      out.left = todo.length - i;
      log("time-box", { left: out.left, minutes: o.maxMinutes });
      break;
    }
    const url = billPageUrl(printNo, session, sectionsFor(bill, printNo));
    let res;
    try {
      res = await o.fetcher.get(url);
      out.read++;
    } catch (e) {
      if (e instanceof AssemblyStopError) {
        out.stopped = { kind: e.kind, url: e.url, status: e.status, message: e.message };
        out.left = todo.length - i;
        log("stop", { bill: `${printNo}-${session}`, kind: e.kind, status: e.status, url: e.url, left: out.left });
        break;
      }
      if (e instanceof AssemblyFetchError) {
        out.failed++;
        markPageTried(o.db, session, printNo, new Date(now()).toISOString());
        log("fetch-failed", { bill: `${printNo}-${session}`, url, status: e.status, kind: e.kind });
        continue;
      }
      throw e; // a refused URL or a bug: not something to skip past
    }
    let page;
    try {
      page = parseBillPage(res.body ?? "");
      const want = sitePrint(printNo);
      if (page.billNo !== want) throw new ContractError("bill", `page is for ${page.billNo ?? "no bill"}, not ${want}`);
    } catch (e) {
      if (!(e instanceof ContractError)) throw e;
      out.failed++;
      markPageTried(o.db, session, printNo, res.fetchedAt); // a page from disk: when it was read, not now
      let saved = null;
      if (o.failedDir && res.body) {
        mkdirSync(o.failedDir, { recursive: true });
        saved = join(o.failedDir, `${session}-${sitePrint(printNo)}.html`);
        writeFileSync(saved, res.body);
      }
      log("contract-failed", { bill: `${printNo}-${session}`, url, check: e.message, saved });
      continue;
    }
    if (o.pageCache && res.body) writeFileSync(cachedPagePath(o.pageCache, session, printNo), res.body);
    const s = writeBillPage(o.db, { printNo, session, url: res.url ?? url, readAt: res.fetchedAt, page, apiHash });
    out.written++;
    out.votes += s.votes;
    out.members += s.members;
    out.matched += s.matched;
    if (s.memo) out.memos++;
    // The page's Chamber Video/Transcript links (#97). Absent section (null) or an empty one (a bill
    // never on the floor, #227): keep earlier links, as a day on the floor is never taken back.
    if (page.transcripts?.length) {
      const t = storeAssemblyTranscriptLinks(o.db, printNo, session, page.transcripts, res.fetchedAt);
      out.transcriptLinks += t.links;
      if (t.quarantined) {
        out.transcriptLinksQuarantined = (out.transcriptLinksQuarantined ?? 0) + t.quarantined;
        log("transcript_links_quarantined", { bill: `${printNo}-${session}`, quarantined: t.quarantined });
      }
    }
    log("bill", { bill: `${printNo}-${session}`, votes: s.votes, members: s.members, matched: s.matched, memo: s.memo });
  }
  return out;
}

/** Whether the share of failed pages is over `pct` percent (at least `min` failures). */
export function tooManyFailures(r, pct = 5, min = 3) {
  const tried = r.written + r.failed;
  return r.failed >= min && tried > 0 && (r.failed / tried) * 100 > pct;
}
