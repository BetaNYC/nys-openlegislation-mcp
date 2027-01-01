#!/usr/bin/env bash
# scripts/pull-machine-transcripts.sh
#
# Load BetaNYC's newest machine transcripts into a corpus being built (#192). They are published
# as `mt-YYYY-MM-DD-<sha7>` data releases on this public repository, so this needs no API key.
#
#   1. Ask the GitHub API for the newest published, non-draft release with an mt-* tag. Every page
#      is read: corpus-* releases come several times a day, so the newest mt-* can be far down.
#   2. Download machine-transcripts.tar.gz and machine-transcripts.tar.gz.sha256; check the SHA-256.
#   3. Untar into a temporary folder: one folder, named as the tag (the generation).
#   4. Run scripts/import-machine-transcripts.js on it. The importer checks every file against the
#      generation's own manifest and refuses a generation older than the one already in the corpus.
#
# Usage:
#   scripts/pull-machine-transcripts.sh --db CORPUS.db [--repo OWNER/NAME] [--from-dir DIR]
#
#   --db FILE          The corpus to write. Required, and it must exist: never a server's live copy.
#   --repo OWNER/NAME  Repository to read releases from (default BetaNYC/nys-openlegislation-mcp).
#   --from-dir DIR     Take the two files from a local folder instead of GitHub (tests, and trying
#                      a generation before it is published).
#
# Needs: bash, node with better-sqlite3 (npm install in this clone), tar, and curl unless
# --from-dir. GITHUB_TOKEN, if set, is sent to the GitHub API only; it is never printed.
#
# Exit codes:
#   0  imported, or already in the corpus, or no mt-* release has been published
#   1  some files were rejected; the rest were imported
#   2  usage error or a missing dependency
#   3  the generation was refused, or a check failed; nothing was written
#   6  a download failed; nothing was written

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO="BetaNYC/nys-openlegislation-mcp"
DB=""
FROM_DIR=""
NAME="machine-transcripts.tar.gz"
log() { echo "pull-machine-transcripts: $*"; }
die() { local rc="$1"; shift; echo "pull-machine-transcripts: $*" >&2; exit "$rc"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --db) [ $# -ge 2 ] || die 2 "--db needs a file"; DB="$2"; shift 2 ;;
    --repo) [ $# -ge 2 ] || die 2 "--repo needs OWNER/NAME"; REPO="$2"; shift 2 ;;
    --from-dir) [ $# -ge 2 ] || die 2 "--from-dir needs a folder"; FROM_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo/p' "$0" | sed -e '$d' -e 's/^# \{0,1\}//'; exit 0 ;;
    *) die 2 "unknown option '$1' (try --help)" ;;
  esac
done
[ -n "$DB" ] || die 2 "--db is required (there is no default database)"
[ -f "$DB" ] || die 2 "no database at $DB"
case "$REPO" in */*) ;; *) die 2 "--repo must be OWNER/NAME" ;; esac
command -v node > /dev/null 2>&1 || die 2 "node is not installed"
if [ -z "$FROM_DIR" ]; then command -v curl > /dev/null 2>&1 || die 2 "curl is not installed"; fi

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/pull-mt.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
AGENT="nys-openlegislation-mcp-pull-machine-transcripts"

TAG=""
if [ -n "$FROM_DIR" ]; then
  for f in "$NAME" "$NAME.sha256"; do
    [ -f "$FROM_DIR/$f" ] || die 3 "no $f in $FROM_DIR"
    cp "$FROM_DIR/$f" "$STAGE/$f"
  done
else
  auth=()
  if [ -n "${GITHUB_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $GITHUB_TOKEN"); fi
  pages=()
  while :; do
    pages+=("$STAGE/releases-$((${#pages[@]} + 1)).json")
    curl -fsSL --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 5 -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" -H "User-Agent: $AGENT" ${auth[@]+"${auth[@]}"} \
      -o "${pages[${#pages[@]} - 1]}" "https://api.github.com/repos/$REPO/releases?per_page=100&page=${#pages[@]}" \
      || die 6 "could not list the releases of github.com/$REPO"
    n="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).length' "${pages[${#pages[@]} - 1]}")" \
      || die 6 "could not read the release list of github.com/$REPO"
    if [ "$n" != 100 ]; then break; fi
  done
  PICK="$(node -e '
    const [name, ...files] = process.argv.slice(1);
    const all = files.flatMap((f) => JSON.parse(require("fs").readFileSync(f, "utf8")));
    const url = (r, n) => (r.assets ?? []).find((a) => a.name === n)?.browser_download_url;
    const r = all.filter((x) => !x.draft && !x.prerelease && /^mt-\d{4}-\d{2}-\d{2}-[0-9a-f]{7}(-\d+)?$/.test(x.tag_name))
      .sort((a, b) => b.published_at.localeCompare(a.published_at))[0];
    if (r) console.log([r.tag_name, url(r, name) ?? "-", url(r, name + ".sha256") ?? "-"].join("\n"));
  ' "$NAME" "${pages[@]}")" || die 6 "could not read the release list of github.com/$REPO"
  if [ -z "$PICK" ]; then log "no mt-* release in github.com/$REPO; nothing to import"; exit 0; fi
  { read -r TAG; read -r URL; read -r SHA_URL; } <<< "$PICK"
  if [ "$URL" = "-" ] || [ "$SHA_URL" = "-" ]; then die 3 "release $TAG has no $NAME with its .sha256"; fi
  log "newest machine transcripts: $TAG"
  curl -fsSL --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 5 -H "User-Agent: $AGENT" -o "$STAGE/$NAME" "$URL" || die 6 "could not download $NAME of $TAG"
  curl -fsSL --connect-timeout 20 --max-time 300 --retry 3 --retry-delay 5 -H "User-Agent: $AGENT" -o "$STAGE/$NAME.sha256" "$SHA_URL" || die 6 "could not download $NAME.sha256 of $TAG"
fi

want="$(cut -c1-64 "$STAGE/$NAME.sha256" | head -n 1)"
got="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$STAGE/$NAME")"
[ "$got" = "$want" ] || die 3 "$NAME has SHA-256 $got, not $want; nothing was written"

mkdir "$STAGE/out"
# A tarball made on a Mac can carry a hidden ._ twin of every file. Mac tar hides them; GNU tar,
# which the nightly build uses, writes them out, and the importer would refuse them.
tar --exclude='._*' -xzf "$STAGE/$NAME" -C "$STAGE/out" || die 3 "$NAME could not be unpacked; nothing was written"
shopt -s nullglob dotglob
found=("$STAGE/out"/*)
if [ "${#found[@]}" -ne 1 ] || [ ! -f "${found[0]}/manifest.json" ]; then die 3 "$NAME must hold one generation folder with a manifest.json"; fi
GEN="$(basename "${found[0]}")"
if [ -n "$TAG" ] && [ "$TAG" != "$GEN" ]; then die 3 "release $TAG holds generation $GEN; nothing was written"; fi

rc=0
node "$ROOT/scripts/import-machine-transcripts.js" "--db=$DB" "--dir=${found[0]}" || rc=$?
exit "$rc"
