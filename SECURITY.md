# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: use **Report a vulnerability** on the [Security tab](https://github.com/YJJosh/Workler/security) of this repository. Include the Workler version (`workler --version`), how it was installed (binary or npm), your OS and Git version, and the steps or `.workler` file that show the problem.

You get an answer in the advisory. A fix ships as a new release, and the advisory is published with it.

## Supported versions

Only the newest release gets fixes, security fixes included. Update with [`workler update`](https://yjjosh.github.io/Workler/reference/cli/update) or `npm install -g workler@latest`.

## What to look at

- [What Workler trusts](https://yjjosh.github.io/Workler/guide/safety#what-workler-trusts): Git runs the programs a repository's own configuration names, and setup commands in `.workler` run through a shell.
- [Install](https://yjjosh.github.io/Workler/guide/install#download-by-hand): how to check that a release was built by this repository's release workflow.
- [Generated files](https://yjjosh.github.io/Workler/reference/generated-files): what Workler writes, and where.

A workspace is a separate clone, not a sandbox: a program running in one can still reach the rest of your files. Workler runs the setup commands in the project's `.workler` as your user. Only use it in projects you trust, or pass `--no-setup`.
