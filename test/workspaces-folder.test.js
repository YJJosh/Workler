'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeTempDir, makeRepo, makeProject, otherVolume, runCli } = require('./helpers');

const RULES = 'copy .env\nlink node_modules\n';

test('a new project keeps workspaces, its lock and its ignore line in .workspaces', (t) => {
  const root = makeRepo(t, { workler: RULES });
  assert.strictEqual(api.workspacesDirName(root), '.workspaces');
  const init = api.initProject(root);
  assert.strictEqual(init.workspacesPath, path.join(root, '.workspaces'));
  assert.match(fs.readFileSync(init.excludePath, 'utf8'), /^\.workspaces\/$/m);
  assert.strictEqual(api.projectLockPath(root), path.join(root, '.workspaces', '.workler.lock'));

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.strictEqual(ws.path, path.join(root, '.workspaces', 'feat'));
  assert.ok(!fs.existsSync(path.join(root, '.worktrees')));
  const exclude = fs.readFileSync(path.join(ws.path, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^\.workspaces\/$/m);
  assert.match(exclude, /^\.worktrees\/$/m);
});

test('a project that has .worktrees keeps using it for workspaces, init and the lock', (t) => {
  const root = makeRepo(t, { workler: RULES });
  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.strictEqual(api.workspacesDirName(root), '.worktrees');
  const init = api.initProject(root);
  assert.strictEqual(init.workspacesPath, path.join(root, '.worktrees'));
  assert.match(fs.readFileSync(init.excludePath, 'utf8'), /^\.worktrees\/$/m);
  assert.strictEqual(api.projectLockPath(root), path.join(root, '.worktrees', '.workler.lock'));

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.strictEqual(ws.path, path.join(root, '.worktrees', 'feat'));
  assert.ok(!fs.existsSync(path.join(root, '.workspaces')));
  assert.ok(fs.existsSync(path.join(ws.path, '.env')));
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main', 'feat']);
  assert.strictEqual(api.inspectProject(ws.path).parent, root);

  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  assert.match(status.stdout, /feat/);
  assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
  assert.ok(fs.existsSync(path.join(root, '.worktrees')));
});

test('workspaces in both folders are listed, addressed and removed, and a name is taken in either', (t) => {
  const root = makeProject(t, { workler: RULES });
  const fresh = api.createWorkspace(root, { name: 'fresh', setup: false });
  fs.mkdirSync(path.join(root, '.worktrees'));
  const old = api.createWorkspace(root, { name: 'old', setup: false });
  assert.strictEqual(fresh.path, path.join(root, '.workspaces', 'fresh'));
  assert.strictEqual(old.path, path.join(root, '.worktrees', 'old'));

  const listed = api.listWorkspaces(root);
  assert.deepStrictEqual(listed.map((info) => [info.name, info.path]), [
    ['main', root],
    ['fresh', fresh.path],
    ['old', old.path],
  ]);
  assert.strictEqual(api.resolveWorkspacePath(root, 'fresh'), fresh.path);
  assert.strictEqual(api.inspectProject(fresh.path).parent, root);
  assert.throws(() => api.createWorkspace(root, { name: 'fresh', branch: 'other', setup: false }), (error) => error.code === 'WORKSPACE_EXISTS');

  const list = runCli(root, 'list');
  assert.match(list.stdout, /^fresh\s/m);
  assert.match(list.stdout, /^old\s/m);
  assert.strictEqual(runCli(fresh.path, 'apply').status, 0);

  api.removeWorkspace(root, 'fresh');
  api.removeWorkspace(root, 'old');
  assert.ok(!fs.existsSync(fresh.path));
  assert.ok(!fs.existsSync(old.path));
});

test('.workler rules may not manage either workspaces folder', (t) => {
  for (const folder of ['.workspaces', '.worktrees', '.workspaces/x', './.worktrees']) {
    const root = makeRepo(t, { workler: `copy ${folder}\n` });
    assert.throws(
      () => api.createWorkspace(root, { name: 'feat', setup: false }),
      (error) => error.code === 'CONFIG_INVALID' && /managing \.(workspaces|worktrees) is not allowed/.test(error.message),
      folder,
    );
  }
});

test('createWorkspace with a target clones there, applies the rules and records the workspace by name', (t) => {
  const root = makeProject(t, { workler: RULES });
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  const created = api.createWorkspace(root, { name: 'task1', target, setup: false });
  assert.strictEqual(created.path, target);
  assert.strictEqual(created.branch, 'task1');
  assert.strictEqual(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET=1\n');
  assert.ok(fs.lstatSync(path.join(target, 'node_modules')).isSymbolicLink() || process.platform === 'win32');
  assert.strictEqual(git(target, 'config', '--get', 'workler.path'), target);
  assert.strictEqual(git(root, 'config', '--get', 'workler-workspace.task1.path'), target);

  assert.deepStrictEqual(api.identifyWorkspace(target), { root, name: 'task1', path: target, target: true });
  assert.strictEqual(api.identifyWorkspace(root), undefined);
  assert.strictEqual(api.identifyWorkspace(path.dirname(target)), undefined);
  assert.strictEqual(api.inspectProject(target).parent, root);
  assert.strictEqual(api.resolveWorkspacePath(root, 'task1'), target);

  const listed = api.listWorkspaces(root);
  assert.deepStrictEqual(listed.map((info) => [info.name, info.path, info.broken]), [
    ['main', root, undefined],
    ['task1', target, undefined],
  ]);
  assert.throws(() => api.createWorkspace(root, { name: 'task1', branch: 'x', setup: false }), (error) => error.code === 'WORKSPACE_EXISTS');
  assert.throws(
    () => api.createWorkspace(root, { name: 'task1', branch: 'x', target: path.join(root, '.workspaces', 'other', 'x'), setup: false }),
    (error) => error.code === 'WORKSPACE_EXISTS',
  );
  assert.throws(() => api.createWorkspace(root, { name: 'task2', target, setup: false }), (error) => error.code === 'WORKSPACE_EXISTS');
});

test('a target is refused inside a work tree outside its workspaces folder, in .git, for a group, or when relative', (t) => {
  const root = makeProject(t);
  const refused = (target) =>
    assert.throws(() => api.createWorkspace(root, { name: 'x', target, setup: false }), (error) => error.code === 'INVALID_OPTIONS', target);
  refused(path.join(root, 'sub', 'x'));
  refused(path.join(root, '.git', 'x'));
  refused('relative/x');
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  refused(path.join(root, 'file.txt', 'x'));
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main']);

  const group = makeTempDir(t);
  const member = path.join(group, 'api');
  fs.mkdirSync(member);
  git(member, 'init', '-q', '-b', 'main');
  git(member, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  fs.writeFileSync(path.join(group, '.workler'), 'project api\n');
  assert.throws(
    () => api.createWorkspace(group, { name: 'x', target: path.join(makeTempDir(t), 'x'), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS',
  );
});

test('a target outside any repository works, and the clone identifies its source', (t) => {
  const root = makeProject(t, { workler: RULES });
  const target = path.join(fs.realpathSync.native(makeTempDir(t)), 'nested', 'clone');
  const created = api.createWorkspace(root, { name: 'away', target, setup: false });
  assert.strictEqual(created.path, target);
  assert.strictEqual(api.identifyWorkspace(target).root, root);

  // A copy elsewhere is not the recorded clone.
  const copy = path.join(path.dirname(target), 'copy');
  fs.cpSync(target, copy, { recursive: true, verbatimSymlinks: true });
  assert.strictEqual(api.identifyWorkspace(copy), undefined);
  assert.strictEqual(api.inspectProject(copy).parent, undefined);
  assert.strictEqual(api.removeWorkspace(root, 'away').path, target);
  assert.ok(fs.existsSync(copy));
});

test('a target on another volume is cloned by copying objects instead of failing on hardlinks', (t) => {
  const volume = otherVolume();
  if (volume === undefined) {
    t.skip('no writable folder on another file system');
    return;
  }
  const root = makeProject(t, { workler: RULES });
  const folder = fs.mkdtempSync(path.join(volume, 'workler-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const target = path.join(fs.realpathSync.native(folder), 'clone');

  const created = api.createWorkspace(root, { name: 'away', target, setup: false });
  assert.strictEqual(created.path, target);
  assert.strictEqual(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET=1\n');
  assert.strictEqual(git(target, 'rev-parse', 'HEAD'), git(root, 'rev-parse', 'HEAD'));
  git(target, 'fsck', '--full');
  assert.strictEqual(api.removeWorkspace(root, 'away').path, target);
});

test('a second repository joins an existing task folder beside a sibling clone without touching it', (t) => {
  const owner = makeProject(t, { workler: RULES });
  const other = makeProject(t, { workler: 'copy .env\n' });
  const folder = path.join(owner, '.workspaces', 'task1');
  const first = api.createWorkspace(owner, { name: 'task1', target: path.join(folder, 'projectroot'), setup: false });
  fs.writeFileSync(path.join(first.path, 'wip.txt'), 'local work\n');
  const firstHead = git(first.path, 'rev-parse', 'HEAD');

  const second = api.createWorkspace(other, { name: 'task1', branch: 'task1', target: path.join(folder, 'projectroot2'), setup: false });
  assert.strictEqual(second.path, path.join(folder, 'projectroot2'));
  assert.strictEqual(second.branch, 'task1');
  assert.strictEqual(fs.readFileSync(path.join(second.path, '.env'), 'utf8'), 'SECRET=1\n');
  assert.strictEqual(fs.readFileSync(path.join(first.path, 'wip.txt'), 'utf8'), 'local work\n');
  assert.strictEqual(git(first.path, 'rev-parse', 'HEAD'), firstHead);
  assert.strictEqual(api.identifyWorkspace(second.path).root, other);

  // Each source lists only its own clone; the shared folder is not reported as a broken workspace.
  assert.deepStrictEqual(api.listWorkspaces(owner).map((info) => [info.name, info.path, info.broken]), [
    ['main', owner, undefined],
    ['task1', first.path, undefined],
  ]);
  assert.deepStrictEqual(api.listWorkspaces(other).map((info) => [info.name, info.path]), [
    ['main', other],
    ['task1', second.path],
  ]);

  // Removing one clone leaves the sibling and the folder.
  api.removeWorkspace(other, 'task1');
  assert.ok(!fs.existsSync(second.path));
  assert.ok(fs.existsSync(path.join(first.path, 'wip.txt')));
  assert.deepStrictEqual(api.listWorkspaces(owner).map((info) => info.broken), [undefined, undefined]);
});

test('removing a target clone proves its history against the source and keeps the source branch', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  api.createWorkspace(root, { name: 'task1', target, setup: false });
  fs.writeFileSync(path.join(target, 'feature.txt'), 'x\n');
  git(target, 'add', 'feature.txt');
  git(target, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-qm', 'feature');

  assert.throws(() => api.removeWorkspace(root, 'task1'), (error) => error.code === 'WORKSPACE_HISTORY');
  assert.throws(
    () => api.removeWorkspace(root, 'task1', { target: path.join(root, '.workspaces', 'elsewhere') }),
    (error) => error.code === 'WORKSPACE_NOT_FOUND',
  );
  assert.throws(() => api.removeWorkspace(root, 'task1', { target: 'relative' }), (error) => error.code === 'INVALID_OPTIONS');

  git(target, 'push', '-q', 'workler-root', 'task1');
  const removed = api.removeWorkspace(root, 'task1', { target });
  assert.deepStrictEqual(removed, { name: 'task1', path: target });
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.existsSync(path.dirname(target)));
  assert.strictEqual(git(root, 'log', '-1', '--format=%s', 'task1'), 'feature');
  assert.strictEqual(spawnGitConfig(root, 'workler-workspace.task1.path'), undefined);
});

test('a target whose folder is gone is listed as broken, forgotten by remove, and frees its name', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  api.createWorkspace(root, { name: 'task1', target, setup: false });
  fs.rmSync(path.dirname(target), { recursive: true, force: true });

  const listed = api.listWorkspaces(root, { history: true }).find((info) => info.name === 'task1');
  assert.strictEqual(listed.broken, 'missing (moved or deleted)');
  assert.strictEqual(listed.history, undefined);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  assert.match(status.stdout, /broken: missing \(moved or deleted\)/);
  assert.deepStrictEqual(api.removeWorkspace(root, 'task1'), { name: 'task1', path: target, missing: true });
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main']);

  api.createWorkspace(root, { name: 'task1', target, setup: false });
  fs.rmSync(target, { recursive: true, force: true });
  const again = api.createWorkspace(root, { name: 'task1', target, setup: false });
  assert.strictEqual(again.path, target);

  fs.rmSync(target, { recursive: true, force: true });
  const cli = runCli(root, 'remove', 'task1');
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout.trim(), /^forgot task1 \(nothing is at .*: moved or deleted\)$/);
});

test('remove never deletes a folder that replaced a target clone, even with force', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  api.createWorkspace(root, { name: 'task1', target, setup: false });
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target);
  git(target, 'init', '-q');
  fs.writeFileSync(path.join(target, 'precious.txt'), 'x');

  assert.strictEqual(api.listWorkspaces(root).find((info) => info.name === 'task1').broken, 'not the recorded clone (replaced or unrelated)');
  assert.strictEqual(api.identifyWorkspace(target), undefined);
  assert.throws(() => api.removeWorkspace(root, 'task1', { force: true }), (error) => error.code === 'NOT_A_WORKSPACE');
  assert.ok(fs.existsSync(path.join(target, 'precious.txt')));
});

test('CLI: add --target, then apply, status, branch-sync and remove by name', (t) => {
  const root = makeProject(t, { workler: RULES });
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  const add = runCli(root, 'add', 'task1', '--target', path.relative(root, target), '--no-setup');
  assert.strictEqual(add.status, 0, add.stderr);
  assert.match(add.stdout, new RegExp(`^path   ${escape(target)}$`, 'm'));

  const pathCmd = runCli(root, 'path', 'task1');
  assert.strictEqual(pathCmd.stdout.trim(), target);

  fs.rmSync(path.join(target, '.env'));
  const apply = runCli(target, 'apply');
  assert.strictEqual(apply.status, 0, apply.stderr);
  assert.ok(fs.existsSync(path.join(target, '.env')));

  git(target, 'branch', 'side');
  const sync = runCli(root, 'branch-sync');
  assert.strictEqual(sync.status, 0, sync.stderr + sync.stdout);
  assert.match(git(root, 'for-each-ref', '--format=%(refname)', 'refs/workler/task1/'), /refs\/workler\/task1\/side/);

  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  assert.doesNotMatch(status.stdout, /missing \.git/);

  const wrong = runCli(root, 'remove', 'task1', '--target', path.join(root, 'elsewhere'));
  assert.strictEqual(wrong.status, 1);
  const remove = runCli(root, 'remove', 'task1', '--target', target);
  assert.strictEqual(remove.status, 0, remove.stderr);
  assert.strictEqual(remove.stdout.trim(), 'removed task1');
  assert.ok(!fs.existsSync(target));
});

function escape(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function spawnGitConfig(repo, key) {
  try {
    return git(repo, 'config', '--get', key);
  } catch {
    return undefined;
  }
}

test('a target in a repository must be two folders below the workspaces folder that repository uses', (t) => {
  const root = makeProject(t);
  for (const target of [path.join(root, '.workspaces', 'direct'), path.join(root, '.worktrees', 'task', 'x')]) {
    assert.throws(() => api.createWorkspace(root, { name: 'x', target, setup: false }), (error) => error.code === 'INVALID_OPTIONS', target);
  }
  assert.ok(!fs.existsSync(path.join(root, '.worktrees')));
});

test('a target clone moved behind a link, or a copied workspace, is not identified as the workspace', (t) => {
  const root = makeProject(t);
  const task = path.join(root, '.workspaces', 'task');
  const target = path.join(task, 'repo');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  const moved = path.join(root, '.workspaces', 'moved');
  fs.renameSync(task, moved);
  fs.symlinkSync(moved, task, 'junction');
  assert.strictEqual(api.identifyWorkspace(path.join(moved, 'repo')), undefined);
  assert.strictEqual(api.listWorkspaces(root).find((info) => info.name === 'task').broken, 'not the recorded clone (replaced or unrelated)');
  assert.throws(() => api.removeWorkspace(root, 'task', { force: true }), (error) => error.code === 'NOT_A_WORKSPACE');
  assert.ok(fs.existsSync(path.join(moved, 'repo', '.git')));

  const local = api.createWorkspace(root, { name: 'local', setup: false });
  const copy = path.join(root, '.workspaces', 'localcopy');
  fs.cpSync(local.path, copy, { recursive: true, verbatimSymlinks: true });
  assert.strictEqual(api.identifyWorkspace(local.path).name, 'local');
  assert.strictEqual(api.identifyWorkspace(copy), undefined);
});

test('a target folder ending in a space is refused, and an empty workspaces subfolder is still reported', (t) => {
  const root = makeProject(t);
  assert.throws(
    () => api.createWorkspace(root, { name: 'away', target: path.join(root, '.workspaces', 'task', 'away '), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS',
  );
  fs.mkdirSync(path.join(root, '.workspaces', 'empty'));
  assert.strictEqual(api.listWorkspaces(root).find((info) => info.name === 'empty').broken, 'missing .git (not a clone)');
});

test('a target inside a project group workspaces folder is refused', (t) => {
  const group = fs.realpathSync.native(makeTempDir(t));
  const member = path.join(group, 'api');
  fs.mkdirSync(member);
  git(member, 'init', '-q', '-b', 'main');
  git(member, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  fs.writeFileSync(path.join(group, '.workler'), 'project api\n');
  assert.throws(
    () => api.createWorkspace(member, { name: 'task', target: path.join(group, '.workspaces', 'task', 'api'), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS' && /project group/.test(error.message),
  );
});

test('remove --target accepts the spelling used at add after the folder is gone', (t) => {
  const root = makeProject(t);
  const link = path.join(fs.realpathSync.native(makeTempDir(t)), 'link');
  fs.symlinkSync(path.join(root, '.workspaces'), link, 'junction');
  fs.mkdirSync(path.join(root, '.workspaces'), { recursive: true });
  const aliased = path.join(link, 'task', 'src');
  const created = api.createWorkspace(root, { name: 'task', target: aliased, setup: false });
  assert.strictEqual(created.path, path.join(root, '.workspaces', 'task', 'src'));
  fs.rmSync(path.join(root, '.workspaces', 'task'), { recursive: true, force: true });
  assert.deepStrictEqual(api.removeWorkspace(root, 'task', { target: aliased }), { name: 'task', path: created.path, missing: true });
});

test('a folder left after removing a deeper target clone is not a workspace, and its mirrors are pruned', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task', 'nested', 'repo');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  assert.strictEqual(runCli(root, 'branch-sync').status, 0);
  assert.notStrictEqual(git(root, 'for-each-ref', 'refs/workler/task/'), '');
  git(target, 'push', '-q', 'workler-root', 'task');
  api.removeWorkspace(root, 'task');
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'task', 'nested')));
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main']);
  assert.strictEqual(runCli(root, 'branch-sync').status, 0);
  assert.strictEqual(git(root, 'for-each-ref', 'refs/workler/task/'), '');
});

test('a live lock in the other workspaces folder still blocks, after .worktrees appears', (t) => {
  const root = makeProject(t);
  const held = api.projectLockPath(root);
  assert.strictEqual(held, path.join(root, '.workspaces', '.workler.lock'));
  fs.writeFileSync(held, JSON.stringify({ pid: process.pid, hostname: require('node:os').hostname(), operation: 'test', createdAt: 'now', token: 'x' }));
  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.throws(() => api.createWorkspace(root, { name: 'feat', setup: false }), (error) => error.code === 'LOCKED' && error.lockPath === held);
  fs.rmSync(held);
  assert.strictEqual(api.createWorkspace(root, { name: 'feat', setup: false }).path, path.join(root, '.worktrees', 'feat'));
});

test('a task folder with a recorded target below it and a stray file is not a broken workspace', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task', 'services', 'app');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  fs.writeFileSync(path.join(root, '.workspaces', 'task', 'notes.txt'), 'x');
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path, info.broken]), [
    ['main', root, undefined],
    ['task', target, undefined],
  ]);
});

test('a target inside a bare repository is refused, and an empty --target is an error', (t) => {
  const root = makeProject(t);
  const bare = path.join(fs.realpathSync.native(makeTempDir(t)), 'x.git');
  git(path.dirname(bare), 'init', '-q', '--bare', bare);
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', target: path.join(bare, 'refs', 'heads', 'x'), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS',
  );
  const cli = runCli(root, 'add', 'x', '--target=');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /--target needs a value/);
});

test('a replaced target is not listed as a clone', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task', 'repo');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target);
  git(target, 'init', '-q');
  assert.strictEqual(api.listWorkspaces(root).find((info) => info.name === 'task').isClone, false);
  assert.doesNotMatch(runCli(root, 'list').stdout, /^task/m);
});

test('a repository that replaced the folder above a target is not listed or removed as that workspace', (t) => {
  const root = makeProject(t);
  const task = path.join(root, '.workspaces', 'task');
  api.createWorkspace(root, { name: 'task', target: path.join(task, 'repo'), setup: false });
  fs.rmSync(task, { recursive: true, force: true });
  fs.mkdirSync(task);
  git(task, 'init', '-q');
  fs.writeFileSync(path.join(task, 'precious.txt'), 'x');
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path]), [
    ['main', root],
    ['task', path.join(task, 'repo')],
  ]);
  assert.strictEqual(api.removeWorkspace(root, 'task', { force: true }).missing, true);
  assert.ok(fs.existsSync(path.join(task, 'precious.txt')));
});

test('a default workspace is not hidden by a record whose folder was deleted inside it', (t) => {
  const root = makeProject(t);
  api.createWorkspace(root, { name: 'api-task1', target: path.join(root, '.workspaces', 'task1', 'api'), setup: false });
  fs.rmSync(path.join(root, '.workspaces', 'task1'), { recursive: true, force: true });
  const created = api.createWorkspace(root, { name: 'task1', setup: false });
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path]), [
    ['main', root],
    ['task1', created.path],
  ]);
});

test('a linked worktree cannot take a name another checkout recorded in the shared config', (t) => {
  const root = makeProject(t);
  const linked = path.join(fs.realpathSync.native(makeTempDir(t)), 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
  api.createWorkspace(root, { name: 'foo', target: path.join(root, '.workspaces', 'task', 'foo'), setup: false });
  assert.throws(
    () => api.createWorkspace(linked, { name: 'foo', target: path.join(linked, '.workspaces', 'task', 'foo'), setup: false }),
    (error) => error.code === 'WORKSPACE_EXISTS',
  );
  assert.deepStrictEqual(api.listWorkspaces(linked).map((info) => info.name), ['main']);
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main', 'foo']);
});

test('a target in the workspaces folder of a plain .workler folder is refused', (t) => {
  const root = makeProject(t);
  const plain = fs.realpathSync.native(makeTempDir(t));
  fs.writeFileSync(path.join(plain, '.workler'), '');
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', target: path.join(plain, '.workspaces', 'task', 'x'), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS',
  );
});

test('a stale lock in the unused workspaces folder is cleared', (t) => {
  const root = makeProject(t);
  fs.mkdirSync(path.join(root, '.worktrees'));
  const stale = path.join(root, '.workspaces', '.workler.lock');
  fs.writeFileSync(stale, JSON.stringify({ pid: require('./helpers').deadPid(), hostname: require('node:os').hostname(), operation: 'old', createdAt: 'then' }));
  api.createWorkspace(root, { name: 'feat', setup: false });
  assert.ok(!fs.existsSync(stale));
});

test('a default workspace hosting a nested target of the same source stays listed and removable', (t) => {
  const root = makeProject(t);
  const outer = api.createWorkspace(root, { name: 'outer', setup: false });
  const target = path.join(outer.path, '.workspaces', 'task', 'clone');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main', 'outer', 'task']);
  assert.strictEqual(api.resolveWorkspacePath(root, 'outer'), outer.path);
});

test('removing one workspace never forgets the record of a different path with the same name', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task', 'clone');
  api.createWorkspace(root, { name: 'task', target, setup: false });
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, '.worktrees'));
  // A same-name default workspace, made by hand as an older Workler would have.
  const old = path.join(root, '.worktrees', 'task');
  git(path.dirname(old), 'clone', '-q', root, old);
  assert.throws(() => api.removeWorkspace(root, 'task', { target: path.join(root, 'nowhere') }), (error) => error.code === 'WORKSPACE_NOT_FOUND');
  assert.deepStrictEqual(api.removeWorkspace(root, 'task', { target }), { name: 'task', path: target, missing: true });
  api.removeWorkspace(root, 'task', { target: old, force: true });
  assert.ok(!fs.existsSync(old));
});

test('a new target at the path of a deleted one drops the old record', (t) => {
  const root = makeProject(t);
  const target = path.join(root, '.workspaces', 'task', 'clone');
  api.createWorkspace(root, { name: 'old', target, setup: false });
  fs.rmSync(target, { recursive: true, force: true });
  api.createWorkspace(root, { name: 'new', target, setup: false });
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.broken]), [['main', undefined], ['new', undefined]]);
});

test('a target cannot be the workspaces folder of a project group itself', (t) => {
  const root = makeProject(t);
  const group = fs.realpathSync.native(makeTempDir(t));
  fs.writeFileSync(path.join(group, '.workler'), '');
  for (const folder of ['.workspaces', '.worktrees']) {
    assert.throws(
      () => api.createWorkspace(root, { name: 'hijack', target: path.join(group, folder), setup: false }),
      (error) => error.code === 'INVALID_OPTIONS',
      folder,
    );
  }
});

test('a project whose folder name ends in a space works end to end', { skip: process.platform === 'win32' }, (t) => {
  const root = path.join(makeTempDir(t), 'proj ');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
  const real = fs.realpathSync.native(root);
  const workspace = api.createWorkspace(real, { name: 'spaced' });
  assert.ok(workspace.path.startsWith(real));
  assert.strictEqual(runCli(real, 'status').status, 0);
  assert.strictEqual(api.removeWorkspace(real, 'spaced').name, 'spaced');
  const target = path.join(makeTempDir(t), 'out', 'aimed');
  const aimed = runCli(real, 'add', 'aimed', '--target', target);
  assert.strictEqual(aimed.status, 0, aimed.stderr);
  assert.strictEqual(api.resolveWorkspacePath(real, 'aimed'), fs.realpathSync.native(target));
});
