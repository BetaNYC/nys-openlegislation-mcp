#!/usr/bin/env bash
# scripts/pull-corpus.sh
#
# Download the newest `corpus-*` data release, check it, and swap it in atomically (#90).
# The repository and data.beta.nyc are public, so this needs no API key.
#
# Two places have the file (#232): https://data.beta.nyc/mcp/nys-corpus/ (BetaNYC's own copy of
# the newest release) and the GitHub releases. GitHub says which release is newest and what its
# checksums are; the big file comes from data.beta.nyc when it has that release, else from GitHub.
# If GitHub does not answer, data.beta.nyc alone is enough. Every check below is the same for both.
#
#   1. Ask the GitHub API for the newest published, non-draft, non-prerelease release tagged
#      corpus-YYYY-MM-DD-<sha7> (https://docs.github.com/en/rest/releases/releases#list-releases).
#   2. Download manifest.json. Refuse a build older than the one in place, and (when
#      scripts/check-freshness.js exists) one that fails the freshness check.
#   3. Download the .zst into a staging folder inside the data folder, so it is on the same disk
#      as the corpus (never /tmp, which is RAM on some hosts). Check its SHA-256, decompress,
#      check the raw SHA-256, run PRAGMA quick_check, and check its build_id.
#   4. Save it as <data>/<build_id>.db (with its manifest beside it) and point the
#      <data>/corpus.db symlink at it: a symlink made under a temporary name, then rename(2)
#      over corpus.db, which is atomic on one filesystem. A first run finds corpus.db as a
#      regular file and moves it to corpus-legacy-<date>.db first; nothing is deleted.
#   5. Keep the previous corpus for rollback. Move older corpus-*.db files (and their -wal,
#      -shm and manifest) to <data>/.trash/, never rm. Empty .trash/ yourself when you are sure.
#
# Usage:
#   scripts/pull-corpus.sh [--data-dir DIR] [--release TAG] [--from-dir DIR] [--repo OWNER/NAME]
#                          [--source auto|site|github] [--site URL] [--dry-run] [--allow-stale]
#
#   --data-dir DIR     Folder holding corpus.db (default: data/ in this clone). Point the server's
#                      NYS_CORPUS_DB at DIR/corpus.db if you change it.
#   --release TAG      This release instead of the newest (it must still be newer than the one
#                      in place).
#   --from-dir DIR     Take manifest.json and the .zst from a local folder instead of GitHub
#                      (tests, and trying a build before it is published).
#   --repo OWNER/NAME  Repository to read releases from (default BetaNYC/nys-openlegislation-mcp).
#   --source WHERE     auto (default): both places, as above. github: only GitHub. site: only
#                      data.beta.nyc. With --release or --repo, auto means github.
#   --site URL         Another folder with a latest.json like data.beta.nyc's.
#   --dry-run          Download and check everything, then stop: corpus.db and the data folder's
#                      corpus files are not touched.
#   --allow-stale      Install even if the freshness check fails (the build workflow uses this to
#                      start from yesterday's release before syncing it).
#
# Needs: bash, node with better-sqlite3 (npm install in this clone), zstd, and curl unless
# --from-dir. GITHUB_TOKEN, if set, is sent to the GitHub API (not to downloads) for a higher
# rate limit; it is never printed.
#
# Exit codes:
#   0  installed, or the newest release is already in place, or a dry run passed
#   1  a check failed: manifest, SHA-256, quick_check or build_id (nothing changed)
#   2  usage error or a missing dependency
#   3  no corpus-* release found (or the --release tag has no manifest and corpus)
#   4  the release is older than the corpus in place (nothing changed)
#   5  the release failed the freshness check (nothing changed; --allow-stale to override)
#   6  a download failed
#   7  a file operation failed (the data folder is not writable, corpus.db is a folder, ...)
#   8  another pull-corpus.sh is running on this data folder

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HELPER="$ROOT/scripts/lib/corpus-release.js"
# PULL_CORPUS_FRESHNESS_SCRIPT points the freshness check at another file (tests only).
FRESHNESS="${PULL_CORPUS_FRESHNESS_SCRIPT:-$ROOT/scripts/check-freshness.js}"

DATA_DIR="$ROOT/data"
RELEASE=""
FROM_DIR=""
DEFAULT_REPO="BetaNYC/nys-openlegislation-mcp"
REPO="$DEFAULT_REPO"
WHERE="auto"
SITE="https://data.beta.nyc/mcp/nys-corpus"
DRY_RUN=0
ALLOW_STALE=0

log() { printf 'pull-corpus: %s\n' "$*"; }
die() { local code="$1"; shift; printf 'pull-corpus: ERROR %s\n' "$*" >&2; exit "$code"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --data-dir) [ $# -ge 2 ] || die 2 "--data-dir needs a folder"; DATA_DIR="$2"; shift 2 ;;
    --data-dir=*) DATA_DIR="${1#*=}"; shift ;;
    --release) [ $# -ge 2 ] || die 2 "--release needs a tag"; RELEASE="$2"; shift 2 ;;
    --release=*) RELEASE="${1#*=}"; shift ;;
    --from-dir) [ $# -ge 2 ] || die 2 "--from-dir needs a folder"; FROM_DIR="$2"; shift 2 ;;
    --from-dir=*) FROM_DIR="${1#*=}"; shift ;;
    --repo) [ $# -ge 2 ] || die 2 "--repo needs OWNER/NAME"; REPO="$2"; shift 2 ;;
    --repo=*) REPO="${1#*=}"; shift ;;
    --source) [ $# -ge 2 ] || die 2 "--source needs auto, site or github"; WHERE="$2"; shift 2 ;;
    --source=*) WHERE="${1#*=}"; shift ;;
    --site) [ $# -ge 2 ] || die 2 "--site needs a URL"; SITE="$2"; shift 2 ;;
    --site=*) SITE="${1#*=}"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --allow-stale) ALLOW_STALE=1; shift ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    *) die 2 "unknown option '$1' (try --help)" ;;
  esac
done

case "$REPO" in */*) ;; *) die 2 "--repo must be OWNER/NAME" ;; esac
if [ -n "$RELEASE" ]; then
  case "$RELEASE" in corpus-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]-*) ;; *) die 2 "--release must be a corpus-YYYY-MM-DD-<sha7> tag" ;; esac
fi
case "$WHERE" in auto|site|github) ;; *) die 2 "--source must be auto, site or github" ;; esac
SITE="${SITE%/}"
if [ -n "$RELEASE" ] || [ "$REPO" != "$DEFAULT_REPO" ]; then
  [ "$WHERE" != site ] || die 2 "--source site has only the newest release of $DEFAULT_REPO"
  WHERE=github
fi
if [ -n "$FROM_DIR" ] && [ -n "$RELEASE" ]; then die 2 "use --from-dir or --release, not both"; fi

# ─── Dependencies ───────────────────────────────────────────────────────────
command -v node > /dev/null 2>&1 || die 2 "node is not installed"
command -v zstd > /dev/null 2>&1 || die 2 "zstd is not installed (macOS: brew install zstd; Debian/Ubuntu: apt install zstd)"
if [ -z "$FROM_DIR" ]; then command -v curl > /dev/null 2>&1 || die 2 "curl is not installed"; fi
(cd "$ROOT" && node -e 'require("better-sqlite3")') > /dev/null 2>&1 \
  || die 2 "better-sqlite3 is not installed in $ROOT (run npm install there)"
helper() { node "$HELPER" "$@"; }

# ─── Data folder, lock, staging ─────────────────────────────────────────────
mkdir -p "$DATA_DIR" 2> /dev/null || die 7 "cannot create $DATA_DIR"
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
[ -w "$DATA_DIR" ] || die 7 "$DATA_DIR is not writable"
LINK="$DATA_DIR/corpus.db"
if [ -d "$LINK" ] && [ ! -L "$LINK" ]; then die 7 "$LINK is a folder"; fi

LOCK="$DATA_DIR/.pull-corpus.lock"
if ! mkdir "$LOCK" 2> /dev/null; then
  other="$(cat "$LOCK/pid" 2> /dev/null || true)"
  if [ -n "$other" ] && kill -0 "$other" 2> /dev/null; then
    die 8 "another pull-corpus.sh (pid $other) is running on $DATA_DIR"
  fi
  log "taking over a lock left by pid ${other:-unknown}, which is not running"
  rm -f "$LOCK/pid"
  rmdir "$LOCK" 2> /dev/null || die 7 "cannot clear the stale lock $LOCK"
  mkdir "$LOCK" 2> /dev/null || die 8 "another pull-corpus.sh took the lock on $DATA_DIR"
fi
echo "$$" > "$LOCK/pid"

# Staging lives inside the data folder: same disk, so the final move is a rename. Only this
# run's own downloads go in it, and it is removed at exit (they can be downloaded again).
STAGE="$DATA_DIR/.staging-$$"
mkdir "$STAGE" || die 7 "cannot create $STAGE"
cleanup() {
  rm -rf "$STAGE"
  rm -f "$LOCK/pid"
  rmdir "$LOCK" 2> /dev/null || true
}
trap cleanup EXIT

# ─── 1. Which release ───────────────────────────────────────────────────────
api() {
  # $1 = path under /repos/OWNER/NAME, $2 = output file
  local auth=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $GITHUB_TOKEN"); fi
  curl -fsSL --retry 3 --retry-delay 5 \
    -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
    -H "User-Agent: nys-openlegislation-mcp-pull-corpus" \
    ${auth[@]+"${auth[@]}"} -o "$2" "https://api.github.com/repos/$REPO$1"
}
download() {
  # $1 = URL, $2 = output file. No token: assets of a public repository need none.
  curl -fsSL --retry 3 --retry-delay 5 -H "User-Agent: nys-openlegislation-mcp-pull-corpus" -o "$2" "$1"
}

field() { node -e 'const v=JSON.parse(process.argv[1])[process.argv[2]];process.stdout.write(v==null?"":String(v))' "$1" "$2"; }

# From data.beta.nyc. A site that is down must not hold us up for long: GitHub has the same file.
site_get() {
  # $1 = file name in the folder, $2 = output file
  curl -fsSL --retry 1 --retry-delay 2 --connect-timeout 10 --speed-limit 10000 --speed-time 30 \
    -H "User-Agent: nys-openlegislation-mcp-pull-corpus" -o "$2" "$SITE/$1"
}
SITE_TAG=""
site_look() {
  # Sets SITE_TAG to the release the site has, with its manifest in $STAGE/site-manifest.json.
  local pick
  if ! site_get latest.json "$STAGE/latest.json" 2> /dev/null; then log "$SITE did not answer"; return 1; fi
  if ! pick="$(helper site-latest "$STAGE/latest.json" 2> /dev/null)"; then log "$SITE has no usable latest.json"; return 1; fi
  if ! site_get "$(field "$pick" manifest)" "$STAGE/site-manifest.json" 2> /dev/null; then log "$SITE has no manifest for $(field "$pick" tag)"; return 1; fi
  SITE_TAG="$(field "$pick" tag)"
}
# From GitHub. Sets TAG, ZST_URL and ZST_DIGEST, with the manifest in $MANIFEST. Returns the exit
# code this script would stop with, and the reason in $WHY.
WHY=""
github_look() {
  local releases="$STAGE/releases.json" pick
  if [ -n "$RELEASE" ]; then
    if ! api "/releases/tags/$RELEASE" "$STAGE/one.json"; then WHY="could not read release $RELEASE from github.com/$REPO"; return 6; fi
    node -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],JSON.stringify([JSON.parse(fs.readFileSync(process.argv[1],"utf8"))]))' "$STAGE/one.json" "$releases"
  else
    # Every page: other data releases share the list. One page is the usual case.
    if ! api "/releases?per_page=100" "$releases"; then WHY="could not list the releases of github.com/$REPO"; return 6; fi
    local page=1
    while [ "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).length' "$releases")" = $((page * 100)) ]; do
      page=$((page + 1))
      if ! api "/releases?per_page=100&page=$page" "$STAGE/page.json"; then WHY="could not list the releases of github.com/$REPO"; return 6; fi
      node -e 'const fs=require("fs"),[a,b]=process.argv.slice(1).map((f)=>JSON.parse(fs.readFileSync(f,"utf8")));fs.writeFileSync(process.argv[1],JSON.stringify(a.concat(b)))' "$releases" "$STAGE/page.json"
    done
  fi
  if ! pick="$(helper latest-release "$releases")"; then
    WHY="no published corpus-* release with a manifest.json and a .db.zst in github.com/$REPO${RELEASE:+ (tag $RELEASE)}"; return 3
  fi
  if ! download "$(field "$pick" manifest_url)" "$MANIFEST"; then WHY="could not download manifest.json of $(field "$pick" tag)"; return 6; fi
  TAG="$(field "$pick" tag)"
  ZST_URL="$(field "$pick" zst_url)"
  ZST_DIGEST="$(field "$pick" zst_digest)"
  log "newest release: $TAG (published $(field "$pick" published_at))"
}

MANIFEST="$STAGE/manifest.json"
SOURCE=""
TAG=""
ZST_URL=""
ZST_DIGEST=""
if [ -n "$FROM_DIR" ]; then
  [ -f "$FROM_DIR/manifest.json" ] || die 3 "no manifest.json in $FROM_DIR"
  cp "$FROM_DIR/manifest.json" "$MANIFEST" || die 7 "cannot copy the manifest"
  SOURCE="$FROM_DIR"
else
  if [ "$WHERE" != github ]; then site_look || true; fi
  if [ "$WHERE" = site ]; then
    [ -n "$SITE_TAG" ] || die 6 "could not read the newest release from $SITE"
  else
    set +e
    github_look
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      [ -n "$SITE_TAG" ] || die "$rc" "$WHY"
      log "$WHY; using $SITE"
    elif [ -n "$SITE_TAG" ] && [ "$SITE_TAG" != "$TAG" ]; then
      log "$SITE has $SITE_TAG, not the newest; using GitHub"
      SITE_TAG=""
    fi
  fi
  if [ -z "$ZST_URL" ]; then # only the site answered
    TAG="$SITE_TAG"
    mv "$STAGE/site-manifest.json" "$MANIFEST" || die 7 "cannot move the manifest"
    log "newest release on $SITE: $TAG"
  fi
fi

mget() { helper manifest-get "$MANIFEST" "$1"; }
BUILD_ID="$(mget build_id 2> /dev/null)" || die 1 "manifest.json has no build_id"
ZST_NAME="$(mget files.compressed.name 2> /dev/null)" || die 1 "manifest.json has no files.compressed.name"
ZST_SHA="$(mget files.compressed.sha256 2> /dev/null)" || die 1 "manifest.json has no files.compressed.sha256"
RAW_SHA="$(mget files.raw.sha256 2> /dev/null)" || die 1 "manifest.json has no files.raw.sha256"
# A second build on the same day and commit adds "-2", "-3"... (#148; BUILD_ID in corpus-release.js).
BUILD_ID_RE='^corpus-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9a-f]{7}(-([2-9]|[1-9][0-9]+))?$'
[[ "$BUILD_ID" =~ $BUILD_ID_RE ]] || die 1 "manifest build_id '$BUILD_ID' is not corpus-YYYY-MM-DD-<sha7>[-N]"
if [ -n "${TAG:-}" ] && [ "$TAG" != "$BUILD_ID" ]; then die 1 "release $TAG carries a manifest for $BUILD_ID"; fi
case "$ZST_NAME" in */*|.*|'') die 1 "manifest compressed file name '$ZST_NAME' is not a plain name" ;; esac
if [ -n "${ZST_DIGEST:-}" ] && [ "$ZST_DIGEST" != "$ZST_SHA" ]; then die 1 "GitHub's digest of $ZST_NAME is not the manifest's SHA-256"; fi
# Without a time we cannot tell which of two builds of one day is newer (#232).
CREATED="$(mget created_at 2> /dev/null)" || die 1 "manifest.json has no created_at"
CREATED_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
[[ "$CREATED" =~ $CREATED_RE ]] || die 1 "manifest created_at '$CREATED' is not a time with its offset"
log "build: $BUILD_ID (created $CREATED)"

# ─── 2. Newer than what is in place? Fresh? ─────────────────────────────────
set +e
NEWER="$(helper check-newer "$MANIFEST" "$LINK")"
rc=$?
set -e
case "$rc" in
  0) ;;
  10) log "$BUILD_ID is already in place; nothing to do"; exit 0 ;;
  4) die 4 "$BUILD_ID is older than the corpus in place ($(helper current-build "$LINK")); nothing changed" ;;
  *) die 1 "could not compare $BUILD_ID with the corpus in place ($NEWER)" ;;
esac

if [ -f "$FRESHNESS" ]; then
  set +e
  node "$FRESHNESS" --manifest "$MANIFEST"
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if [ "$ALLOW_STALE" -eq 1 ]; then
      log "WARNING $BUILD_ID failed the freshness check; installing anyway (--allow-stale)"
    else
      die 5 "$BUILD_ID failed the freshness check; nothing changed (--allow-stale to install it anyway)"
    fi
  fi
else
  log "no scripts/check-freshness.js in this clone; skipping the freshness check"
fi

# ─── 3. Download, check, decompress, check ──────────────────────────────────
sha256() { node -e 'const h=require("crypto").createHash("sha256");require("fs").createReadStream(process.argv[1]).on("data",d=>h.update(d)).on("end",()=>process.stdout.write(h.digest("hex"))).on("error",e=>{console.error(e.message);process.exit(1)})' "$1"; }

ZST="$STAGE/$ZST_NAME"
if [ -n "$SOURCE" ]; then
  [ -f "$SOURCE/$ZST_NAME" ] || die 3 "no $ZST_NAME in $SOURCE"
  cp "$SOURCE/$ZST_NAME" "$ZST" || die 7 "cannot copy $ZST_NAME into $STAGE"
else
  got=""
  if [ -n "$SITE_TAG" ]; then
    log "downloading $ZST_NAME from $SITE"
    if ! site_get "$ZST_NAME" "$ZST"; then
      [ -n "$ZST_URL" ] || die 6 "could not download $ZST_NAME from $SITE, and GitHub did not answer"
      log "that did not work; using GitHub"
    else
      got="$(sha256 "$ZST")" || die 7 "cannot read $ZST"
      if [ "$got" != "$ZST_SHA" ] && [ -n "$ZST_URL" ]; then
        log "the file from $SITE does not match its SHA-256; using GitHub"
        got=""
      fi
    fi
  fi
  if [ -z "$got" ]; then
    log "downloading $ZST_NAME from GitHub"
    download "$ZST_URL" "$ZST" || die 6 "could not download $ZST_NAME"
  fi
fi

got="$(sha256 "$ZST")" || die 7 "cannot read $ZST"
[ "$got" = "$ZST_SHA" ] || die 1 "$ZST_NAME has SHA-256 $got, the manifest says $ZST_SHA; nothing changed"
log "compressed file matches its SHA-256"

RAW="$STAGE/$BUILD_ID.db"
zstd -d -q --long=27 -o "$RAW" "$ZST" || die 1 "zstd could not decompress $ZST_NAME"
got="$(sha256 "$RAW")" || die 7 "cannot read $RAW"
[ "$got" = "$RAW_SHA" ] || die 1 "the decompressed corpus has SHA-256 $got, the manifest says $RAW_SHA; nothing changed"
log "decompressed corpus matches its SHA-256"

helper quick-check "$RAW" || die 1 "PRAGMA quick_check failed on $BUILD_ID; nothing changed"
log "quick_check ok"
helper serves "$RAW" || die 1 "the server cannot read $BUILD_ID; nothing changed"
inside="$(helper current-build "$RAW")"
case "$inside" in *"\"build_id\":\"$BUILD_ID\""*) ;; *) die 1 "the corpus inside says $inside, not $BUILD_ID" ;; esac

if [ "$DRY_RUN" -eq 1 ]; then
  log "dry run: $BUILD_ID passed every check; corpus.db not touched"
  exit 0
fi

# ─── 4. Save and swap ───────────────────────────────────────────────────────
TARGET_NAME="$BUILD_ID.db"
TARGET="$DATA_DIR/$TARGET_NAME"
REUSE=0
if [ -e "$TARGET" ]; then
  # Already downloaded once (corpus.db was rolled back since): use it only if it is the same file.
  [ "$(sha256 "$TARGET")" = "$RAW_SHA" ] || die 7 "$TARGET exists and is not this build's file; move it away and run again"
  REUSE=1
fi
TRASH="$DATA_DIR/.trash"
STAMP="$(date +%Y-%m-%d)"

# What corpus.db points at now, kept as the rollback copy.
PREVIOUS=""
if [ -L "$LINK" ]; then
  PREVIOUS="$(basename "$(readlink "$LINK")")"
elif [ -f "$LINK" ]; then
  # First run: a hand-built corpus.db. Move it (and any -wal/-shm, which belong to it) aside.
  legacy="corpus-legacy-$STAMP.db"
  n=1
  while [ -e "$DATA_DIR/$legacy" ]; do legacy="corpus-legacy-$STAMP-$n.db"; n=$((n + 1)); done
  for ext in -wal -shm; do
    if [ -e "$LINK$ext" ]; then mv "$LINK$ext" "$DATA_DIR/$legacy$ext" || die 7 "cannot move $LINK$ext"; fi
  done
  mv "$LINK" "$DATA_DIR/$legacy" || die 7 "cannot move $LINK to $legacy"
  log "moved the existing corpus.db (a regular file) to $legacy"
  PREVIOUS="$legacy"
fi

if [ "$REUSE" -eq 0 ]; then
  mv "$RAW" "$TARGET" || die 7 "cannot move the new corpus into $DATA_DIR"
else
  log "$TARGET_NAME is already in $DATA_DIR with the same SHA-256; using it"
fi
cp "$MANIFEST" "$DATA_DIR/$BUILD_ID.manifest.json" || die 7 "cannot save the manifest"
# --checked: quick_check passed above on these very bytes (renamed on one disk, or the same SHA-256).
helper swap "$LINK" "$TARGET_NAME" --checked || die 7 "could not point corpus.db at $TARGET_NAME"
log "corpus.db -> $TARGET_NAME"

# ─── 5. Keep the previous file; move older ones to .trash/ ──────────────────
for f in "$DATA_DIR"/corpus-*.db; do
  [ -e "$f" ] || continue
  name="$(basename "$f")"
  if [ "$name" = "$TARGET_NAME" ] || [ "$name" = "$PREVIOUS" ]; then continue; fi
  mkdir -p "$TRASH" || die 7 "cannot create $TRASH"
  for extra in "$f" "$f-wal" "$f-shm" "${f%.db}.manifest.json"; do
    if [ -e "$extra" ]; then
      dest="$TRASH/$(basename "$extra")"
      [ ! -e "$dest" ] || dest="$TRASH/$(basename "$extra").$$"
      mv "$extra" "$dest" || die 7 "cannot move $extra to $TRASH"
    fi
  done
  log "moved $name to .trash/"
done
if [ -d "$TRASH" ]; then
  log ".trash/ holds $(du -sh "$TRASH" | cut -f1); empty it when you no longer need those copies"
fi
[ -z "$PREVIOUS" ] || log "previous corpus kept for rollback: $PREVIOUS"
log "installed $BUILD_ID"
