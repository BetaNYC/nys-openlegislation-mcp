# Read back and roll back a corpus release on a host

Issue #191 (Tier 0). Use this after an **approved** deploy of a new server version, a new corpus
release, or both, on a host that serves the MCP from a local corpus (`NYS_CORPUS_DB`). It never
starts a deploy by itself: deploying, restarting a hosted server and publishing need the
operator's approval first.

`scripts/rehearse-local-mcp.js` (`npm run rehearse`) runs the data half of every step below
offline, in a scratch folder, against generated data: install, read back, refuse a bad
generation, roll back, and the same for machine transcripts (import twice, ask the Senate day, the
Assembly clip and the joint hearing, refuse a corrupt export generation). It runs one server version throughout, so it does not rehearse a code
rollback; it does check that the server reports the version in `package.json`. Run it before the
real thing; it must print "all checks passed".

Words: the **generation** is the corpus release's `build_id` (`corpus-YYYY-MM-DD-<sha7>[-N]`),
stored in the corpus's `sync_state` and shown by `about_data` as "release corpus-…". The
**code/data pair** is the server version and the generation it serves; they ship and roll back
together. **Pending ids** are source ids (bills, videos, machine transcripts) that arrived after
the generation being replaced and are waiting to be loaded.

## Before the deploy: write down what you expect

1. The server version going live (from `package.json`, or the commit) and the one it replaces.
2. The generation going live (`build_id` in the release's `manifest.json`) and the one in place
   now (`readlink <data dir>/corpus.db`, or `about_data`).
3. One **known new** record that only the new generation has, with the answer you expect. For
   example, a bill of the newest session: `get_bill` with its print number and `session_year`,
   and its title. After a machine-transcript import (#199), one machine transcript's `source_id`.
4. One **historical** record both generations have, with its expected answer. Pick one with a
   bill number reused across sessions (for example S1 of the previous session), so a mix-up of
   sessions shows.
5. The list of pending ids, saved to a file outside the data folder. Nothing in this runbook
   deletes it.

## After the deploy: read back

Ask the running server, the way a client does (an MCP client over its normal transport):

1. The server version: the MCP `initialize` answer's `serverInfo.version` is the version you
   wrote down. Old code serving a new corpus can pass every other check.
2. `about_data`: its local copy line says `release <expected generation>`.
3. The known new record: the answer matches what you wrote down.
4. The historical record: the answer matches, and it is the right session's bill.

All four match: done. Keep the previous corpus file in the data folder until the next release
(`pull-corpus.sh` keeps one previous file and moves older ones to `.trash/`; nothing empties
`.trash/` for you).

## On any mismatch: stop, revert the pair, read again

1. **Stop new writes.** Pause whatever writes to the data folder or imports into the corpus (the
   nightly sync or refresh job, a machine-transcript import). Do not start another
   `pull-corpus.sh`. Leave the pending ids file as it is.
2. **Revert the code/data pair together.**
   - Data: point `corpus.db` back at the previous generation's file, in one rename:
     `node scripts/lib/corpus-release.js swap <data dir>/corpus.db <previous build_id>.db`
     (the `build_id` already starts with `corpus-`, so the file is, for example,
     `corpus-2026-12-21-abc1234.db`; the command refuses a file that is not there or is not a whole corpus).
     The file is in the data folder (or in `<data dir>/.trash/` if it is older; move it back
     first, never copy over another file).
   - Code: install the previous server version (the one you wrote down) the same way it was
     deployed.
   - Restart the server, for the previous code. (For the data alone no restart is needed: a server
     newer than 4.1.0 opens the previous file at its next tool call. 4.1.0 and earlier keep the
     file they opened until they are restarted.)
3. **Read again.** `serverInfo.version` is the previous version; `about_data` names the previous
   generation; the historical record matches.
   The known new record is expected to be missing or older now.
4. **Keep the pending ids** for replay. They are loaded again after the fault is fixed and a new
   generation passes the rehearsal and this read-back.
5. Write down what did not match, with both answers, in the issue for the deploy.

## Machine transcripts (#199)

A machine-transcript generation is imported into the **build copy** before `build-release.js`,
never into the corpus a server is reading (`scripts/import-machine-transcripts.js --db=<build copy>
--dir=<generation folder>`; there is no default database). Exit 3 means the generation was refused
whole and nothing was written: the release built afterwards is the old machine transcripts plus
nothing new, and the hosted copy keeps answering. Exit 1 means some files were rejected (listed);
the rest were imported. Neither is a reason to deploy in a hurry.

For the read-back, add to "write down what you expect": one known new machine transcript
(`find_video_by_date` with its date: the `machine_transcripts` item's `source_id`, labeled
"machine transcript", and its `opens_at` link: YouTube at the second, Granicus as the clip and its
offset) and one historical one. After a rollback the new one is expected to be missing. How a
generation reaches the host: [../machine-transcripts-transport.md](../machine-transcripts-transport.md).

## What the offline rehearsal cannot show

It cannot show that a provider is up, that a login still works, that a scheduler job is loaded,
or that the host's disk and permissions allow the swap. Those are checked on the host, by the
operator, after approval.
