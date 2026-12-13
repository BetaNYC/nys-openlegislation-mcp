// Live check for scripts/fetch-lobbying.js (#101): COELIG's registrations dataset on data.ny.gov
// still has the columns the script asks for and groups by.
//
// THIS FILE MAKES ONE REAL CALL (the dataset's metadata, no key). It lives in test/live/, so
// `npm test` and CI never run it; run it with `npm run test:live`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { REGISTRATIONS_ID, METADATA_URL, COLUMNS } from "../../scripts/lib/lobbying.js";

const { version } = createRequire(import.meta.url)("../../package.json");

test("se5j-cmbb has every column fetch-lobbying.js reads, and the State Bill focus field", async () => {
  const res = await fetch(METADATA_URL(REGISTRATIONS_ID), {
    headers: { "User-Agent": `BetaNYC-nys-openlegislation-mcp/${version} (+https://github.com/BetaNYC/nys-openlegislation-mcp)` },
    signal: AbortSignal.timeout(60_000),
  });
  assert.equal(res.status, 200);
  const meta = await res.json();
  const fields = new Set(meta.columns.map((c) => c.fieldName));
  for (const c of [...COLUMNS, "lobbying_focus_type"]) assert.ok(fields.has(c), `se5j-cmbb has no column ${c}`);
  assert.match(meta.attribution, /Commission on Ethics and Lobbying in Government/);
  assert.ok(Number.isFinite(meta.rowsUpdatedAt), "rowsUpdatedAt is what the script compares to skip an unchanged dataset");
});
