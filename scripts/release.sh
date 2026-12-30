#!/usr/bin/env bash
# Cut a release by tagging main. The tag is the version; main's manifest keeps the placeholder 0.0.0.
# Pushing the tag starts .github/workflows/release.yml, which writes the version into the manifest,
# signs the add-on on AMO, publishes a GitHub Release, and adds the version to updates.json on gh-pages.
#   scripts/release.sh 0.5.0          # tag locally, then print the push command
#   scripts/release.sh 0.5.0 --push   # also push the tag
#   scripts/release.sh auto --push    # pick the version from commits since the last stable tag
#                                     # (also patch, minor or major)
#   scripts/release.sh preview --push # a preview, X.Y.Z.N, for the people who installed one
#   scripts/release.sh auto --from v0.4.0.2 --push
#                                     # promote a preview: a stable version of the same commit
set -euo pipefail
cd "$(dirname "$0")/.."

version="${1:?Usage: scripts/release.sh X.Y.Z|auto|patch|minor|major|preview [--from vX.Y.Z.N] [--push]}"
shift
push=""
from=""
while [ $# -gt 0 ]; do
  case "$1" in
    --push) push=1 ;;
    --from)
      from="${2:?--from needs the tag of a preview, such as v0.4.0.2}"
      shift
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

branch="$(git symbolic-ref --short HEAD)"
if [ "$branch" != "main" ]; then
  echo "Release from main (currently on $branch)." >&2
  exit 1
fi
git fetch --quiet --tags origin main
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]; then
  echo "Local main differs from origin/main. Pull or push first." >&2
  exit 1
fi
commit="$(git rev-parse HEAD)"
if [ -n "$from" ]; then
  case "$version" in
    preview | *.*.*.*)
      echo "$from already is a preview of that commit. Use --from only for a stable version." >&2
      exit 1
      ;;
  esac
  node scripts/release.js verify-promotion "$from" >/dev/null
  if ! commit="$(git rev-parse --quiet --verify "refs/tags/$from^{commit}")"; then
    echo "There is no tag $from." >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "$commit" HEAD; then
    echo "$from is not on main." >&2
    exit 1
  fi
fi
case "$version" in
  auto | patch | minor | major | preview) version="$(node scripts/release.js next-version "$version" "$commit")" ;;
esac
if git rev-parse --quiet --verify "refs/tags/v$version" >/dev/null; then
  echo "Tag v$version already exists." >&2
  exit 1
fi
node scripts/release.js verify-tag "v$version" >/dev/null
# Before the tag, which can't be moved: a release without its own notes stops here.
node scripts/release.js notes "v$version" "$commit" >/dev/null
echo "Releasing $version${from:+, the same commit as $from}"

git tag -a "v$version" -m "Context Tree $version" "$commit"
if [ -n "$push" ]; then
  git push origin "refs/tags/v$version"
else
  echo "Tagged v$version. Publish it with: git push origin v$version"
fi
