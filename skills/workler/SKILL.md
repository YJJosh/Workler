---
name: workler
description: Create isolated workspaces (full local clones) of a git repository, or of a group of repositories, with the workler CLI. Use when you need a separate checkout to work on a task without touching the main checkout or other agents' work.
---

# Workler

Workler creates full local clones under `.workspaces/<name>` (`.worktrees/<name>` in projects that already have that folder). Each clone has its own `HEAD`, index, local branches and fetch state. Multiple workspaces can use the same branch via `--checkout`.

An optional `.workler` at the project root holds `copy`/`link`/`seed` rules (quote paths with spaces or `#`; `seed` copies once, then the workspace owns it) and `setup` commands (e.g. `setup --if-missing node_modules pnpm install`); neither `workler init` nor `.workler` is required.

```
workler add <name> [base] [--branch <b>] [--checkout <ref>] [--target <path>] [--no-setup] [--copy-links] [--no-hardlinks] [--force] [--dry-run]
workler path <name>[/<project>]                      # print workspace path
workler list                                         # workspaces with branch and path
workler apply [name[/<project>]] [--all] [--copy-links | --no-copy-links] [--force] [--dry-run]   # re-apply copy/link/seed rules
workler setup [name[/<project>]]                     # re-run setup commands
workler remove <name> [--target <path>] [--force]    # refuses local files and unpreserved/unknown history
workler status | fetch | sync | branch-sync          # main project + every workspace
workler init                                         # optional: write a starter .workler
workler clone [<url> [folder]] [--setup] [--dry-run] [--json]   # get a shared project group, or what is missing in it
workler shell-init                                   # eval output to get `wcd <name>`
workler update [--check]                             # self-update; only when the user asks
```

`add` branches:
- `add <name> [base]`: new branch `<name>` from `HEAD` or `<base>` (`origin/x` sets upstream)
- `add <name> --branch <b>`: workspace on `<b>` (created from `HEAD` if missing; add `[base]` for a new branch from it)
- `add <name> --checkout <ref>`: no new branch (existing branch, or tag/commit on detached `HEAD`)
- `--target <path>`: clone there instead (inside a repo: two folders below its workspaces folder, `.workspaces/<folder>/<clone>` or `.worktrees/...` where that exists); still addressed by `<name>`

Multi-workspace commands (main project + every workspace):
- `status`: branch, ahead/behind, tracked clean/dirty, and offline `HISTORY` preservation proof
- `fetch` / `sync`: `git fetch --prune origin` everywhere; `sync` also fast-forwards clean, non-diverged current branches with an upstream
- `branch-sync`: fast-forwards root branches into workspaces, mirrors workspace branches back as read-only `refs/workler/<workspace>/<branch>` (`refs/workler-group/<group>/<workspace>/<branch>` in groups), and prunes mirrors of removed workspaces

## Working in a workspace

- Flow: `workler add my-task`, `cd "$(workler path my-task)"`, commit locally, review with `git diff <base>`. Never push unless asked.
- One workspace per task or agent; `add` clones committed work only. `workler add` inside a workspace nests one under its own `.workspaces/`.
- For an untrusted or sandboxed agent, `workler add <name> --no-hardlinks --copy-links` keeps main's Git objects and files out of reach of writes in the workspace (no hardlinked packs, no links back). It is no sandbox: Git still runs the workspace's config and hooks.
- Unfamiliar repos: inspect `.workler` (and every member's in a group) before `setup` shell commands run, or add with `--no-setup`, inspect them, then run `workler setup <name>`. Failed setup keeps the workspace — fix and re-run `workler setup <name>`.
- Copy/link rules never overwrite a differing destination without `--force` (`--dry-run` previews). Setup commands aren't covered by this and can edit any file they reach (through a `link`, even files in the main checkout); `--dry-run` only lists them.

## Removing a workspace

Remove only workspaces you created. Never pass `--force` without asking — it deletes everything (including nested workspaces) with no backup.

1. **Stop Portler** (if used): inside the workspace (or affected group members), run `portler down`, then `portler clean` (`.portler/` is local data; `workler remove --force` would delete the folder while services keep running).
2. **Remove nested workspaces first**: nonempty `.workspaces/` blocks removal; remove children at their own level after importing their history into the parent.
3. **Check `workler status`** at the source/group root: `HISTORY` runs `remove`'s offline proof — every ref, `HEAD`, and reflog commit must be reachable from a direct local source branch/tag or detached source `HEAD` (mirrors, remote-tracking refs, loose objects, and pushed commits do not count; `unknown` blocks — fix inspection instead of forcing).
4. **Import unpreserved commits deliberately**: review listed commits and ask before discarding rewritten/dropped work (never auto-restore). Run the exact-commit Bash/Git Bash fetch command `status`/refusal prints into an unused source branch (never force-fetch over one or rely on a workspace branch name; in groups, import into that member's source), then rerun `status`.
5. **Save local files separately**: `clean` (tracked only) and `preserved in source` are not permission to delete; importing history does **not** back up dirty, staged, untracked, or ignored files. `remove` neither refuses nor lists `.workler` outputs, so check what `seed` and `setup --if-missing` folders hold.
6. **Run `workler remove <name>`**: deal with each listed entry instead of `--force` (it also covers submodules, skip-worktree files, linked `git worktree`s and nested `--target` workspaces). An `add` that was interrupted shows as `broken: incomplete` and plain `remove` deletes it. In groups, every existing member must pass against its own source.

Full removal rules, limits, and PowerShell/cmd quoting notes: `reference/cli/remove` and `guide/safety`.

## Project groups & Portler

- **Project groups:** a plain folder whose `.workler` lists `project <path>` lines. `workler add feat` clones every member into `.workspaces/feat/` in the same layout on branch `feat`; address one member as `<name>/<project path>` (e.g. `workler path feat/projects/api`). Each member keeps its own `.workler`. `remote <path> <url>` lines say where members come from: `workler clone <url>` gets a shared group, `workler clone` inside it gets the newest list and missing projects (never changes existing ones). Read the listed setup commands before `--setup`. If it stops because the group's `.workler` was edited, ask before pushing the edit.
- **Portler:** each workspace gets its own ports and dev `@` volumes. With `worktrees.volumes: fork` (default where supported), `up` can seed them from the source checkout. Check the installed Portler's `guide/volumes` before changing data. Under `--prod`, a top-level `name:` shares volumes across clones. Use a separate `--volume-set` before changing data. Add `setup portler setup` in `.workler` to run Portler setup in new workspaces.

## Documentation

Read docs matching `workler --version` (e.g. `0.5.0`):
- **Pinned Markdown:** `https://raw.githubusercontent.com/YJJosh/Workler/v<version>/docs/<page>.md` (e.g. `.../v0.5.0/docs/reference/cli/remove.md`, `.../v0.5.0/docs/guide/safety.md`). For many pages: `git clone --depth 1 --branch v<version> https://github.com/YJJosh/Workler`.
- **Website (latest only):** https://yjjosh.github.io/Workler/ (`guide/rules` → `docs/guide/rules.md`; `reference/cli/` → `docs/reference/cli/index.md`).
- **Pages:** `guide/` getting-started, workspaces, rules, setup, safety, sync, nested-workspaces, project-groups, shell-helper; `reference/` configuration, generated-files, api, `cli/<command>`.
- A 404 at your tag or a rejected flag means it does not exist in your version. Follow your tag's docs over this file, and ask before upgrading Workler.
