'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, makeRepo, makeTempDir, remotes, withEnv } = require('./helpers');

test('an unmarked clone under .workspaces resolves to its plain Git parent despite global markers; a managed workspace without .workler to itself', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  const partial = path.join(root, '.workspaces', 'partial');
  fs.mkdirSync(path.dirname(partial));
  git(root, 'clone', '-q', '--local', root, partial);

  const globalConfig = path.join(makeTempDir(t), 'global.gitconfig');
  git(root, 'config', '--file', globalConfig, 'workler.name', 'global-marker-must-not-count');
  withEnv(t, { GIT_CONFIG_GLOBAL: globalConfig });
  assert.strictEqual(api.inspectProject(root).marked, false);
  assert.strictEqual(api.findWorklerRoot(partial), root);
  assert.deepStrictEqual(api.listWorkspaces(root).map((workspace) => workspace.name), ['main', 'partial']);

  const workspace = api.createWorkspace(root, { name: 'feature' });
  const child = path.join(workspace.path, 'src');
  fs.mkdirSync(child);
  assert.strictEqual(api.findWorklerRoot(child), workspace.path);
  assert.strictEqual(api.inspectProject(workspace.path).parent, root);
});

test('a linked git worktree under .workspaces remains a separate project', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  git(root, 'branch', 'linked');
  const linked = path.join(root, '.workspaces', 'linked');
  git(root, 'worktree', 'add', '-q', linked, 'linked');

  assert.ok(fs.lstatSync(path.join(linked, '.git')).isFile());
  assert.strictEqual(api.findWorklerRoot(linked), linked);
  assert.deepStrictEqual(api.listWorkspaces(root).map((workspace) => workspace.name), ['main']);
  assert.throws(() => api.removeWorkspace(root, 'linked'), (error) => error.code === 'WORKSPACE_NOT_FOUND');
});

test('workspaces nest: each project manages its own .workspaces', (t) => {
  // .workler is committed, so nested workspaces get the rules from their parent's checkout.
  const root = makeRepo(t, { workler: 'link node_modules\n' });
  api.initProject(root);

  const featureA = api.createWorkspace(root, { name: 'feature-a' });
  assert.strictEqual(featureA.path, path.join(root, '.workspaces', 'feature-a'));

  assert.strictEqual(api.inspectProject(featureA.path).initialized, true);
  assert.strictEqual(api.inspectProject(featureA.path).parent, root);

  const agent1 = api.createWorkspace(featureA.path, { name: 'agent-1' });
  assert.strictEqual(agent1.path, path.join(featureA.path, '.workspaces', 'agent-1'));
  assert.strictEqual(git(agent1.path, 'config', '--get', 'workler.root'), featureA.path);
  assert.strictEqual(remotes(agent1.path)['workler-root'], featureA.path);

  assert.deepStrictEqual(api.listWorkspaces(root).map((w) => w.name), ['main', 'feature-a']);
  assert.deepStrictEqual(api.listWorkspaces(featureA.path).map((w) => w.name), ['main', 'agent-1']);
  assert.strictEqual(api.resolveWorkspacePath(featureA.path, 'agent-1'), agent1.path);
  assert.strictEqual(api.resolveWorkspacePath(featureA.path, 'main'), featureA.path);

  const nestedLink = path.join(agent1.path, 'node_modules');
  assert.ok(fs.lstatSync(nestedLink).isSymbolicLink());
  const directTarget = path.resolve(path.dirname(nestedLink), fs.readlinkSync(nestedLink));
  assert.strictEqual(directTarget, path.join(featureA.path, 'node_modules'));
  assert.strictEqual(fs.realpathSync(nestedLink), fs.realpathSync(path.join(root, 'node_modules')));

  api.removeWorkspace(featureA.path, 'agent-1', { force: true });
  assert.deepStrictEqual(api.listWorkspaces(root).map((w) => w.name), ['main', 'feature-a']);
});

test('init inside a workspace keeps the parent and name its add recorded', (t) => {
  const root = makeProject(t);
  const workspace = api.createWorkspace(root, { name: 'kept' });
  api.initProject(workspace.path);
  assert.strictEqual(git(workspace.path, 'config', 'workler.name'), 'kept');
  assert.strictEqual(api.resolveWorkspacePath(root, 'kept'), workspace.path);
});
