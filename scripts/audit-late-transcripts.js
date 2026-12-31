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
 * To ask the Assembly's site for older days, run the command it prints: a separate step, one page a day
 * missing, at the fetcher's own pace.
 */

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./lib/is-main.js";
import { nyDate } from "./lib/session-clock.js";

/** @returns {{ sessions: { session: number, sittings: number, missing: { chamber: string, date: string, recordings: string[], note: string }[] }[], hearings: number }} */
export function auditLateTranscripts(db) {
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
  const looked = new Set(files.map((f) => f.session));
  const note = (chamber, date, session) => {
    if (chamber === "senate") return "not in the Senate's list";
    const file = files.find((f) => f.date === date);
    if (file) return `linked, not read yet${file.last_error ? ` (${file.last_error})` : ""}`;
    return looked.has(session) ? "no link on the bill pages read" : "this copy holds no transcript link of that session";
  };
  const days = new Map();
  for (const r of recordings.filter((x) => x.kind === "floor")) {
    // A joint session has one transcript, in either chamber's list.
    const chambers = r.chambers.split(",");
    const key = `${r.event_date} ${chambers.join(" and ")}`;
    const day = days.get(key) ?? { session: r.session_year, chamber: chambers.join(" and "), date: r.event_date, recordings: new Set(), found: chambers.some((c) => official[c].has(r.event_date)), note: note(chambers[0], r.event_date, r.session_year) };
    day.recordings.add(r.source_id);
    days.set(key, day);
  }
  const sessions = [...new Set([...days.values()].map((d) => d.session))].sort((a, b) => b - a).map((session) => {
    const of = [...days.values()].filter((d) => d.session === session).sort((a, b) => (a.date + a.chamber < b.date + b.chamber ? -1 : 1));
    return { session, sittings: of.length, missing: of.filter((d) => !d.found).map(({ chamber, date, recordings: ids, note: why }) => ({ chamber, date, recordings: [...ids].sort(), note: why })) };
  });
  return { sessions, hearings: new Set(recordings.filter((r) => r.kind === "hearing").map((r) => r.source_id)).size };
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
  const oldest = report.sessions.flatMap((s) => s.missing).filter((m) => m.note.startsWith("no link")).map((m) => m.date).sort()[0];
  if (oldest) {
    const back = Math.ceil((Date.parse(nyDate(new Date())) - Date.parse(oldest)) / 86_400_000);
    console.log(`Nothing was asked of any website. To look again for the Assembly days with no link: node scripts/fetch-assembly-bills.js --late-transcripts --look-back-days=${back}`);
  }
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(`audit-late-transcripts: ${e.message}`);
    process.exit(1);
  });
}
