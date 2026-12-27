# Keeping workspaces in sync

Because every workspace is an independent clone, each one has its own fetch/pull state and its own local branches. That isolation is the point — but it means clones drift apart. Four commands operate on the main project and all workspaces at once to manage the drift:

```bash
workler status
workler fetch
workler sync
workler branch-sync
```

None of them ever merges, rebases, or force-pushes. Everything is fast-forward-only, and anything unsafe is skipped with a note.

## `workler status` — where is everything?

One line per workspace: current branch (or detached SHA), ahead/behind vs its upstream, clean/dirty, and commit preservation:

```text
NAME       BRANCH                 UPSTREAM            STATE                                 HISTORY
main       main                   up to date          clean                                 -
feature-a  feature-a              ahead 2             dirty                                 1 commit(s) not preserved in source
review-1   main                   behind 3            clean                                 preserved in source
old-thing  (detached 1a2b3c4)     no upstream         clean                                 preserved in source
broken     -                      -                   broken: missing .git (not a clone)    unknown: workspace repository is missing or broken
```

Directories under `.workspaces/` that are not usable clones are flagged as `broken` rather than hidden. Untracked files (such as the ones created by copy rules) never count as dirty.

## `workler fetch` — update everyone's view of the remote

Runs `git fetch --prune origin` in the main project and every workspace. Workspaces without an `origin` remote are skipped with a note; a failure in one workspace (network, auth) is reported and does not stop the others. After all targets are attempted, actual failures make the command exit non-zero.

### Shared packs

Every workspace is a full clone, and each would otherwise download and store the same new history again. `fetch` and `sync` avoid that: the main project is fetched first, and then each workspace takes the main project's Git packs as hardlinks before its own fetch, so its fetch finds most objects already there. A short note says what was shared:

```text
main       fetched origin
feature-a  fetched origin; shared 2 packs, 18 MB
```

How it stays safe:

- A pack is linked only when the main project has its `.idx` and it is neither a partial clone's promisor pack nor a cruft pack. Workler first writes a `.keep` file that marks the pack as Workler's, then links the `.pack`, its `.rev` and the `.idx` last; Git up to 2.42 lists packs by their `.pack`, newer Git by the `.idx`, so neither ever sees the pack unprotected. If anything fails, that pack's files are removed again, and a link an interrupted run left without its `.idx` is redone on the next fetch. Bitmaps, `.mtimes` files, multi-pack indexes and commit graphs are never linked.
- Before a new pack is linked, Workler checks its files against the checksums Git wrote at their ends. A damaged pack is not shared (`packs not shared: main's pack 1a2b3c4d5e6f is damaged; run "git fsck" in main`), so the workspace keeps its own copies.
- `workler add` marks the packs `git clone` hardlinked the same way, right after the clone, so they stay shared too. A pack a workspace already holds is otherwise never marked later, since a repack Git is running at that moment could delete it; Workler's own repack keeps such hardlinks whole instead (`--keep-pack`), so workspaces made before Workler marked clone-time packs stay shared too.
- The `.keep` file stops Git from rewriting a shared pack in the workspace, so a `git gc` there keeps the sharing. When anything was shared or released, Workler then runs `git repack -A -d --no-pack-kept-objects --no-write-bitmap-index` in the workspace: objects already in a kept (shared) pack are left out, so the workspace's own copies of them are dropped, and `-A` turns unreachable objects loose, keeping their age, instead of deleting them, so the workspace can still reach everything it could before and Git's own `gc` prunes old unreachable objects on its usual schedule. Workler notes a pending repack in the workspace (`workler.repackPending`) before it changes any pack, so an interrupted or failed repack runs again on the next fetch; until then the workspace only holds both copies.
- Other Git processes are kept out of the way: in the main project, Git's automatic maintenance after the fetch runs in the foreground (`maintenance.autoDetach` and `gc.autoDetach` off for that fetch), so its packs hold still while workspaces link them. In each workspace Workler holds Git's maintenance lock (`objects/maintenance.lock`) while it links, fetches and repacks, with the fetch's own automatic maintenance off; Git runs it again with the next Git command there. Sharing is skipped with a note while another process holds that lock or a `git gc` is running there; a lock whose Workler process is gone, after Ctrl-C say, is cleared on the next fetch.
- A hardlink keeps its data when the main project deletes its own copy of the pack, for example in its `git gc`. A later `fetch` notices that the main project no longer has the pack, removes only Workler's `.keep` for it (`stopped sharing 1 pack that main no longer has`), and the repack folds its objects into the workspace's own pack. `.keep` files from anything else are never touched.
- Only clones Workler made from this project share its packs; another repository in the workspaces folder is left alone. Nothing is shared, with a note such as `packs not shared: the workspace is on another volume`, when hardlinks are impossible, when either repository is a partial clone (its own config says so, or it holds a promisor pack), fetches with a partial-clone filter (set at any level, even globally) or uses alternates, when Git cannot read its config, when main is a shallow clone (its packs can hold commits whose parents it lacks), when main's pack folder cannot be read, or on any other error. Sharing never makes the fetch fail.
- The workspace stays an independent repository: `remove`'s [history check](/reference/cli/remove#history-preservation-policy) and `git fsck` see a normal object store, and deleting the main project or the workspace leaves the other intact. A shared pack is one file on disk, though: Git never changes a pack in place, but a tool that writes into one changes both copies ([What Workler trusts](/guide/safety#what-workler-trusts)). A plain `git clone` of a workspace hardlinks Workler's `.keep` files along with the packs; nothing releases them there, so that clone keeps those packs whole.

To keep a workspace's objects apart from main's, create it with [`workler add --no-hardlinks`](#workspaces-with-their-own-objects).

The repack reads the workspace's whole history, so on a very large repository a fetch that brings new packs takes a little longer in each workspace.

Git stores a fetch of fewer than 100 objects as loose objects, not as a pack, so small fetches have nothing to share until the main project's next `git gc` packs them. `du` counts a hardlinked file once per run: `du -sk main/.git workspace/.git` shows the shared total, separate runs count each pack in both.

### Workspaces with their own objects

`workler add <name> --no-hardlinks` clones with `git clone --no-hardlinks`, so the workspace gets its own copy of every Git object, and `fetch` and `sync` never share packs with it. Nothing written into its `.git/objects` can then reach main's. Use it when a process in the workspace should not be able to damage main's history, such as a coding agent whose sandbox only lets it write inside the workspace folder. It costs a full copy of the history, and every fetch downloads into each such workspace on its own.

Workler records the choice in the main project's Git config (`[workler-objects "<workspace path>"]`), so nothing in the workspace can turn sharing back on, and marks the workspace too (`workler.hardlinks = false` in its Git config), so a renamed workspace folder keeps it. `remove` drops the record, and an `add` at the same path sets it afresh. In a [project group](/guide/project-groups) each member's source holds the record for its clone; removing the group workspace leaves those records, which keep nothing from sharing but a new clone at the same path, and the next `add` there sets them afresh.

This protects main's object store only; it is no sandbox. Git still runs the workspace's own config and hooks when Workler fetches there ([What Workler trusts](/guide/safety#what-workler-trusts)), `link` rules still point into main unless you add `--copy-links`, and a main project that borrows objects through Git alternates lends them to the clone as well. An existing workspace keeps its hardlinks: remove it and add it again.

## `workler sync` — fetch, then fast-forward

`sync` fetches everything, then fast-forwards each workspace's current branch where an upstream exists:

```text
fetching:
  main       fetched origin
  feature-a  fetched origin

updating:
  main       up to date
  feature-a  fast-forwarded feature-a (2 commits)
  review-1   skipped (uncommitted changes)
  spike      diverged, skipped (ahead 1, behind 3)
```

What `sync` will never do:

- touch a workspace with uncommitted changes to tracked files (untracked files don't block a sync)
- merge or rebase a branch that has **diverged** from its upstream — it is reported `diverged, skipped`
- update anything whose fetch failed (that would fast-forward onto stale refs)
- move a detached `HEAD`

## `workler branch-sync` — share local branches between clones

`fetch`/`sync` deal with the remote. `branch-sync` deals with **local** branches that exist only on your machine, syncing them across clones in both directions:

**Root → workspaces.** Every workspace gets a `workler-root` remote pointing at the main project (added even when there is no `origin`, fixed if the URL is wrong). The root's local branches are created in each workspace if missing, and fast-forwarded when strictly behind. The branch currently checked out in a workspace is never moved, and neither is a branch with local-only or diverged commits — both are skipped with a note.

**Workspaces → root.** Each workspace's local branches are mirrored back into the root as read-only refs under `refs/workler/<workspace>/<branch>`. No local branches are created in the root — inspect the mirrors with:

```bash
git for-each-ref refs/workler/
git log refs/workler/feature-a/spike
```

Stale mirrors for removed workspaces are pruned automatically.

```text
workspace feature-a
  main     up-to-date
  spike    created
  wip      skipped (checked out)
root refs (read-only, refs/workler/<workspace>/<branch>)
  feature-a  3 branches -> refs/workler/feature-a/
```

## A typical rhythm

```bash
workler status         # morning: where is everything?
workler sync           # pull what's safe everywhere
workler branch-sync    # make yesterday's local branches visible everywhere
```
