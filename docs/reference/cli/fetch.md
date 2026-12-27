# workler fetch

Fetch from `origin` in the main project and every workspace.

```bash
workler fetch
```

## Behavior

Runs `git fetch --prune origin` everywhere. Because every workspace is an independent clone with its own fetch state, fetching in one does nothing for the others — this command covers them all in one go.

- Workspaces without an `origin` remote are skipped with a note.
- A failing fetch (network, auth) is reported for that workspace and does not stop the others. After every workspace has been attempted, the command exits non-zero if any fetch failed.
- Broken clones are skipped with their reason.
- The main project is fetched first. Each workspace then shares the main project's Git packs through hardlinks before its own fetch and repacks afterwards, so it stores only what the main project lacks; its line ends with `; shared <n> packs, <size>` when it took new ones, or with a `packs not shared: <reason>` note. A workspace made with `add --no-hardlinks` never shares packs, and its line has no note. Sharing never makes the fetch fail. See [Shared packs](/guide/sync#shared-packs).
- In a [project group](/guide/project-groups) every member repository of the group and of its workspaces is fetched, labelled `<workspace>/<project>`. The group's lock and every usable source repository's lock are held for the duration.

Nothing is merged or checked out — working trees are untouched. Use [`workler sync`](/reference/cli/sync) to also fast-forward.

## Output

```text
main       fetched origin
feature-a  fetched origin; shared 2 packs, 18 MB
elsewhere  fetched origin; packs not shared: the workspace is on another volume
local-exp  skipped (no origin remote)
flaky      failed: could not read from remote repository
```

## Examples

```bash
workler fetch && workler status   # update, then see who is behind
```
