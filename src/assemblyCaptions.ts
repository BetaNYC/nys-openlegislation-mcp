/**
 * The Assembly's own video captions and video index in answers (#183).
 *
 * The Assembly's video host (Granicus) publishes two things with a video: live captions, and an
 * index of titled points ("A11570" at 00:06:21). The local copy holds both, filled only by
 * scripts/import-assembly-captions.js. They are the Assembly's, not BetaNYC's speech recognition
 * (machineTranscripts.ts), so answers keep them in their own `assembly_captions` field.
 *
 * Links: the player has no link to a second, but an index point's id is the `meta_id` its bill
 * pages link with, which opens the video at that point. So a floor bill in the index gets an exact
 * link, and a caption passage gets the link of the last point before it and the time to go on to.
 */
import { queryCorpus, sessionOf } from "./db.js";
import { confirmedAt, passagesIn, plainPassage } from "./billDiscussion.js";
import { billNumberQuery, FINDER_KIND, hideBroken, hideResolutions, offsetOf, type BillName } from "./machineTranscripts.js";

type Row = Record<string, any>;

export const CAPTIONS_LABEL = "Assembly captions";
export const CAPTIONS_NOTE =
  "assembly_captions: the live captions the New York State Assembly publishes with its video, typed while people spoke. " +
  "They are not an official transcript: words, names and bill numbers can be wrong or missing, and the words can come up " +
  "a few seconds after they were said. Check the video before quoting.";

/** At most this many videos, and passages of one video, in one answer. */
export const CAPTIONS_MAX_VIDEOS = 8;
export const CAPTIONS_MAX_PASSAGES = 2;
const MAX_TIMES = 40;
/** A point further back than this is no help in finding a passage. */
const POINT_WITHIN_S = 900;
/** A day's bills listed with their times, at most. */
export const CAPTIONS_MAX_BILLS = 60;

/** `opens_at`: where the link opens the video, when that is an index point; `offset`: where the words are. */
export type CaptionPassage = { url: string; opens_at: string | null; offset: string; text: string; named_as?: string };
export type CaptionItem = {
  label: typeof CAPTIONS_LABEL;
  date: string; session_year: number; chambers: string[]; kind: string; title: string;
  source_id: string; url: string; duration_s: number | null;
  /** "partial": captions cover only part of the video. "none": index only. */
  captions: "yes" | "partial" | "none";
  passages?: CaptionPassage[];
  /** Every time the captions name the bill, when that is more often than `passages` shows. */
  named_at?: string[];
  /** One day's list: the bills in the Assembly's index of this video, with their times. */
  bills?: string[];
  more_bills?: number;
};
export type CaptionList = { items: CaptionItem[]; more: number };
export type IndexMoment = { date: string; url: string; offset: string; title: string; print: string };

function hasTables(db: any): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assembly_index_points'").get());
}

const pointUrl = (clipUrl: string, id: string) => `${clipUrl}&meta_id=${id}`;
const chambersOf = (c: string) => (c === "joint" ? ["senate", "assembly"] : [c]);

function item(r: Row): CaptionItem {
  return {
    label: CAPTIONS_LABEL, date: r.event_date, session_year: r.session_year, chambers: chambersOf(r.chamber), kind: FINDER_KIND[r.kind] ?? r.kind,
    title: r.title, source_id: r.source_id, url: r.url, duration_s: r.duration_s ?? null, captions: r.captions,
  };
}

/** Where the Assembly's video index lists a bill, or the same bill's print in the other house (the
 * floor often takes up the Senate's print), oldest first. Null when the copy has no such tables. */
export function indexMoments(names: BillName[], session: number): Promise<IndexMoment[] | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    const prints = names.map((n) => `${n.chamber}${Number(n.number)}`);
    const rows = db.prepare(`SELECT c.event_date, c.url, p.time_s, p.point_id, p.title, p.bill FROM assembly_index_points p
      JOIN assembly_clips c ON c.source_id = p.source_id
      WHERE p.bill IN (${prints.map(() => "?").join(", ")}) AND c.session_year = ? AND c.kind = 'floor' ORDER BY c.event_date, c.source_id, p.time_s`).all(...prints, session) as Row[];
    return rows.map((r) => ({ date: r.event_date, url: pointUrl(r.url, r.point_id), offset: offsetOf(r.time_s), title: r.title, print: r.bill }));
  });
}

/**
 * The clerk reads "ASSEMBLY 7442, CALENDAR 97": a bill number with no "bill" or "number" said.
 * The matcher wants the word, so it is put in for matching, in odd capitals no caption has, and
 * taken out again (unmark) before a passage is shown.
 */
const MARK = "nUmBeR ";
const markFloorNumbers = (t: string) =>
  t.replace(/\b(Assembly|Senate)\s+(?=0*\d{3,5}(?:-?[A-Z])?,?\s+(?:Rules|Calendar|an act|M[rs]s?\b|Senator|Committee))/gi, `$1 ${MARK}`);
const unmark = (t: string) => t.replaceAll(MARK, "");

/**
 * Numbers in captions that only look like a print, hidden from the match (all seen in the 2025 and
 * 2026 captions): "A .275 HITTER", "A29-YEAR-OLD SON", "A23.FAVE MILLION", "PART A53", "AYES 1 A45
 * NOS 0", and a number the caption broke off or typed again ("S-1056- 8", "NUMBER 84 -- 8303"), a year ("THE LAWS OF A2016"), a possessive ("D.O.T.'S 8400 EMPLOYEES"), or a
 * bill of the year said before it ("2023 WE SUPPORTED SENATE BILL 154"), when `session` is not that year's.
 */
const hideLookalikes = (t: string, session: number) =>
  t.replace(/\bA\s+(?=\.\d)/g, "# ")
    .replace(/(['\u2019])S(?=\s+\d)/gi, "$1#")
    .replace(/\b((?:19|20)\d\d)(,? (?:we|i|they|you|the (?:senate|assembly|legislature|governor)) \w+ed (?:the )?(?:Senate|Assembly) (?:Bill )?(?:Number )?)\d+/gi,
      (m, year, words) => (sessionOf(Number(year)) === session ? m : `${year}${words}#`))
    .replace(/\b(Part\s+[AS]|laws\s+of\s+A)-?(?=\d)/gi, "$1#")
    .replace(/\b([AS][-.]?)?(\d{1,5}[A-Z]?)(?=-year|\.[A-Z]{2}|\s+(?:nos|nays)\b|\s*--\s*\d|-\s\d|\s+is\s+\d)/gi, "#");

/** The second a passage names the bill: its caption line's, not the passage's first. `mention`: where
 * the confirmed mention starts in `shown`, so "7442 PEOPLE" said before it is not taken for the bill. */
function secondOf(row: Row, shown: string, number: string, mention: number): number {
  const digits = new RegExp(`(?<!\\d)0*${number}(?!\\d)`, "g");
  // Where the number stands in the text as matched; hidden numbers and the mark moved it a little.
  const at = unmark(shown.slice(0, mention + Math.max(0, shown.slice(mention).search(digits)))).length;
  const places = [...String(row.text).matchAll(digits)].map((m) => m.index!);
  const place = places.length ? places.reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a)) : 0;
  const lines = String(row.lines).split(",").map(Number);
  let second = lines[1];
  for (let k = 0; k < lines.length; k += 2) if (lines[k] <= place + 2) second = lines[k + 1];
  return second;
}

/** People speak of a bill they are about to put in, but not weeks ahead. */
const BEFORE_INTRODUCED_MS = 7 * 86_400_000;

/**
 * The videos whose captions name a bill, newest first: at most CAPTIONS_MAX_VIDEOS, with how many
 * more. Only a mention that says the chamber counts ("ASSEMBLY NUMBER 7442", "S1234"), read as the
 * machine transcripts' are, in the bill's own session.
 * A video from before the bill was introduced names an older bill with the same number, so it is left out
 * (no floor bill in the Assembly's index of 2025 and 2026 comes before its bill's date). When the copy does
 * not have the bill, so its date is not known, only a video whose index lists the bill counts.
 * `names`: the bill first, then its prints in the other house.
 */
export function captionMentions(names: BillName[], session: number): Promise<CaptionList | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    const hits = db.prepare(`SELECT s.source_id, s.i FROM assembly_caption_fts f JOIN assembly_caption_segments s ON s.seg_id = f.rowid
      JOIN assembly_clips c ON c.source_id = s.source_id WHERE assembly_caption_fts MATCH ? AND c.session_year = ?
      ORDER BY c.event_date DESC, s.source_id, s.i`).all(names.map((n) => billNumberQuery(n.chamber, n.number)).join(" OR "), session) as Array<{ source_id: string; i: number }>;
    const seg = db.prepare("SELECT * FROM assembly_caption_segments WHERE source_id = ? AND i = ?");
    // The bill's own point when the index has one at the passage, else the last point before it.
    const own = db.prepare("SELECT time_s, point_id FROM assembly_index_points WHERE source_id = ? AND bill = ? AND time_s BETWEEN ? AND ? ORDER BY time_s LIMIT 1");
    const before = db.prepare("SELECT time_s, point_id FROM assembly_index_points WHERE source_id = ? AND time_s BETWEEN ? AND ? ORDER BY time_s DESC LIMIT 1");
    const clip = db.prepare("SELECT * FROM assembly_clips WHERE source_id = ?");
    const floor = db.prepare("SELECT 1 FROM assembly_clips WHERE source_id = ? AND kind = 'floor'");
    const listed = db.prepare("SELECT 1 FROM assembly_index_points WHERE source_id = ? AND bill = ?");
    const resolution = db.prepare("SELECT 1 FROM assembly_index_points WHERE source_id = ? AND title = ?");
    const born = new Map(names.map((n) => [n, Date.parse(String((db.prepare("SELECT MIN(published_date) AS d FROM bills WHERE session_year = ? AND base_print_no = ?")
      .get(session, `${n.chamber}${Number(n.number)}`) as Row | undefined)?.d ?? "").slice(0, 10))]));
    // On the floor the index settles two doubts: a short number is mostly the start of a longer one
    // the caption broke off, and a number the index gives as a resolution (K00541) is that one.
    const plausible = (id: string, n: BillName) => {
      if (born.get(n)! - Date.parse((clip.get(id) as Row).event_date) > BEFORE_INTRODUCED_MS) return false;
      if (listed.get(id, `${n.chamber}${Number(n.number)}`)) return true;
      if (Number.isNaN(born.get(n)!)) return false;
      return !floor.get(id) || (n.number.length > 2 && !(n.chamber === "A" && resolution.get(id, `K${n.number.padStart(5, "0")}`)));
    };
    const text = (r: Row | undefined) => (r ? markFloorNumbers(plainPassage(r.text)) : "");
    const found = new Map<string, CaptionItem & { times: string[] }>();
    for (const h of hits) {
      const [prev, cur, next] = [h.i - 1, h.i, h.i + 1].map((i) => seg.get(h.source_id, i) as Row | undefined);
      const t = [text(prev), text(cur), text(next)];
      const shown = hideLookalikes(hideBroken(hideResolutions(t[1], t[2])), session);
      const at = (n: BillName) => confirmedAt(t[0], shown, t[2], n.chamber, n.number, session);
      const name = names.find((n) => at(n) !== null && plausible(h.source_id, n));
      if (!name) continue; // over-matched, a resolution, or the chamber was not said
      let it = found.get(h.source_id);
      if (!it) found.set(h.source_id, (it = { ...item(clip.get(h.source_id) as Row), passages: [], times: [] }));
      const second = secondOf(cur!, shown, name.number, at(name)!);
      it.times.push(offsetOf(second));
      if (it.passages!.length >= CAPTIONS_MAX_PASSAGES) continue;
      const p = (own.get(h.source_id, `${name.chamber}${Number(name.number)}`, second - 60, second + 60) ??
        before.get(h.source_id, second - POINT_WITHIN_S, second)) as Row | undefined;
      it.passages!.push({
        url: p ? pointUrl(it.url, p.point_id) : it.url, opens_at: p ? offsetOf(p.time_s) : null, offset: offsetOf(second),
        text: unmark(passagesIn(t[1], name.chamber, name.number, { session, max: 1, before: 150, after: 250 })[0] ?? t[1].slice(0, 400)),
        ...(name === names[0] ? {} : { named_as: `${name.chamber}${name.number}` }),
      });
    }
    const all = [...found.values()].map(({ times, ...it }) => (times.length > it.passages!.length ? { ...it, named_at: times.slice(0, MAX_TIMES) } : it));
    return { items: all.slice(0, CAPTIONS_MAX_VIDEOS), more: Math.max(0, all.length - CAPTIONS_MAX_VIDEOS) };
  });
}

/** One day's Assembly videos, for find_video_by_date, each with the bills its index lists. A joint
 * hearing is found from either chamber. Null when the copy has no such tables. */
export function assemblyVideosOn(date: string, chamber?: string, kind?: string): Promise<CaptionList | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    const bills = db.prepare("SELECT title, time_s FROM assembly_index_points WHERE source_id = ? AND bill IS NOT NULL ORDER BY time_s");
    const items = (db.prepare("SELECT * FROM assembly_clips WHERE event_date = ? ORDER BY kind, title, source_id").all(date) as Row[])
      .map((r) => ({ r, it: item(r) }))
      .filter(({ it }) => (!chamber || it.chambers.includes(chamber)) && (!kind || it.kind === kind))
      .map(({ r, it }) => {
        const all = (bills.all(r.source_id) as Row[]).map((b) => `${b.title} at ${offsetOf(b.time_s)}`);
        return { ...it, ...(all.length ? { bills: all.slice(0, CAPTIONS_MAX_BILLS) } : {}), ...(all.length > CAPTIONS_MAX_BILLS ? { more_bills: all.length - CAPTIONS_MAX_BILLS } : {}) };
      });
    return { items, more: 0 };
  });
}

/** When the Assembly's captions were last imported into this copy (sync_state), or null. */
export function captionsImportedAt(): Promise<string | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    return ((db.prepare("SELECT value FROM sync_state WHERE key = 'assembly_captions_imported_at'").get() as Row | undefined)?.value as string) ?? null;
  }).then((v) => v ?? null);
}

/** The note for an answer that lists them. */
export function captionsNote(list: CaptionList): string {
  const has = (f: (i: CaptionItem) => unknown) => list.items.some(f);
  const twins = [...new Set(list.items.flatMap((i) => i.passages ?? []).map((p) => p.named_as).filter(Boolean))];
  return CAPTIONS_NOTE +
    (has((i) => i.passages) ? " A passage's link opens the video at opens_at, a point in the Assembly's own index; the words are at offset. With no opens_at it opens at the start." : "") +
    (twins.length ? ` A passage marked named_as says the number of the same bill in the other house (${twins.join(", ")}).` : "") +
    (has((i) => i.named_at) ? ` named_at gives the times the bill is named (the first ${MAX_TIMES} at most).` : "") +
    (has((i) => i.captions === "partial") ? " captions: \"partial\" means only part of that video has captions, so a bill can be missing from them." : "") +
    (has((i) => i.bills) ? " bills lists what the Assembly's index of that video names, with times; find_bill_video gives a link for each." : "");
}

/** The list cut to a size: `videos` of it, `per` passages each of at most `chars`, `bills` a video. */
export function shrinkCaptions(list: CaptionList, videos: number, per: number, chars: number, bills: number): CaptionList {
  const items = list.items.slice(0, videos).map((it) => ({
    ...it,
    ...(it.passages ? { passages: it.passages.slice(0, per).map((p) => (p.text.length > chars ? { ...p, text: `${p.text.slice(0, chars).trimEnd()}…` } : p)) } : {}),
    ...(it.bills && it.bills.length > bills ? { bills: it.bills.slice(0, bills), more_bills: (it.more_bills ?? 0) + it.bills.length - bills } : {}),
  }));
  return { items, more: list.more + list.items.length - items.length };
}

/** The footer's count line, which the size limit never cuts. */
export function captionsCountLine(list: CaptionList, kind: "bill" | "date"): string {
  const total = list.items.length + list.more;
  const what = kind === "bill" ? `${total === 1 ? "video names" : "videos name"} this bill in the Assembly's captions` : `Assembly video${total === 1 ? "" : "s"} of this day`;
  return `Assembly captions: ${total} ${what}; ${list.items.length} listed in assembly_captions${list.more ? `, ${list.more} more not listed in this answer` : ""}.`;
}

/** The source line for an answer that uses the captions or the index. */
export function captionsSourceLine(importedAt: string | null): string {
  return `Assembly video captions and index: published by the New York State Assembly with its video (nystateassembly.granicus.com); collected, dated and searched by BetaNYC (topic assembly-captions)${importedAt ? `; loaded into this copy ${importedAt}` : ""}. Captions are not an official transcript.`;
}
