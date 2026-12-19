// Cross-check (#155): the server's floor blocks against the prototype's, field by field.
//
// Runs blocksFor and printsToFind from dist/floorBlocks.js (npm run build first) directly, not
// through the server, on floor transcripts read from a local corpus file (read only; no API
// call), for every bill in an expected file made by build-expected.mjs.
//
//   node eval/moments/compare-prototype.mjs <corpus.db> <expected.json> [options]
//     --bill-cache <dir>   the prototype's cache of API bill records (_bills_2025_S1169_viewdefault.json),
//                          for bills the corpus holds only as summaries
//     --adjudicated <file> differences checked against the transcript text (default:
//                          eval/moments/adjudicated.json)
//     --scan               also list blocks the server finds in the session's other transcripts
//     --json <file>        write every difference as JSON
//
// A bill agrees when its prints and every block match. Differences come in three kinds:
// - by rule: the server's documented changes (src/floorBlocks.ts header): a roll call with no
//   Nays, followed by the bill's outcome, is a result ("passed, Ayes 60"), where the prototype
//   gives none; a debated or voted block ends at its vote, before the prototype's end (the next
//   bill read), and its speakers are those who spoke before the vote;
// - adjudicated: the transcript was read at that page and who is right recorded, with the
//   words quoted (eval/moments/adjudicated.json);
// - open: neither. Exit code 1 when any difference is open.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { blocksFor, printsToFind } = await import(join(HERE, "..", "..", "dist", "floorBlocks.js"));
const { default: Database } = await import("better-sqlite3");

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const [dbPath, expectedPath] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && ["--bill-cache", "--adjudicated", "--json"].includes(args[i - 1])));
if (!dbPath || !expectedPath) {
  console.error("usage: node eval/moments/compare-prototype.mjs <corpus.db> <expected.json> [--bill-cache dir] [--adjudicated file] [--scan] [--json file]");
  process.exit(2);
}
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const expected = JSON.parse(readFileSync(expectedPath, "utf8"));
const adjPath = opt("--adjudicated") ?? join(HERE, "adjudicated.json");
const adjudicated = existsSync(adjPath) ? JSON.parse(readFileSync(adjPath, "utf8")).differences : [];
const billCache = opt("--bill-cache");
const SESSION = 2025;

const texts = new Map();
function transcriptText(dt) {
  if (!texts.has(dt)) {
    const r = db.prepare("SELECT raw_json FROM floor_transcripts WHERE substr(date_time, 1, 16) = ? AND has_text = 1").get(dt.slice(0, 16));
    texts.set(dt, r ? JSON.parse(r.raw_json).text : null);
  }
  return texts.get(dt);
}

function billRecord(printNo) {
  const base = printNo.replace(/(?<=\d)[A-Z]$/, "");
  const r = db.prepare("SELECT raw_json FROM bills WHERE session_year = ? AND print_no = ? AND detail_level = 'full'").get(SESSION, base);
  if (r) return { from: "corpus", bill: JSON.parse(r.raw_json) };
  const f = billCache && join(billCache, `_bills_${SESSION}_${base}_viewdefault.json`);
  if (f && existsSync(f)) return { from: "bill cache", bill: JSON.parse(readFileSync(f, "utf8")).result };
  return null;
}

const plainResult = (r) => (r ?? null) && r.replace(/^(passed|lost|fails), /, "");
const start = (pages) => pages.split("-")[0];

const pl = (x) => x.split(":").map(Number);
const before = (a, b) => pl(a)[0] < pl(b)[0] || (pl(a)[0] === pl(b)[0] && pl(a)[1] < pl(b)[1]);

function compareBlock(exp, got) {
  const out = [];
  for (const f of ["calendar_no", "print_no", "status"]) {
    if (exp[f] !== got[f]) out.push({ field: f, prototype: exp[f], ts: got[f] });
  }
  // The server ends a debated or voted block at its vote; the prototype at the next bill read.
  const [es, ee] = exp.pages.split("-");
  const [gs, ge] = got.pages.split("-");
  const atVote = es === gs && ee !== ge && before(ge, ee) && got.result && ["debated", "voted"].includes(got.status);
  if (exp.pages !== got.pages) {
    out.push({ field: "pages", prototype: exp.pages, ts: got.pages, ...(atVote ? { rule: "ends at the vote, before the next bill read" } : {}) });
  }
  const er = exp.result ?? null;
  const gr = plainResult(got.result ?? null);
  if (er !== gr) {
    const rule = er === null && /^Ayes \d+$/.test(gr ?? "") ? "roll call with no Nays: the server gives the tally" : null;
    out.push({ field: "result", prototype: er, ts: got.result ?? null, ...(rule ? { rule } : {}) });
  }
  if (JSON.stringify(exp.speakers) !== JSON.stringify(got.speakers)) {
    const fewer = atVote && got.speakers.every((x) => exp.speakers.includes(x));
    out.push({ field: "speakers", prototype: exp.speakers, ts: got.speakers, ...(fewer ? { rule: "only senators who spoke before the vote" } : {}) });
  }
  return out;
}

function adjudication(d) {
  return adjudicated.find((a) => a.bill === d.bill && a.transcript === d.transcript && a.at === d.at && a.field === d.field);
}

const diffs = [];
const rows = [];
for (const b of expected.bills) {
  const rec = billRecord(b.bill);
  const prints = rec ? printsToFind(rec.bill) : b.related;
  const mine = [];
  if (rec && JSON.stringify(prints) !== JSON.stringify([...b.related].sort())) {
    mine.push({ bill: b.bill, transcript: null, at: null, field: "prints", prototype: b.related, ts: prints });
  }
  for (const fl of b.floor) {
    const text = transcriptText(fl.transcript);
    if (text == null) {
      mine.push({ bill: b.bill, transcript: fl.transcript, at: null, field: "transcript", prototype: "read", ts: "not in this corpus" });
      continue;
    }
    const got = blocksFor(text, prints);
    const byStart = new Map(got.map((g) => [start(g.pages), g]));
    for (const e of fl.blocks) {
      const g = byStart.get(start(e.pages));
      if (!g) {
        mine.push({ bill: b.bill, transcript: fl.transcript, at: start(e.pages), field: "block", prototype: e, ts: null });
        continue;
      }
      byStart.delete(start(e.pages));
      for (const d of compareBlock(e, g)) mine.push({ bill: b.bill, transcript: fl.transcript, at: start(e.pages), ...d });
    }
    for (const [at, g] of byStart) mine.push({ bill: b.bill, transcript: fl.transcript, at, field: "block", prototype: null, ts: g });
  }
  for (const d of mine) {
    const a = adjudication(d);
    d.kind = d.rule ? "by rule" : a ? `adjudicated: ${a.verdict} is right` : "open";
    if (a) d.evidence = a.evidence;
  }
  diffs.push(...mine);
  rows.push({ bill: b.bill, prints: rec ? rec.from : "prototype's list (no full record)", diffs: mine });
}

const show = (v) => (v === null || v === undefined ? "none" : typeof v === "object" ? JSON.stringify(v) : String(v));
for (const r of rows) {
  const open = r.diffs.filter((d) => d.kind === "open").length;
  const tag = r.diffs.length === 0 ? "same" : open ? "DIFFERS" : "differs (all explained)";
  console.log(`${r.bill.padEnd(7)} ${tag}  [prints from ${r.prints}]`);
  for (const d of r.diffs) {
    console.log(`    ${d.transcript ?? ""} ${d.at ?? ""} ${d.field}: prototype ${show(d.prototype)} | server ${show(d.ts)}  <${d.kind}>`);
  }
}

if (args.includes("--scan")) {
  console.log("\nOther transcripts (blocks the server finds on days the prototype did not read):");
  const all = db.prepare("SELECT date_time FROM floor_transcripts WHERE has_text = 1 AND year IN (?, ?) ORDER BY date_time").all(SESSION, SESSION + 1).map((r) => r.date_time);
  for (const b of expected.bills) {
    const rec = billRecord(b.bill);
    const prints = rec ? printsToFind(rec.bill) : b.related;
    const seen = new Set(b.floor.map((f) => f.transcript.slice(0, 16)));
    for (const dt of all) {
      if (seen.has(dt.slice(0, 16))) continue;
      const got = blocksFor(transcriptText(dt), prints);
      for (const g of got) console.log(`  ${b.bill} ${dt} ${g.pages} ${g.status} calendar ${g.calendar_no} ${g.print_no}`);
    }
  }
}

const n = rows.length;
const same = rows.filter((r) => r.diffs.length === 0).length;
const ruled = rows.filter((r) => r.diffs.every((d) => d.kind === "by rule")).length;
const explained = rows.filter((r) => r.diffs.every((d) => d.kind !== "open")).length;
console.log(`\n${expected.set}`);
console.log(`identical to the prototype: ${same}/${n}`);
console.log(`same but for the documented rules: ${ruled}/${n}`);
console.log(`same, or every difference explained (rules + adjudicated): ${explained}/${n}`);
if (opt("--json")) writeFileSync(opt("--json"), JSON.stringify(diffs, null, 1) + "\n");
process.exit(explained === n ? 0 : 1);
