'use strict';
// `git clone --local` points `origin` at the main checkout; `add` repoints it at the main project's
// real origin (or removes it) and adds a `workler-root` remote for the main checkout.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, makeProject, remotes, runCli, withEnv } = require('./helpers');

test('a workspace inherits every origin fetch and push URL, relative ones resolved, and gets a workler-root remote', (t) => {
  const root = makeProject(t);
  const base = path.dirname(root);
  const relative = (name) => path.relative(root, path.join(base, name));
  git(base, 'init', '-q', '--bare', 'origin.git');
  git(root, 'remote', 'add', 'origin', relative('origin.git'));
  git(root, 'push', '-q', '-u', 'origin', 'main');
  git(root, 'remote', 'set-url', '--add', 'origin', relative('mirror.git'));
  git(root, 'remote', 'set-url', '--add', 'origin', 'git@[2001:db8::1]:team/project.git');
  git(root, 'remote', 'set-url', '--add', '--push', 'origin', relative('push-one.git'));
  git(root, 'remote', 'set-url', '--add', '--push', 'origin', relative('push-two.git'));

  const workspace = api.createWorkspace(root, { name: 'feat' });
  assert.deepStrictEqual(
    git(workspace.path, 'remote', 'get-url', '--all', 'origin').split('\n'),
    [path.join(base, 'origin.git'), path.join(base, 'mirror.git'), 'git@[2001:db8::1]:team/project.git'],
  );
  assert.deepStrictEqual(
    git(workspace.path, 'remote', 'get-url', '--all', '--push', 'origin').split('\n'),
    [path.join(base, 'push-one.git'), path.join(base, 'push-two.git')],
  );
  assert.strictEqual(remotes(workspace.path)['workler-root'], root);
  assert.doesNotThrow(() => git(workspace.path, 'fetch', 'origin'));
});

test('a workspace inherits origin\'s fetch refspecs and tag setting, so fetch --prune keeps the refs main fetches', (t) => {
  const root = makeProject(t);
  const base = path.dirname(root);
  git(base, 'init', '-q', '--bare', 'origin.git');
  git(root, 'remote', 'add', 'origin', path.join(base, 'origin.git'));
  git(root, 'push', '-q', 'origin', 'main', 'main:refs/pull/7/head');
  // As `git clone --single-branch` leaves it; the workspace still fetches every branch, its own pushed one included.
  git(root, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  git(root, 'config', '--add', 'remote.origin.fetch', '+refs/pull/*/head:refs/remotes/origin/pr/*');
  git(root, 'config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/heads/*');
  git(root, 'config', 'remote.origin.tagOpt', '--no-tags');
  git(root, 'fetch', '-q', 'origin');
  // A global refspec applies on its own and is not copied into the workspace's config.
  const globalConfig = path.join(base, 'global.gitconfig');
  fs.writeFileSync(globalConfig, '[remote "origin"]\n\tfetch = +refs/notes/*:refs/remotes/origin/notes/*\n');
  withEnv(t, { GIT_CONFIG_GLOBAL: globalConfig });

  const workspace = api.createWorkspace(root, { name: 'pr', base: 'origin/pr/7' });
  assert.deepStrictEqual(
    git(workspace.path, 'config', '--local', '--get-all', 'remote.origin.fetch').split('\n'),
    ['+refs/heads/*:refs/remotes/origin/*', '+refs/heads/main:refs/remotes/origin/main', '+refs/pull/*/head:refs/remotes/origin/pr/*'],
  );
  assert.strictEqual(git(workspace.path, 'config', '--get', 'remote.origin.tagOpt'), '--no-tags');
  git(path.join(base, 'origin.git'), 'branch', 'other', 'main');
  git(workspace.path, 'fetch', '-q', '--prune', 'origin');
  assert.doesNotThrow(() => git(workspace.path, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/pr/7'));
  assert.doesNotThrow(() => git(workspace.path, 'rev-parse', '--verify', '--quiet', 'refs/remotes/origin/other'));
});

test('a root with no origin leaves the workspace with no origin at all', (t) => {
  const root = makeProject(t);
  assert.strictEqual(git(root, 'remote'), '', 'precondition: the root has no origin');

  const workspace = api.createWorkspace(root, { name: 'feat' });
  const configured = remotes(workspace.path);

  assert.ok(!('origin' in configured), `workspace must have no origin, got ${JSON.stringify(configured)}`);
  assert.strictEqual(configured['workler-root'], root);

  // clone --local's origin/* copies of the root's branches go too, or `status` shows bogus ahead/behind.
  assert.strictEqual(git(workspace.path, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin'), '');

  const sync = runCli(root, 'sync');
  assert.strictEqual(sync.status, 0);
  assert.match(sync.stdout, /^\s+feat\s+skipped \(no origin remote\)$/m);
});

test('local branches track only the real origin snapshot: no fake upstream, and origin refs mirror the root', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  git(root, 'branch', 'remote-only');
  git(root, 'push', '-q', 'origin', 'remote-only');
  git(root, 'branch', '-D', 'remote-only');
  git(root, 'branch', 'local-only');
  git(root, 'remote', 'set-head', 'origin', '-a');
  fs.appendFileSync(path.join(root, 'README.md'), 'main moved locally\n');
  git(root, 'commit', '-aqm', 'ahead of origin');

  const expectedLocalTip = git(root, 'rev-parse', 'refs/heads/local-only');
  const workspace = api.createWorkspace(root, { name: 'local-ws', checkout: 'local-only' });

  assert.strictEqual(workspace.head, expectedLocalTip, 'the exact root-local branch tip must be checked out');
  assert.strictEqual(
    git(workspace.path, 'for-each-ref', '--format=%(upstream)', 'refs/heads/local-only'),
    '',
    'a root-local-only branch must not retain clone --local tracking config',
  );
  assert.strictEqual(
    git(workspace.path, 'for-each-ref', '--format=%(refname)', 'refs/remotes/origin/local-only'),
    '',
    'clone --local must not leave a synthetic origin/local-only ref behind',
  );
  const snapshotFormat = '--format=%(refname) %(objectname) %(symref)';
  assert.strictEqual(
    git(workspace.path, 'for-each-ref', snapshotFormat, 'refs/remotes/origin/'),
    git(root, 'for-each-ref', snapshotFormat, 'refs/remotes/origin/'),
    'workspace remote-tracking refs must exactly mirror the root origin snapshot',
  );

  const mainWs = api.createWorkspace(root, { name: 'main-ws', checkout: 'main' });
  assert.strictEqual(mainWs.head, git(root, 'rev-parse', 'refs/heads/main'));
  assert.strictEqual(git(mainWs.path, 'rev-list', '--left-right', '--count', 'HEAD...@{upstream}'), '1\t0');

  const status = runCli(root, 'status').stdout;
  assert.match(status, /^local-ws\s+local-only\s+no upstream\s+clean\s+preserved in source$/m);
  assert.match(status, /^main-ws\s+main\s+ahead 1\s+clean\s+preserved in source$/m);
});

test('--checkout HEAD and @ are detached revision shorthands even when origin/HEAD exists', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  git(root, 'remote', 'set-head', 'origin', '-a');
  const expected = git(root, 'rev-parse', 'HEAD');

  for (const [name, checkout] of [['head-ws', 'HEAD'], ['at-ws', '@']]) {
    const workspace = api.createWorkspace(root, { name, checkout });
    assert.strictEqual(workspace.detached, true, checkout);
    assert.strictEqual(workspace.branch, undefined, checkout);
    assert.strictEqual(workspace.head, expected, checkout);
  }
});
