# workler clone

Get every repository of a [project group](/guide/project-groups) with one command, for example on a new machine.

```bash
workler clone <url> [folder] [--setup] [--dry-run] [--json]
workler clone [--setup] [--dry-run] [--json]    # again, inside the group
```

`<url>` is the small Git repository that holds the group's `.workler`. [Sharing a group](/guide/project-groups#sharing-a-group) shows how to make one.

## Behavior

`workler clone <url> [folder]`:

1. Makes `folder` (default: the last part of the URL, without `.git`). It may exist if it is empty.
2. Clones the shared repository into `.workler-group/`. That is Workler's own folder: not a project, and never part of a workspace.
3. Copies its `.workler` into the group folder.
4. Clones each project that has a [`remote` line](/reference/configuration#remote-lines), on the remote's default branch. A project without one is skipped with a note.

`workler clone` without a URL, anywhere inside the group:

1. Fetches the shared repository and updates the group's `.workler`.
2. Clones the projects that are missing.

It never deletes, moves, resets or pulls a project that is there. A project that left the list keeps its folder. To update the projects themselves, use [`workler sync`](/reference/cli/sync).

| Flag | Meaning |
| --- | --- |
| `--setup` | Then run the [setup commands](#setup-commands) |
| `--dry-run` | Show what would be cloned. It downloads the list (inside a group, into the Git data of `.workler-group/`) and changes no files |
| `--json` | Print [one JSON value](#json) |

## When the list was edited here

If you changed the group's `.workler` yourself, `clone` stops, changes nothing and prints the steps to share the edit:

```bash
cp .workler .workler-group/.workler
cd .workler-group
git add .workler
git commit -m "Update the project list"
git pull --rebase
git push
```

Then run `workler clone` again. To drop the edit, delete `.workler` in the group folder and run `workler clone` again. `clone` also stops when somebody put an older version of the list back, and says what to do.

## When something fails

- A project that cannot be cloned does not stop the others. `clone` names it at the end and exits with 1. Run `workler clone` again to get the rest.
- Each repository is cloned as `.workler-clone-<name>` next to its place and moves there when it is complete. After a clone that was cut off (power loss, a full disk, a killed process) that folder stays, and the next run finishes it. Do not work in it. To start over, delete it.
- A folder that is not empty and not a repository, or a symbolic link on the way to a project, is reported and never touched.

## Setup commands

A cloned `.workler` can hold [`setup` commands](/guide/setup). They come from other people's repositories, so `clone` only lists them. Read them, then run:

```bash
workler clone --setup
```

This runs the commands of **every** project in its main checkout, in list order, and then the group's own. Lines with `--if-missing` are skipped as usual. A failing command ends that project's commands only; the group's own run when everything before succeeded. In the commands, `WORKLER_WORKSPACE` is `main`, and `WORKLER_ROOT` and `WORKLER_WORKSPACE_PATH` are the project's folder.

## Addresses and logins

Git gets each URL exactly as written, and asks for a password or key as it does for `git clone`. Workler has no logins of its own.

To use HTTPS where the list says SSH, set it once in Git:

```bash
git config --global url."https://github.com/".insteadOf git@github.com:
```

Allowed are `https://`, `http://`, `ssh://`, `git://` and `file://` URLs, `git@host:path`, and absolute paths. Refused are addresses that can start a program or that Git reads as an option (`ext::...`, unknown schemes, a leading `-`). In a `remote` line, relative paths and Windows file servers (`\\server\share`) are refused too.

## Output

```text
cloning .workler-group from git@github.com:me/shop.git
wrote  shop/.workler (2 projects)
cloning projects/api from git@github.com:me/api.git
cloned projects/api
cloning projects/web from git@github.com:me/web.git
cloned projects/web
setup commands that did not run:
  projects/web: npm install
they come from the cloned repositories; to run them: cd shop && workler clone --setup
done   2 cloned, 0 already there
path   /home/me/shop
```

Git's own progress goes to stderr.

### JSON

`--json` prints one line on stdout:

```json
{"root": "/home/me/shop", "dryRun": false, "config": "written", "unpushed": 0, "projects": [{"path": "projects/api", "status": "cloned"}], "unlisted": [], "setup": [{"project": "projects/web", "commands": ["npm install"], "status": "not-run"}]}
```

| Field | Values |
| --- | --- |
| `config` | What happened to the group's `.workler`: `written`, `updated` or `unchanged` |
| `unpushed` | Commits in `.workler-group/` that are not pushed |
| `projects[].status` | `cloned`, `finished` (a cut-off clone was completed), `present`, `no-remote`, `failed`; in a dry run also `would-clone` and `would-finish`. `reason` explains it where needed |
| `unlisted` | Projects that left the list; their folders stay |
| `setup[].status` | `not-run`, `ok`, `failed` or `skipped`. An entry without `project` is the group's own |

When a project or a setup command fails, the value is still printed and the exit code is 1. When `clone` cannot start at all (no access, an edited list), there is only the message on stderr.
