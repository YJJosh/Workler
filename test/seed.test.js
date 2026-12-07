'use strict';
// `seed <path>`: copied once into a missing path, then the workspace's own data that remove does not count.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeTempDir, recordedPaths, runCli } = require('./helpers');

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
const setupOutputs = (repo) => recorded(repo, 'workler.setupOutput');

test('add seeds a path, setup --if-missing then skips it, and remove still succeeds after an install changed it', (t) => {
  const marker = 'setup-ran.txt';
  const root = makeProject(t, {
    workler: `seed node_modules\ncopy .env\nsetup --if-missing node_modules ${NODE} -e "require('fs').writeFileSync('${marker}', '')"\n`,
  });

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 0, add.stderr);
  assert.match(add.stdout, /^seeded node_modules \((?:cloned|copied: [^)]+)\)$/m);
  assert.match(add.stdout, /^skip {3}setup .* \(node_modules exists\)$/m);
  const ws = path.join(root, '.workspaces', 'feat');
  assert.ok(!fs.existsSync(path.join(ws, marker)), 'the guarded install must not run over a seed');
  assert.strictEqual(fs.readFileSync(path.join(ws, 'node_modules', 'marker.txt'), 'utf8'), 'marker\n');
  assert.deepStrictEqual(seedOutputs(ws), ['node_modules']);
  assert.deepStrictEqual(setupOutputs(ws), [], 'a seed is not a setup output');

  installLike(path.join(ws, 'node_modules'));
  assert.strictEqual(fs.readFileSync(path.join(root, 'node_modules', 'marker.txt'), 'utf8'), 'marker\n');
  const [info] = api.listWorkspaces(root).filter((entry) => entry.name === 'feat');
  assert.strictEqual(info.clean, true, 'a changed seed is not local data');

  const apply = runCli(root, 'apply', 'feat', '--force');
  assert.strictEqual(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /^ok {5}seed node_modules \(already seeded\)$/m);
  assert.strictEqual(fs.readFileSync(path.join(ws, 'node_modules', 'marker.txt'), 'utf8'), 'rewritten by install\n');

  const remove = runCli(root, 'remove', 'feat');
  assert.strictEqual(remove.status, 0, remove.stderr);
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
  const plan = runCli(root, 'apply', 'feat', '--dry-run');
  assert.strictEqual(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /^would {2}seed cache -> .*cache$/m);
  assert.match(plan.stdout, /^ok {5}seed node_modules \(already seeded\)$/m);
  assert.ok(!fs.existsSync(path.join(ws.path, 'cache')));

  const apply = runCli(root, 'apply', 'feat');
  assert.strictEqual(apply.status, 0, apply.stderr);
  assert.match(apply.stdout, /^seeded cache \((?:cloned|copied: [^)]+)\)$/m);
  assert.deepStrictEqual(seedOutputs(ws.path).sort(), ['cache', 'node_modules']);

  fs.rmSync(path.join(ws.path, 'node_modules'), { recursive: true });
  const refill = runCli(root, 'apply', 'feat');
  assert.match(refill.stdout, /^seeded node_modules /m, 'a seed whose path was deleted is filled again');
  assert.deepStrictEqual(fs.readdirSync(ws.path).filter((name) => name.startsWith('.workler-')), []);
});

test('seed paths follow the same parsing rules as copy', (t) => {
  const root = makeProject(t, { workler: 'seed "node modules"\ncopy node modules/inner\n' });
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', setup: false }),
    (error) => error.code === 'CONFIG_INVALID' && /rule path overlaps an earlier rule/.test(error.message),
  );
  fs.writeFileSync(path.join(root, '.workler'), 'seed\n');
  assert.throws(
    () => api.createWorkspace(root, { name: 'x', setup: false }),
    (error) => error.code === 'CONFIG_INVALID' && /missing path after "seed"/.test(error.message),
  );
  fs.writeFileSync(path.join(root, '.workler'), 'seed ../outside\n');
  assert.throws(() => api.createWorkspace(root, { name: 'x', setup: false }), (error) => error.code === 'CONFIG_INVALID');
});

test('a project group seeds into members and into the group folder, and remove accepts both after changes', (t) => {
  const candidate = path.join(makeTempDir(t, 'workler-group-'), 'root');
  fs.mkdirSync(candidate);
  const root = fs.realpathSync.native(candidate);
  const api1 = path.join(root, 'api');
  fs.mkdirSync(api1);
  git(api1, 'init', '-q', '-b', 'main');
  git(api1, 'config', 'user.email', 'test@example.invalid');
  git(api1, 'config', 'user.name', 'workler tests');
  fs.writeFileSync(path.join(api1, '.workler'), 'seed node_modules\n');
  git(api1, 'add', '-A');
  git(api1, 'commit', '-qm', 'init');
  fs.mkdirSync(path.join(api1, 'node_modules'));
  fs.writeFileSync(path.join(api1, 'node_modules', 'marker.txt'), 'marker\n');
  fs.writeFileSync(path.join(root, '.workler'), 'project api\nseed shared-cache\n');
  fs.mkdirSync(path.join(root, 'shared-cache'));
  fs.writeFileSync(path.join(root, 'shared-cache', 'data.txt'), 'group data\n');

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.strictEqual(ws.rules.results[0].status, 'applied');
  assert.strictEqual(ws.projects[0].rules.results[0].status, 'applied');
  const memberModules = path.join(ws.path, 'api', 'node_modules');
  installLike(memberModules);
  fs.writeFileSync(path.join(ws.path, 'shared-cache', 'more.txt'), 'grown in the workspace\n');

  const record = JSON.parse(fs.readFileSync(path.join(ws.path, '.workler-setup.json'), 'utf8'));
  assert.deepStrictEqual(record.setupOutput, []);
  assert.deepStrictEqual(recordedPaths(record.seedOutput), ['shared-cache']);
  assert.deepStrictEqual(seedOutputs(path.join(ws.path, 'api')), ['node_modules']);
  const [info] = api.listWorkspaces(root).filter((entry) => entry.name === 'feat');
  assert.strictEqual(info.clean, true);
  assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
});

test('a setup guard never vouches for a seed whose line was removed', (t) => {
  const root = makeProject(t, { workler: 'seed node_modules\nsetup --if-missing node_modules npm install\n' });
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  fs.writeFileSync(path.join(root, '.workler'), 'setup --if-missing node_modules npm install\n');
  fs.writeFileSync(path.join(ws.path, 'node_modules', 'notes.txt'), 'mine\n');
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /node_modules/.test(error.message));
});

test('a seed whose source is an absolute link into the project points at the workspace', (t) => {
  const root = makeProject(t, { workler: 'seed deps\n' });
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.writeFileSync(path.join(root, 'vendor', 'lib.txt'), 'main\n');
  git(root, 'add', 'vendor');
  git(root, 'commit', '-qm', 'vendor');
  try {
    fs.symlinkSync(path.join(root, 'vendor'), path.join(root, 'deps'), process.platform === 'win32' ? 'junction' : undefined);
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('creating a symlink is unavailable on this Windows host');
      return;
    }
    throw error;
  }
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  const link = path.join(ws.path, 'deps');
  assert.strictEqual(path.resolve(fs.readlinkSync(link)), path.join(ws.path, 'vendor'));
  fs.writeFileSync(path.join(link, 'lib.txt'), 'workspace\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'vendor', 'lib.txt'), 'utf8'), 'main\n');
});

test('remove deletes a workspace whose seed holds read-only folders', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX folder modes');
    return;
  }
  const root = makeProject(t, { workler: 'seed gocache\n' });
  const locked = path.join(root, 'gocache', 'mod');
  fs.mkdirSync(locked, { recursive: true });
  fs.writeFileSync(path.join(locked, 'a.go'), 'package a\n');
  fs.chmodSync(locked, 0o555);
  try {
    const ws = api.createWorkspace(root, { name: 'feat', setup: false });
    assert.strictEqual(fs.statSync(path.join(ws.path, 'gocache', 'mod')).mode & 0o777, 0o555);
    assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
    assert.ok(!fs.existsSync(ws.path));
  } finally {
    fs.chmodSync(locked, 0o755);
  }
});

test('copy and seed work when the copied folder itself is read-only', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX folder modes');
    return;
  }
  const root = makeProject(t, { workler: 'copy tools\nseed store\n' });
  for (const name of ['tools', 'store']) {
    fs.mkdirSync(path.join(root, name));
    fs.writeFileSync(path.join(root, name, 'file.txt'), `${name}\n`);
    fs.chmodSync(path.join(root, name), 0o555);
  }
  try {
    const ws = api.createWorkspace(root, { name: 'feat', setup: false });
    assert.deepStrictEqual(ws.rules.results.map((result) => result.status), ['applied', 'applied']);
    for (const name of ['tools', 'store']) {
      assert.strictEqual(fs.statSync(path.join(ws.path, name)).mode & 0o777, 0o555, name);
    }
    assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
  } finally {
    for (const name of ['tools', 'store']) {
      fs.chmodSync(path.join(root, name), 0o755);
    }
  }
});

test('a seeded folder keeps a folder link (a Windows junction) pointing where it pointed', (t) => {
  const outside = makeTempDir(t);
  fs.writeFileSync(path.join(outside, 'shared.txt'), 'shared\n');
  const root = makeProject(t, { workler: 'seed deps\n' });
  fs.mkdirSync(path.join(root, 'deps'));
  fs.symlinkSync(outside, path.join(root, 'deps', 'ext'), process.platform === 'win32' ? 'junction' : undefined);

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  const link = path.join(ws.path, 'deps', 'ext');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(path.join(link, 'shared.txt'), 'utf8'), 'shared\n');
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
