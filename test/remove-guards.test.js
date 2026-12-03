'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, makeProject, makeRepo, makeTempDir, runCli } = require('./helpers');

function identify(repo) {
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'workler tests');
}

// A project whose `lib` is a submodule cloned from a local repository.
function projectWithSubmodule(t) {
  const sub = makeRepo(t, { includeWorkler: false });
  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  git(root, 'commit', '-qm', 'add submodule');
  return root;
}

function initSubmodules(workspace) {
  identify(workspace);
  git(workspace, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  identify(path.join(workspace, 'lib'));
}

function assertRefused(root, name, code, pattern) {
  assert.throws(() => api.removeWorkspace(root, name), (error) => error.code === code && pattern.test(error.message));
  assert.ok(fs.existsSync(path.join(root, '.workspaces', name)), `${name} must survive`);
}

test('remove refuses a file changed under skip-worktree or assume-unchanged', (t) => {
  const root = makeProject(t);
  for (const [name, flag] of [['skip', '--skip-worktree'], ['assume', '--assume-unchanged']]) {
    const workspace = api.createWorkspace(root, { name });
    git(workspace.path, 'update-index', flag, 'README.md');
    fs.writeFileSync(path.join(workspace.path, 'README.md'), 'local edit\n');
    assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
    assertRefused(root, name, 'WORKSPACE_DIRTY', /hidden by skip-worktree or assume-unchanged\): README\.md/);
  }
});

test('remove allows skip-worktree files that are unchanged or absent (sparse checkout)', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'sparse' });
  git(workspace.path, 'update-index', '--skip-worktree', 'README.md', '.workler');
  fs.rmSync(path.join(workspace.path, 'README.md'));
  assert.strictEqual(api.removeWorkspace(root, 'sparse').name, 'sparse');
});

test('remove refuses unpushed commits in a submodule, also after deinit', (t) => {
  const root = projectWithSubmodule(t);
  for (const name of ['sub-commit', 'sub-deinit']) {
    const workspace = api.createWorkspace(root, { name });
    initSubmodules(workspace.path);
    const lib = path.join(workspace.path, 'lib');
    git(lib, 'checkout', '-q', '-b', 'mine');
    fs.writeFileSync(path.join(lib, 'mine.txt'), 'mine\n');
    git(lib, 'add', '-A');
    git(lib, 'commit', '-qm', 'mine');
    git(lib, 'checkout', '-q', '--detach', 'HEAD~1');
    if (name === 'sub-deinit') {
      git(workspace.path, 'submodule', 'deinit', '-q', '--force', 'lib');
    }
    assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
    assertRefused(root, name, 'WORKSPACE_HISTORY', /1 commit\(s\) in submodule .* on none of its remote-tracking branches/);
  }
});

test('remove sees submodule edits even when .gitmodules says ignore = all', (t) => {
  const root = projectWithSubmodule(t);
  git(root, 'config', '-f', '.gitmodules', 'submodule.lib.ignore', 'all');
  git(root, 'commit', '-qam', 'ignore submodule');
  const workspace = api.createWorkspace(root, { name: 'ignored-sub' });
  initSubmodules(workspace.path);
  fs.writeFileSync(path.join(workspace.path, 'lib', 'README.md'), 'edited\n');
  fs.writeFileSync(path.join(workspace.path, 'lib', 'notes.txt'), 'notes\n');
  assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
  assertRefused(root, 'ignored-sub', 'WORKSPACE_DIRTY', /lib\/notes\.txt/);
});

test('remove allows a workspace whose submodules are clean and pushed', (t) => {
  const root = projectWithSubmodule(t);
  const workspace = api.createWorkspace(root, { name: 'clean-sub' });
  initSubmodules(workspace.path);
  assert.strictEqual(api.removeWorkspace(root, 'clean-sub').name, 'clean-sub');
});

test('remove refuses a workspace with a linked git worktree', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'hosts-worktree' });
  const linked = path.join(makeTempDir(t), 'linked');
  git(workspace.path, 'worktree', 'add', '-q', linked, '-b', 'side');
  assertRefused(root, 'hosts-worktree', 'WORKSPACE_DIRTY', /linked git worktree: /);
});

test('remove works when status.showUntrackedFiles is no', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'quiet-status' });
  git(workspace.path, 'config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(workspace.path, 'notes.txt'), 'notes\n');
  assertRefused(root, 'quiet-status', 'WORKSPACE_DIRTY', /untracked: notes\.txt/);
  fs.rmSync(path.join(workspace.path, 'notes.txt'));
  assert.strictEqual(api.removeWorkspace(root, 'quiet-status').name, 'quiet-status');
});

test('a .workspaces symlink in a workspace is local data, not the lock folder', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'linked-folder' });
  fs.symlinkSync(makeTempDir(t), path.join(workspace.path, '.workspaces'));
  assertRefused(root, 'linked-folder', 'WORKSPACE_DIRTY', /\.workspaces/);
});

test('remove refuses a workspace that hosts a nested --target workspace', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'outer' });
  const inner = path.join(makeTempDir(t), 'inner');
  api.createWorkspace(workspace.path, { name: 'inner', target: inner });
  assertRefused(root, 'outer', 'WORKSPACE_DIRTY', /nested workspaces made with --target/);
  api.removeWorkspace(workspace.path, 'inner');
  assert.strictEqual(api.removeWorkspace(root, 'outer').name, 'outer');
});

test('a default workspace is named by its folder, whatever workler.name says', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'aaa' });
  api.createWorkspace(root, { name: 'zzz' });
  git(workspace.path, 'config', 'workler.name', 'zzz');
  const names = api.listWorkspaces(root).map((item) => item.name);
  assert.deepStrictEqual(names.filter((name) => name === 'zzz'), ['zzz']);
  assert.ok(names.includes('aaa'));
  api.removeWorkspace(root, 'zzz');
  assert.ok(fs.existsSync(workspace.path), 'aaa must survive removing zzz');
});

test('remove explains commits that main has only on a remote-tracking branch', (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  const other = path.join(makeTempDir(t), 'other');
  git(path.dirname(other), 'clone', '-q', remote, other);
  identify(other);
  fs.writeFileSync(path.join(other, 'b.txt'), 'b\n');
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', 'teammate');
  git(other, 'push', '-q');
  git(root, 'fetch', '-q');
  api.createWorkspace(root, { name: 'behind' });
  const workspace = path.join(root, '.workspaces', 'behind');
  git(workspace, 'fetch', '-q', remote, 'main:refs/remotes/origin/main');

  const result = runCli(root, 'remove', 'behind');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /on the upstream of the source's current branch/);
  assert.match(result.stderr, /merge --ff-only @\{upstream\}/);
  assert.doesNotMatch(result.stderr, /keep-/);
});

test('a clone an interrupted add left is listed as incomplete and removable without --force', (t) => {
  const root = makeProject(t);
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(root, `file${i}.txt`), `content ${i}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  const workspace = api.createWorkspace(root, { name: 'cut' });
  // What Ctrl-C during the checkout leaves: no index, some files missing, one half written.
  git(workspace.path, 'config', 'workler.addIncomplete', 'true');
  fs.rmSync(path.join(workspace.path, '.git', 'index'));
  fs.rmSync(path.join(workspace.path, 'file3.txt'));
  fs.writeFileSync(path.join(workspace.path, 'file4.txt'), 'cont');

  const status = runCli(root, 'status');
  assert.match(status.stdout, /cut\s+-\s+-\s+broken: incomplete: its add was interrupted/);
  const again = runCli(root, 'add', 'cut');
  assert.match(again.stderr, /an earlier add of cut was interrupted; `workler remove cut` deletes it/);

  fs.writeFileSync(path.join(workspace.path, 'mine.txt'), 'mine\n');
  assertRefused(root, 'cut', 'WORKSPACE_DIRTY', /untracked: mine\.txt/);
  fs.rmSync(path.join(workspace.path, 'mine.txt'));
  fs.writeFileSync(path.join(workspace.path, 'file1.txt'), 'edited after the interrupted add\n');
  assertRefused(root, 'cut', 'WORKSPACE_DIRTY', /uncommitted: file1\.txt/);
  fs.writeFileSync(path.join(workspace.path, 'file1.txt'), 'content 1\n');
  assert.ok(!fs.existsSync(path.join(workspace.path, '.git', 'index')), 'the check writes no index');
  assert.strictEqual(api.removeWorkspace(root, 'cut').name, 'cut');
});

test('a finished add leaves no incomplete mark', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'done' });
  assert.throws(() => git(workspace.path, 'config', '--get', 'workler.addIncomplete'));
});

test('remove points at apply --force for copies that no longer match their source', (t) => {
  const root = makeProject(t, { workler: 'copy .env\n' });
  api.createWorkspace(root, { name: 'stale-copy' });
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=2\n');
  const result = runCli(root, 'remove', 'stale-copy');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /copy rule outputs that differ from their source.*workler apply stale-copy --force/);
});

test('remove names a folder in .workspaces that is not a clone instead of saying it is missing', (t) => {
  const root = makeProject(t);
  fs.mkdirSync(path.join(root, '.workspaces', 'plain'), { recursive: true });
  const result = runCli(root, 'remove', 'plain', '--force');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /plain is not a Workler clone/);
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'plain')));
});

test('a locked linked worktree whose folder is away still blocks remove; a prunable one does not', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'away' });
  const base = makeTempDir(t);
  git(workspace.path, 'worktree', 'add', '-q', path.join(base, 'locked'), '-b', 'locked');
  git(workspace.path, 'worktree', 'lock', path.join(base, 'locked'));
  fs.rmSync(path.join(base, 'locked'), { recursive: true, force: true });
  assertRefused(root, 'away', 'WORKSPACE_DIRTY', /linked git worktree: .*locked/);

  git(workspace.path, 'worktree', 'unlock', path.join(base, 'locked'));
  assert.strictEqual(api.removeWorkspace(root, 'away').name, 'away');
});

test('remove prefers the workspace spelled exactly as given', { skip: process.platform !== 'linux' }, (t) => {
  const root = makeProject(t);
  const composed = api.createWorkspace(root, { name: 'café', branch: 'composed' });
  const decomposed = path.join(root, '.workspaces', 'café');
  fs.cpSync(composed.path, decomposed, { recursive: true });
  fs.writeFileSync(path.join(decomposed, 'keep.txt'), 'keep\n');
  assert.strictEqual(api.removeWorkspace(root, 'café').path, composed.path);
  assert.ok(fs.existsSync(path.join(decomposed, 'keep.txt')));
});

test('remove sees a submodule that keeps its own .git folder, and worktrees of submodules', (t) => {
  const sub = makeRepo(t, { includeWorkler: false });
  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  git(root, 'commit', '-qm', 'add submodule');

  const embedded = api.createWorkspace(root, { name: 'embedded' });
  identify(embedded.path);
  fs.rmSync(path.join(embedded.path, 'lib'), { recursive: true, force: true });
  git(path.dirname(embedded.path), 'clone', '-q', sub, path.join(embedded.path, 'lib'));
  identify(path.join(embedded.path, 'lib'));
  fs.writeFileSync(path.join(embedded.path, 'lib', 'notes.txt'), 'notes\n');
  assertRefused(root, 'embedded', 'WORKSPACE_DIRTY', /lib\/notes\.txt/);
  fs.rmSync(path.join(embedded.path, 'lib', 'notes.txt'));
  git(path.join(embedded.path, 'lib'), 'commit', '-q', '--allow-empty', '-m', 'local only');
  git(path.join(embedded.path, 'lib'), 'checkout', '-q', '--detach', 'HEAD~1');
  assertRefused(root, 'embedded', 'WORKSPACE_HISTORY', /in submodule lib/);

  const withWorktree = api.createWorkspace(root, { name: 'sub-worktree' });
  initSubmodules(withWorktree.path);
  git(path.join(withWorktree.path, 'lib'), 'worktree', 'add', '-q', '--detach', path.join(makeTempDir(t), 'lib-wt'));
  assertRefused(root, 'sub-worktree', 'WORKSPACE_DIRTY', /linked git worktree: .*lib-wt/);
});

test('hidden changes include the executable bit and names with a line break', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'line\nbreak.txt'), 'x\n');
  fs.writeFileSync(path.join(root, 'run.sh'), 'echo\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  const workspace = api.createWorkspace(root, { name: 'modes' });
  git(workspace.path, 'update-index', '--assume-unchanged', 'run.sh', 'line\nbreak.txt');
  assert.strictEqual(api.removeWorkspace(root, 'modes').name, 'modes', 'unchanged flagged files are no data');

  const again = api.createWorkspace(root, { name: 'modes' });
  git(again.path, 'update-index', '--assume-unchanged', 'run.sh', 'line\nbreak.txt');
  fs.chmodSync(path.join(again.path, 'run.sh'), 0o755);
  assertRefused(root, 'modes', 'WORKSPACE_DIRTY', /hidden by skip-worktree or assume-unchanged\): run\.sh/);
  fs.chmodSync(path.join(again.path, 'run.sh'), 0o644);
  fs.writeFileSync(path.join(again.path, 'line\nbreak.txt'), 'edited\n');
  assertRefused(root, 'modes', 'WORKSPACE_DIRTY', /line\\nbreak\.txt/);
});

test('a submodule pinned below its remote branches is preserved when main has that commit', (t) => {
  const sub = makeRepo(t, { includeWorkler: false });
  fs.writeFileSync(path.join(sub, 'v2.txt'), 'v2\n');
  git(sub, 'add', '-A');
  git(sub, 'commit', '-qm', 'v2');
  git(sub, 'tag', 'v2');
  git(sub, 'reset', '-q', '--hard', 'HEAD~1');
  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  git(path.join(root, 'lib'), 'checkout', '-q', 'v2');
  git(root, 'add', 'lib');
  git(root, 'commit', '-qm', 'pin lib at v2');
  git(sub, 'tag', '-d', 'v2');
  const workspace = api.createWorkspace(root, { name: 'pinned' });
  initSubmodules(workspace.path);
  assert.strictEqual(api.removeWorkspace(root, 'pinned').name, 'pinned');
});

test('the fast-forward advice is only given for commits on the upstream of main\'s branch', (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  api.createWorkspace(root, { name: 'pushed' });
  const workspace = path.join(root, '.workspaces', 'pushed');
  identify(workspace);
  git(workspace, 'remote', 'set-url', 'origin', remote);
  git(workspace, 'commit', '-q', '--allow-empty', '-m', 'feature work');
  git(workspace, 'push', '-q', 'origin', 'pushed');
  git(root, 'fetch', '-q');
  const result = runCli(root, 'remove', 'pushed');
  assert.strictEqual(result.status, 1);
  assert.doesNotMatch(result.stderr, /merge --ff-only/);
  assert.match(result.stderr, /keep-/);
});

test('a setup guard below a link rule output still skips its command', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t, { workler: `link venv\nsetup --if-missing venv/bin/python ${process.execPath} -e "require('fs').writeFileSync('ran','')"\n` });
  fs.mkdirSync(path.join(root, 'venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'venv', 'bin', 'python'), '');
  const result = runCli(root, 'add', 'venv-ok');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'venv-ok', 'ran')));
});

test('remove with the wrong case suggests the real name', (t) => {
  const root = makeProject(t);
  api.createWorkspace(root, { name: 'feat' });
  const result = runCli(root, 'remove', 'Feat');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /workspace not found: Feat \(did you mean feat\?\)/);
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'feat')));
});

test('submodule checks hold when the project is reached through a symlinked path', { skip: process.platform === 'win32' }, (t) => {
  const root = projectWithSubmodule(t);
  const workspace = api.createWorkspace(root, { name: 'aliased' });
  initSubmodules(workspace.path);
  fs.writeFileSync(path.join(workspace.path, 'lib', 'notes.txt'), 'notes\n');
  git(workspace.path, 'config', '-f', '.gitmodules', 'submodule.lib.ignore', 'all');
  const alias = path.join(makeTempDir(t), 'alias');
  fs.symlinkSync(root, alias);
  assert.throws(() => api.removeWorkspace(alias, 'aliased'), (error) => error.code === 'WORKSPACE_DIRTY' && /lib\/notes\.txt/.test(error.message));
});

test('a workspace that removed a submodule with git rm can still be removed', (t) => {
  const root = projectWithSubmodule(t);
  const workspace = api.createWorkspace(root, { name: 'dropped' });
  initSubmodules(workspace.path);
  git(workspace.path, 'rm', '-q', 'lib');
  git(workspace.path, 'commit', '-qm', 'drop lib');
  git(root, 'fetch', '-q', workspace.path, 'HEAD:refs/heads/dropped-lib');
  assert.strictEqual(api.removeWorkspace(root, 'dropped').name, 'dropped');
});

test('an exact record name wins over a workspace in another Unicode form', (t) => {
  const root = makeProject(t);
  const decomposed = api.createWorkspace(root, { name: 'café', branch: 'decomposed' });
  git(root, 'config', '--local', 'workler-workspace.café.path', path.join(makeTempDir(t), 'gone'));
  const result = api.removeWorkspace(root, 'café');
  assert.strictEqual(result.missing, true);
  assert.ok(fs.existsSync(decomposed.path), 'the other spelling must survive');
});

test('no fast-forward advice when main has diverged from its upstream', (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  const other = path.join(makeTempDir(t), 'other');
  git(path.dirname(other), 'clone', '-q', remote, other);
  identify(other);
  git(other, 'commit', '-q', '--allow-empty', '-m', 'theirs');
  git(other, 'push', '-q');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'ours');
  git(root, 'fetch', '-q');
  api.createWorkspace(root, { name: 'diverged' });
  const workspace = path.join(root, '.workspaces', 'diverged');
  git(workspace, 'fetch', '-q', remote, 'main:refs/remotes/origin/main');
  const result = runCli(root, 'remove', 'diverged');
  assert.strictEqual(result.status, 1);
  assert.doesNotMatch(result.stderr, /merge --ff-only/);
});

test('an interrupted add accepts one half-written file, not several short ones', (t) => {
  const root = makeProject(t);
  for (let i = 0; i < 3; i += 1) fs.writeFileSync(path.join(root, `file${i}.txt`), `line one\nline two ${i}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  const workspace = api.createWorkspace(root, { name: 'short' });
  git(workspace.path, 'config', 'workler.addIncomplete', 'true');
  fs.rmSync(path.join(workspace.path, '.git', 'index'));
  fs.writeFileSync(path.join(workspace.path, 'file0.txt'), 'line one\n');
  fs.writeFileSync(path.join(workspace.path, 'file1.txt'), '');
  assertRefused(root, 'short', 'WORKSPACE_DIRTY', /uncommitted: file[01]\.txt/);
  fs.writeFileSync(path.join(workspace.path, 'file1.txt'), 'line one\nline two 1\n');
  assert.strictEqual(api.removeWorkspace(root, 'short').name, 'short');
});

test('remove checks a submodule whose .git file names a Git folder elsewhere', (t) => {
  const sub = makeRepo(t, { includeWorkler: false });
  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  git(root, 'commit', '-qm', 'add submodule');
  fs.writeFileSync(path.join(root, '.gitignore'), '*.log\n');
  const workspace = api.createWorkspace(root, { name: 'separate' });
  fs.rmSync(path.join(workspace.path, 'lib'), { recursive: true, force: true });
  git(path.dirname(workspace.path), 'clone', '-q', '--separate-git-dir', path.join(makeTempDir(t), 'lib.git'), sub, path.join(workspace.path, 'lib'));
  fs.writeFileSync(path.join(workspace.path, 'lib', 'results.log'), 'results\n');
  assertRefused(root, 'separate', 'WORKSPACE_DIRTY', /lib\/results\.log/);
});
