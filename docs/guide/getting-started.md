# Getting started

## Install

Workler needs `git` on your `PATH`. Install the standalone binary, which needs no Node.js (on Windows, see [Install](/guide/install)):

```bash
curl -fsSL https://github.com/YJJosh/Workler/releases/latest/download/install.sh | sh
```

or, with Node.js 18 or newer, the npm package:

```bash
npm install -g workler
```

[Install](/guide/install) covers Windows, pinned versions, checksums and manual downloads. Check it works:

```bash
workler help
```

## Create a workspace

Run `add` from any Git repository. There is no initialization step and no required configuration file.

```bash
workler add feature-a
```

Workler excludes `.workspaces/` locally, clones the project into `.workspaces/feature-a`, and creates and checks out a new branch named `feature-a`:

```text
cloning /path/to/project
     to /path/to/project/.workspaces/feature-a
create branch feature-a from HEAD
no workspace rules
done   feature-a
path   /path/to/project/.workspaces/feature-a
```

The workspace is a full, independent clone with its own `HEAD`, index, local branches, and fetch state.

Not sure what a command will do? Preview the full plan without changing anything:

```bash
workler add feature-b --dry-run
```

## Optional copy and link rules

Create `.workler` only when a fresh workspace needs local files that Git does not carry:

```txt
link node_modules   # symlink back to the main project
copy .env           # copy into the workspace
```

- `link <path>` is useful for large, regenerable directories such as `node_modules`.
- `copy <path>` is useful for local configuration that each workspace may change independently, such as `.env`.
- `seed <path>` gives each new workspace its own copy of a folder to keep changing, such as a `node_modules` it will install into (`seed node_modules` instead of `link node_modules`).

Copies are clones where the file system supports them (APFS, Btrfs, XFS), so even a large folder takes almost no time or space at first.

Rules are applied automatically by `workler add`. If you add or change them later, refresh an existing workspace with:

```bash
workler apply feature-a
```

When a workspace also needs a command to become usable — installing dependencies when there was no `node_modules` to link to, generating code — add a `setup` line. It runs in the new workspace once the rules are in place, and `workler setup feature-a` re-runs it later. With `--if-missing <path>` the command only runs while that path is absent, so the install below is skipped whenever the `link` rule put a `node_modules` in place:

```txt
setup --if-missing node_modules pnpm install
```

[`workler init`](/reference/cli/init) is an optional convenience that creates a commented starter `.workler`, prepares `.workspaces/`, and records the local Git settings. You do not need it before using any command in a Git repository.

See [Copy & link rules](/guide/rules) and [Setup commands](/guide/setup) for the complete syntax and safety behavior.

## Move around

```bash
workler list                        # every workspace, its branch, its path
cd "$(workler path feature-a)"     # enter a workspace
```

Or load the shell helper once and use `wcd`:

```bash
eval "$(workler shell-init)"    # put this in your shell rc
wcd feature-a
wcd main
```

## Everyday commands

| Command | What it does |
| --- | --- |
| `workler add <name>` | Clone a new workspace on a new branch, apply optional rules, run setup commands |
| `workler apply <name>` | Re-apply the rules to a workspace |
| `workler setup <name>` | Re-run the setup commands in a workspace |
| `workler list` | Show every workspace with its branch and path |
| `workler path <name>` | Print a workspace's path |
| `workler remove <name>` | Delete a workspace (refuses if it has local data: changes, untracked or ignored files) |
| `workler status` | Show branch, ahead/behind, and clean/dirty state |
| `workler sync` | Fetch everywhere and fast-forward what is safe |

See the [CLI reference](/reference/cli/) for every command and flag.

## Where to go next

- [Workspaces & branches](/guide/workspaces) — bases, `--branch`, `--checkout`, and detached checkouts.
- [Copy & link rules](/guide/rules) — the optional `.workler` format.
- [Setup commands](/guide/setup) — `setup --if-missing node_modules pnpm install` and friends, run once a workspace exists.
- [Keeping workspaces in sync](/guide/sync) — `status`, `fetch`, `sync`, and `branch-sync`.
- [Project groups](/guide/project-groups) — several repositories in one folder, cloned into one workspace with a single `workler add`.
- [Programmatic API](/reference/api) — create, inspect, list, and remove workspaces from TypeScript or JavaScript.
- [Agent skill](/guide/agent-skill) — teach your coding agent to use Workler.
