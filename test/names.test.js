'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeTempDir, runCli } = require('./helpers');

function worktreeEntries(root) {
  const dir = path.join(root, '.workspaces');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

// Invalid as a git branch, a directory, or both. Without --branch the workspace name
// is also the branch name, so `add <name>` must reject all of them.
const INVALID_NAMES = [
  ['a..b', 'consecutive dots are not allowed in a ref'],
  ['foo.lock', 'a ref cannot end in .lock'],
  ['has space', 'a ref cannot contain a space'],
  ['tilde~1', 'a ref cannot contain ~'],
  ['star*', 'a ref cannot contain * (and Windows cannot name a file that)'],
  ['caret^', 'a ref cannot contain ^'],
  ['.leading-dot', 'a ref component cannot start with a dot'],
  ['back\\slash', 'path separator'],
  ['nested/name', 'path separator'],
  ['HEAD', 'a valid refname, but not a branch'],
  ['@', 'a valid refname, but not a branch'],
  ['at@{brace', 'a ref cannot contain @{'],
  ['-dash', 'would be read as a git option'],
  ['main', 'reserved for the main project'],
  ['..', 'directory traversal'],
  ['', 'empty'],
  ['con', 'reserved device name on Windows'],
  ['NUL.txt', 'reserved device name on Windows, extension and all'],
  ['com1', 'reserved device name on Windows'],
  ['pipe|name', 'Windows forbids | in a path component'],
  ['angle<name', 'Windows forbids < in a path component'],
  ['quote"name', 'Windows forbids " in a path component'],
  ['colon:name', 'Windows forbids : (and git rejects it in a ref)'],
  ['trailing.', 'Windows strips a trailing dot'],
];

test('add rejects every invalid workspace name and leaves no clone', (t) => {
  const root = makeProject(t);
  for (const [name, why] of INVALID_NAMES) {
    const label = `${JSON.stringify(name)} (${why})`;
    assert.throws(
      () => api.createWorkspace(root, { name }),
      (error) => {
        assert.strictEqual(error.name, 'WorklerError', label);
        assert.strictEqual(error.code, 'INVALID_NAME', `${label}: expected INVALID_NAME, got ${error.code}: ${error.message}`);
        return true;
      },
      `${label} was accepted`,
    );
    assert.deepStrictEqual(worktreeEntries(root), [], `${label}: no clone may be left behind`);
  }
});

// With --branch the workspace name only has to be a directory name; the branch is checked on its own.
const INVALID_BRANCHES = ['a..b', 'foo.lock', 'has space', 'tilde~1', 'HEAD', '@', '-dash', 'at@{brace', ''];

test('add --branch rejects every invalid branch name and leaves no clone', (t) => {
  const root = makeProject(t);
  for (const branch of INVALID_BRANCHES) {
    const label = JSON.stringify(branch);
    assert.throws(
      () => api.createWorkspace(root, { name: 'ws', branch }),
      (error) => {
        assert.strictEqual(error.code, 'INVALID_NAME', `${label}: expected INVALID_NAME, got ${error.code}: ${error.message}`);
        assert.match(error.message, /--branch/, label);
        return true;
      },
      `${label} was accepted`,
    );
    assert.deepStrictEqual(worktreeEntries(root), [], label);
  }
});

test('a base ref that cannot be resolved fails before cloning', (t) => {
  const root = makeProject(t);

  assert.throws(
    () => api.createWorkspace(root, { name: 'ws', base: 'no-such-ref' }),
    (error) => error.code === 'BAD_REF',
  );
  assert.deepStrictEqual(worktreeEntries(root), []);

  // A ref that looks like an option must never reach the git command line.
  assert.throws(
    () => api.createWorkspace(root, { name: 'ws', base: '--upload-pack=touch /tmp/pwned' }),
    (error) => error.code === 'BAD_REF',
  );
  assert.deepStrictEqual(worktreeEntries(root), []);
});

test('planWorkspaceCreation (add --dry-run) rejects the same names', (t) => {
  const root = makeProject(t);

  assert.throws(() => api.planWorkspaceCreation(root, { name: 'foo.lock' }), (error) => error.code === 'INVALID_NAME');
  assert.deepStrictEqual(worktreeEntries(root), []);
});

test('a name that is only a valid DIRECTORY is still allowed with --branch', (t) => {
  const root = makeProject(t);

  const workspace = api.createWorkspace(root, { name: 'ws', branch: 'feature/nested/name' });
  assert.strictEqual(workspace.branch, 'feature/nested/name');
  assert.deepStrictEqual(worktreeEntries(root), ['ws']);
});

test('the CLI reports an invalid name on stderr with exit code 1 and no clone', (t) => {
  const root = makeProject(t);

  const result = runCli(root, 'add', 'foo.lock');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /^workler: workspace name cannot be used in git refs \(.*trailing "\.lock"\): foo\.lock/m);
  assert.deepStrictEqual(worktreeEntries(root), []);

  const reserved = runCli(root, 'add', 'con');
  assert.strictEqual(reserved.status, 1);
  assert.match(reserved.stderr, /reserved device name on Windows/);
  assert.deepStrictEqual(worktreeEntries(root), []);
});

test('remove still accepts the name of a workspace that predates these rules', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t);

  // Windows cannot create a directory named `con`, hence the skip.
  const legacy = path.join(root, '.workspaces', 'con');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  git(root, 'clone', '-q', '--local', root, legacy);
  git(legacy, 'config', 'workler.root', root);
  git(legacy, 'config', 'workler.name', 'con');

  assert.throws(() => api.createWorkspace(root, { name: 'con' }), (error) => error.code === 'INVALID_NAME');

  const removed = api.removeWorkspace(root, 'con', { force: true });
  assert.strictEqual(removed.name, 'con');
  assert.deepStrictEqual(worktreeEntries(root), []);
});

for (const name of ['feat/web', 'feat\\web']) {
  test(`remove rejects ${JSON.stringify(name)} with advice for remove, not add`, (t) => {
    const root = makeProject(t);
    api.createWorkspace(root, { name: 'feat' });

    assert.throws(
      () => api.removeWorkspace(root, name),
      (error) => {
        assert.strictEqual(error.code, 'INVALID_NAME', `expected INVALID_NAME, got ${error.code}: ${error.message}`);
        assert.match(error.message, /workler list/);
        assert.match(error.message, /nested workspace from inside its parent/);
        assert.match(error.message, /project-group workspace only as a whole/);
        assert.doesNotMatch(error.message, /--branch/);
        return true;
      },
    );
    assert.deepStrictEqual(worktreeEntries(root), ['feat'], 'nothing may be removed');
  });
}

test('names that differ only in case or Unicode form, and MAIN, are refused', (t) => {
  const root = makeProject(t);
  api.createWorkspace(root, { name: 'Feat' });
  const target = path.join(makeTempDir(t), 'feat');
  assert.throws(() => api.createWorkspace(root, { name: 'feat', target }), (error) => error.code === 'WORKSPACE_EXISTS' && /differs only in case/.test(error.message));
  assert.throws(() => api.createWorkspace(root, { name: 'MAIN', branch: 'other' }), (error) => error.code === 'INVALID_NAME' && /reserved/.test(error.message));

  const decomposed = 'café';
  api.createWorkspace(root, { name: decomposed, branch: 'cafe-branch' });
  assert.throws(() => api.createWorkspace(root, { name: 'café', branch: 'other-cafe' }), (error) => error.code === 'WORKSPACE_EXISTS');
  assert.strictEqual(api.resolveWorkspacePath(root, 'café'), path.join(root, '.workspaces', decomposed));
  assert.strictEqual(api.removeWorkspace(root, 'café').name, 'café');
});

test('a branch plus a revision suffix is checked out as a commit, not taken as a branch name', (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, 'second.txt'), 'second\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'second');
  for (const [name, ref] of [['tilde', 'main~1'], ['caret', 'main^'], ['peeled', 'main^0']]) {
    const workspace = api.createWorkspace(root, { name, checkout: ref });
    assert.strictEqual(workspace.detached, true, ref);
    assert.strictEqual(git(workspace.path, 'rev-parse', 'HEAD'), git(root, 'rev-parse', ref));
  }
});

test('a new branch that would clash with the branch the clone starts on fails before cloning', (t) => {
  const root = makeProject(t);
  assert.throws(() => api.createWorkspace(root, { name: 'topic', branch: 'main/topic' }), (error) => error.code === 'BRANCH_EXISTS');
  assert.deepStrictEqual(worktreeEntries(root), []);
});

test('init inside a workspace keeps the parent and name its add recorded', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'kept' });
  api.initProject(workspace.path);
  assert.strictEqual(git(workspace.path, 'config', 'workler.name'), 'kept');
  assert.strictEqual(api.resolveWorkspacePath(root, 'kept'), workspace.path);
});

test('a tag named like the current branch does not hide a branch path clash', (t) => {
  const root = makeProject(t);
  git(root, 'tag', 'main');
  assert.throws(() => api.createWorkspace(root, { name: 'topic', branch: 'main/topic' }), (error) => error.code === 'BRANCH_EXISTS');
});
