#!/bin/sh
# Installs the standalone workler executable (no Node.js needed) from GitHub Releases on macOS or Linux:
#   curl -fsSL https://github.com/YJJosh/Workler/releases/latest/download/install.sh | sh
# WORKLER_VERSION pins a release (e.g. 0.6.0); WORKLER_INSTALL_DIR replaces ~/.local/bin.
# Everything runs inside main, so a download cut short cannot run half a script.

set -eu

REPO=YJJosh/Workler

say() {
  printf '%s\n' "$*"
}

fail() {
  printf 'workler install: %s\n' "$*" >&2
  exit 1
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto "$protocols" -o "$2" "$1" || fail "could not download $1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1" || fail "could not download $1"
  else
    fail "curl or wget is needed to download workler"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | cut -d ' ' -f 1
  else
    fail "sha256sum or shasum is needed to verify the download"
  fi
}

detect_target() {
  case "$(uname -s)" in
    Darwin) os=darwin ;;
    Linux) os=linux ;;
    MINGW* | MSYS* | CYGWIN*) fail "on Windows, run in PowerShell: irm https://github.com/$REPO/releases/latest/download/install.ps1 | iex" ;;
    *) fail "no standalone build for $(uname -s); install with npm instead: npm install -g workler" ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch=x64 ;;
    arm64 | aarch64) arch=arm64 ;;
    *) fail "no standalone build for $(uname -m); install with npm instead: npm install -g workler" ;;
  esac
  # A shell under Rosetta reports x86_64 on Apple silicon; the native build is faster.
  if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
    arch=arm64
  fi
  if [ "$os" = linux ] && { ls /lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; }; then
    fail "the standalone build needs glibc and this system uses musl (Alpine?); install with npm instead: apk add nodejs npm && npm install -g workler"
  fi
}

main() {
  detect_target
  version=${WORKLER_VERSION:-}
  version=${version#v}
  # GitHub downloads, redirects included, stay on HTTPS. WORKLER_DOWNLOAD_BASE (a mirror, or a local test server)
  # may use plain HTTP; the checksum file then comes from the same place.
  protocols='=https'
  if [ -n "${WORKLER_DOWNLOAD_BASE:-}" ]; then
    base=${WORKLER_DOWNLOAD_BASE%/}
    protocols='=https,http'
  elif [ -n "$version" ]; then
    case "$version" in
      *[!0-9A-Za-z.-]*) fail "WORKLER_VERSION=$version is not a version such as 0.6.0" ;;
    esac
    base="https://github.com/$REPO/releases/download/v$version"
  else
    base="https://github.com/$REPO/releases/latest/download"
  fi
  dir=${WORKLER_INSTALL_DIR:-$HOME/.local/bin}
  archive="workler-$os-$arch.tar.gz"

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT
  say "downloading $base/$archive"
  download "$base/$archive" "$tmp/$archive"
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS"

  expected=$(awk -v name="$archive" '$2 == name || $2 == "*" name { print $1 }' "$tmp/SHA256SUMS")
  [ -n "$expected" ] || fail "SHA256SUMS has no entry for $archive"
  [ "$(printf '%s\n' "$expected" | wc -l | tr -d ' ')" = 1 ] || fail "SHA256SUMS has more than one entry for $archive"
  actual=$(sha256 "$tmp/$archive")
  [ "$actual" = "$expected" ] || fail "checksum mismatch for $archive: expected $expected, got $actual"
  say "verified sha256 $actual"

  mkdir -p "$tmp/x"
  tar -xzf "$tmp/$archive" -C "$tmp/x" workler
  mkdir -p "$dir"
  # Copy beside the target, then rename: a running workler keeps its old file and the swap is atomic.
  cp "$tmp/x/workler" "$dir/.workler.install.$$"
  chmod 755 "$dir/.workler.install.$$"
  mv -f "$dir/.workler.install.$$" "$dir/workler"

  installed=$("$dir/workler" --version) || fail "the installed $dir/workler does not run"
  say "installed workler $installed to $dir/workler"

  case ":$PATH:" in
    *":$dir:"*) ;;
    *) say "add $dir to your PATH, for example in ~/.profile:  export PATH=\"$dir:\$PATH\"" ;;
  esac
  first=$(command -v workler 2>/dev/null || true)
  if [ -n "$first" ] && [ "$first" != "$dir/workler" ]; then
    say "note: $first comes first on your PATH (an npm install?), so \`workler\` runs that one"
  fi
  command -v git >/dev/null 2>&1 || say "note: workler needs git, which is not on your PATH"
}

main "$@"
