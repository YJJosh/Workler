# Install

Workler needs `git` on your `PATH`. Install it in one of two ways:

| | Standalone binary | npm package |
|---|---|---|
| Needs Node.js | no | Node.js 18 or newer |
| Platforms | macOS 13.5+ (Apple silicon, Intel), Linux with glibc 2.28+ (x64, arm64), Windows 10+ x64 | anywhere Node.js runs |
| Size | about 40 MB to download, 90 to 125 MB installed | about 100 KB |
| Library API (`import "workler"`) | no | yes |
| Update | `workler update` | `npm install -g workler@latest` |

Both run the same code and behave the same way. The binary always uses the Node.js 24 built into it and ignores `NODE_OPTIONS`; the npm package runs on your Node.js. Other Node.js variables, such as `NODE_V8_COVERAGE` and `OPENSSL_CONF`, still apply to the binary.

## Standalone binary

A single executable with Node.js built in, attached to every [GitHub release](https://github.com/YJJosh/Workler/releases) after 0.5.0. On macOS or Linux:

```bash
curl -fsSL https://github.com/YJJosh/Workler/releases/latest/download/install.sh | sh
```

On Windows, in PowerShell:

```powershell
irm https://github.com/YJJosh/Workler/releases/latest/download/install.ps1 | iex
```

The script downloads the build for your system, checks it against the release's `SHA256SUMS`, and stops if the checksum does not match. The checksum comes from the same release, so it catches a damaged or incomplete download; to check where a file was built, [verify its attestation](#download-by-hand). It installs without `sudo` or administrator rights:

| | Installs to | `PATH` |
|---|---|---|
| macOS, Linux | `~/.local/bin/workler` | prints the line to add to your shell's profile when the folder is missing |
| Windows | `%LOCALAPPDATA%\Programs\workler\workler.exe` | adds the folder to your user `PATH` |

Both scripts read these environment variables:

| Variable | Effect |
|---|---|
| `WORKLER_VERSION` | install this release, such as `0.6.0`, instead of the latest |
| `WORKLER_INSTALL_DIR` | install into this folder |
| `WORKLER_NO_MODIFY_PATH=1` | Windows only: leave the user `PATH` unchanged |

```bash
curl -fsSL https://github.com/YJJosh/Workler/releases/latest/download/install.sh | WORKLER_VERSION=0.6.0 sh
```

Run `workler update` to update (running the install command again does the same). To uninstall, delete the file (and, on Windows, its folder from your user `PATH`).

### Download by hand

Each release has these files:

| File | For |
|---|---|
| `workler-darwin-arm64.tar.gz` | macOS 13.5 or newer on Apple silicon |
| `workler-darwin-x64.tar.gz` | macOS 13.5 or newer on Intel |
| `workler-linux-x64.tar.gz` | Linux x64 (glibc 2.28 or newer) |
| `workler-linux-arm64.tar.gz` | Linux arm64 (glibc 2.28 or newer) |
| `workler-windows-x64.zip` | Windows 10 or newer, x64 (Windows on Arm runs it through emulation) |
| `SHA256SUMS` | the checksum of every file |

Check the archive, unpack it and put `workler` (or `workler.exe`) on your `PATH`:

```bash
sha256sum --check --ignore-missing SHA256SUMS   # macOS: shasum -a 256 --check --ignore-missing SHA256SUMS
tar -xzf workler-linux-x64.tar.gz workler
mv workler ~/.local/bin/
```

Each file also has a [build provenance attestation](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds), which proves it was built by this repository's release workflow, run from `main`:

```bash
gh attestation verify workler-linux-x64.tar.gz --repo YJJosh/Workler \
  --signer-workflow YJJosh/Workler/.github/workflows/prepare-release.yml \
  --source-ref refs/heads/main
```

### macOS and Windows warnings

The macOS binaries have an ad-hoc signature but are not notarized by Apple. The install script downloads with `curl`, which macOS does not mark as quarantined, so it runs at once. An archive downloaded with a browser is quarantined, and macOS refuses to open it; remove the mark after checking the checksum:

```bash
xattr -d com.apple.quarantine ~/.local/bin/workler
```

The Windows executable is not code-signed, so SmartScreen may warn about a copy downloaded with a browser.

### Linux requirements

The Linux builds need glibc 2.28 or newer (Debian 10, Ubuntu 18.10, RHEL 8 and later). Alpine and other musl systems are not supported: there, install Node.js and use the npm package.

## npm package

With Node.js 18 or newer:

```bash
npm install -g workler
```

The package also includes the [programmatic API](/reference/api). Update it with `npm install -g workler@latest`.

## Updates

Workler tells you once a day, on stderr, when a newer version is out; `workler update --check` checks at once. See [`workler update`](/reference/cli/update) for how the check works and how to turn it off (`WORKLER_NO_UPDATE_CHECK=1`).

## Both at once

The binary and the npm package can be installed together. Your shell runs whichever `workler` comes first on `PATH`; both scripts warn when another one is found first. If the install folder already holds npm's `workler` link (npm's prefix is `~/.local`), `install.sh` stops rather than replace it; pick another folder with `WORKLER_INSTALL_DIR`. `which -a workler` (or `where.exe workler` on Windows) lists them in order.

## Check the install

```bash
workler --version
workler help
```

Then continue with [Getting started](/guide/getting-started).
