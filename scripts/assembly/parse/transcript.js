/**
 * scripts/assembly/parse/transcript.js
 *
 * An Assembly floor transcript on www2.assembly.state.ny.us:
 *   https://www2.assembly.state.ny.us/write/upload/transcripts/<session>/<M-D-YY>.html
 * One <pre> of the whole day (iso-8859-1). Each bill taken up has an anchor `<a name="11560"></a>`
 * (the print number without its letter; one seen was "0212") before "THE CLERK: Assembly No. A11560 ...".
 *
 * The folder is the session year and the file name the calendar date. The header date inside a
 * file can be wrong (2025/6-4-26.html says "THURSDAY, MAY 4, 2026"), so the file name wins: pass
 * it as `options.url` or `options.fileName`. Take file names only from links on bill pages; never
 * guess them.
 *
 * Contract: one <pre>; at least one bill anchor; the file name gives a date. An anchor may repeat
 * (a bill taken up twice in a day).
 */

import { contract, decodeEntities, preText, text } from "../html.js";
import { transcriptFileInfo } from "./bill.js";

const PAGE = "floor transcript";

/**
 * @param {string} html
 * @param {{ url: string }} options  the transcript URL (its path gives session and date)
 * @returns {{ session: number, date: string, fileName: string, headerDate: string|null,
 *             anchors: { anchor: string, printNo: string|null, line: string }[] }}
 */
export function parseFloorTranscript(html, options) {
  const info = transcriptFileInfo(options?.url ?? "");
  contract(info, PAGE, `transcript URL does not name a session folder and an M-D-YY file: ${options?.url}`);
  const pres = html.match(/<pre\b/gi) ?? [];
  contract(pres.length === 1, PAGE, `expected one <pre>, found ${pres.length}`);
  const anchors = [];
  const re = /<a\s+name=["']?([^"'\s>]+)["']?\s*>\s*<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const after = preText(html.slice(m.index + m[0].length, m.index + m[0].length + 400));
    const line = after.split("\n").map((l) => l.trim()).find((l) => /\S/.test(l)) ?? "";
    const pn = /Assembly No\.\s*([A-Z]\.?\s*\d+[A-Z]?)/i.exec(after.replace(/\s+/g, " "));
    anchors.push({ anchor: decodeEntities(m[1]), printNo: pn ? pn[1].replace(/[.\s]/g, "").toUpperCase() : null, line });
  }
  contract(anchors.length > 0, PAGE, "no bill anchors");
  const head = text(html.slice(0, 6000));
  const hd = /\b(MONDAY|TUESDAY|WEDNESDAY|THURSDAY|FRIDAY|SATURDAY|SUNDAY),\s+([A-Z]+\s+\d{1,2},\s+\d{4})/.exec(head);
  return { session: info.session, date: info.date, fileName: info.fileName, headerDate: hd ? `${hd[1]}, ${hd[2]}` : null, anchors };
}
