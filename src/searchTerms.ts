/**
 * Reading a search_bills term for the local copy (SQLite FTS5) and for the Senate's search (#77).
 *
 * The term is written in the Senate's ElasticSearch syntax (SERVER_INSTRUCTIONS). FTS5 reads some
 * of the same characters differently: `e-commerce` is "column e, NOT ... commerce" to FTS5 and threw
 * "no such column: commerce", which the local search swallowed, so the term went to the Senate's
 * search, where a hyphen can mean NOT. So the term is never handed to FTS5 as is. toFts5 reads it
 * the way the Senate's syntax means it and writes an FTS5 query in which every word and phrase is
 * an FTS5 string (https://www.sqlite.org/fts5.html, "FTS5 Strings": a string in double quotes, with
 * an embedded quote doubled). A word with a hyphen or other punctuation inside is then one phrase.
 */

/** One piece of a search term. */
type Token =
  | { kind: "phrase"; text: string; field?: string }
  | { kind: "word"; text: string }
  | { kind: "op"; text: "AND" | "OR" | "NOT" }
  | { kind: "paren"; text: "(" | ")" };

/** Split a term into phrases (in double quotes), parentheses, AND/OR/NOT, and words. An
 * unterminated quote runs to the end. `field:"phrase"` stays one token. */
export function tokenize(term: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const readPhrase = (): string => {
    const end = term.indexOf('"', i + 1);
    const text = term.slice(i + 1, end === -1 ? term.length : end);
    i = end === -1 ? term.length : end + 1;
    return text;
  };
  while (i < term.length) {
    const c = term[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "(" || c === ")") { out.push({ kind: "paren", text: c }); i++; continue; }
    if (c === '"') { out.push({ kind: "phrase", text: readPhrase() }); continue; }
    let j = i;
    while (j < term.length && !/[\s()"]/.test(term[j])) j++;
    const word = term.slice(i, j);
    i = j;
    if (word.endsWith(":") && term[i] === '"') {
      out.push({ kind: "phrase", field: word.slice(0, -1), text: readPhrase() });
    } else if (word === "AND" || word === "OR" || word === "NOT") {
      out.push({ kind: "op", text: word });
    } else {
      out.push({ kind: "word", text: word });
    }
  }
  return out;
}

/** An FTS5 string: double quotes, embedded quotes doubled. */
const str = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The local index's columns (scripts/fetch-data.js, bills_fts), by the field name a caller may
 * use: the Senate's `title` and `summary`, and `sponsor` as SERVER_INSTRUCTIONS shows it. */
const LOCAL_FIELDS: Record<string, string> = { title: "title", summary: "summary", sponsor: "sponsor_name", sponsor_name: "sponsor_name" };

/** What toFts5 gives: the FTS5 query to try first and, if FTS5 rejects that, a plainer one. */
export type Fts5Query = { query: string; fallback: string | null };

/**
 * The FTS5 query for a term, or null when the local copy cannot answer it (a field it does not
 * index, such as `status.statusType:SIGNED_BY_GOV`, or nothing to search for), so the Senate's
 * search answers instead.
 *
 * - A word or phrase is an FTS5 string, so a hyphen, colon, `+` or other punctuation in it is
 *   part of the text, not syntax (`e-commerce` is the phrase "e commerce").
 * - `word*` is a prefix search (`"word"*`), as in the Senate's syntax.
 * - AND, OR, NOT (capitals) and parentheses are kept: FTS5 reads them as the Senate's syntax does.
 * - `-word` is NOT word, as in the Senate's syntax; `+word` is word.
 * - `title:`, `summary:` and `sponsor:` search that column; any other field returns null.
 *
 * `fallback` is for a query FTS5 cannot parse (an operator with nothing beside it, an unbalanced
 * parenthesis): every positive word and phrase, all required, then NOT each `-word`.
 */
export function toFts5(term: string): Fts5Query | null {
  const parts: string[] = [];
  const positives: string[] = [];
  const negatives: string[] = [];
  for (const t of tokenize(term)) {
    if (t.kind === "op" || t.kind === "paren") { parts.push(t.text); continue; }
    if (t.kind === "phrase") {
      if (t.field !== undefined) {
        const col = LOCAL_FIELDS[t.field.toLowerCase()];
        if (!col) return null;
        if (!t.text.trim()) continue;
        parts.push(`${col}:${str(t.text)}`);
        positives.push(`${col}:${str(t.text)}`);
      } else if (t.text.trim()) {
        parts.push(str(t.text));
        positives.push(str(t.text));
      }
      continue;
    }
    let w = t.text;
    let negate = false;
    if (w.length > 1 && w.startsWith("-")) { negate = true; w = w.slice(1); }
    else if (w.length > 1 && w.startsWith("+")) w = w.slice(1);
    let col: string | null = null;
    const colon = w.indexOf(":");
    if (colon > 0) {
      const field = w.slice(0, colon).toLowerCase();
      col = LOCAL_FIELDS[field] ?? null;
      if (!col) return null;
      w = w.slice(colon + 1);
    }
    const prefix = w.endsWith("*");
    const stem = w.replace(/\*+$/, "");
    if (!/[A-Za-z0-9]/.test(stem)) continue; // "-", "*" or other punctuation alone: nothing to match
    const q = `${col ? `${col}:` : ""}${str(stem)}${prefix ? "*" : ""}`;
    if (negate) {
      parts.push("NOT", q);
      negatives.push(q);
    } else {
      parts.push(q);
      positives.push(q);
    }
  }
  if (positives.length === 0) return null;
  // FTS5's NOT joins two operands, so a query that starts with one (`-e commerce`) moves it after.
  const query = parts[0] === "NOT" ? null : parts.join(" ");
  const fallback = [...positives, ...negatives.map((n) => `NOT ${n}`)].join(" ");
  return query === null ? { query: fallback, fallback: null } : { query, fallback: fallback === query ? null : fallback };
}

/**
 * One line suggesting the quoted form of a term, or null (#50). The Senate's search matches any of
 * several unquoted words, so `congestion pricing` finds every bill with either. Only for a term of
 * two or more plain words: one with a quote, AND/OR/NOT, a parenthesis, a field (`title:`), a
 * wildcard or a leading + or - was written in the search's syntax on purpose.
 */
export function quoteHint(term: string): string | null {
  const tokens = tokenize(term);
  if (tokens.length < 2 || !tokens.every((t) => t.kind === "word" && /[\p{L}\p{N}]/u.test(t.text) && !/^[+-]|[:*?~^]/.test(t.text))) return null;
  const phrase = tokens.map((t) => t.text).join(" ");
  return "Words without quotes match any of them. For the exact phrase, search again with it in double quotes" +
    (phrase.length <= 80 ? `: "${phrase}"` : ".");
}

/**
 * The term as sent to the Senate's search: each word with a hyphen inside (`e-commerce`,
 * `3-d`, `title:e-commerce`), outside quotes, goes in double quotes, so the Senate's search reads it as one phrase,
 * not as two words with a NOT. A leading `-` (`-tax`) keeps its meaning, NOT. Returns the term
 * unchanged when it has no such word.
 */
export function quoteHyphenated(term: string): string {
  // Even pieces are outside quotes; odd pieces are inside.
  return term
    .split('"')
    .map((piece, i) =>
      i % 2 === 1 ? piece : piece.replace(/(^|[\s(+])([A-Za-z_][\w.]*:)?([A-Za-z0-9]+(?:-[A-Za-z0-9]+)+)(?=$|[\s)])/g, '$1$2"$3"')
    )
    .join('"');
}

/** The most characters a law phrase may grow to: the term goes in the address of a GET request. */
const PHRASE_ROOM = 4000;

/**
 * A law search term as sent to the Senate's search (#299). Its index keeps each line break of a law's text as
 * the letter n stuck to the next word ("clean air\nand water" is indexed as clean, air, nand, water), so a
 * quoted phrase that runs over a line's end was never found. Each such phrase becomes the phrase as
 * written OR the phrase with the break before each of its words; one long enough to run over two
 * breaks (law lines are about 70 characters) also with both. A phrase in a field (`title:"..."`), with a
 * `~` or `^` after it, or of one word goes as written. `cut`: a phrase too long to try every break.
 */
export function acrossLines(term: string): { term: string; tried: boolean; cut: boolean } {
  let tried = false;
  let cut = false;
  const out = term.replace(/(^|[\s(+-])"([^"]*)"(?![~^])/g, (whole, before: string, phrase: string) => {
    const words = phrase.trim().split(/\s+/);
    if (words.length < 2) return whole;
    const broken = (at: number[]) => `"${words.map((w, i) => (at.includes(i) ? `n${w}` : w)).join(" ")}"`;
    const one = words.slice(1).map((_, i) => [i + 1]);
    const two = one.flatMap(([i]) =>
      one.filter(([j]) => j > i && Math.abs(words.slice(i, j).join(" ").length - 65) <= 20).map(([j]) => [i, j]));
    const all = [[], ...one, ...two].map(broken);
    let room = PHRASE_ROOM;
    const fit = all.filter((v) => (room -= v.length + 4) >= 0);
    tried = true;
    if (fit.length < all.length || words.join(" ").length > 130) cut = true;
    return `${before}(${fit.join(" OR ")})`;
  });
  return { term: out, tried, cut };
}
