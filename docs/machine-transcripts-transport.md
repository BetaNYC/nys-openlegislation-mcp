# How a machine-transcript generation reaches the hosted server (design note, #192)

Issue #192, for #199. Last revised 2026-12-31. **Option A is built:**
`scripts/pull-machine-transcripts.sh` loads the newest `mt-*` release into each nightly corpus
build, and `scripts/publish-media-data.js` makes that release by itself each night, once a person
turns it on ([runbook](runbooks/publish-media-data.md)).

To publish a generation by hand, from the exporter's output folder (`<gen>` is the generation id):

    COPYFILE_DISABLE=1 tar --no-xattrs --no-mac-metadata --uid 0 --gid 0 --uname '' --gname '' \
      -czf machine-transcripts.tar.gz <gen>
    shasum -a 256 machine-transcripts.tar.gz > machine-transcripts.tar.gz.sha256
    scripts/pull-machine-transcripts.sh --db <a scratch corpus.db> --from-dir .   # try it first
    gh release create <gen> machine-transcripts.tar.gz machine-transcripts.tar.gz.sha256 --latest=false

The `tar` options are for macOS. Without them the file holds a hidden `._` twin of every transcript
and the login name of whoever made it. Mac `tar -t` shows neither. After publishing, run
`corpus-build.yml` by hand with `dry_run` and read the "Machine transcripts" step: trouble there is
only a warning, so a green run is not proof that the transcripts loaded.

The files are public from that moment. To take a generation back, delete its release and publish a
newer generation without the recordings: a corpus already built keeps them until the next import.

## What every option carries: the generation manifest

The exporter on the main machine writes a generation on each night that something changed: the export files and
`manifest.json` (format in [machine-transcripts.md](machine-transcripts.md#the-generation-manifest)):

- `generation`: a plain id, e.g. `mt-2027-01-07-<pipeline sha7>`;
- `format` and `kind`: `1` and `machine-transcript-export`;
- `files`: every export file with its `sha256`, `bytes` and `segments`;
- `counts`: files and segments in all;
- `created_at`: New York time with offset.

The importer refuses the whole generation (nothing written, exit 3) if a file is missing,
extra, a different size or a different SHA-256, or the counts do not add up. Each good file is
then checked on its own. A generation is cumulative (every recording the exporter can vouch for
that night), so a lost night is repaired by the next one, and an unchanged file costs nothing
(no-op).

### Retraction: the newest manifest is the published set

- **The contract.** The newest generation's `files` list is the full set of published recordings
  (`source_id` = the file name, `yt_<id>` / `granicus_<clip>`). The importer deletes stored
  recordings that are not in it, and refuses an empty generation or a mass drop (rule below)
  unless the manifest carries `"allow_mass_retract": true`. A normal generation has exactly the six
  keys above. Three more are written only when needed: `allow_mass_retract`, when the operator ran the
  exporter with `--allow-mass-retract` and the drop crossed the rule; `retracted`, below; and
  `retracted_from`, how many recordings the generation before held, when this one dropped any.
- **The `retracted` list** (#209): `[{ "source_id", "generation" }]`, every recording that was once
  published and is not in this generation, with the generation that dropped it. The exporter counts
  what each generation drops from the one before. A corpus that missed a generation sees several of
  those drops at once, so the importer does not count again a drop the list puts in an *earlier*
  generation: it passed the exporter's guard there. Every other drop counts, and an empty generation
  is always refused without the flag. An importer older than 4.2.0 refuses a manifest with this key.
- **What drops a recording.** Only a definite reason: its metadata is gone from `out/`; its event
  date is now a guess, has a source that cannot date it, is after today, or needs review; it became
  unexportable (session year disagrees, a private string, no speech, its times run far past its
  length, ...). Each is listed under `retracted` in `unexportable.json`, with the reason.
- **What never drops a recording.** A transient state: not marked done, its manifest missing or a
  file not at the listed size (still growing, still copying). The last published file stays in the
  generation, byte for byte, and is listed under `kept`.
- **Mass drop.** Dropping `d` of the last generation's `n` records is a mass drop when `d >= 2` and
  (`d > 5` or `d > 0.2 * n`), or when a non-empty generation would be followed by an empty one. The
  exporter then writes no generation, lists everything under `retracted` with `refused` in
  `unexportable.json`, prints a `WARN` line and exits 4. An unset, missing, unreadable or empty
  folder (`out/` with no `<id>.meta.json`, a missing `--audio` or Assembly root) is exit 2 before
  anything is compared or written.

## Option A: a public, versioned machine-transcript data release (chosen)

1. The main machine's nightly job (`scripts/publish-media-data.js`), after transcription, writes
   the generation to a new folder and tars it with its manifest, then publishes it as a GitHub release
   `mt-YYYY-MM-DD-<sha7>` on the public repository (a release-only token on the main machine;
   never the YouTube login, which stays where it is).
2. `corpus-build.yml` downloads the newest `mt-*` release, checks its SHA-256, untars it into a
   scratch folder and runs the importer (which checks every file against the generation's own
   manifest) against the build copy, before `build-release.js`.
3. The hosted refresh installs that corpus release with `pull-corpus.sh`, as it always has.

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

## Owner and schedule

Owner of the nightly export and publish: the main machine's pipeline
(`scripts/publish-media-data.js`, example job
`pipeline/audio/launchd/publish-media-data.plist.example` at 3:05 am New York time; it runs
`pipeline/audio/export_transcripts.py` itself). Owner of the import: the corpus build and the hosted
refresh. The daily corpus build starts at 08:41 UTC (3:41 am in winter, 4:41 in summer), so a
release made after that goes into the next build. That does no harm: a generation is cumulative.
