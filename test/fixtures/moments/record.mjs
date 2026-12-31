// Records what test/moment-times.test.js needs from a corpus release (read only; no API call): the
// machine transcripts of the videos in eval/moments/known-moments.json, and two bill records.
// Machine transcripts are BetaNYC's own and public (release asset machine-transcripts.tar.gz). A long
// recording keeps only the minutes around its known moments; times are unchanged.
//
//   node test/fixtures/moments/record.mjs <corpus.db>
//
// Recorded 2026-12-30 from corpus-2026-12-30-18784e6-2.
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });
const KEEP = { // source id -> [from, to] in seconds
  "yt:pkataJ6hOyg": [[0, 9999]],
  "yt:reAMCg8QWtw": [[0, 9999]],
  "yt:GP0DtHp-Dx4": [[13100, 13400], [19600, 24200]],
  "yt:CHxsd1hny8I": [[3100, 3700]],
  "yt:XVDORLJEhew": [[1500, 1960]],
  "yt:LvOr_d0Kf_8": [[0, 9999]], // a known miss
};
const recordings = Object.entries(KEEP).map(([id, spans]) => {
  const r = db.prepare("SELECT s.sitting_id, s.event_date, s.kind, r.title, r.url, r.duration_s FROM video_recordings r JOIN video_sittings s ON s.sitting_id = r.sitting_id WHERE r.source_id = ?").get(id);
  const segments = db.prepare("SELECT start_s, end_s, text FROM machine_transcript_segments WHERE source_id = ? ORDER BY i").all(id)
    .filter((s) => spans.some(([a, b]) => s.start_s >= a && s.start_s <= b)).map((s) => [s.start_s, s.end_s, s.text]);
  return { source_id: id, ...r, segments };
});
const bills = ["S8646", "S6995"].map((p) => {
  const b = JSON.parse(db.prepare("SELECT raw_json FROM bills WHERE session_year = 2025 AND base_print_no = ?").get(p).raw_json);
  const { basePrintNo, session, printNo, title, activeVersion, status, actions, calendars, committeeAgendas } = b;
  const votes = b.votes && { ...b.votes, items: b.votes.items.map(({ voteType, voteDate, committee }) => ({ voteType, voteDate, committee })) };
  const amendments = b.amendments && { ...b.amendments, items: Object.fromEntries(Object.entries(b.amendments.items).map(([v, a]) => [v, { basePrintNo: a.basePrintNo, session: a.session, printNo: a.printNo, version: a.version, sameAs: a.sameAs }])) };
  return { basePrintNo, session, printNo, title, activeVersion, status, actions, ...(amendments ? { amendments } : {}), ...(votes ? { votes } : {}), calendars, committeeAgendas };
});
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "recordings.json"), `{"bills":${JSON.stringify(bills)},\n"recordings":[\n${recordings.map((r) => JSON.stringify(r)).join(",\n")}\n]}\n`);
