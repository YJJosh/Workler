'use strict';
// Project group fixtures shared by the groups*.test.js files.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { api, git, makeRepoAt, makeTempDir } = require('./helpers');

const DEFAULT_PROJECTS = ['projects/api', 'projects/web', 'tools'];

// `rules` maps a project path to its own .workler; `declare: false` writes no group .workler.
function makeGroup(t, { projects = DEFAULT_PROJECTS, rules = {}, groupRules = '', declare = true } = {}) {
  const candidate = path.join(makeTempDir(t, 'workler-group-'), 'root');
  fs.mkdirSync(candidate);
  const root = fs.realpathSync.native(candidate);
  for (const project of projects) {
    makeRepoAt(member(root, project), { workler: rules[project] ?? '' });
  }
  if (declare) {
    fs.writeFileSync(path.join(root, '.workler'), projects.map((project) => `project ${project}\n`).join('') + groupRules);
  }
  if (groupRules.includes('.env.shared')) {
    fs.writeFileSync(path.join(root, '.env.shared'), 'SHARED=1\n');
  }
  return root;
}

function member(base, project) {
  return path.join(base, ...project.split('/'));
}

function workspaceDir(root, name) {
  return path.join(root, '.workspaces', name);
}

function workspaceNamed(root, name) {
  return api.listWorkspaces(root).find((entry) => entry.name === name);
}

// Asserts remove refuses workspace `name` as holding local data, with a message matching every pattern.
function expectDirty(root, name, ...patterns) {
  assert.throws(
    () => api.removeWorkspace(root, name),
    (error) => error.code === 'WORKSPACE_DIRTY' && patterns.every((pattern) => pattern.test(error.message)),
  );
}

function branchOf(repo) {
  return git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
}

function refs(repo, prefix) {
  const output = git(repo, 'for-each-ref', '--format=%(refname)', prefix);
  return output ? output.split('\n') : [];
}

// Holds a project's lock as this (live) process; returns the release function.
function hold(dir) {
  const lock = path.join(dir, '.workspaces', '.workler.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, hostname: os.hostname(), operation: 'test', createdAt: new Date().toISOString() }));
  return () => fs.rmSync(lock, { force: true });
}

module.exports = {
  DEFAULT_PROJECTS, branchOf, expectDirty, hold, makeGroup, makeRepoAt, member, refs, workspaceDir, workspaceNamed,
};
