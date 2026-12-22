#!/usr/bin/env node
/**
 * scripts/fetch-assembly-transcripts.js
 *
 * Read the Assembly floor transcript files the corpus knows about and store each one's metadata,
 * the bills taken up in it (their anchors) and, when the corpus keeps transcript text, its text
 * (#97, part of #85). Build-time only; the MCP server never reads www2.assembly.state.ny.us.
 *
 * Which files: only those linked from nyassembly.gov bill pages, recorded in assembly_transcripts
 * by storeAssemblyTranscriptLinks (scripts/assembly/store-transcripts.js), which the bill-page
 * step (#95) calls. This script never reads a bill page, never guesses a file name and never reads
 * a directory listing. It reads every linked file not yet read, then re-checks files dated within
 * --revalidate-days with If-None-Match (an unchanged file is a 304 with no body).
 *
 * Every request goes through scripts/assembly/fetch.js: one at a time, at least 4 s apart across
 * processes, honest User-Agent, robots.txt obeyed, Granicus refused. Video links are stored as
 * links only, never fetched.
 *
 * Usage:
 *   NYS_CORPUS_DB=data/corpus.db node scripts/fetch-assembly-transcripts.js [options]
 *
 * Options:
 *   --limit=N                  Read at most N files this run (default 200; about 4 s each)
 *   --revalidate-days=N        Also re-check files dated in the last N days (default 14; 0: never)
 *   --include-transcript-text  Keep each file's text (default: the corpus's own
 *   --no-transcript-text       sync_state include_transcript_text, as the Senate transcripts)
 *   --links=FILE.json          Record bill-page links from a JSON file first:
 *                              [{ "printNo": "A11560", "session": 2025, "readAt": "...",
 *                                 "transcripts": <parseBillPage(html).transcripts> }]
 *                              (for a person seeding links by hand; the bill step does this itself)
 *
 * Exit codes: 0 done (files that could not be read are counted and tried again next run);
 * 3 the Assembly site said stop (403, 429, CAPTCHA or robots.txt): nothing more was read, the
 * files already stored this run are complete, and the build goes on without fresh Assembly data;
 * 1 a file did not parse (the parser needs work) or the script could not run.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssemblyFetcher, AssemblyStopError, AssemblyFetchError } from "./assembly/fetch.js";
import { parseFloorTranscript, ContractError } from "./assembly/parse/index.js";
import {
  ensureAssemblyTranscriptTables,
  storeAssemblyTranscriptLinks,
  storeAssemblyTranscriptFile,
  markAssemblyTranscriptChecked,
  markAssemblyTranscriptError,
  transcriptsToRead,
} from "./assembly/store-transcripts.js";
import { nyStamp } from "./lib/ny-time.js";
import { nyDate } from "./lib/session-clock.js";
import { isMain } from "./lib/is-main.js";

/** sync_state key: when this step last finished without being stopped. */
export const FETCHED_AT_KEY = "fetched_at_assembly_transcripts";

const log = (event, fields = {}) =>
  console.log(JSON.stringify({ script: "fetch-assembly-transcripts", event, at: new Date().toISOString(), ...fields }));

/**
 * One run, with every dependency passed in (the tests call this with a stub fetcher).
 * @param {{ db: any, fetcher: { get(url: string): Promise<any> }, keepText: boolean,
 *           limit?: number, revalidateDays?: number, today?: string, now?: () => Date }} o
 * @returns {Promise<{ read: number, notModified: number, failed: number, broken: number,
 *                     stopped: AssemblyStopError|null, files: number }>}
 */
export async function fetchAssemblyTranscripts(o) {
  const { db, fetcher, keepText } = o;
  const now = o.now ?? (() => new Date());
  ensureAssemblyTranscriptTables(db);
  const todo = transcriptsToRead(db, { revalidateDays: o.revalidateDays ?? 14, today: o.today ?? nyDate(now()), limit: o.limit ?? 200 });
  const out = { read: 0, notModified: 0, failed: 0, broken: 0, stopped: null, files: todo.length };
  for (const row of todo) {
    // A file never read is asked for whole; a file read before is asked with its validators. The
    // validators come from the corpus row (fetcher's store reads them), and are written back only
    // with a parse in hand, so a file that failed to parse is asked for whole again next run.
    let res;
    try {
      res = await fetcher.get(row.html_url, row.fetched_at ? { etag: row.etag, lastModified: row.last_modified } : null);
    } catch (e) {
      if (e instanceof AssemblyStopError) {
        out.stopped = e;
        log("stop", { url: row.html_url, kind: e.kind, status: e.status });
        break;
      }
      if (e instanceof AssemblyFetchError) {
        out.failed++;
        markAssemblyTranscriptError(db, row.session, row.file_name, e.message, now().toISOString());
        log("skip", { url: row.html_url, status: e.status, kind: e.kind });
        continue;
      }
      throw e;
    }
    if (res.notModified) {
      out.notModified++;
      markAssemblyTranscriptChecked(db, row.session, row.file_name, res.fetchedAt);
      log("not-modified", { url: row.html_url });
      continue;
    }
    let parsed;
    try {
      parsed = parseFloorTranscript(res.body, { url: row.html_url });
    } catch (e) {
      if (!(e instanceof ContractError)) throw e;
      out.broken++;
      markAssemblyTranscriptError(db, row.session, row.file_name, e.message, res.fetchedAt);
      log("contract", { url: row.html_url, check: e.check });
      continue;
    }
    const stored = storeAssemblyTranscriptFile(db, {
      url: row.html_url, parsed, html: res.body, etag: res.etag, lastModified: res.lastModified, fetchedAt: res.fetchedAt, keepText,
    });
    out.read++;
    log("stored", { url: row.html_url, date: parsed.date, header_date: parsed.headerDate, anchors: stored.anchors, bills: stored.bills });
  }
  return out;
}

/** A validator store for the fetcher that answers from what each get() was handed (the corpus row)
 * and writes nothing itself: the corpus row is updated only after a file parses. */
export function rowValidators() {
  let current = null;
  return {
    store: { get: () => current, set: () => {} },
    wrap: (fetcher) => ({
      get: async (url, prior) => {
        current = prior && (prior.etag || prior.lastModified) ? prior : null;
        try {
          return await fetcher.get(url);
        } finally {
          current = null;
        }
      },
    }),
  };
}

function args(argv) {
  const get = (p) => argv.find((a) => a.startsWith(p))?.slice(p.length);
  const num = (v, d, what) => {
    if (v === undefined) return d;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${what} must be a whole number, 0 or more (got ${v})`);
    return n;
  };
  return {
    limit: num(get("--limit="), 200, "--limit"),
    revalidateDays: num(get("--revalidate-days="), 14, "--revalidate-days"),
    text: argv.includes("--include-transcript-text") ? true : argv.includes("--no-transcript-text") ? false : null,
    links: get("--links=") ?? null,
  };
}

async function main() {
  const opts = args(process.argv.slice(2));
  const here = dirname(fileURLToPath(import.meta.url));
  const dbPath = process.env.NYS_CORPUS_DB ?? join(here, "..", "data", "corpus.db");
  if (!existsSync(dbPath)) {
    console.error(`No corpus at ${dbPath}. Build one first (scripts/fetch-data.js), or set NYS_CORPUS_DB.`);
    process.exit(1);
  }
  let Database;
  try {
    ({ default: Database } = await import("better-sqlite3"));
  } catch {
    console.error("better-sqlite3 is not installed or failed to build on this machine: npm install better-sqlite3");
    process.exit(1);
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  ensureAssemblyTranscriptTables(db);
  db.exec("CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)");
  const state = Object.fromEntries(db.prepare("SELECT key, value FROM sync_state").all().map((r) => [r.key, r.value]));
  const keepText = opts.text ?? state.include_transcript_text === "1";

  if (opts.links) {
    const entries = JSON.parse(readFileSync(opts.links, "utf8"));
    if (!Array.isArray(entries)) throw new Error(`${opts.links}: expected a JSON list`);
    for (const e of entries) {
      const r = storeAssemblyTranscriptLinks(db, e.printNo, e.session, e.transcripts, e.readAt ?? new Date().toISOString());
      log("links", { printNo: e.printNo, session: e.session, ...r });
    }
  }

  const v = rowValidators();
  const fetcher = v.wrap(createAssemblyFetcher({ validators: v.store, onEvent: (e) => console.log(JSON.stringify(e)) }));
  const r = await fetchAssemblyTranscripts({ db, fetcher, keepText, limit: opts.limit, revalidateDays: opts.revalidateDays });
  if (!r.stopped) {
    db.prepare("INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(FETCHED_AT_KEY, nyStamp(new Date()));
  }
  log("done", { files: r.files, read: r.read, not_modified: r.notModified, failed: r.failed, broken: r.broken, text: keepText, stopped: r.stopped ? r.stopped.kind : null });
  db.close();
  if (r.broken > 0) {
    console.error(`${r.broken} transcript file(s) did not parse: scripts/assembly/parse/transcript.js needs a look (last_error in assembly_transcripts says which).`);
    process.exit(1);
  }
  if (r.stopped) {
    const msg = `The Assembly site said stop (${r.stopped.kind}${r.stopped.status ? `, HTTP ${r.stopped.status}` : ""}): ${r.stopped.message}. Nothing more was read this run.`;
    console.error(process.env.GITHUB_ACTIONS ? `::warning::${msg}` : msg);
    process.exit(3);
  }
}

if (isMain(import.meta.url)) {
  main().catch((e) => {
    console.error(e?.stack ?? String(e));
    process.exit(1);
  });
}
