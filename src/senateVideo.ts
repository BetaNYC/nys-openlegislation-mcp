/**
 * Senate video candidates from the YouTube Data API (#123), OFF by default.
 *
 * The Open Legislation API has no video. nysenate.gov answers a script with a Cloudflare
 * challenge (its robots.txt itself was a 403 on 2026-12-13), so its pages are not read. The
 * proposed source is the YouTube Data API v3 `search.list` method
 * (https://developers.google.com/youtube/v3/docs/search/list): the videos one channel published
 * on one day. It runs only when the operator sets all three of:
 *
 *   NYS_SENATE_VIDEO=youtube
 *   YOUTUBE_API_KEY=<the operator's own key>
 *   NYS_SENATE_YOUTUBE_CHANNEL_ID=<the Senate's channel ID>   (configuration, never guessed here)
 *
 * Rules kept here: links only, never a download, never captions. One request per day asked, one
 * at a time (http.ts's queue), remembered for the life of the process only (YouTube's developer
 * policies allow storing API data for at most 30 days). Answers say YouTube is the source and
 * that these are candidates: videos the channel published that day, not a confirmed match.
 */
import { getJson } from "./http.js";

export type VideoCandidate = { url: string; title: string; published_at: string };

/** Whether the lookup is switched on, from the environment (or `env` in tests). */
export function senateVideoEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NYS_SENATE_VIDEO === "youtube" && Boolean(env.YOUTUBE_API_KEY) && Boolean(env.NYS_SENATE_YOUTUBE_CHANNEL_ID);
}

export const YOUTUBE_SOURCE_LINE =
  "Senate video candidates: from the YouTube Data API (videos the Senate's channel published that day), " +
  "links only. YouTube Terms of Service: https://www.youtube.com/t/terms";

/** New York's UTC offset on a day, as "-05:00" or "-04:00". */
export function nyOffset(date: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" })
    .formatToParts(new Date(`${date}T12:00:00Z`));
  const tz = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT-05:00";
  return tz.replace("GMT", "") || "+00:00";
}

/** The instant of midnight starting a New York day (YYYY-MM-DD), whatever the host's time zone.
 * Midnight is never inside a clock change (New York changes at 2 a.m.), so the one offset of the
 * two New York uses that gives that day's 00:00 on New York's clock is the right one. */
export function nyMidnight(date: string): Date {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  for (const off of ["-05:00", "-04:00"]) {
    const d = new Date(`${date}T00:00:00${off}`);
    const p = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
    if (`${p.year}-${p.month}-${p.day}` === date && p.hour === "00" && p.minute === "00") return d;
  }
  return new Date(`${date}T00:00:00${nyOffset(date)}`);
}

/** The next calendar day, YYYY-MM-DD. */
const nextDay = (date: string) => new Date(Date.parse(`${date}T00:00:00Z`) + 24 * 3600 * 1000).toISOString().slice(0, 10);

/** The search.list request for one New York day (the key is added by the caller): from that
 * day's midnight to the next day's, each computed on its own, so the day the clocks change is 23
 * or 25 hours long, as it is in New York (#202, M3). */
export function searchUrl(date: string, channelId: string): URL {
  const start = nyMidnight(date);
  const end = nyMidnight(nextDay(date));
  const u = new URL("https://www.googleapis.com/youtube/v3/search");
  u.searchParams.set("part", "snippet");
  u.searchParams.set("channelId", channelId);
  u.searchParams.set("type", "video");
  u.searchParams.set("order", "date");
  u.searchParams.set("maxResults", "25");
  u.searchParams.set("publishedAfter", start.toISOString());
  u.searchParams.set("publishedBefore", end.toISOString());
  return u;
}

/** The candidates in a search.list answer (items[].id.videoId, snippet.title, snippet.publishedAt). */
export function candidatesOf(body: unknown): VideoCandidate[] {
  const items = (body as { items?: unknown[] })?.items;
  if (!Array.isArray(items)) return [];
  const out: VideoCandidate[] = [];
  for (const it of items as Array<{ id?: { videoId?: unknown }; snippet?: { title?: unknown; publishedAt?: unknown } }>) {
    const id = it?.id?.videoId;
    if (typeof id !== "string" || !/^[\w-]{6,20}$/.test(id)) continue;
    out.push({
      url: `https://www.youtube.com/watch?v=${id}`,
      title: typeof it.snippet?.title === "string" ? it.snippet.title : "",
      published_at: typeof it.snippet?.publishedAt === "string" ? it.snippet.publishedAt : "",
    });
  }
  return out;
}

const cache = new Map<string, VideoCandidate[] | null>();

/** For tests. */
export function clearSenateVideoCache(): void {
  cache.clear();
}

/**
 * The candidates for one day, or null when the lookup is off or failed (a failure is never
 * passed on with the key or YouTube's body: the answer just says no link is known).
 */
export async function senateVideoCandidates(date: string, env: NodeJS.ProcessEnv = process.env): Promise<VideoCandidate[] | null> {
  if (!senateVideoEnabled(env)) return null;
  if (cache.has(date)) return cache.get(date)!;
  const u = searchUrl(date, env.NYS_SENATE_YOUTUBE_CHANNEL_ID!);
  u.searchParams.set("key", env.YOUTUBE_API_KEY!);
  let found: VideoCandidate[] | null;
  try {
    found = candidatesOf(await getJson(u.toString()));
  } catch {
    found = null;
  }
  cache.set(date, found);
  return found;
}
