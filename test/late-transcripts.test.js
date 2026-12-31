// Assembly floor transcripts that post late (#203): the weekly look back that finds their links, the
// audit of days with a recording and no official transcript, and a late official transcript beside the
// machine transcript of the same day. Offline: saved pages, served to the real fetcher.

import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = mkdtempSync(join(tmpdir(), "nys-late-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "server.db");
process.env.NYS_CORPUS_DB = CORPUS; // the server's copy, for the last test
const Database = await import("better-sqlite3").then((m) => m.default, () => null);
const skip = Database ? false : "better-sqlite3 unavailable";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const page = (f) => readFileSync(join(ROOT, "test", "fixtures", "nyassembly", f), "latin1");
const { ensureAssemblyTables, markPageTried, selectLateTranscriptBills } = await import("../scripts/lib/assembly-store.js");
const { readBillPages } = await import("../scripts/lib/assembly-bills.js");
const { createAssemblyFetcher } = await import("../scripts/assembly/fetch.js");
const { parseFloorTranscript } = await import("../scripts/assembly/parse/index.js");
const { ensureAssemblyTranscriptTables, storeAssemblyTranscriptFile } = await import("../scripts/assembly/store-transcripts.js");
const { fetchAssemblyTranscripts } = await import("../scripts/fetch-assembly-transcripts.js");
const { auditLateTranscripts } = await import("../scripts/audit-late-transcripts.js");
const { importDirectory } = await import("../scripts/lib/machine-transcripts.js");

beforeEach(() => mock.method(globalThis, "fetch", async (u) => { throw new Error(`no network in tests: ${u}`); }));
afterEach(() => mock.restoreAll());

const FILE = (name, session = 2025) => `https://www2.assembly.state.ny.us/write/upload/transcripts/${session}/${name}.html`;
const DAY = 86_400_000;

function res(status, body = "", headers = {}) {
  const h = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: (k) => h.get(k.toLowerCase()) ?? null }, arrayBuffer: async () => new TextEncoder().encode(body).buffer };
}

/** The real fetcher (its pace, lock and stop rules) on a fake site and clock. */
function site(now, answer) {
  let t = Date.parse(now);
  const calls = [];
  const fetcher = createAssemblyFetcher({
    fetchImpl: async (url) => {
      if (String(url).endsWith("/robots.txt")) return res(200, "User-agent: GPTBot\nDisallow: /\n");
      calls.push({ url: String(url), at: t });
      return answer(String(url));
    },
    sleep: async (ms) => { t += ms; }, now: () => t, lockDir: mkdtempSync(join(tmp, "lock-")), retryDelayMs: 0,
  });
  return { fetcher, calls };
}

/** A corpus whose bills had floor votes: [print number, vote date, when its page was last read]. */
function corpus(name, votes) {
  const db = new Database(join(tmp, name));
  db.exec("CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT, last_updated TEXT, PRIMARY KEY (session_year, print_no))");
  ensureAssemblyTables(db);
  ensureAssemblyTranscriptTables(db);
  votes.forEach(([printNo, date, readAt], seq) => {
    const bill = { basePrintNo: printNo, session: 2025, billType: { chamber: printNo[0] === "A" ? "ASSEMBLY" : "SENATE" } };
    db.prepare("INSERT OR IGNORE INTO bills VALUES (2025, ?, ?, '')").run(printNo, JSON.stringify(bill));
    db.prepare("INSERT OR IGNORE INTO assembly_bill_reads (session_year, print_no, read_at, source_url) VALUES (2025, ?, ?, 'x')").run(printNo, readAt);
    db.prepare("INSERT INTO assembly_votes (session_year, print_no, kind, seq, vote_date, read_at, source_url, record_hash) VALUES (2025, ?, 'floor', ?, ?, ?, 'x', 'x')").run(printNo, seq, date, readAt);
  });
  return db;
}
const picked = (db, now, o = {}) => selectLateTranscriptBills(db, { now: new Date(now), ...o }).map((b) => b.printNo);

test("the look back: one page for each floor day with no transcript link, once a week, as far back as files post", { skip }, () => {
  const db = corpus("pick.db", [
    ["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-01", "2026-06-03T08:00:00.000Z"], // one day, two bills
    ["A3", "2026-06-02", "2026-06-03T08:00:00.000Z"], ["A3", "2026-06-03", "2026-06-03T08:00:00.000Z"], // one bill, two days
    ["A4", "2025-11-10", "2025-11-11T08:00:00.000Z"], // too long ago
    ["A5", "2026-05-20", "2026-05-21T08:00:00.000Z"], // its transcript is known
  ]);
  db.prepare("INSERT INTO assembly_transcripts (session, file_name, date, html_url) VALUES (2025, '5-20-26', '2026-05-20', ?)").run(FILE("5-20-26"));
  assert.deepEqual(picked(db, "2026-06-07T08:41:00Z"), [], "every page was read this week: it would have shown the link");
  assert.deepEqual(picked(db, "2026-06-14T08:41:00Z"), ["A1", "A3"]);
  assert.deepEqual(picked(db, "2026-11-20T08:41:00Z"), ["A1", "A3"], "173 days later still looked for");
  assert.deepEqual(picked(db, "2027-01-03T08:41:00Z"), [], "then left to the audit");
  assert.deepEqual(picked(db, "2027-01-03T08:41:00Z", { lookBackDays: 420 }), ["A4", "A1", "A3"]);
  // The day's other bill has its turn the week after.
  db.prepare("UPDATE assembly_bill_reads SET read_at = '2026-06-14T08:42:00.000Z' WHERE print_no IN ('A1', 'A3')").run();
  assert.deepEqual(picked(db, "2026-06-14T11:17:00Z"), [], "a second weekly run that day asks nothing");
  assert.deepEqual(picked(db, "2026-06-21T08:41:00Z"), ["A2", "A3"]);
  db.close();
});

test("a transcript posted after the bill's page was read is found and read; a linked file that failed is tried again", { skip }, async () => {
  const db = corpus("flow.db", [["A11560", "2026-06-03", "2026-06-05T08:00:00.000Z"], ["A11560", "2026-06-04", "2026-06-05T08:00:00.000Z"]]);
  const now = "2026-09-13T08:41:00Z"; // the June 4 file posted September 4
  let june3 = res(404, "not found");
  const answer = (url) => url.includes("bn=A11560") ? res(200, page("bill_A11560_vt.html"), { "content-type": "text/html" })
    : url === FILE("6-4-26") ? res(200, page("tr_6-4-26.html"), { ETag: '"a"' }) : url === FILE("6-3-26") ? june3 : res(500);
  const one = site(now, answer);
  const read = await readBillPages({ db, fetcher: one.fetcher, bills: selectLateTranscriptBills(db, { now: new Date(now) }) });
  assert.equal(read.written, 1);
  const files = await fetchAssemblyTranscripts({ db, fetcher: one.fetcher, keepText: false, now: () => new Date(now) });
  assert.deepEqual([files.read, files.failed], [1, 1]);
  assert.equal(one.calls.length, 3, "one bill page and the two files it links");
  one.calls.slice(1).forEach((c, i) => assert.ok(c.at - one.calls[i].at >= 4000, "the fetcher's own pace"));
  assert.deepEqual(picked(db, "2026-09-20T08:41:00Z"), [], "both days have a link now");
  june3 = res(200, page("tr_6-4-26.html"), { ETag: '"b"' });
  const two = site("2026-09-14T08:41:00Z", answer);
  const again = await fetchAssemblyTranscripts({ db, fetcher: two.fetcher, keepText: false, revalidateDays: 0, now: () => new Date("2026-09-14T08:41:00Z") });
  assert.deepEqual([again.read, two.calls.map((c) => c.url)], [1, [FILE("6-3-26")]]);
  db.close();
});

test("a page that fails is not asked for again that week, and the day's other bill is next", { skip }, async () => {
  const db = corpus("fail.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-01", "2026-06-03T08:00:00.000Z"]]);
  const run = async (now, answer = () => res(404, "gone")) => {
    const s = site(now, answer);
    await readBillPages({ db, fetcher: s.fetcher, now: () => Date.parse(now), bills: selectLateTranscriptBills(db, { now: new Date(now) }) });
    return s.calls.map((c) => /bn=(\w+)/.exec(c.url)[1]);
  };
  assert.deepEqual(await run("2026-06-14T08:41:00Z"), ["A00001"]);
  assert.deepEqual(await run("2026-06-15T11:17:00Z"), [], "the next day's run asks nothing");
  assert.deepEqual(await run("2026-06-20T11:17:00Z"), [], "nor the sixth day's");
  assert.deepEqual(await run("2026-06-21T08:41:00Z", () => res(200, "<html>not a bill page</html>")), ["A00002"], "another bill of the day");
  assert.deepEqual(await run("2026-06-22T11:17:00Z"), []);
  assert.deepEqual(await run("2026-06-28T08:41:00Z"), ["A00001"], "then the first again");
  assert.equal(db.prepare("SELECT read_at FROM assembly_bill_reads WHERE print_no = 'A1'").get().read_at, "2026-06-02T08:00:00.000Z", "a failure is never told as a read");
  db.close();
});

test("a corpus from before the last-tried column gains it, and no row changes", { skip }, () => {
  const db = corpus("older.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"]]);
  db.exec("ALTER TABLE assembly_bill_reads DROP COLUMN tried_at");
  assert.deepEqual(picked(db, "2026-06-14T08:41:00Z"), ["A1"], "readable as it is");
  ensureAssemblyTables(db);
  ensureAssemblyTables(db);
  assert.deepEqual(db.prepare("SELECT print_no, tried_at FROM assembly_bill_reads").all(), [{ print_no: "A1", tried_at: null }]);
  db.close();
});

test("a bill record that cannot be read is passed over, and another bill stands for its day", { skip }, () => {
  const db = corpus("broken.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-01", "2026-06-03T08:00:00.000Z"], ["A3", "2026-06-02", "2026-06-03T08:00:00.000Z"]]);
  for (const broken of ["{broken", "null", ""]) {
    db.prepare("UPDATE bills SET raw_json = ? WHERE print_no IN ('A1', 'A3')").run(broken);
    assert.deepEqual(picked(db, "2026-06-14T08:41:00Z"), ["A2"], JSON.stringify(broken));
  }
  db.close();
});

test("a stop by the site ends the look back at once", { skip }, async () => {
  const db = corpus("stop.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-02", "2026-06-02T08:00:00.000Z"]]);
  const s = site("2026-06-14T08:41:00Z", () => res(403, "no"));
  const r = await readBillPages({ db, fetcher: s.fetcher, bills: selectLateTranscriptBills(db, { now: new Date("2026-06-14T08:41:00Z") }) });
  assert.equal(r.stopped.status, 403);
  assert.equal(s.calls.length, 1);
  assert.deepEqual(db.prepare("SELECT tried_at FROM assembly_bill_reads").all(), [{ tried_at: null }, { tried_at: null }], "a refusal changes nothing");
  assert.deepEqual(picked(db, "2026-06-15T11:17:00Z"), ["A1", "A2"], "so the next build is the retry");
  db.close();
});

test("the command and the weekly build step", { skip }, () => {
  corpus("cli.db", [["A1", new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10), new Date(Date.now() - 29 * DAY).toISOString()]]).close();
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, "scripts", "fetch-assembly-bills.js"), ...args, "--dry-run"], {
    env: { ...process.env, NYS_CORPUS_DB: join(tmp, "cli.db"), NYS_ASSEMBLY_LOCK_DIR: join(tmp, "cli-lock") }, encoding: "utf8",
  });
  const listed = (r) => r.stdout.split("\n").filter((l) => /^[AS]\d+-\d{4}$/.test(l));
  assert.deepEqual(listed(run("--late-transcripts")), ["A1-2025"]);
  assert.deepEqual(listed(run("--late-transcripts", "--look-back-days=20")), []);
  assert.equal(run("--late-transcripts", "--backfill", "--session=2025").status, 1);
  assert.equal(run("--look-back-days=20").status, 1);
  for (const other of ["--skip-days=3", "--since=2026-01-01T00:00:00Z", "--session=2025"]) assert.equal(run("--late-transcripts", other).status, 1, `${other} would be ignored`);
  assert.doesNotMatch(run("--late-transcripts").stdout, /skip_days/);
  const wf = readFileSync(join(ROOT, ".github", "workflows", "corpus-build.yml"), "utf8");
  assert.match(wf, /late\(\) \{ case "\$MODE" in weekly \| monthly\) step --late-transcripts --max-minutes=5 ;; esac; \}/, "weekly and monthly builds only");
  assert.match(wf, /if step --max-minutes=30 [^\n]+ && late && \[ "\$MODE" != "session" \]; then/, "after a stop nothing more is asked");
});

test("a late official transcript goes beside the machine transcript, which keeps its source; the audit then drops the day", { skip }, async () => {
  const db = new Database(CORPUS);
  db.exec(`CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no));
    CREATE TABLE floor_transcripts (date_time TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE hearing_transcripts (filename TEXT PRIMARY KEY, year INTEGER, has_text INTEGER DEFAULT 0, raw_json TEXT);
    CREATE TABLE calendars (year INTEGER, calendar_no INTEGER, cal_date TEXT, raw_json TEXT, PRIMARY KEY (year, calendar_no));`);
  importDirectory(db, join(ROOT, "test", "fixtures", "machine-transcripts"), { now: new Date("2026-12-20T08:00:00Z") });
  const machine = () => ["video_sittings", "video_recordings", "machine_transcripts", "machine_transcript_segments"].map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all());
  const before = machine();
  const missing = () => auditLateTranscripts(db).sessions.map((s) => [s.session, s.sittings, s.missing.map((m) => `${m.date} ${m.chamber} ${m.recordings}: ${m.note}`)]);
  const senate = "2027-01-06 senate yt:fixtureSen1: not in the Senate's list";
  assert.deepEqual(missing(), [[2027, 2, ["2027-01-06 assembly granicus:970001: no link, and no usable floor vote in this copy; the look back cannot find it", senate]]]);
  assert.equal(auditLateTranscripts(db).hearings, 2);

  // The official file for the same day arrives.
  const url = FILE("1-6-27", 2027);
  const html = page("tr_6-4-26.html");
  ensureAssemblyTranscriptTables(db);
  db.prepare("INSERT INTO assembly_transcripts (session, file_name, date, html_url, last_error) VALUES (2027, '1-6-27', '2027-01-06', ?, '404 from the site')").run(url);
  assert.deepEqual(missing()[0][2], ["2027-01-06 assembly granicus:970001: linked, not read yet; every build tries it again (404 from the site)", senate]);
  storeAssemblyTranscriptFile(db, { url, parsed: parseFloorTranscript(html, { url }), html, etag: null, lastModified: null, fetchedAt: "2027-02-20T08:41:00.000Z", keepText: true });
  assert.deepEqual(missing(), [[2027, 2, [senate]]]);
  assert.deepEqual(machine(), before, "no machine row changed");
  db.close();

  const { callTool } = await import("../dist/handlers.js");
  const answer = async (name, args) => JSON.parse((await callTool(null, name, args)).content[0].text.split("\n\n---\n")[0]);
  const day = await answer("find_video_by_date", { date: "2027-01-06", chamber: "assembly" });
  assert.match(JSON.stringify(day.events), /1-6-27\.html/, "the official transcript is in the day's record");
  assert.deepEqual(day.machine_transcripts.map((m) => [m.recording.source_id, m.label, Boolean(m.made.engine && m.made.made_at)]), [["granicus:970001", "machine transcript", true]]);
  const official = await answer("get_floor_transcript", { date_time: "2027-01-06", chamber: "assembly" });
  assert.doesNotMatch(JSON.stringify(official), /machine transcript/i, "the official answer never mixes the two");

  // The audit is read-only and asks nothing of any site.
  const hash = () => createHash("sha256").update(readFileSync(CORPUS)).digest("hex");
  const was = [hash(), readdirSync(tmp).length];
  const r = spawnSync(process.execPath, ["--import", "data:text/javascript,globalThis.fetch=()=>{throw new Error('asked')}", join(ROOT, "scripts", "audit-late-transcripts.js")], { env: { ...process.env, NYS_CORPUS_DB: CORPUS }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Session 2027-2028: 2 floor sittings with a recording, 1 with no official transcript/);
  assert.deepEqual([hash(), readdirSync(tmp).length], was);
  assert.match(r.stdout, /0 the look back can find, 0 it cannot/);
  assert.doesNotMatch(r.stdout, /--look-back-days/, "no command when it would do nothing");
  assert.doesNotMatch(readFileSync(join(ROOT, "scripts", "audit-late-transcripts.js"), "utf8"), /^import .*(fetch|https?)/m);
});

test("the audit says which days the look back can find, and gives the command only when it would ask for a page", { skip }, () => {
  const db = corpus("audit.db", [["A1", "2026-02-10", "2026-03-01T08:00:00.000Z"], ["A2", "2026-11-10", "2026-11-11T08:00:00.000Z"]]);
  db.exec("CREATE TABLE assembly_clips (source_id TEXT, event_date TEXT, session_year INTEGER, chamber TEXT, kind TEXT)");
  for (const [id, date] of [["granicus:1", "2026-01-07"], ["granicus:2", "2026-02-10"], ["granicus:3", "2026-11-10"]]) db.prepare("INSERT INTO assembly_clips VALUES (?, ?, 2025, 'assembly', 'floor')").run(id, date);
  const audit = (now) => auditLateTranscripts(db, { now: new Date(now) });
  const notes = Object.fromEntries(audit("2027-02-20T12:00:00Z").sessions[0].missing.map((m) => [m.date, m.note]));
  assert.match(notes["2026-01-07"], /no usable floor vote in this copy; the look back cannot find it/);
  assert.match(notes["2026-02-10"], /the look back can find it/);
  assert.deepEqual(audit("2027-02-20T12:00:00Z").lookBack, { days: 375, pages: 2 });
  assert.equal(selectLateTranscriptBills(db, { now: new Date("2027-02-20T12:00:00Z"), lookBackDays: 375 }).length, 2, "the command does what it says");
  assert.equal(audit("2026-06-20T12:00:00Z").lookBack, null, "the weekly build still looks that far back");
  db.prepare("UPDATE assembly_bill_reads SET tried_at = '2027-02-18T08:00:00.000Z'").run();
  assert.equal(audit("2027-02-20T12:00:00Z").lookBack, null, "asked for this week already");
  db.close();
});

test("the look back counts whole New York days, also across a clock change", { skip }, () => {
  const db = corpus("days.db", [["A1", "2026-05-21", "2026-05-22T08:00:00.000Z"]]);
  db.exec("CREATE TABLE assembly_clips (source_id TEXT, event_date TEXT, session_year INTEGER, chamber TEXT, kind TEXT); INSERT INTO assembly_clips VALUES ('granicus:1', '2026-05-21', 2025, 'assembly', 'floor')");
  for (const now of ["2027-02-17T04:30:00Z", "2027-02-17T05:30:00Z", "2026-11-01T05:30:00Z"]) { // 11:30 p.m. and 12:30 a.m. in New York; the night clocks change
    const today = now === "2027-02-17T04:30:00Z" ? "2027-02-16" : now.slice(0, 10);
    const days = (Date.parse(today) - Date.parse("2026-05-21")) / DAY;
    assert.deepEqual([picked(db, now, { lookBackDays: days }), picked(db, now, { lookBackDays: days - 1 })], [["A1"], []], now);
  }
  assert.deepEqual(auditLateTranscripts(db, { now: new Date("2027-02-17T04:30:00Z") }).lookBack, { days: 271, pages: 1 });
  db.close();
});

test("a joint sitting's note speaks of both houses, and its Assembly side counts in the advice", { skip }, () => {
  const db = corpus("joint.db", [["A1", "2026-02-10", "2026-03-01T08:00:00.000Z"]]);
  db.exec("CREATE TABLE assembly_clips (source_id TEXT, event_date TEXT, session_year INTEGER, chamber TEXT, kind TEXT); INSERT INTO assembly_clips VALUES ('granicus:1', '2026-02-10', 2025, 'joint', 'floor'), ('granicus:2', '2026-01-07', 2025, 'joint', 'floor')");
  const a = auditLateTranscripts(db, { now: new Date("2027-02-20T12:00:00Z") });
  assert.deepEqual(a.sessions[0].missing.map((m) => [m.date, m.chamber, m.note]), [
    ["2026-01-07", "senate and assembly", "Senate: not in the Senate's list. Assembly: no link, and no usable floor vote in this copy; the look back cannot find it"],
    ["2026-02-10", "senate and assembly", "Senate: not in the Senate's list. Assembly: no link yet; the look back can find it"],
  ]);
  assert.deepEqual([a.canFind, a.cannotFind, a.lookBack], [1, 1, { days: 375, pages: 1 }]);
  db.close();
});

test("every floor day gets a look after its 180th day, under the real schedule", { skip }, () => {
  // One bill a day, its page read the next morning, from July to June; then every weekly or monthly build
  // there is: daily at 11:17 UTC from January 1 to February 15, Sundays and the 1st at 08:41.
  const first = Date.parse("2026-07-01T00:00:00Z");
  const dates = Array.from({ length: 350 }, (_, i) => new Date(first + i * DAY).toISOString().slice(0, 10));
  const db = corpus("edge.db", dates.map((d, i) => [`A${i + 1}`, d, new Date(first + (i + 1) * DAY + 31_260_000).toISOString()]));
  const last = new Map();
  const tried = db.prepare("UPDATE assembly_bill_reads SET tried_at = ? WHERE print_no = ?");
  for (let t = first; t < first + 600 * DAY; t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    const runs = [...(new Date(t).getUTCDay() === 0 || day.endsWith("-01") ? ["T08:41:00Z"] : []), ...(day >= "2027-01-01" && day <= "2027-02-15" ? ["T11:17:00Z"] : [])];
    for (const at of runs) for (const b of selectLateTranscriptBills(db, { now: new Date(day + at) })) {
      const date = dates[Number(b.printNo.slice(1)) - 1];
      if (date >= day) continue; // not voted yet
      tried.run(new Date(day + at).toISOString(), b.printNo);
      last.set(date, (Date.parse(day) - Date.parse(date)) / DAY);
    }
  }
  assert.deepEqual(dates.filter((d) => !(last.get(d) >= 180)), []);
  db.close();
});

test("the day asked for longest ago comes first, so slow failures never keep later days waiting for ever", { skip }, () => {
  const db = corpus("order.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"], ["A2", "2026-06-02", "2026-06-03T08:00:00.000Z"], ["A3", "2026-06-03", "2026-06-04T08:00:00.000Z"]]);
  db.prepare("UPDATE assembly_bill_reads SET tried_at = '2026-06-14T08:41:00.000Z' WHERE print_no = 'A1'").run();
  assert.deepEqual(picked(db, "2026-06-21T08:41:00Z"), ["A2", "A3", "A1"]);
  db.close();
});

test("the audit says what the selector would do: a broken record is not findable, and an older day counts even at the same number of pages", { skip }, () => {
  // A1 was on the floor on the recent day only, A2 on both: a wider look asks one page as well, A2's.
  const db = corpus("same.db", [["A2", "2026-02-10", "2026-12-01T08:00:00.000Z"], ["A1", "2026-12-01", "2026-12-02T08:00:00.000Z"], ["A2", "2026-12-01", "2026-12-01T08:00:00.000Z"], ["A3", "2026-01-07", "2026-01-08T08:00:00.000Z"]]);
  db.prepare("UPDATE bills SET raw_json = '{broken' WHERE print_no = 'A3'").run();
  db.exec("CREATE TABLE assembly_clips (source_id TEXT, event_date TEXT, session_year INTEGER, chamber TEXT, kind TEXT)");
  for (const [i, d] of ["2026-01-07", "2026-02-10", "2026-12-01"].entries()) db.prepare("INSERT INTO assembly_clips VALUES (?, ?, 2025, 'assembly', 'floor')").run(`granicus:${i}`, d);
  const a = auditLateTranscripts(db, { now: new Date("2027-02-20T12:00:00Z") });
  assert.deepEqual(a.sessions[0].missing.map((m) => /cannot/.test(m.note)), [true, false, false]);
  assert.deepEqual([a.canFind, a.cannotFind, a.lookBack], [2, 1, { days: 375, pages: 1 }]);
  db.close();
});

test("the last-tried time finds its row however the bill is written", { skip }, () => {
  const db = corpus("norm.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"]]);
  markPageTried(db, 2026, "a00001b", "2026-06-14T08:41:00.000Z");
  assert.equal(db.prepare("SELECT tried_at FROM assembly_bill_reads").get().tried_at, "2026-06-14T08:41:00.000Z");
  markPageTried(db, 2025, "A1", "2026-06-10T08:41:00.000Z");
  assert.equal(db.prepare("SELECT tried_at FROM assembly_bill_reads").get().tried_at, "2026-06-14T08:41:00.000Z", "an older page never moves it back");
  db.close();
});

test("each day has its own longest-waiting bill, so a bill that always fails never holds back another day", { skip }, () => {
  const db = corpus("own.db", [["B1", "2026-06-02", "2026-06-03T08:00:00.000Z"], ["B2", "2026-06-01", "2026-06-04T08:00:00.000Z"], ["B2", "2026-06-02", "2026-06-04T08:00:00.000Z"]]);
  assert.deepEqual(selectLateTranscriptBills(db, { now: new Date("2026-06-15T08:41:00Z") }).map((b) => [b.printNo, b.days]), [["B2", ["2026-06-01"]], ["B1", ["2026-06-02"]]]);
  db.prepare("DELETE FROM assembly_votes WHERE print_no = 'B1'").run();
  assert.deepEqual(selectLateTranscriptBills(db, { now: new Date("2026-06-15T08:41:00Z") }).map((b) => [b.printNo, b.days]), [["B2", ["2026-06-01", "2026-06-02"]]], "one page for a bill, however many days it stands for");
  db.close();
});

test("the audit gives no command that would change nothing, and a clock a little ahead hides no day", { skip }, () => {
  const clips = (db, ...days) => {
    db.exec("CREATE TABLE assembly_clips (source_id TEXT, event_date TEXT, session_year INTEGER, chamber TEXT, kind TEXT)");
    days.forEach((d, i) => db.prepare("INSERT INTO assembly_clips VALUES (?, ?, 2025, 'assembly', 'floor')").run(`granicus:${i}`, d));
  };
  const audit = (db) => auditLateTranscripts(db, { now: new Date("2027-02-20T12:00:00Z") });
  // Asked for this week, so the weekly look leaves it out: a 40-day look would ask no more.
  const near = corpus("near.db", [["A1", "2027-01-11", "2027-01-12T08:00:00.000Z"], ["A2", "2027-01-12", "2027-02-19T08:00:00.000Z"]]);
  clips(near, "2027-01-11", "2027-01-12");
  assert.equal(audit(near).lookBack, null);
  near.close();
  // The older day was asked for yesterday by A2's page; A1, on both days, is due for the recent one.
  const asked = corpus("asked.db", [["A1", "2026-02-10", "2027-01-12T08:00:00.000Z"], ["A1", "2027-01-11", "2027-01-12T08:00:00.000Z"], ["A2", "2026-02-10", "2027-02-19T08:00:00.000Z"]]);
  clips(asked, "2026-02-10", "2027-01-11");
  assert.deepEqual([audit(asked).lookBack, audit(asked).canFind], [null, 2]);
  asked.prepare("UPDATE assembly_bill_reads SET tried_at = '2027-02-20T12:04:00.000Z'").run();
  assert.deepEqual([audit(asked).canFind, audit(asked).cannotFind], [2, 0], "times 4 minutes ahead");
  asked.close();
});

test("the last-tried time is kept as UTC, whatever form it comes in, and never cleared", { skip }, () => {
  const db = corpus("utc.db", [["A1", "2026-06-01", "2026-06-02T08:00:00.000Z"]]);
  const after = (at) => { markPageTried(db, 2025, "A1", at); return db.prepare("SELECT tried_at FROM assembly_bill_reads").get().tried_at; };
  assert.equal(after(null), null);
  assert.equal(after("2026-06-14T01:00:00.000Z"), "2026-06-14T01:00:00.000Z");
  assert.equal(after("2026-06-13T23:00:00-04:00"), "2026-06-14T03:00:00.000Z", "two hours later, though its text sorts first");
  for (const bad of [null, undefined, "", "not a time"]) assert.equal(after(bad), "2026-06-14T03:00:00.000Z", String(bad));
  db.close();
});
