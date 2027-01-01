// Records the floor moments fixtures (#155) from a local copy of the corpus (read only; no API
// call). Each transcript keeps only the pages the tests need, whole pages, exactly as the Senate
// published them (Open Legislation API, GET /transcripts/{dateTime}, field `text`): a page cut
// keeps its own page number and line numbers, so page:line values do not change.
//
//   node test/fixtures/transcripts/record.mjs <corpus.db>
//
// Recorded 2026-12-18 from the 2025-26 corpus (corpus-2026-12-18-237f673, analysis copy).
import { writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const HERE = dirname(fileURLToPath(import.meta.url));
const db = new Database(process.argv[2], { readonly: true, fileMustExist: true });

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const WANT = {
  // S8646A: laid aside 52:4, debated 88:9-126:14. The whole transcript (117 KB).
  "2026-01-12T15:40": null,
  // S10642 as A11560: substitution 7672:3-6, laid aside 7763:16, debated 7877:13-7977:2.
  "2026-06-04T13:51": [7671, 7672, 7763, 7764, ...range(7877, 7977)],
  // S6954A: laid aside 5877:17, debated 6237:1-6249:19.
  "2025-06-12T13:38": [5877, ...range(6237, 6249)],
  // Found by the holdout run: three bills read in one turn of the Secretary (S2280B second), 3965:16.
  "2026-05-04T11:22": [3965],
  // Found by the holdout run: "Ayes, 18." on a ruling (924:22), then S2280B passed, "Ayes, 56." (925:17).
  "2026-02-24T15:39": range(921, 926),
};

/** The pages of a transcript: each starts with its page number alone on a line; a form feed
 * comes before every page but the first. */
function keepPages(text, pages) {
  const parts = text.split("\f");
  const kept = parts.filter((p) => {
    const n = /^\s*(\d{1,5})\s*(?:\r?\n|$)/.exec(p);
    return n && pages.includes(Number(n[1]));
  });
  const missing = pages.filter((n) => !kept.some((p) => Number(/^\s*(\d{1,5})/.exec(p)[1]) === n));
  if (missing.length) throw new Error(`pages not found: ${missing.join(", ")}`);
  return kept.map((p) => `\f${p}`).join("");
}

for (const [dt, pages] of Object.entries(WANT)) {
  const row = db.prepare("SELECT raw_json FROM floor_transcripts WHERE date_time = ? AND has_text = 1").get(dt);
  if (!row) throw new Error(`no text for ${dt}`);
  const rec = JSON.parse(row.raw_json);
  const text = pages ? keepPages(rec.text, pages) : rec.text;
  const out = {
    source: `Open Legislation API (New York State Senate), GET /api/3/transcripts/${dt}, field text`,
    recorded: "2026-12-18",
    pages_kept: pages ? `${pages.length} of the transcript's pages: ${pages[0]}-${pages[pages.length - 1]} (not all in between)` : "all",
    dateTime: rec.dateTime,
    sessionType: rec.sessionType,
    location: rec.location,
    text,
  };
  writeFileSync(join(HERE, `${dt.replace(/:/g, "")}.json`), JSON.stringify(out) + "\n");
  console.log(dt, text.length, "characters");
}

// S10642's bill record (detail_level full) without bill text or memos, for the stdio test.
const bill = JSON.parse(db.prepare("SELECT raw_json FROM bills WHERE session_year = 2025 AND print_no = 'S10642' AND detail_level = 'full'").get().raw_json);
for (const a of Object.values(bill.amendments.items)) for (const k of ["fullText", "fullTextHtml", "fullTextTemplate", "memo"]) delete a[k];
const cal = db.prepare("SELECT year, calendar_no, cal_date FROM calendars WHERE year = 2026 AND calendar_no = 63").get();
writeFileSync(join(HERE, "bill-S10642-2025.json"), JSON.stringify({
  source: "Open Legislation API (New York State Senate), GET /api/3/bills/2025/S10642 (full record; bill text and memo removed)",
  recorded: "2026-12-18",
  bill,
  calendar: cal,
}) + "\n");
console.log("bill S10642", JSON.stringify(bill).length, "characters; calendar", JSON.stringify(cal));
