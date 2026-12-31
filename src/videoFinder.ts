/**
 * The video finder (#123): find_bill_video and find_video_by_date.
 *
 * For a bill: every committee meeting, floor session and public hearing where it came up, in
 * both chambers, each with the official record and the video. For a day: every floor session,
 * committee meeting and hearing that day. Video is always a link, never fetched or downloaded.
 *
 * Where each part comes from (all checked against recorded answers, 2026-12-13):
 * - Senate bill record (Open Legislation API, bills.html; the local copy's row when it is full):
 *   `committeeAgendas` (agenda number + committee), `votes` (COMMITTEE and FLOOR, with dates),
 *   `calendars` (floor calendar numbers) and `actions` (dated, both chambers). Summary rows in the
 *   local copy carry `actions` only.
 * - Senate committee meetings: GET /agendas/meetings/{from}/{to} (agendas.html): date, time,
 *   room, chair, notes, agenda number and addendum.
 * - Senate floor transcripts: the local copy's list, else GET /transcripts/{year}.
 * - Senate hearings: the transcripts that name the bill (billDiscussion.ts's search), and for a
 *   day, the hearing search `date:YYYY-MM-DD` on /hearings/{year}/search (search_api.html).
 * - Assembly: BetaNYC's copy of nyassembly.gov (votes, agendas, hearings with Granicus links,
 *   floor calendars, session days) and the floor transcript links with time-stamped Granicus video
 *   links from bill pages (#97), and the Assembly's index of its floor video (#183,
 *   assemblyCaptions.ts). Links only, built from data we hold: this server never asks Granicus.
 * - Senate video: none in the API. Links at the second a bill comes up, for recordings BetaNYC has a
 *   machine transcript of (momentTimes.ts, #181, #182). Off-by-default YouTube candidates (senateVideo.ts).
 * - Senate floor moments (#155): each floor day's transcript text (the local copy's, else GET
 *   /transcripts/{dateTime} with a key, at most MOMENT_LIVE_READS a call), cut into the blocks
 *   where the bill or its same-as bill is read (floorBlocks.ts).
 */
import type { ApiKey } from "./api.js";
import { fetchMeetings, type CommitteeMeeting } from "./committees.js";
import { listFloorTranscripts, getFloorTranscript } from "./transcripts.js";
import { search } from "./search.js";
import {
  localAssemblyBill,
  localAssemblyBillMentions,
  localFloorTranscriptsOn,
  localCalendarDates,
  localCalendarsOn,
  localAssemblyFloorOn,
  localGetFloorTranscript,
  type AssemblyBillMention,
  getSyncState,
  sessionOf,
} from "./db.js";
import { siteAgendas, siteHearings, siteFloorCalendars, sessionDays, sessionWindow, normCommittee, apiPrintNo, partDate, oldest } from "./assemblySite.js";
import { billNumber, findSenate, passagesIn, confirmedHighlights, usedLive, usedLocal } from "./billDiscussion.js";
import { machineBillMentions, type MachineMentions } from "./machineTranscripts.js";
import { billFamily, familyUrl, recordFailures, sameBillNote, twinsUnknown, TWINS_UNKNOWN_NOTE, type FamilyMember } from "./billFamily.js";
import { senateVideoCandidates, senateVideoEnabled } from "./senateVideo.js";
import { blocksFor, printsToFind, type FloorBlock } from "./floorBlocks.js";
import { failure } from "./coverage.js";
import { committeeMoment, floorMomentTimes, type MomentVideo, type Sure } from "./momentTimes.js";
import { assemblyVideosOn, indexMoments } from "./assemblyCaptions.js";

export type Chamber = "senate" | "assembly";
export type EventKind = "floor_session" | "committee_meeting" | "public_hearing";
export type VideoStatus = "time-stamped link" | "event video" | "candidate videos" | "not linked" | "see machine_transcripts";

export type RecordLink = { what: string; url?: string; tool?: { name: string; arguments: Record<string, unknown> } };
/** `sure`: how sure a time BetaNYC worked out is (momentTimes.ts). */
export type VideoLink = { url: string; starts_at?: string | null; title?: string; published_at?: string; sure?: Sure };

export type VideoEvent = {
  date: string | null;
  /** "joint": a hearing both chambers hold, listed once for either (#200, H8); `chambers` names them. */
  chamber: Chamber | "joint";
  chambers?: Chamber[];
  kind: EventKind;
  /** Senate floor: one sitting (its transcript's date and time and session type, null when the
   * record gives none), so two sittings on one day stay two events (#202, M4). */
  sitting?: { date_time: string; session_type: string | null };
  committee?: string;
  time?: string | null;
  place?: string | null;
  title?: string;
  what_happened: string[];
  record: RecordLink[];
  video_status: VideoStatus;
  video: VideoLink[];
  where_video_lives?: string;
  missing: string[];
  /** Senate floor only: where the bill was read in that day's transcript (#155). */
  moments?: FloorMoment[];
};

/** A floor block, with its transcript's date and time when the day has more than one. */
/** `video`: where it is in the Senate's video, when BetaNYC is sure enough (momentTimes.ts). */
export type FloorMoment = FloorBlock & { transcript?: string; video?: MomentVideo };

/** Live transcript reads for moments in one call: a day's transcript is up to about 900,000 characters. */
export const MOMENT_LIVE_READS = 4;
const ON_CALENDAR = "On Senate floor calendar ";
const ANOTHER_SITTING = "Another sitting that day (";
const NAMED_FLOOR = "Named in the floor transcript";
export const MOMENTS_NOTE =
  "moments: where the bill was read in the Senate floor transcript, as the transcript's page:line. A debated or voted " +
  "moment ends where its vote is announced; a laid-aside or read one runs to the next bill read, so it can take in other business. " +
  "result is the count read aloud, as the transcript prints it. The official roll call can differ: get_bill_votes has it.";

export const MOMENT_TIMES_NOTE =
  "moments.video opens the Senate's video where the moment starts; ends_at is where its vote is announced. The official transcript has no " +
  "times: BetaNYC lined up its words with its machine transcript of the video. The bill's calendar or print number must be said there too. sure is high when at least 15 of the " +
  "first 25 words match, medium for 6 to 14. A moment with no video has no sure time. A time can be a few seconds off.";
export const COMMITTEE_TIMES_NOTE =
  "A Senate committee video link opens where the chair calls the bill, in BetaNYC's machine transcript of a meeting the Senate's record " +
  "puts the bill before. sure is high when the chair comes to the bill, or reads it out, by house and number; medium when it is called " +
  "without its house, only its sponsor is said, or it is named without a call. The bill's vote comes after.";

/** Where each chamber's video lives, said when no link to the event is known. */
export const ASSEMBLY_VIDEO_PAGE = "https://nyassembly.gov/av/";
export const SENATE_VIDEO_WHERE =
  "The Senate posts video of floor sessions, committee meetings and hearings on nysenate.gov and its YouTube channel. " +
  "The Open Legislation API gives no video links. This server links a Senate video only where BetaNYC has made a " +
  "machine transcript of it, and it lists none for this event.";
export const NO_SENATE_VIDEO_LINK = "No link to this Senate video.";
/** Said instead when the same answer links a recording of that day and kind in machine_transcripts. */
export const SENATE_VIDEO_IN_MACHINE =
  "machine_transcripts in this answer links Senate video of the same kind from this day. Check the recording's title: " +
  "a day can have more than one.";
export const ASSEMBLY_COMMITTEE_VIDEO_WHERE =
  `The Assembly posts committee meeting video on its video page (${ASSEMBLY_VIDEO_PAGE}, "Watch Live"). ` +
  "This server keeps no link to a single committee meeting's video.";
export const NO_COMMITTEE_TRANSCRIPT = "No transcript: neither chamber publishes transcripts of committee meetings.";
export const ASSEMBLY_HEARINGS_NOTE =
  "Assembly public hearings are matched to a bill only through a Senate transcript of a joint hearing or the Assembly's video " +
  "captions (assembly_captions): Assembly hearing transcripts are not published online. find_video_by_date lists a day's hearings with their video.";
export const VIDEO_RULES_NOTE =
  "Video is linked; this server never fetches it. Assembly links come from nyassembly.gov pages BetaNYC read and from the " +
  "Assembly's index of its video (topic assembly-captions). Senate Rule XV limits reuse of Senate footage.";

/** The bill's nyassembly.gov page with its Chamber Video/Transcript section (the URL form
 * scripts/assembly/parse/bill.js builds and BetaNYC's reader reads). */
export function assemblyBillVideoPage(printNo: string, session: number): string | null {
  const m = /^([AS])0*(\d{1,5})/.exec(printNo.toUpperCase());
  if (!m) return null;
  return `https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=${m[1]}${m[2].padStart(5, "0")}&term=${sessionOf(session)}&Chamber%26nbspVideo%2FTranscript=Y`;
}

/** A Granicus clip link without its point in time (meta_id): the whole session's video. Null for
 * anything that is not a Granicus MediaPlayer link. */
export function wholeClip(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)granicus\.com$/i.test(u.hostname) || !u.searchParams.get("clip_id")) return null;
    u.searchParams.delete("meta_id");
    return u.toString();
  } catch {
    return null;
  }
}

const clipId = (url: string) => /[?&]clip_id=(\d+)/.exec(url)?.[1];

// ─── Actions ─────────────────────────────────────────────────────────────────

const FLOOR_ACTION = /^(PASSED (SENATE|ASSEMBLY)|LOST|AMENDED ON THIRD READING|ADVANCED TO THIRD READING|SUBSTITUTED (FOR|BY)|RECOMMITTED TO)\b/;
const REFERRED = /^(?:REFERRED TO|AMEND(?:ED)? AND RECOMMIT(?:TED)? TO|COMMITTED TO|RECOMMITTED TO|COMMITTEE DISCHARGED AND COMMITTED TO|REPORTED (?:AND COMMITTED|REFERRED) TO)\s+(.+?)\s*$/;
const REPORTED = /^(REPORTED\b|1ST REPORT CAL|RULES REPORT CAL)/;

type ActionEvent = { date: string; chamber: Chamber; kind: EventKind; committee?: string; text: string };

/** Floor and committee events in a bill's actions: floor actions on their day; "REPORTED" and
 * "1ST REPORT" as a meeting of the committee the bill was last referred to in that chamber;
 * "RULES REPORT" as a Rules meeting. Other actions (referrals, prints, delivery) are not events. */
export function actionEvents(actions: Array<{ date?: string; chamber?: string; text?: string }>): ActionEvent[] {
  const lastRef: Partial<Record<Chamber, string>> = {};
  const out: ActionEvent[] = [];
  for (const a of actions) {
    const text = String(a.text ?? "").trim();
    const chamber = String(a.chamber ?? "").toLowerCase() as Chamber;
    if (!a.date || (chamber !== "senate" && chamber !== "assembly")) continue;
    if (FLOOR_ACTION.test(text)) out.push({ date: a.date, chamber, kind: "floor_session", text });
    else if (REPORTED.test(text)) {
      const committee = /^RULES REPORT/.test(text) ? "Rules" : lastRef[chamber];
      out.push({ date: a.date, chamber, kind: "committee_meeting", ...(committee ? { committee } : {}), text });
    }
    const ref = REFERRED.exec(text);
    if (ref) lastRef[chamber] = ref[1];
  }
  return out;
}

const titleCase = (s: string) => s.toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase()).replace(/\b(And|Of|The|On)\b/g, (w) => w.toLowerCase());

// ─── Merging ─────────────────────────────────────────────────────────────────

/** Words every hearing title has, which say nothing about which hearing it is. */
const TITLE_FILLER = new Set(["joint", "legislative", "legislature", "public", "hearing", "hearings", "budget", "executive",
  "proposal", "the", "and", "for", "state", "senate", "assembly", "committee", "committees", "fiscal", "year", "sfy",
  "standing", "new", "york", "regarding", "concerning", "with", "from"]);

class Events {
  private map = new Map<string, VideoEvent>();
  get(e: { date: string | null; chamber: Chamber | "joint"; chambers?: Chamber[]; kind: EventKind; committee?: string; title?: string; sitting?: VideoEvent["sitting"] }): VideoEvent {
    const c = e.kind === "committee_meeting" && e.committee ? normCommittee(e.committee)
      : e.kind === "public_hearing" ? (e.title ?? "")
        : e.sitting ? e.sitting.date_time : "";
    const key = `${e.chamber}|${e.kind}|${e.date ?? "?"}|${c}`;
    let ev = this.map.get(key);
    if (!ev) {
      ev = {
        date: e.date, chamber: e.chamber, ...(e.chambers ? { chambers: e.chambers } : {}), kind: e.kind,
        ...(e.sitting ? { sitting: e.sitting } : {}),
        ...(e.committee ? { committee: e.committee } : {}),
        ...(e.title ? { title: e.title } : {}),
        what_happened: [], record: [], video_status: "not linked", video: [], missing: [],
      };
      this.map.set(key, ev);
    }
    return ev;
  }
  all(): VideoEvent[] {
    const order: Record<EventKind, number> = { committee_meeting: 0, public_hearing: 1, floor_session: 2 };
    return [...this.map.values()].sort((a, b) =>
      (a.date ?? "9999").localeCompare(b.date ?? "9999") || a.chamber.localeCompare(b.chamber) || order[a.kind] - order[b.kind] ||
      (a.sitting?.date_time ?? "").localeCompare(b.sitting?.date_time ?? ""));
  }
  /** Remove an event (a day-level floor event whose evidence all moved to its sittings). */
  drop(e: VideoEvent): void {
    for (const [k, v] of this.map) if (v === e) this.map.delete(k);
  }
  /**
   * The joint hearing that day a Senate hearing title belongs to (#200 H8; #177 review, rounds 1
   * and 2). The two chambers word one hearing's title differently ("Joint Legislative Budget
   * Hearing: Transportation" and "JOINT LEGISLATIVE PUBLIC HEARING ON THE 2027-2028 EXECUTIVE
   * BUDGET PROPOSAL: TRANSPORTATION"). Two levels of evidence:
   * - confirmed (strong): the same title (case, spacing and punctuation aside); or the same date,
   *   the word "joint" in the Senate's title, and subject words (generic words such as joint,
   *   budget, hearing, public, senate, assembly, committee left out) that all appear in exactly one
   *   of the day's joint hearings, and that cover more than half of that hearing's own subject
   *   words. A title that adds its own subject ("Joint Senate Task Force on Transportation
   *   Safety"), names only part of it ("Joint Hearing: Housing" for "Housing Discrimination in
   *   Insurance") or has none ("Joint Budget Hearing") is not strong evidence.
   * - possible (weak): every other same-day joint hearing. Shown as possible, never joined, and
   *   never lets the answer say no transcript exists.
   */
  joint(date: string, title: string): { event?: VideoEvent; possible: VideoEvent[] } {
    const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const want = norm(title);
    if (!want) return { possible: [] };
    const sameDay = [...this.map.values()].filter((e) => e.chamber === "joint" && e.date === date);
    const exact = sameDay.find((e) => norm(e.title ?? "") === want);
    if (exact) return { event: exact, possible: [] };
    const words = (t: string) => new Set(norm(t).split(" ").filter((w) => w.length > 2 && !/^\d+$/.test(w) && !TITLE_FILLER.has(w)));
    const mine = words(title);
    if (/\bjoint\b/.test(want) && mine.size > 0) {
      // Both ways: every one of the Senate title's subject words is in the joint title, and more
      // than half of the joint title's subject words are in the Senate title ("Joint Hearing:
      // Housing" is not "Housing Discrimination in Insurance"; #177 review, round 3).
      const holds = sameDay.filter((e) => {
        const theirs = words(e.title ?? "");
        const covered = [...theirs].filter((w) => mine.has(w)).length;
        return [...mine].every((w) => theirs.has(w)) && covered * 2 > theirs.size;
      });
      if (holds.length === 1) return { event: holds[0], possible: [] };
    }
    return { possible: sameDay };
  }
}

function add<T>(list: T[], v: T, same: (a: T) => boolean = (a) => JSON.stringify(a) === JSON.stringify(v)) {
  if (!list.some(same)) list.push(v);
}

/** Video for every event that has none yet, and the plain lines for what is missing. */
async function finishVideo(events: VideoEvent[], printNo: string | null, session: number | null, o: { senateHearingsSearched?: boolean } = {}): Promise<boolean> {
  let usedYoutube = false;
  for (const ev of events) {
    const hasTranscript = ev.record.some((r) => /transcript/i.test(r.what));
    if (ev.chamber === "joint") {
      if (ev.video.length) ev.video_status = ev.video.some((v) => v.starts_at) ? "time-stamped link" : "event video";
      else {
        ev.where_video_lives = `The Assembly's video page (${ASSEMBLY_VIDEO_PAGE}). ${SENATE_VIDEO_WHERE}`;
        add(ev.missing, "No link to this hearing's video.");
      }
    } else if (ev.chamber === "assembly") {
      if (ev.video.length) {
        ev.video_status = ev.video.some((v) => v.starts_at) ? "time-stamped link" : "event video";
      } else if (ev.kind === "floor_session") {
        const page = printNo && session ? assemblyBillVideoPage(printNo, session) : null;
        ev.where_video_lives = page
          ? `The bill's nyassembly.gov page lists its floor video under Chamber Video/Transcript: ${page}`
          : `The Assembly's video page: ${ASSEMBLY_VIDEO_PAGE}`;
        add(ev.missing, "No link to this floor video in BetaNYC's copy of the Assembly's bill pages.");
      } else if (ev.kind === "committee_meeting") {
        ev.where_video_lives = ASSEMBLY_COMMITTEE_VIDEO_WHERE;
        add(ev.missing, "No link to this meeting's video.");
      } else {
        ev.where_video_lives = `The Assembly's video page: ${ASSEMBLY_VIDEO_PAGE}`;
        add(ev.missing, "No link to this hearing's video.");
      }
    } else if (ev.video.length) {
      ev.video_status = ev.video.some((v) => v.starts_at) || ev.moments?.some((m) => m.video) ? "time-stamped link" : "event video";
    } else {
      const found = ev.date && senateVideoEnabled() ? await senateVideoCandidates(ev.date) : null;
      if (found && found.length) {
        usedYoutube = true;
        ev.video = found.map((c) => ({ url: c.url, title: c.title, published_at: c.published_at }));
        ev.video_status = "candidate videos";
        add(ev.missing, "These are videos the Senate's YouTube channel published that day, not a confirmed match: check the title.");
      } else {
        ev.where_video_lives = SENATE_VIDEO_WHERE;
        add(ev.missing, NO_SENATE_VIDEO_LINK);
      }
    }
    const sittingsHaveTranscripts = ev.kind === "floor_session" && !ev.sitting &&
      events.some((x) => x !== ev && x.sitting && x.chamber === ev.chamber && x.date === ev.date && x.record.some((r) => /transcript/i.test(r.what)));
    if (ev.kind === "committee_meeting") add(ev.missing, NO_COMMITTEE_TRANSCRIPT);
    else if (sittingsHaveTranscripts) add(ev.missing, "This day's floor transcripts are listed under its sittings.");
    else if (ev.chamber === "joint" && !hasTranscript && !o.senateHearingsSearched) {
      add(ev.missing, "The Senate's hearing transcripts were not searched (no API key, or the search failed), so one may exist; the Assembly does not publish hearing transcripts online.");
    } else if (!hasTranscript) {
      add(ev.missing, ev.chamber === "assembly" && ev.kind === "public_hearing"
        ? "No transcript: Assembly hearing transcripts are not published online."
        : ev.chamber === "joint"
          ? "No transcript found among the Senate's hearing transcripts (the Assembly does not publish hearing transcripts online)."
          : "No transcript found for this day in the local copy or the Senate's list.");
    }
  }
  return usedYoutube;
}

// ─── find_bill_video ─────────────────────────────────────────────────────────

/** The kinds of local evidence an answer used: each is dated by its own copy (#177 review, round 2). */
export type LocalType = "bills" | "calendars" | "floor_transcripts" | "hearing_transcripts";

export type BillVideoAnswer = {
  printNo: string;
  session: number;
  /** The bill's own page; null when nothing here shows there is such a bill. */
  url: string | null;
  /** The same bill's other numbers (same-as bill or substitute, #180), such as A11560 for S10642. */
  twins: string[];
  events: VideoEvent[];
  /** Days the bill was on a Senate floor calendar and nothing shows it came up. */
  calendar_only: string[];
  /** BetaNYC's machine transcripts that name the bill by any of its numbers; null when the copy has none. */
  machine: MachineMentions | null;
  notes: string[];
  sources: { live: boolean; localCopy: boolean; localTypes: LocalType[]; assemblySite: string | null; assemblyTranscripts: string | null; youtube: boolean; assemblyIndex: boolean; /** Senate links that came with the machine transcripts, timed or not. */ machineTimes: boolean };
};

type Obj = Record<string, any>;

/** From this many on, days with nothing but a calendar listing are gathered in one list. */
const CALENDAR_ONLY_FROM = 3;
export const CALENDAR_ONLY_NOTE =
  "calendar_only: days the bill was listed on the Senate floor calendar with no action, vote or transcript passage found that names it. " +
  "A bill waits on the calendar for days or weeks. find_video_by_date gives a day's record and video.";

/** The Senate floor events of days whose only evidence is a calendar listing, when there are enough such
 * days to gather. A day with any sitting, vote, moment or recording (`named`) that shows the bill keeps
 * all its events; a quiet day with two sittings goes as one day. */
function calendarOnly(events: VideoEvent[], named: string[]): VideoEvent[] {
  const days = new Map<string, VideoEvent[]>();
  for (const e of events) if (e.date && e.chamber === "senate" && e.kind === "floor_session") days.set(e.date, [...(days.get(e.date) ?? []), e]);
  const listed = (w: string) => w.startsWith(ON_CALENDAR);
  const quiet = [...days].filter(([day, es]) => !named.includes(day) && es.some((e) => e.what_happened.some(listed)) &&
    es.every((e) => !e.moments && !e.video.length && e.what_happened.every((w) => listed(w) || w.startsWith(ANOTHER_SITTING))));
  return quiet.length >= CALENDAR_ONLY_FROM ? quiet.flatMap(([, es]) => es) : [];
}

/** The chamber of a vote's members (the API's votes carry no chamber of their own). */
function voteChamber(v: Obj): Chamber | null {
  for (const list of Object.values(v?.memberVotes?.items ?? {}) as Array<{ items?: Obj[] }>) {
    const c = list?.items?.[0]?.chamber;
    if (typeof c === "string") return c.toLowerCase() as Chamber;
  }
  return null;
}

const when = (dt: string | undefined | null) => (dt && !/T00:00(:00)?$/.test(dt) ? dt.slice(11, 16) : null);

export async function findBillVideo(apiKey: ApiKey, printNoIn: string, sessionIn: number): Promise<BillVideoAnswer> {
  const printNo = printNoIn.replace(/\s+/g, "").toUpperCase();
  const session = sessionOf(sessionIn);
  const asked0 = billNumber(printNo)!;
  const notes: string[] = [];
  const ev = new Events();
  let live = false;
  const localUsed = new Set<LocalType>();

  // Every number the bill goes by (#180): each is searched, and what comes from a number other than
  // the one asked for says so.
  const family = await billFamily(apiKey, printNo, session);
  const twins = family.slice(1).map((m) => m.base);
  if (twins.length) notes.push(sameBillNote(asked0.base, twins));
  else if (twinsUnknown(family)) notes.push(TWINS_UNKNOWN_NOTE);
  /** Add what happened, once: an event both records tell is not told again for the second number. */
  const sayAs = (m: FamilyMember) => (e: VideoEvent, text: string) => {
    if (e.what_happened.some((w) => w === text || w.startsWith(`${text} (as `))) return;
    e.what_happened.push(m === family[0] ? text : `${text} (as ${m.base})`);
  };
  const namedAt = new Map<string, { type: string | null; as: Set<string> }>();
  let allMeetings: CommitteeMeeting[] | null = null;
  notes.push(...recordFailures(family));
  const machine = await machineBillMentions(asked0.chamber, asked0.number, session, family.slice(1));

  const searches = await Promise.all(family.map((m, i) => findSenate(apiKey, i === 0 ? printNo : m.base, session)));
  for (const [i, m] of family.entries()) {
    const bill = m;
    const asked = i === 0;
    const theBill = asked ? "The bill" : `The same bill as ${bill.base}`;
    const say = sayAs(m);

    // 1. The bill record: votes, agendas, calendars and actions.
    if (m.how === "live") live = true;
    if (m.how.startsWith("local")) localUsed.add("bills");
    const b = m.bill ?? {};
    // The notes on a missing record are about the number asked for.
    if (asked && m.how === "none" && !m.failed) notes.push("No record of this bill in the local copy, and no API key to ask the Senate's API: only the transcripts and the Assembly copy were searched.");
    if (asked && m.how === "local summary" && !m.failed) {
      notes.push("Senate committee meetings come from the bill's actions only: the local copy holds a summary of this bill " +
        "(no votes or agendas) and there is no API key for the full record, so meeting times and rooms are not given.");
    }

    for (const a of actionEvents(b.actions?.items ?? [])) {
      const e = ev.get({ date: a.date, chamber: a.chamber, kind: a.kind, committee: a.committee ? titleCase(a.committee) : undefined });
      say(e, `Action: ${a.text}`);
    }

    const committeeVotes = new Map<string, string[]>(); // normalized committee -> vote dates
    for (const v of (b.votes?.items ?? []) as Obj[]) {
      const date = String(v.voteDate ?? "").slice(0, 10);
      if (!date) continue;
      const tally = Object.entries(v.memberVotes?.items ?? {}).map(([k, x]) => `${k} ${(x as Obj)?.size ?? (x as Obj)?.items?.length ?? 0}`).join(", ");
      if (v.voteType === "COMMITTEE" && v.committee?.name) {
        const chamber = String(v.committee.chamber ?? "senate").toLowerCase() as Chamber;
        const e = ev.get({ date, chamber, kind: "committee_meeting", committee: v.committee.name });
        say(e, `Committee vote${tally ? ` (${tally})` : ""}`);
        add(e.record, { what: "committee vote", tool: { name: "get_bill_votes", arguments: { print_no: bill.base, session_year: session } } });
        committeeVotes.set(normCommittee(v.committee.name), [...(committeeVotes.get(normCommittee(v.committee.name)) ?? []), date]);
      } else if (v.voteType === "FLOOR") {
        const chamber = voteChamber(v) ?? "senate";
        const e = ev.get({ date, chamber, kind: "floor_session" });
        say(e, `Floor vote${tally ? ` (${tally})` : ""}`);
        add(e.record, { what: "floor vote", tool: { name: "get_bill_votes", arguments: { print_no: bill.base, session_year: session } } });
      }
    }

    // 2. Senate committee meetings from the agendas the bill was on (live: the API's meeting list).
    const agendas = ((b.committeeAgendas?.items ?? []) as Obj[]).filter((a) => String(a?.committeeId?.chamber).toUpperCase() === "SENATE");
    if (agendas.length) {
      let meetings: CommitteeMeeting[] | null = null;
      if (apiKey) {
        try {
          meetings = allMeetings ??= await fetchMeetings(apiKey, `${session}-01-01T00:00:00`, `${session + 1}-12-31T23:59:59`);
          live = true;
        } catch (err) {
          notes.push(`${theBill} was on Senate committee agendas, but the Senate's meeting list did not answer (${failure(err)}), so their meetings are not listed.`);
        }
      } else {
        notes.push(`${theBill} was on Senate committee agendas, but their meeting times and rooms come only from the Senate's live API (no key here).`);
      }
      for (const a of agendas) {
        const name = String(a.committeeId.name);
        const year = Number(a.agendaId?.year);
        const no = Number(a.agendaId?.number);
        const agendaTool = { name: "get_agenda", arguments: { year, agenda_no: no } };
        const mine = (meetings ?? []).filter((m) => m.agendaId?.year === year && m.agendaId?.number === no && normCommittee(m.committeeId?.name ?? "") === normCommittee(name));
        const voted = committeeVotes.get(normCommittee(name)) ?? [];
        const chosen = voted.length ? mine.filter((m) => voted.includes(m.meeting.meetingDateTime.slice(0, 10))) : mine;
        if (meetings && chosen.length === 0) {
          notes.push(`${theBill} was on Senate ${name} agenda ${no} of ${year}; the Senate's meeting list has no matching meeting.`);
        }
        for (const m of chosen) {
          const e = ev.get({ date: m.meeting.meetingDateTime.slice(0, 10), chamber: "senate", kind: "committee_meeting", committee: name });
          e.time ??= when(m.meeting.meetingDateTime);
          e.place ??= m.meeting.location || null;
          say(e, `On the agenda (agenda ${no} of ${year}${m.addendum ? `, addendum ${m.addendum}` : ""})`);
          add(e.record, { what: "committee agenda", tool: agendaTool }, (r) => r.tool?.name === "get_agenda");
          const note = String(m.meeting.notes ?? "").trim();
          if (note) add(e.what_happened, `Meeting note: ${note}`);
        }
        if (!voted.length && chosen.length > 1) {
          notes.push(`Senate ${name} agenda ${no} of ${year} met ${chosen.length} times; the record does not say which meeting took up ${asked ? "this bill" : bill.base}, so all are listed.`);
        }
      }
    }

    // 3. Senate floor calendars (local dates only: no extra request).
    const cals = ((b.calendars?.items ?? []) as Array<{ year: number; calendarNumber: number }>);
    const calDates = cals.length ? (await localCalendarDates(cals)) ?? [] : [];
    if (calDates.length) localUsed.add("calendars");
    for (const c of calDates) {
      const e = ev.get({ date: c.date, chamber: "senate", kind: "floor_session" });
      say(e, `${ON_CALENDAR}${c.calendarNumber}`);
      add(e.record, { what: "floor calendar", tool: { name: "get_calendar", arguments: { year: c.year, calendar_no: c.calendarNumber } } });
    }

    // 4. Senate transcripts that name the bill (floor and hearings).
    const found = searches[i];
    if (usedLive(found.floor.from) || usedLive(found.hearings.from)) live = true;
    if (usedLocal(found.floor.from)) localUsed.add("floor_transcripts");
    if (usedLocal(found.hearings.from)) localUsed.add("hearing_transcripts");
    // Only matches whose text or excerpt names this bill (not the other chamber's bill with the same number).
    const names = (h: { text?: string; highlights?: unknown }) => h.text !== undefined
      ? passagesIn(h.text, bill.chamber, bill.number, { max: 1, session }).length > 0
      : confirmedHighlights(h.highlights, bill.chamber, bill.number, 1, session).length > 0;
    for (const h of found.floor.hits.filter(names)) {
      const dt = String(h.record.dateTime ?? "");
      if (!dt) continue;
      const known = namedAt.get(dt) ?? { type: typeof h.record.sessionType === "string" ? h.record.sessionType : null, as: new Set<string>() };
      known.as.add(bill.base);
      namedAt.set(dt, known);
      const e = ev.get({ date: dt.slice(0, 10), chamber: "senate", kind: "floor_session" });
      say(e, NAMED_FLOOR);
    }
    for (const h of found.hearings.hits.filter(names)) {
      const r = h.record as Obj;
      const date = typeof r.date === "string" ? r.date.slice(0, 10) : null;
      const e = ev.get({ date, chamber: "senate", kind: "public_hearing", title: typeof r.title === "string" ? r.title : String(r.filename ?? "") });
      e.time ??= typeof r.startTime === "string" ? r.startTime : null;
      e.place ??= typeof r.address === "string" ? r.address.replace(/^Location:\s*/i, "").replace(/\s+/g, " ").trim() : null;
      say(e, "Named in the hearing transcript");
      add(e.record, { what: "hearing transcript", tool: { name: "get_hearing_transcript", arguments: { filename: String(r.filename ?? r.id) } } });
      if (!date) add(e.missing, "The local record of this hearing has no date: get_hearing_transcript gives it.");
    }
    // Say what is missing even when some years answered (#202).
    for (const k of ["floor", "hearings"] as const) if (found[k].from === "not available" || found[k].from.endsWith("(partial)") || found[k].truncated) notes.push(found[k].note);
  }

  // 5. Senate floor days: the transcript for each day, from the local list, else the Senate's
  // list for the years of the days the copy does not list (#202: per day, not per year).
  const floorDays = ev.all().filter((e) => e.chamber === "senate" && e.kind === "floor_session" && e.date).map((e) => e.date!);
  if (floorDays.length) {
    const fr = await findBillVideoFloorRows(apiKey, floorDays);
    if (fr.live) live = true;
    if (fr.localCopy) localUsed.add("floor_transcripts");
    notes.push(...fr.notes);
    if (fr.missingDays.length && !apiKey) {
      notes.push(`Senate floor: the local copy lists no floor transcript for ${fr.missingDays.join(", ")}, and without NYS_LEGISLATION_API_KEY the Senate's list cannot be asked: the copy may be behind.`);
    }
    // A transcript that names the bill is a sitting even when no list had it (a live search hit at
    // a time the copy does not list): merged by its exact time before the day is split.
    for (const [dt, { type }] of namedAt) if (!fr.rows.some((r) => r.dateTime === dt)) fr.rows.push({ dateTime: dt, sessionType: type });
    fr.rows.sort((a, b) => a.dateTime.localeCompare(b.dateTime));
    const byDay = new Map<string, typeof fr.rows>();
    for (const t of fr.rows) byDay.set(t.dateTime.slice(0, 10), [...(byDay.get(t.dateTime.slice(0, 10)) ?? []), t]);
    for (const [day, ts] of byDay) {
      const dayEvent = ev.get({ date: day, chamber: "senate", kind: "floor_session" });
      const record = (t: (typeof ts)[number]) => ({ what: `floor transcript (${t.sessionType ?? "session type not given"}, ${t.dateTime})`, tool: { name: "get_floor_transcript", arguments: { date_time: t.dateTime } } });
      if (ts.length === 1) { add(dayEvent.record, record(ts[0])); continue; }
      // Two or more sittings (#202, M4): one event each; day-only evidence (votes, actions,
      // calendars) stays on the day's event, which says it cannot tell which sitting.
      for (const t of ts) {
        const e = ev.get({ date: day, chamber: "senate", kind: "floor_session", sitting: { date_time: t.dateTime, session_type: t.sessionType ?? null } });
        add(e.record, record(t));
        for (const m of family) if (namedAt.get(t.dateTime)?.as.has(m.base)) sayAs(m)(e, NAMED_FLOOR);
      }
      // A sitting with no evidence of its own says so, rather than standing as an empty event.
      for (const t of ts) {
        const e = ev.get({ date: day, chamber: "senate", kind: "floor_session", sitting: { date_time: t.dateTime, session_type: t.sessionType ?? null } });
        if (!e.what_happened.length) add(e.what_happened, `${ANOTHER_SITTING}${t.sessionType ?? "session type not given"}); this transcript is not known to name the bill`);
      }
      dayEvent.what_happened = dayEvent.what_happened.filter((w) => !w.startsWith(NAMED_FLOOR));
      if (!dayEvent.what_happened.length && !dayEvent.record.length) ev.drop(dayEvent);
      else add(dayEvent.missing, "The record does not say which of this day's sittings this was; each sitting is listed with its transcript.");
    }
  }

  // 5b. Floor moments (#155): where the bill (or its same-as or substitute) is read in each transcript.
  const senateFloor = ev.all().filter((e) => e.chamber === "senate" && e.kind === "floor_session");
  // Each event's own transcripts (a day's, or one sitting's).
  const dtsOf = (e: VideoEvent) => e.record.filter((r) => r.tool?.name === "get_floor_transcript").map((r) => String(r.tool!.arguments.date_time ?? "")).filter(Boolean);
  const withTranscripts = senateFloor.filter((e) => e.date && dtsOf(e).length);
  if (withTranscripts.length) {
    const prints = [...new Set([...family.flatMap((m) => [...printsToFind(m.bill ?? {}), m.base]), printNo])].filter((p) => billNumber(p));
    if (twinsUnknown(family) && !family[0].failed) {
      notes.push(`Floor moments were looked for under ${asked0.base} and its amendments only: its same-as bill needs the full bill record (an API key, or a local copy with full records).`);
    }
    const numbers = [...new Set(prints.map((p) => billNumber(p)!.number))];
    // Days the bill was voted on or named come first, so a capped live read still covers them.
    const weight = (e: VideoEvent) => (e.what_happened.some((w) => /^(Floor vote|Action|Named)/.test(w)) ? 0 : 1);
    const order = [...withTranscripts].sort((x, y) => weight(x) - weight(y) || x.date!.localeCompare(y.date!));
    let liveReads = 0;
    let read = 0;
    const unread: string[] = [];
    const failed: string[] = [];
    const sittings = new Map<string, number>();
    for (const dt of new Set(withTranscripts.flatMap(dtsOf))) sittings.set(dt.slice(0, 10), (sittings.get(dt.slice(0, 10)) ?? 0) + 1);
    for (const e of order) {
      const dts = dtsOf(e);
      const moments: FloorMoment[] = [];
      for (const dt of dts) {
        let text: string | null = null;
        const local = (await localGetFloorTranscript(dt)) as Obj | null;
        if (typeof local?.text === "string") {
          text = local.text;
          localUsed.add("floor_transcripts");
        } else if (apiKey && liveReads < MOMENT_LIVE_READS) {
          liveReads++;
          try {
            text = String(((await getFloorTranscript(apiKey, dt)) as Obj)?.text ?? "");
            live = true;
          } catch {
            failed.push(dt);
          }
        } else if (apiKey) unread.push(dt);
        if (text) read++;
        if (!text || !numbers.some((n) => text!.includes(n))) continue;
        const blocks = blocksFor(text, prints, session);
        if (!blocks.length) continue;
        const { times, recordings } = await floorMomentTimes(dt, text, blocks);
        blocks.forEach((m, k) => moments.push({ ...m, ...(dts.length > 1 ? { transcript: dt } : {}), ...(times[k] ? { video: times[k] } : {}) }));
        // Two sittings that day: a recording is this one's only when one of its moments is in it.
        for (const r of recordings) if (sittings.get(dt.slice(0, 10)) === 1 || times.some((v) => v?.url.startsWith(r.url))) add(e.video, r);
      }
      if (moments.length) {
        e.moments = moments;
        // This sitting's transcript does read the bill, so it is no longer "not known to name" it.
        const i = e.what_happened.findIndex((w) => w.startsWith(ANOTHER_SITTING));
        if (i >= 0) e.what_happened[i] = "Read on the floor in this sitting (see moments)";
      }
    }
    if (unread.length) {
      // Days that were only on the calendar are named in calendar_only, not again here.
      const quiet = new Set(calendarOnly(ev.all(), machine?.floorDays ?? []).map((e) => e.date));
      const named = unread.filter((dt) => !quiet.has(dt.slice(0, 10)));
      const others = unread.length - named.length;
      notes.push(`Floor moments: ${unread.length} transcript(s) not read, to keep to ${MOMENT_LIVE_READS} transcript requests (` +
        `${[...named, ...(others ? [`${others} of the days in calendar_only`] : [])].join(", ")}); get_floor_transcript reads them.`);
    }
    if (failed.length) notes.push(`Floor moments: the Senate's API did not return ${failed.length} transcript(s) (${failed.join(", ")}).`);
    if (!read && !apiKey) notes.push("Floor moments: the local copy holds no text for these floor transcripts, and without NYS_LEGISLATION_API_KEY they cannot be read.");
    if (senateFloor.some((e) => e.moments)) notes.push(MOMENTS_NOTE);
    if (senateFloor.some((e) => e.moments?.some((m) => m.video))) notes.push(MOMENT_TIMES_NOTE);
  }

  // 5c. Senate committees: where each meeting's own video takes up the bill (#182).
  for (const e of ev.all()) {
    if (e.chamber !== "senate" || e.kind !== "committee_meeting" || !e.date || !e.committee) continue;
    const found = await committeeMoment(e.date, e.committee, family, session);
    if (found) e.video.push(found.video);
  }
  if (ev.all().some((e) => e.kind === "committee_meeting" && e.chamber === "senate" && e.video.length)) notes.push(COMMITTEE_TIMES_NOTE);
  // So far a Senate event's video can only have come from the machine transcripts' recordings.
  const machineTimes = ev.all().some((e) => e.chamber === "senate" && (e.video.length > 0 || e.moments?.some((m) => m.video)));

  // 6. The Assembly: votes from the copy of its bill pages, agendas, floor transcripts and video.
  const { from, to } = sessionWindow(session);
  const ag = (await siteAgendas(from, to)) ?? [];
  const mentions: AssemblyBillMention[] = [];
  const asmReads: string[] = [];
  for (const bill of family) {
    const say = sayAs(bill);
    const asm = await localAssemblyBill(session, bill.base);
    if (asm?.read) asmReads.push(asm.read.read_at);
    for (const v of asm?.votes ?? []) {
      if (!v.vote_date) continue;
      const e = v.kind === "committee"
        ? ev.get({ date: v.vote_date, chamber: "assembly", kind: "committee_meeting", committee: titleCase(String(v.committee ?? "")) })
        : ev.get({ date: v.vote_date, chamber: "assembly", kind: "floor_session" });
      say(e, `${v.kind === "committee" ? "Committee" : "Floor"} vote${v.yeas != null ? ` (${v.yeas} yes, ${v.nays ?? 0} no)` : ""}${v.action ? `: ${v.action}` : ""}`);
      add(e.record, { what: `${v.kind} vote on nyassembly.gov`, url: v.source_url }, (r) => r.url === v.source_url && r.what === `${v.kind} vote on nyassembly.gov`);
    }
    for (const a of ag) {
      const items = (a.items as Array<{ text: string; printNo?: string }>) ?? [];
      if (!items.some((i) => i.printNo && billNumber(apiPrintNo(i.printNo))?.base === bill.base)) continue;
      const e = ev.get({ date: a.date, chamber: "assembly", kind: "committee_meeting", committee: String(a.committee) });
      e.time ??= (a.time as string) ?? null;
      e.place ??= (a.place as string) ?? null;
      say(e, "On the committee agenda");
      if (a.sourceUrl) add(e.record, { what: "committee agenda on nyassembly.gov", url: String(a.sourceUrl) });
    }
    const found = (await localAssemblyBillMentions(bill.base, session, 0)) ?? [];
    mentions.push(...found);
    for (const m of found) {
      const e = ev.get({ date: m.date, chamber: "assembly", kind: "floor_session" });
      const html = m.anchor ? `${m.htmlUrl.replace(/#.*$/, "")}#${m.anchor}` : m.htmlUrl;
      add(e.record, { what: "floor transcript", url: html }, (r) => r.what === "floor transcript" && r.url === html);
      if (m.pdfUrl) add(e.record, { what: "floor transcript (PDF)", url: m.pdfUrl }, (r) => r.url === m.pdfUrl);
      if (m.source === "bill-page" && m.videoUrl) add(e.video, { url: m.videoUrl, starts_at: m.videoOffset });
      if (m.source === "bill-page") say(e, "Taken up on the floor (the bill's Chamber Video/Transcript list)");
    }
  }
  // The Assembly's own index of its floor video (#183): a link that opens where the bill is taken
  // up, under its own print or the other house's. A bill page's link to the same point is not repeated.
  const points = (await indexMoments(family, session)) ?? [];
  const metaId = (url: string) => /[?&]meta_id=(\d+)/.exec(url)?.[1];
  for (const m of points) {
    const e = ev.get({ date: m.date, chamber: "assembly", kind: "floor_session" });
    add(e.what_happened, `In the Assembly's index of its floor video as ${m.title}`);
    add(e.video, { url: m.url, starts_at: m.offset, title: m.title }, (v) => metaId(v.url) === metaId(m.url));
  }
  if (asked0.chamber === "A" || asmReads.length || mentions.length) notes.push(ASSEMBLY_HEARINGS_NOTE);

  // Days the bill was only listed on a calendar are one line, so they never bury the days it came up
  // (S450 and its twins: 64 events, 50 of them such days).
  const quiet = calendarOnly(ev.all(), machine?.floorDays ?? []);
  for (const e of quiet) ev.drop(e);
  const calendar_only = [...new Set(quiet.map((e) => e.date!))];
  if (quiet.length) notes.push(CALENDAR_ONLY_NOTE);
  const events = ev.all();
  const usedYoutube = await finishVideo(events, asked0.base, session);
  if (events.length === 0) notes.push("No committee meeting, floor session or hearing for this bill was found in any source this server has.");
  const siteAsOf = oldest([await partDate("agendas"), ...asmReads]);
  const asmTranscripts = mentions.length ? mentions.map((m) => m.date).sort().slice(-1)[0] : null;
  return { printNo, session, url: familyUrl(family, session), twins, events, calendar_only, machine, notes: [...new Set(notes)], sources: { live, localCopy: localUsed.size > 0, localTypes: [...localUsed], assemblySite: siteAsOf, assemblyTranscripts: asmTranscripts, youtube: usedYoutube, assemblyIndex: points.length > 0, machineTimes } };
}

/** Senate floor transcripts for some days (#202): the local list's rows for the days it has,
 * and, with a key, the Senate's list for the calendar years of the days it lacks (a day the copy
 * lacks is asked even when the copy lists other days of that year). `missingDays`: days no
 * source listed. A failed list is said in `notes`. */
export async function findBillVideoFloorRows(apiKey: ApiKey, days: string[]): Promise<{
  rows: Array<{ dateTime: string; sessionType: string | null }>; missingDays: string[]; notes: string[]; live: boolean; localCopy: boolean;
}> {
  const want = [...new Set(days)];
  const years = [...new Set(want.map((d) => Number(d.slice(0, 4))))];
  const local = await localFloorTranscriptsOn(want, years);
  const rows = [...(local?.rows ?? [])];
  const notes: string[] = [];
  let live = false;
  const has = (d: string) => rows.some((r) => r.dateTime.startsWith(d));
  const lacking = want.filter((d) => !has(d));
  if (apiKey) {
    for (const y of [...new Set(lacking.map((d) => Number(d.slice(0, 4))))]) {
      try {
        const list = await listFloorTranscripts(apiKey, y, 1000, 0);
        live = true;
        for (const t of (list.items ?? []) as Obj[]) {
          const dt = String(t.dateTime);
          // Every asked day, not only the ones the copy lacks: a day it lists may have a second sitting.
          if (want.includes(dt.slice(0, 10)) && !rows.some((r) => r.dateTime === dt)) rows.push({ dateTime: dt, sessionType: t.sessionType ?? null });
        }
      } catch (err) {
        notes.push(`Senate floor: the Senate's transcript list for ${y} did not answer (${failure(err)}), so floor transcripts for ${lacking.filter((d) => d.startsWith(String(y))).join(", ")} are not known.`);
      }
    }
  }
  const missingDays = want.filter((d) => !has(d));
  const localCopy = Boolean(local && years.some((y) => (local.perYear[y] ?? 0) > 0));
  return { rows, missingDays, notes, live, localCopy };
}

// ─── find_video_by_date ──────────────────────────────────────────────────────

export type DayAnswer = {
  date: string;
  inSession: boolean | null;
  events: VideoEvent[];
  notes: string[];
  sources: { live: boolean; localCopy: boolean; localTypes: LocalType[]; assemblySite: string | null; youtube: boolean };
};

/** The notes for Assembly parts asked about that this server has no copy of: floor transcripts and
 * floor calendars, committee agendas, the hearing calendar (copies of nyassembly.gov). */
export async function missingAssemblyParts(want: (c: Chamber, k: EventKind) => boolean): Promise<string[]> {
  const state = (await getSyncState()) ?? {};
  const notes: string[] = [];
  const built = "it comes only from a local copy built ahead of time, never fetched when asked";
  if (want("assembly", "floor_session") && !state.fetched_at_assembly_transcripts && !(await partDate("calendars"))) {
    notes.push(`Assembly floor: this server has no copy of the Assembly's floor transcripts or floor calendars (${built}), so whether the Assembly met on this day is not known here.`);
  }
  if (want("assembly", "committee_meeting") && !(await partDate("agendas"))) {
    notes.push(`Assembly committee meetings: this server has no copy of nyassembly.gov's committee agendas (${built}), so this day's Assembly committee meetings are not known here.`);
  }
  if ((want("assembly", "public_hearing") || want("senate", "public_hearing")) && !(await partDate("hearings"))) {
    notes.push(`Public hearings: this server has no copy of nyassembly.gov's hearing calendar (${built}), so Assembly and joint hearings that day are not listed${want("senate", "public_hearing") ? "; Senate hearings come from the Senate's own transcripts" : ""}.`);
  }
  return notes;
}

export async function findVideoByDate(apiKey: ApiKey, date: string, chamber?: Chamber, kind?: EventKind): Promise<DayAnswer> {
  const want = (c: Chamber, k: EventKind) => (!chamber || chamber === c) && (!kind || kind === k);
  const ev = new Events();
  const notes: string[] = [];
  let live = false;
  const localUsed = new Set<LocalType>();
  const year = Number(date.slice(0, 4));

  // Senate floor: transcripts that day (local list, else the Senate's: a day the copy does not
  // list is asked even when it lists other days of the year, #202), and floor calendars.
  if (want("senate", "floor_session")) {
    const local = await localFloorTranscriptsOn([date], [year]);
    let rows = local?.rows ?? [];
    const listed = local?.perYear?.[year] ?? 0;
    if (listed > 0) localUsed.add("floor_transcripts");
    if (!rows.length && apiKey) {
      try {
        const list = await listFloorTranscripts(apiKey, year, 1000, 0);
        live = true;
        rows = ((list.items ?? []) as Obj[]).filter((t) => String(t.dateTime).startsWith(date)).map((t) => ({ dateTime: String(t.dateTime), sessionType: t.sessionType ?? null }));
      } catch (err) {
        notes.push(`Senate floor: the Senate's transcript list did not answer (${failure(err)}), so whether ${date} had a floor session with a transcript is not known.`);
      }
    } else if (!rows.length && listed > 0) {
      notes.push(`Senate floor: the local copy lists no floor transcript for ${date} (the latest it lists is ${String(local?.latest?.[year] ?? "").slice(0, 10)}), and there is no API key to ask the Senate's list: the copy may be behind.`);
    } else if (!rows.length) notes.push("Senate floor: the local copy lists no floor transcripts for this year and there is no API key to ask the Senate's list.");
    // One event per sitting (#202, M4): a regular and an extraordinary session that day stay two.
    const sittings = rows.map((t) => {
      const e = ev.get({ date, chamber: "senate", kind: "floor_session", sitting: { date_time: t.dateTime, session_type: t.sessionType ?? null } });
      add(e.what_happened, `Senate floor session (${t.sessionType ?? "session type not given"})`);
      add(e.record, { what: `floor transcript (${t.dateTime})`, tool: { name: "get_floor_transcript", arguments: { date_time: t.dateTime } } });
      return e;
    });
    // A floor calendar is dated by day: it joins the day's one sitting, and stays apart when there are two.
    for (const c of (await localCalendarsOn(date)) ?? []) {
      localUsed.add("calendars");
      const e = sittings.length === 1 ? sittings[0] : ev.get({ date, chamber: "senate", kind: "floor_session" });
      add(e.what_happened, `Senate floor calendar ${c.calendarNumber}${sittings.length > 1 ? " (the record does not say which sitting took it up)" : ""}`);
      add(e.record, { what: "floor calendar", tool: { name: "get_calendar", arguments: { year: c.year, calendar_no: c.calendarNumber } } });
    }
  }

  // Senate committee meetings that day (live only).
  if (want("senate", "committee_meeting")) {
    let meetings: CommitteeMeeting[] = [];
    if (apiKey) {
      try {
        meetings = await fetchMeetings(apiKey, `${date}T00:00:00`, `${date}T23:59:59`);
        live = true;
      } catch (err) {
        notes.push(`Senate committee meetings: the Senate's meeting list did not answer (${failure(err)}), so this day's meetings are not known.`);
      }
      for (const m of meetings) {
        const e = ev.get({ date, chamber: "senate", kind: "committee_meeting", committee: m.committeeId.name });
        e.time ??= when(m.meeting.meetingDateTime);
        e.place ??= m.meeting.location || null;
        add(e.what_happened, `Committee meeting (agenda ${m.agendaId.number} of ${m.agendaId.year}${m.addendum ? `, addendum ${m.addendum}` : ""})`);
        add(e.record, { what: "committee agenda", tool: { name: "get_agenda", arguments: { year: m.agendaId.year, agenda_no: m.agendaId.number } } });
      }
    } else notes.push("Senate committee meetings come only from the Senate's live API, and there is no API key.");
  }

  // The joint hearing calendar and the Assembly committees' hearings pages (copy of nyassembly.gov).
  // A hearing listing both chambers is one record, chamber "joint", found from either side (#200, H8).
  const CHAMBER_ORDER: Chamber[] = ["senate", "assembly"];
  for (const h of (await siteHearings(date, date)) ?? []) {
    const listed = ((h.chambers as string[]) ?? []).filter((c): c is Chamber => c === "senate" || c === "assembly");
    const cs = listed.length ? CHAMBER_ORDER.filter((c) => listed.includes(c)) : (["senate"] as Chamber[]);
    if (!cs.some((c) => want(c, "public_hearing"))) continue;
    const joint = cs.length > 1;
    const e = ev.get({ date, chamber: joint ? "joint" : cs[0], ...(joint ? { chambers: cs } : {}), kind: "public_hearing", title: String(h.title ?? "") });
    e.time ??= (h.time as string) ?? null;
    e.place ??= (h.place as string) ?? null;
    if (joint) add(e.what_happened, `Joint hearing (${cs.join(" and ")})`);
    add(e.what_happened, `Listed on the ${h.listedOn}`);
    if (h.noticeUrl) add(e.record, { what: "hearing notice on nyassembly.gov", url: String(h.noticeUrl) });
    if (h.videoUrl) add(e.video, { url: String(h.videoUrl) });
  }

  // Senate hearings that day: the Senate's hearing search by date (live). A transcript of a joint
  // hearing listed above joins that record, whichever chamber was asked for (#200, H8).
  let senateHearingsSearched = false;
  const jointListed = ev.all().some((e) => e.chamber === "joint");
  if (want("senate", "public_hearing") || (jointListed && kind !== "floor_session" && kind !== "committee_meeting")) {
    if (apiKey) {
      let items: Array<{ result?: Obj }> = [];
      try {
        const res = await search(apiKey, `date:${date}`, "hearings", year, 100, 0);
        live = true;
        senateHearingsSearched = true;
        items = (res.items ?? []) as Array<{ result?: Obj }>;
      } catch (err) {
        notes.push(`Senate hearings: the Senate's hearing search did not answer (${failure(err)}), so this day's Senate hearing transcripts are not known.`);
      }
      for (const it of items) {
        const r = it.result ?? {};
        const title = String(r.title ?? r.filename ?? "");
        const tool = { name: "get_hearing_transcript", arguments: { filename: String(r.filename ?? r.id) } };
        const { event: joint, possible } = ev.joint(date, title);
        // A same-day joint hearing this title may be (weak evidence): shown as possible on it, so
        // it never reads as having no transcript and is never confirmed (#177 review, round 2).
        for (const p of possible) {
          add(p.record, { what: `possible hearing transcript: the Senate's title differs ("${title}"), not confirmed as this hearing`, tool });
          add(p.missing, "A Senate hearing transcript that day may be this hearing's, but its title differs: check it before relying on it.");
        }
        if (!joint && !want("senate", "public_hearing")) continue;
        const e = joint ?? ev.get({ date, chamber: "senate", kind: "public_hearing", title });
        e.time ??= r.startTime ?? null;
        e.place ??= typeof r.address === "string" ? r.address.replace(/^Location:\s*/i, "").replace(/\s+/g, " ").trim() : null;
        add(e.what_happened, "Senate public hearing (its transcript is out)");
        if (joint && joint.title && joint.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() !== title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()) {
          add(e.what_happened, `The Senate titles this transcript "${title}" (joined by date, the word "joint" and its subject)`);
        }
        add(e.record, { what: "hearing transcript", tool });
      }
    } else if (want("senate", "public_hearing")) notes.push("Senate hearing transcripts by date come only from the Senate's live API, and there is no API key.");
  }

  // Assembly floor: the transcript files for the day, their whole-session video, floor calendars.
  if (want("assembly", "floor_session")) {
    for (const f of (await localAssemblyFloorOn(date)) ?? []) {
      const e = ev.get({ date, chamber: "assembly", kind: "floor_session" });
      add(e.what_happened, "Assembly floor session");
      add(e.record, { what: "floor transcript", url: f.htmlUrl });
      if (f.pdfUrl) add(e.record, { what: "floor transcript (PDF)", url: f.pdfUrl });
      for (const v of f.videoUrls) {
        const clip = wholeClip(v);
        if (clip) add(e.video, { url: clip });
      }
    }
    for (const c of (await siteFloorCalendars(date, date)) ?? []) {
      const e = ev.get({ date, chamber: "assembly", kind: "floor_session" });
      add(e.what_happened, `Assembly floor calendar ${c.label ?? c.number ?? ""}`.trim());
      if (c.sourceUrl) add(e.record, { what: "floor calendar on nyassembly.gov", url: String(c.sourceUrl) });
    }
    // The day's floor video itself (#183), when no bill page gave a link to that clip.
    for (const v of (await assemblyVideosOn(date, "assembly", "floor_session"))?.items ?? []) {
      const e = ev.get({ date, chamber: "assembly", kind: "floor_session" });
      add(e.what_happened, `Assembly floor video: ${v.title}`);
      add(e.video, { url: v.url, title: v.title }, (x) => clipId(x.url) === clipId(v.url));
    }
  }

  // Assembly committee meetings: agendas BetaNYC read.
  if (want("assembly", "committee_meeting")) {
    for (const a of (await siteAgendas(date, date)) ?? []) {
      const e = ev.get({ date, chamber: "assembly", kind: "committee_meeting", committee: String(a.committee) });
      e.time ??= (a.time as string) ?? null;
      e.place ??= (a.place as string) ?? null;
      add(e.what_happened, "Committee meeting (agenda posted)");
      if (a.sourceUrl) add(e.record, { what: "committee agenda on nyassembly.gov", url: String(a.sourceUrl) });
    }
  }

  // Assembly parts this server has no copy of (bench 2026-12-23): said, so an empty Assembly side
  // never reads as "nothing happened". They are built ahead of time, never fetched when asked.
  const missing = await missingAssemblyParts(want);
  notes.push(...missing);

  const days = await sessionDays();
  const inSession = days?.has(year) ? days.get(year)!.includes(date) : null;
  const events = ev.all();
  const usedYoutube = await finishVideo(events, null, null, { senateHearingsSearched });
  if (events.length === 0) {
    notes.push(inSession === false
      ? "Nothing found for this day, and the Legislature's session calendar does not list it as a session day."
      : missing.length
        ? "Nothing found for this day in the sources this server has; the notes above name what it could not check."
        : "Nothing found for this day in any source this server has.");
  }
  const siteAsOf = oldest([await partDate("agendas"), await partDate("hearings"), await partDate("calendars")]);
  return { date, inSession, events, notes, sources: { live, localCopy: localUsed.size > 0, localTypes: [...localUsed], assemblySite: siteAsOf, youtube: usedYoutube } };
}
