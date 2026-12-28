# Generated files

What Workler creates and configures, and where.

## In the main project

| Path | Created by | Purpose |
| --- | --- | --- |
| `.workler` | `workler init` or you | Optional [copy, link and seed rules and setup commands](/reference/configuration). Commit it when used. |
| `.workspaces/` | `workler init` / `workler add`; in a group's source repositories also `add`, `apply`, `fetch`, `sync`, and `branch-sync` run at the group root, whose lock lives there | One subdirectory per workspace, and the project lock `.workler.lock`. Never commit it. A project that already has `.worktrees/` (Workler 0.4 or older) keeps using that folder for both instead; workspaces in either folder are read. |
| `.git/info/exclude` | `workler init` / `workler add` | Gets a line for the workspaces folder (`.workspaces/`, or `.worktrees/` where that is the folder) so workspaces stay invisible to git without touching your committed `.gitignore`. (Outside a git repo, `init` falls back to `.gitignore`.) |
| `refs/workler/<workspace>/<branch>` | `workler branch-sync` | Read-only mirrors of each workspace's local branches. Inspect with `git for-each-ref refs/workler/`; pruned automatically when a workspace is removed. |
| `refs/workler-group/<group>/<workspace>/<branch>` | `workler branch-sync` run at a [group root](/guide/project-groups) | Read-only mirrors of the branches of this repository's clone inside a group workspace. `<group>` is the group folder's name plus a short hash of its path. A separate namespace per group, so a group workspace and one of the repository's own workspaces may share a name, and a repository that belongs to two groups keeps their mirrors apart. |

### Git config keys (main project)

| Key | Value |
| --- | --- |
| `workler.root` | The project's own path (marks it as a workler root). |
| `workler.name` | `main`. |
| `workler-workspace.<name>.path` | For each workspace [added with `--target`](/reference/cli/add#clones-at-a-path-you-choose): where it is. `remove` drops it. |

## In each workspace

Each workspace under `.workspaces/<name>` is a normal clone, plus:

| What | Value / purpose |
| --- | --- |
| `git config workler.root` | Path of the immediate parent project — how discovery and [nested workspaces](/guide/nested-workspaces) find their way up. |
| `git config workler.name` | The workspace name. |
| `git config workler.path` | Only for a workspace added with `--target`: its own path. A copy or a moved clone no longer matches it, so it is not treated as the workspace. |
| `git config workler.copyLinks` | `true` only after `--copy-links`: `apply` keeps materializing `link` rules as [copies](/guide/rules#copying-instead-of-linking) in this workspace. |
| `git config workler.setupOutput` | One value per `setup --if-missing` path a guarded command created here, added when the command succeeds and leaves the path behind, dropped again when the path is missing and the command runs anew (and back once that run succeeds). Each value is the identity of the entry the command made (`<device>:<inode>:<creation time>`), a space, and the path; the path counts only while the entry there is still that one. What `remove` consults before exempting a guard path. |
| `git config workler.seedOutput` | The same, one value per path a `seed` rule filled here, added when the seed copies. Kept apart from `workler.setupOutput`, so a guard on the same path never vouches for a seed, nor a seed for a guard. On a file system that reports no creation time nothing is recorded. What `remove` consults, together with an active `seed` line for the path, before exempting a seed. |
| `git config workler.repackPending` | `true` while a repack after sharing Git packs is due; set before `fetch`/`sync` changes any pack, cleared once the repack succeeds, so an interrupted run repacks next time. See [Shared packs](/guide/sync#shared-packs). |
| `.git/objects/pack/pack-*.keep` (Workler's) | Written by `add` and `fetch`/`sync` next to packs shared with the main project, holding `workler: shared with the main project`. They stop Git from rewriting a shared pack; `fetch` removes one once the main project no longer has its pack. Other `.keep` files are never touched. |
| Remote `origin` | Inherits the main project's fetch URL(s), separate push URL(s), fetch refspecs, tag setting, and actual remote-tracking snapshot; relative local URLs are made absolute so they retain their meaning. Synthetic refs created by the local clone are removed. (No `origin` in the main project → none here.) |
| Remote `workler-root` | Points at the parent project's path; used by [`workler branch-sync`](/reference/cli/branch-sync). Recreated/fixed on every `branch-sync`. |
| `.git/info/exclude` | Gets `.workspaces/` and `.worktrees/` lines, so the workspace can host nested workspaces made by any Workler version. |
| Rule outputs | Symlinks from `link` rules and files/folders from `copy` rules, while they are what `apply` makes of their source: the source exists in the main project, reached through real directories, and the destination is a link to it or a copy with its content. Anything else at a destination, a `.env` edited since it was copied or one that was there before the rule, is something `apply` refuses to replace without `--force`, so it counts as local data, as does a destination whose source is gone or behind a symbolic link. Paths filled by a `seed` line or created by a `setup --if-missing <path>` line are also excluded, whatever they hold now, while their filesystem identity still matches `workler.seedOutput` or `workler.setupOutput` (a path made by hand, in a workspace created with `--no-setup` say, counts as local data). Neither rule outputs nor recorded setup outputs count as dirty for tracked-only `status`/`sync`, and `remove` does not count them as local data either (`apply` and `setup` regenerate them); every other untracked or ignored file makes `remove` refuse without `--force`. |

## In a project group

A [project group](/guide/project-groups) root is a plain folder, so there is no Git config to record anything in; the files do the work.

| Path | Created by | Purpose |
| --- | --- | --- |
| `.workler-group/` | [`workler clone`](/reference/cli/clone), or you [when you share a group](/guide/project-groups#sharing-a-group) | A normal clone of the repository that shares the group's `.workler`. Workler's own folder: not a project, and not cloned into workspaces. |
| `.workler` | `workler init` or you | `project <path>` lines naming the repositories below and `remote` lines saying where they come from, plus optional group-level copy, link and seed rules and setup commands. |
| `.workspaces/` | `workler init` / `workler add` | One subdirectory per group workspace. |
| `.gitignore` | `workler init` / `workler add` | Gets a `.workspaces/` line (only matters if the folder sits inside some outer repository). Not written into a nested group workspace, which already lives under an ignored `.workspaces/`. |

`.workler-group/` has `workler.installedList` in its Git config: the commit whose `.workler` Workler last copied to the group folder. `workler clone` uses it to notice an edit by hand.

`workler clone` makes each clone in `.workler-clone-<name>` next to its place, with `workler.cloneIncomplete` in its Git config. Both go away when the clone is complete; if they stay, the next `workler clone` finishes that clone.

Each group workspace under `.workspaces/<name>` is a plain directory holding:

| What | Value / purpose |
| --- | --- |
| `.workler` | A copy of the group's file, so the workspace is a group root of its own (nested group workspaces) and is recognized even before any member is cloned. `remove` treats the copy as harmless only while it is a regular file that still reads as `add` wrote it (each member clone records its hash as `workler.groupConfigHash`) or matches the group's file; an edited copy or a symbolic link in its place is local data. |
| `.workler-setup.json` | Written by `setup` once a group-level `setup --if-missing` command has created its path, and rewritten without it when the path is missing and the command runs again: `{ "setupOutput": ["<identity> <path>", ...] }`, the folder's equivalent of a member clone's `workler.setupOutput`. A group-level `seed` adds `"seedOutput": [...]`, the equivalent of `workler.seedOutput`. `remove` treats it as Workler's own only while it is a regular file that reads exactly as Workler writes it; a file of yours at that name (malformed or written differently) is local data, and `setup` leaves it alone and records nothing. |
| `<project path>/` | One clone per `project` line, in the same layout as the root. |
| Group rule outputs | Files and links from the group's own `copy`/`link` rules (while they match their source), its recorded `seed` paths, and the paths of its `setup --if-missing` lines that a guarded command created (per `.workler-setup.json`), next to the clones or, for a guard that points into a member, inside that clone (where the member's cleanliness check exempts it too). Like a member's rule outputs, they do not count as local data for `remove`. |

### Git config keys (member clone)

A member clone is a normal workspace of its source repository, so it has everything listed under [In each workspace](#in-each-workspace): `workler.root` is the **source repository** (`root/projects/api`), `workler.name` is the group workspace name, `workler-root` points at the source. Three keys are added:

| Key | Value |
| --- | --- |
| `workler.group` | The group root the clone belongs to. |
| `workler.groupProject` | The declared project path (`projects/api`), with forward slashes. |
| `workler.groupCopyLinks` | `true` only after `--copy-links`: the copy-links mode of the **group's own** rules, kept here because the group workspace folder is not a repository. Separate from `workler.copyLinks`, which is this clone's own mode. |

These keys are also how Workler recognizes a member clone. A repository at a member path whose `workler.root`, `workler.name`, `workler.group` and `workler.groupProject` do not match the workspace it sits in is not the member but local data (`status` reports it, `apply`, `sync` and `branch-sync` skip it, `remove` needs `--force`). A clone that an interrupted `add` left without these keys still counts as the member while its `origin` points at the source, which is what a local `git clone` leaves before Workler rewrites the remotes.

## What to commit, what to ignore

- **If you use `.workler`, commit it.** It documents what a working checkout needs, and nested workspaces read the committed copy.
- **Nothing else needs ignoring by hand.** The workspaces folder is excluded via `.git/info/exclude`, which is local to your machine — teammates who don't use Workler see no trace of it.
