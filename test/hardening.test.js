'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeTempDir, ok, recordedPaths, runCli, withEnv } = require('./helpers');
const { hold } = require('./group-helpers');

// node itself as a portable setup command; quoted for paths with spaces.
const NODE = `"${process.execPath}"`;

const isClean = (root, name) => api.listWorkspaces(root).find((entry) => entry.name === name).clean;
const refusesRemove = (root, name) => assert.throws(() => api.removeWorkspace(root, name), { code: 'WORKSPACE_DIRTY' });
const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');

function ignore(root, patterns) {
  fs.writeFileSync(path.join(root, '.gitignore'), patterns);
  git(root, 'add', '.gitignore');
  git(root, 'commit', '-qm', 'ignore local files');
}

// A directory symlink (a junction on Windows); false if the Windows host forbids it.
function tryLinkDir(target, at) {
  try {
    fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return false;
  }
}

function linkDir(t, target, at) {
  if (tryLinkDir(target, at)) return true;
  t.skip('creating a junction is unavailable on this Windows host');
  return false;
}

function setupOutputs(repo) {
  try {
    return recordedPaths(git(repo, 'config', '--get-all', 'workler.setupOutput').split(/\r?\n/));
  } catch (_) {
    return [];
  }
}

test('invalid rule paths are config errors with file, line and column, before cloning and under --force', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'safe' });
  const rules = [
    ['link .', /managing the project\/workspace root/],
    ['copy ././.git/config', /managing \.git/],
    ['copy ./.workspaces/other'],
    ['copy C:\\outside\\secret'],
    ['copy .git./config'],
    ['copy ".git /config"'],
    ['copy GIT~1/config'],
    ['copy C:outside.txt'],
    ['copy notes.txt:stream'],
    ['copy .workspaces./x'],
    ['setup --if-missing "vendor " echo hi', /\.workler:1:20: /],
    ['link cache\ncopy cache/item', /\.workler:2:6: rule path overlaps an earlier rule/],
    ['seed "node modules"\ncopy node modules/inner', /rule path overlaps an earlier rule/],
    ['seed', /missing path after "seed"/],
    ['seed ../outside', /paths with "\.\." are not allowed/],
  ];
  for (const [rule, message = /./] of rules) {
    fs.writeFileSync(path.join(root, '.workler'), `${rule}\n`);
    const result = runCli(root, 'apply', 'safe', '--force');
    assert.strictEqual(result.status, 1, rule);
    assert.match(result.stderr, /^workler: \.workler:\d+:\d+: /, rule);
    assert.match(result.stderr, message, rule);
    assert.ok(fs.statSync(path.join(workspace.path, '.git')).isDirectory(), `clone must survive ${JSON.stringify(rule)}`);
  }

  fs.writeFileSync(path.join(root, '.workler'), 'seed "node modules"\ncopy node modules/inner\n');
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', setup: false }),
    (error) => error.code === 'CONFIG_INVALID' && error.details.line === 2 && error.details.column === 6 && /\.workler:2:6/.test(error.message),
  );
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'x')));
});

test('a workler.root that is an alias of main or names another project cannot make bare apply treat main as a child', (t) => {
  const root = makeProject(t, { workler: 'link local-data\n' });
  const unrelated = makeProject(t, { workler: 'link local-data\n' });
  fs.mkdirSync(path.join(unrelated, 'local-data'));
  fs.mkdirSync(path.join(root, 'local-data'));
  fs.writeFileSync(path.join(root, 'local-data', 'marker.txt'), 'keep\n');
  const alias = path.join(makeTempDir(t), 'root-alias');
  fs.symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');

  for (const configured of [alias, unrelated]) {
    git(root, 'config', '--local', 'workler.root', configured);
    const result = runCli(root, 'apply', '--force');
    assert.strictEqual(result.status, 1, configured);
    assert.match(result.stderr, /apply needs a workspace name/);
    assert.ok(fs.lstatSync(path.join(root, 'local-data')).isDirectory(), configured);
    assert.strictEqual(read(root, 'local-data', 'marker.txt'), 'keep\n');
  }
});

test('rule paths use portable separators and a component starting with two dots is not traversal', (t) => {
  const root = makeProject(t, { workler: 'copy ..local\\settings.txt\n' });
  fs.mkdirSync(path.join(root, '..local'));
  fs.writeFileSync(path.join(root, '..local', 'settings.txt'), 'inside\n');

  const workspace = api.createWorkspace(root, { name: 'portable' });
  assert.strictEqual(read(workspace.path, '..local', 'settings.txt'), 'inside\n');
  assert.strictEqual(workspace.rules.results[0].targetPath, '..local/settings.txt');
});

test('the .workspaces containment directory cannot be a symlink or junction', (t) => {
  const root = makeProject(t);
  const outside = makeTempDir(t, 'workler-workspaces-outside-');
  fs.rmSync(path.join(root, '.workspaces'), { recursive: true });
  if (!linkDir(t, outside, path.join(root, '.workspaces'))) return;

  const escapes = (error) => error.code === 'SETUP_FAILED' && /symlinked \.workspaces directory/.test(error.message);
  assert.throws(() => api.createWorkspace(root, { name: 'must-not-escape' }), escapes);
  assert.throws(() => api.listWorkspaces(root), escapes);
  assert.deepStrictEqual(fs.readdirSync(outside), [], 'no lock or clone may be created outside the project');
});

test('rules never traverse a symlinked destination parent, even with --force', (t) => {
  const root = makeProject(t, { workler: 'copy escape/victim.txt\n' });
  const workspace = api.createWorkspace(root, { name: 'safe' });
  const outside = makeTempDir(t, 'workler-outside-');
  fs.mkdirSync(path.join(root, 'escape'));
  fs.writeFileSync(path.join(root, 'escape', 'victim.txt'), 'replacement\n');
  fs.writeFileSync(path.join(outside, 'victim.txt'), 'outside must survive\n');
  if (!linkDir(t, outside, path.join(workspace.path, 'escape'))) return;

  const result = runCli(root, 'apply', 'safe', '--force');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /destination parent traverses a symlink/);
  assert.strictEqual(read(outside, 'victim.txt'), 'outside must survive\n');
});

test('rules reject a symlinked source parent before cloning, even with --force', (t) => {
  const root = makeProject(t, { workler: 'copy escape/secret.txt\n' });
  const outside = makeTempDir(t, 'workler-source-outside-');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'must not be copied\n');
  if (!linkDir(t, outside, path.join(root, 'escape'))) return;

  assert.throws(
    () => api.createWorkspace(root, { name: 'must-not-clone', force: true }),
    (error) => error.code === 'RULE_CONFLICT' && /source parent traverses a symlink/.test(error.message),
  );
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'must-not-clone')));
});

test('a link as the final path component is a supported rule source and destination', (t) => {
  const root = makeProject(t, { workler: 'link linked-cache\n' });
  const actual = path.join(root, 'actual-cache');
  fs.mkdirSync(actual);
  fs.writeFileSync(path.join(actual, 'marker.txt'), 'shared\n');
  if (!linkDir(t, actual, path.join(root, 'linked-cache'))) return;

  const workspace = api.createWorkspace(root, { name: 'direct-link' });
  assert.strictEqual(fs.realpathSync(path.join(workspace.path, 'linked-cache')), fs.realpathSync(actual));
  assert.match(ok(runCli(root, 'apply', 'direct-link')).stdout, /already linked/);
});

test('a failure staging a forced copy keeps the destination and cleans up its temporary entries', (t) => {
  const root = makeProject(t, { workler: 'copy data.txt\n' });
  fs.writeFileSync(path.join(root, 'data.txt'), 'committed\n');
  git(root, 'add', 'data.txt');
  git(root, 'commit', '-qm', 'add data');
  fs.writeFileSync(path.join(root, 'data.txt'), 'new local value\n');

  // The plain-copy path (not a clone) runs in-process on every platform, so a failing fs call reaches it.
  withEnv(t, { WORKLER_TEST_NO_CLONE: '1' });
  const { cpSync, copyFileSync } = fs;
  fs.cpSync = fs.copyFileSync = () => {
    throw new Error('simulated copy failure');
  };
  try {
    assert.throws(
      () => api.createWorkspace(root, { name: 'copy-fails', force: true }),
      (error) => error.code === 'SETUP_FAILED' && /simulated copy failure/.test(error.message),
    );
  } finally {
    Object.assign(fs, { cpSync, copyFileSync });
  }

  const target = path.join(root, '.workspaces', 'copy-fails');
  assert.strictEqual(read(target, 'data.txt').replace(/\r\n/g, '\n'), 'committed\n');
  assert.deepStrictEqual(fs.readdirSync(target).filter((name) => name.startsWith('.workler-')), []);
});

test('remove does not count what the rules produce, but ignored files, files beside outputs and nested workspaces count', (t) => {
  const stamp = `${NODE} -e "require('fs').mkdirSync('out', { recursive: true }); require('fs').writeFileSync('out/stamp.txt', 'x')"`;
  const root = makeProject(t, { workler: `copy .env\nlink node_modules\nsetup --if-missing out/stamp.txt ${stamp}\n` });
  ignore(root, '.env\nnode_modules\nlocal.db\n');
  const workspace = api.createWorkspace(root, { name: 'feat' });
  for (const output of ['.env', 'node_modules', path.join('out', 'stamp.txt')]) {
    assert.ok(fs.existsSync(path.join(workspace.path, output)), output);
  }
  assert.strictEqual(isClean(root, 'feat'), true);

  fs.appendFileSync(path.join(workspace.path, '.env'), 'MORE=1\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'an edited copy is data');
  fs.writeFileSync(path.join(workspace.path, '.env'), 'SECRET=1\n');

  fs.writeFileSync(path.join(workspace.path, 'local.db'), 'rows\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'the listing must agree with remove');
  refusesRemove(root, 'feat');
  assert.strictEqual(read(workspace.path, 'local.db'), 'rows\n');
  fs.rmSync(path.join(workspace.path, 'local.db'));

  // Git reports out/ as one untracked entry; a file beside the rule output in it still counts.
  fs.writeFileSync(path.join(workspace.path, 'out', 'notes.txt'), 'wip\n');
  refusesRemove(root, 'feat');
  fs.rmSync(path.join(workspace.path, 'out', 'notes.txt'));

  // The empty .workspaces/ a removed nested workspace leaves does not count.
  api.createWorkspace(workspace.path, { name: 'inner', setup: false });
  assert.strictEqual(isClean(root, 'feat'), false);
  refusesRemove(root, 'feat');
  api.removeWorkspace(workspace.path, 'inner');
  assert.ok(fs.existsSync(path.join(workspace.path, '.workspaces')));

  assert.strictEqual(isClean(root, 'feat'), true);
  ok(runCli(root, 'remove', 'feat'));
  assert.ok(!fs.existsSync(workspace.path));
  assert.strictEqual(read(root, '.env'), 'SECRET=1\n');
  assert.ok(fs.existsSync(path.join(root, 'node_modules', 'marker.txt')));

  const data = api.createWorkspace(root, { name: 'data', setup: false });
  fs.writeFileSync(path.join(data.path, 'local.db'), 'rows\n');
  assert.strictEqual(runCli(root, 'remove', 'data').status, 1);
  ok(runCli(root, 'remove', 'data', '--force'));
  assert.ok(!fs.existsSync(data.path));
});

test('a rule destination is data while its source is missing or behind a linked parent, until a forced apply', (t) => {
  const root = makeProject(t, { workler: 'copy secrets/.env\n' });
  const workspace = api.createWorkspace(root, { name: 'feat' });
  const destination = path.join(workspace.path, 'secrets', '.env');
  assert.strictEqual(isClean(root, 'feat'), true, 'nothing was copied, nothing is there');

  fs.mkdirSync(path.dirname(destination));
  fs.writeFileSync(destination, 'SECRET=mine\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'nothing behind the destination: data');
  refusesRemove(root, 'feat');

  const outside = makeTempDir(t, 'workler-secrets-outside-');
  fs.writeFileSync(path.join(outside, '.env'), 'SECRET=mine\n');
  if (tryLinkDir(outside, path.join(root, 'secrets'))) {
    assert.strictEqual(isClean(root, 'feat'), false, 'a source apply refuses to read does not make identical bytes output');
    refusesRemove(root, 'feat');
    fs.unlinkSync(path.join(root, 'secrets'));
  }
  assert.strictEqual(read(destination), 'SECRET=mine\n');

  fs.mkdirSync(path.join(root, 'secrets'));
  fs.writeFileSync(path.join(root, 'secrets', '.env'), 'SECRET=1\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'a source appearing later does not claim what is there');
  assert.strictEqual(runCli(root, 'apply', 'feat').status, 1);
  assert.strictEqual(read(destination), 'SECRET=mine\n');
  ok(runCli(root, 'apply', 'feat', '--force'));
  assert.strictEqual(isClean(root, 'feat'), true);
  api.removeWorkspace(root, 'feat');
  assert.ok(!fs.existsSync(workspace.path));
});

test('a rule added after a workspace has its own file there does not claim it', (t) => {
  const root = makeProject(t);
  ignore(root, '.env\nnode_modules\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'marker.txt'), 'marker\n');
  const workspace = api.createWorkspace(root, { name: 'old' });
  fs.writeFileSync(path.join(workspace.path, '.env'), 'SECRET=mine\n');
  fs.mkdirSync(path.join(workspace.path, 'node_modules'));
  fs.writeFileSync(path.join(workspace.path, 'node_modules', 'marker.txt'), 'installed here\n');

  fs.writeFileSync(path.join(root, '.workler'), 'copy .env\nlink node_modules\n');
  assert.strictEqual(isClean(root, 'old'), false, 'adding the rules does not turn what is there into output');
  refusesRemove(root, 'old');
  assert.strictEqual(runCli(root, 'apply', 'old').status, 1, 'apply refuses them too');
  assert.strictEqual(read(workspace.path, '.env'), 'SECRET=mine\n');

  // A matching .env is not enough while node_modules holds its own install.
  fs.writeFileSync(path.join(workspace.path, '.env'), 'SECRET=1\n');
  assert.strictEqual(isClean(root, 'old'), false);

  fs.rmSync(path.join(workspace.path, 'node_modules'), { recursive: true });
  ok(runCli(root, 'apply', 'old'));
  assert.strictEqual(isClean(root, 'old'), true);
  ok(runCli(root, 'apply', 'old', '--copy-links'));
  assert.ok(!fs.lstatSync(path.join(workspace.path, 'node_modules')).isSymbolicLink());
  assert.strictEqual(isClean(root, 'old'), true, 'a copy of the linked content that matches it is output');
  fs.writeFileSync(path.join(workspace.path, 'node_modules', 'marker.txt'), 'patched\n');
  assert.strictEqual(isClean(root, 'old'), false, 'a patched copy is data');
  refusesRemove(root, 'old');
});

test("the main checkout's rule sources are local data, not rule outputs", (t) => {
  const root = makeProject(t, { workler: 'copy .env\n' });
  ignore(root, '.env\n');
  const mainClean = () => api.listWorkspaces(root).find((entry) => entry.isMain).clean;
  assert.strictEqual(mainClean(), false, 'the ignored .env in main is data');
  // Delete it: a rename inside the repo would itself be an untracked file.
  fs.rmSync(path.join(root, '.env'));
  assert.strictEqual(mainClean(), true);
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  assert.strictEqual(mainClean(), false);

  api.createWorkspace(root, { name: 'feat' });
  assert.strictEqual(isClean(root, 'feat'), true);
});

test('a guard path is rule output only while the entry its guarded command made is there and its line remains', (t) => {
  // The guard path starts with a space: `git config -z` keeps it, and reading the record back must not trim it.
  const config = `setup --if-missing " stamp.txt" ${NODE} -e "require('fs').writeFileSync(' stamp.txt', 'x')"\n`;
  const root = makeProject(t, { workler: config });
  const workspace = api.createWorkspace(root, { name: 'feat', setup: false });
  const stamp = path.join(workspace.path, ' stamp.txt');
  const setupStatus = () => api.setupWorkspace(root, 'feat').setup.results[0].status;
  assert.strictEqual(isClean(root, 'feat'), true);

  fs.writeFileSync(stamp, 'mine\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'a hand-made file at the guard path is data');
  refusesRemove(root, 'feat');
  assert.strictEqual(setupStatus(), 'skipped');
  assert.deepStrictEqual(setupOutputs(workspace.path), []);
  assert.strictEqual(read(stamp), 'mine\n');

  fs.rmSync(stamp);
  assert.strictEqual(setupStatus(), 'ok');
  assert.deepStrictEqual(setupOutputs(workspace.path), [' stamp.txt']);
  assert.strictEqual(isClean(root, 'feat'), true, 'what the command made is output');
  assert.strictEqual(setupStatus(), 'skipped');
  assert.strictEqual(isClean(root, 'feat'), true);

  fs.writeFileSync(path.join(root, '.workler'), '');
  assert.strictEqual(isClean(root, 'feat'), false, 'no guard line, no output');
  fs.writeFileSync(path.join(root, '.workler'), config);
  assert.strictEqual(isClean(root, 'feat'), true);

  // The record still names the path, but not this entry.
  fs.rmSync(stamp);
  fs.writeFileSync(stamp, 'mine\n');
  assert.strictEqual(isClean(root, 'feat'), false, 'a file in place of the recorded entry is data');
  refusesRemove(root, 'feat');
  assert.strictEqual(setupStatus(), 'skipped');
  assert.strictEqual(read(stamp), 'mine\n');

  fs.rmSync(stamp);
  assert.strictEqual(setupStatus(), 'ok');
  assert.strictEqual(isClean(root, 'feat'), true);
  api.removeWorkspace(root, 'feat');
  assert.ok(!fs.existsSync(workspace.path));
});

test('a guarded command that runs again starts without its earlier record', (t) => {
  const make = `${NODE} -e "require('fs').mkdirSync('out', { recursive: true }); require('fs').writeFileSync('out/stamp.txt', 'x')"`;
  const makeAndDie = `${NODE} -e "require('fs').mkdirSync('out', { recursive: true }); require('fs').writeFileSync('out/stamp.txt', 'half'); process.exit(3)"`;
  const other = `${NODE} -e "require('fs').writeFileSync('other.txt', 'x')"`;
  const config = (command) => `setup --if-missing other.txt ${other}\nsetup --if-missing out/stamp.txt ${command}\n`;
  const root = makeProject(t, { workler: config(make) });
  const workspace = api.createWorkspace(root, { name: 'feat' });
  assert.deepStrictEqual(setupOutputs(workspace.path), ['other.txt', 'out/stamp.txt']);
  assert.strictEqual(isClean(root, 'feat'), true);

  // The command dies after re-creating the path; `remove` must not take the half-made file for output.
  fs.rmSync(path.join(workspace.path, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, '.workler'), config(makeAndDie));
  assert.throws(
    () => api.setupWorkspace(root, 'feat'),
    (error) => error.code === 'SETUP_COMMAND_FAILED' && /out\/stamp\.txt now exists/.test(error.message),
  );
  assert.strictEqual(read(workspace.path, 'out', 'stamp.txt'), 'half');
  assert.deepStrictEqual(setupOutputs(workspace.path), ['other.txt'], 'the guard that ran again is off the record, the other stays');
  assert.strictEqual(isClean(root, 'feat'), false);
  refusesRemove(root, 'feat');

  fs.rmSync(path.join(workspace.path, 'out'), { recursive: true });
  fs.writeFileSync(path.join(root, '.workler'), config(make));
  assert.strictEqual(api.setupWorkspace(root, 'feat').setup.results[1].status, 'ok');
  assert.deepStrictEqual(setupOutputs(workspace.path), ['other.txt', 'out/stamp.txt']);
  api.removeWorkspace(root, 'feat');
});

test('workspace names must be usable in the branch-sync ref namespace', (t) => {
  const root = makeProject(t);
  for (const [options, message] of [
    [{ name: 'has space', branch: 'valid-branch' }, /git refs/],
    [{ name: 'x'.repeat(256), branch: 'valid-branch' }, /too long/],
    [{ name: 'valid-name', branch: `feature/${'x'.repeat(256)}` }, /path component too long/],
  ]) {
    assert.throws(() => api.createWorkspace(root, options), (error) => error.code === 'INVALID_NAME' && message.test(error.message));
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.workspaces')), []);
});

test('JavaScript API callers get structured validation errors for malformed options', (t) => {
  const root = makeProject(t);
  assert.throws(() => api.createWorkspace(root, null), { code: 'INVALID_OPTIONS' });
  assert.throws(() => api.createWorkspace(root, { name: 'bad-options', force: 'yes' }), { code: 'INVALID_OPTIONS' });
  assert.throws(() => api.removeWorkspace(root, 'missing', { force: 'yes' }), { code: 'INVALID_OPTIONS' });
  assert.deepStrictEqual(fs.readdirSync(path.join(root, '.workspaces')), []);
});

test('fetch and sync exit non-zero after reporting a failing or URL-less origin', (t) => {
  const root = makeProject(t);
  git(root, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  const noUrl = runCli(root, 'fetch');
  assert.strictEqual(noUrl.status, 1);
  assert.match(noUrl.stdout, /^main\s+failed:/m);
  assert.doesNotMatch(noUrl.stdout, /skipped \(no origin remote\)/);

  git(root, 'config', 'remote.origin.url', path.join(makeTempDir(t), 'missing.git'));
  for (const [command, summary] of [['fetch', /workler: 1 fetch failed/], ['sync', /workler: 1 sync operation failed/]]) {
    const result = runCli(root, command);
    assert.strictEqual(result.status, 1, command);
    assert.match(result.stdout, /failed: git fetch --prune origin failed/);
    assert.match(result.stderr, summary);
  }
});

test('status reports an unreadable index as unknown and exits non-zero', (t) => {
  const root = makeProject(t);
  fs.writeFileSync(path.join(root, '.git', 'index'), 'not a git index');

  const result = runCli(root, 'status');
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /unknown: git status failed/);
  assert.match(result.stderr, /workler: git status failed in 1 workspace/);
});

test('branch-sync reports all work then exits non-zero when a mirrored ref cannot be represented', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'legacy' });
  const renamed = path.join(path.dirname(workspace.path), 'legacy name with spaces');
  fs.renameSync(workspace.path, renamed);
  git(renamed, 'config', 'workler.name', 'legacy name with spaces');

  const result = runCli(root, 'branch-sync');
  assert.strictEqual(result.status, 1);
  assert.match(result.stdout, /^ {2}legacy name with spaces {2}failed:/m);
  assert.match(result.stderr, /workler: 1 branch-sync operation failed/);
});

test('mutating multi-workspace CLI commands honor the project lock, but reads and dry-runs do not', (t) => {
  const root = makeProject(t);
  api.createWorkspace(root, { name: 'safe' });
  t.after(hold(root));

  for (const args of [['apply', 'safe'], ['fetch'], ['sync'], ['branch-sync']]) {
    const result = runCli(root, ...args);
    assert.strictEqual(result.status, 1, `${args.join(' ')} must honor the live lock`);
    assert.match(result.stderr, /another workler operation is in progress/);
  }
  ok(runCli(root, 'apply', 'safe', '--dry-run'));
  ok(runCli(root, 'status'));
});

test('git clone failures use the API SETUP_FAILED contract and leave no lock', (t) => {
  const root = makeProject(t);
  const head = git(root, 'rev-parse', 'HEAD');
  fs.rmSync(path.join(root, '.git', 'objects', head.slice(0, 2), head.slice(2)));

  assert.throws(
    () => api.createWorkspace(root, { name: 'clone-failure' }),
    (error) => error.code === 'SETUP_FAILED' && /clone failed/.test(error.message),
  );
  assert.strictEqual(fs.existsSync(api.projectLockPath(root)), false);
});

test('a setup guard behind a linked folder skips while present, is refused while missing, and is never recorded', { skip: process.platform === 'win32' }, (t) => {
  const outside = makeTempDir(t);
  fs.writeFileSync(path.join(outside, 'stamp'), 'x\n');
  const root = makeProject(t, { workler: `setup --if-missing ext/stamp ${NODE} -e "require('fs').writeFileSync('ran','')"\n` });
  fs.symlinkSync(outside, path.join(root, 'ext'));
  git(root, 'add', 'ext');
  git(root, 'commit', '-qm', 'link ext');

  ok(runCli(root, 'add', 'present'));
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'present', 'ran')));
  assert.deepStrictEqual(setupOutputs(path.join(root, '.workspaces', 'present')), []);

  fs.rmSync(path.join(outside, 'stamp'));
  const missing = runCli(root, 'add', 'missing');
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /ext\/stamp is missing behind the link .*ext, so the command would write through it outside the workspace/);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'missing', 'ran')));
});
