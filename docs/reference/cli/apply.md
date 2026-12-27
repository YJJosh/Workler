# workler apply

(Re-)apply the copy, link and seed rules from `.workler` to workspaces. If the optional file is absent or empty, there are no rules to apply.

```bash
workler apply [name[/<project>]] [--all] [--copy-links | --no-copy-links] [--force] [--dry-run]
```

## Behavior

| Invocation | Effect |
| --- | --- |
| `workler apply <name>` | Apply the rules to that workspace |
| `workler apply --all` | Apply the rules to every workspace (except `main`). One Git cannot read is skipped with a note; naming it is an error |
| `workler apply` (inside a workspace) | Refresh this workspace from its immediate parent's `.workler` |
| `workler apply` (in the main project) | Error — say which workspace, or `--all` |
| `workler apply <name>` (in a [project group](/guide/project-groups)) | Every cloned member from its source repository's `.workler`, then the group's own rules into the workspace folder; a member that was never cloned is skipped, and so is a symbolic link or file at a member's path or at any folder on the way to it (it is never followed), and so is a repository at a member path that is not the recorded clone of that member (an unrelated repository, or a clone made for another workspace or location); a workspace left with no member clone at all gets no group rules, since nothing can record its copy-links mode (remove it and run `add` again). Holds the group's lock and every usable source repository's lock while it runs, like `fetch` and `sync`, so a `sync` started inside a source cannot rewrite files while they are being copied |
| `workler apply <name>/<project>` (in a project group) | That one member only, from its source repository |
| `workler apply` (inside a member clone) | Refresh this clone from its source repository |
| `workler apply` (inside a group workspace folder) | Same as `apply <name>` at the group root |

For each rule, an up-to-date destination is reported `ok` and left alone; a missing source is skipped; anything else in the way is a conflict that requires `--force`. See [Safety, `--force`, `--dry-run`](/guide/safety) for the exact semantics.

Typical reasons to re-run `apply`: you edited `.workler`, `.env` changed in the main project, or a rule was skipped earlier because its source didn't exist yet.

`apply` only handles `copy`, `link` and `seed` lines; a seed is filled only where nothing exists, and an existing one is always `ok`. It never runs the `setup` commands, so refreshing a file cannot trigger a reinstall; [`workler setup`](/reference/cli/setup) re-runs those.

## Converting links to copies

`workler apply <name> --copy-links` turns a workspace that was created with symlinks into one with its own files:

```text
copied node_modules (cloned) (link rule, copied instead) (replaced existing symlink to the source)
ok     copy .env (destination matches source)
```

A symlink that still points at its source holds no data, so it is converted without `--force`; the copy is staged next to the link and swapped in, so a failed copy leaves the link in place. Anything else in the way (a directory, a symlink pointing elsewhere) is still a conflict. The mode is stored in the workspace, so later plain `apply` and `apply --all` runs keep the copies. See [Copying instead of linking](/guide/rules#copying-instead-of-linking).

## Options

| Flag | Description |
| --- | --- |
| `--all` | Every workspace; cannot be combined with `[name]` |
| `--copy-links` | Apply `link` rules as copies and remember that for the workspace. Existing symlinks to the source are converted to copies without `--force` |
| `--no-copy-links` | Go back to symlinks. The existing copies are data, so replacing them needs `--force` |
| `--force` | Replace destinations that already exist and differ |
| `--dry-run` | Print what would happen without changing anything |

## Output

Sources and destinations are printed as absolute paths. With `--all`, each workspace's lines follow an `applying <name>` heading. Status words are `ok`, `linked`, `copied`, `seeded`, `skip`, `would` and `conflict`. A `copied` or `seeded` line says whether the files were cloned or copied, and why not cloned (see [Clones and copies](/guide/rules#clones-and-copies)).

```text
ok     link node_modules (already linked)
ok     seed vendor/bundle (already seeded)
copied .env (cloned) (replaced existing regular file)
skip   copy fixtures/db.sqlite (source does not exist: /path/to/project/fixtures/db.sqlite)
```

With `--dry-run`, actions become `would ...` lines, conflicts are listed with both sides, and a summary asks for `--force`:

```text
dry run: nothing will be changed
conflict copy .env
  source:      /path/to/project/.env
  destination: /path/to/project/.workspaces/feature-a/.env (existing regular file, contents differ from source)
ok     link node_modules (already linked)
1 conflict; re-run with --force to replace the destination
```

## Errors

- No workspace named `<name>`, or no declared project `<project>` in the group.
- `--all` combined with a workspace name.
- `--copy-links` combined with `--no-copy-links`.
- Bare `apply` outside a workspace.
- Bare `apply` inside a member clone whose source repository is missing, not a repository, or behind a symbolic link. The clone is not refreshed from whatever now sits at the source path.
- A conflicting destination without `--force` — the error shows source, destination, and what is currently there. The other rules are still applied; every conflict is listed, then `apply` exits 1.

## Examples

```bash
workler apply feature-a                 # one workspace
workler apply --all                     # everything
workler apply --all --dry-run           # what would change anywhere?
workler apply feature-a --force         # take the main project's .env again
workler apply feature-a --copy-links    # convert its symlinks into independent copies
workler apply feature-a --no-copy-links --force   # and back to symlinks
cd "$(workler path feature-a)" && workler apply   # refresh from inside
workler apply feat/projects/api         # in a project group: one member only
```
