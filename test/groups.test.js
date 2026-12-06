'use strict';
// Project groups: a plain folder whose .workler lists repositories with `project <path>`
// lines. `add` clones each into .workspaces/<name>/<path> as a workspace of its source.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeRepo, makeTempDir, ok, remotes, runCli } = require('./helpers');
const {
  DEFAULT_PROJECTS, branchOf, expectDirty, makeGroup, makeRepoAt, member, refs, workspaceDir, workspaceNamed,
} = require('./group-helpers');

const DIR_LINK = process.platform === 'win32' ? 'junction' : undefined;

// --- configuration -------------------------------------------------------

test('a folder whose .workler declares projects is a project group; without project lines add cannot clone it', (t) => {
  const root = makeGroup(t);
  const { isGroup, projects, gitRepo, marked, initialized, parent, memberOf } = api.inspectProject(root);
  assert.deepStrictEqual(
    { isGroup, projects, gitRepo, marked, initialized, parent, memberOf },
    { isGroup: true, projects: DEFAULT_PROJECTS, gitRepo: false, marked: false, initialized: true, parent: undefined, memberOf: undefined },
  );
  const source = api.inspectProject(member(root, 'projects/api'));
  assert.deepStrictEqual([source.isGroup, source.projects, source.gitRepo], [false, [], true]);

  fs.writeFileSync(path.join(root, '.workler'), 'copy .env\n');
  assert.strictEqual(api.inspectProject(root).isGroup, false);
  assert.throws(() => api.createWorkspace(root, { name: 'feat' }), (error) => error.code === 'NOT_A_GIT_REPO' && /project group/.test(error.message));
});

test('project lines are validated like rule paths and may not overlap anything', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const config = path.join(root, '.workler');
  const expectInvalid = (text, fragment) => {
    fs.writeFileSync(config, text);
    const info = api.inspectProject(root);
    assert.strictEqual(info.isGroup, false, text);
    assert.match(info.configError, fragment, text);
    assert.throws(() => api.createWorkspace(root, { name: 'feat' }), (error) => error.code === 'CONFIG_INVALID' && fragment.test(error.message), text);
    assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false);
  };

  expectInvalid('project projects/api\nlink projects/api/node_modules\n', /rule path overlaps an earlier project/);
  expectInvalid('copy projects\nproject projects/api\n', /project path overlaps an earlier rule/);
  expectInvalid('project projects\nproject projects/api\n', /project path overlaps an earlier project/);
  expectInvalid('project projects/api\nproject projects/api\n', /project path overlaps an earlier project/);
  expectInvalid('project ../elsewhere\n', /paths with "\.\." are not allowed/);
  expectInvalid('project /abs/path\n', /absolute paths are not allowed/);
  expectInvalid('project .workspaces/x\n', /managing \.workspaces is not allowed/);

  fs.writeFileSync(config, '# group\nproject "projects/api"  # the api\n');
  assert.deepStrictEqual(api.inspectProject(root).projects, ['projects/api']);
});

test('a Git repository cannot declare projects, so a group refuses such a member before cloning', (t) => {
  const repo = makeRepo(t, { workler: 'project sub\n' });
  makeRepoAt(path.join(repo, 'sub'));
  assert.strictEqual(api.inspectProject(repo).isGroup, false);
  assert.deepStrictEqual(api.inspectProject(repo).projects, []);
  const root = makeGroup(t, { projects: ['projects/api', 'tools'], rules: { tools: 'project sub\n' } });
  makeRepoAt(member(root, 'tools/sub'));

  for (const [base, pattern] of [[repo, /cannot declare "project" entries/], [root, /^tools: .*cannot declare "project" entries/]]) {
    for (const operation of ['createWorkspace', 'planWorkspaceCreation']) {
      assert.throws(() => api[operation](base, { name: 'feat' }), (error) => error.code === 'CONFIG_INVALID' && pattern.test(error.message));
    }
    assert.strictEqual(fs.existsSync(workspaceDir(base, 'feat')), false);
  }
});

test('a group cannot manage .workler or .workler-setup.json, or guard a setup command with them: Workler writes both into its workspaces', (t) => {
  const root = makeGroup(t, { projects: ['a'] });
  const manage = /a project group cannot manage \.workler(-setup\.json)?/;
  const guard = /a project group cannot guard a setup command with \.workler(-setup\.json)?: Workler writes that file into group workspaces itself/;
  for (const [line, message] of [
    ['link .workler', manage],
    ['copy ./.WORKLER', manage],
    ['copy .workler-setup.json', manage],
    ['setup --if-missing .workler-setup.json/stamp echo hi', guard],
    ['setup --if-missing ./.WORKLER-SETUP.JSON echo hi', guard],
    ['setup --if-missing .workler echo hi', guard],
  ]) {
    fs.writeFileSync(path.join(root, '.workler'), `project a\n${line}\n`);
    assert.match(api.inspectProject(root).configError ?? '', new RegExp(`\\.workler:2:\\d+: ${message.source}`), line);
    for (const operation of ['createWorkspace', 'planWorkspaceCreation']) {
      assert.throws(() => api[operation](root, { name: 'feat' }), (error) => error.code === 'CONFIG_INVALID' && message.test(error.message), line);
    }
    assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false, line);
  }
  // A plain repository keeps its setup record in git config and never pre-writes its .workler.
  for (const workler of ['link .workler\n', 'setup --if-missing .workler-setup.json echo hi\n']) {
    assert.doesNotThrow(() => api.planWorkspaceCreation(makeRepo(t, { workler }), { name: 'feat' }), workler);
  }
});

// --- discovery -----------------------------------------------------------

test('a hand-written group inside an unrelated outer repository is the nearer project, and add ignores its .workspaces/', (t) => {
  const outer = makeRepo(t, { includeWorkler: false });
  const group = path.join(outer, 'services');
  makeRepoAt(path.join(group, 'a'));
  makeRepoAt(path.join(group, 'b'));
  fs.writeFileSync(path.join(group, '.workler'), 'project a\nproject b\ncopy .env.shared\n');
  fs.writeFileSync(path.join(group, '.env.shared'), 'SHARED=1\n');
  fs.mkdirSync(path.join(group, 'docs'));
  fs.mkdirSync(path.join(group, 'a', 'src'));
  assert.strictEqual(fs.existsSync(path.join(group, '.gitignore')), false);

  assert.strictEqual(api.findWorklerRoot(group), group);
  assert.strictEqual(api.findWorklerRoot(path.join(group, 'docs')), group);
  assert.strictEqual(api.findWorklerRoot(path.join(group, 'a', 'src')), path.join(group, 'a'));
  assert.strictEqual(api.findWorklerRoot(outer), outer);

  const feat = api.createWorkspace(group, { name: 'feat' });
  assert.strictEqual(feat.path, workspaceDir(group, 'feat'));
  assert.strictEqual(branchOf(path.join(feat.path, 'a')), 'feat');
  assert.strictEqual(api.findWorklerRoot(feat.path), feat.path);
  assert.strictEqual(api.findWorklerRoot(path.join(group, '.workspaces')), group);
  assert.strictEqual(fs.readFileSync(path.join(group, '.gitignore'), 'utf8'), '.workspaces/\n');
  assert.match(git(outer, 'check-ignore', '-v', 'services/.workspaces/feat/.env.shared'), /services\/\.gitignore:1:\.workspaces\//);

  // A nested group workspace already lives under the group's ignored .workspaces/.
  api.createWorkspace(group, { name: 'feat2' });
  assert.strictEqual(fs.readFileSync(path.join(group, '.gitignore'), 'utf8'), '.workspaces/\n');
  api.createWorkspace(feat.path, { name: 'inner' });
  assert.strictEqual(fs.existsSync(path.join(feat.path, '.gitignore')), false);
});

// --- init ----------------------------------------------------------------

test('init on a plain folder declares the repositories below it and hints at ones added later', (t) => {
  const root = makeGroup(t, { declare: false });
  // Not discovered: too deep, under node_modules, under .workspaces, or a
  // linked `git worktree` (a .git file, not an independent clone).
  makeRepoAt(path.join(root, 'a', 'b', 'c'));
  makeRepoAt(path.join(root, 'node_modules', 'dep'));
  makeRepoAt(path.join(root, '.workspaces', 'old'));
  git(member(root, 'tools'), 'worktree', 'add', '-q', '-b', 'linked', path.join(root, 'linked'));
  assert.deepStrictEqual(api.discoverProjects(root), DEFAULT_PROJECTS);

  const created = ok(runCli(root, 'init'));
  assert.match(created.stdout, /^created .workler$/m);
  assert.doesNotMatch(created.stdout, /warning/);
  const config = fs.readFileSync(path.join(root, '.workler'), 'utf8');
  for (const project of DEFAULT_PROJECTS) {
    assert.ok(config.includes(`\nproject ${project}\n`), config);
    assert.strictEqual(api.inspectProject(member(root, project)).marked, false);
  }
  assert.ok(fs.readFileSync(path.join(root, '.gitignore'), 'utf8').includes('.workspaces/'));

  // Hinted lines are quoted to paste as-is: bare, `has # hash` would declare `has`
  // and start a comment.
  makeRepoAt(path.join(root, 'later'));
  makeRepoAt(path.join(root, 'has # hash'));
  const again = api.initProject(root);
  assert.strictEqual(again.configCreated, false);
  assert.deepStrictEqual(again.projects, DEFAULT_PROJECTS);
  const hint = ok(runCli(root, 'init'));
  assert.match(hint.stdout, /^hint: .*not declared/m);
  const hinted = hint.stdout.split('\n').filter((line) => line.startsWith('  project ')).map((line) => line.trim());
  assert.deepStrictEqual(hinted, ['project "has # hash"', 'project later']);
  fs.appendFileSync(path.join(root, '.workler'), `${hinted.join('\n')}\n`);
  assert.deepStrictEqual(api.inspectProject(root).projects, [...DEFAULT_PROJECTS, 'has # hash', 'later']);
});

test('the init command inside an outer repository initializes the group folder, not the repository', (t) => {
  const outer = makeRepo(t, { includeWorkler: false });
  const group = path.join(outer, 'services');
  makeRepoAt(path.join(group, 'a'));
  makeRepoAt(path.join(group, 'b'));

  const result = ok(runCli(group, 'init'));
  assert.match(result.stdout, /^created .workler$/m);
  assert.deepStrictEqual(api.inspectProject(group).projects, ['a', 'b']);
  assert.strictEqual(fs.existsSync(path.join(outer, '.workler')), false);
  assert.strictEqual(api.inspectProject(outer).marked, false);

  const plain = path.join(outer, 'src');
  fs.mkdirSync(plain);
  ok(runCli(plain, 'init'));
  assert.strictEqual(api.inspectProject(outer).marked, true);
  assert.strictEqual(fs.existsSync(path.join(plain, '.workler')), false);
});

test('init skips a repository it cannot declare: one overlapping a rule, an unwritable name, or a path .workler cannot tell apart', (t) => {
  // `copy shared` would reach into a project at `shared/lib`.
  const ruled = makeGroup(t, { projects: ['projects/api'], declare: false });
  makeRepoAt(path.join(ruled, 'shared', 'lib'));
  fs.writeFileSync(path.join(ruled, '.workler'), 'project projects/api\ncopy shared\n');
  const result = api.initProject(ruled);
  assert.deepStrictEqual(result.projects, ['projects/api']);
  assert.deepStrictEqual(result.overlappingProjects, [{ path: 'shared/lib', overlaps: 'shared' }]);
  const cli = ok(runCli(ruled, 'init'));
  assert.match(cli.stdout, /^skipped shared\/lib: overlaps shared \(/m);
  assert.doesNotMatch(cli.stdout, /project shared/);

  if (process.platform !== 'win32') {
    // Quoting covers a space or one kind of quote; both kinds cannot be spelled.
    // Neither can a backslash: the parser would read `back\slash` as `back/slash`.
    const root = makeGroup(t, { projects: ['projects/api'], declare: false });
    for (const name of [`it's "odd"`, 'back\\slash', 'has space']) {
      makeRepoAt(path.join(root, name));
    }
    const named = api.initProject(root);
    assert.deepStrictEqual(named.projects, ['has space', 'projects/api']);
    assert.deepStrictEqual(named.unwritableProjects, ['back\\slash', `it's "odd"`]);
    assert.ok(fs.readFileSync(named.configPath, 'utf8').includes('\nproject "has space"\n'));
    assert.strictEqual(api.inspectProject(root).configError, undefined);
  }

  // The .workler parser compares paths case-insensitively and rejects a parent declared
  // with its child, so `API` and `api` (or `Projects` and `projects/api`) cannot both be written.
  const probe = makeTempDir(t, 'workler-case-');
  fs.mkdirSync(path.join(probe, 'A'));
  if (!fs.existsSync(path.join(probe, 'a'))) {
    const root = makeGroup(t, { projects: ['api'], declare: false });
    makeRepoAt(path.join(root, 'API'));
    makeRepoAt(path.join(root, 'Projects'));
    makeRepoAt(path.join(root, 'projects', 'api'));
    // Discovery is sorted, so `API` and `Projects` are found first and win.
    const cased = api.initProject(root);
    assert.deepStrictEqual(cased.projects, ['API', 'Projects']);
    assert.deepStrictEqual(cased.overlappingProjects, [
      { path: 'api', overlaps: 'API' },
      { path: 'projects/api', overlaps: 'Projects' },
    ]);
    assert.strictEqual(api.inspectProject(root).configError, undefined);
  }
});

test('init leaves a malformed .workler alone, says so, and still prepares the folder', (t) => {
  const broken = 'frobnicate projects/api\n';
  // A plain folder with no repository above it.
  const root = makeTempDir(t);
  makeRepoAt(path.join(root, 'projects', 'api'));
  fs.writeFileSync(path.join(root, '.workler'), broken);
  const result = api.initProject(root);
  assert.deepStrictEqual([result.configCreated, result.projects, result.discoveredProjects], [false, [], ['projects/api']]);
  assert.match(result.configError, /unknown action/);
  assert.strictEqual(fs.readFileSync(path.join(root, '.workler'), 'utf8'), broken);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.workspaces\/$/m);

  // Inside an outer repository the repositories below still make the folder the project.
  const outer = makeRepo(t, { includeWorkler: false });
  const exclude = path.join(outer, '.git', 'info', 'exclude');
  const readExclude = () => (fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : undefined);
  const excludeBefore = readExclude();
  const services = path.join(outer, 'services');
  makeRepoAt(path.join(services, 'api'));
  fs.writeFileSync(path.join(services, '.workler'), broken);

  const nested = ok(runCli(services, 'init'));
  assert.match(nested.stdout, /^warning: \.workler does not parse and was left as is: .*unknown action/m);
  assert.match(nested.stdout, /^  project api$/m);
  assert.ok(fs.existsSync(path.join(services, '.workspaces')));
  assert.strictEqual(fs.readFileSync(path.join(services, '.workler'), 'utf8'), broken);
  assert.strictEqual(fs.existsSync(path.join(outer, '.workspaces')), false);
  assert.strictEqual(readExclude(), excludeBefore);
});

// --- add -----------------------------------------------------------------

test('add at a group root clones every project into one workspace, in the same layout', (t) => {
  const root = makeGroup(t, {
    rules: { 'projects/api': 'link node_modules\n', 'projects/web': 'copy .env\n' },
    groupRules: 'copy .env.shared\n',
  });
  const progress = [];
  const result = api.createWorkspace(root, { name: 'feat', onProgress: (line) => progress.push(line) });

  const feat = workspaceDir(root, 'feat');
  assert.strictEqual(result.path, feat);
  assert.strictEqual(result.branch, 'feat');
  assert.deepStrictEqual(result.projects.map((project) => project.project), DEFAULT_PROJECTS);
  assert.ok(progress.includes('group rules'));
  assert.strictEqual(fs.readFileSync(path.join(feat, '.workler'), 'utf8'), fs.readFileSync(path.join(root, '.workler'), 'utf8'));
  assert.strictEqual(fs.readFileSync(path.join(feat, '.env.shared'), 'utf8'), 'SHARED=1\n');

  for (const entry of result.projects) {
    const source = member(root, entry.project);
    const clone = member(feat, entry.project);
    assert.deepStrictEqual([entry.root, entry.path, entry.head], [source, clone, git(source, 'rev-parse', 'HEAD')]);
    assert.strictEqual(branchOf(clone), 'feat');
    assert.strictEqual(git(clone, 'config', '--get', 'workler.group'), root);
    assert.strictEqual(git(clone, 'config', '--get', 'workler.groupProject'), entry.project);
    assert.strictEqual(remotes(clone)['workler-root'], source);
    assert.strictEqual(fs.existsSync(path.join(clone, '.workspaces')), false);
  }

  const link = path.join(feat, 'projects', 'api', 'node_modules');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.realpathSync(link), fs.realpathSync(path.join(root, 'projects', 'api', 'node_modules')));
  assert.strictEqual(fs.readFileSync(path.join(feat, 'projects', 'web', '.env'), 'utf8'), 'SECRET=1\n');
});

test('branch options apply to every member', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  git(member(root, 'projects/api'), 'branch', 'topic');

  // --branch: reused where it exists, created from HEAD elsewhere.
  const topic = api.createWorkspace(root, { name: 'topic-ws', branch: 'topic' });
  assert.strictEqual(topic.branch, 'topic');
  for (const project of projects) {
    assert.strictEqual(branchOf(member(topic.path, project)), 'topic');
  }

  const based = api.createWorkspace(root, { name: 'based', base: 'main', branch: 'feature/x' });
  assert.strictEqual(based.branch, 'feature/x');

  for (const project of projects) {
    git(member(root, project), 'tag', 'v1');
  }
  const tagged = api.createWorkspace(root, { name: 'tagged', checkout: 'v1' });
  assert.strictEqual(tagged.detached, true);
  assert.strictEqual(tagged.branch, undefined);
  assert.ok(tagged.projects.every((project) => project.detached && project.branch === undefined));
  assert.match(runCli(root, 'list').stdout, /^tagged\s+detached\s+/m);
});

test('add is all-or-nothing: an existing branch, a bad ref or a declared folder that is no repository clones nothing', (t) => {
  const root = makeGroup(t);
  git(member(root, 'projects/web'), 'branch', 'feat');
  assert.throws(
    () => api.createWorkspace(root, { name: 'feat' }),
    (error) => error.code === 'BRANCH_EXISTS' && error.message.startsWith('projects/web: ') && error.details.project === 'projects/web',
  );
  assert.throws(
    () => api.createWorkspace(root, { name: 'other', base: 'no-such-ref' }),
    (error) => error.code === 'BAD_REF' && error.message.startsWith('projects/api: '),
  );
  const cli = runCli(root, 'add', 'feat');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /projects\/web: /);

  fs.mkdirSync(path.join(root, 'notes'));
  fs.appendFileSync(path.join(root, '.workler'), 'project notes\n');
  assert.throws(
    () => api.createWorkspace(root, { name: 'third' }),
    (error) => error.code === 'NOT_A_GIT_REPO' && error.details.project === 'notes' && /project notes/.test(error.message),
  );
  for (const name of ['feat', 'other', 'third']) {
    assert.strictEqual(fs.existsSync(workspaceDir(root, name)), false, name);
  }

  const [main] = api.listWorkspaces(root);
  assert.strictEqual(main.projects.find((project) => project.project === 'notes').broken, 'not a Git repository top level');
  assert.match(main.broken, /notes: not a Git repository top level/);
  const status = ok(runCli(root, 'status'));
  assert.match(status.stdout, /^main\/notes\s+-\s+-\s+broken: not a Git repository top level\s+-$/m);
  fs.rmSync(path.join(root, 'projects', 'api'), { recursive: true });
  assert.match(runCli(root, 'status').stdout, /^main\/projects\/api\s+-\s+-\s+broken: missing\s+-$/m);
});

test('the plan lists one checkout per member, add --dry-run creates nothing, and both head the group rules', (t) => {
  const root = makeGroup(t, { groupRules: 'copy .env.shared\n' });
  fs.writeFileSync(path.join(root, 'projects', 'api', 'scratch.txt'), 'wip\n');
  const warning = 'projects/api has uncommitted changes; its clone will only contain committed tracked files';

  const plan = api.planWorkspaceCreation(root, { name: 'feat' });
  assert.strictEqual(plan.target, workspaceDir(root, 'feat'));
  assert.deepStrictEqual(plan.projects.map((entry) => [entry.project, entry.checkout.kind]), DEFAULT_PROJECTS.map((project) => [project, 'create-branch']));
  assert.strictEqual(plan.projects[0].target, member(plan.target, 'projects/api'));
  assert.deepStrictEqual(plan.warnings, [warning]);

  const dry = ok(runCli(root, 'add', 'feat', '--dry-run'));
  assert.match(dry.stdout, /^dry run: nothing will be created$/m);
  assert.match(dry.stdout, /^warning: projects\/api has uncommitted changes/m);
  assert.ok(dry.stdout.includes(`would clone ${member(root, 'projects/web')}`));
  assert.match(dry.stdout, /^would create branch feat from HEAD$/m);
  assert.strictEqual(fs.existsSync(plan.target), false);
  const lines = dry.stdout.split('\n');
  assert.match(lines[lines.indexOf('group rules') + 1], /^would {2}copy \.env\.shared/);

  // add leaves the lock directory .workspaces/ in each source and nothing excludes it:
  // Git lists it as untracked while the lock file is inside, which is when the clean check runs.
  const add = ok(runCli(root, 'add', 'feat'));
  assert.ok(add.stdout.split('\n').includes('group rules'), add.stdout);
  assert.ok(fs.existsSync(path.join(member(root, 'tools'), '.workspaces')));
  const again = ok(runCli(root, 'add', 'feat2'));
  assert.deepStrictEqual(again.stdout.split('\n').filter((line) => line.startsWith('warning:')), [`warning: ${warning}`]);
});

// --- list, status, path --------------------------------------------------

test('list shows a group workspace as one line; status shows every member', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const added = ok(runCli(root, 'add', 'feat'));
  assert.match(added.stdout, /^done {3}feat$/m);
  const feat = workspaceDir(root, 'feat');

  const [main, workspace, ...rest] = api.listWorkspaces(root);
  assert.deepStrictEqual(rest, []);
  assert.deepStrictEqual([main.name, main.isMain, main.path, main.branch], ['main', true, root, 'main']);
  assert.deepStrictEqual(main.projects.map((project) => project.path), projects.map((project) => member(root, project)));
  assert.deepStrictEqual([workspace.name, workspace.path, workspace.branch, workspace.clean, workspace.broken], ['feat', feat, 'feat', true, undefined]);
  assert.deepStrictEqual(workspace.projects.map((project) => [project.project, project.isClone, project.branch, project.clean]), [
    ['projects/api', true, 'feat', true],
    ['tools', true, 'feat', true],
  ]);

  const listed = ok(runCli(root, 'list'));
  assert.match(listed.stdout, /^feat\s+feat\s+/m);
  assert.doesNotMatch(listed.stdout, /projects\/api/);
  const status = ok(runCli(root, 'status'));
  for (const name of ['main/projects/api', 'main/tools', 'feat/projects/api', 'feat/tools']) {
    assert.match(status.stdout, new RegExp(`^${name}\\s+(main|feat)\\s+no upstream\\s+clean\\s`, 'm'));
  }

  git(member(feat, 'projects/api'), 'checkout', '-q', '-b', 'other');
  fs.writeFileSync(path.join(feat, 'tools', 'note.txt'), 'x\n');
  const mixed = api.listWorkspaces(root)[1];
  assert.deepStrictEqual([mixed.branch, mixed.clean], [undefined, false]);
  assert.match(runCli(root, 'list').stdout, /^feat\s+mixed\s+/m);
});

test('a group workspace with members missing, never cloned or deleted later, is listed as incomplete and can be removed', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'projects/web'] });
  // What createWorkspace leaves behind when the first member clone fails.
  const failed = workspaceDir(root, 'failed');
  fs.mkdirSync(failed, { recursive: true });
  fs.copyFileSync(path.join(root, '.workler'), path.join(failed, '.workler'));
  const empty = workspaceNamed(root, 'failed');
  assert.strictEqual(empty.isClone, true);
  assert.strictEqual(empty.broken, 'projects/api: missing (not cloned); projects/web: missing (not cloned)');
  assert.deepStrictEqual(empty.projects.map((project) => project.isClone), [false, false]);
  assert.match(runCli(root, 'list').stdout, /^failed\s+incomplete\s+/m);
  assert.deepStrictEqual(api.removeWorkspace(root, 'failed'), { name: 'failed', path: failed });
  assert.strictEqual(fs.existsSync(failed), false);

  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  fs.rmSync(member(feat, 'projects/web'), { recursive: true });
  // Even without the .workler copy the clones identify the workspace.
  fs.rmSync(path.join(feat, '.workler'));
  const workspace = workspaceNamed(root, 'feat');
  assert.deepStrictEqual([workspace.isClone, workspace.branch, workspace.clean], [true, undefined, undefined]);
  assert.strictEqual(workspace.broken, 'projects/web: missing (not cloned)');
  assert.match(runCli(root, 'list').stdout, /^feat\s+incomplete\s+/m);
  assert.match(runCli(root, 'status').stdout, /^feat\/projects\/web\s+-\s+-\s+broken: missing \(not cloned\)\s+-$/m);

  fs.mkdirSync(member(feat, 'projects/web'));
  fs.writeFileSync(path.join(member(feat, 'projects/web'), 'x.txt'), 'x\n');
  fs.mkdirSync(path.join(root, '.workspaces', 'junk'));
  fs.writeFileSync(path.join(root, '.workspaces', 'junk', 'x.txt'), 'x\n');
  const status = runCli(root, 'status');
  assert.match(status.stdout, /^feat\/projects\/web\s+-\s+-\s+broken: missing .git \(not a clone\)\s+unknown: workspace repository is missing or broken$/m);
  assert.match(status.stdout, /^junk\s+-\s+-\s+broken: not a group workspace/m);
  assert.doesNotMatch(runCli(root, 'list').stdout, /^junk/m);
  assert.deepStrictEqual(api.listWorkspaces(root).map((info) => [info.name, info.isClone]), [['main', true], ['feat', true], ['junk', false]]);

  // The not-a-clone member holds unknown data; the never-cloned one alone does not.
  expectDirty(root, 'feat', /projects\/web: not a Git clone/);
  fs.rmSync(member(feat, 'projects/web'), { recursive: true });
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
});

test('a symbolic link at a member path is local data: remove refuses, --force deletes only the link', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const source = path.join(root, 'projects', 'api');
  const link = member(feat, 'projects/api');

  // First a dangling link, then a link straight at the source repository.
  fs.rmSync(link, { recursive: true });
  fs.symlinkSync(path.join(root, 'does-not-exist'), link);
  for (const target of [undefined, source]) {
    if (target) {
      fs.unlinkSync(link);
      fs.symlinkSync(target, link, DIR_LINK);
    }
    const workspace = workspaceNamed(root, 'feat');
    assert.strictEqual(workspace.broken, 'projects/api: a symbolic link, not a clone');
    assert.strictEqual(workspace.clean, undefined);
    assert.match(runCli(root, 'status').stdout, /^feat\/projects\/api\s+-\s+-\s+broken: a symbolic link, not a clone\s+unknown: workspace repository is missing or broken$/m);
    expectDirty(root, 'feat', /projects\/api: a symbolic link, not a clone/);
    assert.strictEqual(fs.existsSync(feat), true);
  }

  const applied = ok(runCli(root, 'apply', 'feat'));
  assert.match(applied.stdout, /^project projects\/api: skipped \(a symbolic link, not a clone\)$/m);
  const one = runCli(root, 'apply', 'feat/projects/api');
  assert.strictEqual(one.status, 1);
  assert.match(one.stderr, /projects\/api in workspace feat is a symbolic link, not a clone/);

  assert.deepStrictEqual(api.removeWorkspace(root, 'feat', { force: true }), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.strictEqual(fs.lstatSync(path.join(source, '.git')).isDirectory(), true);
  assert.ok(fs.readdirSync(source).length > 1);
});

test('a source repository behind a symbolic link is refused: nothing reaches what the link points at', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'] });
  api.createWorkspace(root, { name: 'feat' });
  const namespace = api.groupRefNamespace(root);

  // `projects/api` then resolves to a repository outside the group.
  const outside = makeTempDir(t, 'workler-outside-');
  fs.renameSync(path.join(root, 'projects'), path.join(outside, 'projects'));
  fs.symlinkSync(path.join(outside, 'projects'), path.join(root, 'projects'), DIR_LINK);
  const externalApi = path.join(outside, 'projects', 'api');
  const snapshot = () => ({ files: fs.readdirSync(externalApi).sort(), head: git(externalApi, 'rev-parse', 'HEAD') });
  const externalBefore = snapshot();

  const [main] = api.listWorkspaces(root);
  const sourceOf = (project) => main.projects.find((entry) => entry.project === project);
  assert.strictEqual(sourceOf('projects/api').broken, 'behind a symbolic link at projects, not a repository');
  assert.strictEqual(sourceOf('tools').broken, undefined);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 1, status.stderr);
  assert.match(status.stdout, /^main\/projects\/api\s+-\s+-\s+broken: behind a symbolic link at projects, not a repository\s+-$/m);

  const synced = ok(runCli(root, 'sync'));
  assert.match(synced.stdout, /main\/projects\/api\s+skipped \(broken: behind a symbolic link at projects, not a repository\)/);
  const branchSync = ok(runCli(root, 'branch-sync'));
  assert.match(branchSync.stdout, /^  skipped \(source main\/projects\/api is broken: behind a symbolic link at projects, not a repository\)$/m);
  assert.deepStrictEqual(refs(externalApi, namespace), []);
  assert.ok(refs(path.join(root, 'tools'), namespace).includes(`${namespace}/feat/feat`));

  const applied = ok(runCli(root, 'apply', 'feat'));
  assert.match(applied.stdout, /^project projects\/api: skipped \(source main\/projects\/api is behind a symbolic link at projects, not a repository\)$/m);
  assert.match(applied.stdout, /^project tools$/m);
  const one = runCli(root, 'apply', 'feat/projects/api');
  assert.strictEqual(one.status, 1);
  assert.match(one.stderr, /source main\/projects\/api is behind a symbolic link at projects, not a repository/);

  assert.throws(
    () => api.createWorkspace(root, { name: 'other' }),
    (error) => error.code === 'NOT_A_GIT_REPO' && error.details.project === 'projects/api'
      && /behind a symbolic link at projects, not a repository/.test(error.message),
  );
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'other')), false);

  assert.deepStrictEqual(snapshot(), externalBefore);

  // The repository behind the link gets a `copy secret` rule that bare `apply`
  // inside the member clone must not follow.
  const memberApi = path.join(workspaceDir(root, 'feat'), 'projects', 'api');
  fs.writeFileSync(path.join(externalApi, '.workler'), 'copy secret\n');
  fs.writeFileSync(path.join(externalApi, 'secret'), 'leak\n');
  const memberInfo = api.inspectProject(memberApi);
  assert.strictEqual(memberInfo.parent, undefined);
  assert.deepStrictEqual(memberInfo.memberOf, { group: fs.realpathSync(root), workspace: 'feat', project: 'projects/api' });
  const bare = runCli(memberApi, 'apply');
  assert.strictEqual(bare.status, 1);
  assert.match(bare.stderr, /source main\/projects\/api is behind a symbolic link at projects, not a repository/);
  assert.strictEqual(fs.existsSync(path.join(memberApi, 'secret')), false);
});

test('a source replaced by a plain folder is refused by bare apply inside the member', (t) => {
  const root = makeGroup(t, { projects: ['tools'] });
  api.createWorkspace(root, { name: 'feat' });
  const memberTools = path.join(workspaceDir(root, 'feat'), 'tools');
  const sourceTools = path.join(root, 'tools');
  assert.strictEqual(api.inspectProject(memberTools).parent, fs.realpathSync(sourceTools));

  fs.rmSync(sourceTools, { recursive: true, force: true });
  fs.mkdirSync(sourceTools);
  fs.writeFileSync(path.join(sourceTools, '.workler'), 'copy secret\n');
  fs.writeFileSync(path.join(sourceTools, 'secret'), 'leak\n');

  const info = api.inspectProject(memberTools);
  assert.strictEqual(info.parent, undefined);
  assert.deepStrictEqual(info.memberOf, { group: fs.realpathSync(root), workspace: 'feat', project: 'tools' });
  const bare = runCli(memberTools, 'apply');
  assert.strictEqual(bare.status, 1);
  assert.match(bare.stderr, /source main\/tools is [^\n]*not a (Git )?repository/);
  assert.strictEqual(fs.existsSync(path.join(memberTools, 'secret')), false);

  const applied = ok(runCli(root, 'apply', 'feat'));
  assert.match(applied.stdout, /^project tools: skipped \(source main\/tools is [^)]*not a (Git )?repository[^)]*\)$/m);
  assert.strictEqual(fs.existsSync(path.join(memberTools, 'secret')), false);
});

test('a symbolic link on the way to a nested member is never followed: status, apply, branch-sync and remove treat the member as local data', (t) => {
  const root = makeGroup(t);
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const sourceApi = path.join(root, 'projects', 'api');
  const sourceWeb = path.join(root, 'projects', 'web');
  // `add` and `branch-sync` at the group root lock each usable source, which
  // leaves an empty .workspaces/ (the lock directory) behind; ignore it.
  const withoutLockDir = (dir) => fs.readdirSync(dir).filter((entry) => entry !== '.workspaces').sort();
  const before = { api: withoutLockDir(sourceApi), web: withoutLockDir(sourceWeb) };

  // A link to the group's own `projects` folder puts the source repositories
  // exactly where the members are expected, behind the link.
  fs.rmSync(path.join(feat, 'projects'), { recursive: true });
  fs.symlinkSync(path.join(root, 'projects'), path.join(feat, 'projects'), DIR_LINK);

  const workspace = workspaceNamed(root, 'feat');
  assert.match(workspace.broken, /projects\/api: behind a symbolic link at projects, not a clone/);
  assert.match(workspace.broken, /projects\/web: behind a symbolic link at projects, not a clone/);
  assert.strictEqual(workspace.clean, undefined);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 1, status.stderr);
  for (const project of ['api', 'web']) {
    assert.match(status.stdout, new RegExp(`^feat/projects/${project}\\s+-\\s+-\\s+broken: behind a symbolic link at projects, not a clone\\s+unknown: workspace repository is missing or broken$`, 'm'));
  }
  assert.match(status.stdout, /^feat\/tools\s+feat\s/m);

  const applied = ok(runCli(root, 'apply', 'feat'));
  assert.match(applied.stdout, /^project projects\/api: skipped \(behind a symbolic link at projects, not a clone\)$/m);
  assert.match(applied.stdout, /^project projects\/web: skipped \(behind a symbolic link at projects, not a clone\)$/m);
  assert.match(applied.stdout, /^project tools$/m);
  const one = runCli(root, 'apply', 'feat/projects/web');
  assert.strictEqual(one.status, 1);
  assert.match(one.stderr, /projects\/web in workspace feat is behind a symbolic link at projects, not a clone/);

  const namespace = api.groupRefNamespace(root);
  runCli(root, 'branch-sync');
  const mirrored = refs(path.join(root, 'tools'), namespace);
  assert.ok(mirrored.includes(`${namespace}/feat/feat`), mirrored.join(', '));
  assert.ok(mirrored.every((ref) => ref.startsWith(`${namespace}/feat/`)), mirrored.join(', '));
  assert.deepStrictEqual(refs(sourceApi, 'refs/workler-group'), []);
  assert.deepStrictEqual(refs(sourceWeb, 'refs/workler-group'), []);

  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) =>
    error.code === 'WORKSPACE_DIRTY'
    && /projects\/api: behind a symbolic link at projects, not a clone/.test(error.message)
    && /projects\/web: behind a symbolic link at projects, not a clone/.test(error.message)
    && !/not part of a declared project/.test(error.message));
  assert.strictEqual(fs.existsSync(feat), true);
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat', { force: true }), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
  assert.deepStrictEqual(withoutLockDir(sourceApi), before.api);
  assert.deepStrictEqual(withoutLockDir(sourceWeb), before.web);
  for (const dir of [sourceApi, sourceWeb]) {
    if (fs.existsSync(path.join(dir, '.workspaces'))) {
      assert.deepStrictEqual(fs.readdirSync(path.join(dir, '.workspaces')), [], `${dir}: only the released lock directory`);
    }
  }
  assert.strictEqual(fs.lstatSync(path.join(sourceApi, '.git')).isDirectory(), true);
});

test('path resolves a workspace, one member of it, and a source repository', (t) => {
  const root = makeGroup(t);
  const feat = api.createWorkspace(root, { name: 'feat' }).path;

  assert.strictEqual(api.resolveWorkspacePath(root, 'main'), root);
  assert.strictEqual(api.resolveWorkspacePath(root, 'feat'), feat);
  assert.strictEqual(api.resolveWorkspacePath(root, 'feat/projects/api'), member(feat, 'projects/api'));
  assert.strictEqual(api.resolveWorkspacePath(root, 'feat/projects/api/'), member(feat, 'projects/api'));
  assert.strictEqual(api.resolveWorkspacePath(root, 'feat\\tools'), member(feat, 'tools'));
  assert.strictEqual(api.resolveWorkspacePath(root, 'main/projects/web'), member(root, 'projects/web'));
  assert.throws(() => api.resolveWorkspacePath(root, 'feat/projects'), (error) => error.code === 'WORKSPACE_NOT_FOUND' && /declared projects: projects\/api, projects\/web, tools/.test(error.message));
  assert.throws(() => api.resolveWorkspacePath(root, 'nope'), (error) => error.code === 'WORKSPACE_NOT_FOUND');
  assert.throws(() => api.resolveWorkspacePath(root, 'nope/projects/api'), (error) => error.code === 'WORKSPACE_NOT_FOUND');

  assert.strictEqual(ok(runCli(root, 'path', 'feat/projects/api')).stdout.trim(), member(feat, 'projects/api'));
  assert.strictEqual(runCli(root, 'path', 'feat').stdout.trim(), feat);
  assert.strictEqual(runCli(root, 'path', 'feat/nope').status, 1);

  // Outside a group a slash is just part of an unknown name.
  const repo = makeRepo(t);
  assert.throws(() => api.resolveWorkspacePath(repo, 'main/x'), (error) => error.code === 'WORKSPACE_NOT_FOUND');
});
