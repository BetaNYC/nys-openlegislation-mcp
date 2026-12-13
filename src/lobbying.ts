/**
 * get_bill_lobbying (#101): who registered to lobby on a bill, from COELIG's lobbyist
 * registrations on data.ny.gov, as downloaded into the local copy by scripts/fetch-lobbying.js.
 *
 * Local only: there is no live fallback. Every answer cites COELIG and the dataset ID, says
 * BetaNYC read and normalized the bill numbers (so the data is modified), and an empty answer
 * says no filing named this bill number, never that no one lobbied on it: many filings describe
 * their focus in words, not a bill number.
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { provenance, toolError, type ChangedByBetanyc } from "./betanyc-tools.js";
import { FOOTER_SEP, ANSWER_BUDGET, BUDGET_WORDS, byteLength } from "./limits.js";
import { corpusDate } from "./corpusDates.js";
import { getSyncState, localBillLobbying, localLobbyingSessions, type LobbyingRow, type LobbyingSession } from "./db.js";

export const REGISTRATIONS_ID = "se5j-cmbb";
export const BIMONTHLY_ID = "t9kf-dqbc";
export const CLIENT_ID = "qym9-xzj6";
export const DATASET_URL = (id: string) => `https://data.ny.gov/d/${id}`;
export const COELIG = "New York State Commission on Ethics and Lobbying in Government";
const SOURCE_NAME = `Lobbyist Statement of Registration: Beginning 2019 (data.ny.gov ${REGISTRATIONS_ID})`;
const FIRST_SESSION = 2019;

/** What BetaNYC did to the data (DATA-SOURCES.json, source "lobbying"). */
export const LOBBYING_CHANGES: ChangedByBetanyc = {
  kind: "modified-by-betanyc",
  detail: `a copy of COELIG's lobbyist registrations (data.ny.gov ${REGISTRATIONS_ID}) that BetaNYC downloaded, ` +
    "kept only the registrations whose focus is a State Bill and names a bill number, and grouped so each filing, " +
    "focus and party lobbied appears once; BetaNYC read the bill numbers out of COELIG's free-text focus field and " +
    "normalized them (S568-B is read as S568B, a version of S568), and matched COELIG's two-year period to a session " +
    "(2025 - 2026 is session 2025); every other value is as COELIG published it",
};

/** Why an empty answer is not "no one lobbied on this", and what is not in the copy. */
export const WORDS_NOTE =
  "Many filings describe what they lobby on in words (such as \"Environment and Utility Matters\") rather than a " +
  "bill number, and BetaNYC reads only bill numbers, so a filing about this bill that does not give its number is " +
  "not found here.";
export const REGISTRATIONS_NOTE =
  "These are lobbyist registrations, which COELIG describes as forward-looking: the lobbying a lobbyist expected to " +
  "do for a client during the two-year period, and the people or bodies it expected to lobby. They are not a record " +
  `that the lobbying happened. COELIG's bi-monthly lobbyist reports (${DATASET_URL(BIMONTHLY_ID)}) and client ` +
  `semi-annual reports (${DATASET_URL(CLIENT_ID)}) say what was done, and are not in this copy.`;
export const NO_COPY_MESSAGE =
  "get_bill_lobbying answers only from a local copy of COELIG's lobbyist registrations " +
  `(${DATASET_URL(REGISTRATIONS_ID)}), and this server has none. Build one with \`npm run fetch-lobbying\` ` +
  "(no API key needed), or look the bill up on data.ny.gov.";

/** A print number as COELIG filings write it, read the way scripts/lib/lobbying.js reads them:
 * "S568-B", "s568b", "S.568 B", "A03351" → { base: "S568", version: "B" }. Null when not a Senate
 * or Assembly bill number. */
export function normalizeBillNo(printNo: string): { base: string; version: string } | null {
  const p = printNo.replace(/[\s.\-]+/g, "").toUpperCase();
  const m = /^([SA])0*([1-9]\d{0,4})([A-Z])?$/.exec(p);
  return m ? { base: `${m[1]}${m[2]}`, version: m[3] ?? "" } : null;
}

/** COELIG's "2024-05-01T00:00:00.000" as 2024-05-01; anything else as given. */
function day(v: string | null): string | null {
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?$/.exec(v);
  return m ? m[1] : v;
}

const one = <T>(values: T[]): T | T[] | null => {
  const u = [...new Set(values.filter((v) => v !== null && v !== ""))];
  return u.length === 0 ? null : u.length === 1 ? u[0] : u;
};

/** One item per filing (form submission), its rows folded together. */
export function filingsOf(rows: LobbyingRow[]): Record<string, unknown>[] {
  const by = new Map<string, LobbyingRow[]>();
  for (const r of rows) by.set(r.form_submission_id, [...(by.get(r.form_submission_id) ?? []), r]);
  return [...by.entries()].map(([id, rs]) => {
    const people = new Map<string, { government_body: string | null; party: string | null }>();
    for (const r of rs) people.set(`${r.government_body}\u0000${r.party_name}`, { government_body: r.government_body, party: r.party_name });
    return {
      form_submission_id: id,
      principal_lobbyist: one(rs.map((r) => r.principal_lobbyist)),
      contractual_client: one(rs.map((r) => r.contractual_client)),
      beneficial_client: one(rs.map((r) => r.beneficial_client)),
      people_lobbied: [...people.values()],
      biennial_period: one(rs.map((r) => r.reporting_year)),
      contract_period: one(rs.map((r) => `${day(r.contract_start) ?? "?"} to ${day(r.contract_end) ?? "?"}`)),
      filing_type: one(rs.map((r) => r.filing_type)),
      relationship: one(rs.map((r) => r.relationship_type)),
      focus_as_filed: one(rs.map((r) => r.focus_text)),
      bill_numbers_read: one(rs.map((r) => r.print_no)),
      record_url: `https://data.ny.gov/resource/${rs[0].dataset_id}.json?form_submission_id=${encodeURIComponent(id)}`,
    };
  });
}

/** The answer: payload JSON, paging line, notes, source line. Fits ANSWER_BUDGET by dropping
 * filings from the end of the page (and says so). */
async function lobbyingAnswer(payload: Record<string, unknown>, lines: string[]): Promise<CallToolResult> {
  const state = await getSyncState().catch(() => null);
  const d = corpusDate("lobbying", state);
  const p = provenance({
    sourceName: SOURCE_NAME,
    publisher: COELIG,
    sourceUrl: DATASET_URL(REGISTRATIONS_ID),
    kind: "snapshot",
    asOf: d.asOf,
    changedByBetanyc: LOBBYING_CHANGES,
  });
  const when = d.asOf
    ? `The nightly sync does not update lobbying registrations: this copy was downloaded from data.ny.gov, or confirmed unchanged there, ${d.asOf}. To refresh it, ${d.refresh}.`
    : `The local copy does not record when its lobbying registrations were downloaded (the last download may not have finished). To refresh it, ${d.refresh}.`;
  const build = (pl: Record<string, unknown>, extra: string[] = []) =>
    `${JSON.stringify(pl, null, 2)}${FOOTER_SEP}${[...lines, ...extra, p.text, when].join("\n")}`;
  let text = build(payload);
  const items = payload.items as unknown[] | undefined;
  if (byteLength(text) > ANSWER_BUDGET && Array.isArray(items) && items.length > 1) {
    let k = items.length - 1;
    while (k > 1 && byteLength(build({ ...payload, items: items.slice(0, k) }, ["x".repeat(200)])) > ANSWER_BUDGET) k--;
    text = build({ ...payload, items: items.slice(0, k) }, [
      `Only the first ${k} of the ${items.length} filings on this page are shown, to keep the answer under ${BUDGET_WORDS}: ask with a smaller limit, or offset ${Number(payload.offset ?? 0) + k} for the next ones.`,
    ]);
  }
  return { content: [{ type: "text", text }] };
}

const sessionsLine = (ss: LobbyingSession[]) => ss.map((s) => s.session_year).join(", ") || "none";

export async function billLobbying(printNo: string, session: number, limit: number, offset: number, lowered = false): Promise<CallToolResult> {
  const bill = normalizeBillNo(printNo);
  if (!bill) {
    return toolError(`get_bill_lobbying takes a Senate or Assembly bill print number, such as S4265, A1234 or S568-B (got "${printNo}"). ` +
      "COELIG's filings name bills by these numbers.");
  }
  const sessions = await localLobbyingSessions();
  if (!sessions || sessions.length === 0) return toolError(NO_COPY_MESSAGE);
  const period = `${session} - ${session + 1}`;
  const asked = { print_no: printNo, read_as: bill.base, session_year: session, biennial_period: period };
  const datasets = {
    registrations: DATASET_URL(REGISTRATIONS_ID),
    bimonthly_reports_not_in_copy: DATASET_URL(BIMONTHLY_ID),
    client_reports_not_in_copy: DATASET_URL(CLIENT_ID),
  };
  const s = sessions.find((x) => x.session_year === session);
  if (!s) {
    const why = session < FIRST_SESSION
      ? `COELIG's registrations dataset starts with the 2019 - 2020 period, so it has nothing for session ${session}.`
      : `This copy has no lobbying registrations for session ${session} (it has sessions ${sessionsLine(sessions)}). Download them with \`npm run fetch-lobbying -- --sessions=${session}\`.`;
    return lobbyingAnswer({ ...asked, result: "session_not_in_copy", items: [], datasets }, [why]);
  }
  const found = await localBillLobbying(session, bill.base, limit, offset);
  if (!found) return toolError(NO_COPY_MESSAGE);
  const items = filingsOf(found.rows);
  const versionNote = bill.version
    ? `Filings naming any version of ${bill.base} are shown, not only ${bill.base}${bill.version}; bill_numbers_read says which version each filing named.`
    : `Filings naming any version of ${bill.base} (such as ${bill.base}A) are shown; bill_numbers_read says which version each filing named.`;
  const n = (x: number) => x.toLocaleString("en-US");
  const inWords = `In ${period}, ${n(s.rows_total - s.rows_naming_bills)} of the ${n(s.rows_total)} State Bill entries in COELIG's ` +
    "registrations (each a filing, its focus and one party lobbied) give no bill number BetaNYC could read.";
  if (found.total === 0) {
    return lobbyingAnswer({ ...asked, result: "no_filing_named_this_bill_number", filings_total: 0, items: [], datasets }, [
      `No lobbyist registration in COELIG's ${period} filings named the bill number ${bill.base} or any version of it. ` +
        "This does not mean no one lobbied on this bill.",
      WORDS_NOTE,
      inWords,
      REGISTRATIONS_NOTE,
    ]);
  }
  const last = offset + items.length;
  const paging = items.length === 0
    ? `No filings at offset ${offset}: there are ${found.total} in all. Use an offset below ${found.total}.`
    : last < found.total
      ? `Showing filings ${offset + 1}–${last} of ${found.total} (newest form submission first). For the next ${Math.min(limit, found.total - last)}, call again with offset ${last}.`
      : `Showing filings ${offset + 1}–${last} of ${found.total} (newest form submission first): the last page.`;
  return lobbyingAnswer({ ...asked, filings_total: found.total, offset, items, datasets }, [
    lowered ? `${paging} (limit lowered to ${limit}, the most this tool returns)` : paging,
    versionNote,
    REGISTRATIONS_NOTE,
    WORDS_NOTE,
  ]);
}

/** about_data's freshness hook for the "lobbying" source: when the copy was last downloaded or
 * confirmed unchanged (sync_state.fetched_at_lobbying), or null when never. */
export async function lobbyingDownloadedAt(): Promise<string | null> {
  const state = await getSyncState().catch(() => null);
  return corpusDate("lobbying", state).asOf;
}
