/**
 * search_remarks (#126): what a member said, by speaker, with links to the record.
 *
 * What the transcripts look like (read 2026-12-13; docs/speaker-data-map.md has the full map):
 * - Senate floor and hearing transcripts (Open Legislation API): each turn starts a numbered
 *   line with the speaker in capitals and a colon: `SENATOR KRUEGER:`, `ACTING PRESIDENT MAYER:`,
 *   `THE SECRETARY:`. Senators with the same surname are written `SENATOR C. RYAN`, where the
 *   API's shortName is `RYAN C`. Joint hearings name Assemblymembers `ASSEMBLYMEMBER <NAME>`.
 * - Assembly floor transcripts (local copy, #97): `MS. BARRETT:`, `ACTING SPEAKER HUNTER:`.
 *
 * Only a member's own turns are kept, never a presiding officer's (procedural) or a witness's.
 * An Assembly member whose shortName carries an initial (`BROWN K`) is matched only when the
 * label carries the same initial; a bare `MR. BROWN` is left out and counted, never guessed.
 * Passages only, never whole transcripts (#76). Turns are computed when asked.
 */
import type { ApiKey } from "./api.js";
import { search } from "./search.js";
import { getFloorTranscript, getHearingTranscript } from "./transcripts.js";
import { localTranscriptTexts, localAssemblyTranscriptTexts, sessionOf } from "./db.js";
import { plainPassage } from "./billDiscussion.js";
import { planYears, yearSource, partlyAnswered, overallSource, failure, copyDate } from "./coverage.js";

const LIVE_SOURCE = "Open Legislation API (search, then the newest matching transcripts read whole)";

export type Turn = { label: string; text: string; index: number };

const LABEL = /^[ \t]*(?:\d{1,2}[ \t]+)?([A-Z][A-Z.'\- ]{1,60}?):[ \t]/gm;

/** A transcript cut into speaker turns, in order. Text before the first label is left out. */
export function splitTurns(raw: string): Turn[] {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\f/g, "\n");
  const marks: Array<{ label: string; start: number; body: number }> = [];
  let m: RegExpExecArray | null;
  LABEL.lastIndex = 0;
  while ((m = LABEL.exec(text))) {
    const label = m[1].trim().replace(/\s+/g, " ");
    if (!/[A-Z]{2}/.test(label)) continue;
    marks.push({ label, start: m.index, body: m.index + m[0].length });
  }
  return marks.map((k, i) => ({
    label: k.label,
    index: i,
    text: cleanTurn(text.slice(k.body, i + 1 < marks.length ? marks[i + 1].start : text.length)),
  }));
}

/** A turn's text as one line: page numbers, line numbers and runs of white space out. */
export function cleanTurn(s: string): string {
  return plainPassage(s.replace(/\n[ \t]*\d{3,5}[ \t]*(?=\n)/g, "\n"));
}

/** The label a Senate transcript prints for a senator: `RYAN C` -> `SENATOR C. RYAN`. */
export function senateLabel(shortName: string): string {
  const m = /^(.+?)\s+([A-Z])$/.exec(shortName.trim().toUpperCase());
  return m ? `SENATOR ${m[2]}. ${m[1]}` : `SENATOR ${shortName.trim().toUpperCase()}`;
}

type Verdict = "yes" | "no" | "ambiguous";
export type Matcher = { needle: string; test: (label: string, kind?: Remark["kind"]) => Verdict; describe: string; surname: string };

/** `CHAIRWOMAN KRUEGER`, `CHAIR C. RYAN`: how a hearing prints the member who presides. */
export const CHAIR_LABEL = /^CHAIR(?:WOMAN|MAN|PERSON)?\s/;

/**
 * At a hearing, a presiding chair's label counts as the member (bench loop 3, 2026-12-23: the 2025
 * budget hearings print Senator Krueger only as CHAIRWOMAN KRUEGER). Chairs there ask questions and
 * speak for themselves, unlike a floor session's ACTING PRESIDENT. With an initial in the short name
 * and none in the label, it could be another member of that surname: ambiguous, never guessed.
 */
function chairVerdict(label: string, surname: string, initial: string | null): Verdict {
  if (!CHAIR_LABEL.test(label)) return "no";
  const x = /^(?:([A-Z])\.\s+)?(.+)$/.exec(label.replace(CHAIR_LABEL, "").trim());
  if (!x || x[2] !== surname) return "no";
  if (!initial) return x[1] ? "no" : "yes";
  return x[1] === initial ? "yes" : x[1] ? "no" : "ambiguous";
}

/** Who counts as this member in a transcript. */
export function speakerMatcher(chamber: "senate" | "assembly", shortName: string): Matcher {
  const short = shortName.trim().toUpperCase();
  const m = /^(.+?)\s+([A-Z])$/.exec(short);
  const surname = m ? m[1] : short;
  const initial = m ? m[2] : null;
  if (chamber === "senate") {
    const label = senateLabel(short);
    return { needle: label, describe: label, surname, test: (l, kind) => (l === label ? "yes" : kind === "senate_hearing" ? chairVerdict(l, surname, initial) : "no") };
  }
  const esc = surname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(?:(?:MR|MS|MRS|MX|DR)\\.?|ASSEMBLY(?:MEMBER|WOMAN|MAN))\\s+(?:([A-Z])\\.\\s+)?${esc}$`);
  return {
    needle: surname,
    surname,
    describe: initial ? `MR./MS. ${initial}. ${surname} or ASSEMBLYMEMBER ${initial}. ${surname}` : `MR./MS. ${surname} or ASSEMBLYMEMBER ${surname}`,
    test: (l, kind) => {
      const x = re.exec(l);
      if (!x) return kind === "senate_hearing" ? chairVerdict(l, surname, initial) : "no";
      if (!initial) return x[1] ? "no" : "yes";
      return x[1] === initial ? "yes" : x[1] ? "no" : "ambiguous";
    },
  };
}

/** Topic words: every word must appear in the turn (any case, word start). Quoted phrases stay whole. */
export function topicTerms(topic: string | undefined): string[] {
  if (!topic?.trim()) return [];
  const out: string[] = [];
  topic.replace(/"([^"]+)"|(\S+)/g, (_, q, w) => {
    const t = String(q ?? w).trim().toLowerCase();
    if (t && !["and", "or"].includes(t)) out.push(t);
    return "";
  });
  return out;
}

const termRe = (t: string) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");

/** The passage of a turn to show: around the first topic word, or its start; at most `chars`. */
export function passageOf(text: string, terms: string[], chars = 500): string {
  if (text.length <= chars) return text;
  let at = 0;
  for (const t of terms) {
    const i = text.search(termRe(t));
    if (i >= 0) { at = i; break; }
  }
  const start = Math.max(0, at - Math.floor(chars / 3));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + chars).trim()}…`;
}

export type Remark = {
  date: string | null;
  kind: "senate_floor" | "senate_hearing" | "assembly_floor";
  title?: string;
  speaker_label: string;
  passage: string;
  turn: number;
  record: { tool?: { name: string; arguments: Record<string, unknown> }; url?: string };
};

type Source = { kind: Remark["kind"]; date: string | null; title?: string; text: string; record: Remark["record"] };

/** The member's turns in some transcripts that hold every topic word. */
export function remarksIn(sources: Source[], matcher: Matcher, terms: string[], chars = 500): { remarks: Remark[]; ambiguous: number } {
  const remarks: Remark[] = [];
  let ambiguous = 0;
  for (const s of sources) {
    for (const t of splitTurns(s.text)) {
      const v = matcher.test(t.label, s.kind);
      if (v === "ambiguous") { ambiguous++; continue; }
      if (v !== "yes") continue;
      if (!terms.every((x) => termRe(x).test(t.text))) continue;
      remarks.push({ date: s.date, kind: s.kind, ...(s.title ? { title: s.title } : {}), speaker_label: t.label, passage: passageOf(t.text, terms, chars), turn: t.index, record: s.record });
    }
  }
  return { remarks, ambiguous };
}

type Obj = Record<string, any>;

/** At most this many whole transcripts are read live for one answer (each can be ~800,000 characters). */
export const LIVE_TRANSCRIPTS = 3;

export type RemarksFound = {
  remarks: Remark[];
  ambiguous: number;
  answered_from: Record<string, string>;
  notes: string[];
  live: boolean;
  local: boolean;
  assemblyCopy: boolean;
  /** The remarks read from the live API; the others come from the local copy. */
  fromLive: Set<Remark>;
  more: boolean;
  /** A search or a matching transcript did not come back, so an empty list proves nothing. */
  failed: boolean;
};

const NO_TEXT = new Error("no text in the answer");

/**
 * Find a member's remarks for a session: Senate floor and hearings (local text, else the live
 * search plus at most LIVE_TRANSCRIPTS whole transcripts, newest first) and, for an Assembly
 * member, the Assembly floor (local copy only).
 */
export async function findRemarks(apiKey: ApiKey, o: {
  chamber: "senate" | "assembly"; shortName: string; session: number; topic?: string; kinds: Array<"floor" | "hearing">; until?: string;
}): Promise<RemarksFound> {
  const session = sessionOf(o.session);
  const years = [session, session + 1];
  const matcher = speakerMatcher(o.chamber, o.shortName);
  const terms = topicTerms(o.topic);
  const out: RemarksFound = { remarks: [], ambiguous: 0, answered_from: {}, notes: [], live: false, local: false, assemblyCopy: false, fromLive: new Set(), more: false, failed: false };
  const keep = (r: { remarks: Remark[]; ambiguous: number }) => { out.remarks.push(...r.remarks); out.ambiguous += r.ambiguous; };
  const before = (d: string | null) => !o.until || (d !== null && d.slice(0, 10) <= o.until);
  const senateLabelNeedle = o.chamber === "senate" ? matcher.needle : `ASSEMBLYMEMBER`;

  // Senate floor (senators only) and Senate hearings (senators, and Assemblymembers at joint
  // hearings), per calendar year (#202): the copy's text for each year it covers, the live search
  // for each year it does not (senators only), and a note for what is left.
  for (const kind of o.kinds) {
    if (kind === "floor" && o.chamber === "assembly") continue;
    const local = await localTranscriptTexts(kind, years, kind === "hearing" && o.chamber === "senate" ? matcher.surname : senateLabelNeedle);
    const key = kind === "floor" ? "senate_floor" : "senate_hearings";
    const words = kind === "floor" ? "floor" : "hearing";
    const Label = `Senate ${words} transcripts`;
    // The live search cannot tell one Assemblymember's label from another's without the text.
    const plan = planYears(years, local, o.chamber === "senate" ? apiKey : null, await copyDate(kind === "floor" ? "floor_transcripts" : "hearing_transcripts"));
    const seen = new Set<string>();
    if (local && local.rows.length) {
      const sources: Source[] = local.rows
        .map((r: Obj) => kind === "floor"
          ? { kind: "senate_floor" as const, date: String(r.dateTime ?? "") || null, text: String(r.text ?? ""), record: { tool: { name: "get_floor_transcript", arguments: { date_time: r.dateTime } } } }
          : { kind: "senate_hearing" as const, date: r.date ?? null, title: r.title ?? r.filename, text: String(r.text ?? ""), record: { tool: { name: "get_hearing_transcript", arguments: { filename: String(r.filename ?? r.id) } } } })
        .filter((s) => before(s.date));
      for (const r of local.rows as Obj[]) seen.add(String(kind === "floor" ? r.dateTime : r.filename ?? r.id));
      keep(remarksIn(sources, matcher, terms));
    }
    if (plan.some((p) => p.local)) out.local = true;

    const failed = new Map<number, string>();
    const readFailed = new Set<number>();
    const answered = new Set<number>(); // years whose live search gave at least one page
    const leftUnread: number[] = [];
    const liveYears = plan.filter((p) => p.live).map((p) => p.year);
    if (liveYears.length) {
      out.live = true;
      const who = kind === "hearing"
        ? `(${[matcher.needle, ...["CHAIR", "CHAIRWOMAN", "CHAIRMAN"].map((c) => `${c} ${matcher.needle.replace(/^SENATOR /, "")}`)].map((x) => `"${x}"`).join(" OR ")})`
        : `"${matcher.needle}"`;
      const term = `${who}${terms.length ? ` AND ${terms.map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(" AND ")}` : ""}`;
      const cands: Obj[] = [];
      for (const year of [...liveYears].reverse()) {
        let outstanding = false; // matches past the last page read
        try {
          // Past pages filled with transcripts the copy already holds, or dated after `until` (at most three pages).
          let offset = 0;
          for (let pageNo = 0; pageNo < 3; pageNo++) {
            const res = await search(apiKey, term, kind === "floor" ? "transcripts" : "hearings", year, 25, offset);
            const items = (res.items ?? []) as Array<{ result?: Obj }>;
            answered.add(year);
            let dropped = 0;
            for (const it of items) {
              if (!it.result) continue;
              if (seen.has(String(kind === "floor" ? it.result.dateTime : it.result.filename ?? it.result.id))) { dropped++; continue; }
              if (!before(String((kind === "floor" ? it.result.dateTime : it.result.date) ?? "") || null)) dropped++;
              cands.push(it.result);
            }
            offset += items.length;
            const more = outstanding = typeof res.total === "number" && res.total > offset;
            if (!dropped || !more || !items.length) break;
            if (pageNo === 2) leftUnread.push(year);
          }
        } catch (err) {
          failed.set(year, failure(err));
        }
        if (outstanding) out.more = true;
      }
      const dated = cands
        .map((r) => ({ r, date: kind === "floor" ? String(r.dateTime ?? "") : String(r.date ?? "") }))
        .filter((c) => before(c.date || null))
        .sort((a, b) => b.date.localeCompare(a.date));
      if (dated.length > LIVE_TRANSCRIPTS) out.more = true;
      const had = out.remarks.length;
      const unread: string[] = [];
      for (const c of dated.slice(0, LIVE_TRANSCRIPTS)) {
        let full: Obj;
        try {
          full = (kind === "floor" ? await getFloorTranscript(apiKey, String(c.r.dateTime)) : await getHearingTranscript(apiKey, String(c.r.id ?? c.r.filename))) as unknown as Obj;
          // An answer with no text is a transcript not read, never one without the member's turns.
          if (typeof full?.text !== "string" || !full.text.trim()) throw NO_TEXT;
        } catch (err) {
          unread.push(`${c.date || String(c.r.filename ?? c.r.id ?? "")} (${err === NO_TEXT ? NO_TEXT.message : failure(err)})`);
          const y = Number((c.date || "").slice(0, 4));
          readFailed.add(liveYears.includes(y) ? y : liveYears[liveYears.length - 1]);
          continue;
        }
        const src: Source = kind === "floor"
          ? { kind: "senate_floor", date: c.date || null, text: String(full.text ?? ""), record: { tool: { name: "get_floor_transcript", arguments: { date_time: c.r.dateTime } } } }
          : { kind: "senate_hearing", date: c.date || null, title: full.title ?? c.r.title, text: String(full.text ?? ""), record: { tool: { name: "get_hearing_transcript", arguments: { filename: String(c.r.filename ?? c.r.id) } } } };
        const read = remarksIn([src], matcher, terms);
        for (const r of read.remarks) out.fromLive.add(r);
        keep(read);
      }
      if (leftUnread.length) out.notes.push(`Senate ${kind === "floor" ? "floor" : "hearings"}: more matches for ${leftUnread.join(" and ")} were left unread after three pages of the Senate's search.`);
      if (unread.length) out.notes.push(`Senate ${kind === "floor" ? "floor" : "hearings"}: the Senate's API did not return ${unread.length} matching transcript(s): ${unread.join(", ")}; they were not read.`);
      if (dated.length && out.remarks.length === had && unread.length < Math.min(dated.length, LIVE_TRANSCRIPTS)) {
        out.notes.push(`Senate ${kind === "floor" ? "floor" : "hearings"}: ${terms.length ? "the transcripts read mention this member and the topic, but none has a turn by the member holding every topic word" : "the transcripts read mention this member, but none has a turn labeled as theirs"}.`);
      }
      if (dated.length > LIVE_TRANSCRIPTS) {
        const oldest = dated[LIVE_TRANSCRIPTS - 1].date.slice(0, 10);
        const read = LIVE_TRANSCRIPTS - unread.length;
        out.notes.push(`Senate ${kind === "floor" ? "floor" : "hearings"}: ${dated.length} transcripts matched; ${read === LIVE_TRANSCRIPTS ? `the newest ${LIVE_TRANSCRIPTS} were read` : `${read} of the newest ${LIVE_TRANSCRIPTS} were read`}. For older ones, call again with until set to the day before ${oldest}.`);
      }
    }

    if (failed.size || readFailed.size) out.failed = true;
    const sources = plan.map((p) => {
      const src = failed.has(p.year) && answered.has(p.year) ? partlyAnswered(p) : yearSource(p, failed.has(p.year));
      // A matching transcript that could not be read leaves its year partial.
      if (!readFailed.has(p.year)) return src;
      return src === "Open Legislation API search" ? "Open Legislation API search (partial)"
        : src === "local copy and Open Legislation API search" ? "local copy and Open Legislation API search (partial)" : src;
    });
    const overall = overallSource(sources);
    if (overall === "not available") {
      out.answered_from[key] = !apiKey ? "not available" : o.chamber === "assembly" ? "not searched" : "search failed";
    } else {
      out.answered_from[key] = overall.replace("Open Legislation API search", LIVE_SOURCE);
    }
    if (!plan.some((p) => p.local) && !apiKey) {
      out.notes.push(`${Label}: the local copy holds no transcript text for ${years.join(" and ")}, and there is no API key to ask the Senate's API.`);
    } else if (!plan.some((p) => p.local) && o.chamber === "assembly") {
      out.notes.push("Senate hearings: Assemblymembers at joint hearings are found only in a local copy with transcript text.");
    } else if (overall.endsWith("(partial)") || overall === "not available") {
      const parts = plan.map((p) => {
        const bits: string[] = [];
        if (p.local) bits.push("read the local copy's text");
        if (p.gap && !p.live) bits.push(`${p.gap.missing} of the ${p.gap.listed} ${words} transcripts listed for ${p.year} have no text and were not searched`);
        if (failed.has(p.year) && answered.has(p.year)) bits.push(`the Senate's search stopped answering part way (${failed.get(p.year)}), so more matches from this year may be missing`);
        else if (failed.has(p.year)) bits.push(`the Senate's search did not answer (${failed.get(p.year)}), so ${p.local ? "the rest of " : ""}this year is missing`);
        else if (p.live) bits.push("asked the Senate's search");
        if (!p.local && !p.live) bits.push(`no ${words} transcript text in the local copy, so not searched`);
        return `${p.year}: ${bits.join("; ")}`;
      });
      const why = !apiKey ? " There is no API key to ask the Senate's API." : o.chamber === "assembly" ? " Assemblymembers at joint hearings are found only in a local copy with transcript text." : "";
      out.notes.push(`${Label}: ${parts.join(". ")}.${why}`);
    }
  }

  if (out.remarks.some((r) => CHAIR_LABEL.test(r.speaker_label))) {
    out.notes.push("Senate hearings: a CHAIR label (CHAIRWOMAN KRUEGER) is matched by surname; it does not say Senate or Assembly, so at a joint hearing check that the chair is this member.");
  }

  // Assembly floor: local copy only.
  if (o.chamber === "assembly" && o.kinds.includes("floor")) {
    const local = await localAssemblyTranscriptTexts(session, matcher.needle);
    if (local && local.withText > 0) {
      out.assemblyCopy = true;
      out.answered_from.assembly_floor = "local copy";
      keep(remarksIn(local.rows.filter((r) => before(r.date)).map((r) => ({ kind: "assembly_floor" as const, date: r.date, text: r.text, record: { url: r.htmlUrl } })), matcher, terms));
    } else {
      out.answered_from.assembly_floor = "not available";
      out.notes.push("Assembly floor transcripts: this server's local copy holds no Assembly transcript text for this session (the Open Legislation API has none).");
    }
    out.notes.push("Assembly hearings and committee meetings have no published transcripts, so they cannot be searched by speaker.");
  }
  if (o.chamber === "senate") out.notes.push("Senate committee meetings have no transcripts, so they cannot be searched by speaker.");
  if (out.ambiguous) out.notes.push(`${out.ambiguous} turns were by a speaker with this surname but no initial, so they could be another member and are left out.`);
  out.remarks.sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")) || a.turn - b.turn);
  return out;
}
