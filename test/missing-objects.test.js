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
  // The recursive option of readdirSync needs Node 18.17.
  const objects = path.join(root, '.git', 'objects');
  return fs.readdirSync(objects).flatMap((dir) => fs.readdirSync(path.join(objects, dir)).map((file) => `${dir}/${file}`)).sort();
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
  git(root, 'update-ref', 'refs/remotes/origin/behind', 'origin/other');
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

test('add downloads nothing for a commit a partial clone does not have', (t) => {
  const origin = makeOrigin(t);
  const root = cloneOf(t, origin, '--filter=blob:none', '--single-branch');
  const before = objectFiles(root);
  const dry = runCli(root, 'add', 'x', git(origin, 'rev-parse', 'other'), '--dry-run');
  assert.match(dry.stderr, /is not a branch, tag, or commit in the main project/);
  assert.deepStrictEqual(objectFiles(root), before);
});

test('add checks the commit itself, not what a replace ref or a file name puts in its place', (t) => {
  const root = cloneOf(t, makeOrigin(t), '--filter=blob:none');
  fs.writeFileSync(path.join(root, git(root, 'rev-parse', 'HEAD')), 'untracked\n');
  git(root, 'replace', 'origin/other', 'HEAD');
  refusal(root, { name: 'x', base: 'origin/other' });
  git(root, 'replace', '-d', git(root, 'rev-parse', 'origin/other'));
  git(root, '--no-replace-objects', 'replace', 'HEAD', 'origin/other');
  ok(runCli(root, 'add', 'current'));
  assertComplete(root, 'current', ['lib/code.txt']);
});

test('add from a shallow clone works when the workspace itself has the complete history', (t) => {
  const origin = makeOrigin(t);
  git(origin, 'checkout', '-q', '--orphan', 'single');
  git(origin, 'commit', '-qm', 'single');
  const root = cloneOf(t, origin, '--depth', '2', '--no-single-branch');
  ok(runCli(root, 'add', 'x'));
  assertComplete(root, 'x', ['lib/code.txt']);
});

test('add refuses a shallow partial clone that lacks older files, and works after the command it names', (t) => {
  const origin = makeOrigin(t);
  git(origin, 'checkout', '-q', 'other');
  const root = cloneOf(t, origin, '--depth', '2', '--filter=blob:none');
  const error = refusal(root, { name: 'x' });
  git(root, .../`git (fetch [^`]+)`/.exec(error.message)[1].split(' '));
  ok(runCli(root, 'add', 'x'));
  assertComplete(root, 'x', ['lib/code.txt', 'more.txt']);
});

test('add checks a shallow partial clone also on a branch without commits', (t) => {
  const origin = makeOrigin(t);
  git(origin, 'checkout', '-q', 'other');
  const root = cloneOf(t, origin, '--depth', '2', '--filter=blob:none');
  git(root, 'checkout', '-q', '--orphan', 'new');
  refusal(root, { name: 'x' });
});

test('the message of add names the remote of the partial clone, whatever other config says', (t) => {
  const root = cloneOf(t, makeOrigin(t), '--filter=blob:none', '--origin', 'upstream');
  git(root, 'config', 'remote.other.promisor', 'no boolean');
  git(root, 'config', 'remote.off.promisor', 'true');
  git(root, 'config', '--add', 'remote.off.promisor', 'false');
  assert.match(refusal(root, { name: 'x', base: 'upstream/other' }).message, /is a partial clone[\s\S]*--no-filter upstream`/);
});
