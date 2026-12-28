import { CONFIG_FILE, LEGACY_WORKSPACES_DIR, PACKAGE_NAME, VERSION, WORKSPACES_DIR } from '../constants';

export function helpCommand(): void {
  console.log(`${PACKAGE_NAME} ${VERSION}

Usage:
  ${PACKAGE_NAME} --version | version --json
  ${PACKAGE_NAME} help [command]
  ${PACKAGE_NAME} init
  ${PACKAGE_NAME} clone [<url> [folder]] [--setup] [--dry-run] [--json]
  ${PACKAGE_NAME} add <name> [base] [--branch <branch>] [--checkout <ref>] [--target <path>]
                 [--copy-links] [--no-hardlinks] [--force] [--no-setup] [--dry-run]
  ${PACKAGE_NAME} apply [name[/<project>]] [--all] [--copy-links | --no-copy-links] [--force] [--dry-run]
  ${PACKAGE_NAME} setup [name[/<project>]]
  ${PACKAGE_NAME} list
  ${PACKAGE_NAME} path <name>[/<project>]
  ${PACKAGE_NAME} remove <name> [--target <path>] [--force]
  ${PACKAGE_NAME} shell-init
  ${PACKAGE_NAME} update [--check [--json] | --force]
  ${PACKAGE_NAME} status
  ${PACKAGE_NAME} fetch
  ${PACKAGE_NAME} sync
  ${PACKAGE_NAME} branch-sync
  ${PACKAGE_NAME} api

Flags:
  --copy-links     copy what "link" rules would symlink, so no link points back
                   into main; "apply --copy-links" converts existing links to copies
  --no-hardlinks   add only: copy Git objects instead of hardlinking main's, and
                   never share packs with the workspace on fetch or sync
  --no-copy-links  apply only: go back to symlinks (existing copies need --force)
  --dry-run        print what would be copied/linked/replaced without changing anything
  --force          add/apply: replace destinations that already exist and differ
                   remove: destructive override of file/history checks; no backup
                   update: reinstall even when this version is the latest
  --no-setup       add only: skip the "setup" commands ("setup <name>" runs them later)
  --target <path>  add: clone to <path> instead of ${WORKSPACES_DIR}/<name>
                   remove: refuse unless the workspace is at <path>
  --check          update only: report whether a newer version exists

"update" replaces the standalone binary with the latest release (npm installs
print the npm command). Once a day a terminal session may show a one-line
new-version notice on stderr; WORKLER_NO_UPDATE_CHECK=1 turns it off.

Workler does not use git worktree: it creates normal local clones under
${WORKSPACES_DIR}/ (a project that already has ${LEGACY_WORKSPACES_DIR}/ keeps using it), applies
copy/link/seed rules from an optional ${CONFIG_FILE} file (copies are clones
where the file system allows), and then runs its "setup" commands inside the
new clone ("setup pnpm install"; "setup --if-missing node_modules pnpm install"
only while that path is absent).
"apply" re-applies only the rules (a seed only fills a missing path); "setup"
re-runs only the commands.
"sync" skips repositories with uncommitted tracked changes and only fast-forwards
current branches. "branch-sync" can create branches and fast-forward non-checked-out
branches, but leaves diverged or locally advanced branches unchanged.
"remove" refuses local files AND commits not proven reachable from durable source
branches/tags or detached HEAD (all workspace refs/HEAD/reflogs are checked).
"status" shows that same history proof separately from tracked-file cleanliness.
Mirrors and remote-tracking refs do not count; unknown inspection blocks removal.
Import needed commits into durable source refs and save local files first.

A plain folder that holds several repositories becomes a project group by
listing them with "project <path>" lines in its ${CONFIG_FILE} ("${PACKAGE_NAME} init" writes
them for you). "add" there clones every listed repository into ${WORKSPACES_DIR}/<name>/
in the same layout and runs each repository's "setup" commands in its clone,
then the group's own; "path", "apply", "setup" and "status" address one member
as <name>/<path>. Each repository keeps its own ${CONFIG_FILE} and its own workspaces.
"remote <path> <url>" lines say where each project comes from. With that ${CONFIG_FILE} in a
small Git repository, "clone <url>" gets the whole group on a new machine, and "clone"
inside the group gets the newest list and the projects that are missing.

Run "${PACKAGE_NAME} init" to prepare a project, and "${PACKAGE_NAME} help <command>" (or
"${PACKAGE_NAME} <command> --help") for details on each command. After "--", every
argument is a name ("${PACKAGE_NAME} remove -- -old").

Documentation: https://yjjosh.github.io/Workler
`);
}
