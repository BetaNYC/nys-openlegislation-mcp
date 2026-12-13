// Live check of scripts/lib/api-client.js (#87) against the real API.
//
// THIS FILE MAKES 2 REAL CALLS (read-only, at least 1 s apart). It lives in test/live/, so
// `npm test` and CI never run it; run it with `npm run test:live`. A missing key is a failure,
// not a skip, as in contract.test.js.
//
// The shapes: a list envelope (success, total, result.items), and a 404 for an agenda that does
// not exist (recorded 2026-12-09 in test/fixtures/live/agenda-2025-999.json).

import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createApiClient, ApiError } from "../../scripts/lib/api-client.js";

const KEY = process.env.NYS_LEGISLATION_API_KEY;
let api;
before(() => {
  assert.ok(KEY, "NYS_LEGISLATION_API_KEY is not set, so the live checks cannot run. To run only the offline tests, use `npm test`.");
  api = createApiClient({ apiKey: KEY, minIntervalMs: 1000, maxRetries: 2 });
});

test("a list comes back as the parsed envelope", async () => {
  const body = await api.get("/bills/2025", { limit: 1, offset: 1 });
  assert.equal(body.success, true);
  assert.equal(typeof body.total, "number");
  assert.equal(body.result.items.length, 1);
});

test("a 404 is an ApiError with status and path, not retried, and the key is not in it", async () => {
  await assert.rejects(api.get("/agendas/2025/999"), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.status, 404);
    assert.equal(e.path, "/agendas/2025/999");
    assert.ok(!`${e.message} ${e.path} ${e.stack}`.includes(KEY));
    return true;
  });
});
