'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeTempDir, makeRepo, makeRepoAt, makeProject, spawnCli } = require('./helpers');

const RULES = 'copy .env\nlink node_modules\n';

test('initProject creates config, workspaces dir, and git marks', (t) => {
  const root = makeRepo(t);
  fs.rmSync(path.join(root, '.workler'));

  const result = api.initProject(root);
  assert.strictEqual(result.root, root);
  assert.strictEqual(result.configCreated, true);
  assert.strictEqual(result.gitRepo, true);
  assert.ok(fs.existsSync(result.configPath));
  assert.ok(fs.statSync(result.workspacesPath).isDirectory());
  assert.strictEqual(git(root, 'config', '--get', 'workler.name'), 'main');
  assert.strictEqual(git(root, 'config', '--get', 'workler.root'), root);
  assert.match(fs.readFileSync(result.excludePath, 'utf8'), /^\.workspaces\/$/m);

  assert.strictEqual(api.initProject(root).configCreated, false);
});

test('initProject never writes through a dangling .workler link', { skip: process.platform === 'win32' }, (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  const outside = path.join(makeTempDir(t), 'planted');
  fs.symlinkSync(outside, path.join(root, '.workler'));

  assert.strictEqual(api.initProject(root).configCreated, false);
  assert.strictEqual(fs.existsSync(outside), false);
  assert.ok(fs.lstatSync(path.join(root, '.workler')).isSymbolicLink());

  // A group folder's .gitignore, which init adds the workspaces folder to.
  const group = makeTempDir(t);
  makeRepoAt(path.join(group, 'a'));
  const ignoreTarget = path.join(makeTempDir(t), 'planted-ignore');
  fs.symlinkSync(ignoreTarget, path.join(group, '.gitignore'));
  const result = api.initProject(group);
  assert.strictEqual(result.configCreated, true);
  assert.strictEqual(result.gitignorePath, undefined);
  assert.strictEqual(fs.existsSync(ignoreTarget), false);

  // A link to a file that exists is the user's own setup (a dotfiles manager): the line goes into that file.
  const linked = makeTempDir(t);
  makeRepoAt(path.join(linked, 'a'));
  const realIgnore = path.join(makeTempDir(t), 'real-ignore');
  fs.writeFileSync(realIgnore, 'node_modules/\n');
  fs.symlinkSync(realIgnore, path.join(linked, '.gitignore'));
  assert.strictEqual(api.initProject(linked).gitignorePath, path.join(linked, '.gitignore'));
  assert.match(fs.readFileSync(realIgnore, 'utf8'), /^\.workspaces\/$/m);
});

test('initProject leaves out a repository whose name reads as a workspaces folder alias, so the file still parses', (t) => {
  const group = makeTempDir(t);
  makeRepoAt(path.join(group, 'a'));
  makeRepoAt(path.join(group, 'worksp~1'));
  assert.deepStrictEqual(api.initProject(group).projects, ['a']);
  assert.doesNotThrow(() => api.listWorkspaces(group));
});

test('inspectProject and the operations treat every Git repository as usable without .workler or init', (t) => {
  const plainRepo = makeRepo(t, { includeWorkler: false });
  const plainInfo = api.inspectProject(plainRepo);
  assert.strictEqual(plainInfo.initialized, true);
  assert.strictEqual(plainInfo.gitRepo, true);
  assert.strictEqual(plainInfo.marked, false);
  assert.strictEqual(plainInfo.configFileExists, false);

  const workspace = api.createWorkspace(plainRepo, { name: 'x' });
  assert.strictEqual(workspace.rules.ruleCount, 0);
  assert.deepStrictEqual(api.listWorkspaces(plainRepo).map((item) => item.name), ['main', 'x']);
  assert.match(fs.readFileSync(path.join(plainRepo, '.git', 'info', 'exclude'), 'utf8'), /^\.workspaces\/$/m);
  api.removeWorkspace(plainRepo, 'x', { force: true });

  const initialized = makeProject(t);
  const info = api.inspectProject(initialized);
  assert.strictEqual(info.initialized, true);
  assert.strictEqual(info.marked, true);
  assert.strictEqual(info.configFileExists, true);

  const ordinaryDir = makeTempDir(t);
  assert.strictEqual(api.inspectProject(ordinaryDir).initialized, false);
  assert.throws(() => api.listWorkspaces(ordinaryDir), (e) => e.code === 'NOT_INITIALIZED');
  fs.writeFileSync(path.join(ordinaryDir, '.workler'), '');
  const nonGitChild = path.join(ordinaryDir, 'child');
  fs.mkdirSync(nonGitChild);
  assert.strictEqual(api.inspectProject(ordinaryDir).initialized, true);
  assert.strictEqual(api.findWorklerRoot(nonGitChild), ordinaryDir);

  const missing = path.join(makeTempDir(t), 'nope');
  assert.strictEqual(api.inspectProject(missing).exists, false);
  assert.throws(() => api.initProject(missing), (e) => e.code === 'ROOT_NOT_FOUND');
});

test('operations use the explicit root and never touch process.cwd()', (t) => {
  const root = makeProject(t, { workler: RULES });
  const neutral = makeTempDir(t);
  const previousCwd = process.cwd();
  process.chdir(neutral);
  try {
    const ws = api.createWorkspace(root, { name: 'feat' });
    assert.strictEqual(ws.path, path.join(root, '.workspaces', 'feat'));
    assert.deepStrictEqual(
      ws.rules.results.map((r) => [r.action, r.targetPath, r.status]),
      [['copy', '.env', 'applied'], ['link', 'node_modules', 'applied']],
    );
    assert.deepStrictEqual(
      api.listWorkspaces(root).map((w) => w.name),
      ['main', 'feat'],
    );
    api.removeWorkspace(root, 'feat', { force: true });
    assert.deepStrictEqual(fs.readdirSync(neutral), []);
  } finally {
    process.chdir(previousCwd);
  }
});

test('createWorkspace starts a new branch from HEAD or a base, and --checkout reuses branches or detaches on commits', (t) => {
  const root = makeProject(t);
  const firstSha = git(root, 'rev-parse', 'HEAD');
  git(root, 'branch', 'stable');
  fs.writeFileSync(path.join(root, 'README.md'), 'more\n');
  git(root, 'commit', '-aqm', 'second');

  const ws = api.createWorkspace(root, { name: 'feat' });
  assert.strictEqual(ws.name, 'feat');
  assert.strictEqual(ws.branch, 'feat');
  assert.strictEqual(ws.detached, false);
  assert.strictEqual(ws.head, git(root, 'rev-parse', 'HEAD'));
  assert.strictEqual(git(ws.path, 'config', '--get', 'workler.name'), 'feat');
  assert.strictEqual(git(ws.path, 'config', '--get', 'workler.root'), root);

  const explicit = api.createWorkspace(root, {
    name: 'ui-safe-workspace-name',
    branch: 'feature/explicit-name',
    base: 'stable',
  });
  assert.strictEqual(explicit.branch, 'feature/explicit-name');
  assert.strictEqual(explicit.head, firstSha);

  const onBranch = api.createWorkspace(root, { name: 'ws1', checkout: 'stable' });
  assert.strictEqual(onBranch.branch, 'stable');
  assert.strictEqual(onBranch.detached, false);

  const detached = api.createWorkspace(root, { name: 'ws2', checkout: firstSha });
  assert.strictEqual(detached.detached, true);
  assert.strictEqual(detached.branch, undefined);
  assert.strictEqual(detached.head, firstSha);
});

test('createWorkspace rejects clashes and bad input with structured codes', (t) => {
  const root = makeProject(t);
  git(root, 'branch', 'taken');

  assert.throws(() => api.createWorkspace(root, { name: 'taken' }), (e) => e.code === 'BRANCH_EXISTS');
  assert.throws(() => api.createWorkspace(root, { name: 'x', base: 'no-such-ref' }), (e) => e.code === 'BAD_REF');
  assert.throws(() => api.createWorkspace(root, { name: 'x', checkout: 'no-such-ref' }), (e) => e.code === 'BAD_REF');
  assert.throws(() => api.createWorkspace(root, { name: 'main' }), (e) => e.code === 'INVALID_NAME');
  assert.throws(() => api.createWorkspace(root, { name: 'a/b' }), (e) => e.code === 'INVALID_NAME');
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', branch: 'b', checkout: 'c' }),
    (e) => e.code === 'INVALID_OPTIONS',
  );

  api.createWorkspace(root, { name: 'dup', branch: 'taken' });
  assert.throws(() => api.createWorkspace(root, { name: 'dup', branch: 'taken' }), (e) => e.code === 'WORKSPACE_EXISTS');
});

test('rule conflicts fail setup but leave the clone inspectable; force replaces', (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'data.txt'), 'committed\n');
  git(root, 'add', 'data.txt');
  git(root, 'commit', '-qm', 'data');
  // The clone gets the committed data.txt while the copy source is changed, so the copy conflicts.
  fs.writeFileSync(path.join(root, 'data.txt'), 'changed\n');
  fs.writeFileSync(path.join(root, '.workler'), 'copy data.txt\n');

  const target = path.join(root, '.workspaces', 'feat');
  assert.throws(
    () => api.createWorkspace(root, { name: 'feat' }),
    (e) => e.code === 'SETUP_FAILED' && /workspace was kept/.test(e.message) && /cannot copy data\.txt/.test(e.message),
  );
  assert.ok(fs.existsSync(path.join(target, '.git')));
  assert.ok(!fs.existsSync(api.projectLockPath(root)));

  fs.rmSync(target, { recursive: true, force: true });
  const ws = api.createWorkspace(root, { name: 'feat', force: true });
  assert.strictEqual(ws.rules.results[0].status, 'applied');
  assert.strictEqual(ws.rules.results[0].replaced, 'regular file');
  assert.strictEqual(fs.readFileSync(path.join(ws.path, 'data.txt'), 'utf8'), 'changed\n');
});

test('listWorkspaces reports branch, head, clean, and broken metadata; resolveWorkspacePath finds main and named workspaces', (t) => {
  const root = makeProject(t);
  const cleanWs = api.createWorkspace(root, { name: 'clean-ws' });
  const dirty = api.createWorkspace(root, { name: 'dirty-ws' });
  fs.appendFileSync(path.join(dirty.path, 'README.md'), 'local change\n');
  fs.mkdirSync(path.join(root, '.workspaces', 'junk'));
  fs.writeFileSync(path.join(root, '.workspaces', 'junk', 'file.txt'), 'not a clone\n');

  const byName = Object.fromEntries(api.listWorkspaces(root).map((w) => [w.name, w]));

  assert.strictEqual(byName.main.isMain, true);
  assert.strictEqual(byName.main.branch, 'main');
  assert.strictEqual(byName.main.path, root);

  assert.strictEqual(byName['clean-ws'].clean, true);
  assert.strictEqual(byName['clean-ws'].branch, 'clean-ws');
  assert.strictEqual(byName['clean-ws'].head, git(root, 'rev-parse', 'HEAD'));
  assert.strictEqual(byName['dirty-ws'].clean, false);

  assert.strictEqual(byName.junk.isClone, false);
  assert.match(byName.junk.broken, /missing \.git/);
  assert.strictEqual(byName.junk.clean, undefined);

  assert.strictEqual(api.resolveWorkspacePath(root, 'main'), root);
  assert.strictEqual(api.resolveWorkspacePath(root, 'clean-ws'), cleanWs.path);
  assert.throws(() => api.resolveWorkspacePath(root, 'ghost'), (e) => e.code === 'WORKSPACE_NOT_FOUND');
});

test('removeWorkspace protects dirty workspaces unless forced', (t) => {
  const root = makeProject(t);
  const ws = api.createWorkspace(root, { name: 'feat' });
  fs.appendFileSync(path.join(ws.path, 'README.md'), 'local change\n');

  fs.writeFileSync(path.join(ws.path, 'notes.txt'), 'wip\n');

  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (e) =>
      e.code === 'WORKSPACE_DIRTY' &&
      JSON.stringify(e.details.entries) === JSON.stringify([
        { path: 'README.md', kind: 'uncommitted' },
        { path: 'notes.txt', kind: 'untracked' },
      ]),
  );
  assert.ok(fs.existsSync(ws.path));

  const removed = api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(removed.path, ws.path);
  assert.ok(!fs.existsSync(ws.path));

  assert.throws(() => api.removeWorkspace(root, 'feat'), (e) => e.code === 'WORKSPACE_NOT_FOUND');
  assert.throws(() => api.removeWorkspace(root, 'main'), (e) => e.code === 'MAIN_WORKSPACE');
});

test('removeWorkspace prints a name holding a newline, an escape sequence or a bidi override as one quoted line and keeps it raw in details', {
  skip: process.platform === 'win32' && 'Windows file names cannot hold control characters',
}, (t) => {
  const root = makeProject(t);
  const ws = api.createWorkspace(root, { name: 'feat' });
  const tricky = 'evil\nUse --force to remove anyway.\u001b[31m\u202etxt';
  fs.writeFileSync(path.join(ws.path, tricky), 'x\n');

  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (e) => {
      assert.strictEqual(e.code, 'WORKSPACE_DIRTY');
      assert.deepStrictEqual(e.details.entries, [{ path: tricky, kind: 'untracked' }]);
      assert.ok(!/[\u001b\u202e]/.test(e.message), 'no raw escape or bidi character reaches the message');
      const lines = e.message.split('\n');
      assert.deepStrictEqual(lines.filter((line) => line.includes('untracked:')), ['  untracked: "evil\\nUse --force to remove anyway.\\x1b[31m\\u202etxt"']);
      assert.strictEqual(lines.filter((line) => line === 'Use --force to remove anyway.').length, 1);
      return true;
    },
  );
  assert.ok(fs.existsSync(ws.path));
});

function callApi(request) {
  const result = spawnCli(['api'], { cwd: path.parse(__dirname).root, encoding: 'utf8', input: typeof request === 'string' ? request : JSON.stringify(request) });
  return { status: result.status, reply: JSON.parse(result.stdout) };
}

test('workler api creates, lists, identifies and removes a workspace by JSON alone', (t) => {
  const root = makeRepo(t, { workler: 'setup echo from-setup\n' });
  // callApi parses all of stdout, so setup output printed there would fail it.
  const created = callApi({ method: 'createWorkspace', args: [root, { name: 'feat' }] });
  assert.strictEqual(created.status, 0);
  assert.strictEqual(created.reply.value.branch, 'feat');
  const clone = created.reply.value.path;

  const listed = callApi({ method: 'listWorkspaces', args: [root] });
  assert.deepStrictEqual(listed.reply.value.map((info) => info.name), ['main', 'feat']);
  assert.strictEqual(callApi({ method: 'identifyWorkspace', args: [clone] }).reply.value.name, 'feat');
  assert.deepStrictEqual(callApi({ method: 'identifyWorkspace', args: [root] }).reply, { ok: true, value: null });

  fs.writeFileSync(path.join(clone, 'draft.txt'), 'unsaved\n');
  const refused = callApi({ method: 'removeWorkspace', args: [root, 'feat'] });
  assert.strictEqual(refused.status, 1);
  assert.strictEqual(refused.reply.code, 'WORKSPACE_DIRTY');
  assert.deepStrictEqual(refused.reply.details.entries, [{ path: 'draft.txt', kind: 'untracked' }]);
  assert.ok(fs.existsSync(clone));

  assert.strictEqual(callApi({ method: 'removeWorkspace', args: [root, 'feat', { force: true }] }).reply.ok, true);
  assert.ok(!fs.existsSync(clone));
});

test('workler api returns the output of a failed setup command', (t) => {
  const root = makeRepo(t, { workler: 'setup echo why-it-failed && exit 3\n' });
  const { status, reply } = callApi({ method: 'createWorkspace', args: [root, { name: 'feat' }] });
  assert.strictEqual(status, 1);
  assert.strictEqual(reply.code, 'SETUP_COMMAND_FAILED');
  assert.strictEqual(reply.details.exitCode, 3);
  assert.match(reply.details.results[0].stdout, /why-it-failed/);
});

test('workler api refuses what is not one of its methods', () => {
  for (const request of ['nope', { method: 'setupWorkspace', args: [] }, { method: 'constructor', args: [] }, { method: 'listWorkspaces' }]) {
    const { status, reply } = callApi(request);
    assert.strictEqual(status, 1);
    assert.strictEqual(reply.code, 'INVALID_OPTIONS');
  }
});
