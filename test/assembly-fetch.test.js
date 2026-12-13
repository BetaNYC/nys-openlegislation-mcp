// scripts/assembly/fetch.js (#94): the one way scripts read nyassembly.gov and www2.
// Rules from BetaNYC's respectful-access guide: one request at a time across processes, at least
// 4 s apart; honest User-Agent; robots.txt obeyed; stop on 403/429/challenge; one retry on 5xx;
// conditional GET for static files; Granicus and other hosts refused. Offline: every test injects
// fetch, sleep and clock, and uses its own temporary lock directory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import {
  createAssemblyFetcher, createLock, checkUrl, robotsRules, robotsAllows, looksLikeChallenge, isStaticFile,
  memoryValidatorStore, AssemblyStopError, AssemblyRefusedError, AssemblyFetchError, USER_AGENT, MIN_INTERVAL_MS,
} from "../scripts/assembly/fetch.js";

const { version } = createRequire(import.meta.url)("../package.json");
const ROBOTS = "User-agent: GPTBot\nDisallow: /\n"; // what both hosts served on 2026-12-12

const tmpLock = () => mkdtempSync(join(tmpdir(), "asm-lock-test-"));

/** A shared fake clock: sleep() moves time forward and yields, so other "processes" can run. */
function clock(start = 1_000_000) {
  const c = { t: start, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.sleeps.push(ms);
    c.t += ms;
    await new Promise((r) => setImmediate(r));
  };
  return c;
}

function res(status, body = "", headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (k) => h.get(k.toLowerCase()) ?? null },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  };
}

/**
 * fetchImpl answering by URL. robots.txt answers ROBOTS unless overridden. `answers[url]` is an
 * array consumed in order (or a single response reused). Records each call with its start time.
 */
function site(c, answers = {}, { delayMs = 0 } = {}) {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url, init) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push({ url: String(url), at: c.now(), init });
    try {
      if (delayMs) await c.sleep(delayMs);
      let a = answers[url];
      if (a === undefined && url.endsWith("/robots.txt")) a = res(200, ROBOTS);
      if (Array.isArray(a)) a = a.shift();
      if (a instanceof Error) throw a;
      if (!a) throw new Error(`unexpected fetch ${url}`);
      return a;
    } finally {
      inFlight--;
    }
  };
  return { fetchImpl, calls, get maxInFlight() { return maxInFlight; } };
}

const MEM = "https://nyassembly.gov/mem/";
const COMM = "https://nyassembly.gov/comm/";
const TR = "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html";

function fetcher(c, s, extra = {}) {
  return createAssemblyFetcher({ fetchImpl: s.fetchImpl, sleep: c.sleep, now: c.now, lockDir: extra.lockDir ?? tmpLock(), retryDelayMs: 60_000, ...extra });
}

test("User-Agent names the project, the package version and the repo, nothing personal", async () => {
  assert.equal(USER_AGENT, `BetaNYC-nys-openlegislation-mcp/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)`);
  const c = clock();
  const s = site(c, { [MEM]: res(200, "<html>ok</html>") });
  await fetcher(c, s).get(MEM);
  for (const call of s.calls) assert.equal(call.init.headers["User-Agent"], USER_AGENT);
  assert.equal(s.calls[0].url, "https://nyassembly.gov/robots.txt", "robots.txt is read before the first page");
});

test("robots.txt is read once per run per host, and both hosts share one 4-second budget", async () => {
  const c = clock();
  const s = site(c, { [MEM]: res(200, "a"), [COMM]: res(200, "b"), [TR]: res(200, "<pre>t</pre>") });
  const f = fetcher(c, s);
  await f.get(MEM);
  await f.get(COMM);
  await f.get(TR);
  assert.deepEqual(s.calls.map((x) => x.url), [
    "https://nyassembly.gov/robots.txt", MEM, COMM, "https://www2.assembly.state.ny.us/robots.txt", TR,
  ]);
  for (let i = 1; i < s.calls.length; i++) {
    assert.ok(s.calls[i].at - s.calls[i - 1].at >= MIN_INTERVAL_MS, `request ${i} started ${s.calls[i].at - s.calls[i - 1].at} ms after the one before`);
  }
});

test("pacing holds across two fetchers sharing a lock directory, even when called at once", async () => {
  const c = clock();
  const lockDir = tmpLock();
  const s = site(c, { [MEM]: res(200, "a"), [COMM]: res(200, "b") }, { delayMs: 1500 });
  const a = fetcher(c, s, { lockDir });
  const b = fetcher(c, s, { lockDir });
  await Promise.all([a.get(MEM), b.get(COMM)]);
  assert.equal(s.maxInFlight, 1, "never two requests in flight");
  const starts = s.calls.map((x) => x.at);
  for (let i = 1; i < starts.length; i++) {
    // 4 s from the end of one request (start + 1.5 s) to the start of the next
    assert.ok(starts[i] - starts[i - 1] >= MIN_INTERVAL_MS + 1500, `gap ${starts[i] - starts[i - 1]} ms`);
  }
  assert.equal(s.calls.filter((x) => x.url.endsWith("robots.txt")).length, 2, "each fetcher (each run) reads robots.txt itself");
  assert.equal(existsSync(join(lockDir, "assembly.lock")), false, "the lock is released");
});

test("a lock left by a process that is gone is taken over; a live one is waited for", async () => {
  const c = clock();
  const lockDir = tmpLock();
  const lockPath = join(lockDir, "assembly.lock");
  // Dead owner on this machine: pid 2^22+ is never a live process here.
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: 4_194_000, host: hostname(), token: "x", startedAt: c.now() }));
  const lock = createLock({ lockDir, now: c.now, sleep: c.sleep });
  const t = await lock.acquire();
  assert.equal(c.sleeps.length, 0, "a dead owner's lock is broken at once");
  lock.release(t);

  // Live owner (this very process), fresh: we wait, then take over once it is older than staleMs.
  mkdirSync(lockPath);
  writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, host: hostname(), token: "y", startedAt: c.now() }));
  const lock2 = createLock({ lockDir, now: c.now, sleep: c.sleep, staleMs: 10_000 });
  const before = c.now();
  const t2 = await lock2.acquire();
  assert.ok(c.now() - before > 10_000, "waited until the live lock went stale");
  lock2.release(t2);

  // A lock taken by hand with mkdir (no owner.json) is judged by its age.
  mkdirSync(lockPath);
  const old = (Date.now() - 20 * 60_000) / 1000;
  utimesSync(lockPath, old, old);
  const lock3 = createLock({ lockDir, now: Date.now, sleep: c.sleep });
  lock3.release(await lock3.acquire());
});

test("403, 429 and a challenge page stop the step; later calls refuse to run", async () => {
  for (const [answer, kind] of [
    [res(403, "Forbidden"), "blocked"],
    [res(429, "slow down", { "Retry-After": "30" }), "rate-limited"],
    [res(503, "<html><title>Just a moment...</title></html>", { "cf-mitigated": "challenge" }), "challenge"],
    [res(200, '<html><head><title>Security check</title></head><div class="g-recaptcha"></div></html>'), "challenge"],
  ]) {
    const c = clock();
    const s = site(c, { [MEM]: [answer], [COMM]: res(200, "never") });
    const f = fetcher(c, s);
    await assert.rejects(f.get(MEM), (e) => e instanceof AssemblyStopError && e.kind === kind);
    await assert.rejects(f.get(COMM), AssemblyStopError);
    assert.equal(s.calls.filter((x) => x.url === COMM).length, 0, "nothing more is fetched after a stop");
    assert.equal(s.calls.filter((x) => x.url === MEM).length, 1, `no retry after ${kind}`);
  }
});

test("a robot check on robots.txt itself stops the step", async () => {
  const c = clock();
  const s = site(c, { "https://nyassembly.gov/robots.txt": res(403, "no") });
  await assert.rejects(fetcher(c, s).get(MEM), (e) => e instanceof AssemblyStopError && e.kind === "blocked");
  assert.equal(s.calls.length, 1);
});

test("5xx: one retry after the retry delay, then AssemblyFetchError; a 404 is not retried", async () => {
  let c = clock();
  let s = site(c, { [MEM]: [res(502, "bad gateway"), res(200, "ok")] });
  const ok = await fetcher(c, s).get(MEM);
  assert.equal(ok.body, "ok");
  assert.ok(c.sleeps.includes(60_000), "waited 60 s before the retry");

  c = clock();
  s = site(c, { [MEM]: [res(503, "x"), res(500, "y")] });
  await assert.rejects(fetcher(c, s).get(MEM), (e) => e instanceof AssemblyFetchError && e.status === 500 && e.kind === "server");
  assert.equal(s.calls.filter((x) => x.url === MEM).length, 2, "exactly one retry");

  c = clock();
  s = site(c, { [MEM]: [Object.assign(new Error("timed out"), { name: "TimeoutError" }), Object.assign(new Error("timed out"), { name: "TimeoutError" })] });
  await assert.rejects(fetcher(c, s).get(MEM), (e) => e instanceof AssemblyFetchError && e.kind === "timeout");

  c = clock();
  s = site(c, { [MEM]: [res(404, "nope")] });
  await assert.rejects(fetcher(c, s).get(MEM), (e) => e instanceof AssemblyFetchError && e.status === 404 && e.kind === "status");
  assert.equal(s.calls.filter((x) => x.url === MEM).length, 1);
});

test("static files: ETag stored, If-None-Match sent next time, 304 returns notModified", async () => {
  const c = clock();
  const validators = memoryValidatorStore();
  const s = site(c, {
    [TR]: [res(200, "<pre>day</pre>", { ETag: '"ec0fd-65aa62b8390d8"', "Last-Modified": "Fri, 05 Jun 2026 14:00:00 GMT", "Content-Type": "text/html; charset=iso-8859-1" }), res(304)],
  });
  const f = fetcher(c, s, { validators });
  const first = await f.get(`${TR}#11560`);
  assert.equal(first.url, TR, "the #anchor is not sent");
  assert.equal(first.etag, '"ec0fd-65aa62b8390d8"');
  assert.deepEqual(validators.get(TR), { etag: '"ec0fd-65aa62b8390d8"', lastModified: "Fri, 05 Jun 2026 14:00:00 GMT" });
  const second = await f.get(TR);
  assert.equal(second.notModified, true);
  assert.equal(second.body, null);
  const sent = s.calls.filter((x) => x.url === TR).map((x) => x.init.headers);
  assert.equal(sent[0]["If-None-Match"], undefined);
  assert.equal(sent[1]["If-None-Match"], '"ec0fd-65aa62b8390d8"');
  assert.equal(sent[1]["If-Modified-Since"], "Fri, 05 Jun 2026 14:00:00 GMT");
  assert.equal(f.stats.notModified, 1);
});

test("PHP pages are never fetched conditionally", async () => {
  const c = clock();
  const validators = memoryValidatorStore({ [MEM]: { etag: '"x"', lastModified: null } });
  const s = site(c, { [MEM]: res(200, "page", { ETag: '"y"' }) });
  await fetcher(c, s, { validators }).get(MEM);
  assert.equal(s.calls.find((x) => x.url === MEM).init.headers["If-None-Match"], undefined);
  assert.equal(isStaticFile(MEM), false);
  assert.equal(isStaticFile("https://nyassembly.gov/write/upload/phcal/PHCal.pdf"), true);
  assert.equal(isStaticFile(TR), true);
});

test("iso-8859-1 bodies are decoded by their charset", async () => {
  const c = clock();
  const r = res(200, "");
  r.arrayBuffer = async () => new Uint8Array([0x3c, 0x70, 0x72, 0x65, 0x3e, 0xa7, 0x20, 0x31]).buffer; // "<pre>§ 1" in latin-1
  r.headers = { get: (k) => (k.toLowerCase() === "content-type" ? "text/html; charset=iso-8859-1" : null) };
  const s = site(c, { [TR]: r });
  assert.equal((await fetcher(c, s).get(TR)).body, "<pre>§ 1");
});

test("robots.txt is obeyed: a disallowed path stops the step before it is fetched", async () => {
  const c = clock();
  const s = site(c, { "https://nyassembly.gov/robots.txt": res(200, "User-agent: *\nDisallow: /leg/\n") });
  await assert.rejects(fetcher(c, s).get("https://nyassembly.gov/leg/?sh=hear"), (e) => e instanceof AssemblyStopError && e.kind === "robots");
  assert.equal(s.calls.length, 1, "only robots.txt was fetched");

  // The group naming us wins over *; GPTBot's group does not apply to us.
  const ours = robotsRules("User-agent: *\nDisallow: /\n\nUser-agent: BetaNYC-nys-openlegislation-mcp\nAllow: /\nDisallow: /private/\n");
  assert.equal(robotsAllows(ours, "/mem/"), true);
  assert.equal(robotsAllows(ours, "/private/x"), false);
  assert.equal(robotsAllows(robotsRules(ROBOTS), "/mem/"), true);
  assert.equal(robotsAllows(robotsRules("User-agent: *\nDisallow:\n"), "/anything"), true);
  assert.equal(robotsAllows(robotsRules("User-agent: *\nDisallow: /leg/\nAllow: /leg/?sh=hear\n"), "/leg/?sh=hear"), true, "longest match wins");
  assert.equal(robotsAllows(robotsRules("User-agent: *\nDisallow: /*.pdf$\n"), "/a/b.pdf"), false);
});

test("a missing robots.txt (404) allows everything; a 5xx robots.txt stops the step", async () => {
  let c = clock();
  let s = site(c, { "https://nyassembly.gov/robots.txt": res(404, ""), [MEM]: res(200, "ok") });
  assert.equal((await fetcher(c, s).get(MEM)).body, "ok");
  c = clock();
  s = site(c, { "https://nyassembly.gov/robots.txt": res(500, "") });
  await assert.rejects(fetcher(c, s).get(MEM), (e) => e instanceof AssemblyStopError && e.kind === "robots");
});

test("Granicus and every other host are refused before any request", async () => {
  const c = clock();
  const s = site(c, {});
  const f = fetcher(c, s);
  for (const url of [
    "http://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=9655",
    "https://nystateassembly.granicus.com/robots.txt",
    "https://www.nysenate.gov/legislation/bills/2025/S6953",
    "https://legislation.nysenate.gov/api/3/bills",
    "https://nyassembly.gov.evil.example/mem/",
    "ftp://nyassembly.gov/mem/",
  ]) {
    await assert.rejects(f.get(url), AssemblyRefusedError, url);
  }
  assert.equal(s.calls.length, 0);
  assert.match(checkUrl("https://NYASSEMBLY.gov/mem/").href, /nyassembly\.gov/);
});

test("a redirect to Granicus or another host is refused, not followed", async () => {
  const c = clock();
  const s = site(c, { [MEM]: res(302, "", { Location: "http://nystateassembly.granicus.com/ViewPublisher.php" }) });
  await assert.rejects(fetcher(c, s).get(MEM), AssemblyRefusedError);
  assert.equal(s.calls.some((x) => /granicus/.test(x.url)), false);

  const c2 = clock();
  const s2 = site(c2, { [MEM]: res(301, "", { Location: "/mem/index.php" }), "https://nyassembly.gov/mem/index.php": res(200, "moved") });
  assert.equal((await fetcher(c2, s2).get(MEM)).body, "moved");
  assert.equal(s2.calls.at(-1).init.redirect, "manual");
});

test("looksLikeChallenge does not fire on an ordinary page that mentions the word", () => {
  const h = { get: () => null };
  assert.equal(looksLikeChallenge(200, h, "<html><title>A06453 | NY Assembly</title><pre>a memo about CAPTCHA laws</pre></html>"), false);
  assert.equal(looksLikeChallenge(200, h, "<html><title>Attention Required! | Cloudflare</title></html>"), true);
});
