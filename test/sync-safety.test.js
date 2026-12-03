'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, makeProject, makeTempDir, runCli } = require('./helpers');

function identify(repo) {
  git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'config', 'user.name', 'workler tests');
}

// Pushes a commit from a second clone of `remote` that adds `file`.
function pushFromElsewhere(t, remote, file, content) {
  const other = path.join(makeTempDir(t), 'other');
  git(path.dirname(other), 'clone', '-q', remote, other);
  identify(other);
  fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
  fs.writeFileSync(path.join(other, file), content);
  git(other, 'add', '-f', '--', file);
  git(other, 'commit', '-qm', `add ${file}`);
  git(other, 'push', '-q');
}

test('sync never overwrites an ignored file that upstream starts tracking', (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, '.gitignore'), 'local.cfg\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'ignore local.cfg');
  const remote = addOrigin(t, root);
  const workspace = api.createWorkspace(root, { name: 'keeps-ignored', checkout: 'main' });
  fs.writeFileSync(path.join(workspace.path, 'local.cfg'), 'mine\n');
  pushFromElsewhere(t, remote, 'local.cfg', 'theirs\n');

  const result = runCli(root, 'sync');
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /keeps-ignored\s+failed:/);
  assert.strictEqual(fs.readFileSync(path.join(workspace.path, 'local.cfg'), 'utf8'), 'mine\n');
});

test('sync skips a branch that tracks a remote other than origin', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  const workspace = api.createWorkspace(root, { name: 'fork' });
  const upstream = path.join(makeTempDir(t), 'upstream.git');
  git(path.dirname(upstream), 'init', '-q', '--bare', '-b', 'main', upstream);
  git(workspace.path, 'remote', 'add', 'upstream', upstream);
  git(workspace.path, 'push', '-q', 'upstream', 'HEAD:refs/heads/main');
  git(workspace.path, 'fetch', '-q', 'upstream');
  git(workspace.path, 'branch', '-q', '--set-upstream-to', 'upstream/main');

  const result = runCli(root, 'sync');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /fork\s+skipped \(fork tracks remote upstream; workler sync only fetches origin\)/);
});

test('status and sync report a gone upstream and an unborn branch', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  const workspace = api.createWorkspace(root, { name: 'gone' });
  git(workspace.path, 'push', '-q', 'origin', 'HEAD:refs/heads/gone');
  git(workspace.path, 'fetch', '-q', 'origin');
  git(workspace.path, 'branch', '-q', '--set-upstream-to', 'origin/gone');
  git(workspace.path, 'push', '-q', 'origin', '--delete', 'gone');
  git(workspace.path, 'fetch', '-q', '--prune', 'origin');

  const status = runCli(root, 'status');
  assert.match(status.stdout, /gone\s+gone\s+gone\s/);
  const sync = runCli(root, 'sync');
  assert.match(sync.stdout, /gone\s+skipped \(upstream of gone is gone\)/);

  const empty = path.join(makeTempDir(t), 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q', '-b', 'trunk');
  const unborn = runCli(empty, 'status');
  assert.match(unborn.stdout, /trunk \(no commits\)/);
});

test('branch-sync creates a branch whose name starts with a dash without running an option', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'dash' });
  git(root, 'update-ref', 'refs/heads/-m', 'HEAD');

  const result = runCli(root, 'branch-sync');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(git(workspace.path, 'symbolic-ref', '--short', 'HEAD'), 'dash');
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/-m'), git(root, 'rev-parse', 'HEAD'));
});

test('branch-sync never moves a branch checked out in a linked worktree or hidden by a same-named tag', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'wt' });
  identify(workspace.path);
  const linked = path.join(makeTempDir(t), 'linked');
  git(workspace.path, 'worktree', 'add', '-q', linked, 'main');
  git(workspace.path, 'tag', 'wt');
  identify(root);
  fs.writeFileSync(path.join(root, 'new.txt'), 'new\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'new');
  git(root, 'branch', '-q', 'wt');

  const before = git(workspace.path, 'rev-parse', 'refs/heads/main');
  const result = runCli(root, 'branch-sync');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /main\s+skipped \(checked out\)/);
  assert.match(result.stdout, /wt\s+skipped \(checked out\)/);
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/main'), before);
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/wt'), before);
  assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
  assert.strictEqual(git(linked, 'status', '--porcelain'), '');
});

test('branch-sync copies no tags in either direction', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'tags' });
  git(root, 'tag', 'root-only');
  git(workspace.path, 'tag', 'workspace-only');

  const result = runCli(root, 'branch-sync');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(git(root, 'tag', '--list', 'workspace-only'), '');
  assert.strictEqual(git(workspace.path, 'tag', '--list', 'root-only'), '');
});

test('branch-sync never creates a branch a linked worktree has checked out as an orphan', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'orphan' });
  identify(workspace.path);
  const linked = path.join(makeTempDir(t), 'draft');
  git(workspace.path, 'worktree', 'add', '-q', '--detach', linked);
  git(linked, 'checkout', '-q', '--orphan', 'draft');
  git(root, 'branch', '-q', 'draft');

  const result = runCli(root, 'branch-sync');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /draft\s+skipped \(checked out\)/);
  assert.throws(() => git(workspace.path, 'rev-parse', '--verify', '--quiet', 'refs/heads/draft'));
});
