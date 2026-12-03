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
    curl -fsSL --proto "$protocols" --proto-redir =https -o "$2" "$1" || fail "could not download $1"
  elif command -v wget >/dev/null 2>&1; then
    # BusyBox wget downloads over TLS without checking the server's certificate.
    case "$1" in
      https://*) case "$(wget --help 2>&1)" in
          *BusyBox*) fail "BusyBox wget does not check TLS certificates; install curl and run this again" ;;
        esac ;;
    esac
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
  # The libc in use, not one merely installed: a glibc system can carry musl for cross-builds.
  if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
    fail "the standalone build needs glibc and this system uses musl (Alpine?); install with npm instead: apk add nodejs npm && npm install -g workler"
  fi
}

main() {
  detect_target
  version=${WORKLER_VERSION:-}
  version=${version#v}
  if [ -n "${WORKLER_VERSION:-}" ] && [ -z "$version" ]; then
    fail "WORKLER_VERSION=$WORKLER_VERSION is not a version such as 0.6.0"
  fi
  # With curl, downloads, redirects included, stay on HTTPS. The checksum file comes from the same place as the
  # archive, so plain HTTP is only for a test server on this machine.
  protocols='=https'
  if [ -n "${WORKLER_DOWNLOAD_BASE:-}" ]; then
    base=${WORKLER_DOWNLOAD_BASE%/}
    case "$base" in
      https://*) ;;
      http://*)
        authority=${base#http://}
        authority=${authority%%/*}
        # Only a loopback name and a port: anything more (such as an @) could turn the name into a user name.
        case "$authority" in
          127.0.0.1 | localhost) ;;
          127.0.0.1:* | localhost:*)
            case "${authority#*:}" in
              '' | *[!0-9]*) fail "WORKLER_DOWNLOAD_BASE=$base must be an https:// URL" ;;
            esac
            ;;
          *) fail "WORKLER_DOWNLOAD_BASE=$base must be an https:// URL" ;;
        esac
        protocols='=https,http'
        ;;
      *) fail "WORKLER_DOWNLOAD_BASE=$base must be an https:// URL" ;;
    esac
  elif [ -n "$version" ]; then
    case "$version" in
      *[!0-9A-Za-z.-]*) fail "WORKLER_VERSION=$version is not a version such as 0.6.0" ;;
    esac
    base="https://github.com/$REPO/releases/download/v$version"
  else
    base="https://github.com/$REPO/releases/latest/download"
  fi
  # sudo on macOS keeps the caller's HOME: root would own ~/.local there and run a file from a folder the user controls.
  # Only under sudo or doas: root in a CI container often has a HOME made by another user, on purpose.
  # shellcheck disable=SC3067 # -O is not in POSIX; dash, bash, ksh and BusyBox ash have it
  if [ -z "${WORKLER_INSTALL_DIR:-}" ] && [ -n "${SUDO_USER:-}${DOAS_USER:-}" ] && [ "$(id -u)" = 0 ] && [ -d "$HOME" ] && ! [ -O "$HOME" ]; then
    fail "running as root, but $HOME belongs to another user; run this without sudo, or set WORKLER_INSTALL_DIR to a folder such as /usr/local/bin"
  fi
  dir=${WORKLER_INSTALL_DIR:-$HOME/.local/bin}
  archive="workler-$os-$arch.tar.gz"

  tmp=$(mktemp -d)
  stage_dir=
  trap 'rm -rf "$tmp" ${stage_dir:+"$stage_dir"}' EXIT
  # dash runs the EXIT trap only for signals that are trapped.
  trap 'exit 130' HUP INT PIPE TERM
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
  if [ -L "$dir/workler" ]; then
    fail "$dir/workler is a link (an npm install?); remove it or choose another folder with WORKLER_INSTALL_DIR"
  fi
  if [ -d "$dir/workler" ]; then
    fail "$dir/workler is a folder; remove it or choose another folder with WORKLER_INSTALL_DIR"
  fi
  mkdir -p -- "$dir"
  # An inherited CDPATH would make cd print the folder too.
  dir=$(CDPATH='' cd -- "$dir" && pwd)
  # Staged beside the target and run before the rename: a build that cannot start here leaves the old one in place,
  # and a running workler keeps its old file. In a new private folder, so cp cannot follow a link planted under a
  # guessable name.
  stage_dir=$(mktemp -d "$dir/.workler.install.XXXXXX")
  staged="$stage_dir/workler"
  cp "$tmp/x/workler" "$staged"
  chmod 755 "$staged"
  if ! installed=$("$staged" --version); then
    fail "the downloaded workler does not run on this system; the existing installation, if any, is unchanged"
  fi
  mv -f "$staged" "$dir/workler"
  rmdir "$stage_dir"
  stage_dir=
  say "installed workler $installed to $dir/workler"

  # By file identity, so /tmp vs /private/tmp, a trailing / or a relative entry still match.
  on_path=
  set -f
  old_ifs=$IFS
  IFS=:
  for entry in $PATH; do
    if [ -n "$entry" ] && [ "$entry" -ef "$dir" ]; then
      on_path=1
    fi
  done
  IFS=$old_ifs
  set +f
  if [ -z "$on_path" ]; then
    # shellcheck disable=SC2088 # shown to the user, not expanded
    case "${SHELL:-}" in
      */zsh) profile='~/.zshrc' ;;
      # Terminal on macOS starts login shells, which read ~/.bash_profile, not ~/.bashrc.
      */bash) if [ "$os" = darwin ]; then profile='~/.bash_profile'; else profile='~/.bashrc'; fi ;;
      */fish) profile='' ;;
      *) profile='~/.profile' ;;
    esac
    # Single-quoted for the shell the line is pasted into, so a folder name holding $( ) or ` stays text.
    quoted=$(printf '%s' "$dir" | sed "s/'/'\\\\''/g")
    if [ -n "$profile" ]; then
      say "add $dir to your PATH: add this line to $profile and open a new terminal:"
      say "  export PATH='$quoted':\"\$PATH\""
    else
      say "add $dir to your PATH: fish_add_path '$quoted'"
    fi
  fi
  first=$(command -v workler 2>/dev/null || true)
  if [ -n "$first" ] && ! [ "$first" -ef "$dir/workler" ]; then
    say "note: $first comes first on your PATH (an npm install?), so \`workler\` runs that one"
  fi
  command -v git >/dev/null 2>&1 || say "note: workler needs git, which is not on your PATH"
}

main "$@"
