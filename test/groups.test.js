'use strict';
// Project groups: a plain folder whose .workler lists repositories with `project <path>`
// lines. `add` clones each into .workspaces/<name>/<path> as a workspace of its source.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeRepo, makeTempDir, remotes, runCli } = require('./helpers');
const { DEFAULT_PROJECTS, branchOf, makeGroup, makeRepoAt, member, refs, workspaceDir } = require('./group-helpers');

// --- configuration -------------------------------------------------------

test('a folder whose .workler declares projects is a project group', (t) => {
  const root = makeGroup(t);
  const info = api.inspectProject(root);
  assert.strictEqual(info.isGroup, true);
  assert.deepStrictEqual(info.projects, DEFAULT_PROJECTS);
  assert.strictEqual(info.gitRepo, false);
  assert.strictEqual(info.marked, false);
  assert.strictEqual(info.initialized, true);
  assert.strictEqual(info.parent, undefined);
  assert.strictEqual(info.memberOf, undefined);

  const source = api.inspectProject(member(root, 'projects/api'));
  assert.strictEqual(source.isGroup, false);
  assert.deepStrictEqual(source.projects, []);
  assert.strictEqual(source.gitRepo, true);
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
  expectInvalid('project .git\n', /managing \.git is not allowed/);
  expectInvalid('project\n', /missing path after "project"/);
  expectInvalid('prject projects/api\n', /unknown action "prject"/);

  fs.writeFileSync(config, '# group\nproject "projects/api"  # the api\n');
  assert.deepStrictEqual(api.inspectProject(root).projects, ['projects/api']);
});

test('a Git repository cannot declare projects', (t) => {
  const repo = makeRepo(t, { workler: 'project sub\n' });
  makeRepoAt(path.join(repo, 'sub'));

  assert.strictEqual(api.inspectProject(repo).isGroup, false);
  assert.deepStrictEqual(api.inspectProject(repo).projects, []);
  for (const operation of [() => api.createWorkspace(repo, { name: 'feat' }), () => api.planWorkspaceCreation(repo, { name: 'feat' })]) {
    assert.throws(operation, (error) => error.code === 'CONFIG_INVALID' && /cannot declare "project" entries/.test(error.message));
  }
  assert.strictEqual(fs.existsSync(workspaceDir(repo, 'feat')), false);
});

test('a member repository cannot declare projects either: the group refuses before cloning', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'tools'], rules: { tools: 'project sub\n' } });
  makeRepoAt(member(root, 'tools/sub'));

  for (const operation of [() => api.createWorkspace(root, { name: 'feat' }), () => api.planWorkspaceCreation(root, { name: 'feat' })]) {
    assert.throws(
      operation,
      (error) => error.code === 'CONFIG_INVALID' && error.details.project === 'tools' && /^tools: .*cannot declare "project" entries/.test(error.message),
    );
  }
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false);
});

test('a non-Git folder without project lines is still not something add can clone', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'], declare: false });
  fs.writeFileSync(path.join(root, '.workler'), 'copy .env\n');
  assert.strictEqual(api.inspectProject(root).isGroup, false);
  assert.throws(() => api.createWorkspace(root, { name: 'feat' }), (error) => error.code === 'NOT_A_GIT_REPO' && /project group/.test(error.message));
});

// --- discovery -----------------------------------------------------------

test('discovery: the group root, a folder between projects, and a project itself', (t) => {
  const root = makeGroup(t);
  assert.strictEqual(api.findWorklerRoot(root), root);
  assert.strictEqual(api.findWorklerRoot(path.join(root, 'projects')), root);
  assert.strictEqual(api.findWorklerRoot(path.join(root, '.workspaces')), root);

  const inside = path.join(member(root, 'projects/api'), 'src');
  fs.mkdirSync(inside);
  assert.strictEqual(api.findWorklerRoot(inside), member(root, 'projects/api'));
  assert.strictEqual(api.findWorklerRoot(member(root, 'tools')), member(root, 'tools'));
});

test('add on a hand-written group ignores .workspaces/ in .gitignore, as init does', (t) => {
  const outer = makeRepo(t, { includeWorkler: false });
  const group = path.join(outer, 'services');
  makeRepoAt(path.join(group, 'a'));
  fs.writeFileSync(path.join(group, '.workler'), 'project a\ncopy .env.shared\n');
  fs.writeFileSync(path.join(group, '.env.shared'), 'SHARED=1\n');
  assert.strictEqual(fs.existsSync(path.join(group, '.gitignore')), false);

  const feat = api.createWorkspace(group, { name: 'feat' });
  assert.strictEqual(fs.readFileSync(path.join(group, '.gitignore'), 'utf8'), '.workspaces/\n');
  assert.match(git(outer, 'check-ignore', '-v', 'services/.workspaces/feat/.env.shared'), /services\/\.gitignore:1:\.workspaces\//);

  // A nested group workspace already lives under the group's ignored .workspaces/.
  api.createWorkspace(group, { name: 'feat2' });
  assert.strictEqual(fs.readFileSync(path.join(group, '.gitignore'), 'utf8'), '.workspaces/\n');
  api.createWorkspace(feat.path, { name: 'inner' });
  assert.strictEqual(fs.existsSync(path.join(feat.path, '.gitignore')), false);
});

test('a hand-written group in a tracked folder named .workspaces still gets its own ignore line', (t) => {
  // Here .workspaces/tools is tracked content of a plain outer repository, not a
  // Workler workspace, so only the group's own .gitignore keeps its clones out of Git.
  const outer = makeRepo(t, { includeWorkler: false });
  fs.rmSync(path.join(outer, '.gitignore'), { force: true });
  fs.rmSync(path.join(outer, '.git', 'info', 'exclude'), { force: true });
  const group = path.join(outer, '.workspaces', 'tools');
  makeRepoAt(path.join(group, 'projects', 'api'));
  fs.writeFileSync(path.join(group, '.workler'), 'project projects/api\ncopy .env.shared\n');
  fs.writeFileSync(path.join(group, '.env.shared'), 'SHARED=1\n');
  git(outer, 'add', '-f', '.workspaces/tools/.workler', '.workspaces/tools/.env.shared');
  assert.strictEqual(fs.existsSync(path.join(group, '.gitignore')), false);

  const feat = api.createWorkspace(group, { name: 'feat' });
  assert.strictEqual(fs.readFileSync(path.join(group, '.gitignore'), 'utf8'), '.workspaces/\n');
  assert.match(
    git(outer, 'check-ignore', '-v', '.workspaces/tools/.workspaces/feat/.env.shared'),
    /\.workspaces\/tools\/\.gitignore:1:\.workspaces\//,
  );
  const leaked = git(outer, 'status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter((line) => line.includes('tools/.workspaces/'));
  assert.deepStrictEqual(leaked, []);

  api.createWorkspace(feat.path, { name: 'inner' });
  assert.strictEqual(fs.existsSync(path.join(feat.path, '.gitignore')), false);
});

test('a group-level rule for .workler is a configuration error: add writes that file into every group workspace', (t) => {
  const root = makeGroup(t, { projects: ['a'] });
  for (const line of ['link .workler', 'copy .workler', 'copy ./.WORKLER']) {
    fs.writeFileSync(path.join(root, '.workler'), `project a\n${line}\n`);
    assert.match(api.inspectProject(root).configError ?? '', /\.workler:2:\d+: a project group cannot manage \.workler/, line);
    for (const operation of [() => api.createWorkspace(root, { name: 'feat' }), () => api.planWorkspaceCreation(root, { name: 'feat' })]) {
      assert.throws(operation, (error) => error.code === 'CONFIG_INVALID' && /cannot manage \.workler/.test(error.message), line);
    }
    assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false, line);
  }
  const { status, stderr } = runCli(root, 'add', 'feat');
  assert.strictEqual(status, 1);
  assert.match(stderr, /cannot manage \.workler/);
  // A plain repository's .workler is never pre-written into its workspaces.
  const repo = makeRepo(t, { workler: 'link .workler\n' });
  assert.doesNotThrow(() => api.planWorkspaceCreation(repo, { name: 'feat' }));
});

test('a group inside an unrelated outer repository is the nearer project', (t) => {
  const outer = makeRepo(t, { includeWorkler: false });
  const group = path.join(outer, 'services');
  makeRepoAt(path.join(group, 'a'));
  makeRepoAt(path.join(group, 'b'));
  fs.writeFileSync(path.join(group, '.workler'), 'project a\nproject b\n');

  assert.strictEqual(api.findWorklerRoot(group), group);
  const between = path.join(group, 'docs');
  fs.mkdirSync(between);
  assert.strictEqual(api.findWorklerRoot(between), group);
  assert.strictEqual(api.findWorklerRoot(path.join(group, 'a')), path.join(group, 'a'));
  assert.strictEqual(api.findWorklerRoot(outer), outer);

  const result = api.createWorkspace(group, { name: 'feat' });
  assert.strictEqual(result.path, workspaceDir(group, 'feat'));
  assert.strictEqual(branchOf(path.join(result.path, 'a')), 'feat');
  assert.strictEqual(api.findWorklerRoot(result.path), result.path);
});

// --- init ----------------------------------------------------------------

test('init on a plain folder discovers the repositories below it and declares them', (t) => {
  const root = makeGroup(t, { declare: false });
  // Not discovered: too deep, under node_modules, under .workspaces, or a
  // linked `git worktree` (a .git file, not an independent clone).
  makeRepoAt(path.join(root, 'a', 'b', 'c'));
  makeRepoAt(path.join(root, 'node_modules', 'dep'));
  makeRepoAt(path.join(root, '.workspaces', 'old'));
  git(member(root, 'tools'), 'worktree', 'add', '-q', '-b', 'linked', path.join(root, 'linked'));

  assert.deepStrictEqual(api.discoverProjects(root), DEFAULT_PROJECTS);

  const result = api.initProject(root);
  assert.strictEqual(result.configCreated, true);
  assert.strictEqual(result.gitRepo, false);
  assert.deepStrictEqual(result.projects, DEFAULT_PROJECTS);
  assert.deepStrictEqual(result.discoveredProjects, DEFAULT_PROJECTS);
  const config = fs.readFileSync(result.configPath, 'utf8');
  for (const project of DEFAULT_PROJECTS) {
    assert.ok(config.includes(`\nproject ${project}\n`), config);
  }
  assert.ok(fs.readFileSync(result.gitignorePath, 'utf8').includes('.workspaces/'));
  assert.deepStrictEqual(api.inspectProject(root).projects, DEFAULT_PROJECTS);

  const again = api.initProject(root);
  assert.strictEqual(again.configCreated, false);
  assert.deepStrictEqual(again.projects, DEFAULT_PROJECTS);

  for (const project of DEFAULT_PROJECTS) {
    assert.strictEqual(api.inspectProject(member(root, project)).marked, false);
  }
});

test('the init command prepares a group folder and hints at undeclared repositories', (t) => {
  const root = makeGroup(t, { declare: false });
  const created = runCli(root, 'init');
  assert.strictEqual(created.status, 0, created.stderr);
  assert.match(created.stdout, /^created .workler$/m);
  assert.match(created.stdout, /^project projects\/api$/m);
  assert.match(created.stdout, /^project tools$/m);
  assert.match(created.stdout, /^ready {3}.workspaces$/m);
  assert.match(created.stdout, /^ignored .workspaces\/ in .gitignore$/m);
  assert.doesNotMatch(created.stdout, /warning/);

  // Hinted lines are quoted to paste as-is: bare, `has # hash` would declare `has`
  // and start a comment.
  makeRepoAt(path.join(root, 'later'));
  makeRepoAt(path.join(root, 'has # hash'));
  const again = runCli(root, 'init');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stdout, /^exists {2}.workler$/m);
  assert.match(again.stdout, /^hint: .*not declared/m);
  assert.match(again.stdout, /^ {2}project "has # hash"$/m);
  assert.match(again.stdout, /^ {2}project later$/m);
  assert.deepStrictEqual(api.inspectProject(root).projects, DEFAULT_PROJECTS);
  const hinted = again.stdout.split('\n').filter((line) => line.startsWith('  project ')).map((line) => line.trim());
  fs.appendFileSync(path.join(root, '.workler'), `${hinted.join('\n')}\n`);
  assert.deepStrictEqual(api.inspectProject(root).projects, [...DEFAULT_PROJECTS, 'has # hash', 'later']);
});

test('the init command inside an outer repository initializes the group folder, not the repository', (t) => {
  const outer = makeRepo(t, { includeWorkler: false });
  const group = path.join(outer, 'services');
  makeRepoAt(path.join(group, 'a'));
  makeRepoAt(path.join(group, 'b'));

  const result = runCli(group, 'init');
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /^created .workler$/m);
  assert.match(result.stdout, /^project a$/m);
  assert.deepStrictEqual(api.inspectProject(group).projects, ['a', 'b']);
  assert.strictEqual(fs.existsSync(path.join(outer, '.workler')), false);
  assert.strictEqual(api.inspectProject(outer).marked, false);

  const plain = path.join(outer, 'src');
  fs.mkdirSync(plain);
  const repoInit = runCli(plain, 'init');
  assert.strictEqual(repoInit.status, 0, repoInit.stderr);
  assert.strictEqual(api.inspectProject(outer).marked, true);
  assert.strictEqual(fs.existsSync(path.join(plain, '.workler')), false);
});

test('init skips a repository whose name cannot be written to .workler, and says so', (t) => {
  if (process.platform === 'win32') {
    t.skip('Windows forbids " in a file name');
    return;
  }
  const root = makeGroup(t, { projects: ['projects/api'], declare: false });
  const odd = `it's "odd"`;
  const slashed = 'back\\slash';
  makeRepoAt(path.join(root, odd));
  makeRepoAt(path.join(root, slashed));
  makeRepoAt(path.join(root, 'has space'));
  makeRepoAt(path.join(root, 'api:old'));
  makeRepoAt(path.join(root, 'GIT~1'));

  // Quoting covers a space or one kind of quote; both kinds cannot be spelled.
  // Neither can a backslash: the parser would read `back\slash` as `back/slash`.
  const result = api.initProject(root);
  assert.deepStrictEqual(result.projects, ['has space', 'projects/api']);
  assert.deepStrictEqual(result.discoveredProjects, ['has space', 'projects/api']);
  assert.deepStrictEqual(result.unwritableProjects, ['GIT~1', 'api:old', slashed, odd]);
  assert.ok(fs.readFileSync(result.configPath, 'utf8').includes('\nproject "has space"\n'));
  const info = api.inspectProject(root);
  assert.strictEqual(info.configError, undefined);
  assert.deepStrictEqual(info.projects, ['has space', 'projects/api']);

  fs.rmSync(result.configPath);
  const cli = runCli(root, 'init');
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^project "has space"$/m);
  assert.match(cli.stdout, /^skipped it's "odd": cannot be written to .workler/m);
  assert.match(cli.stdout, /^skipped back\\slash: cannot be written to .workler/m);
  assert.doesNotMatch(cli.stdout, /^project it's/m);
  assert.doesNotMatch(cli.stdout, /^project back/m);
});

test('init declares only one of two repositories whose paths .workler could not tell apart', (t) => {
  // The .workler parser compares paths case-insensitively and rejects a parent declared
  // with its child, so `API` and `api` (or `Projects` and `projects/api`) cannot both be written.
  const probe = makeTempDir(t, 'workler-case-');
  fs.mkdirSync(path.join(probe, 'A'));
  if (fs.existsSync(path.join(probe, 'a'))) {
    t.skip('needs a case-sensitive file system');
    return;
  }
  const root = makeGroup(t, { projects: ['api'], declare: false });
  makeRepoAt(path.join(root, 'API'));
  makeRepoAt(path.join(root, 'Projects'));
  makeRepoAt(path.join(root, 'projects', 'api'));

  // Discovery is sorted, so `API` and `Projects` are found first and win.
  const result = api.initProject(root);
  assert.deepStrictEqual(result.discoveredProjects, ['API', 'Projects']);
  assert.deepStrictEqual(result.overlappingProjects, [
    { path: 'api', overlaps: 'API' },
    { path: 'projects/api', overlaps: 'Projects' },
  ]);
  assert.deepStrictEqual(result.projects, ['API', 'Projects']);
  const info = api.inspectProject(root);
  assert.strictEqual(info.configError, undefined);
  assert.deepStrictEqual(info.projects, ['API', 'Projects']);

  fs.rmSync(result.configPath);
  const cli = runCli(root, 'init');
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^project API$/m);
  assert.match(cli.stdout, /^project Projects$/m);
  assert.match(cli.stdout, /^skipped api: overlaps API \(/m);
  assert.match(cli.stdout, /^skipped projects\/api: overlaps Projects \(/m);
  assert.doesNotMatch(cli.stdout, /^project api$/m);
  assert.doesNotMatch(cli.stdout, /^project projects\/api$/m);
  assert.strictEqual(api.inspectProject(root).configError, undefined);

  fs.writeFileSync(path.join(root, '.workler'), 'project api\n');
  const again = runCli(root, 'init');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stdout, /^skipped API: overlaps api \(/m);
  assert.match(again.stdout, /^  project Projects$/m);
  assert.doesNotMatch(again.stdout, /^  project API$/m);
  assert.deepStrictEqual(api.initProject(root).overlappingProjects, [
    { path: 'API', overlaps: 'api' },
    { path: 'projects/api', overlaps: 'Projects' },
  ]);
});

test('init does not suggest a project line that overlaps a rule already in .workler', (t) => {
  // `copy shared` would reach into a project at `shared/lib`.
  const root = makeGroup(t, { projects: ['projects/api'], declare: false });
  makeRepoAt(path.join(root, 'shared', 'lib'));
  fs.writeFileSync(path.join(root, '.workler'), 'project projects/api\ncopy shared\n');

  const result = api.initProject(root);
  assert.deepStrictEqual(result.projects, ['projects/api']);
  assert.deepStrictEqual(result.discoveredProjects, ['projects/api']);
  assert.deepStrictEqual(result.overlappingProjects, [{ path: 'shared/lib', overlaps: 'shared' }]);

  const cli = runCli(root, 'init');
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^skipped shared\/lib: overlaps shared \(/m);
  assert.doesNotMatch(cli.stdout, /project shared/);
  assert.doesNotMatch(cli.stdout, /^hint:/m);
});

// --- add -----------------------------------------------------------------

test('init leaves a malformed .workler alone, says so, and still prepares the folder', (t) => {
  // A plain folder with no repository above it.
  const root = makeTempDir(t);
  makeRepoAt(path.join(root, 'projects', 'api'));
  const configPath = path.join(root, '.workler');
  const broken = 'frobnicate projects/api\n';
  fs.writeFileSync(configPath, broken);

  const result = api.initProject(root);
  assert.equal(result.configCreated, false);
  assert.deepEqual(result.projects, []);
  assert.deepEqual(result.discoveredProjects, ['projects/api']);
  assert.match(result.configError, /unknown action/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), broken);
  assert.ok(fs.existsSync(path.join(root, '.workspaces')));
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /^\.workspaces\/$/m);

  const run = runCli(root, 'init');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^exists  \.workler$/m);
  assert.match(run.stdout, /^warning: \.workler does not parse and was left as is: .*unknown action/m);
  assert.match(run.stdout, /^  project projects\/api$/m);
  assert.match(run.stdout, /^ready   \.workspaces$/m);
  assert.equal(fs.readFileSync(configPath, 'utf8'), broken);

  // Inside an outer repository the repositories below still make the folder the project.
  const outer = makeRepo(t, { includeWorkler: false });
  const outerWorktreesBefore = fs.existsSync(path.join(outer, '.workspaces'));
  const outerExclude = path.join(outer, '.git', 'info', 'exclude');
  const outerExcludeBefore = fs.existsSync(outerExclude) ? fs.readFileSync(outerExclude, 'utf8') : undefined;
  const services = path.join(outer, 'services');
  fs.mkdirSync(services);
  makeRepoAt(path.join(services, 'api'));
  fs.writeFileSync(path.join(services, '.workler'), broken);

  const nested = runCli(services, 'init');
  assert.equal(nested.status, 0, nested.stderr);
  assert.match(nested.stdout, /^exists  \.workler$/m);
  assert.match(nested.stdout, /^warning: \.workler does not parse/m);
  assert.match(nested.stdout, /^  project api$/m);
  assert.ok(fs.existsSync(path.join(services, '.workspaces')));
  assert.equal(fs.readFileSync(path.join(services, '.workler'), 'utf8'), broken);
  assert.equal(fs.existsSync(path.join(outer, '.workspaces')), outerWorktreesBefore);
  assert.equal(fs.existsSync(outerExclude) ? fs.readFileSync(outerExclude, 'utf8') : undefined, outerExcludeBefore);
});

test('add at a group root clones every project into one workspace, in the same layout', (t) => {
  const root = makeGroup(t, {
    rules: { 'projects/api': 'link node_modules\n', 'projects/web': 'copy .env\n' },
    groupRules: 'copy .env.shared\n',
  });
  const progress = [];
  const result = api.createWorkspace(root, { name: 'feat', onProgress: (line) => progress.push(line) });

  const feat = workspaceDir(root, 'feat');
  assert.strictEqual(result.path, feat);
  assert.strictEqual(result.root, root);
  assert.strictEqual(result.branch, 'feat');
  assert.strictEqual(result.detached, false);
  assert.strictEqual(result.head, undefined);
  assert.deepStrictEqual(result.projects.map((project) => project.project), DEFAULT_PROJECTS);
  assert.ok(progress.includes('project projects/api'));
  assert.ok(progress.includes('group rules'));

  assert.strictEqual(fs.readFileSync(path.join(feat, '.workler'), 'utf8'), fs.readFileSync(path.join(root, '.workler'), 'utf8'));
  assert.strictEqual(fs.readFileSync(path.join(feat, '.env.shared'), 'utf8'), 'SHARED=1\n');
  assert.strictEqual(result.rules.ruleCount, 1);

  for (const entry of result.projects) {
    const source = member(root, entry.project);
    const clone = member(feat, entry.project);
    assert.strictEqual(entry.root, source);
    assert.strictEqual(entry.path, clone);
    assert.strictEqual(entry.branch, 'feat');
    assert.strictEqual(entry.detached, false);
    assert.strictEqual(entry.head, git(source, 'rev-parse', 'HEAD'));
    assert.strictEqual(branchOf(clone), 'feat');
    assert.strictEqual(git(clone, 'config', '--get', 'workler.root'), source);
    assert.strictEqual(git(clone, 'config', '--get', 'workler.name'), 'feat');
    assert.strictEqual(git(clone, 'config', '--get', 'workler.group'), root);
    assert.strictEqual(git(clone, 'config', '--get', 'workler.groupProject'), entry.project);
    assert.strictEqual(remotes(clone)['workler-root'], source);
    assert.strictEqual(fs.existsSync(path.join(clone, '.workspaces')), false);
  }

  const link = path.join(feat, 'projects', 'api', 'node_modules');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.realpathSync(link), fs.realpathSync(path.join(root, 'projects', 'api', 'node_modules')));
  assert.strictEqual(fs.readFileSync(path.join(feat, 'projects', 'web', '.env'), 'utf8'), 'SECRET=1\n');
  assert.strictEqual(result.projects[0].rules.ruleCount, 1);
  assert.strictEqual(result.projects[2].rules.ruleCount, 0);
});

test('branch options apply to every member', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const api1 = member(root, 'projects/api');
  git(api1, 'branch', 'topic');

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
  const listed = runCli(root, 'list');
  assert.match(listed.stdout, /^tagged\s+detached\s+/m);
});

test('add is all-or-nothing: a bad ref or an existing branch in any member clones nothing', (t) => {
  const root = makeGroup(t);
  git(member(root, 'projects/web'), 'branch', 'feat');

  assert.throws(
    () => api.createWorkspace(root, { name: 'feat' }),
    (error) => error.code === 'BRANCH_EXISTS' && error.message.startsWith('projects/web: ') && error.details.project === 'projects/web',
  );
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false);

  assert.throws(
    () => api.createWorkspace(root, { name: 'other', base: 'no-such-ref' }),
    (error) => error.code === 'BAD_REF' && error.message.startsWith('projects/api: '),
  );
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'other')), false);

  assert.throws(() => api.planWorkspaceCreation(root, { name: 'feat' }), (error) => error.code === 'BRANCH_EXISTS');
  const cli = runCli(root, 'add', 'feat');
  assert.strictEqual(cli.status, 1);
  assert.match(cli.stderr, /projects\/web: /);
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false);
});

test('a declared project that is not a repository fails before anything is cloned', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  fs.mkdirSync(path.join(root, 'tools'));
  fs.appendFileSync(path.join(root, '.workler'), 'project tools\n');

  assert.throws(
    () => api.createWorkspace(root, { name: 'feat' }),
    (error) => error.code === 'NOT_A_GIT_REPO' && error.details.project === 'tools' && /project tools/.test(error.message),
  );
  assert.strictEqual(fs.existsSync(workspaceDir(root, 'feat')), false);

  const [main] = api.listWorkspaces(root);
  assert.strictEqual(main.projects.find((project) => project.project === 'tools').broken, 'not a Git repository top level');
  assert.match(main.broken, /tools: not a Git repository top level/);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  assert.match(status.stdout, /^main\/tools\s+-\s+-\s+broken: not a Git repository top level\s+-$/m);

  fs.rmSync(path.join(root, 'projects', 'api'), { recursive: true });
  assert.match(runCli(root, 'status').stdout, /^main\/projects\/api\s+-\s+-\s+broken: missing\s+-$/m);
});

test('the plan lists one checkout per member, add --dry-run creates nothing, and both head the group rules', (t) => {
  const root = makeGroup(t, { groupRules: 'copy .env.shared\n' });
  fs.writeFileSync(path.join(root, 'projects', 'api', 'scratch.txt'), 'wip\n');

  const plan = api.planWorkspaceCreation(root, { name: 'feat' });
  assert.strictEqual(plan.checkout, undefined);
  assert.strictEqual(plan.target, workspaceDir(root, 'feat'));
  assert.deepStrictEqual(plan.projects.map((entry) => entry.project), DEFAULT_PROJECTS);
  assert.deepStrictEqual(plan.projects.map((entry) => entry.checkout.kind), ['create-branch', 'create-branch', 'create-branch']);
  assert.strictEqual(plan.projects[0].root, member(root, 'projects/api'));
  assert.strictEqual(plan.projects[0].target, member(plan.target, 'projects/api'));
  assert.deepStrictEqual(plan.warnings, ['projects/api has uncommitted changes; its clone will only contain committed tracked files']);

  const dry = runCli(root, 'add', 'feat', '--dry-run');
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^dry run: nothing will be created$/m);
  assert.match(dry.stdout, /^warning: projects\/api has uncommitted changes/m);
  assert.match(dry.stdout, /^project projects\/api$/m);
  assert.match(dry.stdout, /^project tools$/m);
  assert.ok(dry.stdout.includes(`would clone ${member(root, 'projects/web')}`));
  assert.ok(dry.stdout.includes(`         to ${member(plan.target, 'projects/web')}`));
  assert.match(dry.stdout, /^would create branch feat from HEAD$/m);
  assert.strictEqual(fs.existsSync(plan.target), false);
  const lines = dry.stdout.split('\n');
  const heading = lines.indexOf('group rules');
  assert.ok(heading > 0, dry.stdout);
  assert.match(lines[heading + 1], /^would {2}copy \.env\.shared/);

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 0, add.stderr);
  assert.ok(add.stdout.split('\n').includes('group rules'), add.stdout);
});

// --- list, status, path --------------------------------------------------

test('the lock directory a group command leaves in every member is not reported as uncommitted changes', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const progress = [];
  api.createWorkspace(root, { name: 'feat', onProgress: (line) => progress.push(line) });
  assert.deepStrictEqual(progress.filter((line) => line.startsWith('warning:')), []);

  // add leaves the lock directory .workspaces/ in each source and nothing excludes it:
  // Git lists it as untracked while the lock file is inside, which is when the clean check runs.
  for (const project of projects) {
    assert.ok(fs.existsSync(path.join(member(root, project), '.workspaces')));
  }
  const again = runCli(root, 'add', 'feat2');
  assert.strictEqual(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /^warning:/m);

  fs.writeFileSync(path.join(member(root, 'tools'), 'scratch.txt'), 'wip\n');
  assert.deepStrictEqual(api.planWorkspaceCreation(root, { name: 'feat3' }).warnings, [
    'tools has uncommitted changes; its clone will only contain committed tracked files',
  ]);
});

test('list shows a group workspace as one line; status shows every member', (t) => {
  const projects = ['projects/api', 'tools'];
  const root = makeGroup(t, { projects });
  const added = runCli(root, 'add', 'feat');
  assert.strictEqual(added.status, 0, added.stderr);
  assert.match(added.stdout, /^project projects\/api$/m);
  assert.match(added.stdout, /^done {3}feat$/m);
  assert.ok(added.stdout.includes(`path   ${workspaceDir(root, 'feat')}`));
  const feat = workspaceDir(root, 'feat');

  const [main, workspace, ...rest] = api.listWorkspaces(root);
  assert.deepStrictEqual(rest, []);
  assert.strictEqual(main.name, 'main');
  assert.strictEqual(main.isMain, true);
  assert.strictEqual(main.path, root);
  assert.strictEqual(main.branch, 'main');
  assert.deepStrictEqual(main.projects.map((project) => project.path), projects.map((project) => member(root, project)));
  assert.strictEqual(workspace.name, 'feat');
  assert.strictEqual(workspace.path, feat);
  assert.strictEqual(workspace.isClone, true);
  assert.strictEqual(workspace.branch, 'feat');
  assert.strictEqual(workspace.head, undefined);
  assert.strictEqual(workspace.clean, true);
  assert.strictEqual(workspace.broken, undefined);
  assert.deepStrictEqual(workspace.projects.map((project) => [project.project, project.isClone, project.branch, project.clean]), [
    ['projects/api', true, 'feat', true],
    ['tools', true, 'feat', true],
  ]);
  assert.strictEqual(workspace.projects[0].head, git(member(feat, 'projects/api'), 'rev-parse', 'HEAD'));

  const listed = runCli(root, 'list');
  assert.strictEqual(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^main\s+main\s+/m);
  assert.match(listed.stdout, /^feat\s+feat\s+/m);
  assert.ok(listed.stdout.includes(feat));
  assert.doesNotMatch(listed.stdout, /projects\/api/);

  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 0, status.stderr);
  for (const name of ['main/projects/api', 'main/tools', 'feat/projects/api', 'feat/tools']) {
    assert.match(status.stdout, new RegExp(`^${name.replace(/\//g, '\\/')}\\s+(main|feat)\\s+no upstream\\s+clean\\s+(preserved in source|-)$`, 'm'));
  }

  git(member(feat, 'projects/api'), 'checkout', '-q', '-b', 'other');
  fs.writeFileSync(path.join(feat, 'tools', 'note.txt'), 'x\n');
  const mixed = api.listWorkspaces(root)[1];
  assert.strictEqual(mixed.branch, undefined);
  assert.strictEqual(mixed.clean, false);
  assert.match(runCli(root, 'list').stdout, /^feat\s+mixed\s+/m);
});

test('a workspace with a missing member is incomplete, still listed, and can be removed', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'projects/web'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  fs.rmSync(member(feat, 'projects/web'), { recursive: true });
  // Even without the .workler copy the clones identify the workspace.
  fs.rmSync(path.join(feat, '.workler'));

  const workspace = api.listWorkspaces(root)[1];
  assert.strictEqual(workspace.name, 'feat');
  assert.strictEqual(workspace.isClone, true);
  assert.strictEqual(workspace.broken, 'projects/web: missing (not cloned)');
  assert.strictEqual(workspace.branch, undefined);
  assert.strictEqual(workspace.clean, undefined);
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
  assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/web: not a Git clone/.test(error.message));
  fs.rmSync(member(feat, 'projects/web'), { recursive: true });
  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
});

test('a symbolic link at a member path is local data: remove refuses, --force deletes only the link', (t) => {
  const root = makeGroup(t, { projects: ['projects/api'] });
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const source = path.join(root, 'projects', 'api');
  const link = member(feat, 'projects/api');
  const dirLinkType = process.platform === 'win32' ? 'junction' : undefined;

  // First a dangling link, then a link straight at the source repository.
  fs.rmSync(link, { recursive: true });
  fs.symlinkSync(path.join(root, 'does-not-exist'), link);
  for (const target of [undefined, source]) {
    if (target) {
      fs.unlinkSync(link);
      fs.symlinkSync(target, link, dirLinkType);
    }
    const workspace = api.listWorkspaces(root)[1];
    assert.strictEqual(workspace.name, 'feat');
    assert.strictEqual(workspace.broken, 'projects/api: a symbolic link, not a clone');
    assert.strictEqual(workspace.clean, undefined);
    assert.match(runCli(root, 'status').stdout, /^feat\/projects\/api\s+-\s+-\s+broken: a symbolic link, not a clone\s+unknown: workspace repository is missing or broken$/m);
    assert.throws(() => api.removeWorkspace(root, 'feat'), (error) => error.code === 'WORKSPACE_DIRTY' && /projects\/api: a symbolic link, not a clone/.test(error.message));
    assert.strictEqual(fs.existsSync(feat), true);
  }

  const applied = runCli(root, 'apply', 'feat');
  assert.strictEqual(applied.status, 0, applied.stderr);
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
  const dirLinkType = process.platform === 'win32' ? 'junction' : undefined;
  const root = makeGroup(t, { projects: ['projects/api', 'tools'] });
  api.createWorkspace(root, { name: 'feat' });
  const namespace = api.groupRefNamespace(root);

  // `projects/api` then resolves to a repository outside the group.
  const outside = makeTempDir(t, 'workler-outside-');
  fs.renameSync(path.join(root, 'projects'), path.join(outside, 'projects'));
  fs.symlinkSync(path.join(outside, 'projects'), path.join(root, 'projects'), dirLinkType);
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

  const synced = runCli(root, 'sync');
  assert.strictEqual(synced.status, 0, synced.stderr);
  assert.match(synced.stdout, /main\/projects\/api\s+skipped \(broken: behind a symbolic link at projects, not a repository\)/);
  const branchSync = runCli(root, 'branch-sync');
  assert.strictEqual(branchSync.status, 0, branchSync.stderr);
  assert.match(branchSync.stdout, /^  skipped \(source main\/projects\/api is broken: behind a symbolic link at projects, not a repository\)$/m);
  assert.deepStrictEqual(refs(externalApi, namespace), []);
  assert.ok(refs(path.join(root, 'tools'), namespace).includes(`${namespace}/feat/feat`));

  const applied = runCli(root, 'apply', 'feat');
  assert.strictEqual(applied.status, 0, applied.stderr);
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

  const applied = runCli(root, 'apply', 'feat');
  assert.strictEqual(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /^project tools: skipped \(source main\/tools is [^)]*not a (Git )?repository[^)]*\)$/m);
  assert.strictEqual(fs.existsSync(path.join(memberTools, 'secret')), false);
});


test('a symbolic link on the way to a nested member is never followed: status, apply, branch-sync and remove treat the member as local data', (t) => {
  const { execFileSync } = require('node:child_process');
  const refs = (cwd, prefix) => execFileSync('git', ['for-each-ref', '--format=%(refname)', prefix], { cwd, encoding: 'utf8' }).trim();
  const root = makeGroup(t);
  const feat = api.createWorkspace(root, { name: 'feat' }).path;
  const dirLinkType = process.platform === 'win32' ? 'junction' : undefined;
  const sourceApi = path.join(root, 'projects', 'api');
  const sourceWeb = path.join(root, 'projects', 'web');
  const sourceTools = path.join(root, 'tools');
  // `add` and `branch-sync` at the group root lock each usable source, which
  // leaves an empty .workspaces/ (the lock directory) behind; ignore it.
  const withoutLockDir = (dir) => fs.readdirSync(dir).filter((entry) => entry !== '.workspaces').sort();
  const before = { api: withoutLockDir(sourceApi), web: withoutLockDir(sourceWeb) };

  // A link to the group's own `projects` folder puts the source repositories
  // exactly where the members are expected, behind the link.
  fs.rmSync(path.join(feat, 'projects'), { recursive: true });
  fs.symlinkSync(path.join(root, 'projects'), path.join(feat, 'projects'), dirLinkType);

  const workspace = api.listWorkspaces(root)[1];
  assert.strictEqual(workspace.name, 'feat');
  assert.match(workspace.broken, /projects\/api: behind a symbolic link at projects, not a clone/);
  assert.match(workspace.broken, /projects\/web: behind a symbolic link at projects, not a clone/);
  assert.strictEqual(workspace.clean, undefined);
  const status = runCli(root, 'status');
  assert.strictEqual(status.status, 1, status.stderr);
  assert.match(status.stdout, /^feat\/projects\/api\s+-\s+-\s+broken: behind a symbolic link at projects, not a clone\s+unknown: workspace repository is missing or broken$/m);
  assert.match(status.stdout, /^feat\/projects\/web\s+-\s+-\s+broken: behind a symbolic link at projects, not a clone\s+unknown: workspace repository is missing or broken$/m);
  assert.match(status.stdout, /^feat\/tools\s+feat\s/m);

  const applied = runCli(root, 'apply', 'feat');
  assert.strictEqual(applied.status, 0, applied.stderr);
  assert.match(applied.stdout, /^project projects\/api: skipped \(behind a symbolic link at projects, not a clone\)$/m);
  assert.match(applied.stdout, /^project projects\/web: skipped \(behind a symbolic link at projects, not a clone\)$/m);
  assert.match(applied.stdout, /^project tools$/m);
  const one = runCli(root, 'apply', 'feat/projects/web');
  assert.strictEqual(one.status, 1);
  assert.match(one.stderr, /projects\/web in workspace feat is behind a symbolic link at projects, not a clone/);

  const namespace = api.groupRefNamespace(root);
  runCli(root, 'branch-sync');
  const mirrored = refs(sourceTools, namespace).split('\n');
  assert.ok(mirrored.includes(`${namespace}/feat/feat`), mirrored.join(', '));
  assert.ok(mirrored.every((ref) => ref.startsWith(`${namespace}/feat/`)), mirrored.join(', '));
  assert.strictEqual(refs(sourceApi, 'refs/workler-group'), '');
  assert.strictEqual(refs(sourceWeb, 'refs/workler-group'), '');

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

test('a group workspace whose first clone failed is still listed, as incomplete', (t) => {
  const root = makeGroup(t);
  // What createWorkspace leaves behind when the first member clone fails.
  const feat = workspaceDir(root, 'feat');
  fs.mkdirSync(feat, { recursive: true });
  fs.copyFileSync(path.join(root, '.workler'), path.join(feat, '.workler'));

  const workspace = api.listWorkspaces(root)[1];
  assert.strictEqual(workspace.name, 'feat');
  assert.strictEqual(workspace.isClone, true);
  assert.strictEqual(workspace.broken, 'projects/api: missing (not cloned); projects/web: missing (not cloned); tools: missing (not cloned)');
  assert.deepStrictEqual(workspace.projects.map((project) => project.isClone), [false, false, false]);
  assert.match(runCli(root, 'list').stdout, /^feat\s+incomplete\s+/m);

  assert.deepStrictEqual(api.removeWorkspace(root, 'feat'), { name: 'feat', path: feat });
  assert.strictEqual(fs.existsSync(feat), false);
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

  const cli = runCli(root, 'path', 'feat/projects/api');
  assert.strictEqual(cli.status, 0, cli.stderr);
  assert.strictEqual(cli.stdout.trim(), member(feat, 'projects/api'));
  assert.strictEqual(runCli(root, 'path', 'feat').stdout.trim(), feat);
  assert.strictEqual(runCli(root, 'path', 'feat/nope').status, 1);

  // Outside a group a slash is just part of an unknown name.
  const repo = makeRepo(t);
  assert.throws(() => api.resolveWorkspacePath(repo, 'main/x'), (error) => error.code === 'WORKSPACE_NOT_FOUND');
});
