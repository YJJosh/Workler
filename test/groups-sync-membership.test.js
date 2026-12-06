'use strict';
// Project groups (see groups.test.js).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, identify, makeTempDir, ok, recordedPaths, runCli } = require('./helpers');
const { expectDirty, makeGroup, makeRepoAt, member, refs, workspaceDir, workspaceNamed } = require('./group-helpers');

const readRecord = (workspace) => recordedPaths(JSON.parse(fs.readFileSync(path.join(workspace, '.workler-setup.json'), 'utf8')).setupOutput);

// --- branch-sync, fetch, sync --------------------------------------------

test('branch-sync works per member against its source repository, in its own ref namespace', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'] });
  const source = member(root, 'projects/api');
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const clone = member(feat, 'projects/api');
  const ns = api.groupRefNamespace(root);
  assert.match(ns, /^refs\/workler-group\/root-[0-9a-f]{12}$/);
  git(source, 'branch', 'from-root');
  git(clone, 'branch', 'from-feat');

  ok(runCli(root, 'branch-sync'));
  assert.strictEqual(git(clone, 'rev-parse', 'refs/heads/from-root'), git(source, 'rev-parse', 'refs/heads/from-root'));
  assert.deepStrictEqual(refs(source, 'refs/workler-group/'), [
    `${ns}/feat/feat`,
    `${ns}/feat/from-feat`,
    `${ns}/feat/from-root`,
    `${ns}/feat/main`,
  ]);
  assert.deepStrictEqual(refs(source, 'refs/workler/'), []);

  // The source repository's own workspace "feat" uses refs/workler/feat/;
  // the two never prune each other.
  api.createWorkspace(source, { name: 'feat' });
  ok(runCli(source, 'branch-sync'));
  assert.ok(refs(source, 'refs/workler/feat/').includes('refs/workler/feat/feat'));
  assert.strictEqual(refs(source, 'refs/workler-group/').length, 4);

  api.removeWorkspace(root, 'feat');
  ok(runCli(root, 'branch-sync'));
  assert.deepStrictEqual(refs(source, 'refs/workler-group/'), []);
  assert.deepStrictEqual(refs(member(root, 'tools'), 'refs/workler-group/'), []);
  assert.ok(refs(source, 'refs/workler/feat/').includes('refs/workler/feat/feat'));

  api.removeWorkspace(source, 'feat');
  ok(runCli(source, 'branch-sync'));
  assert.deepStrictEqual(refs(source, 'refs/workler/'), []);
});

test('a repository in two groups keeps one mirror namespace per group, so pruning in one never touches the other', (t) => {
  // outer/ declares services/api; outer/services/ is a group of its own that
  // declares api. The repository belongs to both.
  const outer = makeGroup(t, { projects: ['services/api', 'tools'] });
  const inner = path.join(outer, 'services');
  fs.writeFileSync(path.join(inner, '.workler'), 'project api\n');
  const source = member(outer, 'services/api');
  const outerNs = api.groupRefNamespace(outer);
  const innerNs = api.groupRefNamespace(inner);
  assert.notStrictEqual(outerNs, innerNs);
  assert.match(innerNs, /^refs\/workler-group\/services-[0-9a-f]{12}$/);

  api.createWorkspace(outer, { name: 'feat' });
  api.createWorkspace(inner, { name: 'other' });
  ok(runCli(outer, 'branch-sync'));
  ok(runCli(inner, 'branch-sync'));
  assert.ok(refs(source, `${outerNs}/`).includes(`${outerNs}/feat/feat`));
  assert.ok(refs(source, `${innerNs}/`).includes(`${innerNs}/other/other`));

  ok(runCli(outer, 'branch-sync'));
  assert.ok(refs(source, `${innerNs}/`).includes(`${innerNs}/other/other`));

  api.removeWorkspace(inner, 'other');
  ok(runCli(inner, 'branch-sync'));
  assert.deepStrictEqual(refs(source, `${innerNs}/`), []);
  assert.ok(refs(source, `${outerNs}/`).includes(`${outerNs}/feat/feat`));
});

test('fetch and sync cover every member of the group and of its workspaces', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'] });
  const source = member(root, 'projects/api');
  const origin = addOrigin(t, source);
  const feat = api.createWorkspace(root, { name: 'feat', checkout: 'main' }).path;

  const elsewhere = path.join(makeTempDir(t), 'elsewhere');
  git(path.dirname(elsewhere), 'clone', '-q', origin, elsewhere);
  identify(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'new.txt'), 'new\n');
  git(elsewhere, 'add', '-A');
  git(elsewhere, 'commit', '-qm', 'remote change');
  git(elsewhere, 'push', '-q', 'origin', 'main');

  const fetched = ok(runCli(root, 'fetch'));
  assert.match(fetched.stdout, /^main\/projects\/api\s+fetched origin$/m);
  assert.match(fetched.stdout, /^main\/tools\s+skipped \(no origin remote\)$/m);
  assert.match(fetched.stdout, /^feat\/projects\/api\s+fetched origin$/m);

  const synced = ok(runCli(root, 'sync'));
  assert.match(synced.stdout, /^ {2}main\/projects\/api\s+fast-forwarded main \(1 commit\)$/m);
  assert.match(synced.stdout, /^ {2}feat\/projects\/api\s+fast-forwarded main \(1 commit\)$/m);
  assert.match(synced.stdout, /^ {2}feat\/tools\s+skipped \(no upstream for main\)$/m);
  assert.ok(fs.existsSync(path.join(source, 'new.txt')));
  assert.ok(fs.existsSync(path.join(feat, 'projects', 'api', 'new.txt')));

  const status = runCli(root, 'status');
  assert.match(status.stdout, /^main\/projects\/api\s+main\s+up to date\s+clean\s+-$/m);
});

// --- setup guard paths ---------------------------------------------------

test('group and member guard paths are output only once their commands made them', (t) => {
  const stamp = (file) => `"${process.execPath}" -e "require('fs').writeFileSync('${file}', 'x')"`;
  const root = makeGroup(t, {
    projects: ['projects/api'],
    rules: { 'projects/api': `setup --if-missing stamp.txt ${stamp('stamp.txt')}\n` },
    groupRules: `setup --if-missing shared.txt ${stamp('shared.txt')}\n`,
  });
  const clean = (name) => workspaceNamed(root, name).clean;

  // Set up by `add`: the member records its path in its git config, the
  // folder (no git config there) in a file next to the .workler copy.
  const feat = api.createWorkspace(root, { name: 'feat' });
  const apiClone = member(feat.path, 'projects/api');
  assert.ok(fs.existsSync(path.join(apiClone, 'stamp.txt')));
  assert.deepStrictEqual(recordedPaths([git(apiClone, 'config', '--get-all', 'workler.setupOutput')]), ['stamp.txt']);
  assert.deepStrictEqual(readRecord(feat.path), ['shared.txt']);
  assert.strictEqual(clean('feat'), true);
  // A user's file in place of a recorded entry is data, until setup makes the path again.
  const shared = path.join(feat.path, 'shared.txt');
  fs.rmSync(shared);
  fs.writeFileSync(shared, 'mine\n');
  assert.strictEqual(clean('feat'), false);
  fs.rmSync(shared);
  ok(runCli(root, 'setup', 'feat'));
  assert.strictEqual(clean('feat'), true);
  api.removeWorkspace(root, 'feat');

  // Made without setup: a file at the same path is the user's.
  const bare = api.createWorkspace(root, { name: 'bare', setup: false });
  assert.strictEqual(clean('bare'), true);
  fs.writeFileSync(path.join(bare.path, 'shared.txt'), 'mine\n');
  assert.strictEqual(clean('bare'), false);
  expectDirty(root, 'bare', /shared\.txt: not part of a declared project/);
  fs.rmSync(path.join(bare.path, 'shared.txt'));

  // A record Workler did not write is the user's: setup leaves it alone, so the guard
  // path it made stays data too. The first is laid out as Workler writes it but names a
  // path without the identity of the entry it stands for.
  const record = path.join(bare.path, '.workler-setup.json');
  const handMade = '{\n  "setupOutput": [\n    "shared.txt"\n  ],\n  "mine": true\n}\n';
  for (const text of ['{\n  "setupOutput": [\n    "shared.txt"\n  ]\n}\n', handMade]) {
    fs.writeFileSync(record, text);
    assert.strictEqual(clean('bare'), false, text);
    expectDirty(root, 'bare', /\.workler-setup\.json: not part of a declared project/);
  }
  api.setupWorkspace(root, 'bare');
  assert.ok(fs.existsSync(path.join(bare.path, 'shared.txt')));
  assert.strictEqual(fs.readFileSync(record, 'utf8'), handMade, 'the user\'s file is untouched');
  expectDirty(root, 'bare', /shared\.txt: not part/);
});

test("a group guard path inside a member is that member's output once the group's command made it", (t) => {
  const make = `"${process.execPath}" -e "require('fs').mkdirSync('projects/api/generated'); require('fs').writeFileSync('projects/api/generated/out.txt', 'x')"`;
  const root = makeGroup(t, { projects: ['projects/api'], groupRules: `setup --if-missing projects/api/generated ${make}\n` });

  // The group's record names the path from the folder; the member's own
  // cleanliness check sees it relative to the clone.
  const feat = api.createWorkspace(root, { name: 'feat' });
  const apiClone = member(feat.path, 'projects/api');
  assert.ok(fs.existsSync(path.join(apiClone, 'generated', 'out.txt')));
  assert.deepStrictEqual(readRecord(feat.path), ['projects/api/generated']);
  assert.strictEqual(git(apiClone, 'config', '--default', '', '--get', 'workler.setupOutput'), '', 'the member itself recorded nothing');
  assert.strictEqual(workspaceNamed(root, 'feat').projects[0].clean, true);
  api.removeWorkspace(root, 'feat');

  // On no record (made without setup), the same folder is the member's data.
  const bare = api.createWorkspace(root, { name: 'bare', setup: false });
  const bareApi = member(bare.path, 'projects/api');
  fs.mkdirSync(path.join(bareApi, 'generated'));
  fs.writeFileSync(path.join(bareApi, 'generated', 'out.txt'), 'mine\n');
  expectDirty(root, 'bare', /projects\/api: uncommitted changes or untracked files/);
  // A later setup skips the command (the path exists) and records nothing.
  api.setupWorkspace(root, 'bare');
  assert.strictEqual(fs.existsSync(path.join(bare.path, '.workler-setup.json')), false);
  assert.strictEqual(workspaceNamed(root, 'bare').clean, false);
  fs.rmSync(path.join(bareApi, 'generated'), { recursive: true });
  assert.strictEqual(workspaceNamed(root, 'bare').clean, true);
});

test("a group-level setup guard must spell a project's path the way the project line does", (t) => {
  // Overlap is judged case-insensitively, so on a case-sensitive file system the command
  // would create `PROJECTS/API/generated` outside the member that exempts `api/generated`.
  const root = makeGroup(t, { projects: ['projects/api'] });
  const declare = (guard) => fs.writeFileSync(path.join(root, '.workler'), `project projects/api\nsetup --if-missing ${guard} echo hi\n`);
  for (const guard of ['PROJECTS/API/generated', 'projects/Api']) {
    declare(guard);
    assert.match(
      api.inspectProject(root).configError ?? '',
      /\.workler:2:\d+: setup guard ".*" spells the project path "projects\/api" differently/,
      guard,
    );
    assert.throws(() => api.planWorkspaceCreation(root, { name: 'feat' }), (error) => error.code === 'CONFIG_INVALID' && /spells the project path/.test(error.message), guard);
    assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false, guard);
  }
  // The project line's spelling, or a path beside the project, is fine.
  for (const guard of ['projects/api/generated', 'projects/API-docs/out']) {
    declare(guard);
    assert.ok(!api.inspectProject(root).configError, `${guard}: ${api.inspectProject(root).configError}`);
  }
});

// --- membership --------------------------------------------------------------

test('adding a project appends its line and removing one drops only its line, keeping the rest as written', (t) => {
  const root = makeGroup(t, { projects: ['api'], groupRules: '# shared env\ncopy .env.shared\n' });
  const config = path.join(root, '.workler');
  makeRepoAt(member(root, 'web'));
  assert.deepStrictEqual(api.addGroupProject(root, 'web').projects, ['api', 'web']);
  assert.strictEqual(fs.readFileSync(config, 'utf8'), 'project api\nproject web\n# shared env\ncopy .env.shared\n');

  assert.deepStrictEqual(api.removeGroupProject(root, 'api').projects, ['web']);
  assert.strictEqual(fs.readFileSync(config, 'utf8'), 'project web\n# shared env\ncopy .env.shared\n');
  assert.ok(fs.existsSync(path.join(root, 'api', 'README.md')), 'the folder stays');
  assert.throws(() => api.removeGroupProject(root, 'web'), { code: 'INVALID_OPTIONS' }, 'the last project');
  assert.throws(() => api.removeGroupProject(root, 'api'), { code: 'INVALID_OPTIONS' }, 'not declared');
});

test('adding a project refuses what the file cannot hold and what new workspaces could not clone', (t) => {
  const root = makeGroup(t, { projects: ['api'] });
  fs.mkdirSync(path.join(root, 'notes'));
  // A junction on Windows, a plain symbolic link elsewhere.
  fs.symlinkSync(makeRepoAt(path.join(makeTempDir(t, 'workler-outside-'), 'shared')), path.join(root, 'shared'), 'junction');
  git(member(root, 'api'), 'worktree', 'add', '-q', '-b', 'side', path.join(root, 'side'));
  fs.writeFileSync(path.join(makeRepoAt(member(root, 'web')), '.workler'), 'project sub\n');

  for (const [project, code] of [
    ['API', 'INVALID_OPTIONS'],
    ['../outside', 'INVALID_OPTIONS'],
    ['C:/outside', 'INVALID_OPTIONS'],
    ['notes', 'NOT_A_GIT_REPO'],
    ['shared', 'NOT_A_GIT_REPO'],
    ['side', 'NOT_A_GIT_REPO'],
    ['web', 'CONFIG_INVALID'],
  ]) {
    assert.throws(() => api.addGroupProject(root, project), { code }, project);
  }
  assert.deepStrictEqual(api.inspectProject(root).projects, ['api']);
});

test('a workspace made before a membership change keeps its own members: list, path, setup and remove', (t) => {
  const root = makeGroup(t, { projects: ['api', 'web'], rules: { web: 'setup touch web-ready\n' } });
  makeRepoAt(member(root, 'docs'));
  const before = workspaceDir(root, 'before');
  const web = path.join(before, 'web');
  api.createWorkspace(root, { name: 'before' });
  api.removeGroupProject(root, 'web');
  api.addGroupProject(root, 'docs');

  assert.deepStrictEqual(api.inspectProject(before).projects, ['api', 'web']);
  const listed = workspaceNamed(root, 'before');
  assert.deepStrictEqual(listed.projects.map((project) => project.project), ['api', 'web']);
  assert.strictEqual(listed.broken, undefined);
  assert.strictEqual(listed.branch, 'before');
  assert.strictEqual(api.resolveWorkspacePath(root, 'before/web'), web);

  fs.rmSync(path.join(web, 'web-ready'), { force: true });
  assert.strictEqual(api.setupWorkspace(root, 'before/web').path, web);
  assert.ok(fs.existsSync(path.join(web, 'web-ready')));
  fs.rmSync(path.join(web, 'web-ready'));

  // The dropped member still counts for removal.
  fs.writeFileSync(path.join(web, 'draft.txt'), 'unsaved\n');
  expectDirty(root, 'before');
  assert.ok(fs.existsSync(path.join(web, 'draft.txt')));
  fs.rmSync(path.join(web, 'draft.txt'));

  // A copy edited into an invalid .workler is local data, not an older member list.
  const copy = path.join(before, '.workler');
  const written = fs.readFileSync(copy, 'utf8');
  fs.appendFileSync(copy, 'project ../outside\n');
  expectDirty(root, 'before');
  fs.writeFileSync(copy, written);
  api.removeWorkspace(root, 'before');
  assert.ok(!fs.existsSync(before));
});

test('removal still checks a repository the group declared after a setup command cloned it', (t) => {
  const source = makeRepoAt(path.join(makeTempDir(t, 'workler-docs-'), 'docs'));
  const root = makeGroup(t, {
    projects: ['api'],
    groupRules: `setup --if-missing docs git clone -q "${source}" docs\n`,
  });
  api.createWorkspace(root, { name: 'before' });
  const clone = path.join(workspaceDir(root, 'before'), 'docs');
  assert.ok(fs.existsSync(path.join(clone, '.git')), 'setup cloned docs');
  fs.writeFileSync(path.join(clone, 'draft.txt'), 'unsaved\n');
  // docs joins the group; the workspace's copy still lists only api.
  fs.renameSync(source, member(root, 'docs'));
  api.addGroupProject(root, 'docs');
  expectDirty(root, 'before');
  assert.ok(fs.existsSync(path.join(clone, 'draft.txt')));
});

test('a group that has .worktrees keeps adding there, and workspaces in both folders work', (t) => {
  const root = makeGroup(t, { projects: ['api', 'web'] });
  const fresh = api.createWorkspace(root, { name: 'fresh', setup: false });
  assert.strictEqual(fresh.path, path.join(root, '.workspaces', 'fresh'));
  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.strictEqual(api.workspacesDirName(root), '.worktrees');
  ok(runCli(root, 'add', 'old', '--no-setup'));
  const old = path.join(root, '.worktrees', 'old');
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.worktrees\/$/m);
  assert.strictEqual(api.inspectProject(path.join(old, 'api')).memberOf.workspace, 'old');
  assert.strictEqual(api.identifyWorkspace(path.join(old, 'api')).group, root);

  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.path, info.broken, info.branch]), [
    ['main', root, undefined, 'main'],
    ['fresh', fresh.path, undefined, 'fresh'],
    ['old', old, undefined, 'old'],
  ]);
  assert.strictEqual(api.resolveWorkspacePath(root, 'old/web'), path.join(old, 'web'));
  api.removeWorkspace(root, 'old');
  api.removeWorkspace(root, 'fresh');
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main']);
});
