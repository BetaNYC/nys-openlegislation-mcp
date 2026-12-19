// Builds a compact expected file from the prototype's per-bill JSON (bill_video_finder.py,
// 2026-12-16, run with --json against a local copy of the corpus), for compare-prototype.mjs.
// Public data only: bill, related prints, transcript date_time, and per block the calendar
// number, print read, status, pages, result and speakers. No transcript text is kept.
//
//   node eval/moments/build-expected.mjs <out.json> <label> <per-bill.json>...
//
// The prototype gives no calendar number or print; both are read here from the first words of
// its own block text ("THE SECRETARY:   Calendar Number 1787, Assembly Bill Number 11560").
import { readFileSync, writeFileSync } from "node:fs";

const [out, label, ...files] = process.argv.slice(2);
if (!out || !label || files.length === 0) {
  console.error("usage: node eval/moments/build-expected.mjs <out.json> <label> <per-bill.json>...");
  process.exit(2);
}

const STATUS = {
  "read, laid aside for debate": "laid aside",
  substitution: "substituted",
  debated: "debated",
  "voted (no debate)": "voted",
  read: "read",
};

function head(text) {
  const m = /Calendar\s+Number\s+(\d+),?\s+(?:(Senate|Assembly)\s+)?(?:Budget\s+)?(?:(?:Bill|Print)\s+)?(?:(?:Number|No\.?)\s+)?(\d{1,5}[A-Z]?)\b/i.exec(text.slice(0, 200));
  if (!m) return { calendar_no: Number(/Calendar\s+Number\s+(\d+)/i.exec(text)?.[1] ?? NaN) || null, print_no: null };
  const chamber = m[2] ? m[2][0].toUpperCase() : /by\s+Assembly\s*member/i.test(text.slice(0, 200)) ? "A" : "S";
  return { calendar_no: Number(m[1]), print_no: `${chamber}${m[3].toUpperCase()}` };
}

const bills = [];
for (const f of files.sort()) {
  const read = JSON.parse(readFileSync(f, "utf8"));
  for (const r of Array.isArray(read) ? read : [read]) {
    bills.push({
      bill: r.bill,
      related: r.related,
      floor: (r.floor ?? []).map((fl) => ({
        transcript: fl.transcript,
        blocks: fl.blocks.map((b) => ({
          ...head(b.text ?? ""),
          status: STATUS[b.status] ?? b.status,
          pages: `${b.start.replace(/^p\./, "")}-${b.end.replace(/^p\./, "")}`,
          result: b.result ?? null,
          speakers: b.speakers.map((s) => s.replace(/^Senator /i, "").toUpperCase()),
        })),
      })),
    });
  }
}
bills.sort((a, b) => a.bill.localeCompare(b.bill, "en", { numeric: true }));

// One bill per line: small, and a diff shows which bill changed.
const about = "Floor blocks the prototype (bill_video_finder.py, 2026-12-16) found for each bill, from its per-bill JSON. " +
  "Statuses renamed to the server's words; calendar_no and print_no read from the block's first words. " +
  "Public data from the Senate's Open Legislation API floor transcripts.";
writeFileSync(out, `{\n "about": ${JSON.stringify(about)},\n "set": ${JSON.stringify(label)},\n "bills": [\n` +
  bills.map((b) => `  ${JSON.stringify(b)}`).join(",\n") + "\n ]\n}\n");
console.log(`${bills.length} bills -> ${out}`);
