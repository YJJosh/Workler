'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { api, git, identify, makeRepo, makeTempDir, ok, runCli } = require('./helpers');

// `main`, and `other` with a changed file and one more.
function makeOrigin(t) {
  const origin = makeRepo(t);
  git(origin, 'config', 'uploadpack.allowFilter', 'true');
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  fs.mkdirSync(path.join(origin, 'lib'));
  fs.writeFileSync(path.join(origin, 'lib', 'code.txt'), 'one\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'code');
  git(origin, 'checkout', '-qb', 'other');
  fs.writeFileSync(path.join(origin, 'lib', 'code.txt'), 'two\n');
  fs.writeFileSync(path.join(origin, 'more.txt'), 'more\n');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'more');
  git(origin, 'checkout', '-q', 'main');
  return origin;
}

function cloneOf(t, origin, ...options) {
  const root = path.join(fs.realpathSync.native(makeTempDir(t)), 'proj');
  git(origin, 'clone', '-q', ...options, pathToFileURL(origin).href, root);
  identify(root);
  return root;
}

function objectFiles(root) {
  return fs.readdirSync(path.join(root, '.git', 'objects'), { recursive: true }).map(String).sort();
}

function assertComplete(root, name, files) {
  const workspace = api.resolveWorkspacePath(root, name);
  assert.strictEqual(git(workspace, 'status', '--porcelain'), '');
  for (const file of files) assert.ok(fs.existsSync(path.join(workspace, file)), file);
}

function refusal(root, options) {
  try {
    api.createWorkspace(root, options);
  } catch (error) {
    assert.strictEqual(error.code, 'MISSING_OBJECTS', error.message);
    assert.ok(!fs.existsSync(path.join(root, '.workspaces', options.name)));
    return error;
  }
  return assert.fail('add went through');
}

for (const filter of ['blob:none', 'tree:0']) {
  test(`add refuses a partial clone (${filter}) that lacks files of the workspace, downloads nothing, and works after the command it names`, (t) => {
    const root = cloneOf(t, makeOrigin(t), `--filter=${filter}`);
    const before = objectFiles(root);
    const error = refusal(root, { name: 'x', base: 'origin/other' });
    assert.match(error.message, /is a partial clone and lacks \d Git objects? the workspace needs/);
    const dry = runCli(root, 'add', 'x', 'origin/other', '--dry-run');
    assert.notStrictEqual(dry.status, 0);
    assert.match(dry.stderr, /is a partial clone/);
    assert.deepStrictEqual(objectFiles(root), before);
    // What the current branch needs is there.
    ok(runCli(root, 'add', 'current'));
    assertComplete(root, 'current', ['lib/code.txt']);

    const command = /`git (fetch [^`]+)`/.exec(error.message)[1].split(' ');
    git(root, ...command);
    ok(runCli(root, 'add', 'x', 'origin/other'));
    assertComplete(root, 'x', ['lib/code.txt', 'more.txt']);
  });
}

test('add refuses a sparse partial clone whose current commit lacks files, whatever the workspace checks out', (t) => {
  const root = cloneOf(t, makeOrigin(t), '--filter=blob:none', '--sparse');
  assert.ok(!fs.existsSync(path.join(root, 'lib')));
  refusal(root, { name: 'current' });
  refusal(root, { name: 'x', base: 'origin/other' });
});

test('add from a sparse checkout with every object makes a complete workspace', (t) => {
  const root = cloneOf(t, makeOrigin(t), '--sparse');
  assert.ok(!fs.existsSync(path.join(root, 'lib')));
  ok(runCli(root, 'add', 'x', 'origin/other'));
  assertComplete(root, 'x', ['lib/code.txt', 'more.txt']);
});

test('add from a shallow clone refuses a commit no local branch holds, and works once one does', (t) => {
  const root = cloneOf(t, makeOrigin(t), '--depth', '1', '--no-single-branch');
  assert.match(refusal(root, { name: 'x', base: 'origin/other' }).message, /is a shallow clone, and no local branch or tag/);
  ok(runCli(root, 'add', 'current'));
  assertComplete(root, 'current', ['lib/code.txt']);
  assert.strictEqual(git(api.resolveWorkspacePath(root, 'current'), 'for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin/other'), '');
  // Behind its upstream, which the clone does not get either.
  git(root, 'branch', '-q', '--no-track', 'behind', 'main');
  git(root, 'config', 'branch.behind.remote', 'origin');
  git(root, 'config', 'branch.behind.merge', 'refs/heads/other');
  ok(runCli(root, 'add', 'behind-its-upstream', '--checkout', 'behind'));
  assertComplete(root, 'behind-its-upstream', ['lib/code.txt']);
  ok(runCli(root, 'fetch'));
  assert.notStrictEqual(git(api.resolveWorkspacePath(root, 'current'), 'rev-parse', 'origin/other'), '');
  git(root, 'branch', '--no-track', 'local', 'origin/other');
  ok(runCli(root, 'add', 'x', 'origin/other'));
  assertComplete(root, 'x', ['lib/code.txt', 'more.txt']);
});

test('add refuses a damaged repository that lacks a file of the workspace', (t) => {
  const root = makeOrigin(t);
  const blob = git(root, 'rev-parse', 'other:more.txt');
  fs.rmSync(path.join(root, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
  assert.match(refusal(root, { name: 'x', base: 'other' }).message, /lacks 1 Git object the workspace needs/);
});
