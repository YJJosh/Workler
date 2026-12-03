'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { BIN, CLI, git, makeRepo, makeTempDir, runCli, spawnCli } = require('./helpers');

test('init/add/list/path/remove round-trip via the CLI', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\n' });

  const init = runCli(root, 'init');
  assert.strictEqual(init.status, 0);
  assert.match(init.stdout, /^exists {2}\.workler$/m);
  assert.match(init.stdout, /^ready {3}\.workspaces$/m);
  assert.match(init.stdout, /^ignored \.workspaces\/ in \.git[\\/]info[\\/]exclude$/m);

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 0);
  assert.match(add.stdout, /^create branch feat from HEAD$/m);
  assert.match(add.stdout, /^copied \.env \((?:cloned|copied: [^)]+)\)$/m);
  assert.match(add.stdout, /^done {3}feat$/m);

  const list = runCli(root, 'list');
  assert.strictEqual(list.status, 0);
  assert.match(list.stdout, /^main\s+main\s+/m);
  assert.match(list.stdout, /^feat\s+feat\s+/m);

  const wsPath = runCli(root, 'path', 'feat');
  assert.strictEqual(wsPath.status, 0);
  assert.strictEqual(
    fs.realpathSync.native(wsPath.stdout.trim()),
    fs.realpathSync.native(path.join(root, '.workspaces', 'feat')),
  );

  // The copied .env is rule output and does not block removal; the user's own file does.
  fs.writeFileSync(path.join(root, '.workspaces', 'feat', 'notes.txt'), 'wip\n');
  const removeDirty = runCli(root, 'remove', 'feat');
  assert.strictEqual(removeDirty.status, 1);
  assert.match(removeDirty.stderr, /^workler: workspace has local changes:/m);
  assert.match(removeDirty.stderr, /--force to remove anyway/);

  const removeForced = runCli(root, 'remove', 'feat', '--force');
  assert.strictEqual(removeForced.status, 0);
  assert.match(removeForced.stdout, /^removed feat$/m);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'feat')));
});

test('remove names what blocks it: changed, untracked and ignored entries, a rename once', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\n' });
  assert.strictEqual(runCli(root, 'init').status, 0);
  assert.strictEqual(runCli(root, 'add', 'feat').status, 0);
  const ws = path.join(root, '.workspaces', 'feat');
  const id = ['-c', 'user.email=test@example.invalid', '-c', 'user.name=workler tests'];
  fs.writeFileSync(path.join(ws, 'old.txt'), 'x\n');
  git(ws, 'add', 'old.txt');
  git(ws, ...id, 'commit', '-qm', 'old');
  // A staged rename: Git writes the new name, then a record holding the old
  // one, which must not be read as an entry of its own.
  git(ws, 'mv', 'old.txt', 'new.txt');
  fs.appendFileSync(path.join(ws, 'README.md'), 'local change\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'wip\n');
  // A tool's state folder the clone ignores, as Portler's .portler/ is.
  fs.appendFileSync(path.join(ws, '.git', 'info', 'exclude'), '.portler/\n');
  fs.mkdirSync(path.join(ws, '.portler'));
  fs.writeFileSync(path.join(ws, '.portler', 'pids.json'), '{}\n');

  const refused = runCli(root, 'remove', 'feat');
  assert.strictEqual(refused.status, 1);
  const lines = refused.stderr.trimEnd().split('\n');
  assert.match(lines[0], /^workler: workspace has local changes: /);
  assert.deepStrictEqual(lines.slice(1), [
    '  uncommitted: README.md',
    '  uncommitted: new.txt',
    '  untracked: notes.txt',
    '  ignored: .portler/',
    'Use --force to remove anyway.',
  ]);
  assert.doesNotMatch(refused.stderr, /\.env/);

  for (let i = 0; i < 12; i += 1) {
    fs.writeFileSync(path.join(ws, `scratch-${String(i).padStart(2, '0')}.txt`), 'x\n');
  }
  const long = runCli(root, 'remove', 'feat');
  assert.strictEqual(long.status, 1);
  assert.strictEqual(long.stderr.split('\n').filter((line) => /^ {2}(uncommitted|untracked|ignored): /.test(line)).length, 10);
  assert.match(long.stderr, /^ {2}\.\.\. and more \(git status --ignored lists everything\)$/m);
  assert.ok(fs.existsSync(ws));
});

test('status.showUntrackedFiles=all does not turn the lock file into "uncommitted changes"', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  // With `all`, Git lists `?? .workspaces/.workler.lock` instead of the collapsed `?? .workspaces/`.
  git(root, 'config', 'status.showUntrackedFiles', 'all');

  const add = runCli(root, 'add', 'plain');
  assert.strictEqual(add.status, 0, add.stderr);
  assert.doesNotMatch(add.stdout, /^warning:/m);

  fs.writeFileSync(path.join(root, 'scratch.txt'), 'x\n');
  const second = runCli(root, 'add', 'second');
  assert.strictEqual(second.status, 0, second.stderr);
  assert.match(second.stdout, /^warning: .*uncommitted changes/m);
});

test('add works directly in a plain Git repository without .workler or init', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  const subdir = path.join(root, 'src');
  fs.mkdirSync(subdir);

  const add = runCli(subdir, 'add', 'plain');
  assert.strictEqual(add.status, 0, add.stderr);
  assert.match(add.stdout, /^no workspace rules$/m);
  // Without init nothing excludes the .workspaces/ that add creates for its lock.
  assert.doesNotMatch(add.stdout, /^warning:/m);
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'plain', '.git')));
  assert.ok(!fs.existsSync(path.join(root, '.workler')));

  const list = runCli(subdir, 'list');
  assert.strictEqual(list.status, 0, list.stderr);
  assert.match(list.stdout, /^plain\s+plain\s+/m);
  const status = runCli(subdir, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  assert.match(status.stdout, /^plain\s+plain\s+/m);
  const remove = runCli(subdir, 'remove', 'plain', '--force');
  assert.strictEqual(remove.status, 0, remove.stderr);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'plain')));
});

test('add --dry-run plans without creating anything', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\n' });
  runCli(root, 'init');

  const dry = runCli(root, 'add', 'exp', '--dry-run');
  assert.strictEqual(dry.status, 0);
  assert.match(dry.stdout, /^dry run: nothing will be created$/m);
  assert.match(dry.stdout, /^would create branch exp from HEAD$/m);
  assert.match(dry.stdout, /^would {2}copy \.env -> /m);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'exp')));
});

test('CLI errors keep their messages and exit code 1', (t) => {
  const root = makeRepo(t);
  runCli(root, 'init');
  runCli(root, 'add', 'feat');

  const clash = runCli(root, 'add', 'feat');
  assert.strictEqual(clash.status, 1);
  assert.match(clash.stderr, /^workler: workspace already exists:/m);

  const branchClash = runCli(root, 'add', 'feat2', '--branch', 'x', '--checkout', 'y');
  assert.strictEqual(branchClash.status, 1);
  assert.match(branchClash.stderr, /--branch and --checkout cannot be used together/);

  const unknown = runCli(root, 'frobnicate');
  assert.strictEqual(unknown.status, 1);
  assert.match(unknown.stderr, /^workler: unknown command: frobnicate/m);

  const help = runCli(root, 'help');
  assert.strictEqual(help.status, 0);
  assert.match(help.stdout, /Usage:/);
});

test('every documented command accepts -h/--help without requiring a project', (t) => {
  const root = makeTempDir(t);
  for (const command of ['init', 'list', 'path', 'shell-init', 'add', 'apply', 'setup', 'remove', 'status', 'fetch', 'sync', 'branch-sync']) {
    for (const helpFlag of ['-h', '--help']) {
      const result = runCli(root, command, helpFlag);
      assert.strictEqual(result.status, 0, `${command} ${helpFlag} must exit 0: ${result.stderr}`);
      assert.match(result.stdout, /^usage:/m, `${command} ${helpFlag} must print usage`);
      assert.strictEqual(result.stderr, '');
    }
  }
});

test('shell-init preserves the invoked executable name', (t) => {
  const aliasName = 'devworkler-test';
  let result;
  if (BIN) {
    const aliasPath = path.join(makeTempDir(t), aliasName + path.extname(BIN));
    fs.copyFileSync(BIN, aliasPath);
    result = spawnSync(aliasPath, ['shell-init'], { encoding: 'utf8' });
  } else {
    const aliasPath = path.join(path.dirname(CLI), `${aliasName}.js`);
    t.after(() => fs.rmSync(aliasPath, { force: true }));
    fs.copyFileSync(CLI, aliasPath);
    result = spawnSync(process.execPath, [aliasPath, 'shell-init'], { encoding: 'utf8' });
  }
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`dest="$(${aliasName} path "$1")"`));
});

test('shell-init accepts the executable name supplied by a platform shim', () => {
  const result = spawnCli(['shell-init'], {
    encoding: 'utf8',
    env: { ...process.env, WORKLER_INVOKED_AS: 'devworkler' },
  });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('dest="$(devworkler path "$1")"'));
});

test('--version/-v/version print the bare package version; help keeps "workler <version>"', (t) => {
  const root = makeRepo(t);
  const { version } = require('../package.json');

  for (const flag of ['--version', '-v', 'version']) {
    const result = runCli(root, flag);
    assert.strictEqual(result.status, 0, `${flag} must exit 0`);
    assert.strictEqual(result.stdout.trim(), version, `${flag} must print ${version}`);
    assert.strictEqual(result.stderr, '');
  }

  assert.match(runCli(root, 'help').stdout, new RegExp(`^workler ${version.replace(/\./g, '\\.')}$`, 'm'));
});

test('status and sync run on a fresh workspace', (t) => {
  const root = makeRepo(t);
  runCli(root, 'init');
  runCli(root, 'add', 'feat');

  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0);
  assert.match(status.stdout, /^NAME\s+BRANCH\s+UPSTREAM\s+STATE\s+HISTORY$/m);
  assert.match(status.stdout, /^feat\s+feat\s+no upstream\s+clean\s+preserved in source$/m);

  const sync = runCli(root, 'sync');
  assert.strictEqual(sync.status, 0);
  assert.match(sync.stdout, /skipped \(no origin remote\)/);
});
