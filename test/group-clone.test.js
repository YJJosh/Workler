'use strict';
// `remote` lines, `init` writing them, and `workler clone`. The remotes are local bare repositories.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, identify, makeRepoAt, makeTempDir, ok, runCli, runCliEnv } = require('./helpers');
const { makeGroup, member } = require('./group-helpers');

const DIR_LINK = process.platform === 'win32' ? 'junction' : undefined;
const { displayUrl, folderNameFor, remoteUrlProblem, unshareableReason } = require('../dist/remotes.js');

const read = (...parts) => fs.readFileSync(path.join(...parts), 'utf8');
const write = (content, ...parts) => fs.writeFileSync(path.join(...parts), content);
// The file as Git stores it, whatever line endings the checkout uses.
const text = (...parts) => read(...parts).replace(/\r\n/g, '\n');

// A bare repository with one commit on `main`, and `files` in it.
function makeRemote(base, name, files = {}) {
  const remote = path.join(base, 'remotes', `${name}.git`);
  const seed = path.join(base, 'seeds', name);
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  makeRepoAt(seed, { includeWorkler: false });
  for (const [file, content] of Object.entries(files)) write(content, seed, file);
  git(seed, 'add', '-A');
  if (Object.keys(files).length > 0) git(seed, 'commit', '-qm', 'files');
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'push', '-q', '-u', 'origin', 'main');
  return remote;
}

function push(base, name, file, content) {
  const seed = path.join(base, 'seeds', name);
  git(seed, 'pull', '-q', '--ff-only');
  write(content, seed, file);
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'change');
  git(seed, 'push', '-q');
}

const quoted = (value) => (/[\s#]/.test(value) ? `"${value}"` : value);
const line = (project, url) => `project ${project}\nremote ${project} ${quoted(url)}\n`;

function makeShared(t, { apiFiles = {}, extra = '' } = {}) {
  const base = fs.realpathSync.native(makeTempDir(t, 'workler-shared-'));
  const apiRemote = makeRemote(base, 'api', apiFiles);
  const webRemote = makeRemote(base, 'web');
  const list = line('projects/api', apiRemote) + line('web', webRemote) + extra;
  const shared = makeRemote(base, 'shop', { '.workler': list });
  return { base, apiRemote, webRemote, shared, list, root: path.join(base, 'shop') };
}

const statuses = (result) => JSON.parse(result.stdout).projects.map((project) => `${project.path}: ${project.status}`);

// --- the remote line -----------------------------------------------------

test('a remote line belongs to one project line and names one allowed URL', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'my tools'] });
  const parse = (config) => {
    write(config, root, '.workler');
    return api.inspectProject(root);
  };
  const both = 'project projects/api\nproject "my tools"\n';

  const info = parse(`remote projects/api git@github.com:me/api.git # ssh\n${both}remote "my tools" https://github.com/me/tools.git\n`);
  assert.deepStrictEqual(info.projects, ['projects/api', 'my tools']);
  assert.deepStrictEqual(info.remotes, [
    { path: 'projects/api', url: 'git@github.com:me/api.git' },
    { path: 'my tools', url: 'https://github.com/me/tools.git' },
  ]);

  for (const [remote, message] of [
    ['remote projects/api', /missing URL/],
    ['remote', /missing project path/],
    ['remote web https://x.dev/web.git', /no "project web" line/],
    ['remote Projects/api https://x.dev/api.git', /no "project Projects\/api" line/],
    ['remote my tools https://x.dev/tools.git', /unexpected text after the URL/],
    ['remote ../api https://x.dev/api.git', /paths with "\.\."/],
    ['remote projects/api https://x.dev/a.git\nremote projects/api https://x.dev/b.git', /a second remote for "projects\/api"/],
    ['remote projects/api ext::id', /run a program/],
    ['remote projects/api "ext::sh -c id"', /run a program/],
    ['remote projects/api --upload-pack=id', /starts with "-"/],
    ['remote projects/api ../api.git', /relative path/],
  ]) {
    assert.match(parse(`${both}${remote}\n`).configError ?? '', message, remote);
  }
});

test('a project cannot be .workler-group or sit inside a .git folder', (t) => {
  const root = makeGroup(t, { projects: ['a'] });
  for (const [project, message] of [
    ['.workler-group', /managing \.workler-group is not allowed/],
    ['.WORKLER-GROUP/x', /managing \.workler-group is not allowed/],
    ['WORKLE~1', /managing \.workler-group is not allowed/],
    ['a/.git/hooks', /cannot be inside \.git/],
    ['a/.GIT', /cannot be inside \.git/],
    ['a/.g\u200cit/hooks', /cannot be inside \.git/],
  ]) {
    write(`project ${project}\n`, root, '.workler');
    assert.match(api.inspectProject(root).configError ?? '', message, project);
  }
});

test('addresses that can start a program or read an option are refused, ordinary ones are not', () => {
  for (const url of [
    'https://github.com/me/api.git', 'http://git.example.com/api', 'ssh://git@example.com:2222/me/api.git', 'git@github.com:me/api.git',
    'github-work:me/api.git', 'git://example.com/api.git', 'file:///srv/api.git', 'file:///srv/%FF.git', '/srv/git/api.git', 'C:\\git\\api.git', '[::1]:me/api.git',
  ]) {
    assert.strictEqual(remoteUrlProblem(url, true), undefined, url);
  }
  for (const url of [
    '', '-u', '--upload-pack=touch x', 'ext::sh -c id', 'fd::3', '::x', 'https::https://x.dev/a', 'foo://x/y', '1foo://x/y', 'HTTPS://x.dev/a', 'ssh://-oProxyCommand=id/x',
    'ssh://git@-oProxyCommand=id/x', 'ssh://%2doProxyCommand=id/x', 'git@-oProxyCommand=id:x', 'host:-x', 'https://x.dev/a\nb', '\\\\evil\\share\\a', '//evil/share/a',
    'file://evil/share/a', 'file:////evil/share/a', 'file:///%5C%5Cevil/share', 'file:///%2Fevil/share', 'file://\\evil\\share', '/\\evil/share', '\\??\\UNC\\evil\\share', '../a', 'a/b', '~/a',
  ]) {
    assert.notStrictEqual(remoteUrlProblem(url, true), undefined, url);
  }
  // On the command line a path may be relative.
  assert.strictEqual(remoteUrlProblem('../shop.git', false), undefined);
});

test('an origin that holds a login, a token or something of this machine is never shareable, and the reason does not repeat it', () => {
  for (const url of ['https://github.com/me/api.git', 'git@github.com:me/api.git', 'ssh://git@example.com:22/me/api.git', 'ssh://example.com/api.git']) {
    assert.strictEqual(unshareableReason(url), undefined, url);
  }
  for (const url of [
    'https://SECRET@github.com/me/api.git', 'https://me:SECRET@github.com/me/api.git', 'https://me:SE/CRET@github.com/api.git', 'https://x.dev/api.git?token=SECRET',
    'ssh://git:SECRET@example.com/api.git', 'SECRET@example.com:api.git', '/home/SECRET/api.git', 'C:\\Users\\SECRET\\api.git', '../SECRET', '~/SECRET',
    'file:///home/SECRET/api.git', 'http://localhost:3000/SECRET.git', 'http://127.0.0.1/SECRET.git', 'ssh://[::1]/SECRET.git', 'github-SECRET:me/api.git', 'ext::SECRET',
  ]) {
    const reason = unshareableReason(url);
    assert.notStrictEqual(reason, undefined, url);
    assert.doesNotMatch(reason, /SECRET/, url);
  }
  assert.strictEqual(displayUrl('https://me:SECRET@github.com/me/api.git?t=SECRET#SECRET'), 'https://***@github.com/me/api.git?***');
  for (const url of ['https://me:SE/CRET@github.com/api.git', 'https://me:12/34@github.com/api.git', 'https://x.dev?token=SECRET', 'https://x.dev#SECRET']) assert.strictEqual(displayUrl(url), 'https://***');
  for (const url of ['ssh://git@example.com:22/me/api.git', 'https://evil.example/x@github.com/me/api.git', 'http://[::1]:3000/a.git', 'git@github.com:me/api.git']) {
    assert.strictEqual(displayUrl(url), url);
  }
});

test('the folder name comes from the last part of the address', () => {
  for (const [url, name] of [
    ['git@github.com:me/shop.git', 'shop'], ['host:shop.git', 'shop'], ['https://x.dev/me/shop/', 'shop'], ['/srv/shop.git', 'shop'], ['/srv/shop/.git', 'shop'], ['https://x.dev/shop.git?token=SECRET#SECRET', 'shop'],
    ['https://x.dev', undefined], ['https://x.dev/..', undefined], ['https://x.dev/-x', undefined],
  ]) {
    assert.strictEqual(folderNameFor(url), name, url);
  }
});

// --- init ----------------------------------------------------------------

test('init writes a remote line under each project line and says why it leaves one out', (t) => {
  const root = makeGroup(t, { projects: ['api', 'my tools', 'none', 'token'], declare: false });
  git(member(root, 'api'), 'remote', 'add', 'origin', 'git@github.com:me/api.git');
  git(member(root, 'my tools'), 'remote', 'add', 'origin', 'https://github.com/me/tools.git');
  git(member(root, 'token'), 'remote', 'add', 'origin', 'https://me:SECRET@github.com/me/token.git');

  const result = ok(runCli(root, 'init'));
  assert.match(result.stdout, /^remote {2}api git@github\.com:me\/api\.git$/m);
  assert.match(result.stdout, /^no remote line for none: it has no origin remote$/m);
  assert.match(result.stdout, /^no remote line for token: its origin holds a login$/m);
  const config = read(root, '.workler');
  assert.doesNotMatch(result.stdout + config, /SECRET/);
  assert.ok(config.endsWith(
    'project api\nremote api git@github.com:me/api.git\nproject "my tools"\nremote "my tools" https://github.com/me/tools.git\nproject none\nproject token\n',
  ), config);
});

test('init adds missing remote lines to an existing file and changes nothing else in it', (t) => {
  const root = makeGroup(t, { projects: ['api', 'web'] });
  for (const project of ['api', 'web']) git(member(root, project), 'remote', 'add', 'origin', `https://github.com/me/${project}.git`);
  write('# mine\r\nproject   api  # the api\r\nproject web\r\nremote web https://mirror.example.com/web.git\r\ncopy .env', root, '.workler');
  fs.chmodSync(path.join(root, '.workler'), 0o600);

  const first = api.initProject(root);
  assert.deepStrictEqual([first.configCreated, first.addedRemotes, first.omittedRemotes], [false, ['api'], []]);
  const expected = '# mine\r\nproject   api  # the api\r\nremote api https://github.com/me/api.git\r\nproject web\r\nremote web https://mirror.example.com/web.git\r\ncopy .env';
  assert.strictEqual(read(root, '.workler'), expected);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(root, '.workler')).mode & 0o777, 0o600);
  assert.deepStrictEqual(api.initProject(root).addedRemotes, []);
  assert.strictEqual(read(root, '.workler'), expected);
});

test('init leaves the .workler copy of a group workspace alone, and a remote line added to the group later does not make it local data', (t) => {
  const root = makeGroup(t, { projects: ['api'] });
  const workspace = api.createWorkspace(root, { name: 'feat' }).path;
  git(member(root, 'api'), 'remote', 'add', 'origin', 'https://github.com/me/api.git');
  git(member(workspace, 'api'), 'remote', 'add', 'origin', 'https://github.com/me/api.git');
  const copy = read(workspace, '.workler');
  assert.deepStrictEqual(api.initProject(workspace).addedRemotes, []);
  assert.strictEqual(read(workspace, '.workler'), copy);
  fs.rmSync(path.join(workspace, '.gitignore'));
  assert.deepStrictEqual(api.initProject(root).addedRemotes, ['api']);
  api.removeWorkspace(root, 'feat');
});

test('removeGroupProject takes the remote line along', (t) => {
  const root = makeGroup(t, { projects: ['projects/api', 'web'] });
  write('project projects/api\nremote "projects/api" https://x.dev/api.git\nproject web\nremote web https://x.dev/web.git\n', root, '.workler');
  assert.deepStrictEqual(api.removeGroupProject(root, 'projects/api').projects, ['web']);
  assert.strictEqual(read(root, '.workler'), 'project web\nremote web https://x.dev/web.git\n');
});

// --- clone ---------------------------------------------------------------

test('clone gets every project, ready for add, and a second run changes nothing', (t) => {
  const { base, shared, root, list, apiRemote } = makeShared(t, { extra: 'project later\n' });
  const first = ok(runCli(base, 'clone', shared));
  assert.match(first.stdout, /^skip {3}later \(\.workler has no remote line for it\)$/m);
  assert.match(first.stdout, /^done {3}2 cloned, 0 already there, 1 without a remote$/m);
  assert.strictEqual(text(root, '.workler'), list);
  const project = member(root, 'projects/api');
  assert.strictEqual(git(project, 'config', '--get', 'remote.origin.url'), apiRemote);
  assert.strictEqual(git(project, 'status', '-sb'), '## main...origin/main');
  assert.strictEqual(spawnSync('git', ['config', '--get', 'workler.cloneIncomplete'], { cwd: project }).status, 1);

  write('mine\n', project, 'README.md');
  const again = ok(runCli(project, 'clone', '--json'));
  assert.deepStrictEqual(statuses(again), ['projects/api: present', 'web: present', 'later: no-remote']);
  assert.strictEqual(JSON.parse(again.stdout).config, 'unchanged');
  assert.strictEqual(read(project, 'README.md'), 'mine\n');

  makeRepoAt(member(root, 'later'));
  assert.deepStrictEqual(fs.readdirSync(api.createWorkspace(root, { name: 'feat' }).path).sort(), ['.workler', 'later', 'projects', 'web']);
});

test('clone takes a folder, a relative path and an empty folder, and refuses a used one', (t) => {
  const { base, root } = makeShared(t);
  fs.mkdirSync(path.join(base, 'empty'));
  ok(runCli(base, 'clone', 'remotes/shop.git', 'empty'));
  assert.strictEqual(git(path.join(base, 'empty', '.workler-group'), 'config', '--get', 'remote.origin.url'), path.join(base, 'remotes', 'shop.git'));

  fs.mkdirSync(root);
  write('mine\n', root, 'notes.txt');
  const used = runCli(base, 'clone', 'remotes/shop.git');
  assert.strictEqual(used.status, 1);
  assert.match(used.stderr, /the folder is not empty/);
  assert.deepStrictEqual(fs.readdirSync(root), ['notes.txt']);
});

test('--dry-run writes nothing, before and after the first clone', (t) => {
  const { base, shared, root, list, webRemote } = makeShared(t);
  assert.deepStrictEqual(statuses(ok(runCli(base, 'clone', shared, '--dry-run', '--json'))), ['projects/api: would-clone', 'web: would-clone']);
  assert.strictEqual(fs.existsSync(root), false);

  ok(runCli(base, 'clone', shared));
  const longer = list + line('extra', webRemote);
  push(base, 'shop', '.workler', longer);
  const plan = ok(runCli(root, 'clone', '--dry-run'));
  assert.match(plan.stdout, /^would update \.workler \(3 projects\)$/m);
  assert.match(plan.stdout, /^would clone extra$/m);
  assert.strictEqual(text(root, '.workler'), list);
  assert.strictEqual(fs.existsSync(path.join(root, 'extra')), false);
});

test('clone inside the group gets the newest list, clones what is new and keeps what left the list', (t) => {
  const { base, shared, root, webRemote } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  push(base, 'shop', '.workler', line('web', webRemote) + line('extra', webRemote));

  const result = ok(runCli(root, 'clone'));
  assert.match(result.stdout, /^updated \.workler \(2 projects\)$/m);
  assert.match(result.stdout, /^kept {3}projects\/api \(no longer on the list; its folder stays\)$/m);
  assert.match(result.stdout, /^cloned extra$/m);
  assert.strictEqual(fs.existsSync(path.join(root, 'projects', 'api', 'README.md')), true);
});

test('an edited .workler stops clone; the printed steps share the edit, also when the list moved on', (t) => {
  const { base, shared, root, list, webRemote } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  const sharedDir = path.join(root, '.workler-group');
  identify(sharedDir);
  const before = git(sharedDir, 'rev-parse', 'HEAD');
  write(line('mine', webRemote) + list, root, '.workler');
  push(base, 'shop', '.workler', list + line('theirs', webRemote));

  const stopped = runCli(root, 'clone');
  assert.strictEqual(stopped.status, 1);
  assert.match(stopped.stderr, /was edited here[\s\S]*\.workler-group[\s\S]*git push/);
  assert.strictEqual(text(root, '.workler'), line('mine', webRemote) + list);
  assert.strictEqual(git(sharedDir, 'rev-parse', 'HEAD'), before);

  fs.copyFileSync(path.join(root, '.workler'), path.join(sharedDir, '.workler'));
  assert.match(runCli(root, 'clone').stderr, /uncommitted changes/);
  git(sharedDir, 'commit', '-qam', 'mine');
  assert.match(runCli(root, 'clone').stderr, /not pushed, and origin has newer ones/);
  git(sharedDir, 'pull', '-q', '--rebase');
  assert.match(ok(runCli(root, 'clone')).stdout, /^note: \.workler-group has 1 commit that is not pushed yet$/m);
  git(sharedDir, 'push', '-q');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['mine: present', 'projects/api: present', 'web: present', 'theirs: present']);
});

test('deleting an edited .workler drops the edit; a link in its place is not replaced', (t) => {
  const { base, shared, root, list } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  fs.rmSync(path.join(root, '.workler'));
  assert.match(ok(runCli(root, 'clone')).stdout, /^wrote {2}\.workler/m);
  assert.strictEqual(text(root, '.workler'), list);
  if (process.platform !== 'win32') {
    fs.renameSync(path.join(root, '.workler'), path.join(base, 'elsewhere'));
    fs.symlinkSync(path.join(base, 'elsewhere'), path.join(root, '.workler'));
    assert.strictEqual(runCli(root, 'clone').status, 1);
    assert.strictEqual(fs.lstatSync(path.join(root, '.workler')).isSymbolicLink(), true);
  }
});

test('an existing group is connected with a .workler-group clone, starting from an empty repository', (t) => {
  const { base, list } = makeShared(t);
  const root = makeGroup(t, { projects: ['projects/api', 'web'] });
  write(list, root, '.workler');
  const empty = path.join(base, 'empty.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', empty);
  assert.match(runCli(root, 'clone', empty, '.').stderr, /to connect an existing group/);
  git(root, 'clone', '-q', empty, '.workler-group');
  assert.match(runCli(root, 'clone').stderr, /the shared repository has no \.workler file/);

  const sharedDir = path.join(root, '.workler-group');
  identify(sharedDir);
  fs.copyFileSync(path.join(root, '.workler'), path.join(sharedDir, '.workler'));
  git(sharedDir, 'add', '.workler');
  git(sharedDir, 'commit', '-qm', 'list');
  git(sharedDir, 'push', '-q', '-u', 'origin', 'HEAD');
  const connected = ok(runCli(root, 'clone', '--json'));
  assert.deepStrictEqual(statuses(connected), ['projects/api: present', 'web: present']);
  assert.match(JSON.parse(connected.stdout).projects[0].reason, /no origin/);
});

test('one failing project does not lose the others, and the next run gets it', (t) => {
  const { base, shared, root, apiRemote } = makeShared(t);
  fs.renameSync(apiRemote, `${apiRemote}.away`);
  const failed = runCli(base, 'clone', shared, '--json');
  assert.strictEqual(failed.status, 1);
  assert.deepStrictEqual(statuses(failed), ['projects/api: failed', 'web: cloned']);
  assert.match(failed.stderr, /1 of 2 projects could not be cloned:\n {2}projects\/api: .*\nfix the cause and run `cd shop && workler clone`/);

  fs.renameSync(`${apiRemote}.away`, apiRemote);
  // The same command as before works too, not only `workler clone` inside the group.
  assert.deepStrictEqual(statuses(ok(runCli(base, 'clone', shared, '--json'))), ['projects/api: cloned', 'web: present']);
  assert.match(runCli(base, 'clone', apiRemote, 'shop').stderr, /already belongs to another shared repository/);
  assert.strictEqual(fs.existsSync(path.join(root, 'projects', 'api', '.git')), true);
});

test('a failed first clone leaves no folder, and a repository without a project list is named', (t) => {
  const { base, apiRemote } = makeShared(t);
  assert.match(runCli(base, 'clone', path.join(base, 'missing.git'), 'new/deep').stderr, /could not clone the shared repository/);
  assert.match(runCli(base, 'clone', apiRemote, 'new/deep').stderr, /no \.workler file[\s\S]*use git clone/);
  assert.strictEqual(fs.existsSync(path.join(base, 'new')), false);
  fs.mkdirSync(path.join(base, 'kept'));
  assert.strictEqual(runCli(base, 'clone', apiRemote, 'kept').status, 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(base, 'kept')), []);
  fs.mkdirSync(path.join(base, 'kept', '.workler-group'));
  assert.strictEqual(runCli(base, 'clone', apiRemote, 'kept').status, 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(base, 'kept')), ['.workler-group']);
  assert.deepStrictEqual(fs.readdirSync(path.join(base, 'kept', '.workler-group')), []);
});

// Each state is what a killed run leaves behind.
test('a clone that was cut off is finished under its temporary name, then moved into place', (t) => {
  const { base, shared, root, apiRemote } = makeShared(t, { apiFiles: { 'big.txt': 'one\ntwo\n' } });
  ok(runCli(base, 'clone', shared));
  const project = member(root, 'projects/api');
  const staging = member(root, 'projects/.workler-clone-api');
  const remove = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  const cutOff = () => {
    remove(project);
    git(base, 'clone', '-q', '--no-checkout', '-c', 'workler.cloneIncomplete=true', apiRemote, staging);
  };
  const finished = () => {
    assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: finished', 'web: present']);
    assert.strictEqual(git(project, 'status', '-sb'), '## main...origin/main');
    assert.strictEqual(text(project, 'big.txt'), 'one\ntwo\n');
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'projects')), ['api']);
    assert.strictEqual(spawnSync('git', ['config', '--get', 'workler.cloneIncomplete'], { cwd: project }).status, 1);
  };

  // During the download: no commits yet, and maybe not even the remote.
  remove(project);
  git(base, 'init', '-q', '-b', 'other', staging);
  git(staging, 'config', 'workler.cloneIncomplete', 'true');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json', '--dry-run'))), ['projects/api: would-finish', 'web: present']);
  finished();

  // Before Git had made the repository.
  remove(project);
  fs.mkdirSync(path.join(staging, '.git', 'objects'), { recursive: true });
  write('', staging, '.git', 'HEAD');
  finished();

  // Before Git wrote the marker, and with its other locks.
  remove(project);
  git(base, 'init', '-q', '-b', 'other', staging);
  write('', staging, '.git', 'config.lock');
  write('', staging, '.git', 'HEAD.lock');
  finished();

  // After the download, before the branch follows origin.
  cutOff();
  git(staging, 'config', '--remove-section', 'branch.main');
  finished();

  // During the checkout: half-written files and Git's lock, without and with an index.
  cutOff();
  write('one\r\ntw', staging, 'big.txt');
  write('', staging, 'README.md');
  write('', staging, '.git', 'index.lock');
  git(staging, 'config', 'core.autocrlf', 'true');
  finished();
  cutOff();
  git(staging, 'checkout', '-q', '--force');
  write('one\n', staging, 'big.txt');
  finished();

  // Moved, but not unmarked yet: what changed since then stays.
  write('', project, '.git', 'workler-clone-moving');
  write('', project, '.git', 'config.lock');
  write('later work\n', project, 'big.txt');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: finished', 'web: present']);
  assert.strictEqual(read(project, 'big.txt'), 'later work\n');
  assert.strictEqual(fs.existsSync(path.join(project, '.git', 'workler-clone-moving')), false);

  // An empty folder stays, so the files move one by one.
  cutOff();
  git(staging, 'checkout', '-q', '--force');
  git(staging, 'config', '--unset', 'workler.cloneIncomplete');
  write('', staging, '.git', 'workler-clone-moving');
  fs.mkdirSync(project);
  fs.renameSync(path.join(staging, '.git'), path.join(project, '.git'));
  fs.renameSync(path.join(staging, 'README.md'), path.join(project, 'README.md'));
  finished();

  // The temporary folder was deleted half-way through that.
  write('', project, '.git', 'workler-clone-moving');
  fs.rmSync(path.join(project, 'big.txt'));
  finished();

  // The shared repository itself.
  remove(path.join(root, '.workler-group'));
  fs.rmSync(path.join(root, '.workler'));
  remove(path.join(root, 'projects'));
  remove(path.join(root, 'web'));
  git(base, 'init', '-q', path.join(root, '.workler-clone-.workler-group'));
  ok(runCli(base, 'clone', shared));
  assert.match(read(root, '.workler'), /project web/);
  assert.deepStrictEqual(fs.readdirSync(root).sort(), ['.workler', '.workler-group', '.workspaces', 'projects', 'web']);
});

test('what changed on the remote after a clone was cut off', (t) => {
  const { base, shared, root, list, apiRemote } = makeShared(t, { apiFiles: { '.workler': 'setup node -e "process.exit(3)"\n' } });
  // The shared list: the newest one counts, whether its clone was cut off before or after the move.
  const staging = path.join(root, '.workler-clone-.workler-group');
  git(base, 'clone', '-q', '-c', 'workler.cloneIncomplete=true', shared, staging);
  push(base, 'shop', '.workler', `${list}# 2\n`);
  // A project: the commit stays, so no file of an older one is left over.
  const project = member(root, 'projects/.workler-clone-api');
  ok(runCli(base, 'clone', shared));
  assert.match(read(root, '.workler'), /# 2/);
  fs.rmSync(path.join(root, 'projects', 'api'), { recursive: true, force: true, maxRetries: 5 });
  git(base, 'clone', '-q', '-c', 'workler.cloneIncomplete=true', apiRemote, project);
  const seed = path.join(base, 'seeds', 'api');
  git(seed, 'rm', '-q', '.workler');
  git(seed, 'commit', '-qm', 'no setup');
  git(seed, 'push', '-q');
  write('', root, '.workler-group', '.git', 'workler-clone-moving');
  push(base, 'shop', '.workler', `${list}# 3\n`);
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: finished', 'web: present']);
  assert.match(read(root, '.workler'), /# 3/);
  assert.strictEqual(git(path.join(root, 'projects', 'api'), 'status', '--porcelain'), '');
});

test('an empty folder is filled whatever the file names are', { skip: process.platform !== 'linux' }, (t) => {
  const { base, shared, root, webRemote } = makeShared(t);
  const seed = path.join(base, 'seeds', 'web');
  const name = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
  fs.writeFileSync(Buffer.concat([Buffer.from(seed + path.sep), name]), 'x');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'bytes');
  git(seed, 'push', '-q');
  ok(runCli(base, 'clone', shared));
  fs.rmSync(path.join(root, 'web'), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, 'web'));
  ok(runCli(root, 'clone'));
  assert.ok(fs.readdirSync(path.join(root, 'web'), { encoding: 'buffer' }).some((entry) => entry.equals(name)));
  assert.strictEqual(git(path.join(root, 'web'), 'status', '--porcelain'), '');
  assert.ok(webRemote);
});

test('a shared repository without a list, begun by an earlier run, works once the list is there', (t) => {
  const { base, root, list } = makeShared(t);
  const late = makeRemote(base, 'late');
  git(base, 'clone', '-q', '--no-checkout', '-c', 'workler.cloneIncomplete=true', late, path.join(root, '.workler-clone-.workler-group'));
  assert.match(runCli(base, 'clone', late, 'shop').stderr, /no \.workler file[\s\S]*delete it to clone something else/);
  push(base, 'late', '.workler', list);
  assert.deepStrictEqual(statuses(ok(runCli(base, 'clone', late, 'shop', '--json'))), ['projects/api: cloned', 'web: cloned']);
});

test('a repository somebody made, and what is in the way of a clone, stay as they are', (t) => {
  const { base, shared, root, webRemote } = makeShared(t);
  fs.mkdirSync(root);
  ok(runCli(base, 'clone', shared));
  fs.rmSync(member(root, 'web'), { recursive: true, force: true, maxRetries: 5 });
  git(base, 'init', '-q', '-b', 'mine', member(root, 'web'));
  const result = JSON.parse(ok(runCli(root, 'clone', '--json')).stdout).projects[1];
  assert.deepStrictEqual([result.status, result.reason], ['present', 'it has no origin']);
  assert.strictEqual(git(member(root, 'web'), 'symbolic-ref', 'HEAD'), 'refs/heads/mine');

  fs.rmSync(member(root, 'web'), { recursive: true, force: true, maxRetries: 5 });
  const staging = path.join(root, '.workler-clone-web');
  git(base, 'clone', '-q', webRemote, staging);
  write('mine\n', staging, 'README.md');
  assert.match(runCli(root, 'clone').stderr, /in the way, and it is not a clone that Workler began/);
  assert.strictEqual(read(staging, 'README.md'), 'mine\n');

  git(staging, 'config', 'workler.cloneIncomplete', 'true');
  git(staging, 'config', 'remote.origin.url', 'https://me:SECRET@x.dev/web.git');
  const other = runCli(root, 'clone');
  assert.match(other.stderr, /from another address; delete it to start over/);
  assert.doesNotMatch(other.stderr, /SECRET/);

  // Locks are removed inside the unfinished clone only, not behind a link.
  const outside = path.join(base, 'outside');
  fs.cpSync(path.join(staging, '.git', 'refs'), outside, { recursive: true });
  write('', outside, 'other.lock');
  fs.rmSync(path.join(staging, '.git', 'refs'), { recursive: true });
  fs.symlinkSync(outside, path.join(staging, '.git', 'refs'), DIR_LINK);
  fs.symlinkSync(outside, path.join(staging, '.git', 'reftable'), DIR_LINK);
  git(staging, 'config', 'remote.origin.url', webRemote);
  runCli(root, 'clone');
  assert.strictEqual(fs.existsSync(path.join(outside, 'other.lock')), true);
});

test('clone never writes through a link or into a folder that holds something else', (t) => {
  const { base, shared, root } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(root, 'projects'), { recursive: true, force: true, maxRetries: 5 });
  fs.symlinkSync(outside, path.join(root, 'projects'), DIR_LINK);
  fs.rmSync(path.join(root, 'web', '.git'), { recursive: true, force: true, maxRetries: 5 });

  const result = runCli(root, 'clone', '--json');
  assert.strictEqual(result.status, 1);
  const [linked, used] = JSON.parse(result.stdout).projects;
  assert.match(linked.reason, /symbolic link at projects/);
  assert.match(used.reason, /not empty/);
  assert.deepStrictEqual(fs.readdirSync(outside), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'web')), ['README.md']);
});

test('a shared .workler that is a link is not read', { skip: process.platform === 'win32' }, (t) => {
  const { base } = makeShared(t);
  const seed = path.join(base, 'seeds', 'linked');
  const remote = makeRemote(base, 'linked');
  fs.symlinkSync('/etc/hosts', path.join(seed, '.workler'));
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'link');
  git(seed, 'push', '-q');
  assert.match(runCli(base, 'clone', remote).stderr, /no \.workler file/);
});

test('setup commands run only with --setup: each project, then the group; one failure does not stop the others', (t) => {
  const setup = (file) => `setup node -e "require('fs').writeFileSync('${file}', process.env.WORKLER_PROJECT || 'group')"\n`;
  const { base, shared, root } = makeShared(t, { apiFiles: { '.workler': `setup --if-missing gone node -e "process.exit(3)"\n` }, extra: setup('group.txt') });
  push(base, 'web', '.workler', setup('made.txt'));

  const cloned = ok(runCli(base, 'clone', shared));
  assert.match(cloned.stdout, /setup commands that did not run:\n {2}projects\/api: node -e .*\n {2}web: node/);
  assert.match(cloned.stdout, /to run them: cd shop && workler clone --setup$/m);
  assert.strictEqual(fs.existsSync(path.join(root, 'web', 'made.txt')), false);

  const failed = runCli(root, 'clone', '--setup', '--json');
  assert.strictEqual(failed.status, 1);
  assert.match(failed.stderr, /projects\/api: setup command failed .*exit code 3\)\nfix the problem and re-run `workler clone --setup`/);
  assert.deepStrictEqual(JSON.parse(failed.stdout).setup.map((entry) => entry.status), ['failed', 'ok', 'skipped']);
  assert.strictEqual(read(root, 'web', 'made.txt'), 'web');

  write('', root, 'projects', 'api', 'gone');
  const done = ok(runCliEnv(root, { WORKLER_NO_SETUP: '1' }, 'clone', '--setup'));
  assert.match(done.stdout, /^skip {3}setup node .*\(gone exists\)$/m);
  assert.strictEqual(read(root, 'group.txt'), 'group');
  assert.strictEqual(fs.existsSync(path.join(root, '.workler-setup.json')), false);
});

test('clone refuses a dangerous address before Git runs, and needs a group without one', (t) => {
  const base = makeTempDir(t);
  assert.match(runCli(base, 'clone', 'ext::sh -c "touch pwned"', 'x').stderr, /cannot clone this address/);
  assert.match(runCli(base, 'clone', '--', '--upload-pack=touch pwned', 'x').stderr, /cannot clone this address/);
  assert.match(runCli(base, 'clone').stderr, /not a cloned group/);
  assert.deepStrictEqual(fs.readdirSync(base), []);
});

test('an older .workler put back by hand is an edit, not an outdated copy', (t) => {
  const { base, shared, root, list, webRemote } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  push(base, 'shop', '.workler', list + line('extra', webRemote));
  ok(runCli(root, 'clone'));
  write(list, root, '.workler');
  const { stderr } = runCli(root, 'clone');
  assert.match(stderr, /older version of the shared list[\s\S]*delete \.workler/);
  assert.doesNotMatch(stderr, /cp \.workler|copy \.workler/);
  assert.strictEqual(text(root, '.workler'), list);

  // Also when another branch has that old version again.
  const seed = path.join(base, 'seeds', 'shop');
  git(seed, 'checkout', '-q', '-b', 'back');
  write(list, seed, '.workler');
  git(seed, 'commit', '-qam', 'back');
  git(seed, 'push', '-q', 'origin', 'back');
  git(seed, 'checkout', '-q', 'main');
  push(base, 'shop', '.workler', `${list}# newer\n`);
  assert.match(runCli(root, 'clone').stderr, /older version of the shared list/);
  // Even one that was checked out here.
  const sharedDir = path.join(root, '.workler-group');
  git(sharedDir, 'merge', '-q', '--ff-only', 'origin/main');
  git(sharedDir, 'checkout', '-q', 'back');
  git(sharedDir, 'checkout', '-q', 'main');
  assert.match(runCli(root, 'clone').stderr, /older version of the shared list/);
  assert.strictEqual(text(root, '.workler'), list);
});

test('a project is never cloned into another repository', (t) => {
  const { base, shared, root, apiRemote, webRemote } = makeShared(t);
  ok(runCli(base, 'clone', shared));
  push(base, 'shop', '.workler', line('projects/api', apiRemote) + line('web/sub', webRemote));
  const result = runCli(root, 'clone', '--json');
  assert.match(JSON.parse(result.stdout).projects[1].reason, /inside the repository web/);
  assert.strictEqual(git(member(root, 'web'), 'status', '--porcelain'), '');

  // One that is there already stays usable.
  git(member(root, 'web'), 'clone', '-q', webRemote, 'sub');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: present', 'web/sub: present']);
});

test('an outdated list next to a .workler-group made by hand is updated, not called edited', (t) => {
  const { base, shared, root, list, webRemote } = makeShared(t);
  fs.mkdirSync(root);
  write(list, root, '.workler');
  push(base, 'shop', '.workler', list + line('extra', webRemote));
  git(root, 'clone', '-q', shared, '.workler-group');
  assert.match(ok(runCli(root, 'clone')).stdout, /updated/);
  assert.match(read(root, '.workler'), /project extra/);
});

test('a hook that fails does not stop a clone, and reftable repositories are finished too', (t) => {
  const { base, shared, root } = makeShared(t);
  const hooks = path.join(base, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks };
  assert.deepStrictEqual(statuses(ok(runCliEnv(base, env, 'clone', shared, '--json'))), ['projects/api: cloned', 'web: cloned']);

  const staging = path.join(root, '.workler-clone-web');
  if (spawnSync('git', ['init', '-q', '--ref-format=reftable', staging]).status !== 0) return; // Git before 2.45
  fs.rmSync(member(root, 'web'), { recursive: true, force: true, maxRetries: 5 });
  write('', staging, '.git', 'reftable', 'tables.list.lock');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: present', 'web: finished']);
});

test('a Git configuration that cannot be written fails one project without showing its URL, and the others go on', (t) => {
  const { base } = makeShared(t);
  const secret = 'https://me:SECRET@127.0.0.1:1/api.git';
  const shared = makeRemote(base, 'locked', { '.workler': line('api', secret) + line('web', path.join(base, 'remotes', 'web.git')) });
  const root = path.join(base, 'locked');
  assert.strictEqual(runCli(base, 'clone', shared).status, 1);
  const staging = path.join(root, '.workler-clone-api');
  git(base, 'init', '-q', staging);
  git(staging, 'config', 'workler.cloneIncomplete', 'true');
  // Workler removes a stale lock file, but not a folder.
  fs.mkdirSync(path.join(staging, '.git', 'config.lock'));
  fs.rmSync(member(root, 'web'), { recursive: true, force: true, maxRetries: 5 });
  const result = runCli(root, 'clone', '--json');
  assert.deepStrictEqual(statuses(result), ['api: failed', 'web: cloned']);
  assert.match(result.stderr, /could not set remote\.origin\.url/);
  assert.doesNotMatch(result.stdout + result.stderr, /SECRET/);
});

test('a remote whose default branch does not exist fails until a branch is checked out; an empty one does not', (t) => {
  const { base, shared, root, webRemote, apiRemote } = makeShared(t);
  git(webRemote, 'symbolic-ref', 'HEAD', 'refs/heads/gone');
  for (let run = 0; run < 2; run += 1) {
    const result = runCli(base, 'clone', shared, '--json');
    assert.strictEqual(statuses(result)[1], 'web: failed');
    assert.match(result.stderr, /default branch of the remote does not exist/);
  }
  git(member(root, 'web'), 'checkout', '-q', 'main');
  assert.strictEqual(statuses(ok(runCli(root, 'clone', '--json')))[1], 'web: finished');

  const empty = path.join(base, 'empty.git');
  git(base, 'init', '-q', '--bare', '-b', 'main', empty);
  push(base, 'shop', '.workler', line('projects/api', apiRemote) + line('empty', empty));
  assert.strictEqual(statuses(ok(runCli(root, 'clone', '--json')))[1], 'empty: cloned');
});

test('a link as .workler in a cloned project is not read', { skip: process.platform === 'win32' }, (t) => {
  const { base, shared } = makeShared(t);
  write('SECRET\n', base, 'secret');
  const seed = path.join(base, 'seeds', 'web');
  fs.symlinkSync(path.join(base, 'secret'), path.join(seed, '.workler'));
  git(seed, 'add', '-A');
  git(seed, 'commit', '-qm', 'link');
  git(seed, 'push', '-q');
  const result = runCli(base, 'clone', shared, '--json', '--setup');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /not a regular file/);
  assert.doesNotMatch(result.stdout + result.stderr, /SECRET/);
});

test('--dry-run --setup shows the group commands of the new list and makes no folder', (t) => {
  const { base, list } = makeShared(t);
  const shared = makeRemote(base, 'grouped', { '.workler': `${list}setup echo old\n` });
  const commands = (result) => JSON.parse(result.stdout).setup.at(-1).commands;
  assert.deepStrictEqual(commands(ok(runCli(base, 'clone', shared, '--dry-run', '--setup', '--json'))), ['echo old']);
  const root = path.join(base, 'byhand');
  fs.mkdirSync(root);
  git(root, 'clone', '-q', shared, '.workler-group');
  push(base, 'grouped', '.workler', `${list}setup echo new\n`);
  assert.deepStrictEqual(commands(ok(runCli(root, 'clone', '--dry-run', '--setup', '--json'))), ['echo new']);
  assert.deepStrictEqual(fs.readdirSync(root), ['.workler-group']);
});

test('a checkout that cannot write a file keeps failing until it can', { skip: process.platform === 'win32' }, (t) => {
  const { base, shared, root } = makeShared(t);
  // Longer than a file name may be on Linux and macOS.
  const seed = path.join(base, 'seeds', 'web');
  const blob = git(seed, 'rev-parse', 'HEAD:README.md');
  git(seed, 'update-index', '--add', '--cacheinfo', `100644,${blob},${'x'.repeat(300)}`);
  git(seed, 'commit', '-qm', 'long');
  git(seed, 'push', '-q');
  for (let run = 0; run < 2; run += 1) {
    const result = runCli(base, 'clone', shared, '--json');
    assert.deepStrictEqual([result.status, statuses(result)[1]], [1, 'web: failed']);
    assert.strictEqual(fs.existsSync(path.join(root, 'web')), false);
    // As after a full disk: the next run must not take it for finished work.
    write('', root, '.workler-clone-web', 'README.md');
  }
  git(seed, 'rm', '-q', '--cached', 'x'.repeat(300));
  git(seed, 'commit', '-qm', 'short');
  git(seed, 'push', '-q');
  git(path.join(root, '.workler-clone-web'), 'fetch', '-q');
  git(path.join(root, '.workler-clone-web'), 'update-ref', 'HEAD', 'origin/main');
  assert.deepStrictEqual(statuses(ok(runCli(root, 'clone', '--json'))), ['projects/api: present', 'web: finished']);
  assert.strictEqual(read(root, 'web', 'README.md'), 'web\n');
});

test('a list committed with CRLF is not taken for an edit', (t) => {
  const { base, webRemote } = makeShared(t);
  const shared = makeRemote(base, 'crlf');
  const seed = path.join(base, 'seeds', 'crlf');
  git(seed, 'config', 'core.autocrlf', 'false');
  push(base, 'crlf', '.workler', line('web', webRemote).replace(/\n/g, '\r\n'));
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'true' };
  ok(runCliEnv(base, env, 'clone', shared));
  ok(runCliEnv(path.join(base, 'crlf'), env, 'clone'));
});

test('errors about a shared list hide logins and control characters', (t) => {
  const { base } = makeShared(t);
  const bad = 'project api\nremote api https://me:SECRET@x.dev/a.git?SECRET extra\u001b[2K\n';
  const { stderr } = runCli(base, 'clone', makeRemote(base, 'bad', { '.workler': bad }));
  assert.match(stderr, /unexpected text after the URL/);
  assert.doesNotMatch(stderr, /SECRET|\u001b\[2K/);
  for (const [index, line] of [`remote api https://user:SECRET'pass@x.dev/api extra`, `remot api "https://user:SECRET@x.dev/api"`, `project "api" https://user:SECRET@x.dev/api`,
    'project ../api2 https://me:SECRET@x.dev/a', 'Remote api https://me:SECRET@x.dev/a', 'copy "api" https://me:SECRET@x.dev/a extra', 'remote api "https://me:SEC SECRET@x.dev/a" x'].entries()) {
    const broken = runCli(base, 'clone', makeRemote(base, `broken${index}`, { '.workler': `project api\n${line}\n` }));
    assert.match(broken.stderr, /\.workler:2:/);
    assert.doesNotMatch(broken.stderr, /SECRET/);
  }
  const named = runCli(base, 'clone', makeRemote(base, 'named', { '.workler': 'project "x\u001b[2Jy"\n' }));
  assert.match(named.stderr, /holds control characters/);
  assert.doesNotMatch(named.stderr, /\u001b\[2J/);
});
