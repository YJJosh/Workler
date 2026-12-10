'use strict';
const assert = require('node:assert');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { addOrigin, api, git, makeProject, makeTempDir, ok, runCli, runCliEnv } = require('./helpers');

test('GIT_DIR and GIT_WORK_TREE from a calling hook do not redirect Workler', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'dirty' });
  fs.writeFileSync(path.join(workspace.path, 'notes.txt'), 'keep\n');
  const other = makeProject(t);

  const result = runCliEnv(root, { GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other }, 'remove', 'dirty');
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /untracked: notes\.txt/);
  assert.ok(fs.existsSync(path.join(workspace.path, 'notes.txt')));
});

test('GIT_CONFIG pointing elsewhere does not hide a repository\'s own config from Workler', (t) => {
  const root = makeProject(t);
  git(root, 'gc', '-q');
  const workspace = api.createWorkspace(root, { name: 'partial', setup: false });
  git(workspace.path, 'config', 'extensions.partialclone', 'origin');
  const packDir = path.join(workspace.path, '.git', 'objects', 'pack');
  const keeps = () => fs.readdirSync(packDir).filter((name) => name.endsWith('.keep'));
  assert.ok(keeps().length > 0);
  for (const keep of keeps()) fs.rmSync(path.join(packDir, keep));
  const empty = path.join(makeTempDir(t), 'empty-config');
  fs.writeFileSync(empty, '');
  const { markClonePacks } = require('../dist/packs.js');
  const previous = process.env.GIT_CONFIG;
  process.env.GIT_CONFIG = empty;
  try {
    markClonePacks(root, workspace.path);
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG;
    else process.env.GIT_CONFIG = previous;
  }
  assert.deepStrictEqual(keeps(), [], 'nothing is marked in a partial clone');
});

test('a global clone.defaultRemoteName still gives a workspace its origin', (t) => {
  const root = makeProject(t);
  addOrigin(t, root);
  const globalConfig = path.join(makeTempDir(t), 'gitconfig');
  fs.writeFileSync(globalConfig, '[clone]\n\tdefaultRemoteName = upstream\n');

  ok(runCliEnv(root, { GIT_CONFIG_GLOBAL: globalConfig }, 'add', 'named'));
  const workspace = path.join(root, '.workspaces', 'named');
  assert.deepStrictEqual(git(workspace, 'remote').split('\n').sort(), ['origin', 'workler-root']);
  assert.match(git(workspace, 'config', '--get', 'remote.origin.fetch'), /refs\/remotes\/origin\//);
});

test('list and status never start a workspace\'s fsmonitor helper', { skip: process.platform === 'win32' }, (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'watched' });
  const marker = path.join(makeTempDir(t), 'ran');
  const helper = path.join(makeTempDir(t), 'helper.sh');
  fs.writeFileSync(helper, `#!/bin/sh\necho ran >> '${marker}'\n`, { mode: 0o755 });
  git(workspace.path, 'config', 'core.fsmonitor', helper);
  git(root, 'config', 'core.fsmonitor', helper);

  for (const command of ['list', 'status']) {
    ok(runCli(root, command));
  }
  assert.throws(() => api.removeWorkspace(root, 'missing'), /workspace not found/);
  assert.ok(!fs.existsSync(marker), 'the helper must not run');
});

test('fetch shares no packs from a shallow main project', (t) => {
  const source = makeProject(t);
  for (const name of ['a', 'b']) {
    fs.writeFileSync(path.join(source, `${name}.txt`), `${name}\n`);
    git(source, 'add', '-A');
    git(source, 'commit', '-qm', name);
  }
  const root = path.join(makeTempDir(t), 'shallow');
  git(path.dirname(root), 'clone', '-q', '--depth', '1', pathToFileURL(source).href, root);
  api.initProject(root);
  api.createWorkspace(root, { name: 'from-shallow', setup: false });

  assert.match(ok(runCli(root, 'fetch')).stdout, /from-shallow\s+fetched origin; packs not shared: main is shallow/);
});
