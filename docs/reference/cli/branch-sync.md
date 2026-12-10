# workler branch-sync

Sync **local** branches between the main project and every workspace — no remote involved.

```bash
workler branch-sync
```

## Behavior

Where [`workler sync`](/reference/cli/sync) deals with `origin`, `branch-sync` deals with branches that exist only on your machine. It works in both directions:

**Root → workspaces.**

1. Ensures every workspace has a `workler-root` remote pointing at the main project (added even when there is no `origin`, fixed if the URL is wrong).
2. Creates the root's local branches in each workspace where missing.
3. Fast-forwards workspace branches that are strictly behind the root's version.

A repository in the workspaces folder that Workler did not clone (no `workler.root` in its Git config), and a workspace folder whose name Git cannot use in a ref, are skipped entirely with a note.

Never touched, each skipped with a note:

- the branch currently **checked out** in a workspace, or in any linked `git worktree` made from it, and a branch a **rebase or bisect** there is working on (including the ones `rebase --update-refs` will rewrite)
- a branch with **local-only or diverged** commits

**Workspaces → root.** Each workspace's local branches are mirrored into the root as **read-only refs** under `refs/workler/<workspace>/<branch>` — no local branches are created in the root. Neither direction copies tags. Stale mirrors of removed workspaces are pruned. Workler reports every workspace, then exits non-zero if any fetch, ref update, mirror, or prune operation failed.

## Output

```text
workspace feature-a
  main     up-to-date
  develop  fast-forwarded
  spike    created
  wip      skipped (checked out)
workspace review-1
  main     up-to-date
root refs (read-only, refs/workler/<workspace>/<branch>)
  feature-a  4 branches -> refs/workler/feature-a/
  review-1   1 branch -> refs/workler/review-1/
  pruned refs/workler/old-ws/ (workspace removed)
```

## In a project group

A [project group](/guide/project-groups) has no repository of its own, so the same two directions run between every member clone and the **source repository it was cloned from**: the source's local branches are created or fast-forwarded in the clone, and the clone's branches are mirrored into the source under `refs/workler-group/<group>/<workspace>/<branch>`, where `<group>` is the group folder's name plus a short hash of its path. That namespace is separate from `refs/workler/`, so a repository's own workspace named `feat` and the group workspace `feat` never prune each other, and a repository that belongs to two groups keeps one namespace per group: pruning in one never touches the other's mirrors. Rows are labelled `<workspace>/<project>`. The group's lock and every usable source repository's lock are held for the duration, so a `branch-sync` run inside a source repository at the same time fails with `LOCKED`.

```text
workspace feat/projects/api
  main       up-to-date
  from-root  created
workspace feat/tools
  main       up-to-date
project refs (read-only, refs/workler-group/root-3f2a1b4c5d6e/<workspace>/<branch> in each source repository)
  feat/projects/api  4 branches -> refs/workler-group/root-3f2a1b4c5d6e/feat/
  feat/tools  2 branches -> refs/workler-group/root-3f2a1b4c5d6e/feat/
```

## Working with the mirrored refs

```bash
git for-each-ref refs/workler/                 # what did every workspace produce?
git log refs/workler/feature-a/spike           # inspect a workspace's branch
git diff main...refs/workler/feature-a/spike   # review it against main
git branch spike refs/workler/feature-a/spike  # adopt it as a real branch
```

This is the review flow for [nested/agent workspaces](/guide/nested-workspaces): agents commit on branches in their own clones, `branch-sync` makes those visible in the root without letting any workspace move your branches.

Mirrors are temporary synchronization refs, **not durable preservation for
[`remove`](/reference/cli/remove)**. They are pruned after removal and do not
cover every detached, stash or reflog-only commit. Import needed specific
commits into user-chosen source branches/tags and save local files before
normal removal; `--force` saves nothing.

## Examples

```bash
workler branch-sync                        # both directions, all workspaces
workler status                             # inspect commit preservation before removal
```
