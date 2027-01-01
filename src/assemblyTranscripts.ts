/**
 * Assembly floor transcripts from the local copy (#97): list_floor_transcripts and
 * get_floor_transcript with chamber "assembly", and the Assembly half of find_bill_discussion.
 *
 * The Open Legislation API has none (transcripts_floor.html: "Assembly transcripts are not
 * available at this time"). The Assembly publishes each day's transcript on
 * www2.assembly.state.ny.us; scripts/fetch-assembly-transcripts.js reads the files linked from
 * nyassembly.gov bill pages into the local copy. The server never reads the Assembly's sites: a
 * server without such a copy says so.
 */
import { provenance, type ChangedByBetanyc } from "./betanyc-tools.js";
import { syncedAtWithZone } from "./syncTime.js";

export const ASSEMBLY_SITE = "www2.assembly.state.ny.us";

/** What BetaNYC did to the Assembly's transcripts (DATA-SOURCES.json, source assembly-transcripts). */
export const ASSEMBLY_TRANSCRIPT_CHANGES: ChangedByBetanyc = {
  kind: "modified-by-betanyc",
  detail: "read from www2.assembly.state.ny.us and saved by BetaNYC: each file is dated by its file name (the date " +
    "printed inside can be wrong, and is kept as headerDate), the bills taken up are found from the file's anchors, " +
    "the text is kept without its page margins and blank lines, and long text is given in parts",
};

/** The source lines for an answer from the Assembly's transcripts: "from www2.assembly.state.ny.us,
 * read {date}; collected by BetaNYC", then the shared provenance line. `readAt`: when the newest
 * file shown was read (ISO 8601), or null. */
export function assemblySourceLines(readAt: string | null): string[] {
  const zoned = readAt ? syncedAtWithZone(readAt) ?? readAt : null;
  const p = provenance({
    sourceName: "Assembly floor transcripts",
    publisher: "New York State Assembly",
    sourceUrl: "https://nyassembly.gov/leg/",
    kind: "snapshot",
    ...(zoned ? { asOf: zoned } : {}),
    changedByBetanyc: ASSEMBLY_TRANSCRIPT_CHANGES,
  });
  const t = zoned ? Date.parse(zoned) : NaN;
  const day = Number.isFinite(t) ? new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" }) : null;
  return [
    `Assembly floor transcripts: from ${ASSEMBLY_SITE}, read ${day ?? "on a date not recorded"}; collected by BetaNYC.`,
    p.text,
    "Transcripts can be corrected later. Check anything important against the transcript's own link.",
  ];
}

/** The message when the copy has no Assembly transcripts at all. */
export const NO_ASSEMBLY_COPY =
  "This server's local copy has no Assembly floor transcripts. The Open Legislation API has none; they come " +
  "only from a local copy built with scripts/fetch-assembly-transcripts.js, which reads the transcripts the " +
  "Assembly links from its bill pages. Each bill's page on nyassembly.gov links them under Chamber Video/Transcript.";

/** A key for one Assembly transcript: a date (YYYY-MM-DD, or a date and time, whose date is
 * used) or a file name as the Assembly writes it (6-4-26). Null when it is neither. */
export function assemblyTranscriptKey(v: string): string | null {
  const s = v.trim();
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ][\d:.]+)?$/.exec(s);
  if (iso) return iso[1];
  const file = /^(\d{1,2})-(\d{1,2})-(\d{2})(?:\.html?)?$/.exec(s);
  if (file) return `${Number(file[1])}-${Number(file[2])}-${file[3]}`;
  return null;
}
