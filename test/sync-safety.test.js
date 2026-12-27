'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, identify, makeProject, makeTempDir, ok, runCli } = require('./helpers');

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

test('sync skips a branch tracking another remote or a gone upstream, and status reports gone and unborn branches', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  const fork = api.createWorkspace(root, { name: 'fork' }).path;
  const upstream = path.join(makeTempDir(t), 'upstream.git');
  git(path.dirname(upstream), 'init', '-q', '--bare', '-b', 'main', upstream);
  git(fork, 'remote', 'add', 'upstream', upstream);
  git(fork, 'push', '-q', 'upstream', 'HEAD:refs/heads/main');
  git(fork, 'fetch', '-q', 'upstream');
  git(fork, 'branch', '-q', '--set-upstream-to', 'upstream/main');
  const gone = api.createWorkspace(root, { name: 'gone' }).path;
  git(gone, 'push', '-q', 'origin', 'HEAD:refs/heads/gone');
  git(gone, 'fetch', '-q', 'origin');
  git(gone, 'branch', '-q', '--set-upstream-to', 'origin/gone');
  git(gone, 'push', '-q', 'origin', '--delete', 'gone');
  git(gone, 'fetch', '-q', '--prune', 'origin');

  assert.match(runCli(root, 'status').stdout, /gone\s+gone\s+gone\s/);
  const sync = ok(runCli(root, 'sync'));
  assert.match(sync.stdout, /fork\s+skipped \(fork tracks remote upstream; workler sync only fetches origin\)/);
  assert.match(sync.stdout, /gone\s+skipped \(upstream of gone is gone\)/);

  const empty = path.join(makeTempDir(t), 'empty');
  fs.mkdirSync(empty);
  git(empty, 'init', '-q', '-b', 'trunk');
  assert.match(runCli(empty, 'status').stdout, /trunk \(no commits\)/);
});

test('branch-sync creates a branch whose name starts with a dash without running an option, and copies no tags', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'dash' });
  git(root, 'update-ref', 'refs/heads/-m', 'HEAD');
  git(root, 'tag', 'root-only');
  git(workspace.path, 'tag', 'workspace-only');

  ok(runCli(root, 'branch-sync'));
  assert.strictEqual(git(workspace.path, 'symbolic-ref', '--short', 'HEAD'), 'dash');
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/-m'), git(root, 'rev-parse', 'HEAD'));
  assert.strictEqual(git(root, 'tag', '--list', 'workspace-only'), '');
  assert.strictEqual(git(workspace.path, 'tag', '--list', 'root-only'), '');
});

test('branch-sync never moves or creates a branch a linked worktree has checked out, or one hidden by a same-named tag', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'wt' });
  identify(workspace.path);
  const linked = path.join(makeTempDir(t), 'linked');
  git(workspace.path, 'worktree', 'add', '-q', linked, 'main');
  const draft = path.join(makeTempDir(t), 'draft');
  git(workspace.path, 'worktree', 'add', '-q', '--detach', draft);
  git(draft, 'checkout', '-q', '--orphan', 'draft');
  git(workspace.path, 'tag', 'wt');
  fs.writeFileSync(path.join(root, 'new.txt'), 'new\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'new');
  git(root, 'branch', '-q', 'wt');
  git(root, 'branch', '-q', 'draft');

  const before = git(workspace.path, 'rev-parse', 'refs/heads/main');
  const result = ok(runCli(root, 'branch-sync'));
  assert.match(result.stdout, /main\s+skipped \(checked out\)/);
  assert.match(result.stdout, /wt\s+skipped \(checked out\)/);
  assert.match(result.stdout, /draft\s+skipped \(checked out\)/);
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/main'), before);
  assert.strictEqual(git(workspace.path, 'rev-parse', 'refs/heads/wt'), before);
  assert.throws(() => git(workspace.path, 'rev-parse', '--verify', '--quiet', 'refs/heads/draft'));
  assert.strictEqual(git(workspace.path, 'status', '--porcelain'), '');
  assert.strictEqual(git(linked, 'status', '--porcelain'), '');
});

test('branch-sync never moves a branch that is being rebased, and never writes to a repository it did not clone', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'rb' });
  identify(workspace.path);
  git(workspace.path, 'checkout', '-q', '-b', 'topic');
  git(workspace.path, 'commit', '-q', '--allow-empty', '-m', 'one');
  git(workspace.path, 'branch', 'stack');
  git(workspace.path, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(workspace.path, 'push', '-q', 'workler-root', 'topic', 'stack');
  const before = { topic: git(workspace.path, 'rev-parse', 'topic'), stack: git(workspace.path, 'rev-parse', 'stack') };
  // The exec fails, so the rebase stops with HEAD detached; topic and stack (an --update-refs branch) are still its own.
  assert.throws(() => git(workspace.path, 'rebase', '-q', '--update-refs', '-x', 'false', 'HEAD~2'));
  assert.ok(fs.existsSync(path.join(workspace.path, '.git', 'rebase-merge', 'update-refs')));
  for (const branch of ['topic', 'stack']) {
    git(root, 'branch', '-f', branch, git(root, 'commit-tree', `${branch}^{tree}`, '-p', branch, '-m', 'more'));
  }

  const unrelated = path.join(root, '.workspaces', 'unrelated');
  fs.mkdirSync(unrelated);
  git(unrelated, 'init', '-q');
  identify(unrelated);
  git(unrelated, 'commit', '-q', '--allow-empty', '-m', 'own');

  const result = ok(runCli(root, 'branch-sync'));
  for (const branch of ['topic', 'stack']) {
    assert.match(result.stdout, new RegExp(`${branch}\\s+skipped \\(checked out\\)`));
    assert.strictEqual(git(workspace.path, 'rev-parse', branch), before[branch]);
  }
  assert.match(result.stdout, /workspace unrelated\n\s+skipped \(broken: not a Workler clone/);
  assert.strictEqual(git(unrelated, 'remote'), '');
  assert.strictEqual(git(root, 'for-each-ref', 'refs/workler/unrelated/'), '');
});

test('sync keeps fast-forwarding after it moved a submodule pointer, and a staged pointer change still blocks it', (t) => {
  const sub = makeTempDir(t);
  git(sub, 'init', '-q', '-b', 'main');
  identify(sub);
  git(sub, 'commit', '-q', '--allow-empty', '-m', 'one');
  const first = git(sub, 'rev-parse', 'HEAD');
  git(sub, 'commit', '-q', '--allow-empty', '-m', 'two');
  const second = git(sub, 'rev-parse', 'HEAD');

  const root = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub');
  git(root, 'commit', '-qm', 'add sub');
  const remote = addOrigin(t, root);

  const other = path.join(makeTempDir(t), 'other');
  git(path.dirname(other), 'clone', '-q', remote, other);
  identify(other);
  git(other, 'update-index', '--cacheinfo', `160000,${first},sub`);
  git(other, 'commit', '-qm', 'move sub back');
  git(other, 'push', '-q');
  assert.match(ok(runCli(root, 'sync')).stdout, /main\s+fast-forwarded main \(1 commit\)/);
  assert.strictEqual(git(path.join(root, 'sub'), 'rev-parse', 'HEAD'), second, 'the submodule checkout is left alone');

  pushFromElsewhere(t, remote, 'later.txt', 'later\n');
  assert.match(ok(runCli(root, 'sync')).stdout, /main\s+fast-forwarded main \(1 commit\)/);

  git(root, 'add', 'sub');
  pushFromElsewhere(t, remote, 'last.txt', 'last\n');
  assert.match(ok(runCli(root, 'sync')).stdout, /main\s+skipped \(uncommitted changes\)/);
});

test('fetch, sync and branch-sync never print a folder name with control characters raw', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'renamed' });
  fs.renameSync(workspace.path, path.join(root, '.workspaces', 'esc\x1b[31mred'));
  for (const command of ['fetch', 'sync', 'branch-sync']) {
    const result = runCli(root, command);
    assert.strictEqual(result.status, command === 'branch-sync' ? 1 : 0, command);
    assert.ok(!result.stdout.includes('\x1b'), command);
    assert.match(result.stdout, /"esc\\x1b\[31mred"/, command);
  }
  assert.match(runCli(root, 'branch-sync').stdout, /failed: .*esc\\u001b\[31mred/);

  // A line break in the name cannot forge another output line.
  fs.renameSync(path.join(root, '.workspaces', 'esc\x1b[31mred'), path.join(root, '.workspaces', 'x\n  forged  fast-forwarded'));
  assert.doesNotMatch(runCli(root, 'branch-sync').stdout, /^ {2}forged/m);
});

for (const setting of ['fetch.pruneTags', 'remote.workler-root.pruneTags', 'remote.workler-root.fetch']) {
  test(`branch-sync leaves the tags on both sides alone with ${setting} set`, (t) => {
    const root = makeProject(t);
    const workspace = api.createWorkspace(root, { name: 'tags' }).path;
    git(root, 'tag', 'root-only');
    git(workspace, 'tag', 'workspace-only');
    for (const repo of [root, workspace]) {
      git(repo, 'config', '--add', setting, setting.endsWith('.fetch') ? '+refs/tags/*:refs/tags/*' : 'true');
    }
    ok(runCli(root, 'branch-sync'));
    assert.strictEqual(git(root, 'tag', '--list'), 'root-only');
    assert.strictEqual(git(workspace, 'tag', '--list'), 'workspace-only');
    assert.strictEqual(git(workspace, 'rev-parse', 'refs/remotes/workler-root/main'), git(root, 'rev-parse', 'main'));
  });
}

test('branch-sync prunes a symbolic mirror without deleting the branch it names', (t) => {
  const root = makeProject(t);
  git(root, 'branch', 'keep');
  git(root, 'symbolic-ref', 'refs/workler/removed/alias', 'refs/heads/keep');
  ok(runCli(root, 'branch-sync'));
  assert.strictEqual(git(root, 'rev-parse', 'refs/heads/keep'), git(root, 'rev-parse', 'HEAD'));
  assert.strictEqual(git(root, 'for-each-ref', 'refs/workler/removed'), '');
});

test('sync fast-forwards a branch whose merge options ask for a squash', (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  const workspace = api.createWorkspace(root, { name: 'squash', checkout: 'main' }).path;
  git(workspace, 'config', 'branch.main.mergeOptions', '--squash');
  pushFromElsewhere(t, remote, 'new.txt', 'new\n');
  ok(runCli(root, 'sync'));
  assert.strictEqual(git(workspace, 'rev-parse', 'HEAD'), git(workspace, 'rev-parse', 'origin/main'));
  assert.strictEqual(git(workspace, 'status', '--porcelain'), '');
});

test('sync fast-forwards a branch whose merge options name another strategy', (t) => {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  const workspace = api.createWorkspace(root, { name: 'ours', checkout: 'main' }).path;
  git(workspace, 'config', 'branch.main.mergeOptions', '-s ours');
  pushFromElsewhere(t, remote, 'new.txt', 'new\n');
  ok(runCli(root, 'sync'));
  assert.strictEqual(git(workspace, 'rev-parse', 'HEAD'), git(workspace, 'rev-parse', 'origin/main'));
});

test('branch-sync leaves symbolic branches and the tags of submodules alone', (t) => {
  const root = makeProject(t);
  const inner = makeProject(t);
  git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'lib');
  git(root, 'commit', '-qm', 'submodule');
  git(root, 'branch', 'alias');
  git(root, 'branch', 'release');
  const workspace = api.createWorkspace(root, { name: 'symbolic', checkout: 'main' }).path;
  git(workspace, '-c', 'protocol.file.allow=always', 'submodule', 'update', '-q', '--init');
  const lib = path.join(workspace, 'lib');
  git(lib, 'tag', 'local-only');
  git(lib, 'config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*');
  git(workspace, 'config', 'fetch.recurseSubmodules', 'true');
  git(workspace, 'config', 'protocol.file.allow', 'always');
  git(workspace, 'tag', 'v1');
  git(workspace, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main');
  git(workspace, 'symbolic-ref', 'refs/heads/release', 'refs/tags/v1');
  const before = git(workspace, 'rev-parse', 'HEAD');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'newer');
  git(root, 'branch', '-f', 'alias');
  git(root, 'branch', '-f', 'release');

  const { stdout } = ok(runCli(root, 'branch-sync'));
  assert.match(stdout, /alias\s+skipped \(symbolic ref\)/);
  assert.strictEqual(git(workspace, 'rev-parse', 'HEAD'), before);
  assert.strictEqual(git(workspace, 'rev-parse', 'v1'), before);
  assert.strictEqual(git(lib, 'tag', '--list'), 'local-only');
});
