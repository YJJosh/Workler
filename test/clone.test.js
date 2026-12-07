'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, makeTempDir, makeProject, otherVolume, runCli, spawnCli } = require('./helpers');

const { formatRuleResult } = require('../dist/rules.js');

const NO_CLONE = 'WORKLER_TEST_NO_CLONE';

function withNoClone(t) {
  const previous = process.env[NO_CLONE];
  process.env[NO_CLONE] = '1';
  t.after(() => {
    if (previous === undefined) delete process.env[NO_CLONE];
    else process.env[NO_CLONE] = previous;
  });
}

// Whether this machine can clone a file inside `dir`, asked the way Workler asks.
function canCloneIn(dir) {
  const source = path.join(dir, 'probe-source');
  const target = path.join(dir, 'probe-target');
  fs.writeFileSync(source, 'probe\n');
  try {
    if (process.platform === 'darwin') {
      const script = "function run(argv) { ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'unsigned int']]); return String($.clonefile(argv[0], argv[1], 1)); }";
      const result = spawnSync('osascript', ['-l', 'JavaScript', '-e', script, source, target], { encoding: 'utf8' });
      return result.status === 0 && result.stdout.trim() === '0';
    }
    if (process.platform === 'linux') {
      try {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE_FORCE);
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  } finally {
    fs.rmSync(source, { force: true });
    fs.rmSync(target, { force: true });
  }
}

// A small tree with what node_modules holds: nested folders, an executable, relative links and a read-only file.
function fillTree(dir) {
  fs.mkdirSync(path.join(dir, 'pkg', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.bin'));
  fs.writeFileSync(path.join(dir, 'pkg', 'index.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(dir, 'pkg', 'lib', 'big.bin'), Buffer.alloc(256 * 1024, 7));
  fs.writeFileSync(path.join(dir, 'pkg', 'cli.js'), '#!/usr/bin/env node\n');
  fs.writeFileSync(path.join(dir, 'pkg', 'readonly.txt'), 'locked\n');
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(dir, 'pkg', 'cli.js'), 0o755);
    fs.chmodSync(path.join(dir, 'pkg', 'readonly.txt'), 0o444);
    fs.symlinkSync('../pkg/cli.js', path.join(dir, '.bin', 'pkg'));
  }
  const old = new Date('2020-01-02T03:04:05Z');
  fs.utimesSync(path.join(dir, 'pkg', 'index.js'), old, old);
  fs.utimesSync(path.join(dir, 'pkg', 'lib'), old, old);
  fs.utimesSync(path.join(dir, 'pkg'), old, old);
}

function countFiles(dir) {
  let files = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) files += countFiles(path.join(dir, entry.name));
    else if (entry.isFile()) files++;
  }
  return files;
}

function assertSameTree(source, copy) {
  assert.ok(fs.lstatSync(copy).isDirectory());
  assert.strictEqual(fs.readFileSync(path.join(copy, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.ok(fs.readFileSync(path.join(copy, 'pkg', 'lib', 'big.bin')).equals(Buffer.alloc(256 * 1024, 7)));
  const expectedTime = new Date('2020-01-02T03:04:05Z').getTime();
  assert.strictEqual(fs.statSync(path.join(copy, 'pkg', 'index.js')).mtime.getTime(), expectedTime, 'file mtime');
  assert.strictEqual(fs.statSync(path.join(copy, 'pkg', 'lib')).mtime.getTime(), expectedTime, 'folder mtime');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.readlinkSync(path.join(copy, '.bin', 'pkg')), '../pkg/cli.js');
    assert.strictEqual(fs.statSync(path.join(copy, 'pkg', 'cli.js')).mode & 0o777, 0o755);
    assert.strictEqual(fs.statSync(path.join(copy, 'pkg', 'readonly.txt')).mode & 0o777, 0o444);
  }
  assert.strictEqual(countFiles(copy), countFiles(source));
}

function stagingLeftovers(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('.workler-') && name !== '.workler-setup.json');
}

test('with cloning disabled, copy rules make ordinary copies and say so', (t) => {
  withNoClone(t);
  const root = makeProject(t, { workler: 'copy cache\ncopy .env\n' });
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
  fillTree(path.join(root, 'cache'));

  const ws = api.createWorkspace(root, { name: 'plain', setup: false });
  const [cache, env] = ws.rules.results;
  assert.deepStrictEqual(cache.copy, {
    method: 'copied',
    cloned: 0,
    copied: countFiles(path.join(root, 'cache')),
    reason: `cloning disabled by ${NO_CLONE}`,
  });
  assert.deepStrictEqual(env.copy, { method: 'copied', cloned: 0, copied: 1, reason: `cloning disabled by ${NO_CLONE}` });
  assertSameTree(path.join(root, 'cache'), path.join(ws.path, 'cache'));
  assert.deepStrictEqual(stagingLeftovers(ws.path), []);
  assert.strictEqual(formatRuleResult(env), `copied .env (copied: cloning disabled by ${NO_CLONE})`);
});

test('a copy rule on a file system that can clone reports cloned files, and the two sides stay independent', (t) => {
  const probe = makeTempDir(t);
  if (process.platform === 'win32' || !canCloneIn(probe)) {
    t.skip('the temporary folder cannot clone here');
    return;
  }
  const root = makeProject(t, { workler: 'copy cache\n' });
  fillTree(path.join(root, 'cache'));

  const ws = api.createWorkspace(root, { name: 'cow', setup: false });
  const [cache] = ws.rules.results;
  assert.deepStrictEqual(cache.copy, { method: 'cloned', cloned: countFiles(path.join(root, 'cache')), copied: 0 });
  assert.strictEqual(formatRuleResult(cache), 'copied cache (cloned)');
  const copy = path.join(ws.path, 'cache');
  assertSameTree(path.join(root, 'cache'), copy);
  assert.deepStrictEqual(stagingLeftovers(ws.path), []);

  const main = path.join(root, 'cache');
  fs.writeFileSync(path.join(copy, 'pkg', 'index.js'), 'workspace edit\n');
  fs.appendFileSync(path.join(main, 'pkg', 'lib', 'big.bin'), 'main append');
  fs.rmSync(path.join(copy, 'pkg', 'cli.js'));
  fs.writeFileSync(path.join(main, 'pkg', 'new.js'), 'main only\n');
  const sharedBlock = fs.openSync(path.join(copy, 'pkg', 'lib', 'big.bin'), 'r+');
  fs.writeSync(sharedBlock, Buffer.from('workspace overwrite'), 0, 19, 0);
  fs.closeSync(sharedBlock);

  assert.strictEqual(fs.readFileSync(path.join(main, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.ok(fs.existsSync(path.join(main, 'pkg', 'cli.js')));
  assert.ok(!fs.existsSync(path.join(copy, 'pkg', 'new.js')));
  const mainBig = fs.readFileSync(path.join(main, 'pkg', 'lib', 'big.bin'));
  const copyBig = fs.readFileSync(path.join(copy, 'pkg', 'lib', 'big.bin'));
  assert.strictEqual(mainBig.length, 256 * 1024 + 11);
  assert.strictEqual(mainBig[0], 7);
  assert.strictEqual(copyBig.length, 256 * 1024);
  assert.strictEqual(copyBig.subarray(0, 19).toString(), 'workspace overwrite');
});

test('on macOS a small single file and a symlink are copied without osascript, and a larger file is cloned', (t) => {
  const dir = makeTempDir(t);
  if (process.platform !== 'darwin' || !canCloneIn(dir)) {
    t.skip('macOS with clones only');
    return;
  }
  const { copyTree } = require('../dist/clone.js');
  fs.writeFileSync(path.join(dir, 'small'), Buffer.alloc(1024 * 1024, 1));
  fs.writeFileSync(path.join(dir, 'large'), Buffer.alloc(1024 * 1024 + 1, 2));
  fs.symlinkSync('small', path.join(dir, 'link'));

  assert.deepStrictEqual(copyTree(path.join(dir, 'small'), path.join(dir, 'small-copy')).result,
    { method: 'copied', cloned: 0, copied: 1, reason: 'small file' });
  assert.deepStrictEqual(copyTree(path.join(dir, 'large'), path.join(dir, 'large-copy')).result, { method: 'cloned', cloned: 1, copied: 0 });
  assert.deepStrictEqual(copyTree(path.join(dir, 'link'), path.join(dir, 'link-copy')).result,
    { method: 'copied', cloned: 0, copied: 0, reason: 'no files to clone' });
  assert.strictEqual(fs.readlinkSync(path.join(dir, 'link-copy')), 'small');
  assert.ok(fs.readFileSync(path.join(dir, 'small-copy')).equals(fs.readFileSync(path.join(dir, 'small'))));
  assert.ok(Math.abs(fs.statSync(path.join(dir, 'small-copy')).mtimeMs - fs.statSync(path.join(dir, 'small')).mtimeMs) < 1);
});

test('a copy into another volume falls back to an ordinary copy and never claims a clone', (t) => {
  const volume = otherVolume();
  if (volume === undefined || process.platform === 'win32') {
    t.skip('no writable folder on another file system');
    return;
  }
  const root = makeProject(t, { workler: 'copy cache\n' });
  fillTree(path.join(root, 'cache'));
  const folder = fs.mkdtempSync(path.join(volume, 'workler-test-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const target = path.join(fs.realpathSync.native(folder), 'clone');

  const ws = api.createWorkspace(root, { name: 'away', target, setup: false });
  const [cache] = ws.rules.results;
  assert.strictEqual(cache.copy.method, 'copied');
  assert.strictEqual(cache.copy.cloned, 0);
  assert.strictEqual(cache.copy.copied, countFiles(path.join(root, 'cache')));
  assert.ok(cache.copy.reason, 'a fallback names its reason');
  assertSameTree(path.join(root, 'cache'), path.join(target, 'cache'));
});

test('a copy that is partly cloned reports the counts', () => {
  const line = formatRuleResult({
    action: 'copy',
    targetPath: 'cache',
    source: '/main/cache',
    destination: '/ws/cache',
    status: 'applied',
    copy: { method: 'mixed', cloned: 41233, copied: 12, reason: 'source and workspace are on different file systems' },
  });
  assert.strictEqual(line, 'copied cache (mixed: 41,233 cloned, 12 copied)');
});

test('the CLI prints how each copy was made', (t) => {
  const root = makeProject(t, { workler: 'copy .env\n' });
  const add = spawnCli(['add', 'feat'], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, [NO_CLONE]: '1' },
  });
  assert.strictEqual(add.status, 0, add.stderr);
  assert.match(add.stdout, new RegExp(`^copied \\.env \\(copied: cloning disabled by ${NO_CLONE}\\)$`, 'm'));
  const plain = runCli(root, 'apply', 'feat');
  assert.match(plain.stdout, /^ok {5}copy \.env \(destination matches source\)$/m);
});

test('copying a Python virtual environment warns that it still points at the main project', (t) => {
  withNoClone(t);
  const root = makeProject(t, { workler: 'copy .venv\ncopy tools\n' });
  fs.mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv', 'pyvenv.cfg'), `home = /usr/bin\n`);
  fs.writeFileSync(path.join(root, '.venv', 'bin', 'pip'), `#!${path.join(root, '.venv', 'bin', 'python')}\n`);
  fs.mkdirSync(path.join(root, 'tools', 'env'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tools', 'env', 'pyvenv.cfg'), 'home = /usr/bin\n');

  const ws = api.createWorkspace(root, { name: 'py', setup: false });
  const [venv, tools] = ws.rules.results;
  assert.strictEqual(venv.status, 'applied');
  assert.strictEqual(venv.warnings.length, 1);
  assert.match(venv.warnings[0], /^\.venv is a Python virtual environment: .*setup --if-missing \.venv python3 -m venv \.venv$/);
  assert.match(tools.warnings[0], /^tools\/env is a Python virtual environment/);
  assert.match(formatRuleResult(venv), /^copied \.venv \(copied: [^)]+\)\nwarning: \.venv is a Python virtual environment/);
});

test('a failed copy reports its own error and leaves no staging folder, even with read-only folders', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('needs POSIX permissions that apply to this user');
    return;
  }
  withNoClone(t);
  const root = makeProject(t, { workler: 'copy gocache\n' });
  const locked = path.join(root, 'gocache', 'a-mod');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'file.go'), 'package a\n');
  fs.writeFileSync(path.join(root, 'gocache', 'z-unreadable'), 'secret\n');
  fs.chmodSync(path.join(root, 'gocache', 'z-unreadable'), 0o000);
  fs.chmodSync(locked, 0o555);
  try {
    assert.throws(
      () => api.createWorkspace(root, { name: 'feat', setup: false }),
      (error) => error.code === 'SETUP_FAILED' && /EACCES/.test(error.message) && !/ENOTEMPTY/.test(error.message),
    );
  } finally {
    // Before makeTempDir's cleanup, which cannot empty a read-only folder.
    fs.chmodSync(locked, 0o755);
    fs.chmodSync(path.join(root, 'gocache', 'z-unreadable'), 0o644);
  }
  const ws = path.join(root, '.workspaces', 'feat');
  assert.deepStrictEqual(stagingLeftovers(ws), []);
  assert.ok(!fs.existsSync(path.join(ws, 'gocache')));
});

test('a tree holding a FIFO fails the rule clearly and leaves no staging entry', (t) => {
  if (process.platform === 'win32' || spawnSync('mkfifo', ['--help']).error) {
    t.skip('no mkfifo here');
    return;
  }
  const root = makeProject(t, { workler: 'copy run\n' });
  fs.mkdirSync(path.join(root, 'run'));
  fs.writeFileSync(path.join(root, 'run', 'keep.txt'), 'kept\n');
  spawnSync('mkfifo', [path.join(root, 'run', 'daemon.fifo')]);

  for (const noClone of [false, true]) {
    if (noClone) withNoClone(t);
    const name = noClone ? 'copied' : 'cloned';
    assert.throws(
      () => api.createWorkspace(root, { name, setup: false }),
      (error) => error.code === 'SETUP_FAILED' && /daemon\.fifo: not a file, folder or symbolic link/.test(error.message),
      name,
    );
    const ws = path.join(root, '.workspaces', name);
    assert.deepStrictEqual(stagingLeftovers(ws), [], name);
    assert.ok(!fs.existsSync(path.join(ws, 'run')), name);
  }
});

test('installing a staged copy never replaces what appeared at the destination', (t) => {
  const { installNew } = require('../dist/fs-utils.js');
  const dir = makeTempDir(t);
  const stagedFile = path.join(dir, 'staged.txt');
  const stagedDir = path.join(dir, 'staged-dir');
  fs.writeFileSync(stagedFile, 'copy\n');
  fs.mkdirSync(stagedDir);
  fs.writeFileSync(path.join(dir, 'taken.txt'), 'user\n');
  fs.mkdirSync(path.join(dir, 'taken-dir'));

  assert.throws(() => installNew(stagedFile, path.join(dir, 'taken.txt')), (error) => error.code === 'EEXIST');
  assert.throws(() => installNew(stagedDir, path.join(dir, 'taken-dir')), (error) => error.code === 'EEXIST');
  if (process.platform !== 'win32') {
    const stagedLink = path.join(dir, 'staged-link');
    fs.symlinkSync('staged.txt', stagedLink);
    assert.throws(() => installNew(stagedLink, path.join(dir, 'taken.txt')), (error) => error.code === 'EEXIST');
  }
  assert.strictEqual(fs.readFileSync(path.join(dir, 'taken.txt'), 'utf8'), 'user\n');
  installNew(stagedFile, path.join(dir, 'fresh.txt'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'fresh.txt'), 'utf8'), 'copy\n');
  assert.ok(!fs.existsSync(stagedFile));
});
