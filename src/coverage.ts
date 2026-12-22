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

/** Where one calendar year's answer came from. */
export type YearSource =
  | "local copy"
  | "local copy (partial)"
  | "local copy and Open Legislation API search"
  | "Open Legislation API search"
  | "local copy and Open Legislation API search (partial)"
  | "Open Legislation API search (partial)"
  | "not searched"
  | "search failed";

export type YearPlan = { year: number; local: boolean; live: boolean; gap: { missing: number; listed: number } | null };

/** What to do for each year, from the copy's coverage. `perYear` (text counts) is accepted when
 * `coverage` is absent. */
export function planYears(
  years: number[],
  local: { perYear?: Record<number, number>; coverage?: Record<number, YearCoverage> } | null,
  apiKey: ApiKey
): YearPlan[] {
  return years.map((year) => {
    const c = local?.coverage?.[year] ?? { listed: local?.perYear?.[year] ?? 0, withText: local?.perYear?.[year] ?? 0 };
    const hasText = c.withText > 0;
    const missing = Math.max(0, c.listed - c.withText);
    const gap = hasText && missing > 0 ? { missing, listed: c.listed } : null;
    return { year, local: hasText, live: Boolean(apiKey) && (!hasText || gap !== null), gap };
  });
}

/** The source of one year once the plan ran. */
export function yearSource(p: YearPlan, liveFailed: boolean): YearSource {
  if (p.local && p.live) return liveFailed ? "local copy (partial)" : "local copy and Open Legislation API search";
  if (p.local) return p.gap ? "local copy (partial)" : "local copy";
  if (p.live) return liveFailed ? "search failed" : "Open Legislation API search";
  return "not searched";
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
  return missing ? `${base} (partial)` : base;
}

/** A failed live request in a few words, never with the key or the body. */
export function failure(err: unknown): string {
  if (err instanceof UpstreamError) return err.status ? `HTTP ${err.status}` : err.kind;
  return "an error";
}
