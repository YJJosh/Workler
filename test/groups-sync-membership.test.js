'use strict';
// Project groups (see groups.test.js).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, makeRepo, makeTempDir, recordedPaths, runCli } = require('./helpers');
const { makeGroup, makeRepoAt, member, refs, workspaceDir } = require('./group-helpers');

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

  const first = runCli(root, 'branch-sync');
  assert.strictEqual(first.status, 0, first.stderr);
  assert.match(first.stdout, /^workspace feat\/projects\/api$/m);
  assert.match(first.stdout, /^workspace feat\/tools$/m);
  assert.match(first.stdout, /from-root\s+created$/m);
  assert.ok(first.stdout.split('\n').includes(`  feat/projects/api  4 branches -> ${ns}/feat/`), first.stdout);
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
  const own = runCli(source, 'branch-sync');
  assert.strictEqual(own.status, 0, own.stderr);
  assert.ok(refs(source, 'refs/workler/feat/').includes('refs/workler/feat/feat'));
  assert.strictEqual(refs(source, 'refs/workler-group/').length, 4);

  api.removeWorkspace(root, 'feat');
  const pruned = runCli(root, 'branch-sync');
  assert.strictEqual(pruned.status, 0, pruned.stderr);
  assert.match(pruned.stdout, /^no workspaces$/m);
  assert.ok(pruned.stdout.split('\n').includes(`  main/tools: pruned ${ns}/feat/ (workspace removed)`), pruned.stdout);
  assert.deepStrictEqual(refs(source, 'refs/workler-group/'), []);
  assert.ok(refs(source, 'refs/workler/feat/').includes('refs/workler/feat/feat'));

  api.removeWorkspace(source, 'feat');
  assert.strictEqual(runCli(source, 'branch-sync').status, 0);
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
  assert.strictEqual(runCli(outer, 'branch-sync').status, 0);
  assert.strictEqual(runCli(inner, 'branch-sync').status, 0);
  assert.ok(refs(source, `${outerNs}/`).includes(`${outerNs}/feat/feat`));
  assert.ok(refs(source, `${innerNs}/`).includes(`${innerNs}/other/other`));

  const again = runCli(outer, 'branch-sync');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /pruned/);
  assert.ok(refs(source, `${innerNs}/`).includes(`${innerNs}/other/other`));

  api.removeWorkspace(inner, 'other');
  const pruned = runCli(inner, 'branch-sync');
  assert.strictEqual(pruned.status, 0, pruned.stderr);
  assert.ok(pruned.stdout.split('\n').includes(`  main/api: pruned ${innerNs}/other/ (workspace removed)`), pruned.stdout);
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
  git(elsewhere, 'config', 'user.email', 'test@example.invalid');
  git(elsewhere, 'config', 'user.name', 'workler tests');
  fs.writeFileSync(path.join(elsewhere, 'new.txt'), 'new\n');
  git(elsewhere, 'add', '-A');
  git(elsewhere, 'commit', '-qm', 'remote change');
  git(elsewhere, 'push', '-q', 'origin', 'main');

  const fetched = runCli(root, 'fetch');
  assert.strictEqual(fetched.status, 0, fetched.stderr);
  assert.match(fetched.stdout, /^main\/projects\/api\s+fetched origin$/m);
  assert.match(fetched.stdout, /^main\/tools\s+skipped \(no origin remote\)$/m);
  assert.match(fetched.stdout, /^feat\/projects\/api\s+fetched origin$/m);

  const synced = runCli(root, 'sync');
  assert.strictEqual(synced.status, 0, synced.stderr);
  assert.match(synced.stdout, /^ {2}main\/projects\/api\s+fast-forwarded main \(1 commit\)$/m);
  assert.match(synced.stdout, /^ {2}feat\/projects\/api\s+fast-forwarded main \(1 commit\)$/m);
  assert.match(synced.stdout, /^ {2}feat\/tools\s+skipped \(no upstream for main\)$/m);
  assert.ok(fs.existsSync(path.join(source, 'new.txt')));
  assert.ok(fs.existsSync(path.join(feat, 'projects', 'api', 'new.txt')));

  const status = runCli(root, 'status');
  assert.match(status.stdout, /^main\/projects\/api\s+main\s+up to date\s+clean\s+-$/m);
});

test('group and member guard paths are output only once their commands made them', (t) => {
  const node = `"${process.execPath}"`;
  const stamp = (file) => `${node} -e "require('fs').writeFileSync('${file}', 'x')"`;
  const root = makeGroup(t, {
    projects: ['projects/api'],
    rules: { 'projects/api': `setup --if-missing stamp.txt ${stamp('stamp.txt')}\n` },
    groupRules: `setup --if-missing shared.txt ${stamp('shared.txt')}\n`,
  });
  const clean = (name) => api.listWorkspaces(root).find((entry) => entry.name === name).clean;

  // Set up by `add`: the member records its path in its git config, the
  // folder (no git config there) in a file next to the .workler copy.
  const feat = api.createWorkspace(root, { name: 'feat' });
  const apiClone = member(feat.path, 'projects/api');
  assert.ok(fs.existsSync(path.join(apiClone, 'stamp.txt')));
  assert.ok(fs.existsSync(path.join(feat.path, 'shared.txt')));
  assert.deepStrictEqual(recordedPaths([git(apiClone, 'config', '--get-all', 'workler.setupOutput')]), ['stamp.txt']);
  assert.deepStrictEqual(recordedPaths(JSON.parse(fs.readFileSync(path.join(feat.path, '.workler-setup.json'), 'utf8')).setupOutput), ['shared.txt']);
  assert.strictEqual(clean('feat'), true);
  // A user's file in place of a recorded entry is data at either level, until setup makes the path again.
  for (const file of [path.join(feat.path, 'shared.txt'), path.join(apiClone, 'stamp.txt')]) {
    fs.rmSync(file);
    fs.writeFileSync(file, 'mine\n');
    assert.strictEqual(clean('feat'), false, `a replaced ${path.basename(file)} is data`);
    fs.rmSync(file);
    const rerun = runCli(root, 'setup', 'feat');
    assert.strictEqual(rerun.status, 0, rerun.stderr);
    assert.strictEqual(clean('feat'), true);
  }
  api.removeWorkspace(root, 'feat');
  assert.ok(!fs.existsSync(feat.path));

  // Made without setup: files at the same paths are the user's, at either level.
  const bare = api.createWorkspace(root, { name: 'bare', setup: false });
  assert.strictEqual(clean('bare'), true);
  fs.writeFileSync(path.join(bare.path, 'shared.txt'), 'mine\n');
  assert.strictEqual(clean('bare'), false);
  assert.throws(
    () => api.removeWorkspace(root, 'bare'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /shared\.txt: not part of a declared project/.test(error.message),
  );
  fs.rmSync(path.join(bare.path, 'shared.txt'));
  fs.writeFileSync(path.join(member(bare.path, 'projects/api'), 'stamp.txt'), 'mine\n');
  assert.strictEqual(clean('bare'), false);
  assert.throws(
    () => api.removeWorkspace(root, 'bare'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/api: uncommitted changes or untracked files/.test(error.message),
  );
  fs.rmSync(path.join(member(bare.path, 'projects/api'), 'stamp.txt'));

  // A later setup makes and records both; the record itself is Workler's only while it is a regular file.
  api.setupWorkspace(root, 'bare');
  assert.strictEqual(clean('bare'), true);
  fs.rmSync(path.join(bare.path, '.workler-setup.json'));
  fs.mkdirSync(path.join(bare.path, '.workler-setup.json'));
  assert.strictEqual(clean('bare'), false, 'no record: shared.txt is data again, and the folder at the record name too');
  assert.throws(
    () => api.removeWorkspace(root, 'bare'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /\.workler-setup\.json: not part of a declared project/.test(error.message) && /shared\.txt: not part/.test(error.message),
  );
  fs.rmdirSync(path.join(bare.path, '.workler-setup.json'));
  fs.rmSync(path.join(bare.path, 'shared.txt'));
  assert.strictEqual(clean('bare'), true);
  api.removeWorkspace(root, 'bare');

  // A record Workler did not write, malformed or merely spelled differently, is the
  // user's: setup leaves it alone, so the guard path it made stays data too.
  const other = api.createWorkspace(root, { name: 'other', setup: false });
  const record = path.join(other.path, '.workler-setup.json');
  const handMade = '{\n  "setupOutput": [\n    "shared.txt"\n  ],\n  "mine": true\n}\n';
  // The second-to-last is laid out as Workler writes it but names a path
  // without the identity of the entry it stands for.
  const noIdentity = '{\n  "setupOutput": [\n    "shared.txt"\n  ]\n}\n';
  for (const text of ['{not json', '{"setupOutput":["shared.txt"]}', noIdentity, handMade]) {
    fs.writeFileSync(record, text);
    assert.strictEqual(clean('other'), false, text);
    assert.throws(
      () => api.removeWorkspace(root, 'other'),
      (error) => error.code === 'WORKSPACE_DIRTY' && /\.workler-setup\.json: not part of a declared project/.test(error.message),
    );
  }
  api.setupWorkspace(root, 'other');
  assert.ok(fs.existsSync(path.join(other.path, 'shared.txt')));
  assert.strictEqual(fs.readFileSync(record, 'utf8'), handMade, 'the user\'s file is untouched');
  assert.throws(
    () => api.removeWorkspace(root, 'other'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /shared\.txt: not part/.test(error.message),
  );
  fs.rmSync(record);
  fs.rmSync(path.join(other.path, 'shared.txt'));

  // So is a dangling link at that name, which existsSync would call absent:
  // setup must not rename its record over it.
  fs.symlinkSync(path.join(other.path, 'does-not-exist.json'), record);
  api.setupWorkspace(root, 'other');
  assert.ok(fs.existsSync(path.join(other.path, 'shared.txt')));
  assert.ok(fs.lstatSync(record).isSymbolicLink(), 'the dangling link is untouched');
  assert.strictEqual(clean('other'), false);
  assert.throws(
    () => api.removeWorkspace(root, 'other'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /\.workler-setup\.json: not part of a declared project/.test(error.message) && /shared\.txt: not part/.test(error.message),
  );
  fs.unlinkSync(record);
  fs.rmSync(path.join(other.path, 'shared.txt'));
  api.setupWorkspace(root, 'other');
  assert.deepStrictEqual(recordedPaths(JSON.parse(fs.readFileSync(record, 'utf8')).setupOutput), ['shared.txt']);
  assert.strictEqual(clean('other'), true);
  api.removeWorkspace(root, 'other');
  assert.ok(!fs.existsSync(other.path));

  // The group's own rules may not manage the record, as with .workler.
  fs.writeFileSync(path.join(root, '.workler'), 'project projects/api\ncopy .workler-setup.json\n');
  assert.match(api.inspectProject(root).configError ?? '', /\.workler:2:\d+: a project group cannot manage \.workler-setup\.json/);
});

test('a group-level setup guard at .workler or .workler-setup.json is a configuration error', (t) => {
  // The command would create what `setup` renames its record over (or a
  // folder in its place), and the .workler copy is never missing.
  const root = makeGroup(t, { projects: ['a'] });
  for (const guard of ['.workler-setup.json', '.workler-setup.json/stamp', './.WORKLER-SETUP.JSON', '".workler-setup.json"', '.workler']) {
    fs.writeFileSync(path.join(root, '.workler'), `project a\nsetup --if-missing ${guard} echo hi\n`);
    assert.match(
      api.inspectProject(root).configError ?? '',
      /\.workler:2:\d+: a project group cannot guard a setup command with \.workler(-setup\.json)?: Workler writes that file into group workspaces itself/,
      guard,
    );
    assert.throws(() => api.planWorkspaceCreation(root, { name: 'feat' }), (error) => error.code === 'CONFIG_INVALID' && /cannot guard a setup command/.test(error.message), guard);
    assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false, guard);
  }
  // A plain repository's record lives in git config, so the same guard is fine there.
  const repo = makeRepo(t, { workler: 'setup --if-missing .workler-setup.json echo hi\n' });
  assert.doesNotThrow(() => api.planWorkspaceCreation(repo, { name: 'feat' }));
});

test("a group-level setup guard must spell a project's path the way the project line does", (t) => {
  // Overlap is judged case-insensitively, so on a case-sensitive file system the command
  // would create `PROJECTS/API/generated` outside the member that exempts `api/generated`.
  const root = makeGroup(t, { projects: ['projects/api'] });
  const declare = (guard) => fs.writeFileSync(path.join(root, '.workler'), `project projects/api\nsetup --if-missing ${guard} echo hi\n`);
  for (const guard of ['PROJECTS/API/generated', 'projects/Api', 'PROJECTS', 'Projects/api/node_modules']) {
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
  for (const guard of ['projects/api/generated', 'projects/API-docs/out', 'shared.txt', 'projects/api']) {
    declare(guard);
    assert.ok(!api.inspectProject(root).configError, `${guard}: ${api.inspectProject(root).configError}`);
  }
});

test("a group guard path inside a member is that member's output once the group's command made it", (t) => {
  const node = `"${process.execPath}"`;
  const make = `${node} -e "require('fs').mkdirSync('projects/api/generated'); require('fs').writeFileSync('projects/api/generated/out.txt', 'x')"`;
  const root = makeGroup(t, {
    projects: ['projects/api'],
    groupRules: `setup --if-missing projects/api/generated ${make}\n`,
  });
  const listed = (name) => api.listWorkspaces(root).find((entry) => entry.name === name);

  // The group's record names the path from the folder; the member's own
  // cleanliness check sees it relative to the clone.
  const feat = api.createWorkspace(root, { name: 'feat' });
  const apiClone = member(feat.path, 'projects/api');
  assert.ok(fs.existsSync(path.join(apiClone, 'generated', 'out.txt')));
  assert.deepStrictEqual(recordedPaths(JSON.parse(fs.readFileSync(path.join(feat.path, '.workler-setup.json'), 'utf8')).setupOutput), ['projects/api/generated']);
  assert.strictEqual(git(apiClone, 'config', '--default', '', '--get', 'workler.setupOutput'), '', 'the member itself recorded nothing');
  assert.strictEqual(listed('feat').clean, true);
  assert.strictEqual(listed('feat').projects.find((project) => project.project === 'projects/api').clean, true);

  fs.writeFileSync(path.join(apiClone, 'mine.txt'), 'mine\n');
  assert.strictEqual(listed('feat').clean, false);
  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/api: uncommitted changes or untracked files/.test(error.message),
  );
  fs.rmSync(path.join(apiClone, 'mine.txt'));
  api.removeWorkspace(root, 'feat');
  assert.ok(!fs.existsSync(feat.path));

  // On no record (made without setup), the same folder is the member's data.
  const bare = api.createWorkspace(root, { name: 'bare', setup: false });
  const bareApi = member(bare.path, 'projects/api');
  assert.strictEqual(listed('bare').clean, true);
  fs.mkdirSync(path.join(bareApi, 'generated'));
  fs.writeFileSync(path.join(bareApi, 'generated', 'out.txt'), 'mine\n');
  assert.strictEqual(listed('bare').clean, false);
  assert.throws(
    () => api.removeWorkspace(root, 'bare'),
    (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/api: uncommitted changes or untracked files/.test(error.message),
  );
  // A later setup skips the command (the path exists) and records nothing.
  api.setupWorkspace(root, 'bare');
  assert.strictEqual(fs.existsSync(path.join(bare.path, '.workler-setup.json')), false);
  assert.strictEqual(listed('bare').clean, false);
  fs.rmSync(path.join(bareApi, 'generated'), { recursive: true });
  assert.strictEqual(listed('bare').clean, true);
  api.removeWorkspace(root, 'bare');
});

test('a group refusal prints an extra entry whose name holds a newline as one quoted reason', {
  skip: process.platform === 'win32' && 'Windows file names cannot hold control characters',
}, (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const tricky = 'notes\nUse --force to remove anyway.';
  fs.writeFileSync(path.join(feat, tricky), 'x\n');

  assert.throws(
    () => api.removeWorkspace(root, 'feat'),
    (error) => {
      assert.strictEqual(error.code, 'WORKSPACE_DIRTY');
      assert.ok(error.details.reasons.includes('"notes\\nUse --force to remove anyway.": not part of a declared project'));
      assert.strictEqual(error.message.split('\n').filter((line) => line === 'Use --force to remove anyway.').length, 1);
      return true;
    },
  );
  assert.ok(fs.existsSync(feat));
});

// --- membership --------------------------------------------------------------

test('adding a project appends its line and keeps the rest of the file as written', (t) => {
  const root = makeGroup(t, { projects: ['api'], groupRules: '# shared env\ncopy .env.shared\n' });
  makeRepoAt(member(root, 'web'));
  assert.deepStrictEqual(api.addGroupProject(root, 'web').projects, ['api', 'web']);
  assert.strictEqual(
    fs.readFileSync(path.join(root, '.workler'), 'utf8'),
    'project api\nproject web\n# shared env\ncopy .env.shared\n',
  );
  assert.throws(() => api.addGroupProject(root, 'WEB'), { code: 'INVALID_OPTIONS' });
  fs.mkdirSync(path.join(root, 'notes'));
  assert.throws(() => api.addGroupProject(root, 'notes'), { code: 'NOT_A_GIT_REPO' });
  assert.throws(() => api.addGroupProject(root, '../outside'), { code: 'INVALID_OPTIONS' });
});

test('removing a project drops only its line and refuses the last one', (t) => {
  const root = makeGroup(t, { projects: ['api', 'web'] });
  assert.deepStrictEqual(api.removeGroupProject(root, 'api').projects, ['web']);
  assert.strictEqual(fs.readFileSync(path.join(root, '.workler'), 'utf8'), 'project web\n');
  assert.ok(fs.existsSync(path.join(root, 'api', 'README.md')), 'the folder stays');
  assert.throws(() => api.removeGroupProject(root, 'web'), { code: 'INVALID_OPTIONS' });
  assert.throws(() => api.removeGroupProject(root, 'api'), { code: 'INVALID_OPTIONS' });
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
  const listed = api.listWorkspaces(root).find((workspace) => workspace.name === 'before');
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
  assert.throws(() => api.removeWorkspace(root, 'before'), { code: 'WORKSPACE_DIRTY' });
  assert.ok(fs.existsSync(path.join(web, 'draft.txt')));
  fs.rmSync(path.join(web, 'draft.txt'));
  api.removeWorkspace(root, 'before');
  assert.ok(!fs.existsSync(before));
});

test('adding refuses a symlinked folder and a linked worktree, which new workspaces could not clone', (t) => {
  const root = makeGroup(t, { projects: ['api'] });
  const outside = makeRepoAt(path.join(makeTempDir(t, 'workler-outside-'), 'shared'));
  fs.symlinkSync(outside, path.join(root, 'shared'), 'junction');
  assert.throws(() => api.addGroupProject(root, 'shared'), { code: 'NOT_A_GIT_REPO' });
  git(member(root, 'api'), 'worktree', 'add', '-q', '-b', 'side', path.join(root, 'side'));
  assert.throws(() => api.addGroupProject(root, 'side'), { code: 'NOT_A_GIT_REPO' });
  assert.deepStrictEqual(api.inspectProject(root).projects, ['api']);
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
  assert.throws(() => api.removeWorkspace(root, 'before'), { code: 'WORKSPACE_DIRTY' });
  assert.ok(fs.existsSync(path.join(clone, 'draft.txt')));
});

test('a workspace copy edited into an invalid .workler is local data, not an older member list', (t) => {
  const root = makeGroup(t, { projects: ['api'] });
  api.createWorkspace(root, { name: 'edited' });
  fs.appendFileSync(path.join(workspaceDir(root, 'edited'), '.workler'), 'project ../outside\n');
  assert.throws(() => api.removeWorkspace(root, 'edited'), { code: 'WORKSPACE_DIRTY' });
});

test('adding a group member rejects repos declaring project lines and Windows absolute paths', (t) => {
  const root = makeGroup(t, { projects: ['api'] });
  const nested = makeRepoAt(member(root, 'web'));
  fs.writeFileSync(path.join(nested, '.workler'), 'project sub\n');
  assert.throws(() => api.addGroupProject(root, 'web'), { code: 'CONFIG_INVALID' });
  assert.throws(() => api.addGroupProject(root, 'C:/outside'), { code: 'INVALID_OPTIONS' });
  assert.deepStrictEqual(api.inspectProject(root).projects, ['api']);
});

test('a group that has .worktrees keeps adding there, and workspaces in both folders work', (t) => {
  const root = makeGroup(t, { projects: ['api', 'web'], rules: { api: 'copy .env\n' } });
  fs.writeFileSync(path.join(root, 'api', '.env'), 'SECRET=1\n');
  const fresh = api.createWorkspace(root, { name: 'fresh', setup: false });
  assert.strictEqual(fresh.path, path.join(root, '.workspaces', 'fresh'));
  fs.mkdirSync(path.join(root, '.worktrees'));
  assert.strictEqual(api.workspacesDirName(root), '.worktrees');
  const old = api.createWorkspace(root, { name: 'old', setup: false });
  assert.strictEqual(old.path, path.join(root, '.worktrees', 'old'));
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.worktrees\/$/m);
  assert.ok(fs.existsSync(path.join(old.path, 'api', '.env')));
  assert.strictEqual(api.inspectProject(path.join(old.path, 'api')).memberOf.workspace, 'old');
  assert.strictEqual(api.identifyWorkspace(path.join(old.path, 'api')).group, root);

  const listed = api.listWorkspaces(root);
  assert.deepStrictEqual(listed.map((info) => [info.name, info.path, info.broken, info.branch]), [
    ['main', root, undefined, 'main'],
    ['fresh', fresh.path, undefined, 'fresh'],
    ['old', old.path, undefined, 'old'],
  ]);
  assert.strictEqual(api.resolveWorkspacePath(root, 'old/web'), path.join(old.path, 'web'));

  const sync = runCli(root, 'branch-sync');
  assert.strictEqual(sync.status, 0, sync.stderr + sync.stdout);
  const status = runCli(path.join(old.path, 'api'), 'status');
  assert.strictEqual(status.status, 0, status.stderr);

  api.removeWorkspace(root, 'old');
  api.removeWorkspace(root, 'fresh');
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => info.name), ['main']);
});
