# Copy, link & seed rules

The optional `.workler` file at the project root declares what a fresh workspace needs. Without it, Workler simply creates the clone and branch. When present, it is applied automatically at the end of `workler add` and can be re-applied with [`workler apply`](/reference/cli/apply).

## The format

Line-based, like `.gitignore` but with an action first:

```txt
# full-line comment
link node_modules   # inline comment
copy .env
seed vendor/bundle
copy "some folder/file.txt"
copy 'another file.txt'
```

Each line is `<action> <path>`:

- **`link <path>`** creates a symlink in the workspace pointing back to the main project's copy.
- **`copy <path>`** copies the file or folder into the workspace.
- **`seed <path>`** copies the file or folder into a new workspace once; from then on it belongs to the workspace (see [Seeding](#seeding-a-folder-the-workspace-then-owns)).

Another action, **`setup <command>`**, runs a shell command in the new workspace once the rules are applied; `setup --if-missing <path> <command>` does so only while `<path>` is absent, which is how `link node_modules` and `pnpm install` go together. The command is taken verbatim, so the quoting and comment rules below do not apply to it — see [Setup commands](/guide/setup).

Blank lines are ignored. A `#` at the start of a line or preceded by whitespace starts a comment; a `#` inside a quoted path (or glued to a word, like `file#1.txt`) does not. Quote a path with double or single quotes if it contains spaces or `#`.

## Choosing link vs copy

| | `link` | `copy` |
| --- | --- | --- |
| Best for | Big, regenerable directories: `node_modules`, build caches | Local config a workspace may change: `.env`, local databases |
| Disk cost | None — one shared copy | Little while [cloned](#clones-and-copies), else a full copy per workspace |
| Independence | Changes are shared with the main project | Each workspace has its own |

A linked `node_modules` means a new workspace runs instantly with zero extra disk — but an `npm install` in any workspace changes the shared directory for everyone. If workspaces need different dependency states, [seed](#seeding-a-folder-the-workspace-then-owns) the folder rather than copy it: `apply` and `remove` compare a copy byte for byte, so a `node_modules` that a workspace installs into conflicts on every `apply`, and such a conflict suggests `seed`.

## Seeding a folder the workspace then owns

`copy` keeps a workspace's copy in step with the main project: `apply` reports a copy that drifted as a conflict, and `remove` only lets it go while it still matches its source. That suits `.env`, not a `node_modules` the workspace will install into. `seed` is for that case:

```txt
seed node_modules
setup --if-missing node_modules npm install
```

- `add` copies the main project's `node_modules` into the new workspace, cloned where the file system allows (see [Clones and copies](#clones-and-copies)), before any setup command runs. The guarded `npm install` then sees `node_modules` and is skipped; in a project with no `node_modules` yet, the seed is skipped and the install runs instead.
- From then on the folder is the workspace's own. `npm install` or anything else may change it; `apply` never compares, replaces or re-seeds it (`ok     seed node_modules (already seeded)`), not even with `--force`. `apply` seeds only a path where nothing exists, such as one you deleted.
- Workler records the seeded folder in the workspace, so [`workler remove`](/reference/cli/remove), `list` and `status` never count it as local data, whatever it holds now. That ends when the seeded entry itself is replaced (deleted and made again, as an editor that saves a seeded file through a new file does; emptying and refilling a folder keeps it), and when you remove the `seed` line from `.workler`. On a file system that reports no creation time, Workler cannot tell the folder from a replacement, so it records nothing, says so in a `warning:` line, and `remove` counts the folder as local data.
- A missing source is skipped, as for `copy`. Paths follow the same rules and overlap checks as `copy` and `link`, and seeds work the same way in [project groups](/guide/project-groups).

Seed only what the workspace can rebuild, as with `setup --if-missing`: removing the workspace deletes it without asking. Workler releases before this one stop at a `.workler` with a `seed` line (`unknown action "seed"`).

## Copying instead of linking

The choice above is made once, in `.workler`, for every workspace. When a single workspace needs to be fully independent — it will upgrade dependencies, or an agent in it must not touch shared state — pass `--copy-links` and its `link` rules are applied as copies instead:

```bash
workler add isolated --copy-links        # new workspace, no link back into main
workler apply feature-a --copy-links     # convert an existing workspace
```

Converting replaces each symlink that still points at its source with a copy of that source. This needs no `--force`, because such a link holds no data of its own; every other kind of destination follows the usual [conflict rules](/guide/safety). Links inside the copy are handled as for any [copy](#links-in-a-copied-tree).

The mode is recorded in the workspace (`workler.copyLinks` in its Git config), so a later `workler apply` or `workler apply --all` keeps the copies rather than reporting them as conflicts with their `link` rule. From then on those destinations behave exactly like `copy` rules: if the copy and the source drift apart, `apply` reports a conflict until you pass `--force`.

To go back, run `workler apply <name> --no-copy-links --force`. `--force` is required because the copies are now real data that the symlinks would replace.

## Clones and copies

Every copy (a `copy` or `seed` rule, or a `link` rule under `--copy-links`) is built under a temporary `.workler-<id>.tmp` name next to its destination and renamed into place once complete, so an interrupted copy never looks finished.

Where the file system supports it, the files are **cloned** rather than copied: the clone shares its data blocks with the source until either side changes a file, so a large folder takes almost no space or time at first, and edits on either side stay private to that side. Each applied copy says how it was made:

```text
copied node_modules (cloned)
copied .env (copied: small file)
copied data.db (copied: another volume, or a file system without clones)
copied cache (mixed: 41,233 cloned, 12 copied)
```

| Platform | What happens |
| --- | --- |
| macOS (APFS) | One `clonefile` call clones the whole file or folder, reached through `osascript`, so Workler stays free of dependencies. Folder times are then set back to the source's. A single file of up to 1 MiB is copied instead (`copied: small file`), since starting `osascript` takes longer than copying it, and like any ordinary copy that drops its extended attributes. On another volume, on HFS+ or when `osascript` fails, Workler makes an ordinary copy and names the reason. |
| Linux (Btrfs, XFS and other file systems with reflinks) | Each file is cloned on its own. When the file system refuses (ext4, tmpfs, another file system), the rest of the rule is copied instead, and a rule that cloned some files first reports `mixed` with both counts. |
| Windows | Always an ordinary copy; a folder link with an absolute target (every junction) is copied as a junction, other links as symlinks, and a relative folder link becomes a junction where Windows refuses symlinks (no Developer Mode or elevated shell). |

Workler reports `cloned` only after the file system made a clone; it never claims one it did not verify, and it never falls back to a link. Symlinks are always copied as links, with their targets as written; modes and timestamps are kept (a macOS clone drops setuid and setgid bits). A tree holding sockets, FIFOs or device files cannot be copied: the rule fails and names the entry.

Two things to know about clones:

- `du` and Finder count every clone at full size, although the blocks are shared. To see what a workspace really costs, compare free space with `df` before and after.
- A clone takes space only as its files change. A later write, such as `npm install` replacing files, can therefore fail with "no space left on device" on a nearly full disk even though the copy itself succeeded.

### Links in a copied tree

Symlinks are copied as links, never followed, and then checked so that the copy never writes into the main project:

- **Relative links** (every `node_modules/.bin` entry, the `node_modules/<pkg> -> ../packages/<pkg>` links of npm, pnpm and Yarn workspaces) stay as they are, so they resolve inside the workspace.
- **Absolute links into the copied tree** become relative links within the copy.
- **Absolute links anywhere else in the main project** (a monorepo package, a shared config) are re-aimed at the same place in the workspace. This holds for any spelling of the project path, such as macOS `/var/...` for `/private/var/...`, or a symlinked folder that leads to the project. If that place does not exist in the workspace (an untracked folder that only the main project has), the link dangles there rather than reaching back into the main project. Links into the project's workspaces folder are left alone.
- **Links outside the project** are kept as they are.

In a [project group](/guide/project-groups), "the project" is the repository whose `.workler` holds the rule: a member's absolute link into a sibling repository still points at the main checkout of that sibling. Use relative links between members, or copy such folders with a group-level rule.

A copy whose links were re-aimed still counts as matching its source, so `apply` reports it `ok` and `remove` treats it as rule output.

A copied Python virtual environment (any folder holding a `pyvenv.cfg`) gets a `warning:` line. Its scripts, `pyvenv.cfg` and `bin/activate` name the main project's environment by absolute path, so `pip install` in the copy would install into the main project. Drop the rule for it and create the environment in each workspace instead, for example with `setup --if-missing .venv python3 -m venv .venv`.

## Path restrictions

Paths must stay inside the project. The parser rejects, with the line, column, and offending line content:

- absolute paths
- paths containing `..`
- `.` (the whole project/workspace root)
- `.git` (including leading `./` and case variants)
- `.workspaces` and `.worktrees`
- duplicate or parent/child-overlapping rule paths

Backslashes and forward slashes are both treated as separators so committed
rules keep the same meaning on every supported platform.

```text
.workler:3:6: paths with ".." are not allowed: "../outside"
  3 | copy ../outside
```

## How rules are applied

For each rule, the destination inside the workspace is inspected first:

- **Source missing** → the rule is skipped with a note (`skip ... source does not exist`). This is fine — e.g. `link node_modules` before anyone has run `npm install`.
- **Already correct** → reported as `ok` and left alone. A symlink that already points at the right source counts as *already linked*; a copy whose destination content matches the source is reported as *destination matches source*. A rule path that is itself a link whose target is gone counts as a missing source and is skipped (`source does not exist`); dangling links *inside* a copied folder are copied as they are.
- **Fresh** → the symlink is created (`linked`) or the content copied (`copied`, or `seeded` for a seed).
- **Seed destination exists** → always `ok`, whatever it holds: `already seeded` when it is the entry the seed made, `destination exists; a seed never replaces it` otherwise. A seed never replaces anything.
- **Anything else** — a symlink pointing elsewhere, a regular file, a directory — is a **conflict**. Nothing is overwritten; see [Safety, `--force`, `--dry-run`](/guide/safety).

Workler never follows a symlink or junction in a rule source's or
destination's parent path. That case is refused even with `--force`, and is
caught during workspace-creation preflight when already present in the source,
because traversal could read, write, or delete outside the managed trees. A
symlink at the rule path itself is still supported; only symlink *ancestors*
are refused.

### Links on POSIX and on Windows

On macOS and Linux, links are relative symlinks, so a workspace keeps working if the whole project directory is moved.

On Windows the behavior differs by source type, and it is worth knowing before you write a `link` rule:

- **A directory source** (`link node_modules`) becomes a **junction**. Junctions need no elevation, but Windows stores their target as an **absolute** path — so moving the project directory breaks them. Run [`workler apply <name> --force`](/reference/cli/apply) (or `apply --all --force`) from the main project after a move to repoint them: a link to the old path is a conflict, and a bare `apply` inside the workspace cannot find its moved parent.
- **A file source** (`link .env.local`) becomes a real symlink, which on Windows requires **Developer Mode or an elevated shell**. Without that privilege the rule fails with `EPERM`; Workler does not silently fall back to copying. Use `copy` instead for files if you would rather not enable Developer Mode.

## Re-applying rules

Rules are applied when a workspace is created, but you can refresh at any time — after editing `.workler`, or after `.env` changed in the main project:

```bash
workler apply feature-a          # one workspace
workler apply --all              # every workspace
workler apply                    # run inside a workspace: refresh from its parent
workler apply feature-a --dry-run
```

`apply` follows the same conflict rules as `add`: an up-to-date destination is `ok`, a differing one is a conflict until you pass `--force`. Rules run sequentially, not as one transaction; if a later rule fails, earlier successful rules remain applied.

`apply` only touches copy, link and seed rules. To re-run the `setup` commands, use [`workler setup`](/reference/cli/setup).

## Commit the file

If you use `.workler`, commit it so it documents what a working checkout needs and [nested workspaces](/guide/nested-workspaces) inherit the same rules and setup commands.
