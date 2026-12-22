# How a machine-transcript generation reaches the hosted server (design note, #192)

Issue #192, for #199. Last revised 2026-12-22. **Pending a BetaNYC decision.** Nothing here is
built yet: the importer takes a folder (`scripts/import-machine-transcripts.js --dir`), and
either transport below only has to put a checked generation folder in front of it.

## What every option carries: the generation manifest

The exporter on the main machine writes one generation per night: the export files and
`manifest.json` (format in [machine-transcripts.md](machine-transcripts.md#the-generation-manifest)):

- `generation`: a plain id, e.g. `mt-2027-01-07-<pipeline sha7>`;
- `files`: every export file with its `sha256`, `bytes` and `segments`;
- `counts`: files and segments in all;
- `created_at`: New York time with offset.

The importer refuses the whole generation (nothing written, exit 3) if a file is missing,
extra, a different size or a different SHA-256, or the counts do not add up. Each good file is
then checked on its own. A generation is cumulative (every recording the exporter can vouch for
that night), so a lost night is repaired by the next one, and an unchanged file costs nothing
(no-op). A recording the exporter can no longer vouch for drops out and is listed as retracted in
the exporter's `unexportable.json`; the importer does not yet remove it from a database it already
loaded (open follow-up).

## Option A: a public, versioned machine-transcript data release (recommended)

1. The main machine's nightly job, after transcription, writes the generation to a new folder
   and tars it with its manifest, then publishes it as a GitHub release
   `mt-YYYY-MM-DD-<sha7>` on the public repository (a release-only token on the main machine;
   never the YouTube login, which stays where it is).
2. `corpus-build.yml` (the public corpus) and the hosted refresh both download the newest
   `mt-*` release, check its SHA-256 against the release's own manifest, untar into a scratch
   folder and run the importer against their build copy, before `build-release.js`.
3. Both paths then end in the same corpus release and the same `pull-corpus.sh` install.

For: one source of truth for the MCP and the public corpus (BetaNYC's decision: machine transcripts go to the MCP and the public corpus); the hosted
server needs no inbound access; every generation stays downloadable for audit and rollback.
Against: a GitHub token on the main machine; the files are public at once, so the export
checks (no paths, emails, logins; Assembly names null) must hold before publishing.

## Option B: a direct copy to the server

1. The main machine copies the generation folder over SSH (rsync, manifest last) to an inbox
   folder on the hosted server.
2. The hosted refresh imports the newest complete inbox folder into its build copy, then builds
   and installs as today. The public corpus would need its own copy of the same folder.

For: nothing public until the server has it. Against: an inbound login to the server from the
main machine; two paths to keep in step (server and public corpus); a half-copied folder must
be told apart from a finished one (the manifest last, and the manifest check, do that).

## Read-back after the hosted refresh (either option)

After an **approved** refresh, following
[runbooks/corpus-read-back-and-rollback.md](runbooks/corpus-read-back-and-rollback.md):

1. `about_data` names the expected corpus generation (`release corpus-…`), and its
   `machine-transcripts` source gives the expected import date.
2. `find_video_by_date` for one known new day returns that day's `machine_transcripts` item,
   with the expected `source_id`, labeled "machine transcript".
3. Its `opens_at` link: YouTube opens at the second; a Granicus item gives the clip and the
   offset. Open it once by hand and check the words at that second.
4. One historical machine transcript (an earlier generation's) still answers.

Any mismatch: stop imports, roll the corpus back with the runbook's `swap` command, keep the
generation folder for replay.

## Owner and schedule (to fill in with the decision)

Owner of the nightly export and publish: the main machine's pipeline
(`pipeline/audio/export_transcripts.py`, scheduled by
`pipeline/audio/launchd/machine-transcript-export.plist.example` at 3:45 am; it writes
`<folder>/<generation>/` and `<folder>/LATEST`, and sends nothing). Owner of the import: the
corpus build and the hosted refresh. Schedule: after the main machine's transcription finishes,
before the hosted refresh at 04:30 New York time.
