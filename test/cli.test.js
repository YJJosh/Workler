'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { BIN, CLI, git, identify, makeRepo, makeTempDir, ok, runCli, spawnCli } = require('./helpers');

const { version } = require('../package.json');

test('init/add --dry-run/add/list/path/status/sync/remove/version round-trip via the CLI', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\n' });

  const init = ok(runCli(root, 'init'));
  assert.match(init.stdout, /^exists {2}\.workler$/m);
  assert.match(init.stdout, /^ready {3}\.workspaces$/m);
  assert.match(init.stdout, /^ignored \.workspaces\/ in \.git[\\/]info[\\/]exclude$/m);

  const dry = ok(runCli(root, 'add', 'exp', '--dry-run'));
  assert.match(dry.stdout, /^dry run: nothing will be created$/m);
  assert.match(dry.stdout, /^would create branch exp from HEAD$/m);
  assert.match(dry.stdout, /^would {2}copy \.env -> /m);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'exp')));

  const add = ok(runCli(root, 'add', 'feat'));
  assert.match(add.stdout, /^create branch feat from HEAD$/m);
  assert.match(add.stdout, /^copied \.env \((?:cloned|copied: [^)]+)\)$/m);
  assert.match(add.stdout, /^done {3}feat$/m);

  const list = ok(runCli(root, 'list'));
  assert.match(list.stdout, /^main\s+main\s+/m);
  assert.match(list.stdout, /^feat\s+feat\s+/m);

  const wsPath = ok(runCli(root, 'path', 'feat'));
  assert.strictEqual(
    fs.realpathSync.native(wsPath.stdout.trim()),
    fs.realpathSync.native(path.join(root, '.workspaces', 'feat')),
  );

  const status = ok(runCli(root, 'status'));
  assert.match(status.stdout, /^NAME\s+BRANCH\s+UPSTREAM\s+STATE\s+HISTORY$/m);
  assert.match(status.stdout, /^feat\s+feat\s+no upstream\s+clean\s+preserved in source$/m);

  const sync = ok(runCli(root, 'sync'));
  assert.match(sync.stdout, /skipped \(no origin remote\)/);

  // The copied .env is rule output and does not block removal; the user's own file does.
  fs.writeFileSync(path.join(root, '.workspaces', 'feat', 'notes.txt'), 'wip\n');
  const removeDirty = runCli(root, 'remove', 'feat');
  assert.strictEqual(removeDirty.status, 1);
  assert.match(removeDirty.stderr, /^workler: workspace has local changes:/m);
  assert.match(removeDirty.stderr, /--force to remove anyway/);

  const removeForced = ok(runCli(root, 'remove', 'feat', '--force'));
  assert.match(removeForced.stdout, /^removed feat$/m);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'feat')));

  for (const flag of ['--version', 'version']) {
    const result = ok(runCli(root, flag));
    assert.strictEqual(result.stdout.trim(), version, flag);
    assert.strictEqual(result.stderr, '');
  }
});

test('remove names what blocks it: changed, untracked and ignored entries, a rename once', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\n' });
  ok(runCli(root, 'init'));
  ok(runCli(root, 'add', 'feat'));
  const ws = path.join(root, '.workspaces', 'feat');
  identify(ws);
  fs.writeFileSync(path.join(ws, 'old.txt'), 'x\n');
  git(ws, 'add', 'old.txt');
  git(ws, 'commit', '-qm', 'old');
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
  const add = ok(runCli(root, 'add', 'plain'));
  assert.doesNotMatch(add.stdout, /^warning:/m);

  fs.writeFileSync(path.join(root, 'scratch.txt'), 'x\n');
  const second = ok(runCli(root, 'add', 'second'));
  assert.match(second.stdout, /^warning: .*uncommitted changes/m);
});

test('add works directly in a plain Git repository without .workler or init', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  const subdir = path.join(root, 'src');
  fs.mkdirSync(subdir);

  const add = ok(runCli(subdir, 'add', 'plain'));
  assert.match(add.stdout, /^no workspace rules$/m);
  // Without init nothing excludes the .workspaces/ that add creates for its lock.
  assert.doesNotMatch(add.stdout, /^warning:/m);
  assert.ok(fs.existsSync(path.join(root, '.workspaces', 'plain', '.git')));
  assert.ok(!fs.existsSync(path.join(root, '.workler')));

  assert.match(ok(runCli(subdir, 'list')).stdout, /^plain\s+plain\s+/m);
  assert.match(ok(runCli(subdir, 'status')).stdout, /^plain\s+plain\s+/m);
  ok(runCli(subdir, 'remove', 'plain', '--force'));
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'plain')));
});

test('CLI errors exit 1 with their messages, and help describes every command and project groups', (t) => {
  const root = makeRepo(t);
  ok(runCli(root, 'init'));
  ok(runCli(root, 'add', 'feat'));

  for (const [args, pattern] of [
    [['add', 'feat'], /^workler: workspace already exists:/m],
    [['add', 'feat2', '--branch', 'x', '--checkout', 'y'], /--branch and --checkout cannot be used together/],
    [['apply', 'main'], /refusing to apply rules to main workspace/],
    [['frobnicate'], /^workler: unknown command: frobnicate/m],
    [['path', '--bogus'], /unknown path option: --bogus/],
    [['shell-init', 'bash'], /usage: workler shell-init/],
    [['add', 'other', '--branch='], /--branch needs a value/],
    [['help', '__update-check'], /usage: workler help \[command\]/],
  ]) {
    const result = runCli(root, ...args);
    assert.strictEqual(result.status, 1, args.join(' '));
    assert.match(result.stderr, pattern, args.join(' '));
  }

  const help = ok(runCli(root, 'help'));
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, new RegExp(`^workler ${version.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(help.stdout, /project group/);
  assert.match(help.stdout, /path <name>\[\/<project>\]/);

  const outside = makeTempDir(t);
  const commands = ['init', 'list', 'path', 'shell-init', 'add', 'apply', 'setup', 'remove', 'update', 'status', 'fetch', 'sync', 'branch-sync'];
  for (const [command, flag] of [...commands.map((command) => [command, '--help']), ['add', '-h']]) {
    const result = ok(runCli(outside, command, flag));
    assert.match(result.stdout, /^usage:/m, `${command} ${flag}`);
    assert.strictEqual(result.stderr, '', `${command} ${flag}`);
  }
});

test('shell-init writes the invoked or shim-supplied executable name only when it is a plain name', (t) => {
  // The CLI copy stays next to dist/cli.js, whose modules it loads by relative path.
  const dir = BIN ? makeTempDir(t) : path.dirname(CLI);
  const extension = BIN ? path.extname(BIN) : '.js';
  let alias;
  t.after(() => alias && fs.rmSync(alias, { force: true }));
  const shellInitAs = (name) => {
    const next = path.join(dir, name + extension);
    if (alias) fs.renameSync(alias, next);
    else fs.copyFileSync(BIN || CLI, next);
    alias = next;
    const result = BIN
      ? spawnSync(alias, ['shell-init'], { encoding: 'utf8' })
      : spawnSync(process.execPath, [alias, 'shell-init'], { encoding: 'utf8' });
    return ok(result).stdout;
  };
  assert.ok(shellInitAs('devworkler-test').includes('dest="$(devworkler-test path -- "$1")"'));
  if (process.platform !== 'win32') {
    assert.ok(shellInitAs('my workler$(id)').includes('dest="$(workler path -- "$1")"'));
  }

  const shim = ok(spawnCli(['shell-init'], { encoding: 'utf8', env: { ...process.env, WORKLER_INVOKED_AS: 'devworkler' } }));
  assert.ok(shim.stdout.includes('dest="$(devworkler path -- "$1")"'));
});

test('-- ends the options, so an old workspace named like an option can be removed', { skip: process.platform === 'win32' }, (t) => {
  const root = makeRepo(t);
  ok(runCli(root, 'init'));
  ok(runCli(root, 'add', 'legacy'));
  fs.renameSync(path.join(root, '.workspaces', 'legacy'), path.join(root, '.workspaces', '-legacy'));
  git(path.join(root, '.workspaces', '-legacy'), 'config', 'workler.name', '-legacy');
  assert.match(runCli(root, 'list').stdout, /^-legacy /m);
  ok(runCli(root, 'remove', '--', '-legacy'));
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', '-legacy')));
});

test('init in a linked git worktree leaves the main checkout marked as it was', (t) => {
  const root = makeRepo(t);
  ok(runCli(root, 'init'));
  const linked = path.join(makeTempDir(t), 'linked');
  git(root, 'worktree', 'add', '-q', '--detach', linked);
  ok(runCli(linked, 'init'));
  // Git prints forward slashes on Windows, Workler records the native spelling.
  assert.strictEqual(path.resolve(git(root, 'config', '--get', 'workler.root')), path.resolve(git(root, 'rev-parse', '--show-toplevel')));
});
