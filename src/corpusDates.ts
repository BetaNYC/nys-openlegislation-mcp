/**
 * How current each kind of data in the local copy is.
 *
 * The nightly sync (scripts/sync.js) reads every update feed the API has: bills, agendas and
 * calendars (the aggregate feed), laws, floor transcripts and hearing transcripts. For each type
 * whose feed worked it records sync_state.fresh_at_<type>; its watermark, last_synced_at, moves
 * only when every feed worked (so bills, agendas and calendars are at least that fresh, and on a
 * copy synced before 4.0.0 it is their only date). Members and committees have no feed: they
 * change only when scripts/fetch-data.js downloads them again, which records
 * sync_state.fetched_at_<type> (fetched_at_transcripts for both kinds of transcript). A type's
 * date is the latest of its keys. The key table matches scripts/lib/freshness.js, which
 * scripts/check-freshness.js uses; a test keeps them in step. A copy downloaded by an older
 * version may have no date for a type: its answers then say the date is not recorded and that
 * the data comes from the last full download. No date is guessed.
 */
import { getSyncState } from "./db.js";
import { syncedAtWithZone } from "./syncTime.js";

/** The kinds of data in the local copy. */
export type CorpusType =
  | "bills" | "agendas" | "calendars" | "laws" | "members" | "committees" | "floor_transcripts" | "hearing_transcripts"
  | "districts" | "lobbying";

interface TypeDef {
  /** How an answer names the type. */
  label: string;
  /** The sync_state keys that date it; the latest wins. */
  keys: string[];
  /** fetch-data.js's --types name for it (also names its fetched_at_ key). */
  fetchType: string;
  /** The command that downloads it again, when it is not fetch-data.js. */
  command?: string;
  /** It has its own about_data source, which gives its date, so the corpus line leaves it out. */
  ownSource?: boolean;
}

const TYPES: Record<CorpusType, TypeDef> = {
  bills: { label: "bills", keys: ["fresh_at_bills", "fetched_at_bills", "last_synced_at"], fetchType: "bills" },
  agendas: { label: "agendas", keys: ["fresh_at_agendas", "fetched_at_agendas", "last_synced_at"], fetchType: "agendas" },
  calendars: { label: "calendars", keys: ["fresh_at_calendars", "fetched_at_calendars", "last_synced_at"], fetchType: "calendars" },
  laws: { label: "laws", keys: ["fresh_at_laws", "fetched_at_laws"], fetchType: "laws" },
  floor_transcripts: { label: "floor transcripts", keys: ["fresh_at_floor_transcripts", "fetched_at_transcripts"], fetchType: "transcripts" },
  hearing_transcripts: { label: "hearing transcripts", keys: ["fresh_at_hearing_transcripts", "fetched_at_transcripts"], fetchType: "transcripts" },
  members: { label: "members", keys: ["fetched_at_members"], fetchType: "members" },
  committees: { label: "committees", keys: ["fetched_at_committees"], fetchType: "committees" },
  districts: {
    label: "district shapes", keys: ["fetched_at_districts"], fetchType: "districts",
    command: "node scripts/fetch-districts.js", ownSource: true,
  },
  // COELIG's lobbying registrations, from data.ny.gov through scripts/fetch-lobbying.js (#101).
  lobbying: {
    label: "lobbying registrations", keys: ["fetched_at_lobbying"], fetchType: "lobbying",
    command: "npm run fetch-lobbying", ownSource: true,
  },
};

/** Every type, in the order about_data lists them. */
export const CORPUS_TYPES = Object.keys(TYPES) as CorpusType[];

/** The sync_state keys that date each type (for the test that keeps scripts/lib/freshness.js in step). */
export const TYPE_KEYS: Readonly<Record<CorpusType, readonly string[]>> =
  Object.fromEntries(CORPUS_TYPES.map((t) => [t, TYPES[t].keys])) as Record<CorpusType, string[]>;

/** The types the nightly sync refreshes from an update feed (scripts/sync.js). */
export const SYNCED_TYPES: ReadonlySet<CorpusType> = new Set(CORPUS_TYPES.filter((t) => TYPES[t].keys[0].startsWith("fresh_at_")));

/** The sync_state key fetch-data.js writes when it has downloaded a type. */
export const fetchedAtKey = (type: CorpusType): string => `fetched_at_${TYPES[type].fetchType}`;

/** The sync_state key sync.js writes when a type's feed worked. */
export const freshAtKey = (type: CorpusType): string => `fresh_at_${type}`;

export interface CorpusDate {
  type: CorpusType;
  /** The date for provenance() (zoned), or null when none is recorded. */
  asOf: string | null;
  /** Whether that date is the sync's or a download's; null when none is recorded. */
  how: "synced" | "downloaded" | null;
  /** The words inside "local corpus (…)". */
  words: string;
  /** A sentence for the answer's footer when the date is not the sync time; null otherwise. */
  note: string | null;
  /** What refreshes this type. */
  refresh: string;
}

/** A stored value as an instant in ms, or null when it cannot be read. */
function instantOf(value: string | undefined): number | null {
  const zoned = syncedAtWithZone(value);
  if (!zoned) return null;
  const ms = Date.parse(zoned);
  return Number.isNaN(ms) ? null : ms;
}

/** The latest of a type's keys: [key, zoned value], or null. */
function latest(type: CorpusType, state: Record<string, string> | null): [string, string] | null {
  let best: [string, string, number] | null = null;
  for (const key of TYPES[type].keys) {
    const ms = instantOf(state?.[key]);
    if (ms !== null && (!best || ms > best[2])) best = [key, syncedAtWithZone(state![key])!, ms];
  }
  return best ? [best[0], best[1]] : null;
}

/** The date of one type of local data, from a sync_state table (null when unreadable). */
export function corpusDate(type: CorpusType, state: Record<string, string> | null): CorpusDate {
  const { label, fetchType, command } = TYPES[type];
  const synced = SYNCED_TYPES.has(type);
  const download = `download them again (\`${command ?? `npm run fetch-data -- --types=${fetchType}`}\`)`;
  const refresh = synced ? "re-run the sync (`npm run sync`)" : download;
  const best = latest(type, state);
  if (best && !best[0].startsWith("fetched_at_")) {
    return { type, asOf: best[1], how: "synced", words: `synced ${best[1]}`, note: null, refresh };
  }
  if (best) {
    const asOf = best[1];
    if (synced) {
      return { type, asOf, how: "downloaded", refresh, words: `${label} downloaded ${asOf}`, note: null };
    }
    return {
      type, asOf, how: "downloaded", refresh,
      words: `${label} downloaded ${asOf}; the nightly sync does not update ${label}`,
      note: `The nightly sync does not update ${label}: this copy of them was downloaded ${asOf}.`,
    };
  }
  if (TYPES[type].keys.includes("last_synced_at")) {
    // Bills, agendas and calendars with no readable sync time at all.
    return { type, asOf: null, how: null, words: "synced unknown date", note: null, refresh };
  }
  return {
    type, asOf: null, how: null, refresh: synced ? `${download}, then re-run the sync (\`npm run sync\`)` : download,
    words: `date of these ${label} not recorded; they come from the last full download, not the nightly sync`,
    note: `The local copy does not record when its ${label} were downloaded. They come from the last full ` +
      `download (${command ? command.replace(/^node /, "") : "scripts/fetch-data.js"}), not the nightly sync, so the sync time does not apply to them.`,
  };
}

/** corpusDate for this process's local copy. Never fails a request over a date. */
export async function corpusDateFor(type: CorpusType): Promise<CorpusDate> {
  let state: Record<string, string> | null = null;
  try {
    state = await getSyncState();
  } catch {
    state = null;
  }
  return corpusDate(type, state);
}

/** The local copy's "How current" for about_data: the corpus release it came from (when it came
 * from one), the last sync (as the shared module reported it), and every data type's own date:
 * the sync's for the types it refreshes, the download's for members and committees, or that it
 * is not recorded (only an old copy). District shapes and lobbying are dated in their own sources. */
export function typeDatesSentence(syncAsOf: string, state: Record<string, string> | null): string {
  // A type with its own about_data source (district shapes, lobbying) gives its date there, not twice.
  const types = CORPUS_TYPES.filter((t) => !TYPES[t].ownSource).map((t) => {
    const d = corpusDate(t, state);
    const when = d.asOf ? `${d.how} ${d.asOf}` : d.how === null && TYPES[t].keys.includes("last_synced_at")
      ? "date unknown"
      : "not recorded (from the last full download)";
    return `${TYPES[t].label}: ${when}`;
  });
  const build = state?.build_id;
  const built = syncedAtWithZone(state?.build_created_at);
  const release = build ? `release ${build}${built ? ` (built ${built})` : ""}. ` : "";
  return `${release}Last sync: ${syncAsOf}. By type: ${types.join("; ")}`;
}

type AboutDataResult = {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: { sources?: Array<{ topic?: string; title?: string; as_of?: string }> } & Record<string, unknown>;
  isError?: boolean;
};

/** about_data's answer with the local copy's "How current on this server" given per data type
 * (typeDatesSentence), in the text and in structuredContent's as_of. The shared module's
 * freshness hook takes one date only, so the server rewrites that one line. A copy that is not
 * available on this server is left as the module reports it. */
export async function withTypeDates<R extends AboutDataResult>(result: R): Promise<R> {
  const corpus = result.structuredContent?.sources?.find((s) => s.topic === "corpus");
  if (result.isError || !corpus || typeof corpus.as_of !== "string" || corpus.as_of.startsWith("not available on this server")) {
    return result;
  }
  let state: Record<string, string> | null = null;
  try {
    state = await getSyncState();
  } catch {
    state = null;
  }
  const before = corpus.as_of;
  const after = typeDatesSentence(before, state);
  const head = `${corpus.title} [topic: corpus]`;
  const content = result.content.map((c) => {
    if (c.type !== "text" || typeof c.text !== "string") return c;
    const blocks = c.text.split("\n\n").map((b) =>
      b.startsWith(head) ? b.replace(`How current on this server: ${before}`, `How current on this server: ${after}`) : b);
    return { ...c, text: blocks.join("\n\n") };
  });
  const sources = result.structuredContent!.sources!.map((s) => (s === corpus ? { ...s, as_of: after } : s));
  return { ...result, content, structuredContent: { ...result.structuredContent, sources } };
}

/** How each part the local copy may lack gets onto a server: built ahead of time, never fetched
 * when asked (the tools that read them say so too). */
const BUILT_WITH: Record<string, string> = {
  districts: "the district shapes are saved into it with scripts/fetch-districts.js",
  lobbying: "COELIG's lobbyist registrations are saved with scripts/fetch-lobbying.js",
  nyassembly: "Assembly votes and memos are read into it with scripts/fetch-assembly-bills.js",
  "assembly-transcripts": "Assembly floor transcripts are read into it with scripts/fetch-assembly-transcripts.js",
  "assembly-site": "the nyassembly.gov tables are filled with scripts/fetch-assembly-site.js",
  "machine-transcripts": "machine transcripts are imported with scripts/import-machine-transcripts.js",
  "assembly-captions": "the Assembly's video captions are loaded with scripts/import-assembly-captions.js",
};

/**
 * about_data's answer with "not fetched yet on this server (it downloads this data when first
 * asked)" replaced for every part of the local copy this server lacks (bench 2026-12-23): none of
 * them is downloaded when asked, so it says the part is not on this server and how one is built.
 * The shared module words not-fetched one way for every server, so the server rewrites the line.
 */
export function withBuildOnlyWording<R extends AboutDataResult>(result: R): R {
  const sources = result.structuredContent?.sources;
  if (result.isError || !Array.isArray(sources)) return result;
  const changed = new Map<string, { before: string; after: string; title: string }>();
  const next = sources.map((s) => {
    const how = s.topic ? BUILT_WITH[s.topic] : undefined;
    const st = s as typeof s & { as_of_status?: string };
    if (!how || st.as_of_status !== "not-fetched" || typeof s.as_of !== "string") return s;
    const after = `not available on this server: its local copy does not have this data (${how}; it is never downloaded when asked)`;
    changed.set(s.topic!, { before: s.as_of, after, title: String(s.title ?? "") });
    return { ...s, as_of: after, as_of_status: "unavailable" };
  });
  if (!changed.size) return result;
  const content = result.content.map((c) => {
    if (c.type !== "text" || typeof c.text !== "string") return c;
    const blocks = c.text.split("\n\n").map((b) => {
      for (const [topic, ch] of changed) {
        if (b.startsWith(`${ch.title} [topic: ${topic}]`)) return b.replace(`How current on this server: ${ch.before}`, `How current on this server: ${ch.after}`);
      }
      return b;
    });
    return { ...c, text: blocks.join("\n\n") };
  });
  return { ...result, content, structuredContent: { ...result.structuredContent, sources: next } };
}
