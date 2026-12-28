# AGENTS.md

Notes for coding agents working on the Workler source. For how to *use*
Workler in another project, see [`skills/workler/SKILL.md`](skills/workler/SKILL.md);
user documentation lives in [`docs/`](docs/).

## Setup and checks

- Node 18 or newer and npm (`package-lock.json` is committed). There are no
  runtime dependencies. The source is TypeScript compiled to CommonJS in
  `dist/`.
- Before opening a PR, run the checks CI runs:

  ```sh
  npm run check        # typecheck
  npm test             # builds, then runs every test file
  npm run smoke        # the built CLI starts
  npm pack --dry-run   # the files the npm package would contain
  npm run docs:build   # the docs site; dead links fail the build
  ```

  CI also checks the `dev:link` launcher and installs the packed tarball
  globally; repeat those (see `.github/workflows/ci.yml`) when you change
  `package.json`, its `bin` entry or `scripts/link-dev.cjs`.

- One test file: `npm run build && node --test test/names.test.js`.
- `npm run build:binary` builds the standalone executable for this machine into
  `release/` (`scripts/build-binary.cjs`). It needs the exact Node version in
  `scripts/binary-node-version`, because the binary is that `node` with the
  bundled CLI injected. `WORKLER_TEST_BIN=<path> node test/run.js` runs the
  CLI tests against it, and `scripts/binary-smoke.sh` runs it with no Node.js
  on `PATH`; CI (`.github/workflows/binaries.yml`) does both on every target.
- `npm run dev -- <args>` builds and runs the CLI. `npm run dev:link`
  installs the build as `devworkler`, leaving an installed `workler` alone.

## Tests

- Tests are plain JavaScript in `test/` and run against the built `dist/`,
  which is what package users get, so build before running one directly.
- Start the CLI through `runCli` or `spawnCli` from `test/helpers.js`, never
  `node dist/cli.js` directly, so the same test also covers the standalone
  binary.
- CI runs the suite on Ubuntu with Node 18, 20, 22, 24 and 26, on macOS and
  Windows with Node 18, and against the standalone binary (its Node is
  `scripts/binary-node-version`) on every release target. Code must only use Node 18 APIs, and paths must work on
  Windows.
- Use `makeTempDir` and `makeRepo` from `test/helpers.js`. They keep the
  OS spelling of temp paths on Windows, where `realpath` can turn a path into
  its 8.3 short form and break path comparisons.
- `WORKLER_TEST_NO_CLONE=1` makes the copy engine (`src/clone.ts`) skip cloning,
  so a test reaches the plain-copy path on any file system.
  `WORKLER_TEST_OTHER_VOLUME` names a writable folder on another file system
  (a mounted disk image on macOS) for the cross-volume tests; Linux uses
  `/dev/shm` when it is a separate file system, and the tests skip otherwise.
- `WORKLER_TEST_UPDATE_SERVER` points release lookups and downloads at a
  loopback server (`/releases/...` as on GitHub, `/npm/workler/latest`);
  `test/update.test.js` uses it. The new-version notice only runs with a
  terminal on stdout and stderr, so spawned test CLIs never show it.
- `test/run.js` lists the test files itself, because a `test/*.test.js` glob
  doesn't expand on Windows or on Node 18. New test files only need to end in
  `.test.js`.

## Layout

- `src/cli.ts`: entry point. `src/commands/`: one file per command, plus the
  help text in `help.ts`.
- `src/index.ts`: the public library API. `src/core/`: the operations it
  exports (create, remove, setup, list, project discovery).
- `src/rules.ts`: `.workler` copy, link and seed rules. `src/clone.ts`: the
  copy engine (clones where the file system can). `src/setup.ts`: setup
  commands. `src/groups.ts`: project groups. `src/group-clone.ts`: `workler
  clone` (CLI only). `src/remotes.ts`: which Git addresses are allowed.
- `src/release.ts`: release lookup and downloads. `src/self-update.ts`: the
  binary swap behind `workler update`. `src/update-notice.ts`: the daily
  new-version notice and its background lookup (`workler __update-check`).
  The binary build sets `__WORKLER_STANDALONE__` (esbuild `define`), which
  is how `update` knows it may replace itself.
- `src/git.ts`, `src/multi-git.ts`: Git calls. `src/packs.ts`: Git packs
  shared with workspaces on fetch. `src/lock.ts`: the per-project
  lock. `src/fs-utils.ts`: links, copies and junctions.

## Rules that must hold

- The library API never touches the network; only the CLI's `update`, `fetch`,
  `sync` and `clone` commands and its new-version notice do, and the notice
  never fails a command.
- `clone` deletes nothing it did not make in the same run, and never changes a
  project that is there. It clones under a temporary name and repairs only that. An address from a `remote` line is somebody else's
  input: `remoteUrlProblem` decides what reaches Git.
- The API takes an explicit project root and never reads `process.cwd()` or
  changes global state. Every function is synchronous. Domain failures throw
  `WorklerError` with a `code`.
- Anything that changes a project runs under `withProjectLock`
  (`src/lock.ts`), so concurrent calls get a `LockError` instead of racing.
  The one exception is setup commands: `add` releases its locks before they
  start and `workler setup` never takes them, because they can run for minutes
  (`docs/guide/setup.md`, "Locking").
- Git runs through `spawnSync` with an argument array and no shell. Only
  `.workler` setup commands run through a shell, by design.
- Rules never write outside the workspace, even through a symlinked or
  junctioned parent, and never replace an existing file without `--force`.
  On Windows, directory links are junctions so they work without Developer
  Mode.
- `remove` refuses while the workspace holds local files (changes,
  untracked or ignored data, except what `.workler` creates) unless `--force`
  is given (`src/git.ts`, `src/core/remove.ts`). It checks local files,
  and also assesses all refs/HEAD/reflogs against durable source local
  branches/tags or detached HEAD (`src/history.ts`). Mirrors and remote refs
  do not count; unknown blocks normal removal. `WorkspaceInfo.clean` is file safety only.
  `--force` bypasses both guards and saves nothing.

## Comments

- Default: no comment. Clear names come first.
- Comment only what the code can't say: why, a hidden limit, a security reason,
  a fact about an outside system (OS, Docker, k8s, git, a protocol). Name the system.
- Never repeat the name, type or the next line.
- Present tense only. No history ("used to", "previously", "now"). That goes in the commit.
- No review or change notes: no `REVIEW:`, "moved", "reverted", "verified with".
- 1–2 lines; max 2, except a module header (max ~4). A longer explanation that
  is the only record of a design goes in docs/, with a 1-line pointer.
- JSDoc only for the contract: defaults, errors, units, side effects. No JSDoc
  on internal helpers whose name and signature say enough.
- Tests: the test name says what is checked. Comment only unusual setup or timing.
- TODO only for a real, current limit, and say what blocks it.
- When you change code, fix or delete comments that are now wrong.
- Never touch directives, shebangs, `"use client"`, or text inside strings.
- Document exported types and option fields with `/** */`, not `//`, so they
  show in editors and dist/*.d.ts.

## Keep docs in sync

A change to a command, flag, rule or API also updates:

- `src/commands/help.ts` and `docs/reference/cli/<command>.md`;
- for a new or renamed command, also the table in `docs/reference/cli/index.md`
  and the sidebar list in `docs/.vitepress/config.mts` (the docs build does not
  catch these);
- `docs/reference/configuration.md` for `.workler` syntax;
- `docs/reference/api.md` for the library API;
- `skills/workler/SKILL.md` if it changes how an agent should use Workler.

The GIF in the README and on the docs home page is a recording of the published
Workler: `scripts/demo/record.sh` makes `docs/public/demo.gif` again (needs
Docker). Look at its frames before you commit it.

## Releases

- The docs site deploys automatically when a release is published, and a
  maintainer can also run **deploy docs** by hand. The skill installs from
  `main`.
- A maintainer runs the GitHub Actions in order: **1. Prepare version PR**
  opens the version bump, then after it is merged **prepare release** builds
  the standalone binaries from `main`, tags that commit and drafts the notes
  with the binaries, `SHA256SUMS` and install scripts attached, and publishing
  that draft runs **npm publish** and **deploy docs**. Feature PRs don't
  change the version in `package.json`.
- The binaries carry their own Node.js. Raise `scripts/binary-node-version`
  for a Node.js security release that affects them; the version must be an
  LTS line in the CI test matrix. Then run
  `sh scripts/update-binary-node-sha256.sh`: the build refuses any `node`
  whose sha256 is not in `scripts/binary-node-sha256`.
