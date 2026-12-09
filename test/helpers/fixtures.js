// Recorded Open Legislation API answers as `fetch` replies (hardening pass, #57).
//
// Every file in test/fixtures/live/ is a real answer, recorded by test/live/record-fixtures.js
// (key removed; strings over 1,500 characters and arrays over 30 items cut, as each file's
// `trimmed` says). Mocks built from them have the API's real shape, not one we guessed
// (engineering standards §0).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mock } from "node:test";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "live");

/** The recorded file: { request, status, body, ... }. */
export function fixture(name) {
  return JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
}

/** A fetch Response-like reply carrying a recorded answer. */
export function reply(name) {
  const f = fixture(name);
  const text = JSON.stringify(f.body);
  return {
    ok: f.status >= 200 && f.status < 300,
    status: f.status,
    headers: new Headers(f.retryAfter ? { "Retry-After": String(f.retryAfter) } : {}),
    json: async () => JSON.parse(text),
    text: async () => text,
  };
}

/** Mock fetch: answer each request with the fixture `route(url)` names. Returns the URLs asked. */
export function serveFixtures(route) {
  const urls = [];
  mock.method(globalThis, "fetch", async (url) => {
    urls.push(new URL(String(url)));
    const name = route(new URL(String(url)));
    if (!name) throw new Error(`no fixture for ${url}`);
    return reply(name);
  });
  return urls;
}
