#!/bin/sh
# Runs a standalone workler executable through every command on a real Git repository, with no Node.js on PATH.
# Usage: binary-smoke.sh <path-to-workler> <expected-version>. Needs git and a POSIX shell (Git Bash on Windows).
set -eu

# Absolute, because the script changes folders.
case $1 in
  /* | [A-Za-z]:*) bin=$1 ;;
  *) bin=$PWD/$1 ;;
esac
expected=$2

fail() {
  echo "binary-smoke: $*" >&2
  exit 1
}

if command -v node >/dev/null 2>&1; then
  fail "node is on PATH ($(command -v node)); run this where Node.js is not installed"
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export GIT_AUTHOR_NAME=smoke GIT_AUTHOR_EMAIL=smoke@example.invalid
export GIT_COMMITTER_NAME=smoke GIT_COMMITTER_EMAIL=smoke@example.invalid

version=$("$bin" --version)
[ "$version" = "$expected" ] || fail "--version printed '$version', expected '$expected'"
"$bin" -v >/dev/null
[ "$(NODE_OPTIONS='--require /no-such-workler-preload.cjs' "$bin" --version)" = "$expected" ] || fail "the executable reads NODE_OPTIONS"
"$bin" help | grep -q "^workler $expected" || fail "help does not name version $expected"
"$bin" add --help | grep -q '^usage: workler add' || fail "add --help printed no usage"
# shellcheck disable=SC2016 # the literal text shell-init prints
"$bin" shell-init | grep -q 'dest="$(workler path -- "$1")"' || fail "shell-init does not call the executable as workler"

git init -q -b main "$work/fresh"
(cd "$work/fresh" && "$bin" init >/dev/null)
[ -f "$work/fresh/.workler" ] || fail "init did not write .workler"

git init -q --bare -b main "$work/origin.git"
git init -q -b main "$work/proj"
cd "$work/proj"
echo hello > README.md
# No spaces around > : cmd.exe, the setup shell on Windows, would write them into the file.
printf 'copy .env\nlink shared\nsetup echo setup-ran>setup-marker\n' > .workler
git add -A
git commit -qm init
git remote add origin "$work/origin.git"
git push -q -u origin main
echo SECRET=1 > .env
mkdir shared
echo data > shared/file.txt
printf '.env\nshared/\nsetup-marker\n.workspaces/\n' >> .git/info/exclude

"$bin" add feat
ws=$("$bin" path feat)
[ -f "$ws/.env" ] || fail "copy rule did not copy .env"
[ -f "$ws/shared/file.txt" ] || fail "link rule did not link shared/"
grep -q setup-ran "$ws/setup-marker" || fail "setup command did not run"
"$bin" list | grep -q '^feat ' || fail "list does not show feat"
"$bin" status >/dev/null
"$bin" apply feat >/dev/null
"$bin" setup feat >/dev/null
"$bin" fetch >/dev/null
"$bin" sync >/dev/null
"$bin" branch-sync >/dev/null
"$bin" add other --dry-run >/dev/null
[ ! -e .workspaces/other ] || fail "--dry-run created a workspace"

# A workspace with an unpushed commit must be refused without --force.
(cd "$ws" && echo change > change.txt && git add change.txt && git commit -qm change)
git -C "$ws" reset -q --hard HEAD~1
if "$bin" remove feat >/dev/null 2>&1; then
  fail "remove deleted a workspace whose commit is only in its reflog"
fi
"$bin" remove feat --force >/dev/null
[ ! -e "$ws" ] || fail "remove --force left $ws"

if "$bin" no-such-command >/dev/null 2>&1; then
  fail "an unknown command exited 0"
fi
echo "binary-smoke: workler $version passed"
