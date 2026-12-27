'use strict';
// `seed <path>`: copied once into a missing path, then the workspace's own data that remove does not count.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeTempDir, ok, recordedPaths, runCli } = require('./helpers');
const { makeGroup, member } = require('./group-helpers');

const NODE = JSON.stringify(process.execPath);

function installLike(dir) {
  // What `npm install` does to an existing node_modules: new packages, rewritten files, removed ones.
  fs.mkdirSync(path.join(dir, 'new-package'));
  fs.writeFileSync(path.join(dir, 'new-package', 'index.js'), 'installed in the workspace\n');
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'rewritten by install\n');
}

function recorded(repo, key) {
  try {
    return recordedPaths(git(repo, 'config', '--get-all', key).split('\n'));
  } catch (_) {
    return [];
  }
}

const seedOutputs = (repo) => recorded(repo, 'workler.seedOutput');

test('add seeds a path that setup --if-missing then skips, an install may change it, and only its seed line vouches for it', (t) => {
  const marker = 'setup-ran.txt';
  const guard = `setup --if-missing node_modules ${NODE} -e "require('fs').writeFileSync('${marker}', '')"\n`;
  const root = makeProject(t, { workler: `seed node_modules\ncopy .env\n${guard}` });

  const add = ok(runCli(root, 'add', 'feat'));
  assert.match(add.stdout, /^seeded node_modules \((?:cloned|copied: [^)]+)\)$/m);
  assert.match(add.stdout, /^skip {3}setup .* \(node_modules exists\)$/m);
  const ws = path.join(root, '.workspaces', 'feat');
  assert.ok(!fs.existsSync(path.join(ws, marker)), 'the guarded install must not run over a seed');
  assert.deepStrictEqual(seedOutputs(ws), ['node_modules']);
  assert.deepStrictEqual(recorded(ws, 'workler.setupOutput'), [], 'a seed is not a setup output');

  installLike(path.join(ws, 'node_modules'));
  assert.strictEqual(fs.readFileSync(path.join(root, 'node_modules', 'marker.txt'), 'utf8'), 'marker\n');
  assert.strictEqual(api.listWorkspaces(root).find((entry) => entry.name === 'feat').clean, true, 'a changed seed is not local data');
  const apply = ok(runCli(root, 'apply', 'feat', '--force'));
  assert.match(apply.stdout, /^ok {5}seed node_modules \(already seeded\)$/m);
  assert.strictEqual(fs.readFileSync(path.join(ws, 'node_modules', 'marker.txt'), 'utf8'), 'rewritten by install\n');

  fs.writeFileSync(path.join(root, '.workler'), `copy .env\n${guard}`);
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /node_modules/.test(error.message));
  fs.writeFileSync(path.join(root, '.workler'), `seed node_modules\ncopy .env\n${guard}`);
  ok(runCli(root, 'remove', 'feat'));
  assert.ok(!fs.existsSync(ws));
});

test('a seed folder deleted and made again is local data again', (t) => {
  const root = makeProject(t, { workler: 'seed node_modules\n' });
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  const seeded = path.join(ws.path, 'node_modules');
  fs.rmSync(seeded, { recursive: true });
  fs.mkdirSync(seeded);
  fs.writeFileSync(path.join(seeded, 'mine.txt'), 'not from the seed\n');

  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /node_modules/.test(error.message));
  const apply = runCli(root, 'apply', 'feat');
  assert.match(apply.stdout, /^ok {5}seed node_modules \(destination exists; a seed never replaces it\)$/m);
  assert.strictEqual(fs.readFileSync(path.join(seeded, 'mine.txt'), 'utf8'), 'not from the seed\n');
});

test('apply seeds only a missing path, skips a missing source, and plans seeds in a dry run', (t) => {
  const root = makeProject(t, { workler: 'seed node_modules\nseed cache\n' });
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.deepStrictEqual(
    ws.rules.results.map((result) => [result.targetPath, result.status]),
    [['node_modules', 'applied'], ['cache', 'skipped']],
  );
  assert.ok(!fs.existsSync(path.join(ws.path, 'cache')));

  fs.mkdirSync(path.join(root, 'cache'));
  fs.writeFileSync(path.join(root, 'cache', 'data.bin'), 'cached\n');
  const plan = ok(runCli(root, 'apply', 'feat', '--dry-run'));
  assert.match(plan.stdout, /^would {2}seed cache -> .*cache$/m);
  assert.match(plan.stdout, /^ok {5}seed node_modules \(already seeded\)$/m);
  assert.ok(!fs.existsSync(path.join(ws.path, 'cache')));

  assert.match(ok(runCli(root, 'apply', 'feat')).stdout, /^seeded cache \((?:cloned|copied: [^)]+)\)$/m);
  assert.deepStrictEqual(seedOutputs(ws.path).sort(), ['cache', 'node_modules']);

  fs.rmSync(path.join(ws.path, 'node_modules'), { recursive: true });
  assert.match(runCli(root, 'apply', 'feat').stdout, /^seeded node_modules /m, 'a seed whose path was deleted is filled again');
  assert.deepStrictEqual(fs.readdirSync(ws.path).filter((name) => name.startsWith('.workler-')), []);
});

test('a project group seeds into members and into the group folder, and remove accepts both after changes', (t) => {
  const root = makeGroup(t, { projects: ['api'], rules: { api: 'seed node_modules\n' }, groupRules: 'seed shared-cache\n' });
  fs.mkdirSync(path.join(root, 'shared-cache'));
  fs.writeFileSync(path.join(root, 'shared-cache', 'data.txt'), 'group data\n');

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.strictEqual(ws.rules.results[0].status, 'applied');
  assert.strictEqual(ws.projects[0].rules.results[0].status, 'applied');
  installLike(path.join(member(ws.path, 'api'), 'node_modules'));
  fs.writeFileSync(path.join(ws.path, 'shared-cache', 'more.txt'), 'grown in the workspace\n');

  const record = JSON.parse(fs.readFileSync(path.join(ws.path, '.workler-setup.json'), 'utf8'));
  assert.deepStrictEqual(record.setupOutput, []);
  assert.deepStrictEqual(recordedPaths(record.seedOutput), ['shared-cache']);
  assert.deepStrictEqual(seedOutputs(member(ws.path, 'api')), ['node_modules']);
  assert.strictEqual(api.listWorkspaces(root).find((entry) => entry.name === 'feat').clean, true);
  assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
});

test('copy and seed keep read-only folders and remove deletes them', { skip: process.platform === 'win32' && 'POSIX folder modes' }, (t) => {
  const root = makeProject(t, { workler: 'copy tools\nseed store\n' });
  const folders = ['tools', 'store', path.join('store', 'mod')];
  fs.mkdirSync(path.join(root, 'tools'));
  fs.writeFileSync(path.join(root, 'tools', 'file.txt'), 'tools\n');
  fs.mkdirSync(path.join(root, 'store', 'mod'), { recursive: true });
  fs.writeFileSync(path.join(root, 'store', 'mod', 'a.go'), 'package a\n');
  for (const folder of folders) fs.chmodSync(path.join(root, folder), 0o555);
  try {
    const ws = api.createWorkspace(root, { name: 'feat', setup: false });
    assert.deepStrictEqual(ws.rules.results.map((result) => result.status), ['applied', 'applied']);
    for (const folder of folders) {
      assert.strictEqual(fs.statSync(path.join(ws.path, folder)).mode & 0o777, 0o555, folder);
    }
    assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
    assert.ok(!fs.existsSync(ws.path));
  } finally {
    for (const folder of folders) fs.chmodSync(path.join(root, folder), 0o755);
  }
});

test('a seeded link into the project points into the workspace, and a folder link inside a seed keeps its target', (t) => {
  const outside = makeTempDir(t);
  fs.writeFileSync(path.join(outside, 'shared.txt'), 'shared\n');
  const root = makeProject(t, { workler: 'seed alias\nseed deps\n' });
  const type = process.platform === 'win32' ? 'junction' : undefined;
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.writeFileSync(path.join(root, 'vendor', 'lib.txt'), 'main\n');
  git(root, 'add', 'vendor');
  git(root, 'commit', '-qm', 'vendor');
  fs.symlinkSync(path.join(root, 'vendor'), path.join(root, 'alias'), type);
  fs.mkdirSync(path.join(root, 'deps'));
  fs.symlinkSync(outside, path.join(root, 'deps', 'ext'), type);

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  const alias = path.join(ws.path, 'alias');
  assert.strictEqual(path.resolve(fs.readlinkSync(alias)), path.join(ws.path, 'vendor'));
  fs.writeFileSync(path.join(alias, 'lib.txt'), 'workspace\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'vendor', 'lib.txt'), 'utf8'), 'main\n');

  const ext = path.join(ws.path, 'deps', 'ext');
  assert.ok(fs.lstatSync(ext).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(path.join(ext, 'shared.txt'), 'utf8'), 'shared\n');
});

test('a copied folder that conflicts suggests a seed rule, a copied file does not', (t) => {
  const root = makeProject(t, { workler: 'copy deps\ncopy notes.txt\n' });
  fs.mkdirSync(path.join(root, 'deps'));
  fs.writeFileSync(path.join(root, 'deps', 'pkg.js'), 'v1\n');
  fs.writeFileSync(path.join(root, 'notes.txt'), 'main\n');
  api.createWorkspace(root, { name: 'feat', setup: false });
  const ws = path.join(root, '.workspaces', 'feat');
  fs.writeFileSync(path.join(ws, 'deps', 'pkg.js'), 'v2\n');
  fs.writeFileSync(path.join(ws, 'notes.txt'), 'edited\n');

  const apply = runCli(root, 'apply', 'feat');
  assert.strictEqual(apply.status, 1);
  assert.match(apply.stderr, /cannot copy deps: destination already exists and differs\n.*\n.*\nif the workspace is meant to change deps \(installing dependencies there, say\), change its rule from copy to seed in \.workler: /);
  assert.strictEqual(apply.stderr.match(/from copy to seed/g).length, 1, 'no hint for the copied file');
});
