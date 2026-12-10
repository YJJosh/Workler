# workler sync

Fetch everywhere, then fast-forward each workspace's current branch.

```bash
workler sync
```

## Behavior

Two phases, both covering the main project and every workspace:

1. **Fetching** — `git fetch --prune origin` everywhere, exactly like [`workler fetch`](/reference/cli/fetch), including its [shared packs](/guide/sync#shared-packs).
2. **Updating** — where the current branch has an upstream and is strictly behind it, run a fast-forward-only merge. The merge never overwrites an ignored file (a copied `.env`, say) that the incoming commits start tracking: Git refuses, and the workspace is reported as failed with your file untouched.

Nothing is ever merged, rebased, or forced. A workspace is left untouched — with a note saying why — when:

- it has **uncommitted changes** to tracked files (untracked files, such as the ones created by copy rules, do not block a sync, and neither does a submodule checked out at another commit than the one recorded, which a fast-forward never touches; a staged submodule change does block)
- its branch has **diverged** from its upstream (`diverged, skipped`)
- it is on a **detached `HEAD`**, its branch has **no commits yet**, has **no upstream**, or its upstream is **gone** (deleted on the remote and pruned)
- its branch tracks a remote **other than `origin`**: only `origin` was fetched, so that tracking branch may be stale
- its **fetch failed** (updating against stale refs would be misleading)
- it is a **broken** clone

In a [project group](/guide/project-groups) both phases cover every member repository of the group and of its workspaces, labelled `<workspace>/<project>`. The group's lock and every usable source repository's lock are held for the duration, so a `sync` run inside a source repository at the same time fails with `LOCKED`.

Every target is still reported, but the command exits non-zero after the report
if a fetch, status inspection, or fast-forward operation failed. Intentional
skips (dirty, detached, diverged, no upstream, another remote, or no origin) are not failures.

## Output

```text
fetching:
  main       fetched origin
  feature-a  fetched origin

updating:
  main       up to date
  feature-a  fast-forwarded feature-a (2 commits)
  review-1   skipped (uncommitted changes)
  spike      diverged, skipped (ahead 1, behind 3)
  old-thing  skipped (detached HEAD at 1a2b3c4)
```

`up to date (ahead N)` means the branch is ahead of its upstream and there is nothing to pull — pushing is your call.

## Examples

```bash
workler sync                      # morning routine
workler sync && workler status    # then check what was skipped and why
```

To sync **local** branches between the root and workspaces (no remote involved), see [`workler branch-sync`](/reference/cli/branch-sync).
