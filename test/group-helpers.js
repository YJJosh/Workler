'use strict';
// Project group fixtures shared by the groups*.test.js files.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { git, makeTempDir } = require('./helpers');

// Like makeRepo from helpers, but at a given path.
function makeRepoAt(dir, { workler = '', includeWorkler = true } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'workler tests');
  fs.writeFileSync(path.join(dir, 'README.md'), `${path.basename(dir)}\n`);
  if (includeWorkler) {
    fs.writeFileSync(path.join(dir, '.workler'), workler);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  if (workler.includes('.env')) {
    fs.writeFileSync(path.join(dir, '.env'), 'SECRET=1\n');
  }
  if (workler.includes('node_modules')) {
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'marker.txt'), 'marker\n');
  }
  return dir;
}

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

module.exports = { DEFAULT_PROJECTS, branchOf, hold, makeGroup, makeRepoAt, member, refs, workspaceDir };
