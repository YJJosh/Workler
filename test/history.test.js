'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { addOrigin, api, git, identify, makeProject, makeTempDir, ok, runCli } = require('./helpers');
const { makeGroup } = require('./group-helpers');

const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

function commit(repo, message = 'unique') {
  identify(repo);
  git(repo, 'commit', '--allow-empty', '-qm', message);
  return git(repo, 'rev-parse', 'HEAD');
}
function history(root, name = 'feat') {
  return api.listWorkspaces(root, { history: true }).find((row) => row.name === name).history;
}
function blocked(root, name = 'feat', state = 'unsafe') {
  assert.equal(history(root, name).state, state);
  assert.throws(() => api.removeWorkspace(root, name), (error) => error.code === 'WORKSPACE_HISTORY');
  assert.ok(fs.existsSync(path.join(root, '.workspaces', name)));
}
function unknown(root, label) {
  assert.equal(history(root).state, 'unknown', label);
  assert.throws(() => api.removeWorkspace(root, 'feat'), (e) => ['WORKSPACE_HISTORY', 'WORKSPACE_DIRTY'].includes(e.code), label);
}
function safe(root, label) {
  assert.equal(history(root).state, 'safe', label);
}
function statusUnknown(root) {
  const status = runCli(root, 'status');
  assert.equal(status.status, 1);
  assert.match(status.stdout, /unknown:/);
  return status.stdout;
}
function fixture(t) {
  const root = makeProject(t);
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  return { root, ws };
}
function expire(repo) { git(repo, 'reflog', 'expire', '--expire=now', '--all'); }
function importCommit(root, ws, oid, branch = 'kept') {
  git(root, 'fetch', '--no-tags', '--', ws, `${oid}:refs/heads/${branch}`);
}
function twoProjectGroup(t) {
  return makeGroup(t, { projects: ['api', 'web'] });
}

test('clean unique commits block removal; source import permits removal; force destroys without importing', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const oid = commit(ws);
  assert.equal(api.listWorkspaces(root).find((x) => x.name === 'feat').clean, true);
  blocked(root);
  const status = ok(runCli(root, 'status'));
  assert.match(status.stdout, /HISTORY/);
  assert.match(status.stdout, /commit\(s\) not preserved in source/);
  assert.ok(status.stdout.includes(oid));
  importCommit(root, ws, oid);
  safe(root);
  assert.match(runCli(root, 'status').stdout, /preserved in source/);
  api.removeWorkspace(root, 'feat');
  const forced = api.createWorkspace(root, { name: 'forced' }).path;
  const lost = commit(forced, 'will be destroyed');
  api.removeWorkspace(root, 'forced', { force: true });
  assert.ok(!git(root, 'for-each-ref', '--format=%(objectname)', 'refs/heads').includes(lost));
});

test('unique history on a noncurrent branch, detached HEAD, tag or custom ref blocks removal', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const base = git(ws, 'rev-parse', 'HEAD');
  const cases = {
    'noncurrent branch': [(oid) => git(ws, 'branch', 'other', oid), () => git(ws, 'branch', '-D', 'other')],
    'detached HEAD': [() => git(ws, 'checkout', '--detach', '-q'), () => git(ws, 'checkout', '-q', 'feat')],
    tag: [(oid) => git(ws, 'tag', '-a', 'saved', '-m', 'tag', oid), () => git(ws, 'tag', '-d', 'saved')],
    'custom ref': [(oid) => git(ws, 'update-ref', 'refs/private/kept', oid), () => git(ws, 'update-ref', '-d', 'refs/private/kept')],
  };
  for (const [kind, [keep, drop]] of Object.entries(cases)) {
    const oid = commit(ws, kind);
    keep(oid);
    git(ws, 'update-ref', 'refs/heads/feat', base);
    expire(ws);
    blocked(root);
    assert.ok(history(root).commits.includes(oid), kind);
    drop();
    expire(ws);
    safe(root, kind);
  }
});

test('older stash reflog and its index/untracked parents must be preserved, not just latest stash', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  fs.writeFileSync(path.join(ws, 'README.md'), 'older stash\n');
  fs.writeFileSync(path.join(ws, 'untracked.txt'), 'stash data\n');
  git(ws, 'stash', 'push', '-u', '-m', 'older');
  const older = git(ws, 'rev-parse', 'refs/stash');
  fs.writeFileSync(path.join(ws, 'README.md'), 'new stash\n');
  git(ws, 'stash', 'push', '-m', 'newer');
  importCommit(root, ws, git(ws, 'rev-parse', 'refs/stash'));
  blocked(root);
  assert.ok(history(root).commits.includes(older));
  importCommit(root, ws, older, 'older-stash');
  api.removeWorkspace(root, 'feat');
});

test('commits kept only by reflogs after a reset or a deleted branch block removal', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const reset = commit(ws, 'before reset');
  git(ws, 'reset', '--hard', 'HEAD~');
  blocked(root);
  assert.ok(history(root).commits.includes(reset));
  expire(ws);
  safe(root);
  git(ws, 'checkout', '-qb', 'temporary');
  const tip = commit(ws, 'branch tip');
  git(ws, 'checkout', '-q', 'feat');
  git(ws, 'branch', '-D', 'temporary');
  blocked(root);
  assert.ok(history(root).commits.includes(tip));
});

test('hardlinked loose objects in source without surviving refs do NOT prove preservation', { timeout: 30000 }, (t) => {
  const root = makeProject(t);
  const base = git(root, 'rev-parse', 'HEAD');
  const oid = commit(root, 'object only');
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  git(root, 'reset', '--hard', base);
  expire(root);
  assert.equal(git(root, 'cat-file', '-t', oid), 'commit');
  const objectPath = (repo) => path.join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  if (process.platform !== 'win32') assert.equal(fs.statSync(objectPath(root)).ino, fs.statSync(objectPath(ws)).ino);
  blocked(root);
});

test('branch-sync mirrors and remote tracking refs are NOT durable source refs', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const oid = commit(ws);
  ok(runCli(root, 'branch-sync'));
  assert.equal(git(root, 'rev-parse', 'refs/workler/feat/feat'), oid);
  git(root, 'update-ref', 'refs/remotes/origin/feat', oid);
  git(root, 'update-ref', 'refs/workler-group/example/feat/feat', oid);
  blocked(root);
  git(root, 'symbolic-ref', 'refs/heads/alias', 'refs/workler/feat/feat');
  blocked(root);
  importCommit(root, ws, oid);
  api.removeWorkspace(root, 'feat');
  ok(runCli(root, 'branch-sync'));
  assert.equal(git(root, 'for-each-ref', '--format=%(refname)', 'refs/workler/feat'), '');
});

test('a source tag or a source detached HEAD is durable preservation', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const oid = commit(ws);
  importCommit(root, ws, oid);
  git(root, 'tag', '-a', 'kept-tag', '-m', 'kept', oid);
  git(root, 'branch', '-D', 'kept');
  safe(root, 'tag');
  git(root, 'tag', '-d', 'kept-tag');
  assert.equal(history(root).state, 'unsafe');
  git(root, 'checkout', '-q', '--detach', oid);
  safe(root, 'detached HEAD');
  api.removeWorkspace(root, 'feat');
});

test('shallow, grafted, replaced, alternate or partial repositories make history unknown and refuse removal', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const head = git(ws, 'rev-parse', 'HEAD');
  const shallow = path.join(ws, '.git', 'shallow');
  const grafts = path.join(root, '.git', 'info', 'grafts');
  const alternates = path.join(root, '.git', 'objects', 'info', 'alternates');
  const cases = [
    ['shallow', () => fs.writeFileSync(shallow, `${head}\n`), () => fs.unlinkSync(shallow)],
    ['graft', () => fs.writeFileSync(grafts, ''), () => fs.unlinkSync(grafts)],
    ['replace', () => git(ws, 'update-ref', `refs/replace/${head}`, head), () => git(ws, 'update-ref', '-d', `refs/replace/${head}`)],
    ['alternates', () => fs.writeFileSync(alternates, path.join(ws, '.git', 'objects') + '\n'), () => fs.unlinkSync(alternates)],
    ['partial', () => git(ws, 'config', 'remote.origin.promisor', 'true'), () => git(ws, 'config', '--unset', 'remote.origin.promisor')],
  ];
  for (const [layout, apply, undo] of cases) {
    apply();
    unknown(root, layout);
    // status shows unknown history (shallow) and a failed git status (replace) on different paths.
    if (layout === 'shallow' || layout === 'replace') assert.doesNotMatch(statusUnknown(root), /preserved in source/);
    undo();
    safe(root, layout);
  }
});

test('a missing reflog commit, a missing source blob or a failing git makes history unknown', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  const reflog = path.join(ws, '.git', 'logs', 'refs', 'heads', 'feat');
  const savedReflog = fs.readFileSync(reflog, 'utf8');
  fs.appendFileSync(reflog, `${git(ws, 'rev-parse', 'HEAD')} ${'1'.repeat(40)} Probe <probe@example.invalid> 1700000000 +0000\tmissing reflog entry\n`);
  unknown(root, 'missing reflog commit');
  fs.writeFileSync(reflog, savedReflog);
  safe(root);

  const config = path.join(ws, '.git', 'config');
  const version = git(ws, 'config', 'core.repositoryFormatVersion');
  git(ws, 'config', 'core.repositoryFormatVersion', '999');
  unknown(root, 'git failure');
  assert.doesNotMatch(statusUnknown(root), /preserved in source/);
  git(root, 'config', '--file', config, 'core.repositoryFormatVersion', version);
  safe(root);

  const blob = git(ws, 'rev-parse', 'HEAD:README.md');
  fs.unlinkSync(path.join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  unknown(root, 'missing blob');
  api.removeWorkspace(root, 'feat', { force: true });
});

// Git booleans include an explicit false and a valueless true; neither may pass for the other.
test('promisor config makes history unknown when true, valueless or worktree-scoped, not when explicitly false', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  git(root, 'config', '--add', 'remote.offline.promisor', 'true');
  git(root, 'config', '--add', 'remote.offline.promisor', 'false');
  assert.equal(git(root, 'config', '--bool', '--get', 'remote.offline.promisor'), 'false');
  safe(root);

  const config = path.join(ws, '.git', 'config');
  const saved = fs.readFileSync(config, 'utf8');
  fs.appendFileSync(config, '\n[remote "offline"]\n\tpromisor\n');
  assert.equal(git(ws, 'config', '--bool', '--get', 'remote.offline.promisor'), 'true');
  blocked(root, 'feat', 'unknown');
  fs.writeFileSync(config, saved);
  safe(root);

  git(ws, 'config', 'extensions.worktreeConfig', 'true');
  git(ws, 'config', '--worktree', 'remote.origin.promisor', 'true');
  blocked(root, 'feat', 'unknown');
  api.removeWorkspace(root, 'feat', { force: true });
});

test('specific-commit advice is escaped, copyable and does not execute unusual names', { timeout: 30000 }, (t) => {
  const root = makeProject(t);
  const name = "odd'$(echo-injection)";
  const ws = api.createWorkspace(root, { name, branch: "branch'$(not-run)" }).path;
  const oid = commit(ws);
  const status = ok(runCli(root, 'status'));
  const command = status.stdout.split('\n').find((line) => line.trimStart().startsWith('git -C ')).trim();
  assert.ok(command.includes(oid));
  assert.match(command, /refs\/heads\/keep-/);
  assert.doesNotMatch(command, /refs\/workler/);
  if (process.platform !== 'win32') {
    const result = spawnSync('bash', ['-c', command], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(history(root, name).state, 'safe');
  }
  const { historyAdvice } = require('../dist/history');
  const line = historyAdvice("/tmp/source\n\u001b‮'", '/tmp/ws\\odd\n', { state: 'unsafe', commits: [oid] })[1];
  assert.doesNotMatch(line, /[\n\u001b‮]/);
  assert.match(line, /\\012/);
});

test('group unsafe member preflight is all-or-nothing against each proper source', { timeout: 30000 }, (t) => {
  const root = twoProjectGroup(t);
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  const oid = commit(path.join(ws, 'web'));
  ok(runCli(root, 'branch-sync'));
  assert.throws(() => api.removeWorkspace(root, 'feat'), (e) => e.code === 'WORKSPACE_HISTORY');
  assert.ok(fs.existsSync(path.join(ws, 'api', '.git')));
  const members = api.listWorkspaces(root, { history: true }).find((x) => x.name === 'feat').projects;
  assert.equal(members.find((x) => x.project === 'web').history.state, 'unsafe');
  importCommit(path.join(root, 'api'), path.join(ws, 'web'), oid);
  assert.throws(() => api.removeWorkspace(root, 'feat'), (e) => e.code === 'WORKSPACE_HISTORY');
  importCommit(path.join(root, 'web'), path.join(ws, 'web'), oid);
  api.removeWorkspace(root, 'feat');
});

test('a group member source that is broken, linked or missing fails closed without deleting any member', { timeout: 30000 }, (t) => {
  const root = twoProjectGroup(t);
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  const source = path.join(root, 'web');
  const moved = path.join(root, 'moved');
  const head = path.join(source, '.git', 'HEAD');
  const savedHead = fs.readFileSync(head, 'utf8');
  const cases = [
    ['broken HEAD', () => fs.writeFileSync(head, 'bad head\n'), () => fs.writeFileSync(head, savedHead)],
    ['linked', () => {
      fs.renameSync(source, moved);
      fs.symlinkSync(moved, source, DIR_LINK);
    }, () => {
      fs.unlinkSync(source);
      fs.renameSync(moved, source);
    }],
    ['missing', () => fs.rmSync(source, { recursive: true })],
  ];
  for (const [kind, breakSource, repair] of cases) {
    breakSource();
    statusUnknown(root);
    assert.throws(() => api.removeWorkspace(root, 'feat'), (e) => e.code === 'WORKSPACE_HISTORY', kind);
    assert.ok(fs.existsSync(path.join(ws, 'api', '.git')), kind);
    if (repair) {
      repair();
      const members = api.listWorkspaces(root, { history: true }).find((x) => x.name === 'feat').projects;
      assert.deepEqual(members.map((member) => member.history.state), ['safe', 'safe'], kind);
    }
  }
});

test('source Git refs or objects/pack linked into the workspace are unknown, not durable preservation', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  for (const metadata of [['refs'], ['objects', 'pack']]) {
    const sourcePath = path.join(root, '.git', ...metadata);
    const kept = `${sourcePath}-kept`;
    fs.renameSync(sourcePath, kept);
    fs.symlinkSync(path.join(ws, '.git', ...metadata), sourcePath, DIR_LINK);
    unknown(root, metadata.join('/'));
    fs.unlinkSync(sourcePath);
    fs.renameSync(kept, sourcePath);
    safe(root, metadata.join('/'));
  }
});

test('a source reftable in a linked directory or with external table paths is unknown, not durable preservation', { timeout: 30000 }, (t) => {
  const root = fs.realpathSync.native(makeTempDir(t));
  const initialized = spawnSync('git', ['init', '-q', '-b', 'main', '--ref-format=reftable'], {
    cwd: root, encoding: 'utf8', timeout: 10000,
  });
  if (initialized.status !== 0) {
    t.skip('Git does not support the reftable backend');
    return;
  }
  api.initProject(root);
  git(root, 'add', '.workler');
  commit(root, 'initial reftable history');
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  const oid = commit(ws);
  importCommit(root, ws, oid);
  safe(root, 'ordinary independent reftable storage is supported');
  const sourceTables = path.join(root, '.git', 'reftable');
  const stored = path.join(ws, '.git', 'source-reftable');

  fs.renameSync(sourceTables, stored);
  fs.symlinkSync(stored, sourceTables, DIR_LINK);
  blocked(root, 'feat', 'unknown');
  assert.ok(fs.existsSync(stored), 'the source ref store must survive the refusal');
  fs.unlinkSync(sourceTables);
  fs.renameSync(stored, sourceTables);
  safe(root);

  // Git accepts external table paths even without symbolic links.
  fs.mkdirSync(stored);
  const names = fs.readFileSync(path.join(sourceTables, 'tables.list'), 'utf8').trim().split('\n');
  for (const name of names) fs.renameSync(path.join(sourceTables, name), path.join(stored, name));
  const relative = path.relative(sourceTables, stored).split(path.sep).join('/');
  fs.writeFileSync(path.join(sourceTables, 'tables.list'), names.map((name) => `${relative}/${name}`).join('\n') + '\n');
  assert.equal(git(root, 'rev-parse', 'refs/heads/kept'), oid, 'Git accepts the external table paths');
  blocked(root, 'feat', 'unknown');
  assert.ok(fs.existsSync(stored), 'the source ref store must survive the refusal');
});

test('commit-graph acceleration cannot hide missing source commit objects', { timeout: 30000 }, (t) => {
  const { root } = fixture(t);
  const oid = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit-graph', 'write', '--reachable');
  fs.unlinkSync(path.join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2)));
  unknown(root);
});

test('a local reflog old-value commit stays protected even when a stale remote cache names it', { timeout: 30000 }, (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  const ws = api.createWorkspace(root, { name: 'feat' }).path;
  const base = git(ws, 'rev-parse', 'HEAD');
  const oid = commit(ws, 'local recovery work');
  git(ws, 'push', '-q', 'origin', 'feat');
  git(remote, 'update-ref', '-d', 'refs/heads/feat');
  git(ws, 'reset', '--hard', base);
  for (const name of ['HEAD', 'refs/heads/feat']) {
    const file = path.join(ws, '.git', 'logs', name);
    const records = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    fs.writeFileSync(file, records[records.length - 1] + '\n');
  }
  assert.equal(git(ws, 'rev-parse', 'refs/remotes/origin/feat'), oid, 'the remote cache can be stale');
  assert.ok(git(ws, 'rev-list', '--all', '--reflog').includes(oid));
  blocked(root);
  assert.ok(history(root).commits.includes(oid));
  importCommit(root, ws, oid);
  api.removeWorkspace(root, 'feat');
});

test('creating a workspace from a linked source checkout or group member warns that removal will refuse', { timeout: 30000 }, (t) => {
  const root = makeProject(t);
  const linked = path.join(makeTempDir(t), 'linked');
  git(root, 'worktree', 'add', '--detach', linked, 'HEAD');
  const group = twoProjectGroup(t);
  const moved = path.join(group, 'moved');
  fs.renameSync(path.join(group, 'web'), moved);
  git(moved, 'worktree', 'add', '--detach', path.join(group, 'web'), 'HEAD');
  for (const [project, warning] of [[linked, /uses a linked Git directory.*normal removal will refuse/], [group, /web uses a linked Git directory/]]) {
    const plan = api.planWorkspaceCreation(project, { name: 'feat' });
    assert.ok(plan.warnings.some((text) => warning.test(text)), plan.warnings.join('\n'));
    const messages = [];
    api.createWorkspace(project, { name: 'feat', onProgress: (message) => messages.push(message) });
    assert.ok(messages.some((message) => warning.test(message)), messages.join('\n'));
    assert.throws(() => api.removeWorkspace(project, 'feat'), { code: 'WORKSPACE_HISTORY' });
  }
  assert.equal(history(linked).state, 'unknown');
});

test('history is only computed for opted-in listings and only where an assessment applies', { timeout: 30000 }, (t) => {
  const { root, ws } = fixture(t);
  commit(ws);
  const historyModule = require('../dist/history');
  const original = historyModule.targetHistory;
  historyModule.targetHistory = () => { throw new Error('unexpected expensive history proof'); };
  try {
    const row = api.listWorkspaces(root).find((entry) => entry.name === 'feat');
    assert.equal(Object.hasOwn(row, 'history'), false);
    assert.equal(api.listWorkspaces(root, { history: false }).length, 2);
  } finally {
    historyModule.targetHistory = original;
  }
  const rows = api.listWorkspaces(root, { history: true });
  assert.equal(Object.hasOwn(rows[0], 'history'), false);
  assert.equal(history(root).state, 'unsafe');
  ok(runCli(root, 'list'));
  assert.throws(() => api.listWorkspaces(root, { history: 'yes' }), { code: 'INVALID_OPTIONS' });

  const groupRoot = twoProjectGroup(t);
  const groupWs = api.createWorkspace(groupRoot, { name: 'feat' }).path;
  fs.rmSync(path.join(groupWs, 'web'), { recursive: true });
  const groupRows = api.listWorkspaces(groupRoot, { history: true });
  assert.ok(groupRows[0].projects.every((member) => !Object.hasOwn(member, 'history')));
  const feature = groupRows.find((row) => row.name === 'feat');
  assert.equal(Object.hasOwn(feature, 'history'), false);
  assert.equal(Object.hasOwn(feature.projects.find((member) => member.project === 'web'), 'history'), false);
  assert.equal(feature.projects.find((member) => member.project === 'api').history.state, 'safe');
});
