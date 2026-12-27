/**
 * Machine transcripts in answers (#199).
 *
 * A machine transcript is made by BetaNYC's speech recognition from a video; it is never the
 * official record. The local copy holds them in video_sittings, video_recordings,
 * machine_transcripts and machine_transcript_segments (+ machine_transcript_fts), filled only by
 * scripts/import-machine-transcripts.js. Answers list them in their own `machine_transcripts`
 * field, never inside the official events, always labeled "machine transcript".
 *
 * Links: a YouTube video opens at the second (`&t=<s>`). The Assembly's Granicus player has no
 * link to a second: its own bill pages point at a bookmark (meta_id) and print the offset beside
 * it ("(@ 04:14:02)"), and we hold no bookmark for a machine-transcript moment. So a Granicus
 * moment is the clip link plus its offset, and the answer says so.
 */
import { queryCorpus } from "./db.js";
import { passagesIn, segmentMention, plainPassage } from "./billDiscussion.js";

type Row = Record<string, any>;

export const MACHINE_LABEL = "machine transcript";
export const MACHINE_NOTE =
  "machine_transcripts: text made by BetaNYC's speech recognition from the video. It is not the official record: it can " +
  "mishear words, numbers and names, and it is listed apart from the official transcripts and records. Each passage links " +
  "to the video where that part of the text starts, so the words can come up to about half a minute after the link " +
  "opens; check them there before quoting.";
export const MACHINE_SPEAKER_NOTE =
  " A speaker name, where shown, is a machine guess (is_guess: true, with how it was guessed), never a confirmed name; " +
  "Assembly recordings carry no names yet.";

/** HH:MM:SS of a second count. */
export function offsetOf(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

export type TimedLink = { url: string; start_s: number; offset: string; opens_at_second: boolean; how?: string };

/** A link to a moment in a recording: YouTube at the second, Granicus as the clip and its offset. */
export function timedLink(sourceId: string, url: string, seconds: number): TimedLink {
  const start = Math.max(0, Math.floor(seconds));
  const offset = offsetOf(start);
  if (sourceId.startsWith("yt:")) return { url: `${url}&t=${start}`, start_s: start, offset, opens_at_second: true };
  return {
    url, start_s: start, offset, opens_at_second: false,
    how: `The Assembly's video player (Granicus) has no link to a second: open the clip and go to ${offset}.`,
  };
}

export type MachineSitting = {
  sitting_id: string; event_date: string; session_year: number; chamber: string; chambers: string[]; kind: string;
  session_type: string; fiscal_year: string | null;
};
export type MachineSpeaker = { label: string | null; name_guess: string; name_source: string; is_guess: true };
/** `named_as`: the print the passage names, when it is another number of the same bill. */
export type MachinePassage = TimedLink & { end_s: number; text: string; named_as?: string; speaker?: MachineSpeaker };
export type MachineItem = {
  label: typeof MACHINE_LABEL;
  sitting: MachineSitting;
  recording: { source_id: string; title: string; url: string; duration_s: number };
  made: { engine: string; made_at: string; generation: string | null };
  segments: number;
  opens_at?: TimedLink;
  passages?: MachinePassage[];
  /** When the recording names the bill more often than `passages` shows: the times it does. */
  named_at?: string[];
};

/** The data key's kinds, as the video finder names them. */
export const FINDER_KIND: Record<string, string> = { floor: "floor_session", committee: "committee_meeting", hearing: "public_hearing" };

function hasTables(db: any): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_transcript_segments'").get());
}

function item(r: Row): MachineItem {
  return {
    label: MACHINE_LABEL,
    sitting: {
      sitting_id: r.sitting_id, event_date: r.event_date, session_year: r.session_year, chamber: r.chamber,
      chambers: String(r.chambers).split(","), kind: r.kind, session_type: r.session_type, fiscal_year: r.fiscal_year ?? null,
    },
    recording: { source_id: r.source_id, title: r.title, url: r.url, duration_s: r.duration_s },
    made: { engine: r.engine, made_at: r.made_at, generation: r.generation ?? null },
    segments: r.segments,
  };
}

const BASE = `SELECT s.sitting_id, s.event_date, s.session_year, s.chamber, s.chambers, s.kind, s.session_type, s.fiscal_year,
  r.source_id, r.title, r.url, r.duration_s, m.engine, m.made_at, m.generation, m.segments
  FROM machine_transcripts m JOIN video_recordings r ON r.source_id = m.source_id JOIN video_sittings s ON s.sitting_id = r.sitting_id
  WHERE m.label = 'machine'`;

function speakerOf(seg: Row): MachineSpeaker | undefined {
  return seg.speaker_name_guess
    ? { label: seg.speaker_label ?? null, name_guess: seg.speaker_name_guess, name_source: seg.speaker_name_source, is_guess: true }
    : undefined;
}

/**
 * The machine transcripts of one day, for find_video_by_date: each recording with where its speech
 * starts. A joint sitting is found from either chamber. `kind` is the finder's kind; an "event"
 * sitting is listed only when no kind is asked. Null when the copy has no such tables.
 */
export function machineTranscriptsOn(date: string, chamber?: string, kind?: string): Promise<MachineItem[] | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    const rows = db.prepare(`${BASE} AND s.event_date = ? ORDER BY s.chamber, s.kind, s.ordinal, r.source_id`).all(date) as Row[];
    const first = db.prepare("SELECT start_s FROM machine_transcript_segments WHERE source_id = ? ORDER BY i LIMIT 1");
    return rows
      .filter((r) => !chamber || r.chamber === chamber || String(r.chambers).split(",").includes(chamber))
      .filter((r) => !kind || FINDER_KIND[r.kind] === kind)
      .map((r) => {
        const it = item(r);
        const start = (first.get(r.source_id) as Row | undefined)?.start_s ?? 0;
        it.opens_at = timedLink(r.source_id, r.url, start);
        return it;
      });
  });
}

/** At most this many recordings, and passages per recording, in one answer. */
export const MACHINE_MAX_RECORDINGS = 10;
export const MACHINE_MAX_PASSAGES = 3;
/** Every place a recording names the bill, as times only, up to this many. */
export const MACHINE_MAX_TIMES = 40;

/**
 * Bill numbers joined at the thousands (#177 review): "S10,571" -> "S10571", "10,571A" ->
 * "10571A". The importer indexes text through the same function (scripts/lib/machine-transcripts.js
 * normalizeBillNumbers; a test keeps the two equal), and matches read normalized text, so a
 * number is never S10 followed by 571.
 * A thousands group is exactly 3 digits after the comma; a comma after it that does not start
 * another such group ends the number ("Senate Print 10,571, by Senator Smith" is S10571;
 * #177 review, round 3), and the next number of a list may start there ("1,234,5,678" is 1234 and
 * 5678). A count after "in" or "of" that would read as a year stays apart ("in 2,027 homes"; #208).
 * Speech recognition also breaks a number in two right after its bill words: "Senate Print 10,000
 * 167" is 10167, "Assembly number 10 325" is 10325 and "Assembly Bill Number 94 36" or "94-36" is 9436, also
 * before "3" or "30" ("third reading", as it is heard); "S-91-10" and "S10-210" are S9110 and
 * S10210 (never "S1-2025", a year). Joined only there, never in other text.
 */
export function normalizeBillNumbers(text: string): string {
  return String(text)
    .replace(/(?<=^|[^\d,]|\d{3},)(?<!\b(?:in|of|since|from|by|until|through|during)\s+(?=1,9|2,0))(\d{1,2}),(\d{3})(?!\d|,\d{3}(?!\d))/gi, "$1$2")
    .replace(/\b((?:Senate|Assembly)\s+(?:(?:Bill|Print)(?:\s+(?:Number|No\.?))?|Number|No\.?)\s+)(?:(\d{1,2})000 (\d{2,3})|(1\d|\d)(?:,? |-)(\d{3})|(\d{2})(?:,? |-)(?!30,?\s+(?:and|en|in|th))(\d{2}))(?!\d|[.,]\d|%|,?\s+(?!3(?:0|rd)?\b)\d)/gi,
      (_m, words, thousands, rest, a, b, c, d) => words + (thousands ? thousands + rest.padStart(3, "0") : a ? a + b : c + d))
    .replace(/\b((?:Senate|Assembly)\s+)(?:(1\d|\d)-(\d{3})|(\d{2})-(\d{2}))(?=(?:-?[A-Z])?,?\s+(?:calendar\s+(?:(?:number|no\.?)\s+)?\d|rules\s+report\b|an\s+act\b|(?:also\s+)?by\s+(?:Senator|Assembly\s?(?:member|man|woman)|M[rs]s?\b|myself)|(?:M[rs]s?\b|Senator|Committee\s+on)[^;!?]{1,40}?\ban\s+act\b))/gi, (_m, words, a, b, c, d) => words + (a ? a + b : c + d))
    .replace(/(?<![\w-])([SA])-?(\d{1,2})-(\d{1,3})(?=[A-Z]?\b)(?!-)/g, "$1$2$3");
}

/**
 * The full-text query for a bill number in every form speech recognition writes it (#177 review):
 * the index holds normalized text (normalizeBillNumbers), which keeps "s6953", "6953a" and
 * "s10571" whole, so ask for the number as a prefix, alone and with the chamber letter (zero-padded
 * too). Over-matching (69530) is cut by passagesIn afterwards.
 */
export function billNumberQuery(chamberLetter: "S" | "A", number: string): string {
  const c = chamberLetter.toLowerCase();
  const forms = new Set([number, `${c}${number}`, `${c}${number.padStart(5, "0")}`]);
  return [...forms].map((f) => `"${f}"*`).join(" OR ");
}

/**
 * A one- or two-digit number after its bill words with more digits right behind it is most likely the
 * start of a longer number broken up ("Senate print 30 36 20", "Senate bill 70 121"), so it cannot
 * confirm a bill. This hides it from the confirmed match; the plain text still makes it possible.
 * "3", "30" and "3rd" behind it are "third reading". The same after a bare letter: "s 46 49" is
 * S4649, "Senate Bill 12. 80B" is S1280B, "S-7-8-4-3" S7843 and "A1-98" A198 (never "S1-2025", a year).
 */
export const hideBroken = (text: string): string =>
  text.replace(/\b((?:Senate|Assembly)\s+(?:(?:Bill|Print)(?:\s+(?:Number|No\.?))?|Number|No\.?)\s+)(?=\d{1,2}(?:(?:,?\s+(?!3(?:0|rd)?\b)|\s*,|-(?!(?:19|20)\d\d))\d|\.\s+\d{2,3}(?:[A-Z]\b|\s+by\b)))/gi, "$1#")
    .replace(/(?<![\w'\u2019])([SA](?:\s*[.-]\s*|\s+)?)(?=\d{1,2}(?:\s+(?!3(?:0|rd)?\b)|-)\d{1,3}(?!\d|[.,]\d))/gi, "$1#");

/**
 * On the Assembly floor the clerk reads a resolution as "Assembly number 541, Ms. Rajkumar,
 * legislative resolution memorializing Governor ...": resolution K541, never bill A541 (found on
 * 700 of 2,395 matches in the 2025 and 2026 captions, #183). This hides such a number from the
 * match. A bill is read with "an act", its Rules Report or its calendar number. `next`: the text
 * after this segment, where the word can fall.
 */
export function hideResolutions(text: string, next = ""): string {
  const all = `${text} ${next}`;
  return text.replace(/\b((?:Senate|Assembly)\s+(?:(?:Number|No\.?)\s+)?)(\d{1,5})(?=[A-Z]?\b)/gi, (m, words, _number, at) => {
    // What the clerk says of this number: up to the next one read, "an act", or a change of speaker.
    const rest = all.slice(at + m.length, at + m.length + 260).split(/\ban act\b|\bRules Report\b|\bcalendar\b|\b(?:Senate|Assembly)\s+(?:Number\s+)?\d|>>/i)[0];
    return /\bresolution|memoriali|\bproclaim|\bRules,? at the request\b/i.test(rest) ? `${words}#` : m;
  });
}

export type BillName = { chamber: "S" | "A"; number: string };

export type MachineMentions = {
  items: MachineItem[];
  /** Recordings past the limit that also name the bill. */
  more: number;
  /** Recordings with a mention that is not confirmed (a chamberless number, or another session's
   * year said with it), never confirmed ones; listed as possible, never dropped. */
  possible: MachineItem[];
  possibleMore: number;
  /** Every day a recording of the Senate floor names the bill (confirmed), listed here or not. */
  floorDays: string[];
};

/**
 * Machine-transcript passages that name a bill, for find_bill_video: segments of recordings in the
 * bill's session whose own text names the bill (the chamber said, no other Legislature's year
 * attached; segmentMention), with the segment before and after as context. Newest recordings
 * first, at most MACHINE_MAX_RECORDINGS, with how many more name it. Recordings whose mentions are
 * not confirmed are listed apart as possible (same limit). A mention split across two segments is
 * missed; a year in the segment before or after counts only when it attaches right at the
 * mention. `twins`: the same bill's other numbers (its same-as bills or substitute, billFamily.ts): the
 * Senate debated S10642 as A11560, so a passage that names a twin counts, marked `named_as`. Only a
 * confirmed mention of a twin does; a possible one is dropped. Null when the copy has no such tables.
 */
export function machineBillMentions(chamberLetter: "S" | "A", number: string, session: number, twins: BillName[] = []): Promise<MachineMentions | null> {
  return queryCorpus((db) => {
    if (!hasTables(db)) return null;
    const names: BillName[] = [{ chamber: chamberLetter, number }, ...twins];
    const hits = db.prepare(`SELECT seg.source_id, seg.i FROM machine_transcript_fts f
        JOIN machine_transcript_segments seg ON seg.seg_id = f.rowid
        JOIN video_recordings r ON r.source_id = seg.source_id JOIN video_sittings s ON s.sitting_id = r.sitting_id
        WHERE machine_transcript_fts MATCH ? AND s.session_year = ? ORDER BY s.event_date DESC, seg.source_id, seg.i`)
      .all(names.map((n) => billNumberQuery(n.chamber, n.number)).join(" OR "), session) as Array<{ source_id: string; i: number }>;
    const seg = db.prepare("SELECT * FROM machine_transcript_segments WHERE source_id = ? AND i = ?");
    const rec = db.prepare(`${BASE} AND r.source_id = ?`);
    const text = (x: Row | undefined) => (x ? plainPassage(normalizeBillNumbers(x.text)) : "");
    const lists = { confirmed: { out: new Map<string, MachineItem>(), beyond: new Set<string>() }, possible: { out: new Map<string, MachineItem>(), beyond: new Set<string>() } };
    const found = new Map<string, Array<{ s: Row; status: "confirmed" | "possible"; passage: string; as?: string }>>();
    for (const h of hits) {
      const s = seg.get(h.source_id, h.i) as Row;
      const prev = seg.get(h.source_id, h.i - 1) as Row | undefined;
      const next = seg.get(h.source_id, h.i + 1) as Row | undefined;
      // Each segment is read by itself; a year in the segment before or after counts only when it
      // attaches right at the mention (#177 review, round 3).
      const read = (n: BillName) => {
        const own = h.source_id.startsWith("granicus:") ? hideResolutions(text(s), text(next)) : text(s);
        const status = segmentMention(text(prev), hideBroken(own), text(next), n.chamber, n.number, session);
        return status ?? (segmentMention(text(prev), own, text(next), n.chamber, n.number, session) && "possible");
      };
      let status = read(names[0]);
      const twin = status === "confirmed" ? undefined : twins.find((n) => read(n) === "confirmed");
      if (twin) status = "confirmed";
      const name = twin ?? names[0];
      if (!status) continue; // the index over-matched (69530 for 6953)
      // A confirmed passage is the finder's window around the mention; a possible one (which the
      // finder will not window) is the segment with the end of the one before and the start of
      // the one after.
      const joined = [text(prev), text(s), text(next)].filter(Boolean).join(" ");
      const window = [text(prev) ? `…${text(prev).slice(-200)}` : "", text(s).length > 600 ? `${text(s).slice(0, 600)}…` : text(s), text(next) ? `${text(next).slice(0, 200)}…` : ""].filter(Boolean).join(" ");
      const passage = status === "confirmed" ? passagesIn(joined, name.chamber, name.number, { session, max: 1 })[0] ?? window : window;
      const list = found.get(h.source_id) ?? [];
      list.push({ s, status, passage, ...(twin ? { as: `${twin.chamber}${twin.number}` } : {}) });
      found.set(h.source_id, list);
    }
    // A recording with any confirmed passage is confirmed (only those passages shown); the rest
    // are possible. Hits come newest first, so recordings keep that order.
    const floorDays = new Set<string>();
    for (const [sourceId, list] of found) {
      const day = item(rec.get(sourceId) as Row).sitting;
      if (list.some((x) => x.status === "confirmed") && day.kind === "floor" && day.chambers.includes("senate")) floorDays.add(day.event_date);
      const confirmed = list.filter((x) => x.status === "confirmed");
      const kind = confirmed.length ? "confirmed" : "possible";
      const { out, beyond } = lists[kind];
      if (out.size >= MACHINE_MAX_RECORDINGS) { beyond.add(sourceId); continue; }
      const it = item(rec.get(sourceId) as Row);
      const shown = confirmed.length ? confirmed : list;
      if (shown.length > MACHINE_MAX_PASSAGES) it.named_at = shown.slice(0, MACHINE_MAX_TIMES).map(({ s }) => offsetOf(s.start_s));
      it.passages = shown.slice(0, MACHINE_MAX_PASSAGES).map(({ s, passage, as }) => {
        const sp = speakerOf(s);
        return { ...timedLink(sourceId, it.recording.url, s.start_s), end_s: s.end_s, text: passage, ...(as ? { named_as: as } : {}), ...(sp ? { speaker: sp } : {}) };
      });
      out.set(sourceId, it);
    }
    return {
      items: [...lists.confirmed.out.values()], more: lists.confirmed.beyond.size,
      possible: [...lists.possible.out.values()], possibleMore: lists.possible.beyond.size,
      floorDays: [...floorDays],
    };
  });
}

/** When machine transcripts were last imported into this copy (sync_state), or null. */
export function machineImportedAt(): Promise<string | null> {
  return queryCorpus((db) => {
    const t = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_state'").get();
    if (!t) return null;
    return ((db.prepare("SELECT value FROM sync_state WHERE key = 'machine_transcripts_imported_at'").get() as Row | undefined)?.value as string) ?? null;
  }).then((v) => v ?? null);
}

/** The note for an answer that lists machine transcripts. `kind`: a bill's answer (recordings
 * that name it) or a day's (recordings of that day). */
export function machineNote(items: MachineItem[], more = 0, kind: "bill" | "date" = "bill"): string {
  const named = items.some((i) => i.passages?.some((p) => p.speaker));
  const s = more === 1 ? "" : "s";
  const twins = [...new Set(items.flatMap((i) => i.passages ?? []).map((p) => p.named_as).filter(Boolean))];
  const twin = twins.length ? ` A passage marked named_as says another number of the same bill (${twins.join(", ")}).` : "";
  const rest = more <= 0 ? ""
    : kind === "bill"
      ? ` These are the newest ${items.length}; ${more} more recording${s} name this bill and are not listed.`
      : ` ${items.length} are listed; ${more} more recording${s} of this day are not listed.`;
  const times = items.some((i) => i.named_at) ? ` named_at gives the times in the recording the bill is named (the first ${MACHINE_MAX_TIMES} at most); passages shows only the first few.` : "";
  return MACHINE_NOTE + (named ? MACHINE_SPEAKER_NOTE : "") + twin + times + rest;
}

/** The footer's count line for machine transcripts, always present when there are any (#177
 * review, round 3): it is in the footer, which the size backstop never cuts. */
export function machineCountLine(listed: number, more: number, kind: "bill" | "date"): string {
  const total = listed + more;
  const what = kind === "bill" ? `${total === 1 ? "recording names" : "recordings name"} this bill` : `recording${total === 1 ? "" : "s"} of this day`;
  return `Machine transcripts: ${total} ${what}; ${listed} listed in machine_transcripts${more > 0 ? `, ${more} more not listed in this answer` : ""}.`;
}

/** The footer line for possible machine-transcript matches. */
export function machinePossibleLine(listed: number, more: number): string {
  const total = listed + more;
  return `Possible machine-transcript matches (not confirmed: a number said without its chamber, or with another session's year): ${total} recording${total === 1 ? "" : "s"}; ${listed} listed in machine_transcripts_possible${more > 0 ? `, ${more} more not listed` : ""}.`;
}

/** The source line for an answer that lists machine transcripts. */
export function machineSourceLine(importedAt: string | null): string {
  return `Machine transcripts: made by BetaNYC with speech recognition from the video, not official records (topic machine-transcripts)${importedAt ? `; imported into this copy ${importedAt}` : ""}. Check any passage against the video before quoting it.`;
}
