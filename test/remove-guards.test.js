'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, identify, makeProject, makeRepo, makeTempDir, runCli } = require('./helpers');

// A project whose `lib` is a submodule cloned from the local repository `sub`.
function projectWithSubmodule(t) {
  const sub = makeRepo(t, { includeWorkler: false });
  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'lib');
  git(root, 'commit', '-qm', 'add submodule');
  return { root, sub };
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

test('remove sees changes hidden by skip-worktree or assume-unchanged, but allows unchanged or absent sparse files', (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'run.sh'), 'echo\n');
  // A valid name that holds U+FFFD itself, absent like any other sparse file.
  fs.writeFileSync(path.join(root, 'caf\uFFFD.txt'), 'x\n');
  git(root, 'add', 'run.sh', 'caf\uFFFD.txt');
  git(root, 'commit', '-qm', 'script');

  const sparse = api.createWorkspace(root, { name: 'sparse' });
  git(sparse.path, 'update-index', '--skip-worktree', 'README.md', '.workler', 'caf\uFFFD.txt');
  fs.rmSync(path.join(sparse.path, 'README.md'));
  fs.rmSync(path.join(sparse.path, 'caf\uFFFD.txt'));
  assert.strictEqual(api.removeWorkspace(root, 'sparse').name, 'sparse');

  for (const [name, flag] of [['skip', '--skip-worktree'], ['assume', '--assume-unchanged']]) {
    const workspace = api.createWorkspace(root, { name });
    const readme = path.join(workspace.path, 'README.md');
    const original = fs.readFileSync(readme, 'utf8');
    git(workspace.path, 'update-index', flag, 'README.md', 'run.sh');
    fs.writeFileSync(readme, 'local edit\n');
    assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
    assertRefused(root, name, 'WORKSPACE_DIRTY', /hidden by skip-worktree or assume-unchanged\): README\.md/);
    fs.writeFileSync(readme, original);
    if (flag === '--assume-unchanged' && process.platform !== 'win32') {
      fs.chmodSync(path.join(workspace.path, 'run.sh'), 0o755);
      assertRefused(root, name, 'WORKSPACE_DIRTY', /hidden by skip-worktree or assume-unchanged\): run\.sh/);
      fs.chmodSync(path.join(workspace.path, 'run.sh'), 0o644);
    }
    assert.strictEqual(api.removeWorkspace(root, name).name, name, 'unchanged flagged files are no data');
  }
});

test('remove refuses unpushed commits in a submodule, also after deinit', (t) => {
  const { root } = projectWithSubmodule(t);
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

test('remove sees submodule edits despite ignore = all and through a symlinked project path, and allows clean pushed submodules', (t) => {
  const { root } = projectWithSubmodule(t);
  git(root, 'config', '-f', '.gitmodules', 'submodule.lib.ignore', 'all');
  git(root, 'commit', '-qam', 'ignore submodule');
  const workspace = api.createWorkspace(root, { name: 'ignored-sub' });
  initSubmodules(workspace.path);
  const lib = path.join(workspace.path, 'lib');
  fs.writeFileSync(path.join(lib, 'README.md'), 'edited\n');
  fs.writeFileSync(path.join(lib, 'notes.txt'), 'notes\n');
  assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
  assertRefused(root, 'ignored-sub', 'WORKSPACE_DIRTY', /lib\/notes\.txt/);
  if (process.platform !== 'win32') {
    const alias = path.join(makeTempDir(t), 'alias');
    fs.symlinkSync(root, alias);
    assertRefused(alias, 'ignored-sub', 'WORKSPACE_DIRTY', /lib\/notes\.txt/);
  }
  fs.rmSync(path.join(lib, 'notes.txt'));
  git(lib, 'checkout', '-q', '--', 'README.md');
  assert.strictEqual(api.removeWorkspace(root, 'ignored-sub').name, 'ignored-sub');
});

test('remove checks a submodule with its own .git folder, one whose .git file names a folder elsewhere, and submodule worktrees', (t) => {
  const { root, sub } = projectWithSubmodule(t);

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

  const separate = api.createWorkspace(root, { name: 'separate' });
  fs.rmSync(path.join(separate.path, 'lib'), { recursive: true, force: true });
  git(path.dirname(separate.path), 'clone', '-q', '--separate-git-dir', path.join(makeTempDir(t), 'lib.git'), sub, path.join(separate.path, 'lib'));
  fs.writeFileSync(path.join(separate.path, 'lib', 'results.log'), 'results\n');
  assertRefused(root, 'separate', 'WORKSPACE_DIRTY', /lib\/results\.log/);

  const withWorktree = api.createWorkspace(root, { name: 'sub-worktree' });
  initSubmodules(withWorktree.path);
  git(path.join(withWorktree.path, 'lib'), 'worktree', 'add', '-q', '--detach', path.join(makeTempDir(t), 'lib-wt'));
  assertRefused(root, 'sub-worktree', 'WORKSPACE_DIRTY', /linked git worktree: .*lib-wt/);
});

test('a linked git worktree blocks remove, also when locked with its folder away; a prunable one does not', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'away' });
  const linked = path.join(makeTempDir(t), 'linked');
  git(workspace.path, 'worktree', 'add', '-q', linked, '-b', 'side');
  assertRefused(root, 'away', 'WORKSPACE_DIRTY', /linked git worktree: /);

  git(workspace.path, 'worktree', 'lock', linked);
  fs.rmSync(linked, { recursive: true, force: true });
  assertRefused(root, 'away', 'WORKSPACE_DIRTY', /linked git worktree: .*linked/);

  git(workspace.path, 'worktree', 'unlock', linked);
  assert.strictEqual(api.removeWorkspace(root, 'away').name, 'away');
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

test('remove gives fast-forward advice for commits on main\'s upstream only while main can fast-forward', (t) => {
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
  const workspace = api.createWorkspace(root, { name: 'behind' }).path;
  git(workspace, 'fetch', '-q', remote, 'main:refs/remotes/origin/main');

  const behind = runCli(root, 'remove', 'behind');
  assert.strictEqual(behind.status, 1);
  assert.match(behind.stderr, /on the upstream of the source's current branch/);
  assert.match(behind.stderr, /merge --ff-only @\{upstream\}/);
  assert.doesNotMatch(behind.stderr, /keep-/);

  git(root, 'commit', '-q', '--allow-empty', '-m', 'ours');
  const diverged = runCli(root, 'remove', 'behind');
  assert.strictEqual(diverged.status, 1);
  assert.doesNotMatch(diverged.stderr, /merge --ff-only/);
});

test('a clone an interrupted add left is listed as incomplete and removable without --force unless files changed', (t) => {
  const root = makeProject(t);
  const file = (i) => `file${i}.txt`;
  for (let i = 0; i < 5; i += 1) fs.writeFileSync(path.join(root, file(i)), `line one\nline two ${i}\n`);
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'files');
  const workspace = api.createWorkspace(root, { name: 'cut' });
  assert.throws(() => git(workspace.path, 'config', '--get', 'workler.addIncomplete'), undefined, 'a finished add leaves no incomplete mark');
  // What Ctrl-C during the checkout leaves: no index, some files missing, one half written.
  git(workspace.path, 'config', 'workler.addIncomplete', 'true');
  fs.rmSync(path.join(workspace.path, '.git', 'index'));
  fs.rmSync(path.join(workspace.path, file(3)));
  fs.writeFileSync(path.join(workspace.path, file(4)), 'line o');

  const status = runCli(root, 'status');
  assert.match(status.stdout, /cut\s+-\s+-\s+broken: incomplete: its add was interrupted/);
  const again = runCli(root, 'add', 'cut');
  assert.match(again.stderr, /an earlier add of cut was interrupted; `workler remove cut` deletes it/);

  fs.writeFileSync(path.join(workspace.path, 'mine.txt'), 'mine\n');
  assertRefused(root, 'cut', 'WORKSPACE_DIRTY', /untracked: mine\.txt/);
  fs.rmSync(path.join(workspace.path, 'mine.txt'));
  fs.writeFileSync(path.join(workspace.path, file(1)), 'edited after the interrupted add\n');
  assertRefused(root, 'cut', 'WORKSPACE_DIRTY', /uncommitted: file1\.txt/);
  fs.writeFileSync(path.join(workspace.path, file(1)), 'line one\nline two 1\n');
  fs.writeFileSync(path.join(workspace.path, file(0)), '');
  assertRefused(root, 'cut', 'WORKSPACE_DIRTY', /uncommitted: file[04]\.txt/);
  fs.writeFileSync(path.join(workspace.path, file(0)), 'line one\nline two 0\n');
  assert.ok(!fs.existsSync(path.join(workspace.path, '.git', 'index')), 'the check writes no index');
  assert.strictEqual(api.removeWorkspace(root, 'cut').name, 'cut');
});

test('remove names a folder in .workspaces that is not a clone instead of saying it is missing', (t) => {
  const root = makeProject(t);
  fs.mkdirSync(path.join(root, '.workspaces', 'plain'), { recursive: true });
  const result = runCli(root, 'remove', 'plain', '--force');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /plain is not a Workler clone/);
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'plain')));
});

test('remove picks the workspace or record spelled exactly as given over another Unicode form', (t) => {
  const composed = 'café';
  const decomposed = 'café';
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: decomposed, branch: 'decomposed' });
  git(root, 'config', '--local', `workler-workspace.${composed}.path`, path.join(makeTempDir(t), 'gone'));
  assert.strictEqual(api.removeWorkspace(root, composed).missing, true);
  assert.ok(fs.existsSync(workspace.path), 'the other spelling must survive');

  // macOS file systems treat both Unicode forms as one folder name.
  if (process.platform === 'linux') {
    const copy = path.join(root, '.workspaces', composed);
    fs.cpSync(workspace.path, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'keep.txt'), 'keep\n');
    assert.strictEqual(api.removeWorkspace(root, decomposed).path, workspace.path);
    assert.ok(fs.existsSync(path.join(copy, 'keep.txt')));
  }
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

test('remove refuses files in the folder of a submodule that is not checked out, and allows empty and managed ones', (t) => {
  const { root } = projectWithSubmodule(t);
  const { path: empty } = api.createWorkspace(root, { name: 'empty' });
  fs.mkdirSync(path.join(empty, 'lib', 'cache', 'deep'), { recursive: true });
  assert.strictEqual(api.removeWorkspace(root, 'empty').name, 'empty');

  const { path: workspace } = api.createWorkspace(root, { name: 'notes' });
  fs.writeFileSync(path.join(workspace, 'lib', 'notes.txt'), 'only here\n');
  assert.strictEqual(git(workspace, 'status', '--porcelain', '--ignored'), '', 'git status does not show it');
  assertRefused(root, 'notes', 'WORKSPACE_DIRTY', /untracked: lib\//);
  assert.strictEqual(api.listWorkspaces(root).find((entry) => entry.name === 'notes').clean, false);
  const { path: replaced } = api.createWorkspace(root, { name: 'replaced' });
  git(replaced, 'update-index', '--skip-worktree', 'lib');
  fs.rmdirSync(path.join(replaced, 'lib'));
  fs.writeFileSync(path.join(replaced, 'lib'), 'only here\n');
  assertRefused(root, 'replaced', 'WORKSPACE_DIRTY', /lib/);
  // A .git folder that is no repository must not make Git answer for the workspace around it.
  fs.mkdirSync(path.join(workspace, 'lib', '.git'));
  assertRefused(root, 'notes', 'WORKSPACE_DIRTY', /lib|git status failed/);

  fs.writeFileSync(path.join(root, 'lib', 'local.cfg'), 'managed\n');
  fs.writeFileSync(path.join(root, '.workler'), 'copy lib/local.cfg\n');
  const managed = api.createWorkspace(root, { name: 'managed' }).path;
  assert.ok(fs.existsSync(path.join(managed, 'lib', 'local.cfg')));
  assert.strictEqual(api.removeWorkspace(root, 'managed').name, 'managed');
});

test('remove refuses files in an unused submodule folder inside a checked-out submodule', (t) => {
  const inner = makeRepo(t, { includeWorkler: false });
  const { root, sub } = projectWithSubmodule(t);
  git(sub, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'deep');
  git(sub, 'commit', '-qm', 'nested submodule');
  git(path.join(root, 'lib'), 'pull', '-q');
  git(root, 'commit', '-qam', 'move lib');
  const { path: workspace } = api.createWorkspace(root, { name: 'nested' });
  initSubmodules(workspace);
  fs.writeFileSync(path.join(workspace, 'lib', 'deep', 'notes.txt'), 'only here\n');
  assertRefused(root, 'nested', 'WORKSPACE_DIRTY', /untracked: lib\/deep\//);
});
