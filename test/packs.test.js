'use strict';
// `fetch` and `sync` let workspaces share the main project's Git packs through hardlinks.
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, deadPid, git, identify, makeOtherVolumeDir, makeProject, makeTempDir, ok, runCli, spawnCli } = require('./helpers');
const { makeGroup } = require('./group-helpers');

const MARKER = 'workler: shared with the main project\n';

function packDir(repo) {
  return path.join(repo, '.git', 'objects', 'pack');
}

function packs(repo) {
  return fs.readdirSync(packDir(repo)).filter((name) => name.endsWith('.pack')).sort();
}

function inode(file) {
  const stat = fs.statSync(file, { bigint: true });
  return `${stat.dev}:${stat.ino}`;
}

function packObjects(repo, pack) {
  const idx = path.join(packDir(repo), pack.replace(/\.pack$/, '.idx'));
  return execFileSync('git', ['show-index'], { cwd: repo, input: fs.readFileSync(idx), encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ')[1]);
}

// Over fetch.unpackLimit (100 objects), so the receiving side keeps a pack instead of loose objects.
function pushManyObjects(t, remote, label) {
  const other = path.join(makeTempDir(t), 'other');
  git(path.dirname(other), 'clone', '-q', remote, other);
  identify(other);
  const dir = path.join(other, label);
  fs.mkdirSync(dir);
  for (let index = 0; index < 150; index++) {
    fs.writeFileSync(path.join(dir, `file${index}.txt`), crypto.randomBytes(2048).toString('hex'));
  }
  git(other, 'add', '-A');
  git(other, 'commit', '-qm', label);
  git(other, 'push', '-q', 'origin', 'HEAD:main');
}

// A workspace that cannot share packs before its fetch takes a plain `git fetch`, whose automatic maintenance
// detaches and can still be writing in its .git while the test's temporary folder is removed.
function noAutoMaintenance(repo) {
  git(repo, 'config', 'maintenance.auto', 'false');
  git(repo, 'config', 'gc.auto', '0');
}

function projectWithOrigin(t) {
  const root = makeProject(t);
  const remote = addOrigin(t, root);
  git(root, 'gc', '-q');
  return { root, remote };
}

test('fetch shares main\'s packs with a workspace, keeps unmarked clone-time links and drops the workspace\'s own copies', (t) => {
  const { root, remote } = projectWithOrigin(t);
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  // As in a workspace made before Workler marked clone-time packs.
  const [clonePack] = packs(root);
  fs.rmSync(path.join(packDir(ws.path), clonePack.replace(/\.pack$/, '.keep')));
  pushManyObjects(t, remote, 'batch1');

  const fetch = ok(runCli(root, 'fetch'));
  assert.match(fetch.stdout, /^main\s+fetched origin$/m);
  assert.match(fetch.stdout, /^feat\s+fetched origin; shared 1 pack, \d+ (?:kB|MB)$/m);

  const mainPacks = packs(root);
  assert.ok(mainPacks.length >= 2, 'main holds the gc pack and the fetched one');
  for (const pack of mainPacks) {
    const shared = path.join(packDir(ws.path), pack);
    assert.strictEqual(inode(shared), inode(path.join(packDir(root), pack)), `${pack} is the same file in both`);
    if (pack !== clonePack) assert.strictEqual(fs.readFileSync(shared.replace(/\.pack$/, '.keep'), 'utf8'), MARKER);
  }

  const sharedObjects = new Set(mainPacks.flatMap((pack) => packObjects(root, pack)));
  const own = packs(ws.path).filter((pack) => !mainPacks.includes(pack));
  for (const pack of own) {
    assert.deepStrictEqual(packObjects(ws.path, pack).filter((id) => sharedObjects.has(id)), [], 'no duplicate of a shared object');
  }
  assert.strictEqual(git(ws.path, 'rev-parse', 'origin/main'), git(root, 'rev-parse', 'origin/main'));
  git(ws.path, 'fsck', '--full');

  const again = runCli(root, 'fetch');
  assert.match(again.stdout, /^feat\s+fetched origin$/m, 'nothing new to share');

  // Remote-tracking refs never preserve history, so main's own branch must hold what the workspace fetched.
  git(root, 'merge', '-q', '--ff-only', 'origin/main');
  const [info] = api.listWorkspaces(root, { history: true }).filter((entry) => entry.name === 'feat');
  assert.strictEqual(info.history.state, 'safe');
  assert.strictEqual(api.removeWorkspace(root, 'feat').path, ws.path);
  git(root, 'fsck', '--full');
});

test('a workspace keeps its own commits and stash after main gc and after main is deleted', (t) => {
  const { root, remote } = projectWithOrigin(t);
  const target = path.join(fs.realpathSync.native(makeTempDir(t)), 'away');
  const ws = api.createWorkspace(root, { name: 'away', target, setup: false });
  fs.writeFileSync(path.join(ws.path, 'work.txt'), 'committed in the workspace\n');
  identify(ws.path);
  git(ws.path, 'add', 'work.txt');
  git(ws.path, 'commit', '-qm', 'workspace commit');
  const commit = git(ws.path, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(ws.path, 'stashed.txt'), 'stashed\n');
  git(ws.path, 'add', 'stashed.txt');
  git(ws.path, 'stash', '-q');
  const stash = git(ws.path, 'rev-parse', 'stash@{0}');
  pushManyObjects(t, remote, 'batch1');

  const fetch = runCli(root, 'fetch');
  assert.match(fetch.stdout, /^away\s+fetched origin; shared /m);

  // Main repacks everything into a new pack and drops the old ones; the workspace's links keep their data.
  pushManyObjects(t, remote, 'batch2');
  git(root, 'fetch', '-q', 'origin');
  git(root, 'gc', '-q', '--prune=now');
  git(ws.path, 'fsck', '--full');
  const stale = packs(ws.path).filter((pack) => !fs.existsSync(path.join(packDir(root), pack)) && fs.existsSync(path.join(packDir(ws.path), pack.replace(/\.pack$/, '.keep'))));
  assert.ok(stale.length > 0, 'the workspace still shares packs main dropped');

  const refetch = runCli(root, 'fetch');
  assert.match(refetch.stdout, /^away\s+fetched origin; shared 1 pack, .*; stopped sharing \d+ packs? that main no longer has$/m);
  for (const pack of stale) {
    assert.ok(!fs.existsSync(path.join(packDir(ws.path), pack.replace(/\.pack$/, '.keep'))), 'its .keep is gone');
  }

  fs.rmSync(root, { recursive: true, force: true });
  git(ws.path, 'fsck', '--full');
  assert.strictEqual(git(ws.path, 'rev-parse', `${commit}^{commit}`), commit);
  assert.strictEqual(git(ws.path, 'rev-parse', 'stash@{0}'), stash);
  git(ws.path, 'stash', 'apply', '-q');
  assert.strictEqual(fs.readFileSync(path.join(ws.path, 'stashed.txt'), 'utf8').replace(/\r\n/g, '\n'), 'stashed\n');
  git(ws.path, 'cat-file', '-e', 'origin/main:batch2/file0.txt');
});

test('foreign .keep files stay, and partial clones and other volumes are skipped with a note', (t) => {
  const { root, remote } = projectWithOrigin(t);
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  const foreign = path.join(packDir(ws.path), `pack-${'a'.repeat(40)}.keep`);
  fs.writeFileSync(foreign, 'receive-pack 123 on host\n');
  const staleMarked = path.join(packDir(ws.path), `pack-${'b'.repeat(40)}.keep`);
  fs.writeFileSync(staleMarked, MARKER);
  pushManyObjects(t, remote, 'batch1');

  ok(runCli(root, 'fetch'));
  assert.strictEqual(fs.readFileSync(foreign, 'utf8'), 'receive-pack 123 on host\n');
  assert.ok(!fs.existsSync(staleMarked), 'a Workler .keep without a pack in main is dropped');

  const partial = api.createWorkspace(root, { name: 'partial', setup: false });
  git(partial.path, 'config', 'remote.origin.promisor', 'true');
  noAutoMaintenance(partial.path);
  const keeps = (repo) => fs.readdirSync(packDir(repo)).filter((name) => name.endsWith('.keep')).sort();
  const partialKeeps = keeps(partial.path);
  pushManyObjects(t, remote, 'batch2');
  const skipped = ok(runCli(root, 'sync'));
  assert.match(skipped.stdout, /^ {2}partial\s+fetched origin; packs not shared: the workspace is a partial clone$/m);
  assert.match(skipped.stdout, /^ {2}feat\s+fetched origin; shared 1 pack, /m);
  assert.deepStrictEqual(keeps(partial.path), partialKeeps, 'nothing new is linked into a partial clone');

  const folder = makeOtherVolumeDir(t);
  if (folder === undefined) {
    return;
  }
  api.createWorkspace(root, { name: 'far', target: path.join(folder, 'far'), setup: false });
  pushManyObjects(t, remote, 'batch3');
  assert.match(ok(runCli(root, 'fetch')).stdout, /^far\s+fetched origin; packs not shared: the workspace is on another volume$/m);
});

test('a project group shares each member source\'s packs with that member', (t) => {
  const group = makeGroup(t, { projects: ['api'] });
  const source = path.join(group, 'api');
  const remote = addOrigin(t, source);
  git(source, 'gc', '-q');
  const ws = api.createWorkspace(group, { name: 'feat', setup: false });
  pushManyObjects(t, remote, 'batch1');

  const fetch = ok(runCli(group, 'fetch'));
  assert.match(fetch.stdout, /^main\/api\s+fetched origin$/m);
  assert.match(fetch.stdout, /^feat\/api\s+fetched origin; shared \d+ packs?, /m);
  const member = path.join(ws.path, 'api');
  for (const pack of packs(source)) {
    assert.strictEqual(inode(path.join(packDir(member), pack)), inode(path.join(packDir(source), pack)));
  }
  git(member, 'fsck', '--full');

  const own = api.createWorkspace(group, { name: 'own', hardlinks: false, setup: false });
  noAutoMaintenance(path.join(own.path, 'api'));
  assert.deepStrictEqual(ownObjectsRecords(source), [fs.realpathSync.native(path.join(own.path, 'api'))]);
  pushManyObjects(t, remote, 'batch2');
  const second = runCli(group, 'fetch');
  assert.strictEqual(second.status, 0, second.stderr);
  assert.match(second.stdout, /^own\/api\s+fetched origin$/m);
  api.removeWorkspace(group, 'own', { force: true });
  api.createWorkspace(group, { name: 'own', setup: false });
  assert.deepStrictEqual(ownObjectsRecords(source), [], 'a new add at the path resets the record remove left in the source');
});

function ownObjectsRecords(source) {
  const config = fs.readFileSync(path.join(source, '.git', 'config'), 'utf8');
  return [...config.matchAll(/^\[workler-objects "(.*)"\]$/gm)].map((match) => match[1].replace(/\\(.)/g, '$1'));
}

test('add --no-hardlinks gives a workspace its own objects, which fetch never shares, until remove', (t) => {
  const { root, remote } = projectWithOrigin(t);
  // A Workler .keep in the source, as a nested workspace's source has, must not reach the clone.
  const [firstPack] = packs(root);
  fs.writeFileSync(path.join(packDir(root), firstPack.replace(/\.pack$/, '.keep')), MARKER);

  const added = runCli(root, 'add', 'own', '--no-hardlinks', '--no-setup');
  assert.strictEqual(added.status, 0, added.stderr);
  fs.rmSync(path.join(packDir(root), firstPack.replace(/\.pack$/, '.keep')));
  const ws = path.join(root, '.workspaces', 'own');
  noAutoMaintenance(ws);
  assert.deepStrictEqual(ownObjectsRecords(root), [fs.realpathSync.native(ws)]);
  const ownInodes = () => new Set(fs.readdirSync(packDir(ws)).map((name) => inode(path.join(packDir(ws), name))));
  const mainInodes = () => fs.readdirSync(packDir(root)).map((name) => inode(path.join(packDir(root), name)));
  assert.ok(mainInodes().every((id) => !ownInodes().has(id)), 'no pack file is hardlinked with main');
  assert.deepStrictEqual(fs.readdirSync(packDir(ws)).filter((name) => name.endsWith('.keep')), []);

  const moved = api.createWorkspace(root, { name: 'moved', hardlinks: false, setup: false });
  noAutoMaintenance(moved.path);
  fs.renameSync(moved.path, path.join(root, '.workspaces', 'renamed'));
  pushManyObjects(t, remote, 'batch1');
  const fetch = runCli(root, 'fetch');
  assert.strictEqual(fetch.status, 0, fetch.stderr);
  assert.match(fetch.stdout, /^own\s+fetched origin$/m);
  assert.match(fetch.stdout, /^renamed\s+fetched origin$/m);
  assert.ok(mainInodes().every((id) => !ownInodes().has(id)), 'fetch shared nothing');
  git(ws, 'fsck', '--full');

  const removed = runCli(root, 'remove', 'own', '--force');
  assert.strictEqual(removed.status, 0, removed.stderr);
  assert.deepStrictEqual(ownObjectsRecords(root), [fs.realpathSync.native(path.join(root, '.workspaces')) + path.sep + 'moved']);
  const far = api.createWorkspace(root, { name: 'far', target: path.join(root, '.workspaces', 'away', 'far'), hardlinks: false, setup: false });
  assert.ok(ownObjectsRecords(root).includes(far.path));
  fs.rmSync(far.path, { recursive: true, force: true });
  api.removeWorkspace(root, 'far');
  assert.ok(!ownObjectsRecords(root).includes(far.path), 'removing a missing --target workspace drops its record');
  api.createWorkspace(root, { name: 'own', setup: false });
  pushManyObjects(t, remote, 'batch2');
  assert.match(runCli(root, 'fetch').stdout, /^own\s+fetched origin; shared 1 pack, /m);
});

test('add marks clone-time packs, and fetch repairs, retries and holds back as needed', (t) => {
  const { root, remote } = projectWithOrigin(t);
  // Git maintenance running in main while add clones: its lock stays main's and is not copied into the clone.
  const mainLock = path.join(root, '.git', 'objects', 'maintenance.lock');
  fs.writeFileSync(mainLock, '');
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  assert.ok(fs.existsSync(mainLock));
  assert.ok(!fs.existsSync(path.join(ws.path, '.git', 'objects', 'maintenance.lock')));
  fs.rmSync(mainLock);
  for (const pack of packs(root)) {
    assert.strictEqual(fs.readFileSync(path.join(packDir(ws.path), pack.replace(/\.pack$/, '.keep')), 'utf8'), MARKER, 'add marks clone-time hardlinks');
  }

  // A link an interrupted run left without its .idx is redone; a pending repack runs again.
  pushManyObjects(t, remote, 'batch1');
  git(root, 'fetch', '-q', 'origin');
  const [fresh] = packs(root).filter((pack) => !fs.existsSync(path.join(packDir(ws.path), pack)));
  fs.writeFileSync(path.join(packDir(ws.path), fresh.replace(/\.pack$/, '.keep')), MARKER);
  fs.linkSync(path.join(packDir(root), fresh), path.join(packDir(ws.path), fresh));
  git(ws.path, 'config', 'workler.repackPending', 'true');
  const repaired = runCli(root, 'fetch');
  assert.match(repaired.stdout, /^feat\s+fetched origin; shared 1 pack, /m);
  assert.strictEqual(inode(path.join(packDir(ws.path), fresh.replace(/\.pack$/, '.idx'))), inode(path.join(packDir(root), fresh.replace(/\.pack$/, '.idx'))));
  assert.throws(() => git(ws.path, 'config', '--get', 'workler.repackPending'), 'the repack ran');
  git(ws.path, 'fsck', '--full');

  // A lock a Workler process left when it was stopped is cleared.
  const lock = path.join(ws.path, '.git', 'objects', 'maintenance.lock');
  fs.writeFileSync(lock, `workler ${deadPid()} ${os.hostname()}\n`);
  pushManyObjects(t, remote, 'batch1b');
  assert.match(runCli(root, 'fetch').stdout, /^feat\s+fetched origin; shared 1 pack, /m);
  assert.ok(!fs.existsSync(lock));

  // Git's maintenance lock (or a running gc) holds sharing back.
  fs.writeFileSync(lock, '');
  pushManyObjects(t, remote, 'batch2');
  const held = runCli(root, 'fetch');
  assert.match(held.stdout, /^feat\s+fetched origin; packs not shared: Git maintenance is running in the workspace$/m);
  assert.ok(fs.existsSync(lock), 'Git\'s lock is left alone');
});

test('a failed repack says why', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const root = makeProject(t);
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  noAutoMaintenance(ws.path);
  git(ws.path, 'config', 'workler.repackPending', 'true');
  fs.mkdirSync(packDir(ws.path), { recursive: true });
  fs.chmodSync(packDir(ws.path), 0o555);
  const result = runCli(root, 'fetch');
  fs.chmodSync(packDir(ws.path), 0o755);
  assert.match(result.stdout, /^feat\s+.*repack failed \(\S.*\)/m);
});

test('an unreadable pack folder in main releases nothing', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('needs POSIX permissions that apply to this user');
    return;
  }
  const { root, remote } = projectWithOrigin(t);
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  pushManyObjects(t, remote, 'batch1');
  runCli(root, 'fetch');
  const keeps = fs.readdirSync(packDir(ws.path)).filter((name) => name.endsWith('.keep')).sort();
  noAutoMaintenance(ws.path);
  fs.chmodSync(packDir(root), 0o000);
  let fetch;
  try {
    fetch = runCli(root, 'fetch');
  } finally {
    fs.chmodSync(packDir(root), 0o755);
  }
  assert.match(fetch.stdout, /^feat\s+.*packs not shared: main's pack folder cannot be read/m);
  assert.deepStrictEqual(fs.readdirSync(packDir(ws.path)).filter((name) => name.endsWith('.keep')).sort(), keeps);
});

test('only repository config, a partial-clone filter or a promisor pack makes a repository partial', (t) => {
  const { root, remote } = projectWithOrigin(t);
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });
  noAutoMaintenance(ws.path);
  const globalConfig = path.join(makeTempDir(t), 'gitconfig');
  // A config Git cannot read also fails the workspace's own fetch, so the status is only checked where it must pass.
  const fetchWithGlobal = (content, mustPass = true) => {
    fs.writeFileSync(globalConfig, content);
    const result = spawnCli(['fetch'], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig } });
    assert.ok(!mustPass || result.status === 0, result.stderr);
    return result.stdout;
  };

  pushManyObjects(t, remote, 'batch1');
  assert.match(fetchWithGlobal('[extensions]\n\tpartialclone = origin\n[remote "origin"]\n\tpromisor\n'), /^feat\s+fetched origin; shared 1 pack, /m);
  assert.match(fetchWithGlobal('[remote "origin"]\n\tpartialclonefilter = blob:none\n'),
    /^feat\s+fetched origin; packs not shared: main fetches with a partial-clone filter$/m);

  const workspaceLine = (setup) => {
    const configFile = path.join(ws.path, '.git', 'config');
    const saved = fs.readFileSync(configFile);
    const undo = setup();
    try {
      return /^feat\s+(.*)$/m.exec(fetchWithGlobal('', false))[1];
    } finally {
      fs.writeFileSync(configFile, saved);
      if (typeof undo === 'function') undo();
    }
  };
  assert.match(workspaceLine(() => git(ws.path, 'config', 'extensions.partialclone', '')), /packs not shared: the workspace is a partial clone$/);
  assert.match(workspaceLine(() => {
    git(ws.path, 'config', '--add', 'remote.origin.promisor', 'true');
    git(ws.path, 'config', '--add', 'remote.origin.promisor', 'false');
  }), /packs not shared: the workspace is a partial clone$/);
  assert.match(workspaceLine(() => git(ws.path, 'config', 'remote.elsewhere.promisor', 'maybe')),
    /packs not shared: the workspace has Git config that cannot be read/);
  const promisorFile = path.join(packDir(ws.path), `pack-${'c'.repeat(40)}.promisor`);
  assert.match(workspaceLine(() => {
    fs.writeFileSync(promisorFile, '');
    return () => fs.rmSync(promisorFile);
  }), /packs not shared: the workspace is a partial clone$/);
});

for (const extension of ['.pack', '.idx']) {
  test(`fetch never replaces a workspace's own objects with a damaged ${extension} of main`, (t) => {
    const { root, remote } = projectWithOrigin(t);
    const ws = api.createWorkspace(root, { name: 'feat', setup: false }).path;
    noAutoMaintenance(ws);
    pushManyObjects(t, remote, 'batch1');
    git(ws, 'fetch', '-q', 'origin');
    // Main gets both batches in one pack, so the workspace holds batch1 only in a pack of its own.
    pushManyObjects(t, remote, 'batch2');
    const before = packs(root);
    git(root, 'fetch', '-q', 'origin');
    const [fresh] = packs(root).filter((pack) => !before.includes(pack));
    const file = path.join(packDir(root), fresh.replace(/\.pack$/, extension));
    const intact = fs.readFileSync(file);
    const damaged = Buffer.from(intact);
    damaged[Math.floor(damaged.length / 2)] ^= 0xff;
    fs.rmSync(file);
    fs.writeFileSync(file, damaged);

    const result = runCli(root, 'fetch');
    git(ws, 'fsck', '--full');
    assert.match(result.stdout, /^feat\s.*packs not shared: main's pack [0-9a-f]{12} is damaged; run "git fsck" in main$/m);

    fs.rmSync(file);
    fs.writeFileSync(file, intact);
    assert.match(ok(runCli(root, 'fetch')).stdout, /^feat\s.*shared 1 pack, /m);
    git(ws, 'fsck', '--full');
  });
}
