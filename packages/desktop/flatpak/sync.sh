#!/bin/sh
# Merges upstream Paseo into the current branch, then rebuilds the Flatpak.
# Usage: sync.sh [--no-build] [upstream-ref]    (default ref: main; a release tag also works)
set -eu

build=1
if [ "${1-}" = --no-build ]; then
  build=0
  shift
fi
ref=${1:-main}
root=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"

[ -z "$(git status --porcelain)" ] || { echo "Commit or stash your changes first." >&2; exit 1; }
git fetch https://github.com/getpaseo/paseo "$ref"
git merge --no-edit FETCH_HEAD
[ "$build" = 1 ] || exit 0

npm ci
npm run build:desktop -- --linux dir --x64 --publish never
packages/desktop/flatpak/build.sh
