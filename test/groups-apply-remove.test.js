'use strict';
// Project groups (see groups.test.js).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, ok, runCli } = require('./helpers');
const { hold, makeGroup, makeRepoAt, member, refs, workspaceDir } = require('./group-helpers');

function withHeldLock(dir, fn) {
  const release = hold(dir);
  try {
    fn();
  } finally {
    release();
  }
}

function assertBlocked(cwd, commands) {
  for (const args of commands) {
    const blocked = runCli(cwd, ...args);
    assert.strictEqual(blocked.status, 1, `${args.join(' ')} ran: ${blocked.stdout}`);
    assert.match(blocked.stderr, /lock/i, args.join(' '));
  }
}

const info = (root, name) => api.listWorkspaces(root).find((workspace) => workspace.name === name);
const names = (root) => api.listWorkspaces(root).map((workspace) => workspace.name);
const noLockLeft = (dir) => assert.strictEqual(fs.existsSync(path.join(dir, '.workspaces', '.workler.lock')), false, dir);

// --- the three levels ----------------------------------------------------

test('a project keeps its own workspaces, and a member clone is a project of its own that can host nested workspaces', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const source = member(root, 'projects/api');
  const fix = api.createWorkspace(source, { name: 'fix' });
  assert.strictEqual(api.inspectProject(fix.path).memberOf, undefined);

  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  assert.strictEqual(fs.existsSync(path.join(clone, '.workspaces')), false);
  assert.strictEqual(api.findWorklerRoot(clone), clone);
  const cloneInfo = api.inspectProject(clone);
  assert.strictEqual(cloneInfo.parent, source);
  assert.deepStrictEqual(cloneInfo.memberOf, { group: root, workspace: 'feat', project: 'projects/api' });

  const sub = api.createWorkspace(clone, { name: 'sub' });
  assert.strictEqual(sub.path, path.join(clone, '.workspaces', 'sub'));
  // Git config is not cloned, so the nested workspace is not a group member.
  assert.throws(() => git(sub.path, 'config', '--get', 'workler.group'));
  assert.strictEqual(api.inspectProject(sub.path).parent, clone);
  assert.strictEqual(api.inspectProject(sub.path).memberOf, undefined);
  const link = path.join(sub.path, 'node_modules');
  assert.strictEqual(path.resolve(path.dirname(link), fs.readlinkSync(link)), path.join(clone, 'node_modules'));

  assert.deepStrictEqual(names(clone), ['main', 'sub']);
  assert.deepStrictEqual(names(source), ['main', 'fix']);
  assert.deepStrictEqual(names(root), ['main', 'feat']);
  assert.strictEqual(info(root, 'feat').clean, false);
});

test('a group workspace is a group root of its own: nested group workspaces', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  assert.strictEqual(api.findWorklerRoot(path.join(feat, 'projects')), feat);
  assert.deepStrictEqual(api.inspectProject(feat).projects, projects);

  const nested = api.createWorkspace(feat, { name: 'feat2' });
  assert.strictEqual(nested.path, path.join(feat, '.workspaces', 'feat2'));
  const nestedClone = member(nested.path, 'projects/api');
  assert.strictEqual(git(nestedClone, 'config', '--get', 'workler.root'), member(feat, 'projects/api'));
  assert.strictEqual(git(nestedClone, 'config', '--get', 'workler.group'), feat);
  assert.strictEqual(api.inspectProject(nested.path).parent, feat);
  assert.deepStrictEqual(names(root), ['main', 'feat']);
  assert.strictEqual(api.resolveWorkspacePath(feat, 'feat2/tools'), member(nested.path, 'tools'));

  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /\.workspaces: not part of a declared project/.test(error.message));
  api.removeWorkspace(feat, 'feat2');
  api.removeWorkspace(root, 'feat');
  assert.strictEqual(fs.existsSync(feat), false);
});

// --- apply ---------------------------------------------------------------

test('apply refreshes members, then the group rules, and skips missing clones and the group rules of an empty workspace', (t) => {
  const root = makeGroup(t, {
    projects: ['projects/api', 'tools'],
    rules: { 'projects/api': 'link node_modules\n' },
    groupRules: 'copy .env.shared\nlink shared\n',
  });
  fs.mkdirSync(path.join(root, 'shared'));
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  const link = path.join(clone, 'node_modules');
  const shared = path.join(feat, '.env.shared');

  for (const [cwd, args, groupRules] of [
    [root, ['apply', 'feat'], true],
    [root, ['apply', 'feat/projects/api'], false],
    [clone, ['apply'], false],
    [feat, ['apply'], true],
    [root, ['apply', '--all'], true],
  ]) {
    fs.rmSync(link, { force: true });
    fs.rmSync(shared, { force: true });
    ok(runCli(cwd, ...args));
    assert.ok(fs.lstatSync(link).isSymbolicLink(), args.join(' '));
    assert.strictEqual(fs.existsSync(shared), groupRules, args.join(' '));
  }
  assert.match(runCli(root, 'apply', 'feat/nope').stderr, /project not found/);
  assert.strictEqual(runCli(root, 'apply').status, 1);

  fs.rmSync(member(feat, 'tools'), { recursive: true });
  assert.match(ok(runCli(root, 'apply', 'feat')).stdout, /^project tools: skipped \(not cloned\)$/m);

  // The group's copy-links mode is recorded in the member clones. With none, a copy made
  // now would be forgotten and the next plain apply would report a conflict.
  fs.rmSync(path.join(feat, 'projects'), { recursive: true });
  fs.rmSync(path.join(feat, 'shared'));
  const explicit = ok(runCli(root, 'apply', 'feat', '--copy-links'));
  assert.match(explicit.stdout, /group rules: skipped \(workspace feat has no member clone; remove it and run add again\)/);
  const plain = ok(runCli(root, 'apply', 'feat'));
  assert.doesNotMatch(plain.stdout + plain.stderr, /conflict/i);
  ok(runCli(root, 'apply', '--all'));
  assert.strictEqual(fs.existsSync(path.join(feat, 'shared')), false);
});

test('the group rules keep their own copy-links mode, recorded even before the group has rules', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  const groupCopy = path.join(feat, 'shared');
  const memberCopy = path.join(clone, 'node_modules');
  const groupMode = () => git(clone, 'config', '--get', 'workler.groupCopyLinks');

  ok(runCli(root, 'apply', 'feat', '--copy-links'));
  assert.strictEqual(groupMode(), 'true');
  fs.mkdirSync(path.join(root, 'shared'));
  fs.appendFileSync(path.join(root, '.workler'), 'link shared\n');
  ok(runCli(root, 'apply', 'feat'));
  assert.ok(fs.lstatSync(groupCopy).isDirectory(), 'the new group link rule is copied, as chosen before');

  ok(runCli(root, 'apply', 'feat/projects/api', '--no-copy-links', '--force'));
  assert.ok(fs.lstatSync(memberCopy).isSymbolicLink());
  assert.strictEqual(groupMode(), 'true', 'one member switching its mode does not flip the group mode');
  ok(runCli(root, 'apply', 'feat'));
  assert.ok(fs.lstatSync(groupCopy).isDirectory());

  ok(runCli(root, 'apply', 'feat', '--no-copy-links', '--force'));
  ok(runCli(root, 'apply', 'feat'));
  assert.ok(fs.lstatSync(groupCopy).isSymbolicLink());

  const copied = api.createWorkspace(root, { name: 'copied', copyLinks: true }).path;
  assert.ok(fs.lstatSync(path.join(copied, 'shared')).isDirectory());
});

// --- locks ---------------------------------------------------------------

test('every mutating command inside a member clone takes the group lock first, then its own', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\n' } });
  const clone = member(api.createWorkspace(root, { name: 'feat' }).path, 'projects/api');
  const link = path.join(clone, 'node_modules');
  api.createWorkspace(clone, { name: 'nested' });

  // `remove feat` holds only the group's lock while it deletes the clones; without it,
  // remove could pass its clean check and then delete a workspace `add` is still cloning.
  fs.rmSync(link, { force: true });
  withHeldLock(root, () => {
    assertBlocked(clone, [['apply'], ['add', 'nested2'], ['remove', 'nested'], ['apply', 'nested'], ['apply', '--all'], ['fetch'], ['sync'], ['branch-sync'], ['init']]);
    assert.throws(() => api.createWorkspace(clone, { name: 'nested2' }), { code: 'LOCKED' });
    assert.throws(() => api.removeWorkspace(clone, 'nested', { force: true }), { code: 'LOCKED' });
    assert.throws(() => api.initProject(clone), { code: 'LOCKED' });
    assert.strictEqual(fs.existsSync(workspaceDir(clone, 'nested2')), false);
    assert.ok(fs.existsSync(workspaceDir(clone, 'nested')));
  });

  // The source's lock blocks a bare apply too: a `sync` there must not rewrite the rules or
  // link targets while apply reads them.
  withHeldLock(member(root, 'projects/api'), () => assertBlocked(clone, [['apply']]));
  assert.strictEqual(fs.existsSync(link), false);

  // The clone's own lock blocks add and remove there, but not a bare apply, which changes
  // the clone, not its .workspaces/.
  withHeldLock(clone, () => {
    assert.throws(() => api.createWorkspace(clone, { name: 'nested2' }), { code: 'LOCKED' });
    assert.throws(() => api.removeWorkspace(clone, 'nested', { force: true }), { code: 'LOCKED' });
    ok(runCli(clone, 'apply'));
    assert.ok(fs.lstatSync(link).isSymbolicLink());
  });

  api.removeWorkspace(clone, 'nested', { force: true });
  [root, clone].forEach(noLockLeft);
});

test('add inside a group workspace folder (a nested group) takes the outer group lock first', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  // `remove feat` holds only the root's lock while it deletes feat; without it, remove
  // could pass its check and then delete clones a nested `add` is making.
  withHeldLock(root, () => {
    assertBlocked(feat, [['add', 'feat2']]);
    assert.throws(() => api.createWorkspace(feat, { name: 'feat2' }), { code: 'LOCKED' });
  });
  assert.strictEqual(fs.existsSync(workspaceDir(feat, 'feat2')), false);

  // Two levels down, the root's lock still applies.
  const feat2 = api.createWorkspace(feat, { name: 'feat2' }).path;
  withHeldLock(root, () => {
    assertBlocked(feat2, [['add', 'feat3']]);
    assert.throws(() => api.removeWorkspace(feat, 'feat2', { force: true }), { code: 'LOCKED' });
  });
  assert.strictEqual(fs.existsSync(workspaceDir(feat2, 'feat3')), false);
  assert.ok(fs.existsSync(feat2));

  api.createWorkspace(feat2, { name: 'feat3' });
  [root, feat, feat2].forEach(noLockLeft);
});

test('fetch, sync, branch-sync, add and apply at a group root hold every usable source repository lock', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'], rules: { 'projects/api': 'link node_modules\n' } });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const source = member(root, 'projects/api');
  const link = path.join(feat, 'projects', 'api', 'node_modules');

  // Stands in for a `sync` inside projects/api: the group commands fetch into and fast-forward
  // that same checkout, and clone or copy files from it.
  fs.rmSync(link, { force: true });
  withHeldLock(source, () => {
    assertBlocked(root, [['fetch'], ['sync'], ['branch-sync'], ['apply', 'feat'], ['apply', 'feat/projects/api'], ['apply', '--all'], ['add', 'other']]);
    assert.throws(() => api.createWorkspace(root, { name: 'other' }), { code: 'LOCKED' });
    // Dry runs take no locks.
    ok(runCli(root, 'apply', 'feat', '--dry-run'));
    assert.doesNotThrow(() => api.planWorkspaceCreation(root, { name: 'other' }));
  });
  assert.strictEqual(fs.existsSync(link), false);
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'other')), false);
  api.createWorkspace(root, { name: 'other' });

  // A missing source is skipped, so it must not be locked either: locking would
  // create .workspaces/ there.
  fs.appendFileSync(path.join(root, '.workler'), 'project projects/missing\n');
  // `add` left an empty lock directory in tools; clear it to see `sync` lock it. rmdirSync fails on a lock left inside.
  fs.rmdirSync(path.join(member(root, 'tools'), '.workspaces'));
  const synced = ok(runCli(root, 'sync'));
  assert.ok(fs.existsSync(path.join(member(root, 'tools'), '.workspaces')), 'tools was locked');
  assert.strictEqual(fs.existsSync(member(root, 'projects/missing')), false, 'the missing source was not created by locking');
  assert.match(synced.stdout, /main\/projects\/missing\s+skipped \(broken:/);
  [root, source, member(root, 'tools')].forEach(noLockLeft);
});

// --- members and remove --------------------------------------------------

test('a repository at a member path that is not the recorded clone counts as local data', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], rules: { 'projects/api': 'link node_modules\ncopy .env\n' } });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const apiMember = member(feat, 'projects/api');
  const notRecorded = /projects\/api: not the recorded clone of projects\/api/;

  // An unrelated clean repository: it has a .git directory but none of the identity `add` records.
  fs.rmSync(apiMember, { recursive: true, force: true });
  makeRepoAt(apiMember, { includeWorkler: false });
  git(apiMember, 'checkout', '-qb', 'private');
  const foreignHead = git(apiMember, 'rev-parse', 'HEAD');
  const before = fs.readdirSync(apiMember).sort();

  assert.match(info(root, 'feat').broken, notRecorded);
  assert.strictEqual(runCli(root, 'status').status, 1);
  assert.match(ok(runCli(root, 'apply', 'feat')).stdout, /project projects\/api: skipped \(not the recorded clone/);
  assert.strictEqual(runCli(root, 'apply', 'feat/projects/api').status, 1);
  ok(runCli(root, 'sync'));
  ok(runCli(root, 'branch-sync'));
  assert.deepStrictEqual(fs.readdirSync(apiMember).sort(), before);
  assert.deepStrictEqual(refs(member(root, 'projects/api'), api.groupRefNamespace(root).replace(/\/$/, '')), []);
  assert.strictEqual(git(apiMember, 'remote'), '');
  assert.strictEqual(git(apiMember, 'rev-parse', 'HEAD'), foreignHead);

  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && notRecorded.test(error.message));
  api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(fs.existsSync(feat), false);

  // A clone recorded for another workspace is not this one's either.
  api.createWorkspace(root, { name: 'feat' });
  api.createWorkspace(root, { name: 'other' });
  fs.rmSync(apiMember, { recursive: true, force: true });
  fs.renameSync(member(workspaceDir(root, 'other'), 'projects/api'), apiMember);
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && notRecorded.test(error.message));
});

test('a clone that an interrupted add left unmarked still counts as the member and takes the group lock', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'projects/web'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const apiMember = member(feat, 'projects/api');
  const replaceClone = (source) => {
    fs.rmSync(apiMember, { recursive: true, force: true });
    git(root, 'clone', '-q', '--local', member(root, source), apiMember);
  };

  // Interrupted between clone and marking: a bare `git clone --local` with no workler.* keys.
  replaceClone('projects/api');
  assert.strictEqual(info(root, 'feat').broken, undefined);
  assert.doesNotMatch(ok(runCli(root, 'status')).stdout, /broken/);
  assert.deepStrictEqual(api.inspectProject(apiMember).memberOf, { group: root, workspace: 'feat', project: 'projects/api' });

  // `remove feat` holds the group's lock; a workspace created in the clone now would
  // be deleted mid-creation.
  withHeldLock(root, () => {
    assertBlocked(apiMember, [['add', 'nested'], ['init'], ['apply']]);
    assert.throws(() => api.createWorkspace(apiMember, { name: 'nested' }), { code: 'LOCKED' });
  });
  assert.strictEqual(fs.existsSync(workspaceDir(apiMember, 'nested')), false);
  api.removeWorkspace(root, 'feat');

  // add marks in this order: workler.root and workler.name, the remotes, workler.group,
  // workler.groupProject. An interruption after any prefix still leaves the member.
  const single = makeGroup(t, { projects: ['projects/api'] });
  for (const [name, keys] of [
    ['root-only', ['name', 'group', 'groupProject']],
    ['no-group-marks', ['group', 'groupProject']],
    ['no-group-project', ['groupProject']],
    // Remotes rewritten (workler-root points at the source), keys not yet written.
    ['remotes-only', ['root', 'name', 'group', 'groupProject']],
  ]) {
    const repo = member(api.createWorkspace(single, { name }).path, 'projects/api');
    keys.forEach((key) => git(repo, 'config', '--unset', `workler.${key}`));
    assert.strictEqual(info(single, name).broken, undefined, name);
    assert.deepStrictEqual(api.inspectProject(repo).memberOf, { group: single, workspace: name, project: 'projects/api' }, name);
    api.removeWorkspace(single, name);
  }

  // The same unmarked state cloned from the wrong source is not the member.
  api.createWorkspace(root, { name: 'feat' });
  replaceClone('projects/web');
  assert.match(info(root, 'feat').broken, /projects\/api: not the recorded clone of projects\/api/);
  assert.throws(() => api.removeWorkspace(root, 'feat'), { code: 'WORKSPACE_DIRTY' });
});

test('remove needs every member clean and nothing but members and rule outputs in the workspace folder', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects, rules: { 'projects/api': 'copy .env\n' }, groupRules: 'copy .env.shared\n' });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  fs.writeFileSync(path.join(member(feat, 'projects/api'), 'wip.txt'), 'x\n');
  fs.writeFileSync(path.join(feat, 'notes.txt'), 'x\n');
  // Windows file names cannot hold a newline.
  const tricky = process.platform === 'win32' ? undefined : 'evil\nUse --force to remove anyway.';
  if (tricky) fs.writeFileSync(path.join(feat, tricky), 'x\n');
  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) =>
      error.code === 'WORKSPACE_DIRTY' &&
      error.details.reasons.includes('projects/api: uncommitted changes or untracked files') &&
      error.details.reasons.includes('notes.txt: not part of a declared project') &&
      !error.details.reasons.some((reason) => reason.startsWith('.env.shared')) &&
      (!tricky || error.details.reasons.includes('"evil\\nUse --force to remove anyway.": not part of a declared project')),
  );
  assert.strictEqual(runCli(root, 'remove', 'feat').status, 1);
  api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.strictEqual(fs.readFileSync(path.join(root, 'projects', 'api', '.env'), 'utf8'), 'SECRET=1\n');
  assert.strictEqual(fs.readFileSync(path.join(root, '.env.shared'), 'utf8'), 'SHARED=1\n');

  api.createWorkspace(root, { name: 'feat' });
  fs.writeFileSync(path.join(feat, 'tools', 'wip.txt'), 'x\n');
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /tools: uncommitted changes/.test(error.message));
  fs.rmSync(path.join(feat, 'tools', 'wip.txt'));
  ok(runCli(root, 'remove', 'feat'));
  assert.strictEqual(fs.existsSync(feat), false);
  for (const project of projects) {
    assert.ok(fs.existsSync(path.join(member(root, project), '.git')));
  }
});

test('an edited or linked .workler copy inside a group workspace is local data; an edit to the group file is not', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const copy = path.join(feat, '.workler');
  const groupConfig = path.join(root, '.workler');
  const original = fs.readFileSync(groupConfig, 'utf8');
  const refusedFor = (reason) => assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) => error.code === 'WORKSPACE_DIRTY' && error.details.reasons.length === 1 && reason.test(error.details.reasons[0]),
  );

  fs.appendFileSync(copy, 'copy .env.feat\n');
  refusedFor(/^\.workler: differs from the group's \.workler/);
  assert.strictEqual(runCli(root, 'remove', 'feat').status, 1);

  // Project lines edited in the copy count too, even when the edit drops every member that holds the hash.
  fs.writeFileSync(copy, original.replace(/^\s*project .*$/gm, '').concat('project scratch\n'));
  assert.throws(() => api.removeWorkspace(root, 'feat'), { code: 'WORKSPACE_DIRTY' });

  fs.writeFileSync(copy, original);
  fs.appendFileSync(groupConfig, '# group note\n');
  assert.strictEqual(info(root, 'feat').clean, true, 'the copy is still as add wrote it');
  fs.writeFileSync(groupConfig, original);

  // Byte-identical through the link, but the link itself is the user's.
  fs.rmSync(copy);
  fs.symlinkSync(groupConfig, copy);
  refusedFor(/^\.workler: a symbolic link, not the generated copy/);
  api.removeWorkspace(root, 'feat', { force: true });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.strictEqual(fs.readFileSync(groupConfig, 'utf8'), original);
  assert.strictEqual(api.inspectProject(root).configError, undefined);
});
