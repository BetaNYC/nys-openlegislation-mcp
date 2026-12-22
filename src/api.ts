// Base API client for the NYS Open Legislation API v2.0
// https://legislation.nysenate.gov/static/docs/html/index.html

import { currentSessionYear as sessionClockYear } from "./sessionClock.js";
import { getJson } from "./http.js";

const BASE_URL = "https://legislation.nysenate.gov/api/3";

// ─── Caveat ──────────────────────────────────────────────────────────────────

/** The last line of every data answer, after its source line (handlers.ts `answer`). */
export const CAVEAT =
  "Bill text, status, vote records and law content are the Senate's official legislative data, " +
  "but may be corrected or amended. Verify critical information at legislation.nysenate.gov.";

// ─── Response envelope ────────────────────────────────────────────────────────

export type ApiEnvelope<T> = {
  success: boolean;
  message: string;
  responseType: string;
  result: T;
  // Present on list/search responses only. They sit on the envelope, beside
  // `result`, not inside it — see the "Response" example under "Get a listing
  // of laws": https://legislation.nysenate.gov/static/docs/html/laws.html
  total?: number;
  offsetStart?: number;
  offsetEnd?: number;
  limit?: number;
};

export type PaginatedResult<T> = {
  items: T[];
  size: number;
  /** Copied up from the envelope by `apiFetch`, so a caller can tell a full page from the last one. */
  total?: number;
  offsetStart?: number;
  offsetEnd?: number;
  limit?: number;
};

// ─── Keyless (local-only) mode ────────────────────────────────────────────────

/**
 * The API key, or null when the server was started without one.
 *
 * Since 2.3.0 the server starts in local-only mode when NYS_LEGISLATION_API_KEY
 * is absent but a local corpus exists (issue #13), so every function that used
 * to be guaranteed a key must now admit it may not have one.
 */
export type ApiKey = string | null;

/** Thrown by `buildUrl` when a live call is attempted with no API key. */
export class MissingApiKeyError extends Error {
  constructor(message: string = MISSING_API_KEY_MESSAGE) {
    super(message);
    this.name = "MissingApiKeyError";
  }
}

/**
 * Guidance returned when a live call is attempted in local-only mode.
 *
 * Named limitation first, then the exact remedy — the caller is usually a model
 * relaying this to a human who has to act on it. Deliberately not a `.env`
 * instruction: BetaNYC keeps keys in the shell profile or the MCP client's own
 * `env` block.
 */
export const MISSING_API_KEY_MESSAGE =
  "NYS_LEGISLATION_API_KEY is not set, so the server is running in local-only " +
  "mode and can serve only the offline corpus. To enable live lookups: (1) get a free key at " +
  "https://legislation.nysenate.gov/register; (2) set it where the server can " +
  'see it — `export NYS_LEGISLATION_API_KEY="your-key"` in your shell profile, ' +
  "or the `env` block of your MCP client config — and restart the server. With " +
  "the key set, `npm run sync` also refreshes the local corpus.";

// ─── Fetch helper ─────────────────────────────────────────────────────────────

/**
 * Build a request URL, or throw if there is no API key.
 *
 * Every live call in this package routes through here, which makes this the one
 * place keyless mode has to be handled: a tool with no local corpus path throws
 * automatically, and so will any tool added later. There is deliberately no
 * allowlist of "live-only tools" to keep in sync.
 */
export function buildUrl(
  path: string,
  apiKey: ApiKey,
  params: Record<string, string | number> = {}
): string {
  if (!apiKey) throw new MissingApiKeyError();
  const url = new URL(`${BASE_URL}${path}`);
  url.searchParams.set("key", apiKey);
  for (const [k, v] of Object.entries(params)) {
    // This server's `offset` counts from 0, like the local copy's SQL OFFSET; the API's counts
    // from 1 ("Position of the first item to return, starting at 1", API Conventions, Paging).
    // Passed unchanged, offset 0 and 1 were the same page and paging repeated a result (#36).
    url.searchParams.set(k, String(k === "offset" ? Number(v) + 1 : v));
  }
  return url.toString();
}

/** The API answered 200 but with `success: false`. */
export class ApiFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ApiFailureError";
  }
}

/**
 * A 200 answer that is not the API's documented envelope, or whose `result` is missing or empty
 * (#61). Building an answer from it would present nothing as data: an empty `result` once came
 * back from get_bill as a "bill" holding only a link.
 */
export class UnexpectedAnswerError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "UnexpectedAnswerError";
  }
}

/** One API request (timeout, User-Agent, pacing and retry in http.ts), unwrapped from its envelope. */
export async function apiFetch<T>(url: string): Promise<T> {
  const data = (await getJson(url)) as ApiEnvelope<T>;
  // Every JSON response has success, message, responseType and result (API Conventions,
  // "Response envelope").
  if (data === null || typeof data !== "object" || Array.isArray(data) || typeof data.success !== "boolean") {
    throw new UnexpectedAnswerError("it was not the API's usual answer");
  }
  if (!data.success) {
    throw new ApiFailureError(data.message || "no message");
  }
  const result = data.result as unknown;
  if (result === null || typeof result !== "object" || Object.keys(result).length === 0) {
    throw new UnexpectedAnswerError("it said it succeeded but held no data");
  }
  // A list's result holds `items`; an empty list is still `items: []` (API Conventions).
  if (/list$/.test(String(data.responseType ?? "")) && !Array.isArray((result as { items?: unknown }).items)) {
    throw new UnexpectedAnswerError("a list came back without its items");
  }
  // Paginated responses carry their totals on the envelope; returning only
  // `result` used to drop them, so a caller saw 25 items and no hint of 600 more.
  if (typeof data.total === "number" && data.result && typeof data.result === "object" && !Array.isArray(data.result)) {
    const { total, offsetStart, offsetEnd, limit } = data;
    return { ...data.result, total, offsetStart, offsetEnd, limit };
  }
  return data.result;
}

// ─── Shared helpers ───────────────────────────────────────────────────────────

/**
 * Current NYS legislative session year (odd-numbered year that started the 2-year session), by
 * the New York date, never the host's zone (#197): src/sessionClock.ts.
 */
export function currentSessionYear(): number {
  return sessionClockYear(new Date());
}

/** URL to a bill on the NYS Senate public website. */
export function billUrl(sessionYear: number, printNo: string): string {
  return `https://www.nysenate.gov/legislation/bills/${sessionYear}/${printNo}`;
}

/** Attach a url field to a bill object (or any object with basePrintNo/session/printNo fields). */
export function withBillUrl<T extends { basePrintNo?: string; printNo?: string; session?: number }>(
  bill: T,
  sessionYear?: number
): T & { url: string } {
  const printNo = bill.basePrintNo ?? bill.printNo ?? "";
  const year = bill.session ?? sessionYear ?? currentSessionYear();
  return { ...bill, url: billUrl(year, printNo) };
}
