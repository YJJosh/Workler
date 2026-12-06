'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  api, deadPid, git, identify, makeOtherVolumeDir, makeProject, makeRepo, makeRepoAt, makeTempDir, ok, runCli,
} = require('./helpers');
const { makeGroup } = require('./group-helpers');

const RULES = 'copy .env\nlink node_modules\n';

function createTarget(root, name, target = path.join(root, '.workspaces', name, 'repo')) {
  return api.createWorkspace(root, { name, target, setup: false }).path;
}

function names(root) {
  return api.listWorkspaces(root).map((info) => info.name);
}

function configValue(repo, key) {
  try {
    return git(repo, 'config', '--get', key);
  } catch {
    return undefined;
  }
}

test('workspaces, the lock and the ignore line go in .workspaces, or .worktrees once it exists, and both folders are used', (t) => {
  const legacy = makeRepo(t);
  fs.mkdirSync(path.join(legacy, '.worktrees'));
  assert.strictEqual(api.initProject(legacy).workspacesPath, path.join(legacy, '.worktrees'));
  assert.strictEqual(api.createWorkspace(legacy, { name: 'feat', setup: false }).path, path.join(legacy, '.worktrees', 'feat'));
  assert.ok(!fs.existsSync(path.join(legacy, '.workspaces')));

  const root = makeRepo(t, { workler: RULES });
  assert.strictEqual(api.workspacesDirName(root), '.workspaces');
  const init = api.initProject(root);
  assert.strictEqual(init.workspacesPath, path.join(root, '.workspaces'));
  assert.match(fs.readFileSync(init.excludePath, 'utf8'), /^\.workspaces\/$/m);
  assert.strictEqual(api.projectLockPath(root), path.join(root, '.workspaces', '.workler.lock'));
  const fresh = api.createWorkspace(root, { name: 'fresh', setup: false });
  assert.strictEqual(fresh.path, path.join(root, '.workspaces', 'fresh'));
  assert.ok(!fs.existsSync(path.join(root, '.worktrees')));
  const exclude = fs.readFileSync(path.join(fresh.path, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /^\.workspaces\/$/m);
  assert.match(exclude, /^\.worktrees\/$/m);

  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.strictEqual(api.workspacesDirName(root), '.worktrees');
  assert.match(fs.readFileSync(api.initProject(root).excludePath, 'utf8'), /^\.worktrees\/$/m);
  assert.strictEqual(api.projectLockPath(root), path.join(root, '.worktrees', '.workler.lock'));
  const old = api.createWorkspace(root, { name: 'old', setup: false });
  assert.strictEqual(old.path, path.join(root, '.worktrees', 'old'));
  assert.ok(fs.existsSync(path.join(old.path, '.env')));
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path]), [
    ['main', root],
    ['fresh', fresh.path],
    ['old', old.path],
  ]);
  assert.strictEqual(api.resolveWorkspacePath(root, 'fresh'), fresh.path);
  assert.strictEqual(api.inspectProject(fresh.path).parent, root);
  assert.strictEqual(api.inspectProject(old.path).parent, root);
  assert.throws(() => api.createWorkspace(root, { name: 'fresh', branch: 'other', setup: false }), (error) => error.code === 'WORKSPACE_EXISTS');

  const list = ok(runCli(root, 'list'));
  assert.match(list.stdout, /^fresh\s/m);
  assert.match(list.stdout, /^old\s/m);
  ok(runCli(fresh.path, 'apply'));
  api.removeWorkspace(root, 'fresh');
  assert.strictEqual(api.removeWorkspace(root, 'old').path, old.path);
  assert.ok(!fs.existsSync(fresh.path));
  assert.ok(!fs.existsSync(old.path));
  assert.ok(fs.existsSync(path.join(root, '.worktrees')));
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

  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path, info.broken]), [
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

test('a target is refused outside the place its source, a group or a plain .workler folder allows', (t) => {
  const root = makeProject(t);
  const refused = (target, source = root) =>
    assert.throws(() => api.createWorkspace(source, { name: 'x', target, setup: false }), (error) => error.code === 'INVALID_OPTIONS', target);
  fs.writeFileSync(path.join(root, 'file.txt'), 'x');
  refused(path.join(root, 'sub', 'x'));
  refused(path.join(root, '.git', 'x'));
  refused('relative/x');
  refused(path.join(root, 'file.txt', 'x'));
  refused(path.join(root, '.workspaces', 'direct'));
  refused(path.join(root, '.workspaces', 'task', 'away '));
  refused(path.join(root, '.worktrees', 'task', 'x'));
  assert.ok(!fs.existsSync(path.join(root, '.worktrees')));

  const elsewhere = fs.realpathSync.native(makeTempDir(t));
  const bare = path.join(elsewhere, 'x.git');
  git(elsewhere, 'init', '-q', '--bare', bare);
  refused(path.join(bare, 'refs', 'heads', 'x'));
  const plain = path.join(elsewhere, 'plain');
  fs.mkdirSync(plain);
  fs.writeFileSync(path.join(plain, '.workler'), '');
  for (const target of [path.join(plain, '.workspaces', 'task', 'x'), path.join(plain, '.workspaces'), path.join(plain, '.worktrees')]) {
    refused(target);
  }

  const group = makeGroup(t, { projects: ['api'] });
  refused(path.join(elsewhere, 'for-group'), group);
  assert.throws(
    () => api.createWorkspace(path.join(group, 'api'), { name: 'task', target: path.join(group, '.workspaces', 'task', 'api'), setup: false }),
    (error) => error.code === 'INVALID_OPTIONS' && /project group/.test(error.message),
  );
  assert.deepStrictEqual(names(root), ['main']);

  const empty = runCli(root, 'add', 'x', '--target=');
  assert.strictEqual(empty.status, 1);
  assert.match(empty.stderr, /--target needs a value/);
});

test('a target outside any repository works, and the clone identifies its source', (t) => {
  const root = makeProject(t, { workler: RULES });
  const target = path.join(fs.realpathSync.native(makeTempDir(t)), 'nested', 'clone');
  assert.strictEqual(createTarget(root, 'away', target), target);
  assert.strictEqual(api.identifyWorkspace(target).root, root);

  const copy = path.join(path.dirname(target), 'copy');
  fs.cpSync(target, copy, { recursive: true, verbatimSymlinks: true });
  assert.strictEqual(api.identifyWorkspace(copy), undefined);
  assert.strictEqual(api.inspectProject(copy).parent, undefined);
  assert.strictEqual(api.removeWorkspace(root, 'away').path, target);
  assert.ok(fs.existsSync(copy));
});

test('a target on another volume is cloned by copying objects instead of failing on hardlinks', (t) => {
  const folder = makeOtherVolumeDir(t);
  if (folder === undefined) {
    t.skip('no writable folder on another file system');
    return;
  }
  const root = makeProject(t, { workler: RULES });
  const target = path.join(folder, 'clone');

  const created = api.createWorkspace(root, { name: 'away', target, setup: false });
  assert.strictEqual(created.path, target);
  assert.strictEqual(fs.readFileSync(path.join(target, '.env'), 'utf8'), 'SECRET=1\n');
  const env = created.rules.results.find((result) => result.targetPath === '.env');
  assert.strictEqual(env.copy.method, 'copied');
  assert.strictEqual(env.copy.cloned, 0);
  assert.strictEqual(env.copy.copied, 1);
  assert.ok(env.copy.reason, 'a fallback names its reason');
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

  assert.deepStrictEqual(api.listWorkspaces(owner).map((info) => [info.name, info.path, info.broken]), [
    ['main', owner, undefined],
    ['task1', first.path, undefined],
  ]);
  assert.deepStrictEqual(api.listWorkspaces(other).map((info) => [info.name, info.path]), [
    ['main', other],
    ['task1', second.path],
  ]);

  api.removeWorkspace(other, 'task1');
  assert.ok(!fs.existsSync(second.path));
  assert.ok(fs.existsSync(path.join(first.path, 'wip.txt')));
  assert.deepStrictEqual(api.listWorkspaces(owner).map((info) => info.broken), [undefined, undefined]);
});

test('removing a target clone proves its history against the source and keeps the source branch', (t) => {
  const root = makeProject(t);
  const target = createTarget(root, 'task1');
  fs.writeFileSync(path.join(target, 'feature.txt'), 'x\n');
  identify(target);
  git(target, 'add', 'feature.txt');
  git(target, 'commit', '-qm', 'feature');

  assert.throws(() => api.removeWorkspace(root, 'task1'), (error) => error.code === 'WORKSPACE_HISTORY');
  assert.throws(() => api.removeWorkspace(root, 'task1', { target: path.join(root, '.workspaces', 'elsewhere') }), (error) => error.code === 'WORKSPACE_NOT_FOUND');
  assert.throws(() => api.removeWorkspace(root, 'task1', { target: 'relative' }), (error) => error.code === 'INVALID_OPTIONS');

  git(target, 'push', '-q', 'workler-root', 'task1');
  assert.deepStrictEqual(api.removeWorkspace(root, 'task1', { target }), { name: 'task1', path: target });
  assert.ok(!fs.existsSync(target));
  assert.ok(fs.existsSync(path.dirname(target)));
  assert.strictEqual(git(root, 'log', '-1', '--format=%s', 'task1'), 'feature');
  assert.strictEqual(configValue(root, 'workler-workspace.task1.path'), undefined);
});

test('a target whose folder is gone is listed as broken, forgotten by remove under its add-time spelling, and frees its name', (t) => {
  const root = makeProject(t);
  const link = path.join(fs.realpathSync.native(makeTempDir(t)), 'link');
  fs.mkdirSync(path.join(root, '.workspaces'), { recursive: true });
  fs.symlinkSync(path.join(root, '.workspaces'), link, 'junction');
  const aliased = path.join(link, 'task1', 'repo');
  const target = createTarget(root, 'task1', aliased);
  assert.strictEqual(target, path.join(root, '.workspaces', 'task1', 'repo'));
  fs.rmSync(path.dirname(target), { recursive: true, force: true });

  const listed = api.listWorkspaces(root, { history: true }).find((info) => info.name === 'task1');
  assert.strictEqual(listed.broken, 'missing (moved or deleted)');
  assert.strictEqual(listed.history, undefined);
  assert.match(ok(runCli(root, 'status')).stdout, /broken: missing \(moved or deleted\)/);
  assert.deepStrictEqual(api.removeWorkspace(root, 'task1', { target: aliased }), { name: 'task1', path: target, missing: true });
  assert.deepStrictEqual(names(root), ['main']);

  createTarget(root, 'task1', target);
  fs.rmSync(target, { recursive: true, force: true });
  assert.strictEqual(createTarget(root, 'task1', target), target);

  fs.rmSync(target, { recursive: true, force: true });
  const forgot = ok(runCli(root, 'remove', 'task1'));
  assert.match(forgot.stdout.trim(), /^forgot task1 \(nothing is at .*: moved or deleted\)$/);
});

test('a repository that replaced a target clone is not listed as a clone or removed, even with force', (t) => {
  const root = makeProject(t);
  const target = createTarget(root, 'task1');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target);
  git(target, 'init', '-q');
  fs.writeFileSync(path.join(target, 'precious.txt'), 'x');

  const [, listed] = api.listWorkspaces(root);
  assert.strictEqual(listed.broken, 'not the recorded clone (replaced or unrelated)');
  assert.strictEqual(listed.isClone, false);
  assert.doesNotMatch(runCli(root, 'list').stdout, /^task1/m);
  assert.strictEqual(api.identifyWorkspace(target), undefined);
  assert.throws(() => api.removeWorkspace(root, 'task1', { force: true }), (error) => error.code === 'NOT_A_WORKSPACE');
  assert.ok(fs.existsSync(path.join(target, 'precious.txt')));
});

test('CLI: add --target, then apply, status, branch-sync and remove by name', (t) => {
  const root = makeProject(t, { workler: RULES });
  const target = path.join(root, '.workspaces', 'task1', 'projectroot');
  const add = ok(runCli(root, 'add', 'task1', '--target', path.relative(root, target), '--no-setup'));
  assert.ok(add.stdout.split(/\r?\n/).includes(`path   ${target}`), add.stdout);
  assert.strictEqual(runCli(root, 'path', 'task1').stdout.trim(), target);

  fs.rmSync(path.join(target, '.env'));
  ok(runCli(target, 'apply'));
  assert.ok(fs.existsSync(path.join(target, '.env')));

  git(target, 'branch', 'side');
  ok(runCli(root, 'branch-sync'));
  assert.match(git(root, 'for-each-ref', '--format=%(refname)', 'refs/workler/task1/'), /refs\/workler\/task1\/side/);
  assert.doesNotMatch(ok(runCli(root, 'status')).stdout, /missing \.git/);

  assert.strictEqual(runCli(root, 'remove', 'task1', '--target', path.join(root, 'elsewhere')).status, 1);
  assert.strictEqual(ok(runCli(root, 'remove', 'task1', '--target', target)).stdout.trim(), 'removed task1');
  assert.ok(!fs.existsSync(target));
});

test('a deeper target beside a stray file is listed, and after removal its leftover folder is not a workspace and its mirrors are pruned', (t) => {
  const root = makeProject(t);
  const target = createTarget(root, 'task', path.join(root, '.workspaces', 'task', 'nested', 'repo'));
  const stray = path.join(root, '.workspaces', 'task', 'notes.txt');
  fs.writeFileSync(stray, 'x');
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path, info.broken]), [
    ['main', root, undefined],
    ['task', target, undefined],
  ]);
  fs.rmSync(stray);

  ok(runCli(root, 'branch-sync'));
  assert.notStrictEqual(git(root, 'for-each-ref', 'refs/workler/task/'), '');
  git(target, 'push', '-q', 'workler-root', 'task');
  api.removeWorkspace(root, 'task');
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'task', 'nested')));
  assert.deepStrictEqual(names(root), ['main']);
  ok(runCli(root, 'branch-sync'));
  assert.strictEqual(git(root, 'for-each-ref', 'refs/workler/task/'), '');
});

test('a live lock in the other workspaces folder still blocks after .worktrees appears, and a stale one there is cleared', (t) => {
  const root = makeProject(t);
  const lock = api.projectLockPath(root);
  assert.strictEqual(lock, path.join(root, '.workspaces', '.workler.lock'));
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, hostname: os.hostname(), operation: 'test', createdAt: 'now', token: 'x' }));
  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.throws(() => api.createWorkspace(root, { name: 'feat', setup: false }), (error) => error.code === 'LOCKED' && error.lockPath === lock);

  fs.writeFileSync(lock, JSON.stringify({ pid: deadPid(), hostname: os.hostname(), operation: 'old', createdAt: 'then' }));
  assert.strictEqual(api.createWorkspace(root, { name: 'feat', setup: false }).path, path.join(root, '.worktrees', 'feat'));
  assert.ok(!fs.existsSync(lock));
});

test('records of deleted targets inside or at a workspace never hide it, and a nested target of the same source is listed', (t) => {
  const root = makeProject(t);
  createTarget(root, 'api-task1', path.join(root, '.workspaces', 'task1', 'api'));
  fs.rmSync(path.join(root, '.workspaces', 'task1'), { recursive: true, force: true });
  const outer = api.createWorkspace(root, { name: 'task1', setup: false });
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path]), [
    ['main', root],
    ['task1', outer.path],
  ]);

  const nested = createTarget(root, 'old', path.join(outer.path, '.workspaces', 'task', 'clone'));
  assert.deepStrictEqual(names(root), ['main', 'old', 'task1']);
  assert.strictEqual(api.resolveWorkspacePath(root, 'task1'), outer.path);

  fs.rmSync(nested, { recursive: true, force: true });
  createTarget(root, 'new', nested);
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.broken]), [
    ['main', undefined],
    ['new', undefined],
    ['task1', undefined],
  ]);
});

test('a target clone moved behind a link, or a copied workspace, is not identified as the workspace', (t) => {
  const root = makeProject(t);
  const task = path.join(root, '.workspaces', 'task');
  createTarget(root, 'task');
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

test('a repository that replaced the folder above a target is not listed or removed as that workspace', (t) => {
  const root = makeProject(t);
  const task = path.join(root, '.workspaces', 'task');
  createTarget(root, 'task');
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

test('a linked worktree cannot take a name another checkout recorded in the shared config', (t) => {
  const root = makeProject(t);
  const linked = path.join(fs.realpathSync.native(makeTempDir(t)), 'linked');
  git(root, 'worktree', 'add', '-q', '-b', 'side', linked);
  createTarget(root, 'foo');
  assert.throws(
    () => api.createWorkspace(linked, { name: 'foo', target: path.join(linked, '.workspaces', 'task', 'foo'), setup: false }),
    (error) => error.code === 'WORKSPACE_EXISTS',
  );
  assert.deepStrictEqual(names(linked), ['main']);
  assert.deepStrictEqual(names(root), ['main', 'foo']);
});

test('removing one workspace never forgets the record of a different path with the same name', (t) => {
  const root = makeProject(t);
  const target = createTarget(root, 'task');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, '.worktrees'));
  // A same-name default workspace, made by hand as an older Workler would have.
  const old = path.join(root, '.worktrees', 'task');
  git(path.dirname(old), 'clone', '-q', root, old);

  assert.throws(() => api.removeWorkspace(root, 'task', { target: path.join(root, 'nowhere') }), (error) => error.code === 'WORKSPACE_NOT_FOUND');
  api.removeWorkspace(root, 'task', { target: old, force: true });
  assert.ok(!fs.existsSync(old));
  assert.strictEqual(configValue(root, 'workler-workspace.task.path'), target);
  assert.deepStrictEqual(api.removeWorkspace(root, 'task', { target }), { name: 'task', path: target, missing: true });
});

test('a project whose folder name ends in a space works end to end', { skip: process.platform === 'win32' }, (t) => {
  const real = fs.realpathSync.native(makeRepoAt(path.join(makeTempDir(t), 'proj ')));
  const workspace = api.createWorkspace(real, { name: 'spaced' });
  assert.ok(workspace.path.startsWith(real));
  ok(runCli(real, 'status'));
  assert.strictEqual(api.removeWorkspace(real, 'spaced').name, 'spaced');
  const target = path.join(makeTempDir(t), 'out', 'aimed');
  ok(runCli(real, 'add', 'aimed', '--target', target));
  assert.strictEqual(api.resolveWorkspacePath(real, 'aimed'), fs.realpathSync.native(target));
});
