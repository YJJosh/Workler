#!/bin/sh
# Rewrites scripts/binary-node-sha256 for the version in scripts/binary-node-version: downloads the official
# archives from nodejs.org, checks each against that release's SHASUMS256.txt and hashes the `node` inside.
# Run it after raising the version, then commit both files. Needs curl, tar with xz support and sha256sum or shasum.
set -eu

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
version=$(cat "$here/binary-node-version")
base="https://nodejs.org/dist/v$version"

fail() {
  printf 'update-binary-node-sha256: %s\n' "$*" >&2
  exit 1
}

fetch() {
  curl -fsSL --proto '=https' --tlsv1.2 -o "$1" "$base/$1" || fail "could not download $base/$1"
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Prints the one checksum SHASUMS256.txt lists for exactly this name.
listed() {
  awk -v name="$1" '$2 == name { print $1; found++ } END { if (found != 1) exit 1 }' SHASUMS256.txt ||
    fail "SHASUMS256.txt needs exactly one entry for $1"
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
fetch SHASUMS256.txt
{
  sed -n '/^#/p' "$here/binary-node-sha256"
  for pair in darwin-arm64:tar.gz darwin-x64:tar.gz linux-x64:tar.xz linux-arm64:tar.xz; do
    target=${pair%%:*}
    folder="node-v$version-$target"
    file="$folder.${pair#*:}"
    expected=$(listed "$file")
    fetch "$file"
    [ "$(sha256 "$file")" = "$expected" ] || fail "checksum mismatch for $file"
    tar -xf "$file" "$folder/bin/node"
    printf '%s  %s\n' "$(sha256 "$folder/bin/node")" "$target"
  done
  # The Windows executable is listed on its own, outside any archive.
  windows=$(listed win-x64/node.exe)
  printf '%s  %s\n' "$windows" windows-x64
} > binary-node-sha256
cp binary-node-sha256 "$here/binary-node-sha256"
echo "wrote scripts/binary-node-sha256 for Node.js $version"
