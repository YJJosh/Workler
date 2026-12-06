'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeTempDir, ok, runCli } = require('./helpers');

const RULES = 'copy .env\nlink node_modules\n';
// Windows directory links are junctions, which need no Developer Mode.
const DIR_LINK = process.platform === 'win32' ? 'junction' : undefined;

function isRealDirectory(target) {
  return fs.lstatSync(target).isDirectory();
}

// False when Windows refuses file symlinks (no Developer Mode).
function fileSymlink(target, link) {
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') return false;
    throw error;
  }
}

function commitPackage(root) {
  fs.mkdirSync(path.join(root, 'packages', 'shared'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages', 'shared', 'index.js'), 'main\n');
  git(root, 'add', 'packages');
  git(root, 'commit', '-qm', 'package');
}

test('copyLinks copies link rules and records the mode, and add --copy-links plans and makes copies', (t) => {
  const root = makeProject(t, { workler: RULES });
  const ws = api.createWorkspace(root, { name: 'solo', copyLinks: true });
  assert.strictEqual(ws.copyLinks, true);
  assert.deepStrictEqual(
    ws.rules.results.map((r) => [r.action, r.targetPath, r.status, r.copiedLink === true]),
    [['copy', '.env', 'applied', false], ['link', 'node_modules', 'applied', true]],
  );
  const copied = path.join(ws.path, 'node_modules');
  assert.ok(isRealDirectory(copied), 'a copied link must not be a symlink');
  assert.strictEqual(fs.readFileSync(path.join(copied, 'marker.txt'), 'utf8'), 'marker\n');
  assert.strictEqual(git(ws.path, 'config', '--get', 'workler.copyLinks'), 'true');
  fs.writeFileSync(path.join(copied, 'marker.txt'), 'workspace only\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'node_modules', 'marker.txt'), 'utf8'), 'marker\n');
  assert.throws(
    () => api.createWorkspace(root, { name: 'bad', copyLinks: 'yes' }),
    (e) => e.code === 'INVALID_OPTIONS' && /copyLinks must be a boolean/.test(e.message),
  );

  assert.match(ok(runCli(root, 'add', 'cli', '--copy-links', '--dry-run')).stdout, /would {2}copy node_modules/);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'cli')));
  ok(runCli(root, 'add', 'cli', '--copy-links'));
  assert.ok(isRealDirectory(path.join(root, '.workspaces', 'cli', 'node_modules')));
});

test('apply --copy-links converts a linked workspace without --force and the mode sticks, and --no-copy-links returns to links', (t) => {
  const root = makeProject(t, { workler: RULES });
  const ws = api.createWorkspace(root, { name: 'feat' });
  const destination = path.join(ws.path, 'node_modules');
  assert.ok(fs.lstatSync(destination).isSymbolicLink());

  const plan = ok(runCli(root, 'apply', 'feat', '--copy-links', '--dry-run'));
  assert.match(plan.stdout, /would {2}copy node_modules .*\(replacing existing symlink to the source\)/);
  assert.ok(fs.lstatSync(destination).isSymbolicLink(), 'dry-run must not convert');
  assert.throws(() => git(ws.path, 'config', '--get', 'workler.copyLinks'), 'dry-run must not record the mode');

  const convert = ok(runCli(root, 'apply', 'feat', '--copy-links'));
  assert.match(convert.stdout, /\(link rule, copied instead\) \(replaced existing symlink to the source\)$/m);
  assert.ok(isRealDirectory(destination));
  assert.strictEqual(fs.readFileSync(path.join(destination, 'marker.txt'), 'utf8'), 'marker\n');
  assert.ok(fs.existsSync(path.join(root, 'node_modules', 'marker.txt')), 'the source must survive the conversion');
  assert.deepStrictEqual(fs.readdirSync(ws.path).filter((name) => name.startsWith('.workler-')), [], 'no staging entries are left');
  assert.match(ok(runCli(root, 'apply', '--all')).stdout, /^ok {5}link node_modules \(destination matches source\)$/m);
  assert.ok(isRealDirectory(destination));

  const both = runCli(root, 'apply', 'feat', '--copy-links', '--no-copy-links');
  assert.strictEqual(both.status, 1);
  assert.match(both.stderr, /cannot combine --copy-links with --no-copy-links/);
  const refused = runCli(root, 'apply', 'feat', '--no-copy-links');
  assert.strictEqual(refused.status, 1);
  assert.match(refused.stderr, /cannot link node_modules: destination already exists/);
  assert.ok(isRealDirectory(destination));
  const forced = ok(runCli(root, 'apply', 'feat', '--no-copy-links', '--force'));
  assert.match(forced.stdout, /^linked node_modules \(replaced existing directory\)$/m);
  assert.ok(fs.lstatSync(destination).isSymbolicLink());
  assert.throws(() => git(ws.path, 'config', '--get', 'workler.copyLinks'));
});

test('apply --copy-links still needs --force for destinations holding other data', (t) => {
  const root = makeProject(t, { workler: 'link node_modules\n' });
  const ws = api.createWorkspace(root, { name: 'feat' });
  const destination = path.join(ws.path, 'node_modules');
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination);
  fs.writeFileSync(path.join(destination, 'local.txt'), 'local work\n');

  const refused = runCli(root, 'apply', 'feat', '--copy-links');
  assert.strictEqual(refused.status, 1);
  assert.match(refused.stderr, /cannot link node_modules: destination already exists and differs/);
  assert.strictEqual(fs.readFileSync(path.join(destination, 'local.txt'), 'utf8'), 'local work\n');

  const forced = ok(runCli(root, 'apply', 'feat', '--force'));
  assert.match(forced.stdout, /^copied node_modules .*\(replaced existing directory\)$/m, 'the refused run already recorded the mode');
  assert.ok(!fs.existsSync(path.join(destination, 'local.txt')));
});

test('copied links rebase absolute symlinks that point inside the tree', (t) => {
  const root = makeProject(t, { workler: 'link node_modules\n' });
  const modules = path.join(root, 'node_modules');
  const outside = path.join(makeTempDir(t), 'elsewhere.txt');
  fs.writeFileSync(outside, 'not in the project\n');
  fs.mkdirSync(path.join(modules, 'pkg'));
  fs.writeFileSync(path.join(modules, 'pkg', 'index.js'), 'original\n');
  fs.mkdirSync(path.join(modules, '.bin'));
  try {
    fs.symlinkSync(path.join(modules, 'pkg', 'index.js'), path.join(modules, '.bin', 'pkg'));
    fs.symlinkSync(path.join(modules, 'pkg'), path.join(modules, 'alias'));
    fs.symlinkSync(outside, path.join(modules, 'outside'));
    fs.symlinkSync(path.join(root, 'README.md'), path.join(modules, 'readme'));
  } catch (error) {
    if (process.platform === 'win32' && error.code === 'EPERM') {
      t.skip('creating a symlink is unavailable on this Windows host');
      return;
    }
    throw error;
  }

  const assertIndependent = (ws, label) => {
    const copied = path.join(ws.path, 'node_modules');
    assert.strictEqual(
      fs.realpathSync(path.join(copied, '.bin', 'pkg')),
      fs.realpathSync(path.join(copied, 'pkg', 'index.js')),
      `${label}: a file link must resolve inside the copy`,
    );
    assert.strictEqual(
      fs.realpathSync(path.join(copied, 'alias')),
      fs.realpathSync(path.join(copied, 'pkg')),
      `${label}: a directory link must resolve inside the copy`,
    );
    assert.strictEqual(fs.readlinkSync(path.join(copied, 'outside')), outside, `${label}: links out of the project stay verbatim`);
    assert.strictEqual(fs.readlinkSync(path.join(copied, 'readme')), path.join(ws.path, 'README.md'), `${label}: links into the project follow it`);

    fs.writeFileSync(path.join(copied, 'alias', 'index.js'), 'changed in workspace\n');
    assert.strictEqual(fs.readFileSync(path.join(modules, 'pkg', 'index.js'), 'utf8'), 'original\n', label);
    fs.writeFileSync(path.join(copied, 'alias', 'index.js'), 'original\n');

    const again = ok(runCli(root, 'apply', ws.name));
    assert.match(again.stdout, /destination matches source/, label);
  };

  assertIndependent(api.createWorkspace(root, { name: 'fresh', copyLinks: true }), 'fresh copy');

  // Converting goes through a staged sibling that is renamed into place; the
  // links must follow the tree there rather than name the staging path.
  const linked = api.createWorkspace(root, { name: 'converted' });
  ok(runCli(root, 'apply', 'converted', '--copy-links'));
  assertIndependent(linked, 'converted copy');
});

test('copied links through a symlinked source alias resolve inside the copy, keep outside links and re-aim project links', (t) => {
  const root = makeProject(t, { workler: 'link linked-cache\n' });
  const source = path.join(root, 'linked-cache');
  const actual = path.join(root, 'actual-cache');
  // Similar spellings outside the copied tree but in the project, so they are re-aimed at the workspace.
  const sibling = path.join(root, 'linked-cache-other.txt');
  const siblingDir = path.join(root, '..cache');
  const outside = path.join(makeTempDir(t), 'outside.txt');
  const outsideDir = path.join(path.dirname(outside), 'outside-dir');
  fs.mkdirSync(outsideDir);
  fs.mkdirSync(path.join(actual, 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(actual, '.bin'));
  fs.writeFileSync(path.join(actual, 'pkg', 'index.js'), 'original\n');
  fs.writeFileSync(outside, 'outside\n');
  fs.mkdirSync(siblingDir);
  fs.writeFileSync(sibling, 'sibling\n');
  fs.symlinkSync(actual, source, DIR_LINK);
  fs.symlinkSync(path.join(source, 'pkg'), path.join(actual, 'alias-dir'), DIR_LINK);
  fs.symlinkSync(outsideDir, path.join(actual, 'outside-dir'), DIR_LINK);
  fs.symlinkSync(siblingDir, path.join(actual, 'sibling-dir'), DIR_LINK);
  const fileLinks = fileSymlink(path.join(source, 'pkg', 'index.js'), path.join(actual, '.bin', 'aliased'));
  if (fileLinks) {
    fs.symlinkSync(path.join(actual, 'pkg', 'index.js'), path.join(actual, '.bin', 'canonical'));
    fs.symlinkSync(path.join('..', 'pkg', 'index.js'), path.join(actual, '.bin', 'relative'));
    fs.symlinkSync(outside, path.join(actual, 'outside'));
    fs.symlinkSync(sibling, path.join(actual, 'sibling'));
  }

  const assertIndependent = (ws) => {
    const copied = path.join(ws.path, 'linked-cache');
    const index = path.join(copied, 'pkg', 'index.js');
    assert.ok(isRealDirectory(copied), 'the source alias must become a real directory');
    assert.ok(fs.lstatSync(path.join(copied, 'alias-dir')).isSymbolicLink(), 'a junction must not be flattened');
    assert.strictEqual(fs.realpathSync(path.join(copied, 'alias-dir')), fs.realpathSync(path.join(copied, 'pkg')));
    assert.ok(fs.lstatSync(path.join(copied, 'outside-dir')).isSymbolicLink(), 'external junctions must stay links');
    assert.strictEqual(fs.realpathSync(path.join(copied, 'outside-dir')), fs.realpathSync(outsideDir));
    assert.ok(fs.lstatSync(path.join(copied, 'sibling-dir')).isSymbolicLink(), 'a junction into the project stays a link');
    assert.strictEqual(path.resolve(fs.readlinkSync(path.join(copied, 'sibling-dir'))), path.join(ws.path, '..cache'));
    const through = [path.join('alias-dir', 'index.js')];
    if (fileLinks) {
      for (const name of ['aliased', 'canonical', 'relative']) {
        assert.strictEqual(fs.realpathSync(path.join(copied, '.bin', name)), fs.realpathSync(index), `${ws.name}: ${name} resolves inside the copy`);
      }
      assert.strictEqual(fs.readlinkSync(path.join(copied, '.bin', 'relative')), path.join('..', 'pkg', 'index.js'));
      assert.strictEqual(fs.readlinkSync(path.join(copied, 'outside')), outside);
      assert.strictEqual(fs.readlinkSync(path.join(copied, 'sibling')), path.join(ws.path, 'linked-cache-other.txt'));
      through.push(path.join('.bin', 'aliased'));
    }
    for (const entry of through) {
      fs.writeFileSync(path.join(copied, entry), 'workspace only\n');
      assert.strictEqual(fs.readFileSync(path.join(actual, 'pkg', 'index.js'), 'utf8'), 'original\n');
      assert.strictEqual(fs.readFileSync(index, 'utf8'), 'workspace only\n');
      fs.writeFileSync(index, 'original\n');
    }
    assert.match(ok(runCli(root, 'apply', ws.name)).stdout, /destination matches source/);
  };

  // Converting stages a sibling copy and renames it into place; links must follow the tree there.
  for (const name of ['fresh', 'converted']) {
    const ws = api.createWorkspace(root, { name, copyLinks: name === 'fresh' });
    if (name === 'converted') {
      ok(runCli(root, 'apply', name, '--copy-links'));
    }
    assertIndependent(ws);
    if (!fileLinks) continue;

    // A stale copy whose link still points into the source: same link text, different content.
    const stale = path.join(ws.path, 'linked-cache', '.bin', 'aliased');
    fs.unlinkSync(stale);
    fs.symlinkSync(path.join(source, 'pkg', 'index.js'), stale);
    const refused = runCli(root, 'apply', name);
    assert.strictEqual(refused.status, 1, refused.stdout);
    assert.match(refused.stderr, /contents differ from source/);
    assert.strictEqual(fs.readlinkSync(stale), path.join(source, 'pkg', 'index.js'));
    ok(runCli(root, 'apply', name, '--force'));
    assertIndependent(ws);
  }
});

test('apply --no-copy-links fails when the mode cannot be cleared, not when it is already absent', (t) => {
  const root = makeProject(t, { workler: 'link node_modules\n' });
  const ws = api.createWorkspace(root, { name: 'solo', copyLinks: true });
  const destination = path.join(ws.path, 'node_modules');
  const lock = `${path.resolve(ws.path, git(ws.path, 'rev-parse', '--git-path', 'config'))}.lock`;
  fs.writeFileSync(lock, '');

  const blocked = runCli(root, 'apply', 'solo', '--no-copy-links', '--force');
  assert.strictEqual(blocked.status, 1);
  assert.match(blocked.stderr, /config --local --unset-all workler\.copyLinks failed/);
  assert.ok(isRealDirectory(destination), 'the copies must stay while the mode is still recorded');

  fs.rmSync(lock);
  ok(runCli(root, 'apply', 'solo', '--no-copy-links', '--force'));
  assert.ok(fs.lstatSync(destination).isSymbolicLink());
  ok(runCli(root, 'apply', 'solo', '--no-copy-links'));
});

test('nested workspaces copy through their parents\' links and re-aim links into the main project at themselves', (t) => {
  const root = makeProject(t, { workler: 'link node_modules\n' });
  commitPackage(root);
  fs.symlinkSync(path.join(root, 'packages', 'shared'), path.join(root, 'node_modules', 'shared'), DIR_LINK);
  const one = api.createWorkspace(root, { name: 'one', setup: false });
  assert.ok(fs.lstatSync(path.join(one.path, 'node_modules')).isSymbolicLink());

  const child = api.createWorkspace(one.path, { name: 'child', copyLinks: true, setup: false });
  const copied = path.join(child.path, 'node_modules');
  assert.ok(isRealDirectory(copied), 'copying a symlinked source must yield files, not another link');
  assert.strictEqual(fs.readFileSync(path.join(copied, 'marker.txt'), 'utf8'), 'marker\n');
  const link = path.join(copied, 'shared');
  assert.strictEqual(path.resolve(fs.readlinkSync(link)), fs.realpathSync.native(path.join(child.path, 'packages', 'shared')));
  fs.writeFileSync(path.join(link, 'index.js'), 'child\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'packages', 'shared', 'index.js'), 'utf8'), 'main\n');
  git(child.path, 'checkout', '--', 'packages');
  assert.match(ok(runCli(one.path, 'apply', 'child')).stdout, /^ok {5}link node_modules \(destination matches source\)$/m);

  const two = api.createWorkspace(one.path, { name: 'two', setup: false });
  const three = api.createWorkspace(two.path, { name: 'three', copyLinks: true, setup: false });
  const chained = path.join(three.path, 'node_modules', 'shared');
  assert.strictEqual(path.resolve(fs.readlinkSync(chained)), fs.realpathSync.native(path.join(three.path, 'packages', 'shared')));
});

test('a copied tree re-aims links into the main project at the workspace through any spelling, but not into a workspaces folder', (t) => {
  const root = makeProject(t, { workler: 'copy node_modules\n' });
  commitPackage(root);
  const modules = path.join(root, 'node_modules');
  fs.mkdirSync(path.join(modules, '@scope'));
  fs.mkdirSync(path.join(modules, 'pkg'));
  fs.writeFileSync(path.join(modules, 'pkg', 'index.js'), 'pkg\n');
  // Another way to reach the project, like macOS /var for /private/var.
  const alias = path.join(makeTempDir(t), 'alias');
  fs.symlinkSync(root, alias, DIR_LINK);
  fs.symlinkSync(path.join(root, 'packages', 'shared'), path.join(modules, '@scope', 'shared'), DIR_LINK);
  fs.symlinkSync(path.join(alias, 'packages', 'shared'), path.join(modules, '@scope', 'via-alias'), DIR_LINK);
  // File symlinks need Developer Mode on Windows.
  const fileLinks = process.platform !== 'win32';
  if (fileLinks) {
    fs.symlinkSync(path.join(alias, 'node_modules', 'pkg', 'index.js'), path.join(modules, 'self'));
    fs.symlinkSync(path.join(alias, '.Workspaces', 'other'), path.join(modules, 'elsewhere'));
  }

  const ws = api.createWorkspace(root, { name: 'mono', setup: false });
  for (const name of ['shared', 'via-alias']) {
    const link = path.join(ws.path, 'node_modules', '@scope', name);
    assert.strictEqual(path.resolve(fs.readlinkSync(link)), path.join(ws.path, 'packages', 'shared'), name);
    fs.writeFileSync(path.join(link, 'index.js'), `written through ${name}\n`);
    assert.strictEqual(fs.readFileSync(path.join(root, 'packages', 'shared', 'index.js'), 'utf8'), 'main\n', name);
  }
  git(ws.path, 'checkout', '--', 'packages');
  if (fileLinks) {
    assert.strictEqual(fs.readlinkSync(path.join(ws.path, 'node_modules', 'self')), path.join('pkg', 'index.js'));
    assert.strictEqual(fs.readlinkSync(path.join(ws.path, 'node_modules', 'elsewhere')), path.join(alias, '.Workspaces', 'other'));
  }

  assert.match(ok(runCli(root, 'apply', 'mono')).stdout, /^ok {5}copy node_modules \(destination matches source\)$/m);
  assert.strictEqual(api.removeWorkspace(root, 'mono').path, ws.path, 'the re-aimed copy is still rule output');
});

test('a link to another spelling of the project folder itself is re-aimed at the workspace', (t) => {
  if (process.platform === 'win32') {
    t.skip('file symlinks need Developer Mode on Windows');
    return;
  }
  const root = makeProject(t, { workler: 'seed shortcut\ncopy tools\n' });
  const alias = path.join(makeTempDir(t), 'alias');
  fs.symlinkSync(root, alias);
  fs.symlinkSync(alias, path.join(root, 'shortcut'));
  fs.mkdirSync(path.join(root, 'tools'));
  fs.symlinkSync(alias, path.join(root, 'tools', 'project'));

  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.strictEqual(fs.realpathSync(path.join(ws.path, 'shortcut')), fs.realpathSync(ws.path));
  assert.strictEqual(fs.realpathSync(path.join(ws.path, 'tools', 'project')), fs.realpathSync(ws.path));
  assert.match(runCli(root, 'apply', 'feat').stdout, /^ok {5}copy tools \(destination matches source\)$/m);
  assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path, 'the seeded link keeps its recorded identity');
});

test('copying a link rule whose source leads outside the project keeps links between outside folders', (t) => {
  if (process.platform === 'win32') {
    t.skip('file symlinks need Developer Mode on Windows');
    return;
  }
  const root = makeProject(t, { workler: 'link data\n' });
  const outside = path.join(fs.realpathSync.native(makeTempDir(t)), 'ext');
  fs.mkdirSync(path.join(outside, 'data'), { recursive: true });
  fs.mkdirSync(path.join(outside, 'models'));
  fs.writeFileSync(path.join(outside, 'models', 'v3.bin'), 'model\n');
  fs.symlinkSync(path.join(outside, 'models', 'v3.bin'), path.join(outside, 'data', 'current-model'));
  fs.symlinkSync(path.join(outside, 'data'), path.join(root, 'data'));

  const ws = api.createWorkspace(root, { name: 'feat', copyLinks: true, setup: false });
  assert.strictEqual(fs.readlinkSync(path.join(ws.path, 'data', 'current-model')), path.join(outside, 'models', 'v3.bin'));
  assert.strictEqual(fs.readFileSync(path.join(ws.path, 'data', 'current-model'), 'utf8'), 'model\n');
});

test('apply --all applies every rule it can in every workspace and reports all conflicts together', (t) => {
  const root = makeProject(t, { workler: 'copy .env\ncopy b.txt\ncopy c.txt\n' });
  fs.writeFileSync(path.join(root, 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(root, 'c.txt'), 'c\n');
  const first = api.createWorkspace(root, { name: 'a-first' });
  const second = api.createWorkspace(root, { name: 'b-second' });
  fs.writeFileSync(path.join(first.path, '.env'), 'mine\n');
  fs.writeFileSync(path.join(first.path, 'b.txt'), 'mine too\n');
  for (const ws of [first, second]) fs.rmSync(path.join(ws.path, 'c.txt'));

  const result = runCli(root, 'apply', '--all');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /cannot copy \.env/);
  assert.match(result.stderr, /cannot copy b\.txt/);
  assert.match(result.stderr, /rule conflicts in 1 place; the other rules were applied/);
  assert.strictEqual(fs.readFileSync(path.join(first.path, '.env'), 'utf8'), 'mine\n');
  for (const ws of [first, second]) assert.strictEqual(fs.readFileSync(path.join(ws.path, 'c.txt'), 'utf8'), 'c\n', ws.name);
});

test('createWorkspace keeps every rule conflict in its error details', (t) => {
  const root = makeProject(t, { workler: 'copy a.txt\ncopy b.txt\n' });
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, name), 'committed\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'tracked copies');
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, name), 'changed\n');
  assert.throws(
    () => api.createWorkspace(root, { name: 'two' }),
    (error) => error.code === 'SETUP_FAILED' && Array.isArray(error.details.conflicts) && error.details.conflicts.length === 2,
  );
});
