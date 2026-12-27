/**
 * Coverage per kind and calendar year (#202, H9): which calendar years of a two-year
 * Legislature the local copy answers, which the live API must answer, and what is still missing.
 *
 * A year is answered from the local copy only when every transcript the copy lists for it has
 * text. A year with no text, or no listing at all, goes to the live API when there is a key, and
 * is named as not searched when there is none. A year with some text and some listings without
 * it is answered from both with a key (the API's hits for transcripts already found locally are
 * dropped), and from the copy, with the gap named, without one. One year's local text never
 * stops the live search for the other year.
 */
import type { ApiKey } from "./api.js";
import { UpstreamError } from "./http.js";
import type { YearCoverage } from "./db.js";
import { corpusDateFor } from "./corpusDates.js";
import { nyDate } from "./sessionClock.js";

/** Where one calendar year's answer came from. */
export type YearSource =
  | "local copy"
  | `local copy (as of ${string})`
  | "local copy (date unknown)"
  | "local copy (partial)"
  | "local copy and Open Legislation API search"
  | "Open Legislation API search"
  | "local copy and Open Legislation API search (partial)"
  | "Open Legislation API search (partial)"
  | "not searched"
  | "search failed";

export type YearPlan = {
  year: number; local: boolean; live: boolean; gap: { missing: number; listed: number } | null;
  /** For a year the copy alone answers: the copy's date when the year was not over by then
   * ("2027-01-10"), "date unknown" when the copy records none, null when the year ended first. */
  asOf?: string | null;
};

/** What to do for each year, from the copy's coverage. `perYear` (text counts) is accepted when
 * `coverage` is absent. `copyAsOf`: the New York date the copy's transcripts of this kind are
 * from (null when it records none; leave it out to skip the label): a year the copy covers is
 * complete only as of that date (#177 review). */
export function planYears(
  years: number[],
  local: { perYear?: Record<number, number>; coverage?: Record<number, YearCoverage> } | null,
  apiKey: ApiKey,
  copyAsOf?: string | null
): YearPlan[] {
  return years.map((year) => {
    const c = local?.coverage?.[year] ?? { listed: local?.perYear?.[year] ?? 0, withText: local?.perYear?.[year] ?? 0 };
    const hasText = c.withText > 0;
    const missing = Math.max(0, c.listed - c.withText);
    const gap = hasText && missing > 0 ? { missing, listed: c.listed } : null;
    const plan: YearPlan = { year, local: hasText, live: Boolean(apiKey) && (!hasText || gap !== null), gap };
    if (copyAsOf !== undefined) plan.asOf = copyAsOf === null ? "date unknown" : copyAsOf < `${year}-12-31` ? copyAsOf : null;
    return plan;
  });
}

/** The source of one year once the plan ran. */
export function yearSource(p: YearPlan, liveFailed: boolean): YearSource {
  if (p.local && p.live) return liveFailed ? "local copy (partial)" : "local copy and Open Legislation API search";
  if (p.local) return p.gap ? "local copy (partial)" : p.asOf === "date unknown" ? "local copy (date unknown)" : p.asOf ? `local copy (as of ${p.asOf})` : "local copy";
  if (p.live) return liveFailed ? "search failed" : "Open Legislation API search";
  return "not searched";
}

/** A year's source when its live search answered at least one page and then failed: the live
 * search is named (its results are in the answer) and the year is partial. */
export function partlyAnswered(src: YearSource): YearSource {
  if (src === "local copy (partial)") return "local copy and Open Legislation API search (partial)";
  if (src === "search failed") return "Open Legislation API search (partial)";
  return src;
}

/** One answer's source over all its years: "local copy", "Open Legislation API search", both
 * ("local copy and Open Legislation API search"), any of them with " (partial)" when a year or
 * part of one is missing, or "not available" when nothing answered. */
export function overallSource(sources: YearSource[]): string {
  const usedLocal = sources.some((s) => s.startsWith("local copy"));
  const usedLive = sources.some((s) => s.includes("Open Legislation API search"));
  const missing = sources.some((s) => s.endsWith("(partial)") || s === "not searched" || s === "search failed");
  if (!usedLocal && !usedLive) return "not available";
  const base = usedLocal && usedLive ? "local copy and Open Legislation API search" : usedLocal ? "local copy" : "Open Legislation API search";
  if (missing) return `${base} (partial)`;
  // A year the copy alone answers, not over by the copy's date: the oldest such date (#177 review).
  const dates = sources.map((s) => /^local copy \(as of (.+)\)$/.exec(s)?.[1]).filter((d): d is string => Boolean(d)).sort();
  const label = sources.includes("local copy (date unknown)") ? "date unknown" : dates.length ? `as of ${dates[0]}` : null;
  if (!label) return base;
  return usedLive ? `${base} (local copy ${label})` : `${base} (${label})`;
}

/** A failed live request in a few words, never with the key or the body. */
export function failure(err: unknown): string {
  if (err instanceof UpstreamError) return err.status ? `HTTP ${err.status}` : err.kind;
  return "an error";
}


/** The New York date of the copy's transcripts of one kind, or null when it records none. */
export async function copyDate(type: "floor_transcripts" | "hearing_transcripts"): Promise<string | null> {
  const d = await corpusDateFor(type);
  if (!d.asOf) return null;
  const ms = Date.parse(d.asOf);
  return Number.isNaN(ms) ? null : nyDate(new Date(ms));
}
