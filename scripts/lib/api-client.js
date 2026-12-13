/**
 * scripts/lib/api-client.js
 *
 * The one way scripts/fetch-data.js and scripts/sync.js talk to the Open Legislation API (#87).
 *
 * Built against the API's own rules, "Rate limits" in
 * https://legislation.nysenate.gov/static/docs/html/getting_started.html (from December 1, 2026:
 * 10 requests per second and at most 4 in progress, per key, with no daily quota; over the limit
 * the API answers HTTP 429 with Retry-After):
 *  - One request at a time, each started at least `minIntervalMs` after the previous one. The
 *    default is 500 ms, gentler than the documented 100 ms floor, because every BetaNYC tool
 *    shares one key. NYS_API_MIN_INTERVAL_MS changes it (a value under 100 breaks the API's
 *    rules; 0 is meant for tests).
 *  - 429: wait Retry-After (seconds or an HTTP date) plus jitter, then retry. A 429 holds the
 *    queue, so no other request goes out while we wait.
 *  - 502, 503, 504 and network errors: back off exponentially (1 s, 2 s, 4 s, ...) plus jitter.
 *  - Give up after `maxRetries` retries. Never retry a 400 or any other 4xx ("Don't retry other
 *    errors, such as a 400"), or a timeout ("Timing out and resending a slow request only adds
 *    to your requests in progress").
 *  - The key travels in the URL (?key=). It never appears in an error message, a log line, or
 *    ApiError.path; scrubKey() removes it from anything that might carry a URL.
 *  - The API's JSON envelope: a body with `success: false` is a failure, as the scripts always
 *    treated it ("API failure: <message>").
 *
 * Plain JavaScript ESM like the rest of scripts/; the server's own client is src/http.ts.
 */

import { createRequire } from "node:module";

const { version } = createRequire(import.meta.url)("../../package.json");

export const USER_AGENT = `nys-openlegislation-mcp-scripts/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)`;
export const DEFAULT_BASE_URL = "https://legislation.nysenate.gov/api/3";
export const DEFAULT_MIN_INTERVAL_MS = 500;

const RETRY_STATUSES = new Set([429, 502, 503, 504]);
const JITTER_MS = 250;
const BACKOFF_BASE_MS = 1000;
/** A Retry-After longer than this is not waited out: the error says when to try again. */
const MAX_RETRY_AFTER_MS = 5 * 60_000;
const TIMEOUT_MS = 60_000;

/** A request that got no usable answer. Its message and fields never carry the key. */
export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {{ status?: number|null, path: string, kind: "status"|"api"|"network"|"timeout"|"unreadable",
   *           apiMessage?: string, retryAfterMs?: number }} fields
   */
  constructor(message, fields) {
    super(message);
    this.name = "ApiError";
    this.status = fields.status ?? null;
    this.path = fields.path;
    this.kind = fields.kind;
    if (fields.apiMessage !== undefined) this.apiMessage = fields.apiMessage;
    if (fields.retryAfterMs !== undefined) this.retryAfterMs = fields.retryAfterMs;
  }
}

/** Replace the value of any `key=` query parameter, and the key itself if given, with "***". */
export function scrubKey(text, apiKey) {
  let s = String(text ?? "").replace(/([?&;]key=)[^&\s#"']*/gi, "$1***");
  if (apiKey) {
    for (const form of new Set([apiKey, encodeURIComponent(apiKey), new URLSearchParams({ k: apiKey }).toString().slice(2)])) {
      if (form) s = s.split(form).join("***");
    }
  }
  return s;
}

/** Retry-After in ms: whole seconds, or an HTTP date (RFC 9110 §10.2.3). Null when absent or unreadable. */
export function parseRetryAfter(value, nowMs = Date.now()) {
  if (value == null) return null;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const when = Date.parse(v);
  if (Number.isNaN(when)) return null;
  return Math.max(0, when - nowMs);
}

function defaultMinInterval() {
  const raw = process.env.NYS_API_MIN_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MIN_INTERVAL_MS;
  const n = Number(raw);
  // 0 is allowed on purpose (tests); anything unreadable or negative falls back to the default.
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_INTERVAL_MS;
}

/**
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {string} [opts.baseUrl]
 * @param {number} [opts.minIntervalMs]  default NYS_API_MIN_INTERVAL_MS, else 500
 * @param {number} [opts.maxRetries]     retries after the first try (default 4)
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(ms: number) => Promise<void>} [opts.sleep]
 * @param {() => number} [opts.random]   0 <= x < 1, for jitter
 * @param {(line: string) => void} [opts.log]  retry notices; never given the key
 * @param {() => number} [opts.now]      clock in ms, for pacing and HTTP-date Retry-After
 * @param {number} [opts.timeoutMs]
 * @returns {{ get(path: string, params?: Record<string, unknown>): Promise<any> }}
 */
export function createApiClient({
  apiKey,
  baseUrl = DEFAULT_BASE_URL,
  minIntervalMs = defaultMinInterval(),
  maxRetries = 4,
  fetchImpl = globalThis.fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random,
  log = (line) => console.warn(line),
  now = Date.now,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (!apiKey) throw new Error("createApiClient: apiKey is required");
  if (typeof fetchImpl !== "function") throw new Error("createApiClient: no fetch available (Node 20 or later has one)");

  const scrub = (s) => scrubKey(s, apiKey);
  const say = (line) => {
    try {
      log(scrub(line));
    } catch {
      /* a broken logger must not break a download */
    }
  };

  // One queue per client: a whole get(), retries included, runs in one slot.
  let queue = Promise.resolve();
  let lastStart = -Infinity;

  async function paced() {
    const wait = lastStart + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    lastStart = now();
  }

  /** The path and query as shown in messages: everything but the key. */
  function shown(path, params) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (k !== "key" && v !== undefined) q.set(k, String(v));
    const qs = q.toString();
    return scrub(qs ? `${path}?${qs}` : path);
  }

  async function attempt(url, label) {
    await paced();
    let res;
    try {
      res = await fetchImpl(url, {
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const name = err?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ApiError(`API gave no answer within ${timeoutMs / 1000} s — ${label}`, { path: label, kind: "timeout" });
      }
      const code = typeof err?.cause?.code === "string" ? err.cause.code : null;
      const why = scrub(code ?? String(err?.message ?? err).split("\n")[0]).slice(0, 200);
      return { network: true, why };
    }
    const retryAfterMs = parseRetryAfter(res.headers?.get?.("retry-after"), now());
    // Read the body inside the slot: the API counts a request as in progress until it ends.
    let text = "";
    let json;
    let parsed = false;
    if (typeof res.text === "function") {
      try {
        text = await res.text();
      } catch {
        text = "";
      }
      try {
        json = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    } else if (typeof res.json === "function") {
      try {
        json = await res.json();
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    return { status: res.status, ok: res.ok, statusText: res.statusText ?? "", retryAfterMs, json, parsed };
  }

  async function run(path, params) {
    const url = new URL(`${baseUrl}${path}`);
    url.searchParams.set("key", apiKey);
    for (const [k, v] of Object.entries(params)) if (k !== "key" && v !== undefined) url.searchParams.set(k, String(v));
    const label = shown(path, params);

    for (let tries = 0; ; tries++) {
      const r = await attempt(url.toString(), label);
      const canRetry = tries < maxRetries;
      const jitter = Math.floor(random() * JITTER_MS);

      if (r.network) {
        if (canRetry) {
          const wait = BACKOFF_BASE_MS * 2 ** tries + jitter;
          say(`  ↻ ${label}: network error (${r.why}); retry ${tries + 1}/${maxRetries} in ${wait} ms`);
          await sleep(wait);
          continue;
        }
        throw new ApiError(`API network error (${r.why}) after ${tries + 1} tries — ${label}`, { path: label, kind: "network" });
      }

      if (r.ok) {
        if (!r.parsed) {
          throw new ApiError(`API ${r.status}: the answer was not JSON — ${label}`, { status: r.status, path: label, kind: "unreadable" });
        }
        if (!r.json?.success) {
          const msg = scrub(r.json?.message ?? "");
          throw new ApiError(`API failure: ${msg} — ${label}`, { status: r.status, path: label, kind: "api", apiMessage: msg });
        }
        return r.json;
      }

      const apiMessage = r.parsed && typeof r.json?.message === "string" ? scrub(r.json.message) : undefined;
      if (RETRY_STATUSES.has(r.status) && canRetry) {
        let wait;
        if (r.status === 429 && r.retryAfterMs !== null) {
          if (r.retryAfterMs > MAX_RETRY_AFTER_MS) {
            throw new ApiError(
              `API ${r.status}: asked to wait ${Math.ceil(r.retryAfterMs / 1000)} s, longer than this script waits — ${label}`,
              { status: r.status, path: label, kind: "status", apiMessage, retryAfterMs: r.retryAfterMs }
            );
          }
          wait = r.retryAfterMs + jitter;
        } else {
          wait = BACKOFF_BASE_MS * 2 ** tries + jitter;
        }
        say(`  ↻ ${label}: HTTP ${r.status}; retry ${tries + 1}/${maxRetries} in ${wait} ms`);
        await sleep(wait);
        continue;
      }
      const gaveUp = RETRY_STATUSES.has(r.status) ? ` after ${tries + 1} tries` : "";
      throw new ApiError(
        `API ${r.status} ${scrub(r.statusText)}${apiMessage ? `: ${apiMessage}` : ""}${gaveUp} — ${label}`.replace(/ {2,}/g, " "),
        { status: r.status, path: label, kind: "status", apiMessage, ...(r.retryAfterMs !== null ? { retryAfterMs: r.retryAfterMs } : {}) }
      );
    }
  }

  return {
    /** GET `path` (relative to baseUrl) and return the parsed JSON body. Throws ApiError. */
    get(path, params = {}) {
      const result = queue.then(() => run(path, params));
      queue = result.catch(() => undefined);
      return result;
    },
  };
}
