# Workspaces & branches

A workspace is a normal local clone of your project, living under `.workspaces/<name>`. Because it is a real clone — not a `git worktree` — it has its own `HEAD`, its own index, its own local branches, and its own fetch state. The main project itself appears in listings as the reserved workspace `main`.

::: info Projects made with Workler 0.4 or older
Older Workler versions kept workspaces in `.worktrees/`. A project that already has a `.worktrees/` folder keeps using it: new workspaces and the project lock go there, and nothing is moved or renamed, so saved paths keep working. Workler reads both folders everywhere, so workspaces in either one show up in `list`, `status`, `path`, `apply`, `branch-sync` and `remove`. Only a project with no `.worktrees/` uses `.workspaces/`.
:::

## Creating workspaces

```bash
workler add <name> [base] [--branch <branch>] [--checkout <ref>] [--target <path>] [--copy-links] [--no-hardlinks] [--no-setup] [--force] [--dry-run]
```

`add` clones the main project into `.workspaces/<name>` (a fast local clone), sets up the branch you asked for, and applies the [copy, link and seed rules](/guide/rules).

### Branch behavior

| Command | Result |
| --- | --- |
| `workler add feat` | Creates a **new** branch `feat` from the main project's current `HEAD` and checks it out. |
| `workler add feat main` | Creates a **new** branch `feat` starting at `main`. The base may be a local branch, a remote branch (e.g. `origin/main`), a tag, or a commit. An `origin/*` base also sets upstream tracking (other remotes are not carried into the clone). |
| `workler add exp --branch feat/x` | Workspace named `exp`, branch named `feat/x`. Creates `feat/x` from `HEAD` if it does not exist, otherwise checks it out. |
| `workler add exp main --branch feat/x` | Creates branch `feat/x` from `main`, while the workspace remains named `exp`. |
| `workler add hotfix --checkout main` | No new branch: checks out `main` at the root's resolved tip. Tags, commits, `HEAD`, and `@` are checked out on a detached `HEAD`. |

Rules:

- `--checkout` cannot be combined with `--branch` or positional `[base]`. `[base]` may be combined with `--branch` to create that explicitly named branch from the base.
- `workler add <name>` / `workler add <name> <base>` always create a new branch and **fail if branch `<name>` already exists** — use `--checkout <name>` to reuse the existing branch.
- Workspace names cannot be `main`, contain path separators/control characters, be made only of dots, exceed a portable filesystem component, or contain characters that cannot appear in the `refs/workler/<workspace>/...` namespace used by `branch-sync`. Windows-reserved device names are rejected on every platform.

### Several workspaces on one branch

`git worktree` refuses to check out the same branch twice. Workler workspaces are independent clones, so this just works:

```bash
workler add review-1 --checkout main
workler add review-2 --checkout main
```

Both workspaces sit on `main`, each with its own working tree and index.

### What `add` sets up

Beyond the clone and branch, `add` configures the workspace so everything else works later:

- `git config workler.root` points at the main project, `workler.name` records the workspace name.
- `origin` inherits all of the main project's fetch URLs, any separate push URLs, and its fetch refspecs and tag setting, so `git fetch`/`git push` behave as expected. Relative local URLs are made absolute before inheritance so moving two directory levels into `.workspaces/<name>` does not change what they point to. Its remote-tracking refs mirror the root's current real `origin` snapshot rather than the local clone's synthetic refs, so local-only branches have no fake upstream and ahead/behind is immediately accurate. **If the main project has no `origin`, the workspace gets none either** — a local clone would otherwise leave `origin` pointing at the main project on disk, and `git push origin` would push straight into it.
- A `workler-root` remote points back at the main project — used by [`workler branch-sync`](/reference/cli/branch-sync). Every workspace gets one, with or without an `origin`.
- `.workspaces/` is added to the clone's `.git/info/exclude`, so [nested workspaces](/guide/nested-workspaces) stay invisible to git.

::: tip Uncommitted changes don't come along
A clone only contains committed work. If the main project has uncommitted changes when you `add`, Workler prints a warning — commit or stash first if the new workspace needs those changes.
:::

## Clones at a path you choose

`--target <path>` puts the clone at `<path>` instead of `.workspaces/<name>`. Everything else is the same: branch options, rules, setup. The workspace keeps its name, and the main project records where it is, so `list`, `path`, `apply`, `setup`, `status`, `branch-sync` and `remove <name>` all find it there.

This is how a tool can group several repositories' clones for one task in one folder, without ever moving a clone:

```bash
# in /work/app: the app's clone in a task folder
workler add task1 --target .workspaces/task1/app
# in /work/lib: a second repository joins the same task, on a branch of the same name
workler add task1 --branch task1 --target /work/app/.workspaces/task1/lib
```

```text
/work/app/.workspaces/task1/
├── app/   clone of /work/app   (workler list in /work/app shows it)
└── lib/   clone of /work/lib   (workler list in /work/lib shows it)
```

Rules for the target:

- Nothing may exist at `<path>`. Its parent may, and anything already there, like sibling clones, is left alone.
- Inside a Git repository, `<path>` must be at least two folders below the workspaces folder that repository uses (`.workspaces/<folder>/<clone>`); anywhere else in a work tree it would be untracked data there, and directly in `.workspaces/` is where default workspaces go. `add` adds the folder to that repository's `.git/info/exclude`.
- The name is still unique per source repository: `add` refuses a name any workspace of that repository already has.
- A project group cannot use `--target`; its workspaces are folders of clones already.

A clone at a target records its own path. A copy or a moved clone is not a workspace any more, so it is never removed or updated by mistake. If the folder is deleted by hand, `status` shows the workspace as `missing (moved or deleted)` and `workler remove <name>` forgets it. If something else now sits at the path, `remove` refuses to delete it, even with `--force`.

## Listing and navigating

```bash
$ workler list
main       main       /path/to/project
feature-a  feature-a  /path/to/project/.workspaces/feature-a
review-1   main       /path/to/project/.workspaces/review-1
```

(`list` prints no header row; [`workler status`](/reference/cli/status) is the one with headers, upstream, and clean/dirty state.)

`workler path <name>` prints just the path, made for command substitution:

```bash
cd "$(workler path feature-a)"
```

or use the [`wcd` shell helper](/guide/shell-helper).

## Removing workspaces

```bash
workler remove feature-a
```

`remove` deletes the workspace directory — but refuses if the workspace has any local data, untracked **and gitignored** files included: deletion is forever, so even an ignored database or a nested `.workspaces/` counts here. What the project's `.workler` produces does not: copy and link destinations that still match their source (`apply` regenerates them), and the `seed` paths and `setup --if-missing` paths it created, as the workspace records them. It also checks all refs, HEAD and reflogs for commits not preserved in durable source branches/tags or detached HEAD; mirrors and remote-tracking refs do not count. Run `workler status` for the same history assessment and exact-commit import advice, then save local files separately. See [preservation policy and conservative limits](/reference/cli/remove#history-preservation-policy). Unknown blocks removal. `--force` bypasses both checks and destroys files/history without backup. The `main` workspace can never be removed.

## Next steps

- [Copy & link rules](/guide/rules) — what gets set up inside each workspace.
- [Safety, `--force`, `--dry-run`](/guide/safety) — how conflicts are handled.
- [Keeping workspaces in sync](/guide/sync) — because independent clones drift.
