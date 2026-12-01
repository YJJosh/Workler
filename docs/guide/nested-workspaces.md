# Nested workspaces

Workspaces are ordinary clones, so Workler also works *inside* them. Running `workler add` inside a managed workspace creates the new workspace under that workspace's own `.workspaces/` — useful when you work on multiple features and each feature workspace needs more checkouts, e.g. one per subagent:

```txt
project/
  .workspaces/
    feature-a/
      .workspaces/
        agent-1/
        agent-2/
```

```bash
cd "$(workler path feature-a)"
workler add agent-1
workler add agent-2
```

## How the nested level behaves

- **Every command operates on the nearest enclosing workler project.** `list`, `path`, `remove`, `apply`, and `add` run inside `feature-a` only see `feature-a`'s own workspaces — the root's other workspaces don't leak in.
- **Optional rules and setup commands come from the parent checkout.** When `.workler` is present, a nested workspace applies the copy checked out in its parent, and runs its `setup` lines with `WORKLER_ROOT` set to that parent—commit it if nested workspaces should inherit the rules.
- **`link` targets resolve to the immediate parent.** `agent-1/node_modules` links to `feature-a/node_modules`, which may itself be a link back to the root — the chain resolves transparently.
- **Bare `workler apply` and `workler setup` act on the immediate parent's config.** Run inside `agent-1`, they re-apply `feature-a`'s rules to, or re-run its setup commands in, `agent-1`.
- **Nesting depth is unlimited.** Each clone's `workler.root` git config points at its immediate parent, so discovery always finds the nearest level.

## Why this is useful for agents

Give each coding agent its own full checkout:

- Agents can fetch, switch branches, and commit **without any shared repository state** — no lock contention, no ref surprises, none of `git worktree`'s same-branch restrictions.
- Each agent workspace starts ready to run: `node_modules` linked, `.env` copied.
- From `feature-a`, plain `workler status` shows what every agent's checkout is doing, and [`workler branch-sync`](/reference/cli/branch-sync) mirrors each agent's branches back as `refs/workler/agent-1/...` for review — without letting an agent move any of your branches.

## Cleaning up

Nested workspaces are removed like any other, from their own level:

```bash
cd "$(workler path feature-a)"
workler remove agent-1
```

Removing `feature-a` itself from the root with `--force` also removes everything nested under it. The normal local-data check sees the ignored, non-empty `.workspaces/` entry and refuses, so nested checkouts cannot be deleted accidentally. (An empty `.workspaces/`, left behind by Workler's own lock after you removed the nested workspace, does not count.) Do not use two `branch-sync` passes as a backup: mirrors are transient and pruned. Run `workler status` in `feature-a`, deliberately import each child's needed commits into durable local parent branches using its exact-commit advice, save the child's local files, then remove that child normally. Repeat at the root to preserve the parent's needed commits before removing it. `--force` saves no files or history. See [commit preservation](/reference/cli/remove#history-preservation-policy).
