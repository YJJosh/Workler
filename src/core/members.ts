import path from 'node:path';
import { canWriteConfigPath, pathsOverlap, quoteConfigPath, readConfig, writeConfigLines } from '../config';
import { CONFIG_FILE } from '../constants';
import { WorklerError } from '../errors';
import { hasIndependentGitDirectory } from '../git';
import { memberPath, sourceBrokenReason } from '../groups';
import { withProjectLocks } from '../lock';
import { assertRepositoryDeclaresNoProjects } from './create';
import { inspectProject, lockRootsOf } from './project';

export interface GroupProjectsResult {
  /** The group's `project <path>` entries after the change, in file order. */
  projects: string[];
}

function requireGroup(rootInput: string) {
  const info = inspectProject(rootInput);
  if (info.configError !== undefined) {
    throw new WorklerError('CONFIG_INVALID', info.configError, { root: info.root });
  }
  if (!info.isGroup) {
    throw new WorklerError('NOT_INITIALIZED', `not a project group: ${info.root}`, { root: info.root });
  }
  return info;
}

function remoteLinePath(line: string): string | undefined {
  const match = /^\s*remote\s+(?:"([^"]*)"|'([^']*)'|(\S+))/.exec(line);
  return (match?.[1] ?? match?.[2] ?? match?.[3])?.split(/[\\/]+/).filter((part) => part && part !== '.').join('/');
}

function isProjectLine(line: string): boolean {
  return /^\s*project(\s|$)/.test(line);
}

/**
 * Declares the repository at `<root>/<project>` as a member of the group at `root`.
 * Workspaces created before keep their own member list; only new ones clone it.
 */
export function addGroupProject(rootInput: string, project: string): GroupProjectsResult {
  if (typeof project !== 'string') {
    throw new WorklerError('INVALID_OPTIONS', 'project must be a string path relative to the group root');
  }
  const info = requireGroup(rootInput);
  return withProjectLocks(lockRootsOf(info), `add project ${project}`, () => {
    const config = readConfig(info.root);
    if (
      !canWriteConfigPath(project) ||
      path.posix.isAbsolute(project) ||
      path.win32.isAbsolute(project) ||
      project.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) {
      throw new WorklerError('INVALID_OPTIONS', `cannot declare "${project}": use a relative path without . or .. parts, line breaks or backslashes`, { project });
    }
    const declared = [...config.projects.map((entry) => entry.path), ...config.rules.map((rule) => rule.targetPath)];
    const overlaps = declared.find((other) => pathsOverlap(project, other));
    if (overlaps !== undefined) {
      throw new WorklerError('INVALID_OPTIONS', `"${project}" overlaps "${overlaps}" in ${CONFIG_FILE}`, { project, overlaps });
    }
    // The checks `add` makes before cloning, so a declared member never blocks new workspaces.
    const memberRoot = memberPath(info.root, project);
    const unusable =
      sourceBrokenReason(info.root, project) ??
      (hasIndependentGitDirectory(memberRoot) ? undefined : 'a linked worktree, not a repository of its own');
    if (unusable !== undefined) {
      throw new WorklerError('NOT_A_GIT_REPO', `cannot declare "${project}": ${unusable}`, { project, reason: unusable });
    }
    assertRepositoryDeclaresNoProjects(memberRoot);
    const { projects } = writeConfigLines(info.root, (lines) => {
      const last = lines.reduce((found, line, index) => (isProjectLine(line) ? index : found), -1);
      const at = last === -1 ? lines.length : last + 1;
      return [...lines.slice(0, at), `project ${quoteConfigPath(project)}`, ...lines.slice(at)];
    });
    return { projects: projects.map((entry) => entry.path) };
  });
}

/**
 * Stops declaring `project` in the group at `root`. Its folder stays where it is, and
 * workspaces that hold a clone of it keep it until they are removed.
 */
export function removeGroupProject(rootInput: string, project: string): GroupProjectsResult {
  if (typeof project !== 'string') {
    throw new WorklerError('INVALID_OPTIONS', 'project must be a string path relative to the group root');
  }
  const info = requireGroup(rootInput);
  return withProjectLocks(lockRootsOf(info), `remove project ${project}`, () => {
    const entries = readConfig(info.root).projects;
    const entry = entries.find((candidate) => candidate.path === project);
    if (entry === undefined) {
      throw new WorklerError('INVALID_OPTIONS', `"${project}" is not a project of this group`, { project });
    }
    if (entries.length === 1) {
      throw new WorklerError('INVALID_OPTIONS', `"${project}" is the group's only project`, { project });
    }
    const { projects } = writeConfigLines(info.root, (lines) => {
      const index = lines.findIndex((line) => line.trim() === entry.raw);
      // A `remote` line without its `project` line does not parse.
      return lines.filter((line, at) => at !== index && remoteLinePath(line) !== project);
    });
    return { projects: projects.map((entry) => entry.path) };
  });
}
