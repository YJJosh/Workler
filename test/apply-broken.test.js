'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, git, makeProject, ok, runCli } = require('./helpers');
const { makeGroup, member, workspaceDir } = require('./group-helpers');

test('apply never writes to the main project through a clone Git cannot read, and --all goes on with the others', (t) => {
  const root = makeProject(t);
  const good = api.createWorkspace(root, { name: 'z-good' }).path;
  const broken = path.join(root, '.workspaces', 'a-broken');
  fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
  const config = path.join(root, '.git', 'config');
  const before = fs.readFileSync(config, 'utf8');

  const one = runCli(root, 'apply', 'a-broken', '--copy-links');
  assert.strictEqual(one.status, 1, one.stdout);
  assert.match(one.stderr, /a-broken is broken: git cannot read this repository/);

  const all = ok(runCli(root, 'apply', '--all', '--copy-links'));
  assert.match(all.stdout, /applying a-broken\n\s+skipped \(broken: git cannot read this repository\)/);
  assert.strictEqual(git(good, 'config', '--get', 'workler.copyLinks'), 'true');
  assert.strictEqual(fs.readFileSync(config, 'utf8'), before);
  assert.deepStrictEqual(fs.readdirSync(broken), ['.git']);
});

test('setup refuses a clone Git cannot read, and a group skips that member', (t) => {
  const root = makeProject(t, { workler: 'setup --if-missing out mkdir out\n' });
  const broken = path.join(root, '.workspaces', 'broken');
  fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
  const config = path.join(root, '.git', 'config');
  const before = fs.readFileSync(config, 'utf8');
  const setup = runCli(root, 'setup', 'broken');
  assert.strictEqual(setup.status, 1, setup.stdout);
  assert.match(setup.stderr, /broken: git cannot read this repository/);
  assert.strictEqual(fs.readFileSync(config, 'utf8'), before);
  assert.deepStrictEqual(fs.readdirSync(broken), ['.git']);

  const projects = ['projects/a', 'projects/b'];
  const group = makeGroup(t, { projects, rules: Object.fromEntries(projects.map((project) => [project, 'copy local.cfg\n'])) });
  api.createWorkspace(group, { name: 'one' });
  for (const project of projects) fs.writeFileSync(path.join(group, project, 'local.cfg'), 'x\n');
  git(member(workspaceDir(group, 'one'), 'projects/a'), 'config', 'core.bare', 'true');
  const all = ok(runCli(group, 'apply', '--all'));
  assert.match(all.stdout, /project projects\/a: skipped \(broken: git cannot read this repository\)/);
  assert.ok(fs.existsSync(path.join(member(workspaceDir(group, 'one'), 'projects/b'), 'local.cfg')));
  assert.strictEqual(runCli(group, 'apply', 'one/projects/a').status, 1);
});
