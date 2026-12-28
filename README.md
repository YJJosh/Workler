<p align="center">
  <img src="https://raw.githubusercontent.com/YJJosh/Workler/main/docs/public/logo.svg" alt="Workler logo" width="96" height="96">
</p>

<h1 align="center">Workler</h1>

<p align="center">Gives every task its own full Git clone of your project, ready to run.</p>

<p align="center">
  <a href="https://yjjosh.github.io/Workler/">Documentation</a> ·
  <a href="https://yjjosh.github.io/Workler/guide/getting-started">Getting started</a> ·
  <a href="https://yjjosh.github.io/Workler/reference/cli/">CLI reference</a> ·
  <a href="https://yjjosh.github.io/Workler/reference/api">API reference</a>
</p>

![Workler creates two workspaces, shows their state and refuses to delete one with local changes](https://raw.githubusercontent.com/YJJosh/Workler/main/docs/public/demo.gif)

`workler add login-page` clones your project into `.workspaces/login-page` on a new branch. An optional `.workler` file copies or links files Git does not carry, such as `.env` and `node_modules`, and runs setup commands. So you, or several coding agents, can work on many branches at once.

## Install

Workler needs Git. On macOS or Linux:

```sh
curl -fsSL https://github.com/YJJosh/Workler/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/YJJosh/Workler/releases/latest/download/install.ps1 | iex
```

Or with npm (Node.js 18 or newer), which also includes the library API:

```sh
npm install -g workler
```

`workler update` updates the standalone binary. [Install](https://yjjosh.github.io/Workler/guide/install) covers fixed versions, checksums and manual downloads.

## Quick start

In any Git repository, with no setup first:

```sh
workler add feature-a               # clone into .workspaces/feature-a, on a new branch
cd "$(workler path feature-a)"
```

If a workspace needs local files or a command, add a `.workler` file to the project:

```txt
copy .env
seed node_modules
setup --if-missing node_modules npm install
```

- `copy` gives each workspace its own copy.
- `seed` does too, for folders the workspace will change and can rebuild.
- `link` makes a symlink to the main project's file or folder instead.
- `setup` runs a command in the new workspace; with `--if-missing`, only while that path does not exist.

[Rules](https://yjjosh.github.io/Workler/guide/rules) and [setup commands](https://yjjosh.github.io/Workler/guide/setup) say which one fits npm, pnpm and yarn projects.

> **Note:** Setup commands come from the repository, like a package manager's scripts. In a project you do not know, read its `.workler` first, or use `--no-setup`.

Everyday commands:

```sh
workler list                        # all workspaces
workler status                      # branch, local changes, commits only it has
workler sync                        # fetch, and fast-forward what is safe
workler apply feature-a             # apply changed rules again
workler setup feature-a             # run the setup commands again
workler remove feature-a            # refuses while it holds work you could lose
```

## What it does

| | |
| --- | --- |
| **[Real clones](https://yjjosh.github.io/Workler/guide/workspaces)** | Not `git worktree`: each workspace has its own branches, index and fetch state |
| **[Copy, link and seed rules](https://yjjosh.github.io/Workler/guide/rules)** | Local files and dependencies in place at once; copies are nearly free on APFS, Btrfs and XFS |
| **[Setup commands](https://yjjosh.github.io/Workler/guide/setup)** | Install or generate code once the files are there |
| **[Safe by default](https://yjjosh.github.io/Workler/guide/safety)** | Overwrites nothing without `--force`; `--dry-run` shows the plan |
| **[Sync](https://yjjosh.github.io/Workler/guide/sync)** | Status, fetch and fast-forward for all workspaces, never a merge or rebase |
| **[Full isolation](https://yjjosh.github.io/Workler/guide/rules#copying-instead-of-linking)** | `--copy-links` leaves no link into the main project; [`--no-hardlinks`](https://yjjosh.github.io/Workler/reference/cli/add) copies the Git objects too |
| **[Nested workspaces](https://yjjosh.github.io/Workler/guide/nested-workspaces)** | Workspaces inside workspaces, for parallel features and agents |
| **[Project groups](https://yjjosh.github.io/Workler/guide/project-groups)** | One `workler add` clones several repositories in the same layout; `workler clone <url>` gets the whole group on a new machine |
| **[Library API](https://yjjosh.github.io/Workler/reference/api)** | Typed JavaScript and TypeScript functions for the same operations |
| **[Coding agents](https://yjjosh.github.io/Workler/guide/agent-skill)** | A skill that teaches your agent to use Workler |

## License

[MIT](LICENSE)
