# workler api

Run one library operation from another program, without loading the npm package.

```bash
echo '{"method": "listWorkspaces", "args": ["/path/to/project"]}' | workler api
```

The request is one JSON object on stdin, the reply one JSON line on stdout:

```json
{"ok": true, "value": []}
{"ok": false, "code": "WORKSPACE_DIRTY", "message": "...", "details": {"name": "feat", "entries": [{"path": "notes.txt", "kind": "untracked"}]}}
```

`workler api` exits 0 when the operation succeeded and 1 when it failed. `code` is an error code of the [library API](/reference/api), or `null` for a failure that is not one of Workler's own. `details` is that error's `details`, or `null`; for a failed setup command, `details.results` holds its output. A request it cannot read is `INVALID_OPTIONS`.

| Method | Arguments |
| --- | --- |
| `createWorkspace` | project folder, options |
| `identifyWorkspace` | folder |
| `inspectProject` | project folder |
| `listWorkspaces` | project folder, options (optional) |
| `removeWorkspace` | project folder, workspace name, options (optional) |

Arguments and results are those of the [library API](/reference/api). Every folder is an absolute path; `workler api` never uses the current folder. Options that are functions (progress callbacks) cannot be passed. `createWorkspace` runs the project's `setup` commands unless `setup` is `false`, as in the library, and returns their output in `value.setup` instead of printing it.

## Check for it first

`workler version --json` prints `{"version": "0.7.0", "api": 1}`. `api` goes up when a method or the reply changes in a way callers must handle. A Workler without this command rejects `--json`.
