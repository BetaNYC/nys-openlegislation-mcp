// scripts/assembly/parse/ (#94): one parser per nyassembly.gov page type, each with a contract.
// Golden values come from the pages saved on 2026-12-12 (test/fixtures/nyassembly/, contact
// details scrubbed) and BetaNYC's cross-check of those pages. Broken-page tests remove or change
// one part of a fixture and expect a ContractError, so a changed site fails loudly instead of
// writing wrong data. Offline.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ContractError, recordHash, parseAllOrNothing, parseBillPage, billPageUrl, transcriptFileInfo, parseMemberList,
  parseCommitteeIndex, parseCommitteeRoster, parseCommitteeHearings, parseLeadership, parseAgendaIndex, parseAgenda,
  parseCalendarIndex, parseFloorCalendar, parseHearingCalendar, hearingDate, parseSessionCalendar, parseFloorTranscript,
} from "../scripts/assembly/parse/index.js";
import { scrubFixture, REDACTED_EMAIL } from "../scripts/assembly/scrub.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "nyassembly");
const page = (name) => readFileSync(join(dir, `${name}.html`), "utf8");
const TR_URL = "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html#11560";

/** Expect a ContractError whose check matches `re`. */
function broken(fn, re) {
  assert.throws(fn, (e) => e instanceof ContractError && (!re || re.test(e.check)), "expected a ContractError");
}

// --- bill page --------------------------------------------------------------------------------

test("S06953-2025: the Assembly floor vote on the Senate bill, 06/12/2025, 119/22 with 9 ER", () => {
  const b = parseBillPage(page("bill_S06953"));
  assert.equal(b.billNo, "S06953");
  assert.deepEqual(b.requested, ["summary", "actions", "committeeVotes", "floorVotes"]);
  assert.equal(b.summary.billNo, "S06953B");
  assert.deepEqual(b.summary.sameAs, [{ printNo: "A06453", amendment: "B", text: "A06453-B", term: 2025 }]);
  assert.equal(b.floorVotes.length, 1);
  const v = b.floorVotes[0];
  assert.equal(v.date, "2025-06-12");
  assert.equal(v.label, "Assembly Vote");
  assert.equal(v.yeas, 119);
  assert.equal(v.nays, 22);
  assert.equal(v.members.length, 150);
  assert.equal(v.members.filter((m) => m.vote === "ER").length, 9, "ER kept as the site prints it, never mapped");
  assert.equal(v.members.filter((m) => m.remote).length, 4, "‡ (&#8225) marks a vote by videoconference");
  assert.deepEqual(v.members.find((m) => m.name === "Slater"), { name: "Slater", vote: "Yes", remote: true });
  assert.ok(v.members.some((m) => m.name === "Mr. Speaker"));
  assert.ok(v.members.every((m) => m.name.length <= 15), "names are cut at 15 characters");
});

test("A06453-2025: three Assembly committee votes and the sponsor memo", () => {
  const b = parseBillPage(page("bill_A06453"), { expect: ["memo", "committeeVotes"] });
  const byName = Object.fromEntries(b.committeeVotes.map((v) => [v.committee, v]));
  assert.deepEqual(Object.keys(byName).sort(), ["RULES", "SCIENCE AND TECHNOLOGY", "WAYS AND MEANS"]);
  assert.deepEqual(
    b.committeeVotes.map((v) => [v.committee, v.chair, v.date, v.ayes, v.nays, v.action]),
    [
      ["SCIENCE AND TECHNOLOGY", "Otis", "2025-05-29", 9, 0, "Favorable refer to committee Codes"],
      ["RULES", "Glick", "2025-06-12", 21, 8, "Favorable"],
      ["WAYS AND MEANS", "Pretlow", "2025-06-12", 25, 9, "Favorable refer to committee Rules"],
    ],
  );
  assert.deepEqual(byName["WAYS AND MEANS"].members.find((m) => m.name === "Weprin"), { name: "Weprin", vote: "Excused" });
  assert.deepEqual(b.floorVotes, [], '"There are no Assembly votes for this bill" is an empty list');
  assert.match(b.memo.text, /^NEW YORK STATE ASSEMBLY\nMEMORANDUM IN SUPPORT OF LEGISLATION/);
  assert.match(b.memo.text, /BILL NUMBER: A6453BREVISED 6\/12\/25/);
  assert.deepEqual(b.memo.headings.slice(0, 4), ["BILL NUMBER", "SPONSOR", "TITLE OF BILL", "PURPOSE OR GENERAL IDEA OF BILL"]);
  assert.ok(b.memo.headings.includes("JUSTIFICATION"));
  assert.doesNotMatch(b.memo.text, /<|BASEFONT|color: Green/, "tags and the memo's <STYLE> block are gone");
  assert.equal(b.summary.sponsor, "Bores");
  assert.equal(b.summary.cosponsors.length, 47);
  assert.equal(b.summary.cosponsors[10], "Carroll P");
  assert.match(b.summary.title, /^Relates to the training and use of artificial intelligence frontier models/);
});

test("A06453 actions: the bill's own, then the same-as bill's, with the site's lettering as a chamber hint", () => {
  const { actions } = parseBillPage(page("bill_A06453"));
  assert.equal(actions.length, 29);
  assert.deepEqual(actions[0], { printNo: "A06453", date: "2025-03-05", text: "referred to science and technology", chamber: "assembly" });
  assert.deepEqual(actions.find((a) => a.text === "PASSED SENATE"), { printNo: "S06953", date: "2025-06-12", text: "PASSED SENATE", chamber: "senate" });
  assert.deepEqual(actions.find((a) => a.text === "passed assembly"), { printNo: "S06953", date: "2025-06-12", text: "passed assembly", chamber: "assembly" });
  assert.equal(actions.at(-1).text, "APPROVAL MEMO.76");
});

test("A03006-2023: an older session's floor vote, 05/02/2023, 91/57", () => {
  const b = parseBillPage(page("bill_A03006_2023"));
  assert.deepEqual(b.sections, ["actions", "floorVotes"]);
  assert.equal(b.summary, null);
  assert.deepEqual([b.floorVotes[0].date, b.floorVotes[0].yeas, b.floorVotes[0].nays], ["2023-05-02", 91, 57]);
});

test("A11560-2025: transcript links, dated by file name; Granicus video kept as a link only", () => {
  const b = parseBillPage(page("bill_A11560_vt"));
  assert.deepEqual(b.sections, ["transcripts"]);
  assert.equal(b.transcripts.length, 3);
  assert.deepEqual(b.transcripts[1], {
    day: "6-4-26",
    date: "2026-06-04",
    session: 2025,
    anchor: "11560",
    htmlUrl: "https://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.html#11560",
    pdfUrl: "http://www2.assembly.state.ny.us/write/upload/transcripts/2025/6-4-26.pdf#search=%2211560%22",
    videoUrl: "http://nystateassembly.granicus.com/MediaPlayer.php?view_id=7&clip_id=9655&meta_id=284519",
    videoOffset: "00:53:14",
  });
  assert.deepEqual(transcriptFileInfo("https://www2.assembly.state.ny.us/write/upload/transcripts/2025/12-21-25.pdf"), { session: 2025, date: "2025-12-21", fileName: "12-21-25" });
});

test("billPageUrl pads the print number, uses the odd session year and asks for the sections", () => {
  assert.equal(
    billPageUrl("A6453", 2026),
    "https://nyassembly.gov/leg/?default_fld=&leg_video=&bn=A06453&term=2025&Summary=Y&Actions=Y&Committee%26nbspVotes=Y&Floor%26nbspVotes=Y&Memo=Y",
  );
  assert.match(billPageUrl("S06953", 2025, ["transcripts"]), /bn=S06953&term=2025&Chamber%26nbspVideo%2FTranscript=Y$/);
  assert.throws(() => billPageUrl("J123", 2025));
});

test("broken bill pages fail their contract", () => {
  const a = page("bill_A06453");
  // The memo was asked for (checkbox checked) but its section is gone.
  broken(() => parseBillPage(a.replace(/<h3 class='pagebreak' id='jump_to_Memo'>[\s\S]*?<\/pre>\s*<\/pre>/, "")), /"Memo" was asked for but is missing/);
  // Asked for by the caller, not on the page.
  broken(() => parseBillPage(page("bill_A03006_2023"), { expect: ["memo"] }), /Memo/);
  // A committee vote row lost: the caption's AYE/NAY no longer matches.
  broken(() => parseBillPage(a.replace(/<td style="padding-left:5px;padding-right:5px;">Glick<\/td><td style="padding-left:5px;padding-right:5px;">Aye<\/td>/, "")), /caption says 25\/9|caption says 21\/8/);
  // A caption the parser does not understand.
  broken(() => parseBillPage(a.replace("AYE/NAY:", "YES/NO:")), /caption not understood/);
  // Votes that moved out of the captions we know are not "no votes" (#228 review): all, or one of three.
  const moved = (h) => h.replace("<caption", "<strong").replace("</caption>", "</strong>");
  broken(() => parseBillPage(moved(a)), /votes we cannot read \(2 read\)/);
  broken(() => parseBillPage(a.replace(/<caption/g, "<strong").replace(/<\/caption>/g, "</strong>")), /votes we cannot read \(0 read\)/);
  // Transcript rows whose links we do not know.
  const vt = page("bill_A11560_vt");
  broken(() => parseBillPage(vt.replace(/\/transcripts\//g, "/new/").replace(/window\.open\(/g, "play("), { expect: ["transcripts"] }), /no video or transcript link/);
  // A floor-vote member lost.
  const s = page("bill_S06953");
  broken(() => parseBillPage(s.replace("<div class='vote-name'><div class='vote' >No      </div><div class='name'>Friend </div></div>", "")), /119\/22, members give 119\/21/);
  broken(() => parseBillPage(s.replace(/class='floor-vote-container'/, "class='votes'")), /floor-vote-container/);
  broken(() => parseBillPage(s.replace('id="legcontent"', 'id="other"')), /legcontent/);
  broken(() => parseBillPage("<html><body>maintenance</body></html>"), /page-content/);
});

// --- members, committees, leadership ----------------------------------------------------------

test("/mem/: 150 members keyed by district; AD-73 is Alex Bores", () => {
  const m = parseMemberList(page("mem"));
  assert.equal(m.length, 150);
  const bores = m.find((x) => x.district === 73);
  assert.equal(bores.name, "Alex Bores");
  assert.equal(bores.slug, "Alex-Bores");
  assert.equal(bores.url, "https://nyassembly.gov/mem/Alex-Bores");
  assert.equal(bores.email, REDACTED_EMAIL, "fixture emails are scrubbed");
  assert.equal(bores.offices.length, 2);
  assert.match(bores.offices[1], /^LOB 431/);
  assert.deepEqual([...new Set(m.map((x) => x.district))].sort((x, y) => x - y), Array.from({ length: 150 }, (_, i) => i + 1));
});

test("broken /mem/ fails: a member missing, or a district that disagrees with its id", () => {
  const h = page("mem");
  broken(() => parseMemberList(h.replace(/<section class="mem-item" id="078">[\s\S]*?<\/section>/, "")), /expected 150 section\.mem-item, found 149/);
  assert.equal(parseMemberList(h.replace(/<section class="mem-item" id="078">[\s\S]*?<\/section>/, ""), { expectedCount: 149 }).length, 149, "a known vacancy can be allowed");
  broken(() => parseMemberList(h.replace("<span>District 78</span>", "<span>District 79</span>")), /does not match/);
});

test("/comm/: 39 standing committees in four groups; Science & Technology is id 159, chair Steven Otis", () => {
  const c = parseCommitteeIndex(page("comm"));
  const count = (g) => c.filter((x) => x.group === g).length;
  assert.deepEqual([count("Standing Committees"), count("Subcommittees"), count("Legislative Commissions"), count("Task Forces and Other Entities")], [39, 39, 9, 12]);
  assert.deepEqual(c.find((x) => x.id === 159), { group: "Standing Committees", id: 159, key: "asm-comm-159", name: "Science & Technology", chairs: [{ role: "Chair", name: "Steven Otis", slug: "Steven-Otis" }] });
  assert.deepEqual(c.find((x) => x.id === 60).chairs, [{ role: "Co-Chair", name: "John T. McDonald III", slug: "John-T-McDonald-III" }]);
  assert.equal(c.find((x) => x.id === 164).chairs.length, 0, "most subcommittees list no chair");
});

test("broken /comm/ fails: a group heading renamed, a standing committee lost", () => {
  const h = page("comm");
  broken(() => parseCommitteeIndex(h.replace("<h2>Standing Committees</h2>", "<h2>Committees</h2>")), /Standing Committees/);
  broken(() => parseCommitteeIndex(h.replace(/<li class="comm-item">\s*<div class="comm-title"><a href="\?id=1">Aging<\/a>[\s\S]*?<\/li>/, "")), /expected 39 standing committees, found 38/);
});

test("Science & Technology roster: chair Otis (AD-91) and 8 members", () => {
  const r = parseCommitteeRoster(page("comm159_mem"));
  assert.equal(r.name, "Science & Technology");
  assert.deepEqual(r.chairs, [{ name: "Steven Otis", district: 91, slug: "Steven-Otis" }]);
  assert.equal(r.members.length, 8);
  assert.ok(r.members.some((x) => x.name === "Alex Bores" && x.district === 73));
  broken(() => parseCommitteeRoster(page("comm159_mem").replace('class="comm-memlist-wrapper"', 'class="other"')), /Members/);
});

test("Science & Technology hearings tab: past Assembly-only hearings with notice ids", () => {
  const h = parseCommitteeHearings(page("comm159_hear"));
  assert.equal(h.length, 9);
  assert.deepEqual(h[0], { subject: "Artificial Intelligence in K-12 Education", date: "2026-12-01", dateText: "December 1, 2026", noticeUrl: "https://nyassembly.gov/comm/?id=159&sec=story&story=119960", storyId: 119960, videoUrl: null });
  assert.match(h[2].videoUrl, /granicus\.com/);
});

test("/mem/leadership/: majority and minority cards; a vacant post has no name", () => {
  const l = parseLeadership(page("leadership"));
  assert.equal(l.length, 42);
  assert.deepEqual(l[0], { group: "majority", title: "Speaker", name: "Carl E. Heastie", vacant: false, slug: "Carl-E-Heastie", email: REDACTED_EMAIL });
  assert.equal(l.find((x) => x.title === "Chair, Ways and Means Committee").name, "J. Gary Pretlow");
  assert.equal(l.filter((x) => x.group === "minority").length, 21);
  assert.deepEqual(l.filter((x) => x.vacant).map((x) => x.title), ["Chair, Majority Steering", "Ranking Minority Member, Committee on Standing Committees", "Chair, Minority House Operations"]);
  broken(() => parseLeadership(page("leadership").replace("Assembly Minority Leadership", "Minority")), /Minority/);
});

// --- agendas, calendars, hearings, session days -----------------------------------------------

test("agendas: the index entry and the agenda read from its table", () => {
  assert.deepEqual(parseAgendaIndex(page("agen")), [{
    committee: "ETHICS AND GUIDANCE",
    date: "2026-10-15",
    url: "https://nyassembly.gov/leg/?sh=agen2&agenda=2026-10-14-09.30.34.853474&ano=21&com=Ethics%20and%20Guidance",
    agenda: "2026-10-14-09.30.34.853474",
    ano: 21,
    com: "Ethics and Guidance",
  }]);
  const a = parseAgenda(page("agen2"));
  assert.deepEqual([a.committee, a.chair, a.time, a.date, a.place], ["Ethics and Guidance", "MCMAHON", "01:00 PM", "2026-10-15", "Room 423 LOB"]);
  assert.deepEqual(a.items, [{ text: "Motion to convene meeting in executive session.", printNo: null }]);
  broken(() => parseAgenda(page("agen2").replace("01:00 PM, Thursday October 15,2026", "TBA")), /time and date/);
  broken(() => parseAgendaIndex(page("agen").replace('class="normfont"', 'class="x"')), /normfont/);
});

test("floor calendars: the index of versions and calendar No. 63 C", () => {
  const idx = parseCalendarIndex(page("sked"));
  assert.deepEqual(idx.map((c) => [c.calnum, c.calver, c.date, c.postedTime]), [
    [63, "", "2026-06-05", "01:58 AM"], [63, "A", "2026-06-05", "12:34 PM"], [63, "B", "2026-06-05", "12:35 PM"], [63, "C", "2026-06-05", "05:25 PM"], [903, "", "2026-06-03", "06:04 PM"],
  ]);
  const cal = parseFloorCalendar(page("sked2"));
  assert.equal(cal.number, "63 C");
  assert.equal(cal.date, "2026-06-05");
  assert.deepEqual(cal.sections, ["RESOLUTIONS", "RULES COMMITTEE REPORT / SPECIAL ORDER ON SECOND AND THIRD READING"]);
  assert.equal(cal.entries.length, 79);
  assert.deepEqual(cal.entries.find((e) => e.printNo === "A11292"), {
    section: "RULES COMMITTEE REPORT / SPECIAL ORDER ON SECOND AND THIRD READING",
    printNo: "A11292", amendment: null, marks: [], columns: { "R.R. No.": "633", "Rec. No.": "" },
    introducer: "COM. ON RULES", sponsors: "Otis, Bores",
    title: "An act to amend the general business law, in relation to prohibiting the use of stealth crawlers",
  });
  assert.equal(cal.entries.find((e) => e.printNo === "A01755").amendment, "A");
  assert.deepEqual(cal.entries.find((e) => e.printNo === "A11571").marks, ["H", "Sat"]);
  broken(() => parseFloorCalendar(page("sked2").replace("caltext_div').innerHTML", "x').innerHTML")), /cover/);
  assert.equal(cal.kind, "calendar", "a regular calendar is recorded as one");
});

test("floor calendars: the resolutions calendar (calnum 903) is its own kind (#145)", () => {
  const idx = parseCalendarIndex(page("sked"));
  assert.equal(idx.find((c) => c.calnum === 903).label, "Assembly Resolutions");
  const res = parseFloorCalendar(page("sked2_903"));
  assert.equal(res.kind, "resolutions");
  assert.equal(res.number, null, "a resolutions calendar has no calendar number");
  assert.equal(res.date, "2026-06-03", 'the cover reads "June 3 , 2026", a space before the comma');
  assert.deepEqual(res.sections, ["RESOLUTIONS"]);
  assert.equal(res.entries.length, 37);
  assert.deepEqual(res.entries[0], {
    section: "RESOLUTIONS", printNo: "K01588", amendment: null, marks: [], columns: {},
    introducer: "O'Pharrow", sponsors: null,
    title: "Mourning the untimely death of Edeedson Cine Jr., beloved son, brother, grandson, and member of his community",
  });
  assert.equal(res.entries.at(-1).printNo, "K01624");
  assert.ok(res.entries.every((e) => e.printNo.startsWith("K") && e.introducer && e.title));
  // Harmless whitespace around the comma, inside the date and in the cover does not matter.
  for (const cover of ["June 3, 2026", "June 3 , 2026", "June  3 ,  2026"]) {
    assert.equal(parseFloorCalendar(page("sked2_903").replace("June 3 , 2026", cover)).date, "2026-06-03");
  }
  assert.equal(parseFloorCalendar(page("sked2").replace("June 5 , 2026", "June 5, 2026")).date, "2026-06-05");
});

test("floor calendars: covers that are neither a calendar nor the resolutions calendar still fail (#145)", () => {
  const res = page("sked2_903");
  broken(() => parseFloorCalendar(res.replace("ASSEMBLY RESOLUTIONS", "ASSEMBLY MOTIONS")), /calendar cover not understood: "ASSEMBLY MOTIONS/);
  broken(() => parseFloorCalendar(res.replace("ASSEMBLY RESOLUTIONS<br>", "ASSEMBLY RESOLUTIONS EXTRA<br>")), /cover not understood/);
  broken(() => parseFloorCalendar(res.replace("Wednesday June 3 , 2026", "Wednesday")), /cover not understood/);
  broken(() => parseFloorCalendar(res.replace("June 3 , 2026", "Smarch 3 , 2026")), /cover not understood/);
  // A regular cover without its number is still refused, as before.
  broken(() => parseFloorCalendar(page("sked2").replace("<br>NO. 63 C'", "'")), /cover not understood/);
  // The resolutions body is still checked: a resolution with no title fails.
  broken(() => parseFloorCalendar(res.replace(/Mourning the untimely death[^<]*/, "")), /no title/);
});

test("hearing calendar: three hearings, the leaked PHP copy not counted twice", () => {
  const { released, hearings } = parseHearingCalendar(page("hear"));
  assert.equal(released, "2026-12-11");
  assert.deepEqual(hearings.map((h) => [h.id, h.date, h.title]), [
    ["hrg-1530", "2026-12-16", "Deed Theft"],
    ["hrg-1529", "2026-12-17", "Energy Affordability and Efficiency Programs"],
    ["hrg-1531", "2026-12-18", "Federal Reinterpretation of the Olmstead Community Integration Mandate"],
  ]);
  const deed = hearings[0];
  assert.equal(deed.joint, true);
  assert.deepEqual(deed.committees, ["Assembly Standing Committee on Judiciary", "Assembly Standing Committee on Housing"], '"Joint --" prefix stripped');
  assert.equal(deed.storyId, 120116);
  assert.equal(deed.invitationOnly, true);
  assert.equal(deed.time, "10:00 A.M.");
  assert.equal(hearings[2].invitationOnly, false);
  assert.equal(JSON.stringify(hearings).includes("display_committees"), false);
  // Year rollover, ported from the scanner's tests.
  assert.equal(hearingDate("Jan. 7", 2026, 12), "2027-01-07");
  assert.equal(hearingDate("Oct. 1", 2026, 9), "2026-10-01");
  assert.equal(hearingDate("Feb. 30", 2026, 1), null);
  assert.equal(hearingDate("nonsense", 2026, 9), null);
  broken(() => parseHearingCalendar(page("hear").replace("<!-- /.flex-wrap -->", "")), /flex-wrap/);
  broken(() => parseHearingCalendar(page("hear").replace(/id="hdr-date">[^<]*</, 'id="hdr-date"><')), /release date/);
});

test("session calendar: the 2027 session starts January 6, 2027", () => {
  const [y] = parseSessionCalendar(page("calendar"));
  assert.equal(y.year, 2027);
  assert.equal(y.days[0], "2027-01-06");
  assert.equal(y.days.length, 62);
  assert.equal(y.days.at(-1), "2027-06-09");
  broken(() => parseSessionCalendar(page("calendar").replace("2027 Session Days:", "Days:")), /Session Days/);
  broken(() => parseSessionCalendar(page("calendar").replace("January 11,", "Janvier 11,")), /not a date/);
});

// --- floor transcript -------------------------------------------------------------------------

test("transcript 2025/6-4-26: the file name gives the date, not the header (which says MAY 4)", () => {
  const t = parseFloorTranscript(page("tr_6-4-26"), { url: TR_URL });
  assert.deepEqual([t.session, t.date, t.fileName, t.headerDate], [2025, "2026-06-04", "6-4-26", "THURSDAY, MAY 4, 2026"]);
  assert.deepEqual(t.anchors.map((a) => [a.anchor, a.printNo]), [["11559", "A11559"], ["11560", "A11560"], ["11561", "A11561"], ["11560", "A11560"]]);
  assert.equal(t.anchors[1].line, "THE CLERK:  Assembly No. A11560, Rules Report");
  broken(() => parseFloorTranscript(page("tr_6-4-26").replace(/<a name="\d+"><\/a>/g, ""), { url: TR_URL }), /no bill anchors/);
  broken(() => parseFloorTranscript(page("tr_6-4-26"), { url: "https://www2.assembly.state.ny.us/write/upload/transcripts/latest.html" }), /M-D-YY/);
});

// --- shared rules -----------------------------------------------------------------------------

test("parseAllOrNothing: one bad page means no results at all, so nothing is written", () => {
  const writes = [];
  const pages = [
    { url: "https://nyassembly.gov/mem/", html: page("mem") },
    { url: "https://nyassembly.gov/mem/?broken", html: page("mem").replace(/<section class="mem-item" id="078">[\s\S]*?<\/section>/, "") },
  ];
  assert.throws(() => {
    const all = parseAllOrNothing(pages, (h) => parseMemberList(h));
    writes.push(...all);
  }, (e) => e instanceof ContractError && e.url === "https://nyassembly.gov/mem/?broken");
  assert.equal(writes.length, 0);
});

test("recordHash ignores whitespace and key order, and sees a real change", () => {
  const a = recordHash({ name: "Alex  Bores ", district: 73 });
  assert.equal(a, recordHash({ district: 73, name: "Alex Bores" }));
  assert.notEqual(a, recordHash({ district: 74, name: "Alex Bores" }));
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("fixtures carry no real email addresses or phone numbers", () => {
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".html"))) {
    const h = readFileSync(join(dir, f), "utf8");
    assert.equal(scrubFixture(h), h, `${f} changes when scrubbed: run node scripts/assembly/scrub.js on it`);
  }
});
