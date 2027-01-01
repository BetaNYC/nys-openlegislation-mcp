import { apiFetch, buildUrl, type ApiKey, type PaginatedResult } from "./api.js";
import { billSearchPath } from "./bills.js";
import { withNysenateUrl } from "./laws.js";
import { acrossLines } from "./searchTerms.js";

// ─── Types ────────────────────────────────────────────────────────────────────

export type SearchResult = {
  result: unknown;
  rank: number;
  highlights?: Record<string, string[]>;
};

/**
 * Content types that the NYS Open Legislation API exposes a `/{type}/search`
 * endpoint for. There is NO unified `/search` endpoint — search is per content
 * type. Verified against the live API (2026-06-18).
 *
 * Note: `resolutions` are searched through `/bills/search` (they share the bill
 * index), so there is no standalone `/resolutions/search` endpoint.
 */
export const SEARCHABLE_TYPES = [
  "bills",
  "laws",
  "agendas",
  "calendars",
  "transcripts",
  "hearings",
] as const;

export type SearchableType = (typeof SEARCHABLE_TYPES)[number];

/** Default content type when the caller does not specify one. */
export const DEFAULT_SEARCH_TYPE: SearchableType = "bills";

export function isSearchableType(value: string): value is SearchableType {
  return (SEARCHABLE_TYPES as readonly string[]).includes(value);
}

/** Types whose search takes a calendar year in the path, /{type}/{year}/search (#59):
 * agendas.html ("Search all agendas in a calendar year"), calendars.html ("Search within a
 * year"), and migration.html, which lists /transcripts/{year}/search and /hearings/{year}/search.
 * Recorded live 2026-12-09: each answers 200, and the year changes the total (agendas "Finance":
 * 2,501 in all years, 120 in 2025). */
export const YEAR_SCOPED_TYPES = ["agendas", "calendars", "transcripts", "hearings"] as const;

/** Thrown when a search is given a filter its type cannot apply, rather than dropping it (#59). */
export class SearchFilterError extends Error {
  override name = "SearchFilterError";
}

/** The search route for a type, scoped to the year when one is given (#21, #59). */
export function searchPath(type: SearchableType, year?: number): string {
  // Bills: the session year is a PATH segment, /bills/{sessionYear}/search (#21); a `session`
  // query param is silently ignored upstream. bills.html#search-for-bills
  if (type === "bills") return billSearchPath(year);
  if (year === undefined) return `/${type}/search`;
  if ((YEAR_SCOPED_TYPES as readonly string[]).includes(type)) return `/${type}/${year}/search`;
  // Laws are not filed by year: /laws/search or /laws/{lawId}/search (laws.html). Dropping the
  // year without a word would answer a different question (#11), so it is refused.
  throw new SearchFilterError(
    `search: session_year does not apply to type "${type}". Laws are not filed by year; ` +
      "search again without session_year."
  );
}

// ─── API functions ────────────────────────────────────────────────────────────

/**
 * Full-text search within a single NYS Open Legislation content type using
 * ElasticSearch syntax.
 *
 * The upstream API has no unified `/search` endpoint; each content type has its
 * own `/{type}/search` route. This function routes `type` to the correct route.
 *
 * Supported `type` values: bills, laws, agendas, calendars, transcripts,
 * hearings. When `type` is omitted it defaults to `bills`. `resolutions` is not
 * a standalone endpoint — search resolutions via `type: "bills"`.
 *
 * Term supports:
 *   - Simple keyword: "minimum wage"
 *   - Boolean: "minimum wage AND senate"
 *   - Field-specific: "title:\"climate\" AND sponsor:Krueger"
 *   - Wildcards: "environ*"
 *
 * Throws a clear, actionable error for unsupported `type` values rather than
 * surfacing a raw upstream 404.
 */
export async function search(
  apiKey: ApiKey,
  term: string,
  type?: string,
  sessionYear?: number,
  limit = 25,
  offset = 0
): Promise<PaginatedResult<SearchResult>> {
  const contentType = type ?? DEFAULT_SEARCH_TYPE;

  if (!isSearchableType(contentType)) {
    if (contentType === "resolutions") {
      throw new Error(
        'Resolutions are not a standalone search endpoint. Search resolutions with type: "bills" ' +
          "(they share the bills index)."
      );
    }
    throw new Error(
      `Unsupported search type "${contentType}". ` +
        `Supported types: ${SEARCHABLE_TYPES.join(", ")}.`
    );
  }

  const path = searchPath(contentType, sessionYear);

  const url = buildUrl(path, apiKey, { term: contentType === "laws" ? acrossLines(term).term : term, limit, offset });
  const results = await apiFetch<PaginatedResult<SearchResult>>(url);
  if (contentType !== "laws") return results;
  // Law hits get the same verified-or-null citation link as get_law_section (issue #18).
  return {
    ...results,
    items: results.items.map((item) =>
      item.result && typeof item.result === "object"
        ? { ...item, result: withNysenateUrl(item.result) }
        : item
    ),
  };
}
