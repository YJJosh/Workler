# Project groups (several repositories)

A **project group** is a plain folder that holds several Git repositories. Its `.workler` lists them with `project <path>` lines, and `workler add` run in that folder clones every listed repository into one workspace directory, in the same layout:

```txt
root/                          a plain folder, not a Git repository
  .workler                     project projects/api
                               project projects/web
                               project tools
  projects/
    api/                       a Git repository, with its own optional .workler
    web/
  tools/
  .workspaces/
    feat/                      made by `workler add feat`, run in root/
      .workler                 copy of root/.workler
      projects/
        api/                   clone of root/projects/api, on branch feat
        web/                   clone of root/projects/web, on branch feat
      tools/                   clone of root/tools, on branch feat
```

Nothing changes for the repositories themselves. Each one keeps its own `.workler`, its own `.workspaces/`, and works exactly as before when used on its own. The group only decides where a set of clones lives and lets you manage that set as one unit.

## Setting up a group

```bash
cd root
workler init
```

In a folder that is not a Git repository, `init` looks for repositories directly below it and one level deeper (`projects/api`), skipping hidden directories, `node_modules`, and linked `git worktree` checkouts, and writes a `project` line for each:

```txt
created .workler
project projects/api
project projects/web
project tools
remote  projects/api git@github.com:me/api.git
remote  projects/web git@github.com:me/web.git
no remote line for tools: it has no origin remote
ready   .workspaces
ignored .workspaces/ in .gitignore
```

You can also write the file by hand; `add` then adds the `.gitignore` line itself, so the workspaces of a hand-written group never show up as untracked content of an outer repository. Quote a path that holds a space or a quote character; the parser knows no escapes, so a path with both kinds of quote cannot be declared, and `init` skips such a repository with a `skipped` line. The same happens when two repositories have paths the file could not tell apart, such as `API` next to `api` on a case-sensitive file system, or `Projects` next to `projects/api`: the first one found is declared and the other is skipped with the path it overlaps, because writing both would leave a file that does not parse. A repository added later is never included silently: a second `init` prints a hint with the lines to add, quoted as the file needs them. The rules for `project` paths are the ones for [rule paths](/reference/configuration#path-rules), plus three of their own: projects cannot be nested in each other, a group-level `copy`/`link` rule cannot reach into a project (that rule belongs in the project's own `.workler`), and the path must lead to the repository through real folders. A symbolic link anywhere on the way (`projects` for `projects/api`, or the repository itself) is never followed: `add` refuses it, and `status`, `sync`, `branch-sync` and `apply` report that source as broken and leave whatever the link points at alone. The group's own `copy`/`link` rules may not manage `.workler` either: `add` writes a copy of the group's file into every group workspace, so such a rule could only collide with that copy, and it is rejected as a configuration error. The same holds for `.workler-setup.json`, where `setup` records what the group's guarded commands made, and a group-level `setup --if-missing` guard may name neither file (the command would create what the record is written over).

To change the members of a group later, edit its `project` lines, or call `addGroupProject` and `removeGroupProject` from the [API](/reference/api). Removing a member leaves its folder in place. A workspace keeps the members it was created with: only workspaces added after the change clone a new member, and an older workspace's clone of a removed member is checked like any other member before `remove` deletes it.

A group root must be a plain folder. A Git repository whose `.workler` declares projects is rejected by `add` with a clear message rather than half-honored.

## Sharing a group

With `remote` lines and a small Git repository for the list, one command gets the whole group on another machine.

The list says where each project comes from. `workler init` writes these lines, also into a group you already have:

```txt
project projects/api
remote projects/api git@github.com:me/api.git
project projects/web
remote projects/web git@github.com:me/web.git
```

To share it, make an empty repository (here `shop`) and run in the group folder:

```bash
git clone git@github.com:me/shop.git .workler-group
cp .workler .workler-group/.workler
cd .workler-group
git add .workler
git commit -m "Add the project list"
git push -u origin HEAD
```

On another machine:

```bash
workler clone git@github.com:me/shop.git   # makes shop/ with every project
cd shop
workler clone --setup                      # runs their setup commands, once you have read them
```

Later, `workler clone` inside the group gets the newest list and clones what is missing. It never deletes or changes a project. [`workler clone`](/reference/cli/clone) has the details: an edited list, failed clones, HTTPS instead of SSH.

`.workler-group/` belongs to Workler. It is not a project, and `add` does not clone it into workspaces.

::: warning
Workler 0.8 and older cannot read a file with `remote` lines (`unknown action "remote"`): every command in the group folder stops. Update Workler on all machines before you add them.
:::

## Creating a group workspace

```bash
cd root
workler add feat
```

Everything is validated first, for every member: the branch or ref, the rules, and that each declared path, reached through real folders and never through a symbolic link, really is a repository whose own `.workler` holds no `project` lines (a member is a repository, never another group). If any member fails, nothing is cloned. Then, per project in file order: clone, branch, mark the clone, apply that project's own rules. Then the group's own rules (if its `.workler` has any) are applied to the workspace folder itself, next to the clones. Finally, with the locks released, the [setup commands](/guide/setup#project-groups) run: each member's inside its clone, read from its source repository, then the group's own in the workspace folder.

```text
project projects/api
cloning /path/to/root/projects/api
     to /path/to/root/.workspaces/feat/projects/api
create branch feat from HEAD
linked node_modules
project projects/web
...
group rules
copied .env.shared (cloned)
project projects/api
setup  pnpm install
...
group setup
setup  portler setup
done   feat
path   /path/to/root/.workspaces/feat
```

The [branch options of `add`](/reference/cli/add#branch-behavior) apply to every member:

| Invocation | In every member |
| --- | --- |
| `workler add feat` | New branch `feat` from that repository's `HEAD`. Fails if any member already has `feat`. |
| `workler add feat main` | New branch `feat` from `main` (the ref must exist in every member). |
| `workler add exp --branch topic` | `topic` checked out where it exists, created from `HEAD` elsewhere. |
| `workler add review --checkout v1.2` | The tag or branch checked out, detached where it is not a branch. |

`--copy-links`, `--force`, `--no-setup`, and `--dry-run` work as usual; `--dry-run` prints the plan per project, setup commands included.

A failure after cloning started leaves the partial workspace in place: [`workler list`](/reference/cli/list) shows it as `incomplete`, [`workler status`](/reference/cli/status) names the missing member, and `workler remove feat --force` cleans it up. If no member was cloned at all, `workler apply feat` skips the group's rules too: the copy-links mode is recorded in the member clones, and there is none to record it in.

## What a member clone is

Each clone inside the workspace is an ordinary Workler workspace **of its source repository**:

- Its rules and setup commands come from the source's `.workler`, and `link` targets point back into the source (`feat/projects/api/node_modules` links to `root/projects/api/node_modules`).
- Its `workler-root` remote points at the source, so [`branch-sync`](/reference/cli/branch-sync) works between the two.
- Bare `workler apply` inside it refreshes it from the source. If the source is missing, not a repository, or behind a symbolic link, it refuses rather than apply whatever now sits at that path, the same check `apply <name>/<project>` makes.
- Mutating commands run inside it (`add`, `remove`, `apply`, `fetch`, `sync`, `branch-sync`, `init`) take the group's lock before the clone's own, so `remove feat` at the group root never runs while one of them is still changing the clone. The same holds for `add` run inside the workspace folder itself (a nested group), all the way up through enclosing groups. A bare `apply` inside the clone also holds the source repository's lock, since its rules and copied files come from there. All of this holds even for a clone that an interrupted `add` left unmarked: Workler recognizes it by where it sits.
- It additionally records its group in Git config (`workler.group`, `workler.groupProject`), see [Generated files](/reference/generated-files#in-a-project-group).
- That recorded identity (`workler.root`, `workler.name`, `workler.group`, `workler.groupProject`) is how Workler recognizes the clone, not the mere presence of a `.git` directory. A repository at a member path that does not carry it, whether an unrelated repository dropped there or a clone made for another workspace or another location, is local data: `status` reports it, `apply`, `sync` and `branch-sync` skip it, and `remove` refuses without `--force`. A clone that an interrupted `add` left only partly marked still counts as the member: every mark it does carry must match, and until `workler.root` is written its `origin` or `workler-root` remote must point at the source, which is exactly what a local `git clone` and the marking steps leave behind. Because the identity holds absolute paths, moving or renaming the group folder makes every member stop matching; save their files and deliberately import needed commits into durable source refs before considering destructive `--force` removal and `add` again. `--force` preserves nothing.

Because the layout mirrors the root, relative paths between projects keep working: a script in `tools` that reaches `../projects/api` finds the clone of `api` inside the workspace.

The clone only contains committed files, so a source repository's own `.workspaces/` never ends up in a group workspace.

## Three levels of workspaces

All three coexist, and each level only ever lists its own workspaces:

| Where you run `workler add` | What you get |
| --- | --- |
| In a repository: `root/projects/api` | A workspace of that repository under `root/projects/api/.workspaces/`, exactly as without a group. |
| In the group root: `root` | A group workspace under `root/.workspaces/` holding one clone per project. |
| In a member clone: `root/.workspaces/feat/projects/api` | A nested workspace of that clone, under its own `.workspaces/`, like any [nested workspace](/guide/nested-workspaces). |
| In a group workspace: `root/.workspaces/feat` | A nested **group** workspace: the copied `.workler` makes the workspace folder a group root of its own. |

```bash
cd "$(workler path feat/projects/api)" && workler add agent-1   # nested, api only
cd "$(workler path feat)" && workler add agent-2                # nested, all projects
```

## Addressing one member

Wherever a command takes a workspace name, `<name>/<project path>` names one member of a group workspace, and `main/<project path>` names a source repository:

```bash
workler path feat/projects/api          # the clone of api inside feat
wcd feat/projects/api                   # with the shell helper
workler apply feat/projects/api         # re-apply api's rules to that clone only
workler setup feat/projects/api         # re-run api's setup commands in that clone only
git -C "$(workler path main/tools)" log -1
```

`status`, `fetch`, `sync`, and `branch-sync` label every row the same way.

## Commands at a group root

| Command | At a group root |
| --- | --- |
| `list` | One line per workspace. The branch column shows the branch when every member is on it, `mixed` when they differ, `detached` when no member is on a branch, `incomplete` when a member is missing or broken, including a workspace that was left behind with no member cloned at all. |
| `status`, `fetch`, `sync` | One row per member repository, including the sources as `main/<project>`. Per-row behavior is unchanged. `fetch` and `sync` hold the group's lock and every usable source repository's lock while they run, so a `sync` started inside a source repository at the same time fails with `LOCKED`. |
| `branch-sync` | Per member, against its source repository. Mirrors land in the source under `refs/workler-group/<group>/<name>/<branch>`, where `<group>` is the group folder's name plus a short hash of its path. That is a separate namespace from the source's own workspaces, so a repository's own `feat` workspace and the group's `feat` workspace never prune each other's refs, and a repository that belongs to two groups keeps one namespace per group. It holds the same locks as `sync`. |
| `apply <name>` | Every cloned member from its source repository, then the group's own rules. A member that was never cloned is skipped, and so is a symbolic link or file at a member's path or at any folder on the way to it (`projects` for `projects/api`); nothing is followed. A repository at a member path that is not the recorded clone (see [What a member clone is](#what-a-member-clone-is)) is skipped too. `apply --all` and bare `apply` inside the workspace folder do the same. `--copy-links` and `--no-copy-links` switch every cloned member and the group's own rules; on `<name>/<project>` they switch that one member, and the group's own mode stays as it was. The group's own mode is remembered even while the group has no rules of its own yet. Like `add`, `fetch` and `sync`, `apply` holds the group's lock and every usable source repository's lock while it runs. |
| `setup <name>` | Every cloned member's `setup` commands from its source repository, then the group's own in the workspace folder, in the order `add` runs them. Members that `apply` would skip are skipped here too, with a `project <path>: skipped (...)` line. `setup <name>/<project>` runs one member, and bare `setup` inside a member clone or the workspace folder does the matching thing. Takes no locks, like `setup` elsewhere. |
| `remove <name>` | Refuses unless every member is clean (untracked and ignored files included, except what its source repository's `.workler` produces or a group-level `setup --if-missing` line made inside it; an empty `.workspaces/`, which Workler's lock leaves behind, does not count) and the workspace folder holds nothing but the members, an unchanged `.workler` copy, and what the group's own `copy`/`link` rules and `setup --if-missing` lines produce (with `.workler-setup.json`, in which Workler records the latter). A copy you edited or replaced with a symbolic link (even one pointing at the group's file) counts as local data; a copy left as `add` wrote it does not, even after the group's `.workler` changed. So is a symbolic link or a file at a member's path, or at any folder on the way to it, whatever it points at: nothing follows it, and only the link itself is deleted. A repository at a member path that is not the recorded clone counts as local data as well, so an unrelated repository dropped there is never deleted by a plain `remove`. After file checks, every existing member must also have all refs/HEAD/reflog commits proven reachable from durable refs in its own source; unsafe/unknown history or a missing/broken/linked source blocks the whole deletion before any member is removed. `status` uses the same [history proof](/reference/cli/remove#history-preservation-policy); mirrors are not enough. `--force` destroys everything without saving files or history. |

## Limits

- The root is a plain folder. A group that is itself a repository is not supported.
- Projects are listed explicitly, one `project` line each; there are no globs.
- Every member gets the same branch options; a workspace with only some of the projects is not supported.
- Branch mirrors are keyed by the group folder's path. After moving or renaming the group folder, the old mirrors stay in each source repository until you delete them (`git for-each-ref refs/workler-group/` shows them). The same holds for a repository you take out of the group: `branch-sync` no longer visits it.
