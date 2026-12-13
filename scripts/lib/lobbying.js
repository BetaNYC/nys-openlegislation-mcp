/**
 * scripts/lib/lobbying.js
 *
 * Side-effect-free helpers for the lobbying download (scripts/fetch-lobbying.js, #101): which
 * COELIG dataset and columns it reads, how a filing's "Focus Identifying Number/Description" is
 * read into bill print numbers, how COELIG's "2025 - 2026" becomes session 2025, and a small
 * streaming CSV reader. Unit-tested hermetically (test/lobbying.test.js).
 *
 * The data: the New York State Commission on Ethics and Lobbying in Government (COELIG)
 * publishes "Lobbyist Statement of Registration: Beginning 2019" on data.ny.gov as se5j-cmbb
 * (https://data.ny.gov/d/se5j-cmbb). Column names below are its own field names, read from the
 * dataset's metadata (https://data.ny.gov/api/views/se5j-cmbb.json, 2026-12-13). Each row is one
 * combination of a filing's subjects, lobbyists, focuses and parties, so one filing is many
 * rows; the download asks data.ny.gov to group them (SoQL $group), so the copy holds each
 * distinct filing / focus / party once.
 *
 * Not downloaded, measured 2026-12-13: the Bi-Monthly Reports (t9kf-dqbc, about 178 million rows)
 * and Client Semi-Annual Reports (qym9-xzj6, about 76 million rows). A count of one year's
 * "State Bill" rows in t9kf-dqbc timed out after 240 s, and one 50,000-row page after 300 s.
 */

export const REGISTRATIONS_ID = "se5j-cmbb";
export const DATASET_PAGE = (id) => `https://data.ny.gov/d/${id}`;
export const METADATA_URL = (id) => `https://data.ny.gov/api/views/${id}.json`;
export const RESOURCE_CSV = (id) => `https://data.ny.gov/resource/${id}.csv`;

/** The first biennium in se5j-cmbb ("Beginning 2019"). */
export const FIRST_SESSION = 2019;

/** The columns kept, in the order they are asked for and grouped by. */
export const COLUMNS = [
  "form_submission_id",
  "reporting_year",
  "filing_type",
  "principal_lobbyist_name",
  "contractual_client_name",
  "beneficial_client_name",
  "type_of_lobbying_relationship",
  "contract_start_date",
  "contract_end_date",
  "focus_identifying_number",
  "government_body",
  "party_name",
];

/** COELIG's "Biennial Period" for a session: 2025 → "2025 - 2026" (as the dataset writes it). */
export function bienniumLabel(session) {
  return `${session} - ${session + 1}`;
}

/** The session a "Biennial Period" belongs to: "2025 - 2026" → 2025. Null when unreadable. */
export function sessionFromReportingYear(value) {
  const m = /^\s*(\d{4})\s*-\s*(\d{4})\s*$/.exec(String(value ?? ""));
  if (!m) return null;
  const start = Number(m[1]);
  return Number(m[2]) === start + 1 && start % 2 === 1 ? start : null;
}

/** Every session from 2019 to the one `now` falls in. */
export function sessionsThrough(now = new Date()) {
  const y = now.getFullYear();
  const last = y % 2 === 0 ? y - 1 : y;
  const out = [];
  for (let s = FIRST_SESSION; s <= last; s += 2) out.push(s);
  return out;
}

/** The SoQL query for one session's "State Bill" rows, grouped to distinct rows (#101). */
export function sessionQuery(session) {
  const cols = COLUMNS.join(",");
  return new URLSearchParams({
    $select: cols,
    $where: `lobbying_focus_type='State Bill' AND reporting_year='${bienniumLabel(session)}'`,
    $group: cols,
    $order: cols,
    // SODA 2.1 has no maximum $limit (dev.socrata.com/docs/queries/limit.html). The largest
    // session, 2023, grouped to 190,626 rows; the script refuses an answer that fills the limit.
    $limit: String(QUERY_LIMIT),
  });
}
export const QUERY_LIMIT = 2_000_000;

/**
 * The bill print numbers a focus text names, each as { print_no, base_print_no, version }.
 * COELIG's field is free text: "S4265", "S568-B", "A03351-B", "S5989/A8210",
 * "A678A/S3236A; A5882B/S5939B", "S854-A MRTA", or words ("Environment and Utility Matters").
 * BetaNYC reads an S or A, an optional "." or one space (capital letter only), the number
 * without leading zeros, and an amendment letter written straight after it or after a hyphen.
 * A lower-case "a 10" in prose is not read as a bill. Duplicates are dropped.
 */
const PRINT_RE = /(?<![A-Za-z0-9])(?:([SA])[.\s]?|([sa])\.?)0*(\d{1,5})(?![\d%])(?:\s*-\s*([A-Za-z])(?![A-Za-z0-9])|([A-Z])(?![A-Za-z0-9]))?(?![A-Za-z0-9])/g;

export function extractPrintNumbers(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text ?? "").matchAll(PRINT_RE)) {
    const letter = (m[1] ?? m[2]).toUpperCase();
    if (m[3] === "0" || /^0+$/.test(m[3])) continue;
    const base = `${letter}${Number(m[3])}`;
    const version = (m[4] ?? m[5] ?? "").toUpperCase();
    const print = base + version;
    if (seen.has(print)) continue;
    seen.add(print);
    out.push({ print_no: print, base_print_no: base, version });
  }
  return out;
}

/** "2024-05-01T00:00:00.000" → "2024-05-01"; anything else as given (or null when empty). */
export function dateOnly(value) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  const m = /^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.000)?$/.exec(v);
  return m ? m[1] : v;
}

/**
 * A streaming CSV reader (RFC 4180: quoted fields, "" inside quotes, line breaks inside quotes,
 * CRLF or LF). Feed it text chunks; it calls onRow(array) for each complete record, header
 * included. end() flushes the last record. Throws on a quote left open at the end.
 */
export function csvReader(onRow) {
  let field = "";
  let row = [];
  let inQuotes = false;
  let quotePending = false; // a " seen inside quotes: either the end, or the first of ""
  let any = false; // the current record has started
  const endField = () => { row.push(field); field = ""; };
  const endRow = () => { endField(); onRow(row); row = []; any = false; };
  return {
    push(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i];
        if (inQuotes) {
          if (quotePending) {
            quotePending = false;
            if (c === '"') { field += '"'; continue; }
            inQuotes = false; // the quote closed the field; fall through to read c
          } else if (c === '"') { quotePending = true; continue; }
          else { field += c; continue; }
        }
        if (c === '"' && field === "") { inQuotes = true; any = true; }
        else if (c === ",") { endField(); any = true; }
        else if (c === "\n") { if (any || field !== "" || row.length) endRow(); }
        else if (c === "\r") { /* CRLF: the \n ends the record */ }
        else { field += c; any = true; }
      }
    },
    end() {
      if (quotePending) { quotePending = false; inQuotes = false; }
      if (inQuotes) throw new Error("CSV ends inside a quoted field");
      if (any || field !== "" || row.length) endRow();
    },
  };
}
