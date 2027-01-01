// find_district, the district layer download and the party on member rows (#102).
// Hermetic: the recorded layer resources, a few features with made-up shapes
// (test/fixtures/districts/README.md), a temp corpus, a fake getJson. No network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { currentSessionYear } from "../scripts/lib/session-clock.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — cannot build a fixture corpus";

const lib = await import("../scripts/lib/districts.js");
const fx = (f) => JSON.parse(readFileSync(join("test", "fixtures", "districts", f), "utf8"));
const SENATE = fx("senate.geojson");
const ASSEMBLY = fx("assembly.geojson");
const SENATE_LAYER = fx("senate-layer.json");
const ASSEMBLY_LAYER = fx("assembly-layer.json");

// The session the server treats as current (src/api.ts currentSessionYear, New York date), so the
// test holds in any year and on a host in any zone.
const SESSION = currentSessionYear();
const FETCHED = "2026-12-13T01:01:52-05:00";
const ROSTER_AT = "2026-12-01T03:00:00-05:00"; // newer than both layers' edit dates

const dir = mkdtempSync(join(tmpdir(), "nys-districts-"));
const CORPUS = join(dir, "corpus.db");
const BARE = join(dir, "bare.db"); // a corpus with no districts table

if (Database) {
  const db = new Database(CORPUS);
  db.exec(`CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT, full_name TEXT);
           CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);`);
  const m = db.prepare("INSERT INTO members VALUES (?, ?, ?, ?, ?, ?, ?)");
  const rec = (id, session, chamber, short, district, full) =>
    m.run(id, session, chamber, short, district, JSON.stringify({ memberId: id, shortName: short, sessionYear: session, chamber, districtCode: district, fullName: full }), full);
  rec(1001, SESSION, "SENATE", "PALUMBO", 1, "Anthony H. Palumbo");
  rec(1001, SESSION - 2, "SENATE", "PALUMBO", 1, "Anthony H. Palumbo"); // a past session: never a party
  rec(1002, SESSION, "SENATE", "MATTERA", 2, "Mario R. Mattera");
  rec(1012, SESSION, "SENATE", "GIANARIS", 12, "Michael Gianaris");
  rec(1090, SESSION, "ASSEMBLY", "JEREIS", 90, "Frank Jereis");
  rec(1034, SESSION, "ASSEMBLY", "GONZALEZ-ROJAS", 34, "Jessica Gonzalez-Rojas");
  db.prepare("INSERT INTO sync_state VALUES ('fetched_at_members', ?)").run(ROSTER_AT);
  const senateEdited = lib.layerEditedAt(SENATE_LAYER);
  const asmEdited = lib.layerEditedAt(ASSEMBLY_LAYER);
  // writeLayer, as fetch-districts.js does, minus the 1..N check (these fixtures are partial).
  const rows = (layer, fc, editedAt) =>
    fc.features.map((f) => {
      const [min_lon, min_lat, max_lon, max_lat] = lib.bboxOf(f.geometry);
      return { ...lib.featureRow(f), chamber: layer.chamber, min_lon, min_lat, max_lon, max_lat, geometry_json: JSON.stringify(f.geometry), layer_edited_at: editedAt, fetched_at: FETCHED, source_url: layer.page };
    });
  lib.writeLayer(db, lib.LAYERS.SENATE, rows(lib.LAYERS.SENATE, SENATE, senateEdited));
  lib.writeLayer(db, lib.LAYERS.ASSEMBLY, rows(lib.LAYERS.ASSEMBLY, ASSEMBLY, asmEdited));
  lib.writeFetchedAt(db, FETCHED);
  db.close();
  const bare = new Database(BARE);
  bare.exec("CREATE TABLE members (member_id INTEGER, session_year INTEGER, chamber TEXT, short_name TEXT, district INTEGER, raw_json TEXT); CREATE TABLE sync_state (key TEXT, value TEXT);");
  bare.close();
}

// db.ts binds its path at module load: set it before the first import.
process.env.NYS_CORPUS_DB = CORPUS;
const { inRing, inGeometry, nameMatches, nameWords, olderSource, memberWithParty } = await import("../dist/districts.js");
const { callTool } = await import("../dist/handlers.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const body = (r) => JSON.parse(r.content[0].text);

// ─── Geometry ─────────────────────────────────────────────────────────────────

const square = [[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]];
const hole = [[4, 4], [4, 6], [6, 6], [6, 4], [4, 4]];

test("ray casting: inside, outside, and a point in a hole is outside", () => {
  assert.equal(inRing(5, 5, square), true);
  assert.equal(inRing(11, 5, square), false);
  assert.equal(inRing(-1, -1, square), false);
  const poly = { type: "Polygon", coordinates: [square, hole] };
  assert.equal(inGeometry(2, 2, poly), true);
  assert.equal(inGeometry(5, 5, poly), false, "in the hole");
  assert.equal(inGeometry(20, 5, poly), false);
});

test("a MultiPolygon holds a point in any of its parts, and none between them", () => {
  const multi = { type: "MultiPolygon", coordinates: [[square], [[[20, 0], [30, 0], [30, 10], [20, 10], [20, 0]]]] };
  assert.equal(inGeometry(25, 5, multi), true);
  assert.equal(inGeometry(5, 5, multi), true);
  assert.equal(inGeometry(15, 5, multi), false);
  assert.equal(inGeometry(5, 5, { type: "Point", coordinates: [5, 5] }), false, "not a polygon: holds nothing");
});

// ─── Names ────────────────────────────────────────────────────────────────────

test("the layer's name matches a member by surname, accents and suffixes aside", () => {
  assert.deepEqual(nameWords("Jessica González-Rojas"), ["jessica", "gonzalez-rojas"]);
  assert.equal(nameMatches("Nader J. Sayegh", { shortName: "SAYEGH", fullName: "Nader Sayegh" }), true);
  assert.equal(nameMatches("Nader J. Sayegh", { shortName: "JEREIS", fullName: "Frank Jereis" }), false);
  assert.equal(nameMatches("Jessica González-Rojas", { shortName: "GONZALEZ-ROJAS", fullName: null }), true);
  assert.equal(nameMatches("Kristen Gonzalez", { shortName: "GONZALEZ", fullName: "Kristen Gonzalez" }), true);
  assert.equal(nameMatches("Kristen Gonzalez", { shortName: "GONZALEZ-ROJAS", fullName: "Jessica Gonzalez-Rojas" }), false);
  assert.equal(nameMatches("Robert Smith Jr.", { shortName: null, fullName: "Robert Smith Jr" }), true);
  assert.equal(nameMatches("VACANT", { shortName: "GIANARIS", fullName: "Michael Gianaris" }), false);
  assert.equal(nameMatches(null, { shortName: "GIANARIS" }), false);
});

test("which is older, the layer or our member roster", () => {
  assert.match(olderSource("2026-08-28T10:06:19.434Z", ROSTER_AT), /^The layer is older: last edited 2026-08-28/);
  assert.match(olderSource("2026-08-28T10:06:19.434Z", "2026-07-01T00:00:00-04:00"), /^This copy's members are older/);
  assert.match(olderSource("2026-08-28T10:06:19.434Z", null), /does not record when its members were downloaded/);
  assert.match(olderSource(null, null), /not known/);
});

// ─── Download ─────────────────────────────────────────────────────────────────

test("the layer's edit date is its data edit date (recorded layer resources)", () => {
  assert.equal(lib.layerEditedAt(SENATE_LAYER), "2026-08-28T10:06:19.434Z");
  assert.equal(lib.layerEditedAt(ASSEMBLY_LAYER), new Date(ASSEMBLY_LAYER.editingInfo.dataLastEditDate).toISOString());
  assert.equal(lib.layerEditedAt({ editingInfo: { lastEditDate: 0 } }), "1970-01-01T00:00:00.000Z");
  assert.equal(lib.layerEditedAt({}), null);
});

test("query URLs ask for GeoJSON in WGS 84, in OBJECTID order, a page at a time", () => {
  const u = new URL(lib.pageUrl(lib.LAYERS.SENATE, 1000, 1000));
  assert.equal(u.pathname, "/EbVsqZ18sv1kVJ3k/arcgis/rest/services/NYS_Senate_Districts/FeatureServer/0/query");
  for (const [k, v] of Object.entries({ where: "1=1", outFields: "*", outSR: "4326", f: "geojson", orderByFields: "OBJECTID ASC", resultOffset: "1000", resultRecordCount: "1000" })) {
    assert.equal(u.searchParams.get(k), v, k);
  }
  assert.equal(new URL(lib.countUrl(lib.LAYERS.ASSEMBLY)).searchParams.get("returnCountOnly"), "true");
});

/** A fake getJson over the fixture features: layer resource, count, then pages. */
function fakeServer(layerInfo, features, { count = features.length, error = null } = {}) {
  const calls = [];
  return {
    calls,
    getJson: async (url) => {
      calls.push(url);
      const u = new URL(url);
      if (!u.pathname.endsWith("/query")) return layerInfo;
      if (error) return { error };
      if (u.searchParams.get("returnCountOnly") === "true") return { count };
      const off = Number(u.searchParams.get("resultOffset"));
      const n = Number(u.searchParams.get("resultRecordCount"));
      const page = features.slice(off, off + n);
      return { type: "FeatureCollection", features: page, properties: { exceededTransferLimit: off + n < features.length } };
    },
  };
}

test("downloadLayer pages until it has every feature the count gave", async () => {
  const s = fakeServer({ ...SENATE_LAYER, maxRecordCount: 2 }, SENATE.features);
  const out = await lib.downloadLayer(lib.LAYERS.SENATE, s.getJson);
  assert.equal(out.features.length, 3);
  assert.equal(out.editedAt, "2026-08-28T10:06:19.434Z");
  assert.equal(s.calls.length, 4, "layer, count, two pages");
});

test("downloadLayer refuses a short layer and an ArcGIS error answer", async () => {
  await assert.rejects(lib.downloadLayer(lib.LAYERS.SENATE, fakeServer(SENATE_LAYER, SENATE.features, { count: 5 }).getJson), /got 3 features, the count query said 5/);
  await assert.rejects(lib.downloadLayer(lib.LAYERS.SENATE, fakeServer(SENATE_LAYER, [], { error: { code: 400, message: "Invalid query" } }).getJson), /ArcGIS error 400 Invalid query/);
});

test("layerRows needs every district once; featureRow reads either layer's field case", () => {
  const two = { ...lib.LAYERS.SENATE, districts: 2 };
  const rows = lib.layerRows(two, SENATE.features.slice(0, 2), { editedAt: "x", fetchedAt: FETCHED });
  assert.deepEqual(rows.map((r) => [r.district, r.name, r.party]), [[1, "Anthony H. Palumbo", "Republican"], [2, "Mario R. Mattera", "Republican"]]);
  assert.throws(() => lib.layerRows({ ...two, districts: 3 }, SENATE.features.slice(0, 2), { editedAt: "x", fetchedAt: FETCHED }), /missing 3/);
  const a = lib.featureRow(ASSEMBLY.features[0]);
  assert.equal(a.district, 90);
  assert.equal(a.district_phone, "914-779-8805");
  assert.equal(lib.featureRow(SENATE.features[2]).party, null, "SD-12 VACANT has no party");
});

test("writeLayer replaces a chamber's rows; re-running changes nothing", { skip }, () => {
  const path = join(dir, "rerun.db");
  const db = new Database(path);
  const layer = { ...lib.LAYERS.SENATE, districts: 2 };
  const rows = lib.layerRows(layer, SENATE.features.slice(0, 2), { editedAt: "2026-08-28T10:06:19.434Z", fetchedAt: FETCHED });
  lib.writeLayer(db, layer, rows);
  lib.writeLayer(db, layer, rows);
  assert.equal(db.prepare("SELECT count(*) n FROM districts").get().n, 2);
  assert.equal(db.prepare("SELECT value FROM sync_state WHERE key='districts_senate_edited_at'").get().value, "2026-08-28T10:06:19.434Z");
  db.close();
});

// ─── find_district ────────────────────────────────────────────────────────────

test("find_district: a seat whose layer name matches gets the layer's party; one that does not says the layer is older", { skip }, async () => {
  const r = await callTool(null, "find_district", { lat: 40.2, lon: -73.8 });
  assert.ok(!r.isError, text(r));
  const b = body(r);
  assert.equal(b.senate.district, 1);
  assert.equal(b.senate.sessionYear, SESSION);
  assert.deepEqual(b.senate.members, [{ memberId: 1001, shortName: "PALUMBO", fullName: "Anthony H. Palumbo", matchesLayer: true, party: "Republican" }]);
  assert.equal(b.senate.layer.name, "Anthony H. Palumbo");
  assert.equal(b.senate.layer.office, "400 W. Main Street, Suite 201, Riverhead NY 11901");
  assert.equal(b.senate.layer.layerEditedAt, "2026-08-28T10:06:19.434Z");
  assert.equal(b.assembly.district, 90);
  assert.equal(b.assembly.members[0].fullName, "Frank Jereis");
  assert.equal(b.assembly.members[0].matchesLayer, false);
  assert.equal("party" in b.assembly.members[0], false, "no party without a name match");
  assert.equal(b.assembly.layer.name, "Nader J. Sayegh");
  assert.match(b.assembly.note, /does not match this copy's member .*Frank Jereis.*The layer is older: last edited 2026-08-07/);
  assert.match(b.betanyc.note, /current district plan only/);
  const footer = r.content[1].text;
  assert.match(footer, /BetaNYC modified this data/);
  assert.match(footer, /Official record: NYS Senate Districts and NYS Assembly Districts \(New York State Office of Information Technology Services\), https:\/\/data\.gis\.ny\.gov\//);
  assert.match(footer, /Senate layer last edited 2026-08-28T10:06:19\.434Z; Assembly layer last edited/);
  assert.match(footer, /As of 2026-12-13T01:01:52-05:00/);
});

test("find_district: a point in Senate 1's hole is in Senate 2, not 1", { skip }, async () => {
  const b = body(await callTool(null, "find_district", { lat: 40.5, lon: -73.5 }));
  assert.equal(b.senate.district, 2);
  assert.equal(b.assembly.district, 90);
});

test("find_district: the second part of a MultiPolygon; a VACANT layer against a roster member", { skip }, async () => {
  const b = body(await callTool(null, "find_district", { lat: 40.2, lon: -71.2 }));
  assert.equal(b.senate.district, 12);
  assert.equal(b.senate.layer.name, "VACANT");
  assert.equal(b.senate.members[0].matchesLayer, false);
  assert.match(b.senate.note, /\(VACANT\) does not match .*Michael Gianaris/);
  assert.equal(b.assembly.district, 34);
  assert.equal(b.assembly.members[0].party, "Democratic", "González-Rojas matches GONZALEZ-ROJAS");
});

test("find_district: outside every shape says so, and spots swapped coordinates", { skip }, async () => {
  const b = body(await callTool(null, "find_district", { lat: 40.2, lon: -70 }));
  assert.equal(b.senate, null);
  assert.equal(b.assembly, null);
  assert.match(b.betanyc.note, /inside no Senate or Assembly district shape/);
  assert.doesNotMatch(b.betanyc.note, /swapped/);
  assert.match(body(await callTool(null, "find_district", { lat: -73.8, lon: 40.2 })).betanyc.note, /may be swapped/);
});

test("find_district: bad coordinates and unknown parameters are refused", { skip }, async () => {
  const r = await callTool(null, "find_district", { lat: 140, lon: -73.8 });
  assert.equal(r.isError, true);
  assert.match(text(r), /latitude/);
  const r2 = await callTool(null, "find_district", { lat: 40.7, lon: -74, address: "City Hall" });
  assert.equal(r2.isError, true);
  assert.match(text(r2), /does not accept 'address'/);
});

// ─── Party on member rows ─────────────────────────────────────────────────────

test("get_member from the local copy: party only when the layer's district and name match, current session only", { skip }, async () => {
  const pal = body(await callTool(null, "get_member", { member_id: 1001, chamber: "senate", session_year: SESSION }));
  assert.equal(pal.party, "Republican");
  assert.match(pal.betanyc.party_from, /Senate district layer \(ITS\), last edited 2026-08-28T10:06:19\.434Z, matched on district and name/);
  const jer = body(await callTool(null, "get_member", { member_id: 1090, chamber: "assembly", session_year: SESSION }));
  assert.equal("party" in jer, false, "AD-90's layer names Sayegh");
  const past = body(await callTool(null, "get_member", { member_id: 1001, chamber: "senate", session_year: SESSION - 2 }));
  assert.equal("party" in past, false, "the layer is about the current seat holders only");
});

test("list_members from the local copy adds party row by row", { skip }, async () => {
  const b = body(await callTool(null, "list_members", { chamber: "senate", session_year: SESSION }));
  const byName = Object.fromEntries(b.items.map((m) => [m.shortName, m.party ?? null]));
  assert.deepEqual(byName, { GIANARIS: null, MATTERA: "Republican", PALUMBO: "Republican" });
});

test("memberWithParty leaves a member alone without a matching layer row, or with a party already", () => {
  const layer = new Map([["SENATE:1", { chamber: "SENATE", district: 1, name: "Anthony H. Palumbo", party: "Republican", layer_edited_at: null }]]);
  const m = { sessionYear: SESSION, chamber: "SENATE", districtCode: 1, shortName: "PALUMBO" };
  assert.equal(memberWithParty(m, layer, SESSION).party, "Republican");
  assert.equal(memberWithParty({ ...m, districtCode: 2 }, layer, SESSION).party, undefined);
  assert.equal(memberWithParty({ ...m, party: "X" }, layer, SESSION).party, "X");
  assert.equal(memberWithParty({ ...m, sessionYear: undefined }, layer, SESSION).party, undefined, "no session on the row: no party");
});

test("a list summary row has no chamber: both chambers' district are tried, party only when exactly one matches", () => {
  const row = (chamber, district, name, party) => [`${chamber}:${district}`, { chamber, district, name, party, layer_edited_at: null }];
  // Recorded summary row shape (members table, 2025): no chamber, no fullName.
  const summary = { sessionMemberId: 2318, shortName: "PALUMBO", sessionYear: SESSION, districtCode: 1, alternate: false, memberId: 1489 };
  const layer = new Map([row("SENATE", 1, "Anthony H. Palumbo", "Republican"), row("ASSEMBLY", 1, "Tommy John Schiavoni", "Democratic")]);
  const out = memberWithParty(summary, layer, SESSION);
  assert.equal(out.party, "Republican");
  assert.match(out.betanyc.party_from, /Senate district layer/);
  const both = new Map([row("SENATE", 5, "Pat Smith", "Republican"), row("ASSEMBLY", 5, "Alex Smith", "Democratic")]);
  assert.equal(memberWithParty({ shortName: "SMITH", sessionYear: SESSION, districtCode: 5 }, both, SESSION).party, undefined, "ambiguous: no party");
});
