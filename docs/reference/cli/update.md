# workler update

Update Workler to the latest release, or check whether one exists.

```bash
workler update [--check [--json] | --force]
```

| Flag | Meaning |
| --- | --- |
| `--check` | Only report whether a newer version exists; exits 0 either way |
| `--json` | With `--check`: print `{"current", "latest", "updateAvailable", "install"}`. `install` is `binary`, `npm`, `pnpm`, `yarn`, `bun`, `project`, `npx` or `source` |
| `--force` | Reinstall even when this version is the latest (repairs a damaged binary) |

## Standalone binary

For the [standalone binary](/guide/install#standalone-binary), `update` does what the install script does, in place:

1. Looks up the latest release on GitHub.
2. Downloads this system's archive and the release's `SHA256SUMS`, over HTTPS only, and stops if the checksum does not match. As with the install script, this catches a damaged or incomplete download; to check where a file was built, [verify its attestation](/guide/install#download-by-hand).
3. Unpacks it beside the current binary and runs it once; a build that does not start leaves the current one in place.
4. Replaces the binary the command runs from (symlinks are followed). On Windows the old `workler.exe` is renamed to `workler.exe.<n>.old` first, because Windows does not let a running program be overwritten; the next update deletes it.

`update` needs write access to the binary's folder. It refuses to run as root on a binary another user owns, so `sudo` cannot leave a root-owned file in your home folder. It honours `HTTPS_PROXY` and `NO_PROXY`.

## npm package and source checkouts

`update` never changes an npm install, which belongs to npm. When a newer version exists it prints the command to run and exits with status 1: `npm install -g workler@latest` for a global install (`pnpm add -g`, `yarn global add` or `bun add -g` for those package managers' global installs), `npm install workler@latest` for a project dependency, and `git pull && npm run build` for a build from a Git checkout. `--check` works for every install; npm installs compare against the version on npm.

## New-version notice

After a command succeeds, Workler prints one line to stderr when a newer version is out:

```text
workler 0.7.0 is available (you have 0.6.0); run: workler update
```

It shows the line at most once a day. The lookup runs at most once a day in a separate background process, so a command never waits on the network and works the same offline. It asks GitHub (the standalone binary) or the npm registry (the npm package) for the latest version and stores the answer in Workler's cache folder: `~/.cache/workler` (or `$XDG_CACHE_HOME/workler`) on Linux, `~/Library/Caches/workler` on macOS and `%LOCALAPPDATA%\workler` on Windows.

There is no notice, and no lookup:

- when stdout or stderr is not a terminal (in scripts, pipes and `$(...)`);
- when `CI` is set, or `WORKLER_NO_UPDATE_CHECK=1` or `NO_UPDATE_NOTIFIER` is set;
- for `path`, `shell-init`, `help`, `--version`, `update` and any `--help`;
- as root, for a source checkout, for `npx`, and for Workler installed as a dependency in a project's `node_modules` (the project pins its version).

## Examples

```sh
workler update --check
workler update
WORKLER_NO_UPDATE_CHECK=1 workler status   # no notice
```
