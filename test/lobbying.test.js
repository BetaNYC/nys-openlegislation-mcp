// get_bill_lobbying and scripts/fetch-lobbying.js (#101). Hermetic: the CSV fixtures in
// test/fixtures/lobbying are rows trimmed from COELIG's se5j-cmbb answers to the script's own
// query (downloaded 2026-12-13), and the network test answers fetch from them through a preload.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extractPrintNumbers, sessionFromReportingYear, bienniumLabel, csvReader, sessionQuery, sessionsThrough } from "../scripts/lib/lobbying.js";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const skip = Database ? false : "better-sqlite3 unavailable — the corpus scripts need it";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = join(ROOT, "test", "fixtures", "lobbying");
const tmp = mkdtempSync(join(tmpdir(), "nys-lobbying-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const CORPUS = join(tmp, "corpus.db");
process.env.NYS_CORPUS_DB = CORPUS; // db.ts binds its path at module load
delete process.env.NYS_LEGISLATION_API_KEY;

function run(args, env = {}, preload = null) {
  return spawnSync(process.execPath, [...(preload ? ["--import", pathToFileURL(preload).href] : []), join(ROOT, "scripts", "fetch-lobbying.js"), ...args], {
    env: { ...process.env, NYS_CORPUS_DB: CORPUS, ...env },
    encoding: "utf8",
  });
}
const rows = (db, sql, ...p) => {
  const d = new Database(db ?? CORPUS, { readonly: true });
  try { return d.prepare(sql).all(...p); } finally { d.close(); }
};
// The copy the tool tests read, built before dist/ is imported: tools.ts decides at import
// whether this server has a local copy (about_data's sources).
const firstLoad = Database ? run(["--sessions=2023,2025", `--from-dir=${FIXTURES}`]) : null;

const prints = (t) => extractPrintNumbers(t).map((p) => p.print_no);

// ─── Reading COELIG's focus text and periods ──────────────────────────────────

test("bill numbers are read out of COELIG's free-text focus field and normalized", () => {
  assert.deepEqual(prints("S4265"), ["S4265"]);
  assert.deepEqual(extractPrintNumbers("S568-B"), [{ print_no: "S568B", base_print_no: "S568", version: "B" }]);
  assert.deepEqual(prints("A03351-B"), ["A3351B"]); // leading zero dropped
  assert.deepEqual(prints("S5989/A8210"), ["S5989", "A8210"]);
  assert.deepEqual(prints("A678A/S3236A; A5882B/S5939B; S1619/A3285"), ["A678A", "S3236A", "A5882B", "S5939B", "S1619", "A3285"]);
  assert.deepEqual(prints("S854-A MRTA"), ["S854A"]);
  assert.deepEqual(prints("S10673- Enacts the Public Health Modernization Act"), ["S10673"]);
  assert.deepEqual(prints("Senate Bill S3060E"), ["S3060E"]);
  assert.deepEqual(prints("A.3376-A"), ["A3376A"]);
  assert.deepEqual(prints("S.3448"), ["S3448"]);
  assert.deepEqual(prints("Antitrust legislation (S6748B/A10323 of 2024)"), ["S6748B", "A10323"]);
  assert.deepEqual(prints("S4265, S4265"), ["S4265"], "a number named twice counts once");
  // Words, not numbers: nothing.
  for (const t of ["Environment and Utility Matters", "a 10 percent tax", "4th Year Military Year", "50A rights", "BOT ACT", "Article 15", "S0", ""]) {
    assert.deepEqual(prints(t), [], t);
  }
});

test("COELIG's two-year period is a session: \"2025 - 2026\" is 2025", () => {
  assert.equal(sessionFromReportingYear("2025 - 2026"), 2025);
  assert.equal(sessionFromReportingYear("2019 - 2020"), 2019);
  assert.equal(sessionFromReportingYear("2024 - 2025"), null, "an even start is not a session");
  assert.equal(sessionFromReportingYear("2025"), null);
  assert.equal(bienniumLabel(2023), "2023 - 2024");
  assert.deepEqual(sessionsThrough(new Date("2026-12-13T12:00:00Z")), [2019, 2021, 2023, 2025]);
  assert.deepEqual(sessionsThrough(new Date("2027-01-02T12:00:00Z")), [2019, 2021, 2023, 2025, 2027]);
});

test("the query asks data.ny.gov for one period's State Bill rows, grouped", () => {
  const q = sessionQuery(2025);
  assert.equal(q.get("$where"), "lobbying_focus_type='State Bill' AND reporting_year='2025 - 2026'");
  assert.equal(q.get("$group"), q.get("$select"));
  assert.match(q.get("$select"), /^form_submission_id,reporting_year,.*,focus_identifying_number,government_body,party_name$/);
});

test("the CSV reader handles quotes, doubled quotes, commas and line breaks inside fields, and CRLF", () => {
  const got = [];
  const r = csvReader((row) => got.push(row));
  const text = '"a","b,c","say ""hi"""\r\n"line\nbreak",,x\r\n';
  for (const ch of text) r.push(ch); // one character at a time: chunk edges anywhere
  r.end();
  assert.deepEqual(got, [["a", "b,c", 'say "hi"'], ["line\nbreak", "", "x"]]);
  assert.throws(() => { const q = csvReader(() => {}); q.push('"open'); q.end(); }, /inside a quoted field/);
});

// ─── The download script ──────────────────────────────────────────────────────

test("fetch-lobbying loads saved CSVs: rows naming a bill, raw and normalized; a re-run adds nothing", { skip }, () => {
  assert.equal(firstLoad.status, 0, firstLoad.stdout + firstLoad.stderr);
  const r = run(["--sessions=2023,2025", `--from-dir=${FIXTURES}`]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const sessions = rows(null, "SELECT session_year, rows_total, rows_naming_bills FROM lobbying_sessions ORDER BY session_year");
  assert.deepEqual(sessions.map((s) => s.session_year), [2023, 2025]);
  const s25 = sessions.find((s) => s.session_year === 2025);
  assert.equal(s25.rows_total, 11);
  assert.equal(s25.rows_naming_bills, 9, "the two rows in words are counted, not stored");
  assert.equal(rows(null, "SELECT COUNT(*) AS n FROM lobbying_filings")[0].n, 9 + 9);
  const b = rows(null, "SELECT r.print_no, f.focus_text, f.reporting_year FROM lobbying_bill_refs r JOIN lobbying_filings f ON f.id = r.filing_id WHERE r.session_year = 2025 AND r.base_print_no = 'S568'");
  assert.deepEqual(b, [{ print_no: "S568B", focus_text: "S568-B", reporting_year: "2025 - 2026" }]);
  const multi = rows(null, "SELECT base_print_no FROM lobbying_bill_refs WHERE session_year = 2023 AND base_print_no IN ('S5989', 'A8210') GROUP BY base_print_no");
  assert.equal(multi.length, 2, "S5989/A8210 counts for both bills");
  assert.match(rows(null, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'")[0].value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
});

test("fetch-lobbying refuses a file with the wrong period or columns, and keeps the old date", { skip }, () => {
  const db = join(tmp, "bad.db");
  const dir = mkdtempSync(join(tmp, "bad-"));
  writeFileSync(join(dir, "se5j-cmbb-2021.csv"), readFileSync(join(FIXTURES, "se5j-cmbb-2025.csv"), "utf8"));
  const r = run(["--sessions=2021", `--from-dir=${dir}`], { NYS_CORPUS_DB: db });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Biennial Period is "2025 - 2026", not "2021 - 2022"/);
  assert.deepEqual(rows(db, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'"), []);
  writeFileSync(join(dir, "se5j-cmbb-2021.csv"), '"form_submission_id","something_else"\n"1","x"\n');
  assert.match(run(["--sessions=2021", `--from-dir=${dir}`], { NYS_CORPUS_DB: db }).stderr, /unexpected columns/);
  assert.equal(run(["--sessions=2020", `--from-dir=${dir}`], { NYS_CORPUS_DB: db }).status, 2, "an even session is refused");
  // A period with no filings yet: an empty answer is loaded as no rows, and said.
  writeFileSync(join(dir, "se5j-cmbb-2027.csv"), "");
  const empty = run(["--sessions=2027", `--from-dir=${dir}`], { NYS_CORPUS_DB: db });
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stderr, /sent no rows, not even a header/);
  assert.deepEqual(rows(db, "SELECT rows_total FROM lobbying_sessions WHERE session_year = 2027"), [{ rows_total: 0 }]);
});

// The network path: data.ny.gov answered from the fixtures. Every request is logged.
const LOG = join(tmp, "requests.log");
// failFirst: how many downloads get csvStatus before the rest are answered.
const preload = (csvStatus, failFirst = Infinity) => {
  const p = join(tmp, `stub-${csvStatus}-${failFirst}.mjs`);
  writeFileSync(p, `
import { readFileSync, appendFileSync } from "node:fs";
let downloads = 0;
globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  appendFileSync(${JSON.stringify(LOG)}, JSON.stringify({ url: String(url), ua: init?.headers?.["User-Agent"] }) + "\\n");
  if (u.pathname === "/api/views/se5j-cmbb.json") return new Response(JSON.stringify({ id: "se5j-cmbb", rowsUpdatedAt: 1792524377 }), { status: 200 });
  if (u.pathname === "/resource/se5j-cmbb.csv") {
    if (${csvStatus} !== 200 && ++downloads <= ${failFirst}) return new Response("busy", { status: ${csvStatus}, statusText: "Bad Request" });
    const session = u.searchParams.get("$where").match(/'(\\d{4}) - /)[1];
    return new Response(readFileSync(${JSON.stringify(FIXTURES)} + "/se5j-cmbb-" + session + ".csv"), { status: 200 });
  }
  throw new Error("unexpected request " + url);
};
`);
  return p;
};
const logged = () => readFileSync(LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("over the network: one metadata request, one grouped query per period, honest User-Agent; unchanged data is not downloaded again", { skip }, () => {
  const db = join(tmp, "net.db");
  writeFileSync(LOG, "");
  const r = run(["--sessions=2023,2025", "--delay-ms=0"], { NYS_CORPUS_DB: db }, preload(200));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const reqs = logged();
  assert.equal(reqs.length, 3);
  assert.equal(reqs[0].url, "https://data.ny.gov/api/views/se5j-cmbb.json");
  assert.match(reqs[1].url, /^https:\/\/data\.ny\.gov\/resource\/se5j-cmbb\.csv\?/);
  assert.equal(new URL(reqs[1].url).searchParams.get("$where"), "lobbying_focus_type='State Bill' AND reporting_year='2023 - 2024'");
  for (const q of reqs) assert.match(q.ua, /^BetaNYC-nys-openlegislation-mcp\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\/BetaNYC\/nys-openlegislation-mcp\)$/);
  assert.deepEqual(rows(db, "SELECT value FROM sync_state WHERE key = 'lobbying_source_updated_at'"), [{ value: "2026-10-20T19:26:17.000Z" }]);
  const first = rows(db, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'")[0].value;

  writeFileSync(LOG, "");
  const again = run(["--sessions=2023,2025", "--delay-ms=0"], { NYS_CORPUS_DB: db }, preload(200));
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /has not changed since the last download/);
  assert.equal(logged().length, 1, "only the metadata");
  assert.ok(rows(db, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'")[0].value >= first);

  // --force downloads anyway; a period the copy lacks is downloaded even when unchanged.
  writeFileSync(LOG, "");
  assert.equal(run(["--sessions=2025", "--delay-ms=0", "--force"], { NYS_CORPUS_DB: db }, preload(200)).status, 0);
  assert.equal(logged().length, 2);

  // A new session starts: only its period is asked for, not the ones already here.
  const grown = join(tmp, "grown.db");
  assert.equal(run(["--sessions=2023", "--delay-ms=0"], { NYS_CORPUS_DB: grown }, preload(200)).status, 0);
  writeFileSync(LOG, "");
  const added = run(["--sessions=2023,2025", "--delay-ms=0"], { NYS_CORPUS_DB: grown }, preload(200));
  assert.equal(added.status, 0, added.stdout + added.stderr);
  assert.deepEqual(logged().slice(1).map((q) => new URL(q.url).searchParams.get("$where").match(/'(\d{4}) - /)[1]), ["2025"]);

  // One session brought up to date while another is from an older dataset: the copy's date stays.
  const w = new Database(grown);
  w.exec("UPDATE lobbying_sessions SET source_updated_at = '2026-01-01T00:00:00.000Z'; UPDATE sync_state SET value = 'before' WHERE key = 'fetched_at_lobbying'");
  w.close();
  const date = () => rows(grown, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'")[0].value;
  assert.equal(run(["--sessions=2025", "--delay-ms=0"], { NYS_CORPUS_DB: grown }, preload(200)).status, 0);
  assert.equal(date(), "before");
  assert.equal(run(["--sessions=2025", `--from-dir=${FIXTURES}`], { NYS_CORPUS_DB: grown }).status, 0);
  assert.equal(date(), "before", "saved files carry no dataset version");
  assert.equal(run(["--sessions=2023,2025", "--delay-ms=0"], { NYS_CORPUS_DB: grown }, preload(200)).status, 0);
  assert.notEqual(date(), "before");
});

test("over the network: a 500 is asked again, and one that stays fails the run", { skip }, () => {
  const db = join(tmp, "retry.db");
  writeFileSync(LOG, "");
  const r = run(["--sessions=2025", "--delay-ms=0"], { NYS_CORPUS_DB: db }, preload(500, 1));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(logged().length, 3);
  const stays = run(["--sessions=2025", "--delay-ms=0"], { NYS_CORPUS_DB: join(tmp, "down.db") }, preload(500));
  assert.equal(stays.status, 1);
  assert.match(stays.stderr, /HTTP 500/);
});

test("over the network: a failed download exits non-zero and leaves the download date alone", { skip }, () => {
  const db = join(tmp, "fail.db");
  writeFileSync(LOG, "");
  const r = run(["--sessions=2025", "--delay-ms=0"], { NYS_CORPUS_DB: db }, preload(400));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /HTTP 400/);
  assert.match(r.stderr, /fetched_at_lobbying was not changed/);
  assert.deepEqual(rows(db, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'"), []);
  assert.equal(logged().length, 2, "a 400 is not retried");
});

// ─── The tool ─────────────────────────────────────────────────────────────────

const { callTool } = await import("../dist/handlers.js");
const { normalizeBillNo } = await import("../dist/lobbying.js");
const text = (r) => r.content.map((c) => c.text).join("\n\n---\n");
const body = (r) => JSON.parse(r.content[0].text);

test("print numbers are read as COELIG filings write them", () => {
  assert.deepEqual(normalizeBillNo("S568-B"), { base: "S568", version: "B" });
  assert.deepEqual(normalizeBillNo("s 568b"), { base: "S568", version: "B" });
  assert.deepEqual(normalizeBillNo("A03351"), { base: "A3351", version: "" });
  assert.equal(normalizeBillNo("J123"), null);
  assert.equal(normalizeBillNo("S0"), null);
});

test("get_bill_lobbying S4265: the lobbyist, client and people lobbied, citing COELIG and se5j-cmbb, modified by BetaNYC", { skip }, async () => {
  const r = await callTool(null, "get_bill_lobbying", { print_no: "S4265", session_year: 2025 });
  assert.notEqual(r.isError, true, text(r));
  const b = body(r);
  assert.equal(b.filings_total, 2);
  const parkside = b.items.find((i) => i.form_submission_id === "669005");
  assert.equal(parkside.principal_lobbyist, "THE PARKSIDE GROUP LLC");
  assert.equal(parkside.contractual_client, "SUPERGOOP, LLC");
  assert.deepEqual(parkside.people_lobbied.map((p) => p.party).sort(), ["Assembly member Deborah J. Glick", "Secretary to the Speaker", "Senator Lea Webb"]);
  assert.equal(parkside.contract_period, "2024-05-01 to 2025-04-30");
  assert.equal(parkside.biennial_period, "2025 - 2026");
  assert.equal(parkside.record_url, "https://data.ny.gov/resource/se5j-cmbb.json?form_submission_id=669005");
  const ej = b.items.find((i) => i.form_submission_id === "827300");
  assert.equal(ej.bill_numbers_read, "S4265B", "a version of S4265 is found, and says which");
  assert.equal(b.items[0].form_submission_id, "827300", "newest form submission first");
  const t = text(r);
  assert.match(t, /Official record: Lobbyist Statement of Registration: Beginning 2019 \(data\.ny\.gov se5j-cmbb\) \(New York State Commission on Ethics and Lobbying in Government\), https:\/\/data\.ny\.gov\/d\/se5j-cmbb/);
  assert.match(t, /BetaNYC modified this data: .*normalized them \(S568-B is read as S568B/);
  assert.match(t, /describe what they lobby on in words/);
  assert.match(t, /t9kf-dqbc/);
  assert.match(t, /Showing filings 1–2 of 2/);
});

test("January 2027: get_bill_lobbying with no session_year and no 2027 filings points to the 2025 bill", { skip }, async () => {
  const db = new Database(CORPUS);
  db.exec("CREATE TABLE IF NOT EXISTS bills (session_year INTEGER, print_no TEXT, base_print_no TEXT, title TEXT, raw_json TEXT, PRIMARY KEY (session_year, print_no)); INSERT INTO bills VALUES (2025, 'S4265', 'S4265', 'Old', '{}')");
  db.close();
  mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-02T12:00:00-05:00") });
  try {
    assert.match(text(await callTool(null, "get_bill_lobbying", { print_no: "S4265" })), /asked the current session, 2027\..*session_year 2025\./);
    assert.doesNotMatch(text(await callTool(null, "get_bill_lobbying", { print_no: "S4265", session_year: 2025 })), /asked the current session/);
  } finally {
    mock.timers.reset();
    const d = new Database(CORPUS); d.exec("DROP TABLE bills"); d.close();
  }
});

test("get_bill_lobbying S568-B: read as S568, and the filing's version is given", { skip }, async () => {
  const b = body(await callTool(null, "get_bill_lobbying", { print_no: "S568-B", session_year: 2026 }));
  assert.equal(b.read_as, "S568");
  assert.equal(b.session_year, 2025, "an even year is its session");
  assert.equal(b.items[0].focus_as_filed, "S568-B");
  assert.equal(b.items[0].bill_numbers_read, "S568B");
});

test("an empty answer says no filing named this bill number, never that no one lobbied", { skip }, async () => {
  const r = await callTool(null, "get_bill_lobbying", { print_no: "S99999", session_year: 2025 });
  assert.notEqual(r.isError, true);
  assert.equal(body(r).result, "no_filing_named_this_bill_number");
  const t = text(r);
  assert.match(t, /No lobbyist registration in COELIG's 2025 - 2026 filings named the bill number S99999/);
  assert.match(t, /This does not mean no one lobbied on this bill\./);
  assert.doesNotMatch(t.replace("This does not mean no one lobbied on this bill.", ""), /no one lobbied/i);
  assert.match(t, /2 of the 11 State Bill entries/);
  assert.match(t, /se5j-cmbb/);
});

test("a session the copy lacks, a session before 2019, a bad number, and paging", { skip }, async () => {
  assert.match(text(await callTool(null, "get_bill_lobbying", { print_no: "S1", session_year: 2021 })), /no lobbying registrations for session 2021 \(it has sessions 2023, 2025\)/);
  assert.match(text(await callTool(null, "get_bill_lobbying", { print_no: "S1", session_year: 2017 })), /starts with the 2019 - 2020 period/);
  const bad = await callTool(null, "get_bill_lobbying", { print_no: "Environment" });
  assert.equal(bad.isError, true);
  assert.match(text(bad), /takes a Senate or Assembly bill print number/);
  const p = await callTool(null, "get_bill_lobbying", { print_no: "S4265", session_year: 2025, limit: 1, offset: 1 });
  assert.equal(body(p).items[0].form_submission_id, "669005");
  assert.match(text(p), /Showing filings 2–2 of 2/);
  assert.match(text(await callTool(null, "get_bill_lobbying", { print_no: "S4265", session_year: 2025, limit: 500 })), /limit lowered to 50/);
  assert.equal((await callTool(null, "get_bill_lobbying", { print_no: "S4265", chamber: "senate" })).isError, true);
});

test("about_data's lobbying source gives the download date", { skip }, async () => {
  const r = await callTool(null, "about_data", { topic: "lobbying" });
  const s = r.structuredContent.sources.find((x) => x.topic === "lobbying");
  const stored = rows(null, "SELECT value FROM sync_state WHERE key = 'fetched_at_lobbying'")[0].value;
  assert.equal(s.as_of, stored);
  assert.equal(s.publisher, "New York State Commission on Ethics and Lobbying in Government");
  assert.equal(s.figures_official, false);
});

test("without a local copy, get_bill_lobbying says so and how to build one (no live lookup)", () => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { callTool } = await import(${JSON.stringify(pathToFileURL(join(ROOT, "dist", "handlers.js")).href)});
    const r = await callTool("placeholder-key", "get_bill_lobbying", { print_no: "S4265" });
    console.log(JSON.stringify(r));
  `], { env: { ...process.env, NYS_CORPUS_DB: join(tmp, "no-such.db"), NYS_LEGISLATION_API_KEY: "placeholder-key" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.isError, true);
  assert.match(out.content[0].text, /answers only from a local copy of COELIG's lobbyist registrations.*npm run fetch-lobbying/);
});
