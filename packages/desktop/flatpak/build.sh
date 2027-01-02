#!/bin/sh
# Packages an unpacked Linux build of Paseo Desktop as a Flatpak bundle.
# Usage: build.sh [linux-unpacked-dir] [output.flatpak]
set -eu

here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
unpacked=${1:-$here/../release/linux-unpacked}
output=${2:-$here/out/paseo.flatpak}
icon=${PASEO_ICON:-$here/../assets/icon.png}
[ -x "$unpacked/Paseo" ] || { echo "No unpacked build at $unpacked" >&2; exit 1; }

work=$here/out
rm -rf "$work/src"
mkdir -p "$work/src/stage" "$(dirname -- "$output")"
cp -a "$unpacked" "$work/src/stage/app"
cp "$here/paseo-flatpak.sh" "$here/io.github.bearyjd.Paseo.desktop" "$work/src/stage/"
cp "$icon" "$work/src/stage/icon.png"
cp "$here/io.github.bearyjd.Paseo.yml" "$work/src/"

flatpak-builder --user --force-clean --disable-rofiles-fuse \
  --state-dir="$work/state" --repo="$work/repo" "$work/build" "$work/src/io.github.bearyjd.Paseo.yml"
flatpak build-bundle "$work/repo" "$output" io.github.bearyjd.Paseo \
  --runtime-repo=https://dl.flathub.org/repo/flathub.flatpakrepo
echo "Wrote $output"
