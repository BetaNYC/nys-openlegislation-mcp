/**
 * find_district and the party on member rows (#102), from the NYS Senate and Assembly district
 * layers that New York State's Office of Information Technology Services (ITS), GIS Program
 * Office, publishes on the NYS GIS Clearinghouse. scripts/fetch-districts.js saves them in the
 * local copy (table `districts`); scripts/lib/districts.js has the source and its terms.
 *
 * The shapes are used as they are. The layers' member name and party are not: they are edited by
 * hand and run months behind (seen 2026-12-12: AD-90 still Sayegh, SD-12 "VACANT"). So
 *  - find_district gives the layer's name and party with the layer's own edit date, beside the
 *    members our copy of the Senate's data has for that seat, and when they disagree says so and
 *    which of the two is older;
 *  - a member row gets `party` only when the layer's district and name both match it.
 * The shapes are the current plan only (the Senate layer says 2022, the Assembly layer 2024).
 */
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { provenance, toolError } from "./betanyc-tools.js";
import { currentSessionYear } from "./api.js";
import { FOOTER_SEP } from "./limits.js";
import { getSyncState, localDistrictCandidates, localDistrictRows, localSeatMembers, type DistrictRow } from "./db.js";
import { syncedAtWithZone } from "./syncTime.js";

// ─── Geometry ─────────────────────────────────────────────────────────────────

type Ring = number[][];
type Geometry = { type: "Polygon"; coordinates: Ring[] } | { type: "MultiPolygon"; coordinates: Ring[][] };

/** Is the point inside the ring? Ray casting (crossing number), x = longitude, y = latitude. */
export function inRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Is the point inside a GeoJSON Polygon or MultiPolygon? Even-odd over every ring: a point in an
 * outer ring and in one of its holes crosses twice and is outside. This does not depend on ring
 * order or winding, so it holds whether a hole comes as an inner ring or the layer splits a
 * shape into several polygons. A point exactly on an edge may fall either way.
 */
export function inGeometry(lon: number, lat: number, geometry: Geometry): boolean {
  const rings: Ring[] = geometry.type === "Polygon" ? geometry.coordinates : geometry.type === "MultiPolygon" ? geometry.coordinates.flat() : [];
  let inside = false;
  for (const ring of rings) if (inRing(lon, lat, ring)) inside = !inside;
  return inside;
}

// ─── Names ────────────────────────────────────────────────────────────────────

const SUFFIXES = new Set(["jr", "sr", "ii", "iii", "iv"]);

/** Lower-case words without accents or punctuation (a hyphen stays inside a word). */
export function nameWords(name: string | null | undefined): string[] {
  return (name ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => w && !SUFFIXES.has(w));
}

/**
 * Does the layer's name name this member? The member's surname (the first word of the Senate's
 * short name, such as GONZALEZ-ROJAS, or the last word of the full name) must be a word of the
 * layer's name. "VACANT" and an empty name match no one. Only ever used together with a matching
 * chamber and district.
 */
export function nameMatches(layerName: string | null, member: { shortName?: string | null; fullName?: string | null }): boolean {
  const words = new Set(nameWords(layerName));
  if (!words.size || words.has("vacant")) return false;
  const surnames = new Set<string>();
  const short = nameWords(member.shortName)[0];
  if (short) surnames.add(short);
  const full = nameWords(member.fullName);
  if (full.length) surnames.add(full[full.length - 1]);
  for (const s of surnames) if (words.has(s)) return true;
  return false;
}

// ─── Dates ────────────────────────────────────────────────────────────────────

const PLAN = "The shapes are the current district plan only (the Senate layer says it follows the 2022 redistricting, the Assembly layer 2024); there are no past years' maps.";

/** "Which is older" between the layer's edit date and our member roster's download date. */
export function olderSource(layerEditedAt: string | null, rosterAt: string | null): string {
  const a = layerEditedAt ? Date.parse(layerEditedAt) : NaN;
  const b = rosterAt ? Date.parse(rosterAt) : NaN;
  if (Number.isNaN(a) && Number.isNaN(b)) return "Neither the layer's edit date nor the roster's download date is recorded, so which is older is not known.";
  if (Number.isNaN(b)) return `The layer was last edited ${layerEditedAt}; this copy does not record when its members were downloaded, so which is older is not known.`;
  if (Number.isNaN(a)) return `This copy's members were downloaded ${rosterAt}; the layer gives no edit date, so which is older is not known.`;
  return a < b
    ? `The layer is older: last edited ${layerEditedAt}, while this copy's members were downloaded ${rosterAt}.`
    : `This copy's members are older: downloaded ${rosterAt}, while the layer was last edited ${layerEditedAt}.`;
}

// ─── find_district ────────────────────────────────────────────────────────────

const PUBLISHER = "New York State Office of Information Technology Services";
const CLEARINGHOUSE = "https://data.gis.ny.gov/";

type SeatMember = { memberId: number; shortName: string | null; fullName: string | null; matchesLayer: boolean };

function layerFields(d: DistrictRow) {
  return {
    name: d.name,
    party: d.party,
    phone: d.phone,
    districtPhone: d.district_phone,
    email: d.email,
    office: [d.address, d.address2, [d.city, d.state, d.zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
    layerEditedAt: d.layer_edited_at,
    sourceUrl: d.source_url,
  };
}

/** One chamber's part of the answer. */
async function seat(d: DistrictRow, session: number, rosterAt: string | null) {
  const rows = (await localSeatMembers(session, d.chamber, d.district)) ?? [];
  const members: SeatMember[] = rows.map((r) => {
    let fullName = r.full_name;
    try {
      fullName = fullName ?? JSON.parse(r.raw_json)?.fullName ?? null;
    } catch {
      /* raw_json unreadable: keep the column */
    }
    const m = { memberId: r.member_id, shortName: r.short_name, fullName };
    return { ...m, matchesLayer: nameMatches(d.name, m) };
  });
  const matched = members.filter((m) => m.matchesLayer);
  let note: string;
  if (!members.length) {
    note = `This copy of the Senate's data has no member for ${d.chamber} district ${d.district} in the ${session} session. The layer's name is shown as the layer has it. ${olderSource(d.layer_edited_at, rosterAt)}`;
  } else if (matched.length && matched.length === members.length) {
    note = `The layer's name matches this copy's member for the seat.`;
  } else if (matched.length) {
    note = `This copy lists ${members.length} members for the seat in the ${session} session (the seat changed hands); the layer names ${matched.map((m) => m.fullName ?? m.shortName).join(", ")}. ${olderSource(d.layer_edited_at, rosterAt)}`;
  } else {
    note = `The layer's name (${d.name ?? "none"}) does not match this copy's member${members.length > 1 ? "s" : ""} for the seat (${members.map((m) => m.fullName ?? m.shortName).join(", ")}). ${olderSource(d.layer_edited_at, rosterAt)} Check nysenate.gov or nyassembly.gov for who holds the seat now.`;
  }
  return {
    district: d.district,
    sessionYear: session,
    members: members.map((m) => (m.matchesLayer && d.party ? { ...m, party: d.party } : m)),
    layer: layerFields(d),
    note,
  };
}

/** find_district's answer, from the local copy only (no network call). */
export async function findDistrict(lat: number, lon: number): Promise<CallToolResult> {
  const candidates = await localDistrictCandidates(lon, lat);
  if (candidates === null) {
    return toolError(
      "find_district: this server's local copy has no district shapes. They are downloaded into the local copy with " +
        "`node scripts/fetch-districts.js` (no API key needed); a server without a local copy cannot answer this."
    );
  }
  const state = await getSyncState().catch(() => null);
  const rosterAt = syncedAtWithZone(state?.fetched_at_members);
  const session = currentSessionYear();
  const hits = candidates.filter((c) => {
    try {
      return inGeometry(lon, lat, JSON.parse(c.geometry_json));
    } catch {
      return false;
    }
  });
  const senate = hits.find((h) => h.chamber === "SENATE");
  const assembly = hits.find((h) => h.chamber === "ASSEMBLY");
  const payload: Record<string, unknown> = {
    point: { lat, lon },
    senate: senate ? await seat(senate, session, rosterAt) : null,
    assembly: assembly ? await seat(assembly, session, rosterAt) : null,
  };
  const notes = [PLAN, "The layers' name, party and contact fields are the State's, edited by hand and sometimes months behind; party is given on a member only when the layer's district and name both match that member."];
  if (!senate && !assembly) {
    notes.unshift(
      "The point is inside no Senate or Assembly district shape: it is outside New York State, or in water (the shapes are cut at the shoreline)." +
        (lat < 0 && lon > 0 ? " lat is negative and lon positive: they may be swapped (New York is near lat 40 to 45, lon -80 to -72)." : "")
    );
  } else if (!senate || !assembly) {
    notes.unshift(`The point is inside a ${senate ? "Senate" : "Assembly"} district shape but no ${senate ? "Assembly" : "Senate"} one; it may be on a shoreline or a boundary.`);
  }
  payload.betanyc = { note: notes.join(" ") };
  const p = provenance({
    sourceName: "NYS Senate Districts and NYS Assembly Districts",
    publisher: PUBLISHER,
    sourceUrl: CLEARINGHOUSE,
    kind: "snapshot",
    asOf: syncedAtWithZone(state?.fetched_at_districts) ?? undefined,
    changedByBetanyc: {
      kind: "modified-by-betanyc",
      detail:
        "the State's district shapes and member fields, saved on this machine as the layers give them; BetaNYC finds the " +
        "district shapes that hold the point and adds the members its copy of the Senate's Open Legislation data has for each seat",
    },
  });
  const edited = [senate, assembly].filter(Boolean).map((d) => `${d!.chamber === "SENATE" ? "Senate" : "Assembly"} layer last edited ${d!.layer_edited_at ?? "(no date given)"}`);
  const lines = [p.text, edited.length ? `${edited.join("; ")}.` : null, "Members: the Senate's Open Legislation data, local copy" + (rosterAt ? `, downloaded ${rosterAt}.` : ", download date not recorded.")].filter(Boolean);
  return { content: [{ type: "text", text: `${JSON.stringify(payload, null, 2)}${FOOTER_SEP}${lines.join("\n")}` }] };
}

// ─── Party on member rows ─────────────────────────────────────────────────────

type MemberLike = { chamber?: unknown; districtCode?: unknown; sessionYear?: unknown; shortName?: unknown; fullName?: unknown; betanyc?: unknown };

/**
 * The member with `party` when the layer's seat and name match it in the current session;
 * otherwise the member unchanged. The seat is the row's chamber and district. A member list's
 * summary rows carry no chamber (recorded: { sessionMemberId, shortName, sessionYear,
 * districtCode, alternate, memberId }); for those both chambers' row for that district number are
 * tried, and the party is added only when exactly one of them matches the name.
 */
export function memberWithParty<T extends MemberLike>(m: T, layer: Map<string, DistrictRow>, session = currentSessionYear()): T {
  if (!m || typeof m !== "object" || "party" in m) return m;
  if (m.sessionYear !== session || typeof m.districtCode !== "number") return m;
  const chambers = typeof m.chamber === "string" ? [m.chamber.toUpperCase()] : ["SENATE", "ASSEMBLY"];
  const names = { shortName: m.shortName as string, fullName: m.fullName as string };
  const hits = chambers
    .map((c) => layer.get(`${c}:${m.districtCode}`))
    .filter((d): d is DistrictRow => Boolean(d?.party) && nameMatches(d!.name, names));
  if (hits.length !== 1) return m;
  const d = hits[0];
  const prior = m.betanyc && typeof m.betanyc === "object" ? (m.betanyc as Record<string, unknown>) : {};
  return {
    ...m,
    party: d.party,
    betanyc: {
      ...prior,
      party_from: `the NYS GIS Clearinghouse ${d.chamber === "SENATE" ? "Senate" : "Assembly"} district layer (ITS), last edited ${d.layer_edited_at ?? "(no date given)"}, matched on district and name`,
    },
  };
}

/**
 * A local members answer (one member, or { items }) with `party` added where memberWithParty
 * allows. Unchanged when the copy has no district layers, or on any failure.
 */
export async function withLayerParty<P>(payload: P): Promise<P> {
  try {
    const rows = await localDistrictRows();
    if (!rows?.length || !payload || typeof payload !== "object") return payload;
    const layer = new Map(rows.map((r) => [`${r.chamber}:${r.district}`, r]));
    const items = (payload as { items?: unknown }).items;
    if (Array.isArray(items)) return { ...payload, items: items.map((m) => memberWithParty(m as MemberLike, layer)) };
    return memberWithParty(payload as MemberLike, layer) as P;
  } catch {
    return payload;
  }
}
