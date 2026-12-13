// scripts/lib/api-client.js (#87): the one client scripts/fetch-data.js and scripts/sync.js use.
// Rules from the API's getting_started.html, "Rate limits": one request at a time, paced; on 429
// wait Retry-After plus jitter; on 503 back off; never retry a 400; the key (in the URL) never
// printed. Offline: every test injects fetch, sleep, clock and random.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, ApiError, scrubKey, parseRetryAfter, DEFAULT_MIN_INTERVAL_MS } from "../scripts/lib/api-client.js";

const KEY = "SECRET-test-key-1234567890";

/** A fake clock: sleep() moves time forward instantly and is recorded. */
function clock() {
  const c = { t: 1_000_000, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => {
    c.sleeps.push(ms);
    c.t += ms;
  };
  return c;
}

const okBody = (result = { items: [] }) => ({ success: true, message: "", total: 0, result });

/** A response the way fetch returns one. */
function res(status, body, headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: { 200: "OK", 400: "Bad Request", 404: "Not Found", 429: "Too Many Requests", 503: "Service Unavailable" }[status] ?? "",
    headers: { get: (k) => h.get(k.toLowerCase()) ?? null },
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

/** fetchImpl that answers from a script of responses (or throws an Error in the script). */
function scripted(c, answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), at: c.now(), init });
    const next = answers.shift();
    if (!next) throw new Error("no more scripted answers");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

function client(c, fetchImpl, extra = {}) {
  const logs = [];
  const api = createApiClient({
    apiKey: KEY,
    baseUrl: "https://example.test/api/3",
    minIntervalMs: 100,
    fetchImpl,
    sleep: c.sleep,
    now: c.now,
    random: () => 0.5, // jitter = 125 ms
    log: (l) => logs.push(l),
    ...extra,
  });
  return { api, logs };
}

test("a 200 with success: true returns the parsed body; the key goes in the URL, with a User-Agent", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(200, okBody({ items: [1, 2] }))]);
  const { api } = client(c, fetchImpl);
  const body = await api.get("/bills/2025", { limit: 2, offset: 1 });
  assert.deepEqual(body.result.items, [1, 2]);
  const u = new URL(calls[0].url);
  assert.equal(u.pathname, "/api/3/bills/2025");
  assert.equal(u.searchParams.get("key"), KEY);
  assert.equal(u.searchParams.get("limit"), "2");
  assert.match(calls[0].init.headers["User-Agent"], /^nys-openlegislation-mcp-scripts\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/BetaNYC\/nys-openlegislation-mcp\)$/);
});

test("429 with Retry-After in seconds: waits that long plus jitter, then succeeds", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(429, { success: false, message: "slow down" }, { "Retry-After": "3" }), res(200, okBody())]);
  const { api, logs } = client(c, fetchImpl);
  await api.get("/bills/2025");
  assert.equal(calls.length, 2);
  assert.ok(c.sleeps.includes(3000 + 125), `waited Retry-After + jitter; sleeps: ${c.sleeps}`);
  assert.ok(calls[1].at - calls[0].at >= 3000);
  assert.match(logs.join("\n"), /HTTP 429; retry 1\/4/);
});

test("429 with Retry-After as an HTTP date: waits until then plus jitter", async () => {
  const c = clock();
  const when = new Date(c.t + 7000).toUTCString(); // second precision
  const expected = Date.parse(when) - c.t;
  const { fetchImpl } = scripted(c, [res(429, "", { "Retry-After": when }), res(200, okBody())]);
  const { api } = client(c, fetchImpl);
  await api.get("/x");
  assert.ok(c.sleeps.includes(expected + 125), `sleeps: ${c.sleeps}, expected ${expected + 125}`);
});

test("503: exponential backoff with jitter (1 s, 2 s), then succeeds", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(503, "down"), res(503, "down"), res(200, okBody())]);
  const { api } = client(c, fetchImpl);
  await api.get("/x");
  assert.equal(calls.length, 3);
  const backoffs = c.sleeps.filter((ms) => ms > 100);
  assert.deepEqual(backoffs, [1000 + 125, 2000 + 125]);
});

test("502, 504 and network errors are retried too", async () => {
  const c = clock();
  const netErr = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
  const { fetchImpl, calls } = scripted(c, [res(502, ""), res(504, ""), netErr, res(200, okBody())]);
  const { api, logs } = client(c, fetchImpl);
  await api.get("/x");
  assert.equal(calls.length, 4);
  assert.match(logs.join("\n"), /network error \(ECONNRESET\)/);
});

test("400 is never retried; the error carries status, path and the API's message", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(400, { success: false, message: "full is no longer supported", errorCode: 1 })]);
  const { api } = client(c, fetchImpl);
  await assert.rejects(api.get("/bills/2025", { full: true }), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.status, 400);
    assert.equal(e.path, "/bills/2025?full=true");
    assert.match(e.message, /API 400 Bad Request: full is no longer supported — \/bills\/2025\?full=true/);
    return true;
  });
  assert.equal(calls.length, 1);
});

test("404 and other 4xx are not retried", async () => {
  for (const status of [401, 403, 404, 422]) {
    const c = clock();
    const { fetchImpl, calls } = scripted(c, [res(status, ""), res(200, okBody())]);
    const { api } = client(c, fetchImpl);
    await assert.rejects(api.get("/x"), (e) => e instanceof ApiError && e.status === status);
    assert.equal(calls.length, 1, `HTTP ${status} must not be retried`);
  }
});

test("gives up after maxRetries retries and says so", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, Array.from({ length: 10 }, () => res(503, "")));
  const { api } = client(c, fetchImpl, { maxRetries: 3 });
  await assert.rejects(api.get("/x"), (e) => {
    assert.equal(e.status, 503);
    assert.match(e.message, /after 4 tries/);
    return true;
  });
  assert.equal(calls.length, 4, "1 try + 3 retries");
});

test("a Retry-After longer than the script waits is not waited out", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(429, "", { "Retry-After": "3600" })]);
  const { api } = client(c, fetchImpl);
  await assert.rejects(api.get("/x"), (e) => e.status === 429 && e.retryAfterMs === 3_600_000 && /asked to wait 3600 s/.test(e.message));
  assert.equal(calls.length, 1);
});

test("the JSON envelope: success: false on a 200 is a failure, as the scripts always treated it", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(200, { success: false, message: "Something broke" })]);
  const { api } = client(c, fetchImpl);
  await assert.rejects(api.get("/x"), (e) => e instanceof ApiError && e.kind === "api" && /^API failure: Something broke — \/x$/.test(e.message));
  assert.equal(calls.length, 1, "not retried");
});

test("a 200 that is not JSON is an error, not a SyntaxError", async () => {
  const c = clock();
  const { fetchImpl } = scripted(c, [res(200, "<html>maintenance</html>")]);
  const { api } = client(c, fetchImpl);
  await assert.rejects(api.get("/x"), (e) => e instanceof ApiError && e.kind === "unreadable");
});

test("pacing: request starts are at least minIntervalMs apart", async () => {
  const c = clock();
  const { fetchImpl, calls } = scripted(c, [res(200, okBody()), res(200, okBody()), res(200, okBody())]);
  const { api } = client(c, fetchImpl, { minIntervalMs: 500 });
  await api.get("/a");
  await api.get("/b");
  await Promise.all([api.get("/c")]);
  assert.ok(calls[1].at - calls[0].at >= 500, `${calls[1].at - calls[0].at}`);
  assert.ok(calls[2].at - calls[1].at >= 500);
});

test("the default interval is NYS_API_MIN_INTERVAL_MS, else 500 ms; 0 is allowed", async () => {
  assert.equal(DEFAULT_MIN_INTERVAL_MS, 500);
  const saved = process.env.NYS_API_MIN_INTERVAL_MS;
  try {
    for (const [env, gap] of [[undefined, 500], ["250", 250], ["0", 0], ["junk", 500]]) {
      if (env === undefined) delete process.env.NYS_API_MIN_INTERVAL_MS;
      else process.env.NYS_API_MIN_INTERVAL_MS = env;
      const c = clock();
      const { fetchImpl, calls } = scripted(c, [res(200, okBody()), res(200, okBody())]);
      const api = createApiClient({ apiKey: KEY, fetchImpl, sleep: c.sleep, now: c.now, log: () => {} });
      await api.get("/a");
      await api.get("/b");
      assert.equal(calls[1].at - calls[0].at, gap, `NYS_API_MIN_INTERVAL_MS=${env}`);
    }
  } finally {
    if (saved === undefined) delete process.env.NYS_API_MIN_INTERVAL_MS;
    else process.env.NYS_API_MIN_INTERVAL_MS = saved;
  }
});

test("concurrency is 1: parallel get() calls never overlap, and a 429 holds the queue", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  let first = true;
  const fetchImpl = async (url) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    order.push(new URL(url).pathname);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    if (first) {
      first = false;
      return res(429, "", { "Retry-After": "0" });
    }
    return res(200, okBody());
  };
  const api = createApiClient({ apiKey: KEY, baseUrl: "https://example.test", minIntervalMs: 0, fetchImpl, sleep: async () => {}, log: () => {} });
  await Promise.all(["/1", "/2", "/3", "/4", "/5"].map((p) => api.get(p)));
  assert.equal(maxInFlight, 1);
  assert.deepEqual(order, ["/1", "/1", "/2", "/3", "/4", "/5"], "the retry of /1 goes before /2");
});

test("a failed request does not jam the queue", async () => {
  const c = clock();
  const { fetchImpl } = scripted(c, [res(400, ""), res(200, okBody({ items: ["after"] }))]);
  const { api } = client(c, fetchImpl);
  const [a, b] = await Promise.allSettled([api.get("/bad"), api.get("/good")]);
  assert.equal(a.status, "rejected");
  assert.deepEqual(b.value.result.items, ["after"]);
});

test("the key never appears in an error message, path, or log line", async () => {
  const c = clock();
  const leakyNetErr = new TypeError(`request to https://example.test/x?key=${KEY}&limit=1 failed`);
  const cases = [
    [res(400, { success: false, message: `bad key=${KEY}` })],
    [res(200, { success: false, message: `echo ${KEY}` })],
    [res(503, ""), res(503, ""), res(503, ""), res(503, ""), res(503, "")],
    [leakyNetErr, leakyNetErr, leakyNetErr, leakyNetErr, leakyNetErr],
    [res(404, "")],
  ];
  for (const answers of cases) {
    const { fetchImpl } = scripted(c, answers);
    const { api, logs } = client(c, fetchImpl);
    await assert.rejects(api.get("/x", { key: "ignored", limit: 1 }), (e) => {
      const everything = [e.message, e.path, e.apiMessage ?? "", String(e.stack), JSON.stringify(e), ...logs].join("\n");
      assert.ok(!everything.includes(KEY), `key leaked: ${everything}`);
      return true;
    });
  }
});

test("scrubKey and parseRetryAfter", () => {
  assert.equal(scrubKey("https://h/api/3/x?key=abc123&limit=1"), "https://h/api/3/x?key=***&limit=1");
  assert.equal(scrubKey("a&key=zz b"), "a&key=*** b");
  assert.equal(scrubKey("value abc123 here", "abc123"), "value *** here");
  assert.equal(scrubKey("a b!c / a%20b!c / a+b%21c", "a b!c"), "*** / *** / ***", "raw, URL-encoded and form-encoded");
  assert.equal(parseRetryAfter("5"), 5000);
  assert.equal(parseRetryAfter(" 0 "), 0);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:50 GMT")), 10_000);
  assert.equal(parseRetryAfter("Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:29:00 GMT")), 0, "a date in the past means now");
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter("soon"), null);
});

test("an apiKey is required", () => {
  assert.throws(() => createApiClient({ fetchImpl: async () => {} }), /apiKey is required/);
});
