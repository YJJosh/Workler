# Safety, `--force`, and `--dry-run`

Workler's file-rule commands are conservative by default: nothing that exists is overwritten by `add`/`apply`, and both commands support a dry-run plan. The `.workspaces` (or `.worktrees`) containment directory itself must be a real directory, never a symlink or junction, so creating and removing default workspaces cannot escape the project. A workspace [added with `--target`](/reference/cli/add#clones-at-a-path-you-choose) lives where you put it; `remove` deletes it only while it is still the recorded clone at its recorded path.

## Nothing is overwritten by default

`add` and `apply` never replace an existing destination. Two states count as *already done* and are reported `ok`:

- a symlink that already points at the right source (*already linked*)
- a copy whose destination content matches the source (*destination matches source*)

Anything else — a symlink pointing somewhere else, a regular file, a directory — is a **conflict**. The error shows both sides and what is currently in the way:

```text
cannot link node_modules: destination already exists
  source:      /path/to/project/node_modules
  destination: /path/to/project/.workspaces/feature-a/node_modules (existing directory)
re-run with --force to replace the destination
```

Conflicts are detected by content, not timestamps — a copied `.env` you have since edited in the workspace is a conflict, not silently "up to date".

## `--dry-run`

Available on [`apply`](/reference/cli/apply) and [`add`](/reference/cli/add). Nothing is written, cloned, or locked: it prints the plan and exits. `add` also uses this rule preflight before a real clone, so malformed rules and existing source symlink-ancestor traversal fail without leaving a workspace behind.

`apply --dry-run` runs against a workspace that already exists, so it sees the real destinations and reports exactly what it would copy, link, skip, replace, or conflict on:

```bash
$ workler apply feature-a --dry-run
dry run: nothing will be changed
conflict copy .env
  source:      /path/to/project/.env
  destination: /path/to/project/.workspaces/feature-a/.env (existing regular file, contents differ from source)
ok     link node_modules (already linked)
1 conflict; re-run with --force to replace the destination
```

`add --dry-run` prints the whole plan — clone, branch, then the rules — and creates no clone:

```bash
$ workler add feature-b --dry-run
dry run: nothing will be created
would clone /path/to/project
         to /path/to/project/.workspaces/feature-b
would create branch feature-b from HEAD
would  copy .env -> /path/to/project/.workspaces/feature-b/.env
would  link node_modules -> /path/to/project/.workspaces/feature-b/node_modules
```

One limit worth knowing: because the workspace does not exist yet, `add --dry-run` plans every rule against an empty destination, so it always reports `would` and never `conflict`. A real `add` clones the tracked files first, so a rule whose target is **committed** (a tracked `.env`, say) can still conflict at that point and stop the setup. `apply --dry-run` on the created workspace is what predicts that accurately.

## `--force`

Replaces conflicting destinations, and says what it replaced. Workler first
builds the replacement beside the destination, then moves the old entry aside
and installs the completed replacement; if construction or installation fails,
the original is preserved or restored. A symlink/junction in a rule source's
or destination's parent path is never followed and cannot be overridden with
`--force`; a direct final symlink entry remains supported.

```text
copied .env (cloned) (replaced existing regular file)
```

`--force` also appears on [`workler remove`](/reference/cli/remove), where it means something different: destructively bypass both local-file and commit-preservation checks. It saves no files or history, including nested workspaces.

## The same caution everywhere else

The safety-first stance runs through the whole CLI:

- [`workler remove`](/reference/cli/remove) refuses to delete a workspace with any local data — untracked and ignored files included, since deletion is permanent, and also changes `git status` hides (skip-worktree and assume-unchanged files, submodules with `ignore = all`), local data and unpushed commits in submodules, and linked `git worktree`s. Only what `.workler` itself produced is exempt: `copy` and `link` destinations while they still match their source (`apply` can make them again), and, as the workspace records them, `seed` paths and `setup --if-missing` paths a guarded command created, together with everything later written inside them. So seed or guard only folders that can be rebuilt (`node_modules`, `.venv`), never one that will hold data you want to keep.
- Normal removal also requires every ref/HEAD/reflog commit to be proven reachable from durable source local branches/tags or detached HEAD, using the same history assessment as `status`. Unknown blocks. Remote-tracking and branch-sync mirrors do not count; importing history does not back up dirty/untracked/ignored files. See [preservation policy and limits](/reference/cli/remove#history-preservation-policy).
- [`workler sync`](/reference/cli/sync) only ever fast-forwards; dirty workspaces and diverged branches are skipped, never merged or rebased.
- [`workler branch-sync`](/reference/cli/branch-sync) never moves a checked-out branch or one with local-only commits.
- Untracked files created by rules never count as "dirty" for the tracked-only checks of `status` and `sync`. For `remove` it depends on the rule: a `copy` output stops blocking it only while it still matches its source (an edited copied `.env` is your data and blocks it), while a recorded `seed` output never blocks it, whatever it holds now. Any other untracked or ignored file does block `remove` — it is the one command that would delete it.

## What Workler trusts

Workler runs Git in the main project and in every workspace, and Git runs the programs a repository's own configuration names: hooks (`core.hooksPath`), `core.sshCommand`, credential helpers, `remote.<name>.uploadpack`. So:

- Treat a workspace's `.git/config` like any repository's. A process that can write it (a coding agent sandboxed to the workspace folder, say) can make a later `workler fetch`, `sync` or `branch-sync` run a program as you. Workler turns off `core.fsmonitor` for its read-only checks (`list`, `status` and `remove`'s guard), and those checks run no hooks; but like any `git status` they apply the repository's clean filters (`filter.<driver>.clean`, Git LFS) to compare file contents, and commands that fetch or move branches run hooks and transport helpers on purpose.
- With [shared packs](/guide/sync#shared-packs), a workspace's pack files are hardlinks of main's: one file on disk. Git never changes a pack in place, but a tool that writes into `.git/objects/pack` in a workspace changes main's copy too. A workspace made with `add --no-hardlinks` has [its own objects](/guide/sync#workspaces-with-their-own-objects).
- Setup commands in `.workler` run through a shell by design; review the file in a project you do not know, or pass `--no-setup` (see [Setup commands](/guide/setup)).
- Workler ignores `GIT_DIR`, `GIT_WORK_TREE` and the other variables Git sets for hooks, so starting it from a hook or alias acts on the project it finds from the current folder, not on the caller's repository.
