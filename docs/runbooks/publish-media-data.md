# Publish new transcripts and captions each night

Issue #192. Last revised 2026-12-25. For the person who looks after the machine that holds the
videos (the main machine).

`scripts/publish-media-data.js` makes two kinds of public data release, which every corpus build
reads: `mt-*` (machine transcripts) and `cap-*` (the Assembly's captions and video index). It runs
once a night. **Without `--publish` it publishes nothing.** What it does, step by step:
`node scripts/publish-media-data.js --help`.

**Turning it on makes new files public every night without a person looking first.** That is a
maintainer's decision, made once, before step 5 below.

## What it will not do

- Publish when nothing changed. A newer commit of the scripts alone is not a change.
- Publish a set that lost many recordings, or more than 20% of its words, against the newest release.
- Publish a file with a key, a login or a private path in it, or one the importers refuse.
- Change or delete a release, a draft or a tag. A name that is taken gets `-2`, `-3`...
- Stop one kind because the other failed, or run twice at once.

## Install

1. **A clone of its own.** On the main machine, clone this repository into a folder nothing else
   uses, check out a reviewed commit that is on GitHub, and run `npm ci`. The release is named for
   that commit, so the script refuses to publish from a clone with changed files. Update the clone
   only on purpose.
2. **Folder markers.** The transcript export stops without them (once, at install):
   `echo pipeline > PIPELINE_HOME/.pipeline-folder`, `echo audio > AUDIO_ROOT/.pipeline-folder`, and
   `echo assembly > <root>/.pipeline-folder` in each Assembly root.
3. **GitHub.** `gh auth status` must work for the login the job runs under. The smallest token that
   works is a fine-grained one for this repository only, with Contents: read and write.
4. **A dry run by hand**, with the job's own settings:

       SENATE_DIARIZE_HOME=PIPELINE_HOME SENATE_AUDIO_ROOT=AUDIO_ROOT ASSEMBLY=ASSEMBLY_ROOTS \
         node scripts/publish-media-data.js --state=PUBLISH_STATE --archive=ARCHIVE_ROOT

   Read every line. Each kind must say `would publish` or `unchanged`, and the counts must be
   what you expect. If the archive is on a network drive, give `ARCHIVE_ROOT` as `HOST:/folder` (the
   folder's own path on that machine): each run then copies the captions and index over ssh, about 60 MB
   for two years. A scheduled job on macOS cannot read a network drive until someone allows it on the
   screen, once per version of node, and until then it waits without an error. A dry run writes a new generation folder under `PIPELINE_HOME/machine-transcripts`
   and nothing else outside `PUBLISH_STATE`.
5. **Publish once by hand:** the same command with `--publish`. Do "Check" below.
6. **The job.** Copy `pipeline/audio/launchd/publish-media-data.plist.example`, replace every
   placeholder (the file lists them) and load it with `launchctl bootstrap gui/$(id -u) <file>`. It
   is still a dry run. Start it once with `launchctl kickstart gui/$(id -u)/<label>` and read
   `PUBLISH_STATE/launchd.log`: a job can lack rights a terminal has (macOS asks separately for
   access to network and removable disks). A job without that access hangs and logs nothing. When that works, add `<string>--publish</string>` as the
   last line of `ProgramArguments`, then `launchctl bootout` and `bootstrap` again.
7. **Stop the old export job** if one is loaded (`machine-transcript-export`): this one runs it.
8. **The morning status.** Add the `Data releases` job from `pipeline/status/morning.example.json` to
   `morning.json`. One missed or failed night is a warning, two are red, a refusal is red at once.

## Check

- `PUBLISH_STATE/publish.log`: one line for each kind and night, with the result and the reason.
  `status.json` holds the last one of each, and its last good night.
- The release: `gh release view <tag>` shows two files and is not a draft.
- The next corpus build (Actions, "Corpus build"): the "Machine transcripts" and "Assembly video
  captions" steps name the tag. **Trouble there is only a warning, so a green build is not proof.**

| Exit code | What it means | What to do |
|---|---|---|
| 0 | published, nothing new, or a dry run that would publish | nothing |
| 1 | an export failed (a disk not mounted, a folder not marked) | read the reason; the next night tries again |
| 2 | wrong settings, or a program is missing; nothing was tried | fix the job |
| 3 | **refused** | a person looks, see below |
| 6 | GitHub or the network failed; nothing new is public | the next night tries again |
| 10 | another run holds the lock | nothing; the system frees the lock when that run ends |

**A draft left behind.** A run that stops between creating and publishing leaves a draft, which only
people with write access can see. The next run uses another name and says which draft to delete:
check that it says `Draft` on the Releases page, then delete it there. After three, the job stops
and waits for you.

**A refusal.** Find out why before anything else. A big shrink is most often a disk that is not
mounted or a folder that was moved. If the smaller set is right, run it once by hand with
`--publish --allow-shrink=mt` (or `cap`). For a drop the transcript exporter refused itself (exit 4), run
`pipeline/audio/export_transcripts.py --out PIPELINE_HOME/machine-transcripts --allow-mass-retract`
first. Never put either flag in the job. The next corpus build then stops at "row floor", since the
corpus got smaller: run "Corpus build" once by hand with `allow_size_change` ticked.

## Roll back

Every file is public from the moment it is published, and people may have copies.

1. **Stop the job:** `launchctl bootout gui/$(id -u)/<label>`.
2. **Fix the cause** at the source: a recording that must go leaves the pipeline's `out/`, or its
   date-review file is fixed; a clip that must go leaves the archive's folder.
3. **Publish a newer release** by hand, as in step 5. A newer release is the only way to take
   something out of a corpus that is already built: deleting a release alone does not, and the
   importers refuse an older generation.
4. If the bad files must not stay downloadable, a maintainer then deletes that release on GitHub
   (never the newest one before step 3 is done).
5. Run "Corpus build" by hand, and follow
   [corpus-read-back-and-rollback.md](corpus-read-back-and-rollback.md) on the hosts.

## Tests

`node --test test/publish-media-data.test.js` runs all of this offline with a pretend `gh`: an
upload that stops halfway, no network, a big shrink, a second run the same day, two runs at once,
damaged files, a secret in the words.
