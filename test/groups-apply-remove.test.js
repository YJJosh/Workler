'use strict';
// Project groups (see groups.test.js).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, runCli } = require('./helpers');
const { hold, makeGroup, makeRepoAt, member, refs, workspaceDir } = require('./group-helpers');

// --- the three levels ----------------------------------------------------

test('a project keeps its own workspaces; they are never part of a group workspace', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const source = member(root, 'projects/api');

  const fix = api.createWorkspace(source, { name: 'fix' });
  assert.strictEqual(fix.path, path.join(source, '.workspaces', 'fix'));
  assert.strictEqual(api.inspectProject(fix.path).parent, source);
  assert.strictEqual(api.inspectProject(fix.path).memberOf, undefined);
  assert.deepStrictEqual(api.listWorkspaces(source).map((info) => info.name), ['main', 'fix']);

  const feat = api.createWorkspace(root, { name: 'feat' });
  assert.strictEqual(fs.existsSync(path.join(feat.path, 'projects', 'api', '.workspaces')), false);
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main', 'feat']);
  assert.deepStrictEqual(api.listWorkspaces(source).map((info) => info.name), ['main', 'fix']);
});

test('a member clone is a project of its own that can host nested workspaces', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  const source = member(root, 'projects/api');

  assert.strictEqual(api.findWorklerRoot(clone), clone);
  const inside = path.join(clone, 'src');
  fs.mkdirSync(inside);
  assert.strictEqual(api.findWorklerRoot(inside), clone);

  const info = api.inspectProject(clone);
  assert.strictEqual(info.marked, true);
  assert.strictEqual(info.isGroup, false);
  assert.strictEqual(info.parent, source);
  assert.deepStrictEqual(info.memberOf, { group: root, workspace: 'feat', project: 'projects/api' });

  const sub = api.createWorkspace(clone, { name: 'sub' });
  assert.strictEqual(sub.path, path.join(clone, '.workspaces', 'sub'));
  assert.strictEqual(sub.branch, 'sub');
  assert.strictEqual(git(sub.path, 'config', '--get', 'workler.root'), clone);
  // Git config is not cloned, so the nested workspace is not a group member.
  assert.throws(() => git(sub.path, 'config', '--get', 'workler.group'));
  assert.strictEqual(api.inspectProject(sub.path).parent, clone);
  assert.strictEqual(api.inspectProject(sub.path).memberOf, undefined);
  const link = path.join(sub.path, 'node_modules');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(path.resolve(path.dirname(link), fs.readlinkSync(link)), path.join(clone, 'node_modules'));

  assert.deepStrictEqual(api.listWorkspaces(clone).map((item) => item.name), ['main', 'sub']);
  assert.deepStrictEqual(api.listWorkspaces(root).map((item) => item.name), ['main', 'feat']);
  assert.strictEqual(api.listWorkspaces(root)[1].clean, false);
});

test('a group workspace is a group root of its own: nested group workspaces', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  assert.strictEqual(api.findWorklerRoot(feat), feat);
  assert.strictEqual(api.findWorklerRoot(path.join(feat, 'projects')), feat);
  const info = api.inspectProject(feat);
  assert.strictEqual(info.isGroup, true);
  assert.deepStrictEqual(info.projects, projects);
  assert.strictEqual(info.parent, root);

  const nested = api.createWorkspace(feat, { name: 'feat2' });
  assert.strictEqual(nested.path, path.join(feat, '.workspaces', 'feat2'));
  assert.strictEqual(nested.branch, 'feat2');
  const nestedClone = member(nested.path, 'projects/api');
  assert.strictEqual(git(nestedClone, 'config', '--get', 'workler.root'), member(feat, 'projects/api'));
  assert.strictEqual(git(nestedClone, 'config', '--get', 'workler.group'), feat);
  assert.strictEqual(api.inspectProject(nestedClone).parent, member(feat, 'projects/api'));
  assert.strictEqual(api.findWorklerRoot(nested.path), nested.path);
  assert.strictEqual(api.inspectProject(nested.path).parent, feat);

  assert.deepStrictEqual(api.listWorkspaces(root).map((item) => item.name), ['main', 'feat']);
  assert.deepStrictEqual(api.listWorkspaces(feat).map((item) => item.name), ['main', 'feat2']);
  assert.strictEqual(api.resolveWorkspacePath(feat, 'feat2/tools'), member(nested.path, 'tools'));

  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /\.workspaces: not part of a declared project/.test(error.message));
  api.removeWorkspace(feat, 'feat2');
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: feat });
});

// --- apply ---------------------------------------------------------------

test('apply refreshes every member from its source repository, then the group rules', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'], rules: { 'projects/api': 'link node_modules\n' }, groupRules: 'copy .env.shared\n' });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const link = path.join(feat, 'projects', 'api', 'node_modules');
  const shared = path.join(feat, '.env.shared');
  const wipe = () => {
    fs.rmSync(link, { force: true });
    fs.rmSync(shared, { force: true });
  };

  wipe();
  const whole = runCli(root, 'apply', 'feat');
  assert.strictEqual(whole.status, 0, whole.stderr);
  assert.match(whole.stdout, /^project projects\/api$/m);
  assert.match(whole.stdout, /^group rules$/m);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.existsSync(shared));

  wipe();
  const one = runCli(root, 'apply', 'feat/projects/api');
  assert.strictEqual(one.status, 0, one.stderr);
  assert.doesNotMatch(one.stdout, /group rules/);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.existsSync(shared), false);

  wipe();
  const inMember = runCli(path.join(feat, 'projects', 'api'), 'apply');
  assert.strictEqual(inMember.status, 0, inMember.stderr);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.existsSync(shared), false);

  wipe();
  const inWorkspace = runCli(feat, 'apply');
  assert.strictEqual(inWorkspace.status, 0, inWorkspace.stderr);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.existsSync(shared));

  wipe();
  const all = runCli(root, 'apply', '--all');
  assert.strictEqual(all.status, 0, all.stderr);
  assert.match(all.stdout, /^applying feat$/m);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.ok(fs.existsSync(shared));

  const dry = runCli(root, 'apply', 'feat', '--dry-run');
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^dry run: nothing will be changed$/m);

  assert.strictEqual(runCli(root, 'apply', 'feat/nope').status, 1);
  assert.match(runCli(root, 'apply', 'feat/nope').stderr, /project not found/);
  assert.strictEqual(runCli(root, 'apply', 'main/projects/api').status, 1);
  assert.strictEqual(runCli(root, 'apply').status, 1);

  fs.rmSync(path.join(feat, 'tools'), { recursive: true });
  const partial = runCli(root, 'apply', 'feat');
  assert.strictEqual(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /^project tools: skipped \(not cloned\)$/m);
  assert.strictEqual(fs.existsSync(path.join(feat, 'tools')), false);
});

test('the group rules keep their own copy-links mode; one member switching its mode does not flip it', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' }, groupRules: 'link shared\n' });
  fs.mkdirSync(path.join(root, 'shared'));
  fs.writeFileSync(path.join(root, 'shared', 'marker.txt'), 'shared\n');
  const feat = api.createWorkspace(root, { name: 'feat', copyLinks: true }).path;
  const clone = member(feat, 'projects/api');
  const groupCopy = path.join(feat, 'shared');
  const memberCopy = path.join(clone, 'node_modules');
  assert.ok(fs.lstatSync(groupCopy).isDirectory(), 'the group link rule is copied');
  assert.ok(fs.lstatSync(memberCopy).isDirectory(), 'the member link rule is copied');
  assert.strictEqual(git(clone, 'config', '--get', 'workler.copyLinks'), 'true');
  assert.strictEqual(git(clone, 'config', '--get', 'workler.groupCopyLinks'), 'true');

  const one = runCli(root, 'apply', 'feat/projects/api', '--no-copy-links', '--force');
  assert.strictEqual(one.status, 0, one.stderr);
  assert.ok(fs.lstatSync(memberCopy).isSymbolicLink());
  assert.throws(() => git(clone, 'config', '--get', 'workler.copyLinks'));
  assert.strictEqual(git(clone, 'config', '--get', 'workler.groupCopyLinks'), 'true');

  const whole = runCli(root, 'apply', 'feat');
  assert.strictEqual(whole.status, 0, whole.stderr);
  assert.match(whole.stdout, /^ok {5}link shared \(destination matches source\)$/m);
  assert.ok(fs.lstatSync(groupCopy).isDirectory());

  const back = runCli(root, 'apply', 'feat', '--no-copy-links', '--force');
  assert.strictEqual(back.status, 0, back.stderr);
  assert.ok(fs.lstatSync(groupCopy).isSymbolicLink());
  assert.throws(() => git(clone, 'config', '--get', 'workler.groupCopyLinks'));
  const again = runCli(root, 'apply', 'feat');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.ok(fs.lstatSync(groupCopy).isSymbolicLink());
});

test('apply records an explicit group copy-links mode even while the group has no rules yet', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  assert.throws(() => git(clone, 'config', '--get', 'workler.groupCopyLinks'));

  const choose = runCli(root, 'apply', 'feat', '--copy-links');
  assert.strictEqual(choose.status, 0, choose.stderr);
  assert.doesNotMatch(choose.stdout, /^group rules$/m);
  assert.strictEqual(git(clone, 'config', '--get', 'workler.groupCopyLinks'), 'true');
  const dry = runCli(root, 'apply', 'feat', '--no-copy-links', '--dry-run');
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.strictEqual(git(clone, 'config', '--get', 'workler.groupCopyLinks'), 'true');

  fs.mkdirSync(path.join(root, 'shared'));
  fs.writeFileSync(path.join(root, 'shared', 'marker.txt'), 'shared\n');
  fs.appendFileSync(path.join(root, '.workler'), 'link shared\n');
  const plain = runCli(root, 'apply', 'feat');
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^group rules$/m);
  const groupCopy = path.join(feat, 'shared');
  assert.ok(fs.lstatSync(groupCopy).isDirectory(), 'the new group link rule is copied, as chosen before');
  assert.strictEqual(fs.readFileSync(path.join(groupCopy, 'marker.txt'), 'utf8'), 'shared\n');
});

// --- remove --------------------------------------------------------------

test('every mutating command inside a member clone takes the group lock first, then its own', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const clone = path.join(api.createWorkspace(root, { name: 'feat' }).path, 'projects', 'api');
  const link = path.join(clone, 'node_modules');
  api.createWorkspace(clone, { name: 'nested' });
  const nested = path.join(clone, '.workspaces', 'nested');
  const nested2 = path.join(clone, '.workspaces', 'nested2');

  // `remove feat` holds only the group's lock while it deletes the clones; without it,
  // remove could pass its clean check and then delete a workspace `add` is still cloning.
  fs.rmSync(link, { force: true });
  let release = hold(root);
  try {
    for (const args of [['apply'], ['add', 'nested2'], ['remove', 'nested'], ['apply', 'nested'], ['apply', '--all'], ['fetch'], ['sync'], ['branch-sync'], ['init']]) {
      const blocked = runCli(clone, ...args);
      assert.strictEqual(blocked.status, 1, `${args.join(' ')} ran: ${blocked.stdout}`);
      assert.match(blocked.stderr, /lock/i, args.join(' '));
    }
    assert.throws(() => api.createWorkspace(clone, { name: 'nested2' }), { code: 'LOCKED' });
    assert.throws(() => api.removeWorkspace(clone, 'nested', { force: true }), { code: 'LOCKED' });
    assert.throws(() => api.initProject(clone), { code: 'LOCKED' });
    assert.strictEqual(fs.existsSync(link), false);
    assert.strictEqual(fs.existsSync(nested2), false, 'nothing was cloned under the held lock');
    assert.ok(fs.existsSync(nested), 'nothing was removed under the held lock');
  } finally {
    release();
  }

  // The source's lock blocks a bare apply too: a `sync` there must not rewrite the rules or
  // link targets while apply reads them.
  release = hold(member(root, 'projects/api'));
  try {
    const blocked = runCli(clone, 'apply');
    assert.strictEqual(blocked.status, 1);
    assert.match(blocked.stderr, /lock/i);
    assert.strictEqual(fs.existsSync(link), false);
  } finally {
    release();
  }

  // The clone's own lock blocks add and remove there, but not a bare apply, which changes
  // the clone, not its .workspaces/.
  release = hold(clone);
  try {
    assert.throws(() => api.createWorkspace(clone, { name: 'nested2' }), { code: 'LOCKED' });
    assert.throws(() => api.removeWorkspace(clone, 'nested', { force: true }), { code: 'LOCKED' });
    const ok = runCli(clone, 'apply');
    assert.strictEqual(ok.status, 0, ok.stderr);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  } finally {
    release();
  }

  api.createWorkspace(clone, { name: 'nested2' });
  api.removeWorkspace(clone, 'nested2', { force: true });
  assert.strictEqual(fs.existsSync(path.join(root, '.workspaces', '.workler.lock')), false);
  assert.strictEqual(fs.existsSync(path.join(clone, '.workspaces', '.workler.lock')), false);
});

test('add inside a group workspace folder (a nested group) takes the outer group lock first', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  // `remove feat` holds only the root's lock while it deletes feat; without it, remove
  // could pass its check and then delete clones a nested `add` is making.
  let release = hold(root);
  try {
    const blocked = runCli(feat, 'add', 'feat2');
    assert.strictEqual(blocked.status, 1, blocked.stdout);
    assert.match(blocked.stderr, /lock/i);
    assert.throws(() => api.createWorkspace(feat, { name: 'feat2' }), { code: 'LOCKED' });
    assert.strictEqual(fs.existsSync(workspaceDir(feat, 'feat2')), false, 'nothing was created under the held lock');
  } finally {
    release();
  }

  release = hold(feat);
  try {
    assert.throws(() => api.createWorkspace(feat, { name: 'feat2' }), { code: 'LOCKED' });
  } finally {
    release();
  }

  // Two levels down, the root's lock still applies.
  const feat2 = api.createWorkspace(feat, { name: 'feat2' }).path;
  release = hold(root);
  try {
    assert.throws(() => api.createWorkspace(feat2, { name: 'feat3' }), { code: 'LOCKED' });
    assert.throws(() => api.removeWorkspace(feat, 'feat2', { force: true }), { code: 'LOCKED' });
    assert.strictEqual(runCli(feat2, 'add', 'feat3').status, 1);
    assert.strictEqual(fs.existsSync(workspaceDir(feat2, 'feat3')), false);
    assert.ok(fs.existsSync(feat2), 'nothing was removed under the held lock');
  } finally {
    release();
  }

  api.createWorkspace(feat2, { name: 'feat3' });
  for (const dir of [root, feat, feat2]) {
    assert.strictEqual(fs.existsSync(path.join(dir, '.workspaces', '.workler.lock')), false, dir);
  }
});

test('fetch, sync, branch-sync, add and apply at a group root hold every usable source repository lock', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'], rules: { 'projects/api': 'link node_modules\n' } });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const source = member(root, 'projects/api');
  const link = path.join(feat, 'projects', 'api', 'node_modules');
  const other = workspaceDir(root, 'other');

  // Stands in for a `sync` inside projects/api: the group commands fetch into and fast-forward
  // that same checkout, and clone or copy files from it.
  fs.rmSync(link, { force: true });
  const release = hold(source);
  try {
    for (const args of [['fetch'], ['sync'], ['branch-sync'], ['apply', 'feat'], ['apply', 'feat/projects/api'], ['apply', '--all'], ['add', 'other']]) {
      const blocked = runCli(root, ...args);
      assert.strictEqual(blocked.status, 1, `${args.join(' ')} ran: ${blocked.stdout}`);
      assert.match(blocked.stderr, /lock/i, args.join(' '));
    }
    assert.strictEqual(fs.existsSync(link), false);
    assert.strictEqual(fs.existsSync(other), false);
    assert.throws(() => api.createWorkspace(root, { name: 'other' }), (error) => error.code === 'LOCKED');
    // Dry runs take no locks.
    const dry = runCli(root, 'apply', 'feat', '--dry-run');
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.doesNotThrow(() => api.planWorkspaceCreation(root, { name: 'other' }));
  } finally {
    release();
  }

  const ok = runCli(root, 'apply', 'feat');
  assert.strictEqual(ok.status, 0, ok.stderr);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(api.createWorkspace(root, { name: 'other' }).path, other);

  // A missing source is skipped, so it must not be locked either: locking would
  // create .workspaces/ there.
  fs.appendFileSync(path.join(root, '.workler'), 'project projects/missing\n');
  // `add` left an empty lock directory in tools; clear it to see `sync` lock it.
  fs.rmSync(path.join(member(root, 'tools'), '.workspaces'), { recursive: true, force: true });
  const synced = runCli(root, 'sync');
  assert.strictEqual(synced.status, 0, synced.stderr);
  for (const dir of ['projects/api', 'tools']) {
    assert.ok(fs.existsSync(path.join(member(root, dir), '.workspaces')), `${dir} was locked`);
  }
  assert.strictEqual(fs.existsSync(member(root, 'projects/missing')), false, 'the missing source was not created by locking');
  assert.match(synced.stdout, /main\/projects\/missing\s+skipped \(broken:/);
  for (const dir of [root, source, member(root, 'tools')]) {
    assert.strictEqual(fs.existsSync(path.join(dir, '.workspaces', '.workler.lock')), false, dir);
  }
});

test('apply on a workspace with no member clone skips the group rules instead of recording nothing', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], groupRules: 'link shared\n' });
  fs.mkdirSync(path.join(root, 'shared'));
  fs.writeFileSync(path.join(root, 'shared', 'x.txt'), 'x\n');
  // What createWorkspace leaves behind when the first member clone fails.
  const feat = workspaceDir(root, 'feat');
  fs.mkdirSync(feat, { recursive: true });
  fs.copyFileSync(path.join(root, '.workler'), path.join(feat, '.workler'));

  // The group's copy-links mode is recorded in the member clones. With none, a copy made
  // now would be forgotten and the next plain apply would report a conflict.
  const explicit = runCli(root, 'apply', 'feat', '--copy-links');
  assert.strictEqual(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stdout, /group rules: skipped \(workspace feat has no member clone; remove it and run add again\)/);
  assert.strictEqual(fs.existsSync(path.join(feat, 'shared')), false);

  const plain = runCli(root, 'apply', 'feat');
  assert.strictEqual(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /group rules: skipped/);
  assert.doesNotMatch(plain.stdout + plain.stderr, /conflict/i);
  assert.strictEqual(fs.existsSync(path.join(feat, 'shared')), false);

  const all = runCli(root, 'apply', '--all');
  assert.strictEqual(all.status, 0, all.stderr);
  assert.match(all.stdout, /group rules: skipped/);
});

test('a repository at a member path that is not the recorded clone counts as local data', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\ncopy .env\n' } });
  api.createWorkspace(root, { name: 'feat' });
  const feat = workspaceDir(root, 'feat');
  const apiMember = member(feat, 'projects/api');
  const sourceApi = member(root, 'projects/api');
  const namespace = api.groupRefNamespace(root).replace(/\/$/, '');

  // An unrelated clean repository: it has a .git directory but none of the identity `add` records.
  fs.rmSync(apiMember, { recursive: true, force: true });
  makeRepoAt(apiMember, { includeWorkler: false });
  git(apiMember, 'checkout', '-qb', 'private');
  const foreignHead = git(apiMember, 'rev-parse', 'HEAD');
  const before = fs.readdirSync(apiMember).sort();

  const listed = api.listWorkspaces(root).find((workspace) => workspace.name === 'feat');
  assert.match(listed.broken, /projects\/api: not the recorded clone of projects\/api/);
  assert.strictEqual(listed.clean, undefined);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 1);
  assert.match(status.stdout, /feat\/projects\/api[^\n]*not the recorded clone of projects\/api/);

  const applied = runCli(root, 'apply', 'feat');
  assert.strictEqual(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /project projects\/api: skipped \(not the recorded clone of projects\/api/);
  assert.deepStrictEqual(fs.readdirSync(apiMember).sort(), before);
  const one = runCli(root, 'apply', 'feat/projects/api');
  assert.strictEqual(one.status, 1);
  assert.match(one.stderr, /not the recorded clone of projects\/api/);

  const synced = runCli(root, 'sync');
  assert.strictEqual(synced.status, 0, synced.stderr);
  assert.match(synced.stdout, /feat\/projects\/api[^\n]*skipped \(broken: not the recorded clone/);
  const mirrored = runCli(root, 'branch-sync');
  assert.strictEqual(mirrored.status, 0, mirrored.stderr);
  assert.deepStrictEqual(refs(sourceApi, namespace), []);
  assert.strictEqual(git(apiMember, 'remote'), '');
  assert.strictEqual(git(apiMember, 'rev-parse', 'HEAD'), foreignHead);

  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/api: not the recorded clone of projects\/api/.test(error.message),
  );
  assert.strictEqual(git(apiMember, 'rev-parse', 'HEAD'), foreignHead);
  api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(fs.existsSync(feat), false);

  // A clone recorded for another workspace is not this one's either.
  api.createWorkspace(root, { name: 'feat' });
  api.createWorkspace(root, { name: 'other' });
  fs.rmSync(apiMember, { recursive: true, force: true });
  fs.renameSync(member(workspaceDir(root, 'other'), 'projects/api'), apiMember);
  assert.match(
    api.listWorkspaces(root).find((workspace) => workspace.name === 'feat').broken,
    /projects\/api: not the recorded clone of projects\/api/,
  );
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY');
});

test('a clone that an interrupted add left unmarked still counts as the member', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'projects/web'] });
  api.createWorkspace(root, { name: 'feat' });
  const feat = workspaceDir(root, 'feat');
  const apiMember = member(feat, 'projects/api');
  const sourceApi = member(root, 'projects/api');
  const featInfo = () => api.listWorkspaces(root).find((workspace) => workspace.name === 'feat');

  // Interrupted between clone and marking: a bare `git clone --local` with no workler.* keys.
  fs.rmSync(apiMember, { recursive: true, force: true });
  git(root, 'clone', '-q', '--local', sourceApi, apiMember);
  assert.doesNotMatch(git(apiMember, 'config', '--local', '--list'), /^workler\./m);
  assert.strictEqual(featInfo().broken, undefined);
  assert.strictEqual(featInfo().projects.find((project) => project.project === 'projects/api').isClone, true);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0);
  assert.doesNotMatch(status.stdout, /broken/);
  const unmarked = api.inspectProject(apiMember);
  assert.deepStrictEqual(unmarked.memberOf, { group: root, workspace: 'feat', project: 'projects/api' });
  assert.strictEqual(unmarked.parent, sourceApi);

  // add marks in this order: workler.root and workler.name, the remotes, workler.group,
  // workler.groupProject. An interruption after any prefix still leaves the member.
  const unset = (repo, ...keys) => keys.forEach((key) => git(repo, 'config', '--unset', key));
  const prefixes = [
    ['root-only', (repo) => unset(repo, 'workler.name', 'workler.group', 'workler.groupProject')],
    ['no-group-marks', (repo) => unset(repo, 'workler.group', 'workler.groupProject')],
    ['no-group-project', (repo) => unset(repo, 'workler.groupProject')],
    // Remotes rewritten (workler-root points at the source), keys not yet written.
    ['remotes-only', (repo) => unset(repo, 'workler.root', 'workler.name', 'workler.group', 'workler.groupProject')],
  ];
  // One workspace goes through every state; its marks are restored between them, and the last state is removed.
  const repo = member(api.createWorkspace(root, { name: 'partial' }).path, 'projects/api');
  const marks = ['workler.root', 'workler.name', 'workler.group', 'workler.groupProject'].map((key) => [key, git(repo, 'config', '--get', key)]);
  for (const [state, interrupt] of prefixes) {
    marks.forEach(([key, value]) => git(repo, 'config', key, value));
    interrupt(repo);
    assert.strictEqual(api.listWorkspaces(root).find((workspace) => workspace.name === 'partial').broken, undefined, state);
    assert.deepStrictEqual(api.inspectProject(repo).memberOf, { group: root, workspace: 'partial', project: 'projects/api' }, state);
  }
  api.removeWorkspace(root, 'partial');

  api.removeWorkspace(root, 'feat');
  assert.strictEqual(fs.existsSync(feat), false);

  // The same unmarked state cloned from the wrong source is not the member.
  api.createWorkspace(root, { name: 'feat' });
  fs.rmSync(apiMember, { recursive: true, force: true });
  git(root, 'clone', '-q', '--local', member(root, 'projects/web'), apiMember);
  assert.match(featInfo().broken, /projects\/api: not the recorded clone of projects\/api/);
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY');
  api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(fs.existsSync(feat), false);
});

test('commands inside a clone that add left unmarked still take the group lock', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const apiMember = member(feat, 'projects/api');
  fs.rmSync(apiMember, { recursive: true, force: true });
  git(root, 'clone', '-q', '--local', member(root, 'projects/api'), apiMember);

  // `remove feat` holds the group's lock; a workspace created in the clone now would
  // be deleted mid-creation.
  const nested = path.join(apiMember, '.workspaces', 'nested');
  const release = hold(root);
  try {
    for (const args of [['add', 'nested'], ['init'], ['apply']]) {
      const blocked = runCli(apiMember, ...args);
      assert.strictEqual(blocked.status, 1, args.join(' '));
      assert.match(blocked.stderr, /lock/i, args.join(' '));
    }
    assert.strictEqual(fs.existsSync(nested), false);
    assert.throws(() => api.createWorkspace(apiMember, { name: 'nested' }), (error) => error.code === 'LOCKED');
    assert.throws(() => api.initProject(apiMember), (error) => error.code === 'LOCKED');
  } finally {
    release();
  }

  api.initProject(apiMember);
  assert.strictEqual(api.createWorkspace(apiMember, { name: 'nested' }).path, nested);
  api.removeWorkspace(apiMember, 'nested', { force: true });
  assert.strictEqual(fs.existsSync(nested), false);
});

test('remove needs every member clean and nothing but members and rule outputs in the workspace folder', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects, rules: { 'projects/api': 'copy .env\n' }, groupRules: 'copy .env.shared\n' });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  assert.ok(fs.existsSync(path.join(feat, '.env.shared')));
  assert.strictEqual(api.listWorkspaces(root).find((entry) => entry.name === 'feat').clean, true);
  fs.writeFileSync(path.join(member(feat, 'projects/api'), 'wip.txt'), 'x\n');
  fs.writeFileSync(path.join(feat, 'notes.txt'), 'x\n');
  assert.strictEqual(api.listWorkspaces(root).find((entry) => entry.name === 'feat').clean, false);
  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) =>
      error.code === 'WORKSPACE_DIRTY' &&
      error.details.reasons.includes('projects/api: uncommitted changes or untracked files') &&
      error.details.reasons.includes('notes.txt: not part of a declared project') &&
      !error.details.reasons.some((reason) => reason.startsWith('.env.shared')) &&
      /Use --force/.test(error.message),
  );
  assert.ok(fs.existsSync(feat));
  const cli = runCli(root, 'remove', 'feat');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /notes\.txt: not part of a declared project/);
  assert.match(cli.stderr, /^ {2}projects\/api: uncommitted changes or untracked files\n {4}untracked: wip\.txt$/m);

  assert.deepStrictEqual(api.removeWorkspace(root, 'feat', { force: true }), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.strictEqual(fs.readFileSync(path.join(root, 'projects', 'api', '.env'), 'utf8'), 'SECRET=1\n');
  assert.strictEqual(fs.readFileSync(path.join(root, '.env.shared'), 'utf8'), 'SHARED=1\n');

  const again = api.createWorkspace(root, { name: 'feat' }).path;
  fs.writeFileSync(path.join(again, 'tools', 'wip.txt'), 'x\n');
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /tools: uncommitted changes/.test(error.message));
  fs.rmSync(path.join(again, 'tools', 'wip.txt'));
  const removed = runCli(root, 'remove', 'feat');
  assert.strictEqual(removed.status, 0, removed.stderr);
  assert.strictEqual(fs.existsSync(again), false);

  assert.throws(() => api.removeWorkspace(root, 'main'), (error) => error.code === 'MAIN_WORKSPACE');
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_NOT_FOUND');
  for (const project of projects) {
    assert.ok(fs.existsSync(path.join(member(root, project), '.git')));
  }
});

test('an edited .workler copy inside a group workspace counts as local data', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const copy = path.join(feat, '.workler');
  const featInfo = () => api.listWorkspaces(root).find((workspace) => workspace.name === 'feat');
  assert.strictEqual(featInfo().clean, true);

  fs.appendFileSync(copy, 'copy .env.feat\n');
  assert.strictEqual(featInfo().clean, false);
  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) =>
      error.code === 'WORKSPACE_DIRTY' &&
      error.details.reasons.length === 1 &&
      /^\.workler: differs from the group's \.workler/.test(error.details.reasons[0]),
  );
  assert.ok(fs.existsSync(copy));
  const cli = runCli(root, 'remove', 'feat');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /\.workler: differs from the group's \.workler/);

  fs.copyFileSync(path.join(root, '.workler'), copy);
  assert.strictEqual(featInfo().clean, true);
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);

  // Editing the group's own .workler after add leaves the copy as add wrote it, which is no local data.
  const again = api.createWorkspace(root, { name: 'feat' }).path;
  fs.appendFileSync(path.join(root, '.workler'), '# group note\n');
  assert.strictEqual(featInfo().clean, true);
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: again });
  assert.strictEqual(fs.existsSync(again), false);

  // Project lines edited in the copy are local data too, even when the edit drops every member that holds the hash.
  const third = api.createWorkspace(root, { name: 'feat' }).path;
  fs.appendFileSync(path.join(third, '.workler'), 'project extra\n');
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /\.workler: differs/.test(error.message));
  const original = fs.readFileSync(path.join(root, '.workler'), 'utf8');
  fs.writeFileSync(path.join(third, '.workler'), original.replace(/^\s*project .*$/gm, '').concat('project scratch\n'));
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY');
});

test('a .workler copy replaced by a symbolic link counts as local data, even when its target matches', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const copy = path.join(feat, '.workler');
  const groupConfig = path.join(root, '.workler');
  const featInfo = () => api.listWorkspaces(root).find((workspace) => workspace.name === 'feat');
  assert.strictEqual(featInfo().clean, true);

  // Byte-identical through the link, but the link itself is the user's.
  fs.rmSync(copy);
  fs.symlinkSync(groupConfig, copy);
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  assert.strictEqual(featInfo().clean, false);
  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) =>
      error.code === 'WORKSPACE_DIRTY' &&
      error.details.reasons.length === 1 &&
      /^\.workler: a symbolic link, not the generated copy/.test(error.details.reasons[0]),
  );
  assert.ok(fs.lstatSync(copy).isSymbolicLink());
  const cli = runCli(root, 'remove', 'feat');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /\.workler: a symbolic link, not the generated copy/);

  // --force deletes the link, never the group's file behind it.
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat', { force: true }), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.ok(fs.existsSync(groupConfig));
  assert.strictEqual(api.inspectProject(root).configError, undefined);
});
