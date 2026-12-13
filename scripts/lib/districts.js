/**
 * scripts/lib/districts.js
 *
 * The NYS Senate and Assembly district layers (#102): New York State's Office of Information
 * Technology Services (ITS), GIS Program Office, publishes one polygon per district, with the
 * member's name, party and office contact fields, on the NYS GIS Clearinghouse
 * (https://data.gis.ny.gov/). scripts/fetch-districts.js downloads both layers into the local
 * corpus; src/districts.ts answers find_district from them.
 *
 * Terms (read 2026-12-13 from each item's ArcGIS metadata, `licenseInfo`): a disclaimer only.
 * "The State of New York, acting through the New York State Office of Information Technology
 * Services, makes no representations or warranties ... The User accepts the Data provided 'as
 * is' ..." It sets no limit on download or reuse.
 *
 * Built against Esri's ArcGIS REST API documentation:
 *  - Feature layer resource (`<FeatureServer>/0?f=json`): `editingInfo.lastEditDate` and
 *    `editingInfo.dataLastEditDate` (epoch milliseconds), `maxRecordCount`, and
 *    `advancedQueryCapabilities.supportsPagination`.
 *  - Query (Feature Service/Layer),
 *    https://developers.arcgis.com/rest/services-reference/enterprise/query-feature-service-layer/:
 *    `where`, `outFields`, `returnCountOnly`, `f=geojson` with `outSR=4326` (RFC 7946 output),
 *    `orderByFields`, and paging with `resultOffset` / `resultRecordCount` (at most the layer's
 *    maxRecordCount). `exceededTransferLimit: true` means more records remain; the count query
 *    is checked as well, so a layer is never saved short.
 * Geometry is saved as the layer gives it: no simplification, no rounding.
 */

/** The two layers. `itemId` is the ArcGIS item; `service` its FeatureServer (from the item's `url`). */
export const LAYERS = {
  SENATE: {
    chamber: "SENATE",
    title: "NYS Senate Districts",
    itemId: "789201a43191477dbbc2078864a05bf1",
    page: "https://data.gis.ny.gov/datasets/789201a43191477dbbc2078864a05bf1_0",
    service: "https://services6.arcgis.com/EbVsqZ18sv1kVJ3k/arcgis/rest/services/NYS_Senate_Districts/FeatureServer/0",
    districts: 63,
  },
  ASSEMBLY: {
    chamber: "ASSEMBLY",
    title: "NYS Assembly Districts",
    itemId: "bce964dbd79049e6880c6070d54aab80",
    page: "https://data.gis.ny.gov/datasets/bce964dbd79049e6880c6070d54aab80_0",
    service: "https://services6.arcgis.com/EbVsqZ18sv1kVJ3k/arcgis/rest/services/NYS_Assembly_Districts/FeatureServer/0",
    districts: 150,
  },
};

/** The layers' attribute fields, by the lower-cased name (the Senate layer says DISTRICT and
 * NAME, the Assembly layer District and Name), to our column names. */
const FIELD_COLUMNS = {
  district: "district",
  name: "name",
  party: "party",
  phone: "phone",
  email: "email",
  dist_phone: "district_phone",
  address: "address",
  address2: "address2",
  city: "city",
  state: "state",
  zip: "zip",
};

/** The table find_district reads. One row per chamber and district, replaced whole on each download. */
export function ensureDistrictsSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS districts (
      chamber         TEXT NOT NULL,
      district        INTEGER NOT NULL,
      name            TEXT,
      party           TEXT,
      phone           TEXT,
      email           TEXT,
      district_phone  TEXT,
      address         TEXT,
      address2        TEXT,
      city            TEXT,
      state           TEXT,
      zip             TEXT,
      min_lon         REAL NOT NULL,
      min_lat         REAL NOT NULL,
      max_lon         REAL NOT NULL,
      max_lat         REAL NOT NULL,
      geometry_json   TEXT NOT NULL,
      layer_edited_at TEXT,
      fetched_at      TEXT NOT NULL,
      source_url      TEXT NOT NULL,
      PRIMARY KEY (chamber, district)
    );
    CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT);
  `);
}

/** The layer resource URL. */
export const layerInfoUrl = (layer) => `${layer.service}?f=json`;

/** The count query URL. */
export function countUrl(layer) {
  const q = new URLSearchParams({ where: "1=1", returnCountOnly: "true", f: "json" });
  return `${layer.service}/query?${q}`;
}

/** One page of features as GeoJSON in WGS 84 (outSR=4326), in OBJECTID order. */
export function pageUrl(layer, offset, count) {
  const q = new URLSearchParams({
    where: "1=1",
    outFields: "*",
    returnGeometry: "true",
    outSR: "4326",
    orderByFields: "OBJECTID ASC",
    resultOffset: String(offset),
    resultRecordCount: String(count),
    f: "geojson",
  });
  return `${layer.service}/query?${q}`;
}

/** ArcGIS answers some failures with HTTP 200 and `{ error: { code, message } }`. */
function arcgisError(body, what) {
  if (body && typeof body === "object" && body.error) {
    const e = body.error;
    return new Error(`${what}: ArcGIS error ${e.code ?? ""} ${e.message ?? ""}`.trim());
  }
  return null;
}

/** Epoch milliseconds to an ISO time in UTC, or null. */
export function isoFromEpoch(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The layer's own last edit: its data edit date when given, else its last edit date. */
export function layerEditedAt(info) {
  const e = info?.editingInfo ?? {};
  return isoFromEpoch(e.dataLastEditDate) ?? isoFromEpoch(e.lastEditDate);
}

/** Every polygon ring's points, for a Polygon or MultiPolygon. Throws on any other geometry. */
export function ringsOf(geometry) {
  if (geometry?.type === "Polygon") return geometry.coordinates;
  if (geometry?.type === "MultiPolygon") return geometry.coordinates.flat();
  throw new Error(`expected a Polygon or MultiPolygon, got ${geometry?.type ?? "no geometry"}`);
}

/** [minLon, minLat, maxLon, maxLat] of a polygon geometry. */
export function bboxOf(geometry) {
  let [a, b, c, d] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const ring of ringsOf(geometry)) {
    for (const [x, y] of ring) {
      if (x < a) a = x;
      if (y < b) b = y;
      if (x > c) c = x;
      if (y > d) d = y;
    }
  }
  if (!Number.isFinite(a)) throw new Error("empty geometry");
  return [a, b, c, d];
}

/** A feature's attributes under our column names (null when absent or blank). */
export function featureRow(feature) {
  const props = {};
  for (const [k, v] of Object.entries(feature?.properties ?? {})) props[k.toLowerCase()] = v;
  const row = {};
  for (const [field, col] of Object.entries(FIELD_COLUMNS)) {
    const v = props[field];
    row[col] = v === undefined || v === null || (typeof v === "string" && !v.trim()) ? null : typeof v === "string" ? v.trim() : v;
  }
  row.district = Number(row.district);
  if (!Number.isInteger(row.district)) throw new Error(`a feature has no whole district number (${JSON.stringify(props.district)})`);
  return row;
}

/**
 * Download one layer: its edit date, the count, then every page of GeoJSON.
 * `getJson(url)` does one request and returns the parsed body (it paces itself).
 * Returns { info, editedAt, features }.
 */
export async function downloadLayer(layer, getJson) {
  const info = await getJson(layerInfoUrl(layer));
  const err1 = arcgisError(info, `${layer.title} layer`);
  if (err1) throw err1;
  const pageSize = Math.min(Number(info.maxRecordCount) || 1000, 1000);
  const counted = await getJson(countUrl(layer));
  const err2 = arcgisError(counted, `${layer.title} count`);
  if (err2) throw err2;
  const total = counted?.count;
  if (!Number.isInteger(total) || total < 1) throw new Error(`${layer.title}: the count query gave ${JSON.stringify(total)}`);
  const features = [];
  for (let offset = 0; features.length < total; ) {
    const page = await getJson(pageUrl(layer, offset, pageSize));
    const err3 = arcgisError(page, `${layer.title} page at ${offset}`);
    if (err3) throw err3;
    if (page?.type !== "FeatureCollection" || !Array.isArray(page.features)) {
      throw new Error(`${layer.title}: the page at ${offset} is not a GeoJSON FeatureCollection`);
    }
    if (page.features.length === 0) break;
    features.push(...page.features);
    offset += page.features.length;
    const more = page.exceededTransferLimit ?? page.properties?.exceededTransferLimit;
    if (more === false && features.length < total) break;
  }
  if (features.length !== total) throw new Error(`${layer.title}: got ${features.length} features, the count query said ${total}`);
  return { info, editedAt: layerEditedAt(info), features };
}

/** The rows to save for one layer, checked: every district 1..N exactly once. Throws otherwise. */
export function layerRows(layer, features, { editedAt, fetchedAt }) {
  const rows = features.map((f) => {
    const row = featureRow(f);
    const [minLon, minLat, maxLon, maxLat] = bboxOf(f.geometry);
    return {
      ...row,
      chamber: layer.chamber,
      min_lon: minLon,
      min_lat: minLat,
      max_lon: maxLon,
      max_lat: maxLat,
      geometry_json: JSON.stringify(f.geometry),
      layer_edited_at: editedAt,
      fetched_at: fetchedAt,
      source_url: layer.page,
    };
  });
  const seen = new Set(rows.map((r) => r.district));
  const missing = [];
  for (let d = 1; d <= layer.districts; d++) if (!seen.has(d)) missing.push(d);
  if (rows.length !== layer.districts || missing.length) {
    throw new Error(
      `${layer.title}: expected districts 1 to ${layer.districts} once each; got ${rows.length} features` +
        (missing.length ? `, missing ${missing.slice(0, 10).join(", ")}` : "")
    );
  }
  return rows;
}

/**
 * Replace one chamber's rows in one transaction and record its dates in sync_state:
 * districts_<chamber>_edited_at (the layer's own edit date) and districts_<chamber>_fetched_at.
 * Safe to re-run: the chamber's rows are deleted and written again together.
 */
export function writeLayer(db, layer, rows) {
  ensureDistrictsSchema(db);
  const del = db.prepare("DELETE FROM districts WHERE chamber = ?");
  const ins = db.prepare(`
    INSERT INTO districts (chamber, district, name, party, phone, email, district_phone, address, address2,
      city, state, zip, min_lon, min_lat, max_lon, max_lat, geometry_json, layer_edited_at, fetched_at, source_url)
    VALUES (@chamber, @district, @name, @party, @phone, @email, @district_phone, @address, @address2,
      @city, @state, @zip, @min_lon, @min_lat, @max_lon, @max_lat, @geometry_json, @layer_edited_at, @fetched_at, @source_url)
  `);
  const state = db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value");
  db.transaction(() => {
    del.run(layer.chamber);
    for (const r of rows) ins.run(r);
    const key = layer.chamber.toLowerCase();
    state.run(`districts_${key}_edited_at`, rows[0].layer_edited_at ?? "");
    state.run(`districts_${key}_fetched_at`, rows[0].fetched_at);
  })();
}

/** After both layers are written: the time find_district and about_data give for the download. */
export function writeFetchedAt(db, fetchedAt) {
  db.prepare("INSERT INTO sync_state (key, value) VALUES ('fetched_at_districts', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(fetchedAt);
}
