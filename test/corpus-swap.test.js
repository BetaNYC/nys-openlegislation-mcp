// A new corpus file is picked up without a restart (#231): pull-corpus.sh points the corpus.db
// symlink at another file while the server runs. Hermetic: small corpora in a temp folder.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

let Database = null;
try {
  ({ default: Database } = await import("better-sqlite3"));
} catch {
  Database = null;
}
const opts = { skip: Database ? false : "better-sqlite3 unavailable" };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = mkdtempSync(join(tmpdir(), "nys-corpus-swap-"));
const LINK = join(DIR, "corpus.db");
process.env.NYS_CORPUS_DB = LINK;
const { corpusTiming, getSyncState, localGetBill, queryCorpus, withCorpus } = await import("../dist/db.js");

/** A corpus whose bill and build id both say `name`. */
function corpus(name, { bills = true, extraColumn = false } = {}) {
  const db = new Database(join(DIR, `${name}.db`));
  db.exec(`CREATE TABLE bills (session_year INTEGER, print_no TEXT, raw_json TEXT${extraColumn ? ", detail_level TEXT" : ""});
           CREATE TABLE sync_state (key TEXT, value TEXT);`);
  if (bills) db.prepare("INSERT INTO bills (session_year, print_no, raw_json) VALUES (2027, 'S1', ?)").run(JSON.stringify({ printNo: "S1", title: name }));
  db.prepare("INSERT INTO sync_state VALUES ('build_id', ?)").run(name);
  db.close();
  return `${name}.db`;
}
/** The way pull-corpus.sh swaps: a symlink under another name, renamed over corpus.db. */
function pointAt(target) {
  symlinkSync(target, join(DIR, ".tmp-link"));
  renameSync(join(DIR, ".tmp-link"), LINK);
}
const title = async () => (await localGetBill(2027, "S1"))?.title;
const build = async () => (await getSyncState())?.build_id;
const handle = () => queryCorpus((db) => db);

/** What the server said on stderr while `fn` ran. */
async function stderrOf(fn) {
  const real = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.error = real;
  }
  return lines;
}

let n = 0;
beforeEach(async () => {
  if (!Database) return;
  corpusTiming.checkEveryMs = 0;
  corpusTiming.retryBadMs = 0;
  pointAt(corpus(`start${++n}`));
  await stderrOf(title);
  assert.equal(await title(), `start${n}`);
});

test("a swapped corpus is read by the next question, dates and columns included, and the old file is closed", opts, async () => {
  const old = await handle();
  pointAt(corpus("next-a", { extraColumn: true }));
  const said = await stderrOf(async () => assert.equal(await title(), "next-a"));
  assert.equal(await build(), "next-a");
  assert.equal(old.open, false, "nothing used the old file, so it is closed");
  assert.equal(said.length, 1);
  assert.match(said[0], /now using the corpus next-a\.db \(was start\d+\.db\)/);
});

test("a tool call finishes on the file it started with; the next call reads the new one", opts, async () => {
  const was = `start${n}`;
  let old;
  await stderrOf(async () => {
    await withCorpus(async () => {
      assert.equal(await title(), was);
      old = await handle();
      pointAt(corpus("mid"));
      // Another call starts after the swap, while this one is still running.
      await withOther(async () => assert.equal(await title(), "mid"));
      await new Promise((r) => setTimeout(r, 5));
      assert.deepEqual([await title(), await build()], [was, was], "still the first file, for every question");
      assert.equal(old.open, true);
    });
  });
  assert.equal(old.open, false, "closed when the last call using it ended");
  assert.equal(await title(), "mid");
});

/** Run `fn` as a separate tool call, not as part of the one this is called from. */
const outside = new AsyncResource("outside");
const withOther = (fn) => outside.runInAsyncScope(() => withCorpus(fn));

test("questions asked together in one call share one file, and a call that throws lets go of it", opts, async () => {
  let old;
  await stderrOf(async () => {
    await assert.rejects(withCorpus(async () => {
      const [a, b, c] = await Promise.all([handle(), handle(), handle()]);
      assert.ok(a === b && b === c);
      old = a;
      pointAt(corpus("thrown"));
      await withOther(title);
      assert.equal(old.open, true);
      throw new Error("boom");
    }), /boom/);
  });
  assert.equal(old.open, false);
});

test("two swaps in a row: each file closes when its own last call ends", opts, async () => {
  const seen = [];
  await stderrOf(async () => {
    await withOther(async () => {
      seen.push(await handle());
      pointAt(corpus("two-b"));
      await withOther(async () => {
        seen.push(await handle());
        pointAt(corpus("two-c"));
        assert.equal(await withOther(title), "two-c");
        assert.deepEqual(seen.map((d) => d.open), [true, true]);
        assert.equal(await title(), "two-b");
      });
      assert.deepEqual(seen.map((d) => d.open), [true, false]);
    });
  });
  assert.deepEqual(seen.map((d) => d.open), [false, false]);
});

test("a bad new file is refused, said once, and the old one stays; the good one after it is taken", opts, async () => {
  const was = `start${n}`;
  writeFileSync(join(DIR, "junk.db"), "this is not a database, only words ".repeat(200));
  writeFileSync(join(DIR, "empty.db"), "");
  for (const [file, why] of [["junk.db", /not a database/], ["empty.db", /sync_state table is missing/], [corpus("no-bills", { bills: false }), /bills table is empty/]]) {
    pointAt(file);
    const said = await stderrOf(async () => {
      assert.equal(await title(), was);
      assert.equal(await build(), was);
    });
    assert.equal(said.length, 1, `${file}: said once, not at every question`);
    assert.match(said[0], why);
    assert.match(said[0], new RegExp(`still using ${was}\\.db`));
  }
  pointAt(corpus("good-again"));
  await stderrOf(async () => assert.equal(await title(), "good-again"));
});

test("a file with the right tables but other columns is refused", opts, async () => {
  const db = new Database(join(DIR, "shape.db"));
  db.exec("CREATE TABLE bills (id); CREATE TABLE sync_state (id); INSERT INTO bills VALUES (1); INSERT INTO sync_state VALUES (1);");
  db.close();
  pointAt("shape.db");
  const said = await stderrOf(async () => assert.equal(await title(), `start${n}`));
  assert.match(said.join(), /in another shape/);
});

test("a bad file is refused even while the good one is locked, and the good one answers again after", { ...opts, timeout: 60_000 }, async () => {
  const old = await handle();
  const lock = new Database(join(DIR, `start${n}.db`));
  lock.exec("BEGIN EXCLUSIVE");
  const db = new Database(join(DIR, "unrelated.db"));
  db.exec("CREATE TABLE other (x)");
  db.close();
  pointAt("unrelated.db");
  try {
    const t = performance.now();
    await stderrOf(handle);
    assert.ok(performance.now() - t < 1_000, "the check does not wait for the lock");
    assert.equal(await handle(), old);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
  assert.equal(await title(), `start${n}`);
});

test("a new file that someone is writing does not hold the server up, and is taken once it is free", opts, async () => {
  pointAt(corpus("busy"));
  const lock = new Database(join(DIR, "busy.db"));
  lock.exec("BEGIN EXCLUSIVE");
  const t = performance.now();
  await stderrOf(async () => assert.equal(await title(), `start${n}`));
  assert.ok(performance.now() - t < 1_000);
  lock.exec("ROLLBACK");
  lock.close();
  await stderrOf(async () => assert.equal(await title(), "busy"));
  assert.equal((await handle()).pragma("busy_timeout", { simple: true }), 5_000);
});

test("an old file with an empty table takes a new one with it empty too, but not one of another shape", opts, async () => {
  const bare = (name, cols) => {
    const db = new Database(join(DIR, `${name}.db`));
    db.exec(`CREATE TABLE bills (session_year, print_no, raw_json); INSERT INTO bills VALUES (2027, 'S1', '{"title":"${name}"}'); CREATE TABLE sync_state (${cols});`);
    db.close();
    return `${name}.db`;
  };
  // The first file a server opens is taken as it is, so empty one of the open file's tables.
  const db = new Database(join(DIR, `start${n}.db`));
  db.exec("DELETE FROM sync_state");
  db.close();
  pointAt(bare("other-shape", "unrelated"));
  await stderrOf(async () => assert.equal(await title(), `start${n}`));
  pointAt(bare("also-empty", "key, value"));
  await stderrOf(async () => assert.equal(await title(), "also-empty"));
});

test("corpus.db gone or pointing nowhere: the open file goes on answering", opts, async () => {
  const was = `start${n}`;
  rmSync(LINK);
  assert.equal(await title(), was);
  pointAt("not-there.db");
  assert.equal(await title(), was);
  pointAt(corpus("back"));
  await stderrOf(async () => assert.equal(await title(), "back"));
});

test("changes made in the same file show up without a new open", opts, async () => {
  const before = await handle();
  const db = new Database(LINK);
  db.prepare("UPDATE bills SET raw_json = ?").run(JSON.stringify({ printNo: "S1", title: "synced" }));
  db.close();
  assert.equal(await title(), "synced");
  assert.equal(await handle(), before);
});

test("the look at corpus.db is at most every checkEveryMs", opts, async () => {
  corpusTiming.checkEveryMs = 60_000;
  pointAt(corpus("later"));
  assert.equal(await title(), `start${n}`);
  corpusTiming.checkEveryMs = 0;
  await stderrOf(async () => assert.equal(await title(), "later"));
});

test("the real server: a swap by the release helper is served by the next tool call", opts, async () => {
  const child = spawn(process.execPath, [join(ROOT, "dist", "index.js")], {
    env: { BETANYC_NOTICES: "off", PATH: process.env.PATH, HOME: process.env.HOME, NYS_CORPUS_DB: LINK },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  const waiting = new Map();
  child.stdout.on("data", (d) => {
    out += d;
    for (let i; (i = out.indexOf("\n")) >= 0; out = out.slice(i + 1)) {
      const m = JSON.parse(out.slice(0, i));
      waiting.get(m.id)?.(m);
    }
  });
  let id = 0;
  const ask = (method, params) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no answer to ${method}`)), 20_000);
    waiting.set(++id, (m) => { clearTimeout(t); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const bill = async () => JSON.stringify(await ask("tools/call", { name: "get_bill", arguments: { print_no: "S1", session_year: 2027 } }));
  try {
    await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.match(await bill(), new RegExp(`start${n}`));
    corpus("served");
    execFileSync(process.execPath, [join(ROOT, "scripts", "lib", "corpus-release.js"), "swap", LINK, "served.db"]);
    await new Promise((r) => setTimeout(r, 2_100));
    assert.match(await bill(), /served/);
  } finally {
    child.kill();
  }
});
