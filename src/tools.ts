/**
 * Tool contract for nys-openlegislation-mcp.
 *
 * Every `inputSchema` sets `additionalProperties: false`, which tells the
 * calling model up front that an invented parameter is invalid. `parseArgs`
 * enforces the same contract server-side for anything that slips through.
 *
 * Before this, unknown parameters were silently dropped (zod's default) and the
 * server returned real, correctly-sourced data answering a *different* question,
 * with nothing in the response to signal the dropped filter. See issue #11.
 */
import { z } from "zod";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { createRequire } from "node:module";
import { BETANYC_INSTRUCTIONS, FRESHNESS_NOT_FETCHED, annotateTools, createBetanycTools } from "./betanyc-tools.js";
import { assemblyLastReadAt, getSyncState, hasLocalCorpus } from "./db.js";
import { machineImportedAt } from "./machineTranscripts.js";
import { captionsImportedAt } from "./assemblyCaptions.js";
import { syncedAtWithZone } from "./syncTime.js";
import { lobbyingDownloadedAt } from "./lobbying.js";
import { assemblyNewsReadAt, governorNewsReadAt, holidaysReadAt, ordersReadAt } from "./stateSites.js";
import { ASSEMBLY_SITE_PARTS, fetchedAtKey as siteFetchedAtKey } from "./assemblySite.js";

/** package.json's version, the one npm published (index.ts reads it the same way for serverInfo). */
export const PACKAGE_VERSION: string = (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/** BetaNYC's shared tools: whats_changed, about_betanyc and about_data
 * (betanyc-ai-workspace platform/system/whats-changed-standard.md § 7 and about-data-standard.md).
 * betanyc-tools.ts is a copy of the workspace's canonical file: never edit it here.
 * WHATS-CHANGED.md, DATA-SOURCES.json and data.json ship in the npm package (package.json
 * `files`), one level above dist/. This repo has no website, so links to an entry go to the file
 * on GitHub. handlers.ts dispatches to it first. */

/** What about_data says for the live source when the server has no API key. */
export const LIVE_UNAVAILABLE_REASON =
  "the live NYS Open Legislation API is not set up (no NYS_LEGISLATION_API_KEY)";
/** What about_data says for the pages of #301 when there is no local copy at all. */
export const STATE_SITES_UNAVAILABLE_REASON =
  "no local copy on this server (scripts/fetch-state-sites.js reads these pages into one, never when asked; see the README)";

/** What about_data says for the lobbying copy when there is no local copy at all. */
export const LOBBYING_UNAVAILABLE_REASON =
  "no local copy of COELIG's lobbyist registrations on this server (scripts/fetch-lobbying.js downloads one; see the README)";
/** What about_data says for the local copy when there is none. */
export const CORPUS_UNAVAILABLE_REASON =
  "no local copy on this server (one is built from the API with this repository's scripts; see the README)";

/**
 * When the local corpus was last synced, for about_data's `corpus` source. Read from the
 * corpus's own sync_state, with no network call; null when there is no readable value. The
 * value is shown with its zone (syncedAtWithZone): a New York offset since 3.0.0, or, for a
 * corpus last synced by an older version, the UTC Z that version cut off.
 */
export async function corpusSyncedAt(): Promise<string | null> {
  return syncedAtWithZone((await getSyncState())?.last_synced_at);
}

/** What about_data says for the district shapes when there is no local copy (#102). */
export const DISTRICTS_UNAVAILABLE_REASON =
  "no local copy on this server (the district shapes are saved into one with scripts/fetch-districts.js; see the README)";

/** When the district shapes were downloaded into the local copy (#102): sync_state
 * fetched_at_districts, written by scripts/fetch-districts.js; not fetched when absent. */
export async function districtsFetchedAt(): Promise<string | typeof FRESHNESS_NOT_FETCHED> {
  return syncedAtWithZone((await getSyncState())?.fetched_at_districts) ?? FRESHNESS_NOT_FETCHED;
}

/** What about_data says for the nyassembly.gov source when there is no local copy to hold it. */
export const ASSEMBLY_UNAVAILABLE_REASON =
  "no local copy on this server; the nightly build reads Assembly votes and memos into one " +
  "(scripts/fetch-assembly-bills.js), never when asked";

/**
 * When the local copy last read a bill page on nyassembly.gov, for about_data's `nyassembly`
 * source (#95, #96): the latest read time; "not fetched yet" when it has read none.
 */
export async function assemblyReadAt(): Promise<string | { readonly notFetched: true } | null> {
  return (await assemblyLastReadAt()) ?? FRESHNESS_NOT_FETCHED;
}

/** What about_data says for the Assembly floor transcripts when there is no local copy. */
export const ASSEMBLY_TRANSCRIPTS_UNAVAILABLE_REASON =
  "no local copy on this server (Assembly floor transcripts come only from a copy built with scripts/fetch-assembly-transcripts.js)";

/** When the local copy last read the Assembly's floor transcripts (#97): sync_state
 * fetched_at_assembly_transcripts, written by scripts/fetch-assembly-transcripts.js; null when
 * the copy has none. */
export async function assemblyTranscriptsReadAt(): Promise<string | null> {
  return syncedAtWithZone((await getSyncState())?.fetched_at_assembly_transcripts);
}

/** What about_data says for the machine transcripts when there is no local copy (#199). */
export const MACHINE_TRANSCRIPTS_UNAVAILABLE_REASON =
  "no local copy on this server (machine transcripts are imported into one with scripts/import-machine-transcripts.js; see docs/machine-transcripts.md)";

/** What about_data says for the Assembly's captions when there is no local copy (#183). */
export const ASSEMBLY_CAPTIONS_UNAVAILABLE_REASON =
  "no local copy on this server (the Assembly's video captions are loaded into one with scripts/import-assembly-captions.js; see docs/assembly-captions.md)";

/** What about_data says for the copy of nyassembly.gov when there is no local copy at all. */
export const ASSEMBLY_SITE_UNAVAILABLE_REASON =
  "no local copy on this server (the nightly build fills the nyassembly.gov tables with scripts/fetch-assembly-site.js, never when asked; see the README)";

/**
 * How current the copy of nyassembly.gov is, for about_data's `assembly-site` source (#98, #99,
 * #100): the oldest of the dates its parts were last read whole (sync_state
 * fetched_at_assembly_<part>, scripts/lib/assembly-site-store.js), so every part read is at least that
 * current. Parts never read are left out; not fetched when none was.
 */
export async function assemblySiteReadAt(): Promise<string | typeof FRESHNESS_NOT_FETCHED> {
  const state = (await getSyncState()) ?? {};
  // Only the site's parts: fetched_at_assembly_bills and _transcripts belong to the other
  // Assembly sources (#95, #97).
  const dates = ASSEMBLY_SITE_PARTS.map((part) => state[siteFetchedAtKey(part)])
    .filter((v): v is string => Boolean(v))
    .map((v) => syncedAtWithZone(v))
    .filter((v): v is string => Boolean(v) && !Number.isNaN(Date.parse(v as string)));
  if (dates.length === 0) return FRESHNESS_NOT_FETCHED;
  return dates.reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
}

/** The shared tools for a server with or without an API key and a local corpus. Sources this
 * server cannot reach are passed as unavailableSources (shared module 1.3.7), so about_data
 * never says live data is fetched when there is no key. `dataSourcesText` is for tests. */
export function betanycTools(ctx: { hasKey: boolean; hasCorpus: boolean; dataSourcesText?: string }) {
  const unavailable: Record<string, string> = {
    ...(ctx.hasKey ? {} : { live: LIVE_UNAVAILABLE_REASON }),
    ...(ctx.hasCorpus ? {} : {
      corpus: CORPUS_UNAVAILABLE_REASON, districts: DISTRICTS_UNAVAILABLE_REASON, lobbying: LOBBYING_UNAVAILABLE_REASON,
      nyassembly: ASSEMBLY_UNAVAILABLE_REASON, "assembly-transcripts": ASSEMBLY_TRANSCRIPTS_UNAVAILABLE_REASON,
      "assembly-site": ASSEMBLY_SITE_UNAVAILABLE_REASON, "machine-transcripts": MACHINE_TRANSCRIPTS_UNAVAILABLE_REASON,
      "assembly-captions": ASSEMBLY_CAPTIONS_UNAVAILABLE_REASON,
      "executive-orders": STATE_SITES_UNAVAILABLE_REASON, "governor-news": STATE_SITES_UNAVAILABLE_REASON, "assembly-news": STATE_SITES_UNAVAILABLE_REASON, "state-holidays": STATE_SITES_UNAVAILABLE_REASON,
    }),
  };
  return createBetanycTools({
    serverName: "nys-openlegislation-mcp",
    version: PACKAGE_VERSION,
    repoUrl: "https://github.com/BetaNYC/nys-openlegislation-mcp",
    whatsChangedPath: new URL("../WHATS-CHANGED.md", import.meta.url),
    dataSourcesPath: new URL("../DATA-SOURCES.json", import.meta.url),
    ...(ctx.dataSourcesText !== undefined ? { dataSourcesText: ctx.dataSourcesText } : {}),
    freshness: {
      corpus_synced: corpusSyncedAt,
      districts_fetched: districtsFetchedAt,
      assembly_read: assemblyReadAt,
      assembly_transcripts_read: assemblyTranscriptsReadAt,
      assembly_site_read: assemblySiteReadAt,
      // When machine transcripts were last imported into the copy (#199); "not fetched" when never.
      machine_transcripts_imported: async () => (await machineImportedAt()) ?? FRESHNESS_NOT_FETCHED,
      // When the Assembly's captions were last loaded into the copy (#183); "not fetched" when never.
      assembly_captions_imported: async () => (await captionsImportedAt()) ?? FRESHNESS_NOT_FETCHED,
      // When the lobbying copy was downloaded; "not fetched" when it never was on this machine.
      executive_orders_read: async () => (await ordersReadAt()) ?? FRESHNESS_NOT_FETCHED,
      governor_news_read: async () => (await governorNewsReadAt()) ?? FRESHNESS_NOT_FETCHED,
      assembly_news_read: async () => (await assemblyNewsReadAt()) ?? FRESHNESS_NOT_FETCHED,
      state_holidays_read: async () => (await holidaysReadAt()) ?? FRESHNESS_NOT_FETCHED,
      lobbying_downloaded: async () => (await lobbyingDownloadedAt()) ?? FRESHNESS_NOT_FETCHED,
    },
    ...(Object.keys(unavailable).length ? { unavailableSources: unavailable } : {}),
  });
}

/** This process's shared tools. index.ts treats an empty key as no key, and so does this. */
export const betanyc = betanycTools({
  hasKey: Boolean(process.env.NYS_LEGISLATION_API_KEY),
  hasCorpus: hasLocalCorpus(),
});

/** The server's MCP instructions: what it covers, then the shared module's own. */
export const SERVER_INSTRUCTIONS =
  "New York State legislation, laws, members, committees, calendars, agendas and transcripts, " +
  "from the New York State Senate's Open Legislation API, by BetaNYC. " +
  // Said once here rather than in each tool's description (#42).
  "A session year is the odd year a two-year session starts: the 2025 session covers 2025 and 2026. " +
  "Search terms use ElasticSearch syntax: AND, OR, NOT, \"phrase quotes\", wildcards (environ*) and " +
  "fields (title:\"climate\" AND sponsor:Krueger). " +
  "Lists take limit (each tool gives its default and maximum) and offset, the number of results to skip; " +
  "each list answer says which results it shows and the offset for the next page. " +
  // #76: said once here for the four tools with long text.
  "Long text comes in parts: pass betanyc.text_page.next_text_offset as text_offset for the next. " +
  "Every data answer ends with its source, a link and how current it is. " +
  BETANYC_INSTRUCTIONS;

/** The Open Legislation tools. Each can call the live API (when the local copy has no answer,
 * or always, for the live-only tools), so each is open-world. */
const DOMAIN_TOOLS: Tool[] = [
  // ── Bills ─────────────────────────────────────────────────────────────────
  {
    name: "search_bills",
    description:
      "Search NYS bills and resolutions by keyword (ElasticSearch syntax). " +
      "The Senate's search matches any unquoted word, so put a phrase in double quotes; a hyphenated word such as e-commerce is one phrase; a leading - means NOT. " +
      "A local copy, if any, answers first, searching titles, summaries and sponsor names only, and says " +
      "how it read the term; otherwise the Senate's search covers whole bills, full text included.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        term: { type: "string", description: "Search term, phrases in double quotes: \"congestion pricing\"" },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Omit to search all sessions (all sessions in the local corpus, when it answers).",
        },
        limit: { type: "number", description: "Max results (default 25, max 100)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["term"],
    },
  },
  {
    name: "get_bill",
    description:
      "Get a specific NYS bill by print number and session year. " +
      "Gives status, sponsor, summary, actions, amendments, the active version's memo, Senate vote counts; text only with full_text. An Assembly bill's memo is from nyassembly.gov if the local copy has it, else betanyc.note links it.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        print_no: {
          type: "string",
          description: "Bill print number, e.g. 'S1234' or 'A5678'",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        full_text: {
          type: "boolean",
          description: "true: the active version's text instead of the record (default false)",
        },
        text_offset: {
          type: "number",
          description: "With full_text: where the text part starts (default 0)",
        },
        memo_offset: { type: "number", description: "Gives only the sponsor's memo, from this character" },
      },
      required: ["print_no"],
    },
  },
  {
    name: "list_bills",
    description:
      "List the bills in a NYS legislative session year. Live, earliest published first (the API's order); " +
      "from the local copy, newest published first. Each answer says whose order it is. " +
      "With committee and chamber: the bills now in, or held in, that committee, latest move first.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        committee: { type: "string", description: "Committee name, e.g. Codes; needs chamber" },
        chamber: { type: "string", enum: ["senate", "assembly"], description: "The committee's house" },
        limit: { type: "number", description: "Max results (default 25, max 500)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },
  {
    name: "get_bill_votes",
    description:
      "Get the Senate committee and floor votes on a NYS bill, members grouped by vote code (AYE, NAY, EXC, etc.), " +
      "plus Assembly votes from nyassembly.gov if the local copy has them (chamber ASSEMBLY, site codes); " +
      "else betanyc.note links them. An empty list is not \"no votes\".",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        print_no: {
          type: "string",
          description: "Bill print number, e.g. 'S1234'",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
      },
      required: ["print_no"],
    },
  },
  {
    name: "get_bill_updates",
    description:
      "Get a feed of bill changes within a date range — useful for tracking what was introduced, " +
      "amended, or acted on during a specific period.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "Start datetime, ISO-8601 format: 'YYYY-MM-DDTHH:MM:SS' (e.g. '2025-01-01T00:00:00')",
        },
        to: {
          type: "string",
          description: "End datetime, ISO-8601 format: 'YYYY-MM-DDTHH:MM:SS'",
        },
        limit: { type: "number", description: "Max results (default 50, max 500)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["from", "to"],
    },
  },

  // ── Laws ──────────────────────────────────────────────────────────────────
  {
    name: "list_laws",
    description:
      "List the law bodies in the API: the State's Consolidated Laws, unconsolidated laws, court acts, " +
      "the Senate and Assembly rules, and the State Constitution. Returns law IDs, names and types. " +
      "New York City's Administrative Code is not among them.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {},
    },
  },
  {
    name: "get_law_tree",
    description:
      "Get the hierarchical table of contents for a specific NYS law body, such as the State Constitution (law_id CNS). " +
      "Law IDs come from list_laws. " +
      "Returns the document tree with titles and location IDs for each section. " +
      "Big laws show top levels; open a node with betanyc.documents_not_shown by its location_id.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        law_id: {
          type: "string",
          description: "Law body ID, e.g. 'EDN'",
        },
        location_id: {
          type: "string",
          description: "Start at this document, e.g. 'A125' (default: the top)",
        },
        depth: {
          type: "number",
          description: "Levels to show (default: as many as fit)",
        },
      },
      required: ["law_id"],
    },
  },
  {
    name: "get_law_section",
    description:
      "Get the text of a specific section within an NYS law body, such as the State Constitution (law_id CNS; Article I, section 19 is A1S19). " +
      "Use get_law_tree to find the location ID for the section you need. " +
      "The record's nysenate_url is a verified citation link for SECTION and ARTICLE " +
      "documents and null for other types: cite it when present, never build one by hand. " +
      "The \\n markers in the text are the Senate's own line breaks, passed on as sent.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        law_id: {
          type: "string",
          description: "Law body identifier, e.g. 'EDN'",
        },
        location_id: {
          type: "string",
          description: "Section location ID from the law tree, e.g. 'A1S1' or '701'",
        },
        text_offset: {
          type: "number",
          description: "Where the text part starts (default 0)",
        },
      },
      required: ["law_id", "location_id"],
    },
  },

  // ── Members ───────────────────────────────────────────────────────────────
  {
    name: "list_members",
    description:
      "List Senate or Assembly members for a session, or who held a district, as summaries: " +
      "ID, names, district, sessions served, incumbent (if current; false: left; betanyc.left_out says when the record lacks it). Contact: get_member.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Which chamber to list (senate or assembly)",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        district: { type: "number", description: "Who held this district, oldest first" },
        limit: { type: "number", description: "Max results (default 100, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["chamber"],
    },
  },
  {
    name: "get_member",
    description:
      "Get a specific NYS legislator by their member ID. " +
      "Live, returns the member's full and short name, district, chamber, sessions served and, under " +
      "person, name parts and an email address; the API has no party, phone or office address. " +
      "Notes when the record is from another session. " +
      "Errors if the member sits in the other chamber from `chamber`.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        member_id: {
          type: "number",
          description: "Numeric member ID (from list_members or search_members)",
        },
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Which chamber the member belongs to",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
      },
      required: ["member_id", "chamber"],
    },
  },
  {
    name: "get_member_bills",
    description:
      "Bills a member sponsored, co-sponsored, multi-sponsored (Assembly) or voted on in a session, with status and link. " +
      "Role voter is the member's voting record: how they voted on each bill, in committee and on the floor. " +
      "Co- and multi-sponsors, and senators' votes, need the live API.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        member_id: { type: "number", description: "Member ID (list_members, search_members)" },
        chamber: { type: "string", enum: ["senate", "assembly"] },
        session_year: { type: "number", description: "Session year (odd year, e.g. 2025). Defaults to the current session." },
        role: { type: "string", enum: ["sponsor", "cosponsor", "multisponsor", "voter"], description: "Default sponsor" },
        vote: { type: "string", enum: ["aye", "nay", "excused", "absent", "abstained"], description: "With role voter: only bills with this vote" },
        include_resolutions: { type: "boolean", description: "Default false" },
        limit: { type: "number", description: "Max results (default 25, max 100; voter: 10, max 25)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["member_id", "chamber"],
    },
  },
  {
    name: "get_member_profile",
    description:
      "One member in one call: names, seats and sessions served, committees, counts of bills sponsored and co-sponsored, and links. Each part names its source.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        member_id: { type: "number", description: "Member ID (list_members, search_members)" },
        chamber: { type: "string", enum: ["senate", "assembly"] },
        session_year: { type: "number", description: "Session year (odd year, e.g. 2025). Defaults to the current session." },
      },
      required: ["member_id", "chamber"],
    },
  },
  {
    name: "search_remarks",
    description:
      "What a member said: their own turns in Senate floor and hearing transcripts (Assembly floor: local copy), " +
      "optionally on a topic, as passages with the transcript to open.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        member_id: { type: "number", description: "Member ID (list_members, search_members)" },
        chamber: { type: "string", enum: ["senate", "assembly"] },
        session_year: { type: "number", description: "Session year (odd year, e.g. 2025). Defaults to the current session." },
        topic: { type: "string", description: "Words every passage holds" },
        kind: { type: "string", enum: ["floor", "hearing"], description: "Default both" },
        until: { type: "string", description: "Last day, YYYY-MM-DD" },
        limit: { type: "number", description: "Max results (default 10, max 25)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["member_id", "chamber"],
    },
  },
  {
    name: "search_members",
    description:
      "Search for NYS legislators by name. Every result carries `chamber`, and `fullName` where known " +
      "(a local member who never sponsored a bill has none), so similar names can be " +
      "told apart. Optionally filter by chamber or session year. " +
      "A local copy, when present, matches short and full names; the live API also takes field queries such as 'districtCode:20'.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        term: { type: "string", description: "Name or keyword to search" },
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Filter by chamber (optional)",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        limit: { type: "number", description: "Max results (default 25, max 100)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["term"],
    },
  },

  // ── Committees ────────────────────────────────────────────────────────────
  {
    name: "list_committees",
    description:
      "List a chamber's committees for a session year. Assembly: current ones, from BetaNYC's copy of nyassembly.gov.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Which chamber's committees to list",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        limit: { type: "number", description: "Max results (default 100, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["chamber"],
    },
  },
  {
    name: "get_committee",
    description:
      "Get a committee: chair, members, Senate schedule. Assembly: from BetaNYC's copy of nyassembly.gov.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        committee_name: {
          type: "string",
          description: "Full committee name, e.g. 'Finance', 'Codes', 'Health'",
        },
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Which chamber the committee belongs to",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
      },
      required: ["committee_name", "chamber"],
    },
  },
  {
    name: "get_committee_meetings",
    description:
      "List a committee's meetings in a session, earliest first. Senate bills and votes: get_agenda " +
      "with agendaId. Assembly: agendas and hearings BetaNYC kept from nyassembly.gov.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        committee_name: {
          type: "string",
          description: "Full committee name, e.g. 'Finance'",
        },
        chamber: {
          type: "string",
          enum: ["senate", "assembly"],
          description: "Which chamber the committee belongs to",
        },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        limit: { type: "number", description: "Max results (default 25, max 100)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["committee_name", "chamber"],
    },
  },

  // ── Schedule ──────────────────────────────────────────────────────────────
  {
    name: "get_legislature_schedule",
    description:
      "Days ahead or past: session days, public hearings (both chambers), Senate committee meetings, Assembly " +
      "agendas and floor calendars. From BetaNYC's copy. One date: is the Legislature in session?",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        date: { type: "string", description: "First day, YYYY-MM-DD (default today)" },
        days: { type: "number", description: "Days from date (default 14, max 31; 1 for one day)" },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },

  // ── Calendars ─────────────────────────────────────────────────────────────
  {
    name: "list_calendars",
    description:
      "List Senate floor calendars for a given year. " +
      "Floor calendars show which bills are scheduled for floor votes.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Calendar year (e.g. 2025). Defaults to current year.",
        },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },
  {
    name: "get_calendar",
    description:
      "Get a specific Senate floor calendar by year and calendar number. " +
      "Returns active lists and supplemental calendars showing bills scheduled for floor votes. Too big: see betanyc.cut.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Calendar year (e.g. 2025)",
        },
        calendar_no: {
          type: "number",
          description: "Calendar number within the year",
        },
        section: { type: "string", description: "One section, e.g. THIRD_READING or active_list" },
        offset: { type: "number", description: "Entries to skip per list" },
      },
      required: ["year", "calendar_no"],
    },
  },

  // ── Agendas ───────────────────────────────────────────────────────────────
  {
    name: "list_agendas",
    description:
      "List Senate committee agendas for a year (no Assembly ones). Rows are summaries; get_agenda has the bills.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Calendar year (e.g. 2025). Defaults to current year.",
        },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },
  {
    name: "get_agenda",
    description:
      "Get a specific Senate committee agenda by year and agenda number. " +
      "Returns committee meetings, bills considered, and the Senate committees' vote records. Too big: see betanyc.cut.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Calendar year (e.g. 2025)",
        },
        agenda_no: {
          type: "number",
          description: "Agenda number within the year",
        },
        committee: { type: "string", description: "One committee, e.g. Judiciary" },
        offset: { type: "number", description: "Bills and votes to skip per list" },
      },
      required: ["year", "agenda_no"],
    },
  },

  // ── Transcripts ───────────────────────────────────────────────────────────
  {
    name: "list_floor_transcripts",
    description:
      "List floor transcripts for a year: Senate, or Assembly from a local copy.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Year of the transcripts (e.g. 2025). Defaults to current year.",
        },
        chamber: { type: "string", enum: ["senate", "assembly"] },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },
  {
    name: "get_floor_transcript",
    description:
      "Get one floor transcript; date_time from list_floor_transcripts.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        date_time: {
          type: "string",
          description: "Senate: 'YYYY-MM-DDTHH:MM:SS'. Assembly: 'YYYY-MM-DD'",
        },
        chamber: { type: "string", enum: ["senate", "assembly"] },
        text_offset: {
          type: "number",
          description: "Where the text part starts (default 0)",
        },
      },
      required: ["date_time"],
    },
  },
  {
    name: "list_hearing_transcripts",
    description:
      "List public hearing transcripts for a year. Most Assembly hearings are not in the API.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: {
          type: "number",
          description: "Year of the transcripts (e.g. 2025). Defaults to current year.",
        },
        limit: { type: "number", description: "Max results (default 50, max 200)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
    },
  },
  {
    name: "get_hearing_transcript",
    description:
      "Get one NYS Senate public hearing transcript; filename from list_hearing_transcripts.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        filename: {
          type: "string",
          description: "Filename or id, from list_hearing_transcripts",
        },
        text_offset: {
          type: "number",
          description: "Where the text part starts (default 0)",
        },
      },
      required: ["filename"],
    },
  },

  // ── Lobbying (COELIG open data, local copy only; #101) ──────────────────────
  {
    name: "get_bill_lobbying",
    description:
      "Who registered to lobby on a NYS bill: lobbyist, client, people lobbied and contract period, from COELIG's " +
      "lobbyist registrations on data.ny.gov (se5j-cmbb), 2019 on. Local copy only. Filings that describe a topic " +
      "in words, not a bill number, are not found, so an empty answer is not \"no one lobbied\".",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        print_no: { type: "string", description: "Bill print number, e.g. 'S4265' or 'A1234'; any version matches" },
        session_year: {
          type: "number",
          description: "Session year (odd year, e.g. 2025). Defaults to the current session.",
        },
        limit: { type: "number", description: "Max filings (default 20, max 50)" },
        offset: { type: "number", description: "Filings to skip (default 0)" },
      },
      required: ["print_no"],
    },
  },

  // ── The Governor and State holidays (local copy only; #297, #298, #300) ─────
  {
    name: "find_executive_orders",
    description:
      "New York governors' executive orders from governor.ny.gov: search by words, or read one by number with its full text " +
      "and the orders that extend it. Every order of Governor Hochul; of earlier governors, only those her site lists (title and PDF link).",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        term: { type: "string", description: "Words that must all be there, or a phrase in double quotes" },
        number: { type: "string", description: "An order's number, e.g. '62' or '65.3'" },
        governor: { type: "string", description: "Governor's name; numbers start over with each" },
        from: { type: "string", description: "From this date (YYYY-MM-DD)" },
        to: { type: "string", description: "To this date (YYYY-MM-DD)" },
        limit: { type: "number", description: "Max orders (default 20, max 50)" },
        offset: { type: "number", description: "Orders to skip (default 0)" },
        text_offset: { type: "number", description: "With number: where the text part starts (default 0)" },
      },
    },
  },
  {
    name: "search_state_news",
    description:
      "News from the New York Governor (governor.ny.gov: press releases, statements) and the State Assembly (nyassembly.gov: " +
      "Speaker's press, committee posts, hearing notices), newest first: search by words and dates, or read one by url. " +
      "Not the Senate's: its site does not let programs read it, and the answer links to it.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        term: { type: "string", description: "Words that must all be there, or a phrase in double quotes" },
        source: { type: "string", enum: ["governor", "assembly", "senate"], description: "Default: governor and assembly" },
        from: { type: "string", description: "From this date (YYYY-MM-DD)" },
        to: { type: "string", description: "To this date (YYYY-MM-DD)" },
        type: { type: "string", description: "The item's label, e.g. 'Press Release', 'Statement' or 'Committee'" },
        language: { type: "string", description: "Language code, e.g. 'en' or 'es'" },
        url: { type: "string", description: "Read this item (a url from a result)" },
        limit: { type: "number", description: "Max items (default 20, max 50)" },
        offset: { type: "number", description: "Items to skip (default 0)" },
        text_offset: { type: "number", description: "With url: where the text part starts (default 0)" },
      },
    },
  },
  {
    name: "get_state_holidays",
    description:
      "New York State holidays by year, or whether a date is one, from the Department of Civil Service's calendar for " +
      "State employees (Executive Branch), with its footnotes. Not the Legislature's, the City's or schools' calendar.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        year: { type: "number", description: "Calendar year (default this year)" },
        date: { type: "string", description: "One day (YYYY-MM-DD)" },
      },
    },
  },

  {
    name: "find_bill_discussion",
    description:
      "What was said about a bill, by its Senate or Assembly number: passages from Senate floor and hearing " +
      "transcripts, and links to the Assembly floor transcripts and video where it was taken up. Video links: find_bill_video.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        print_no: { type: "string", description: "Senate or Assembly print number, e.g. S6953 or A11560" },
        session_year: { type: "number", description: "Session year (odd year, e.g. 2025). Defaults to current session." },
      },
      required: ["print_no"],
    },
  },

  // ── Video finder (#123) ───────────────────────────────────────────────────
  {
    name: "find_bill_video",
    description:
      "Where a bill came up in either house, by its Senate or Assembly number, with video: each committee meeting, floor session and hearing, oldest " +
      "first, with date, place, the record and a video link (time-stamped where known) or where the video lives. " +
      "Senate floor sessions list moments: where the bill was read in the transcript (page:line, status, vote, speakers, video link at that second where sure).",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        print_no: { type: "string", description: "Senate or Assembly print number, e.g. S6953 or A11560" },
        session_year: { type: "number", description: "Session year (odd year, e.g. 2025). Defaults to current session." },
        offset: { type: "number", description: "Events to skip" },
      },
      required: ["print_no"],
    },
  },
  {
    name: "find_video_by_date",
    description:
      "One day's floor sessions, committee meetings and hearings in both chambers, each with its record and video link, or where the video lives.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        date: { type: "string", description: "The day, YYYY-MM-DD" },
        chamber: { type: "string", enum: ["senate", "assembly"], description: "One chamber only (optional)" },
        kind: { type: "string", enum: ["floor_session", "committee_meeting", "public_hearing"], description: "One kind only (optional)" },
      },
      required: ["date"],
    },
  },

  // ── Updates ───────────────────────────────────────────────────────────────
  {
    name: "get_updates",
    description:
      "Get updates across NYS Open Legislation content types for a date range; content_type picks one: bills, agendas, calendars, laws.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "Start datetime, ISO-8601: 'YYYY-MM-DDTHH:MM:SS'",
        },
        to: {
          type: "string",
          description: "End datetime, ISO-8601: 'YYYY-MM-DDTHH:MM:SS'",
        },
        type: {
          type: "string",
          enum: ["processed", "published"],
          description:
            "Which time the range filters on: 'processed' (by Open Legislation) or 'published' (by the source); not a content filter (optional)",
        },
        content_type: {
          type: "string",
          enum: ["bills", "agendas", "calendars", "laws"],
          description: "Restrict results to one content type (optional)",
        },
        limit: { type: "number", description: "Max results (default 50, max 500)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["from", "to"],
    },
  },

  // ── Search ────────────────────────────────────────────────────────────────
  {
    name: "search",
    description:
      "Full-text search within one NYS Open Legislation content type. " +
      "Supported types: bills, laws, agendas, calendars, transcripts, hearings. " +
      "Resolutions are under type 'bills'; the State Constitution (law_id CNS) is under type 'laws'. " +
      "Results of type laws carry nysenate_url (SECTION and ARTICLE only, otherwise null).",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        term: {
          type: "string",
          description: "Unquoted words match any of them; quote a phrase (e.g. '\"minimum wage\"', 'climate AND emissions', 'title:\"housing\"')",
        },
        type: {
          type: "string",
          description:
            "Content type (default bills)",
          enum: ["bills", "laws", "agendas", "calendars", "transcripts", "hearings"],
        },
        session_year: {
          type: "number",
          description:
            "Bills: session year (odd year, e.g. 2025). Agendas, calendars, transcripts, hearings: calendar year. Not for laws.",
        },
        limit: { type: "number", description: "Max results (default 25, max 100)" },
        offset: { type: "number", description: "Results to skip (default 0)" },
      },
      required: ["term"],
    },
  },
  // ── Districts (#102) ──────────────────────────────────────────────────────
  {
    name: "find_district",
    description:
      "Which NYS Senate and Assembly districts hold a point (lat and lon; no address lookup), " +
      "from the State's district shapes in the local copy (current plan only). Gives each seat's members from " +
      "the Senate's data and the State layer's name, party, office and edit date; says when they disagree and which is older.",
    inputSchema: {
      additionalProperties: false,
      type: "object",
      properties: {
        lat: { type: "number", description: "Latitude in degrees, e.g. 40.7128" },
        lon: { type: "number", description: "Longitude in degrees, e.g. -74.006" },
      },
      required: ["lat", "lon"],
    },
  },
];

/** Tools that answer only from this machine's files, never the network: find_district (#102),
 * get_bill_lobbying (#101), and the Governor's pages, State news and State holidays (#301). */
export const LOCAL_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "find_district", "get_bill_lobbying", "find_executive_orders", "search_state_news", "get_state_holidays",
]);

/** Every tool, annotated (shared module 1.5.2): all only read (readOnlyHint), the Open Legislation
 * tools may call the live API (openWorldHint true; find_district and get_bill_lobbying read the local copy only, false), and the three shared tools, which answer from
 * this repo's own files, carry their own annotations. annotateTools throws at startup on a gap. */
export const TOOLS: Tool[] = annotateTools(
  [
    ...DOMAIN_TOOLS,
    // What changed in this server, who built it, and where its data comes from (BetaNYC standard tools).
    ...betanyc.tools,
  ],
  // find_district and get_bill_lobbying read only the local copy, so they are not open-world.
  Object.fromEntries(DOMAIN_TOOLS.map((t) => [t.name, !LOCAL_ONLY_TOOLS.has(t.name)])),
);

/**
 * Parse tool arguments against a strict schema.
 *
 * On an unrecognized key, names the offending parameter *and* the ones this
 * specific tool does accept, so the caller can correct the call rather than
 * guess again. (House style borrowed from nyc-checkbook-mcp's
 * `VENDOR_NAME_UNSUPPORTED_MESSAGE`: name the limitation, then the alternatives.)
 */
/** A bad value in plain words, where the schema gives no sentence of its own (zod's own words are
 * "Invalid input: expected string, received undefined"). */
const plainError: z.core.$ZodErrorMap = (issue) => {
  const got = issue.input === null ? "null" : Array.isArray(issue.input) ? "array" : typeof issue.input;
  if (issue.code === "invalid_type") return issue.input === undefined ? "Required" : `Expected ${issue.expected}, received ${got}`;
  if (issue.code !== "invalid_value") return undefined;
  const options = issue.values.map((v) => `'${String(v)}'`).join(" | ");
  if (issue.input === undefined) return "Required";
  return got === "string" ? `Invalid enum value. Expected ${options}, received '${issue.input}'` : `Expected ${options}, received ${got}`;
};

/** An unknown parameter: the message names the tool, the parameter and what the tool accepts,
 * and handlers.ts passes it on as is. */
export class ParseArgsError extends Error {
  override name = "ParseArgsError";
}

export function parseArgs<T extends z.ZodRawShape>(
  toolName: string,
  shape: T,
  args: unknown
): z.output<z.ZodObject<T>> {
  const parsed = z.object(shape).strict().safeParse(args ?? {}, { error: plainError });
  if (parsed.success) return parsed.data;
  const unknownKeys = parsed.error.issues.flatMap((issue) =>
    issue.code === "unrecognized_keys" ? issue.keys : []
  );
  if (unknownKeys.length === 0) throw parsed.error;
  const accepted = Object.keys(shape);
  throw new ParseArgsError(
    `${toolName} does not accept ${unknownKeys.map((k) => `'${k}'`).join(", ")}. ` +
      "Unrecognized parameters are rejected rather than ignored, because silently " +
      "dropping a filter returns real data that answers a different question. " +
      (accepted.length
        ? `${toolName} accepts: ${accepted.join(", ")}.`
        : `${toolName} accepts no parameters.`)
  );
}
