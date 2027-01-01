/**
 * scripts/assembly/fetch.js
 *
 * The one way BetaNYC scripts read nyassembly.gov and www2.assembly.state.ny.us (#94, part of #85).
 * Build-time only: the corpus build and the release canary use it; the MCP server never does.
 *
 * Access rules (BetaNYC's respectful-access guide for the Legislature's sites, 2026-12-12):
 *  - Only two hosts: nyassembly.gov and www2.assembly.state.ny.us. Any other host is refused, and
 *    nystateassembly.granicus.com (Assembly video; its robots.txt disallows bots) is refused by name.
 *    Redirects are followed by hand so a redirect cannot lead anywhere else.
 *  - One request at a time, at least 4 seconds apart, ACROSS PROCESSES and across both hosts (one
 *    budget). A lock directory (`assembly.lock`, created with mkdir, which is atomic) plus a
 *    `last-request` timestamp file live in NYS_ASSEMBLY_LOCK_DIR, default
 *    <os tmpdir>/betanyc-nys-assembly-fetch. The lock is held only around one request; a lock whose
 *    owner process is gone (same machine) or that is older than `lockStaleMs` is taken over.
 *  - An honest User-Agent: BetaNYC-nys-openlegislation-mcp/<version> (+https://github.com/BetaNYC/nys-openlegislation-mcp).
 *  - robots.txt is read once per fetcher (per run) per host, through the same pacing, and obeyed
 *    (the group naming our product token, else `*`; longest matching Allow/Disallow wins).
 *  - 403, 429, a CAPTCHA or a challenge page: throw AssemblyStopError. Callers stop the whole
 *    Assembly step at once and change nothing. No retry.
 *  - 5xx, a timeout or a network error: one retry after `retryDelayMs` (60 s), then AssemblyFetchError
 *    (callers skip that page and count it). Other 4xx (404): AssemblyFetchError, no retry.
 *  - Another State site (scripts/fetch-state-sites.js, #301) gets the same rules with its own `hosts`, `site`
 *    name, pace and lock directory.
 *  - Static files (`/write/upload/...`, where the site sends ETag/Last-Modified): conditional GET
 *    with If-None-Match / If-Modified-Since from a validator store; a 304 returns `notModified`.
 *    PHP pages send no validators (If-Modified-Since is ignored), so callers hash parsed records
 *    instead (recordHash in ./html.js).
 *
 * Every dependency that touches the world (fetch, sleep, clock, lock directory, validator store) is
 * injectable, so the tests run offline.
 */

import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, readdirSync } from "node:fs";

const { version } = createRequire(import.meta.url)("../../package.json");

export const USER_AGENT = `BetaNYC-nys-openlegislation-mcp/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)`;
/** The token we look for in robots.txt User-agent lines. */
export const ROBOTS_TOKEN = "betanyc-nys-openlegislation-mcp";
export const ALLOWED_HOSTS = new Set(["nyassembly.gov", "www2.assembly.state.ny.us"]);
export const MIN_INTERVAL_MS = 4000;
export const RETRY_DELAY_MS = 60_000;
export const TIMEOUT_MS = 60_000;
export const LOCK_STALE_MS = 5 * 60_000;
const LOCK_POLL_MS = 250;
const MAX_REDIRECTS = 3;

/** Stop the whole Assembly step now and change nothing (403, 429, CAPTCHA, challenge, robots). */
export class AssemblyStopError extends Error {
  /** @param {string} message @param {{ url: string, status?: number|null, kind: "blocked"|"rate-limited"|"challenge"|"robots" }} f */
  constructor(message, f) {
    super(message);
    this.name = "AssemblyStopError";
    this.url = f.url;
    this.status = f.status ?? null;
    this.kind = f.kind;
  }
}

/** A URL we never fetch (Granicus, or any host but the two Assembly hosts). */
export class AssemblyRefusedError extends Error {
  constructor(message, url) {
    super(message);
    this.name = "AssemblyRefusedError";
    this.url = url;
  }
}

/** One page that could not be read (5xx after one retry, timeout, network error, 404...). Skip and count it. */
export class AssemblyFetchError extends Error {
  /** @param {string} message @param {{ url: string, status?: number|null, kind: "status"|"server"|"network"|"timeout"|"redirect" }} f */
  constructor(message, f) {
    super(message);
    this.name = "AssemblyFetchError";
    this.url = f.url;
    this.status = f.status ?? null;
    this.kind = f.kind;
  }
}

/** Throws AssemblyRefusedError unless `url` is an http(s) URL on one of `hosts` (the two Assembly hosts). */
export function checkUrl(url, hosts = ALLOWED_HOSTS) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new AssemblyRefusedError(`not a URL: ${url}`, String(url));
  }
  const host = u.hostname.toLowerCase();
  if (host === "granicus.com" || host.endsWith(".granicus.com")) {
    throw new AssemblyRefusedError(`refused: ${host} is the Assembly's video host; its robots.txt disallows bots. Link to it, never fetch it.`, u.href);
  }
  if (!hosts.has(host)) {
    throw new AssemblyRefusedError(`refused: ${host} is not ${[...hosts].join(" or ")}`, u.href);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new AssemblyRefusedError(`refused: ${u.protocol} URL`, u.href);
  return u;
}

/** A static file on the site (sends ETag/Last-Modified), as opposed to a PHP page. */
export function isStaticFile(url) {
  const u = new URL(url);
  return /^\/write\/upload\//i.test(u.pathname) || (u.hostname === "www2.assembly.state.ny.us" && /\.(pdf|txt|html?)$/i.test(u.pathname));
}

// --- robots.txt ---------------------------------------------------------------------------------

/**
 * Parse robots.txt (RFC 9309) into the rules that apply to `token`: the group(s) whose User-agent
 * matches the token (case-insensitive substring), else the `*` group(s), else none.
 * @returns {{ allow: boolean, path: string }[]}
 */
export function robotsRules(txt, token = ROBOTS_TOKEN) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(txt).split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "user-agent") {
      if (!lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (field === "allow" || field === "disallow")) cur.rules.push({ allow: field === "allow", path: value });
    }
  }
  const t = token.toLowerCase();
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && t.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules).filter((r) => r.path !== "" || !r.allow);
}

/** Whether `path` (with query) may be fetched under `rules`. Longest match wins; Allow wins a tie. */
export function robotsAllows(rules, path) {
  let best = null;
  for (const r of rules) {
    if (r.path === "") continue; // "Disallow:" with no path allows everything
    const re = new RegExp(`^${r.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")}`);
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

// --- cross-process lock -------------------------------------------------------------------------

/** Default lock directory: NYS_ASSEMBLY_LOCK_DIR, else <tmpdir>/betanyc-nys-assembly-fetch. */
export function defaultLockDir(env = process.env) {
  return env.NYS_ASSEMBLY_LOCK_DIR || join(tmpdir(), "betanyc-nys-assembly-fetch");
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/**
 * The lock is a directory `<lockDir>/assembly.lock` (mkdir is atomic) holding `owner.json`
 * ({ pid, host, token, startedAt }). A person can take it by hand with `mkdir`, as the epic's
 * agents did before this file existed; a lock with no owner.json is judged by its age alone.
 */
export function createLock({ lockDir, now, sleep, staleMs = LOCK_STALE_MS, pollMs = LOCK_POLL_MS, maxWaitMs = 30 * 60_000 }) {
  const lockPath = join(lockDir, "assembly.lock");
  const ownerPath = join(lockPath, "owner.json");
  const stampPath = join(lockDir, "last-request");

  function readOwner() {
    try {
      return JSON.parse(readFileSync(ownerPath, "utf8"));
    } catch {
      return null;
    }
  }

  function isStale() {
    let st;
    try {
      st = statSync(lockPath);
    } catch {
      return false; // gone: not stale, just free
    }
    const owner = readOwner();
    if (owner && owner.host === hostname() && Number.isInteger(owner.pid) && !pidAlive(owner.pid)) return true;
    const started = owner && Number.isFinite(owner.startedAt) ? owner.startedAt : st.mtimeMs;
    return now() - started > staleMs;
  }

  function breakStale() {
    // Rename first (atomic), so two processes that both judged it stale cannot both remove a fresh lock.
    const aside = `${lockPath}.stale-${process.pid}-${randomUUID()}`;
    try {
      renameSync(lockPath, aside);
    } catch {
      return;
    }
    for (const f of readdirSync(aside)) unlinkSync(join(aside, f));
    rmdirSync(aside);
  }

  return {
    lockPath,
    async acquire() {
      mkdirSync(lockDir, { recursive: true });
      const token = randomUUID();
      const started = now();
      for (;;) {
        try {
          mkdirSync(lockPath);
          writeFileSync(ownerPath, JSON.stringify({ pid: process.pid, host: hostname(), token, startedAt: now() }));
          return token;
        } catch (e) {
          if (e.code !== "EEXIST") throw e;
        }
        if (isStale()) {
          breakStale();
          continue;
        }
        if (now() - started > maxWaitMs) throw new Error(`waited more than ${Math.round(maxWaitMs / 1000)} s for ${lockPath}`);
        await sleep(pollMs);
      }
    },
    release(token) {
      const owner = readOwner();
      if (!owner || owner.token !== token) return; // someone broke our lock as stale; leave theirs alone
      try {
        unlinkSync(ownerPath);
        rmdirSync(lockPath);
      } catch {
        // already gone
      }
    },
    lastRequestAt() {
      try {
        const v = Number(readFileSync(stampPath, "utf8").trim());
        return Number.isFinite(v) ? v : 0;
      } catch {
        return 0;
      }
    },
    markRequest(t) {
      writeFileSync(stampPath, String(t));
    },
  };
}

// --- validator store (conditional GET) ----------------------------------------------------------

/** In-memory store of { etag, lastModified } per URL. */
export function memoryValidatorStore(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { get: (url) => m.get(url) ?? null, set: (url, v) => void m.set(url, v), toJSON: () => Object.fromEntries(m) };
}

/** A validator store kept in a JSON file (written on every change). */
export function jsonFileValidatorStore(path) {
  let data = {};
  try {
    data = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    data = {};
  }
  return {
    get: (url) => data[url] ?? null,
    set: (url, v) => {
      data[url] = v;
      writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
    },
  };
}

// --- challenge detection ------------------------------------------------------------------------

/** True when a response is a robot check rather than the page (Cloudflare, CAPTCHA, WAF). */
export function looksLikeChallenge(status, headers, body) {
  if (/challenge/i.test(headers.get("cf-mitigated") ?? "")) return true;
  const b = String(body ?? "").slice(0, 20000);
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(b)?.[1] ?? "";
  // From the start of the title: a press release can be about a security checkpoint.
  if (/^\s*(?:just a moment|attention required|access denied|are you a robot|captcha|security check\b)/i.test(title)) return true;
  return /challenge-platform|cf-chl-|cf_chl_|g-recaptcha|h-captcha|hcaptcha\.com|_Incapsula_Resource|px-captcha/i.test(b);
}

function charsetOf(contentType) {
  const m = /charset\s*=\s*"?([\w-]+)/i.exec(contentType ?? "");
  return m ? m[1].toLowerCase() : "utf-8";
}

// --- the fetcher --------------------------------------------------------------------------------

/**
 * @param {{
 *   fetchImpl?: typeof fetch, sleep?: (ms:number)=>Promise<void>, now?: ()=>number,
 *   lockDir?: string, minIntervalMs?: number, retryDelayMs?: number, timeoutMs?: number,
 *   lockStaleMs?: number, validators?: { get(url:string): any, set(url:string, v:any): void },
 *   userAgent?: string, onEvent?: (e: object) => void, hosts?: Set<string>, site?: string,
 * }} [opts]
 */
export function createAssemblyFetcher(opts = {}) {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const minIntervalMs = opts.minIntervalMs ?? MIN_INTERVAL_MS;
  const retryDelayMs = opts.retryDelayMs ?? RETRY_DELAY_MS;
  const timeoutMs = opts.timeoutMs ?? TIMEOUT_MS;
  const userAgent = opts.userAgent ?? USER_AGENT;
  const hosts = opts.hosts ?? ALLOWED_HOSTS;
  const site = opts.site ?? "Assembly";
  const validators = opts.validators ?? memoryValidatorStore();
  const onEvent = opts.onEvent ?? (() => {});
  const lock = createLock({ lockDir: opts.lockDir ?? defaultLockDir(), now, sleep, staleMs: opts.lockStaleMs });
  const robots = new Map(); // host -> rules
  const stats = { requests: 0, notModified: 0, retries: 0 };
  let stopped = null;

  const log = (event, fields) => onEvent({ script: "assembly-fetch", event, at: new Date(now()).toISOString(), ...fields });

  /** One paced HTTP request under the cross-process lock. Returns the raw response (no retry). */
  async function pacedRequest(url, headers) {
    const token = await lock.acquire();
    try {
      const wait = lock.lastRequestAt() + minIntervalMs - now();
      if (wait > 0) await sleep(wait);
      stats.requests++;
      log("request", { url });
      try {
        return await fetchImpl(url, {
          method: "GET",
          headers: { "User-Agent": userAgent, ...headers },
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } finally {
        lock.markRequest(now());
      }
    } finally {
      lock.release(token);
    }
  }

  /** Request with redirects followed by hand (each hop checked and paced) and one retry on 5xx. */
  async function requestWithRetry(url, headers) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await followRedirects(url, headers);
      } catch (e) {
        if (e instanceof AssemblyRefusedError || e instanceof AssemblyStopError || e instanceof AssemblyFetchError) throw e;
        const kind = e?.name === "TimeoutError" || e?.name === "AbortError" ? "timeout" : "network";
        if (attempt === 0) {
          stats.retries++;
          log("retry", { url, reason: kind });
          await sleep(retryDelayMs);
          continue;
        }
        throw new AssemblyFetchError(`${kind} error reading ${url}: ${e?.message ?? e}`, { url, kind });
      }
      // Read the body here so a robot check is caught on every attempt, including a 503 challenge.
      const body = res.status === 304 ? null : await readBody(res);
      const stop = stopOn(res, body, url);
      if (stop) throw stop;
      if (res.status >= 500 && attempt === 0) {
        stats.retries++;
        log("retry", { url, status: res.status });
        await sleep(retryDelayMs);
        continue;
      }
      return { res, body };
    }
  }

  async function followRedirects(url, headers) {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      checkUrl(current, hosts);
      await checkRobots(current);
      const res = await pacedRequest(current, headers);
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const loc = res.headers.get("location");
        if (!loc) throw new AssemblyFetchError(`redirect with no Location from ${current}`, { url: current, status: res.status, kind: "redirect" });
        current = new URL(loc, current).href;
        continue;
      }
      return Object.assign(res, { finalUrl: current });
    }
    throw new AssemblyFetchError(`more than ${MAX_REDIRECTS} redirects from ${url}`, { url, kind: "redirect" });
  }

  function stopOn(res, body, url) {
    const headers = res.headers;
    if (res.status === 429) return new AssemblyStopError(`429 Too Many Requests from ${url}: stop the ${site} step`, { url, status: 429, kind: "rate-limited" });
    if (looksLikeChallenge(res.status, headers, body)) return new AssemblyStopError(`a robot check (CAPTCHA or challenge) answered ${url}: stop the ${site} step`, { url, status: res.status, kind: "challenge" });
    if (res.status === 403) return new AssemblyStopError(`403 Forbidden from ${url}: stop the ${site} step`, { url, status: 403, kind: "blocked" });
    return null;
  }

  async function readBody(res) {
    const buf = new Uint8Array(await res.arrayBuffer());
    let cs = charsetOf(res.headers.get("content-type"));
    try {
      return new TextDecoder(cs).decode(buf);
    } catch {
      cs = "utf-8";
      return new TextDecoder(cs).decode(buf);
    }
  }

  async function checkRobots(url) {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (!robots.has(host)) {
      const robotsUrl = `${u.protocol}//${u.host}/robots.txt`;
      const res = await pacedRequest(robotsUrl, {});
      const body = res.status === 304 ? "" : await readBody(res);
      const stop = stopOn(res, body, robotsUrl);
      if (stop) throw stop;
      if (res.status >= 200 && res.status < 300) robots.set(host, robotsRules(body));
      else if (res.status >= 400 && res.status < 500) robots.set(host, []); // RFC 9309: unavailable -> allowed
      else throw new AssemblyStopError(`robots.txt on ${host} answered ${res.status}; RFC 9309 says assume everything is disallowed`, { url: robotsUrl, status: res.status, kind: "robots" });
      log("robots", { host, rules: robots.get(host).length });
    }
    if (!robotsAllows(robots.get(host), u.pathname + u.search)) {
      throw new AssemblyStopError(`robots.txt on ${host} disallows ${u.pathname}${u.search}`, { url, kind: "robots" });
    }
  }

  return {
    stats,
    userAgent,
    /**
     * GET one page or file. Static files are fetched conditionally.
     * @param {string} url
     * @returns {Promise<{ url: string, status: number, notModified: boolean, body: string|null,
     *                     etag: string|null, lastModified: string|null, contentType: string|null, fetchedAt: string }>}
     */
    async get(url) {
      if (stopped) throw stopped;
      checkUrl(url, hosts);
      const conditional = isStaticFile(url);
      const key = url.replace(/#.*$/, "");
      const prior = conditional ? validators.get(key) : null;
      const headers = {};
      if (prior?.etag) headers["If-None-Match"] = prior.etag;
      if (prior?.lastModified) headers["If-Modified-Since"] = prior.lastModified;
      try {
        const { res, body } = await requestWithRetry(key, headers);
        const fetchedAt = new Date(now()).toISOString();
        if (res.status === 304) {
          stats.notModified++;
          log("not-modified", { url: key });
          return { url: key, status: 304, notModified: true, body: null, etag: prior?.etag ?? null, lastModified: prior?.lastModified ?? null, contentType: null, fetchedAt };
        }
        if (res.status < 200 || res.status >= 300) {
          throw new AssemblyFetchError(`${res.status} from ${key}`, { url: key, status: res.status, kind: res.status >= 500 ? "server" : "status" });
        }
        const etag = res.headers.get("etag");
        const lastModified = res.headers.get("last-modified");
        if (conditional && (etag || lastModified)) validators.set(key, { etag, lastModified });
        return { url: key, status: res.status, notModified: false, body, etag, lastModified, contentType: res.headers.get("content-type"), fetchedAt };
      } catch (e) {
        if (e instanceof AssemblyStopError) {
          stopped = e;
          log("stop", { url: key, kind: e.kind, status: e.status });
        }
        throw e;
      }
    },
  };
}
