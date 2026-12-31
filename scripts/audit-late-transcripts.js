#!/usr/bin/env node
/**
 * scripts/audit-late-transcripts.js
 *
 * Floor sittings this corpus has a recording of but no official transcript, by session year (#203).
 * Read-only: it opens the corpus to read, and asks no website anything. Run it once after a new
 * Legislature is seated (February), and any time after.
 *
 *   NYS_CORPUS_DB=data/corpus.db node scripts/audit-late-transcripts.js [--json]
 *
 * A recording: a machine transcript's video (video_sittings, both chambers) or an Assembly video
 * (assembly_clips). An official transcript: the Senate's from Open Legislation (floor_transcripts), or
 * an Assembly file that was read (assembly_transcripts). A day counts as one sitting for each chamber.
 * Hearings are only counted: Open Legislation's list of hearing transcripts gives no dates to match.
 * Neither chamber publishes transcripts of committee meetings.
 *
 * It says for each Assembly day whether the look back (fetch-assembly-bills.js --late-transcripts) can
 * find it: only a day this copy holds a floor vote of, because the link is on a voted bill's page. It
 * prints the command for days older than the weekly build looks, and only when that would ask for a page.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./lib/is-main.js";
import { nyDate } from "./lib/session-clock.js";
import { LATE_TRANSCRIPT_DAYS, selectLateTranscriptBills } from "./lib/assembly-store.js";

/** Notes the look back can do something about, and cannot. */
export const CAN_FIND = "no link yet; the look back can find it";
export const CANNOT_FIND = "no link, and no floor vote in this copy; the look back cannot find it";

/** @returns {{ sessions: { session: number, sittings: number, missing: { chamber: string, date: string, recordings: string[], note: string }[] }[], hearings: number, canFind: number, cannotFind: number, lookBack: null | { days: number, pages: number } }}
 *   lookBack: the days back to the oldest day a wider look back can find, and the pages it would ask for now */
export function auditLateTranscripts(db, { now = new Date() } = {}) {
  const has = (t) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
  const all = (table, sql) => (has(table) ? db.prepare(sql).all() : []);
  const recordings = [
    ...all("video_sittings", "SELECT s.kind, s.chambers, s.event_date, s.session_year, r.source_id FROM video_sittings s JOIN video_recordings r USING (sitting_id)"),
    ...all("assembly_clips", "SELECT kind, CASE chamber WHEN 'joint' THEN 'senate,assembly' ELSE chamber END AS chambers, event_date, session_year, source_id FROM assembly_clips"),
  ];
  const files = all("assembly_transcripts", "SELECT session, date, fetched_at, last_error FROM assembly_transcripts");
  const official = {
    senate: new Set(all("floor_transcripts", "SELECT substr(date_time, 1, 10) AS date FROM floor_transcripts").map((r) => r.date)),
    assembly: new Set(files.filter((f) => f.fetched_at).map((f) => f.date)),
  };
  // As selectLateTranscriptBills picks them: a floor vote of a bill whose page was read before.
  const canLook = ["assembly_votes", "assembly_bill_reads", "assembly_transcripts", "bills"].every(has);
  const voted = new Set(canLook ? db.prepare(`SELECT DISTINCT v.vote_date AS date FROM assembly_votes v JOIN assembly_bill_reads USING (session_year, print_no)
    JOIN bills USING (session_year, print_no) WHERE v.kind = 'floor'`).all().map((r) => r.date) : []);
  const note = (chamber, date) => {
    if (chamber === "senate") return "not in the Senate's list";
    const file = files.find((f) => f.date === date);
    if (file) return `linked, not read yet; every build tries it again${file.last_error ? ` (${file.last_error})` : ""}`;
    return voted.has(date) ? CAN_FIND : CANNOT_FIND;
  };
  const days = new Map();
  for (const r of recordings.filter((x) => x.kind === "floor")) {
    // A joint session has one transcript, in either chamber's list.
    const chambers = r.chambers.split(",");
    const key = `${r.event_date} ${chambers.join(" and ")}`;
    const day = days.get(key) ?? { session: r.session_year, chamber: chambers.join(" and "), date: r.event_date, recordings: new Set(), found: chambers.some((c) => official[c].has(r.event_date)), note: chambers.length === 1 ? note(chambers[0], r.event_date) : chambers.map((c) => `${c[0].toUpperCase()}${c.slice(1)}: ${note(c, r.event_date)}`).join(". ") };
    day.recordings.add(r.source_id);
    days.set(key, day);
  }
  const sessions = [...new Set([...days.values()].map((d) => d.session))].sort((a, b) => b - a).map((session) => {
    const of = [...days.values()].filter((d) => d.session === session).sort((a, b) => (a.date + a.chamber < b.date + b.chamber ? -1 : 1));
    return { session, sittings: of.length, missing: of.filter((d) => !d.found).map(({ chamber, date, recordings: ids, note: why }) => ({ chamber, date, recordings: [...ids].sort(), note: why })) };
  });
  const noted = (what) => sessions.flatMap((s) => s.missing).filter((m) => m.note.includes(what)).map((m) => m.date).sort();
  const oldest = noted(CAN_FIND)[0];
  const back = oldest ? Math.ceil((Date.parse(nyDate(now)) - Date.parse(oldest)) / 86_400_000) : 0;
  const pages = (lookBackDays) => selectLateTranscriptBills(db, { now, lookBackDays }).length;
  const older = back > LATE_TRANSCRIPT_DAYS && pages(back) > pages(LATE_TRANSCRIPT_DAYS);
  return { sessions, hearings: new Set(recordings.filter((r) => r.kind === "hearing").map((r) => r.source_id)).size, canFind: noted(CAN_FIND).length, cannotFind: noted(CANNOT_FIND).length, lookBack: older ? { days: back, pages: pages(back) } : null };
}

async function main() {
  const dbPath = process.env.NYS_CORPUS_DB ?? join(dirname(fileURLToPath(import.meta.url)), "..", "data", "corpus.db");
  const flags = process.argv.slice(2);
  if (flags.some((f) => f !== "--json")) throw new Error(`unknown argument ${flags.find((f) => f !== "--json")}; usage: NYS_CORPUS_DB=<corpus.db> node scripts/audit-late-transcripts.js [--json]`);
  if (!existsSync(dbPath)) throw new Error(`no corpus at ${dbPath}; set NYS_CORPUS_DB`);
  const { default: Database } = await import("better-sqlite3");
  const db = new Database(dbPath, { readonly: true });
  const report = auditLateTranscripts(db);
  db.close();
  if (flags.length) return console.log(JSON.stringify(report, null, 2));
  for (const { session, sittings, missing } of report.sessions) {
    console.log(`Session ${session}-${session + 1}: ${sittings} floor sittings with a recording, ${missing.length} with no official transcript`);
    for (const m of missing) console.log(`  ${m.date}  ${m.chamber}  ${m.recordings.join(", ")}  ${m.note}`);
  }
  console.log(`Hearings with a recording: ${report.hearings}, not matched (the official list gives no dates).`);
  console.log(`Assembly days with no link: ${report.canFind} the look back can find, ${report.cannotFind} it cannot. The weekly build looks back ${LATE_TRANSCRIPT_DAYS} days.`);
  console.log(report.lookBack
    ? `Nothing was asked of any website. To look further back (${report.lookBack.pages} pages of the Assembly's site): node scripts/fetch-assembly-bills.js --late-transcripts --look-back-days=${report.lookBack.days}`
    : "Nothing was asked of any website, and there is nothing older to look for now.");
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(`audit-late-transcripts: ${e.message}`);
    process.exit(1);
  });
}
