import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, LEGACY_WORKSPACES_DIR, MAIN_WORKSPACE_NAME, PACKAGE_NAME, TARGET_WORKSPACE_SECTION, WORKSPACES_DIR, WORKSPACES_DIR_NAMES } from './constants';
import { WorklerError } from './errors';
import { canonicalPath, pathsReferToSameLocation } from './fs-utils';
import { findGitTopLevel, git, gitConfigPath, gitConfigUnset, gitMaybe, gitMaybeUntrimmed, hasIndependentGitDirectory, isGitTopLevel } from './git';
import { groupProjects, hasGroupConfig, inspectMember, isGroupWorkspaceDirectory, memberPath, sourceBrokenReason } from './groups';
import type { Workspace } from './types';

/** The nearest enclosing Workler project, CLI-style. @throws WorklerError ROOT_NOT_FOUND */
export function findWorklerRoot(startDir: string): string {
  const cwd = path.resolve(startDir);

  // Never follow workler.root here: it points at the parent and would climb
  // out of a workspace, which is its own root.
  const gitRoot = findGitTopLevel(cwd);
  if (gitRoot) {
    // A group folder may sit inside an unrelated outer repository (dotfiles,
    // a versioned home directory); the nearer group wins.
    const groupRoot = findGroupRootBelow(cwd, gitRoot);
    if (groupRoot) {
      return groupRoot;
    }

    const marked =
      gitMaybe(gitRoot, ['config', '--local', '--get', 'workler.name']) ||
      gitMaybe(gitRoot, ['config', '--local', '--get', 'workler.root']);
    if (marked) {
      return gitRoot;
    }

    // An unmarked clone under <parent>/.workspaces/ is left by a failed `add`;
    // it belongs to the parent so list and remove can clean it up.
    return workspaceParentOf(gitRoot) ?? gitRoot;
  }

  // Outside a repository: the nearest .workler, or a workspaces folder boundary so
  // the project can clean up a clone that failed before creating .git.
  const explicitRoot = findNearestExplicitRoot(cwd);
  if (explicitRoot) {
    return explicitRoot;
  }

  throw new WorklerError(
    'ROOT_NOT_FOUND',
    `could not find a Git repository or .workler config. Run this command inside a Git repository, ` +
      `or run \`${PACKAGE_NAME} init\` first.`,
  );
}

/** The checkout a workspace was cloned from, or the group root of a group workspace folder. */
export function parentProject(root: string): string | undefined {
  return resolveParent(root).parent;
}

export interface ParentResolution {
  /** Undefined for a main project, and for a member clone whose source is broken. */
  parent?: string;
  /** The slot a member clone occupies, whether or not its source still exists. */
  memberOf?: GroupMembership;
}

export function resolveParent(root: string): ParentResolution {
  if (!isGitTopLevel(root)) {
    const group = groupWorkspaceParent(root)?.group;
    return group === undefined ? {} : { parent: group };
  }

  // A member lives at <group>/.workspaces/<name>/<project>, cloned from <group>/<project>. A stale
  // workler.root is not trusted just because some directory exists at the recorded path.
  const configured = gitConfigPath(root, 'workler.root');
  const membership = groupMembership(root);
  if (membership) {
    const expectedParent = memberPath(membership.group, membership.project);
    if (
      !WORKSPACES_DIR_NAMES.some((dir) =>
        pathsReferToSameLocation(root, memberPath(path.join(membership.group, dir, membership.workspace), membership.project)),
      ) ||
      (configured !== undefined && !pathsReferToSameLocation(canonicalPath(configured), expectedParent))
    ) {
      return {};
    }
    // A link or folder now at the source path must not become what a bare
    // `apply` refreshes from.
    const sourceUnusable = sourceBrokenReason(membership.group, membership.project);
    return sourceUnusable === undefined ? { parent: expectedParent, memberOf: membership } : { memberOf: membership };
  }

  if (!configured) {
    return {};
  }
  const parent = canonicalPath(configured);
  if (pathsReferToSameLocation(parent, root) || !fs.existsSync(parent)) {
    return {};
  }

  // A clone made at a `target` path records where; a copy or move elsewhere is no workspace.
  const recordedTarget = gitConfigPath(root, 'workler.path');
  if (recordedTarget !== undefined) {
    return isAtRecordedPath(recordedTarget, root) ? { parent } : {};
  }
  const workspaceParent = path.dirname(canonicalPath(root));
  if (!WORKSPACES_DIR_NAMES.some((dir) => pathsReferToSameLocation(workspaceParent, path.join(parent, dir)))) {
    return {};
  }
  return { parent };
}

export interface GroupWorkspaceLocation {
  group: string;
  /** The directory name under the workspaces folder. */
  name: string;
  path: string;
}

/** Undefined for clones and for directories that are not a group workspace. */
export function groupWorkspaceParent(dir: string): GroupWorkspaceLocation | undefined {
  const resolved = path.resolve(dir);
  const workspacesDir = path.dirname(resolved);
  if (!isWorkspacesDirName(path.basename(workspacesDir))) {
    return undefined;
  }
  const group = path.dirname(workspacesDir);
  if (group === workspacesDir) {
    return undefined;
  }
  const projects = groupProjects(group);
  if (projects.length === 0 || !isGroupWorkspaceDirectory(resolved, projects)) {
    return undefined;
  }
  return { group, name: path.basename(resolved), path: resolved };
}

export interface GroupMembership {
  /** The group root (git config workler.group). */
  group: string;
  /** The group workspace name (workler.name). */
  workspace: string;
  /** The declared project path (workler.groupProject). */
  project: string;
}

// A clone an interrupted `add` did not finish marking is recognized by where
// it sits. resolveParent validates the result against the filesystem.
export function groupMembership(repo: string): GroupMembership | undefined {
  const group = gitConfigPath(repo, 'workler.group');
  const workspace = gitMaybe(repo, ['config', '--local', '--get', 'workler.name']);
  const project = gitMaybe(repo, ['config', '--local', '--get', 'workler.groupProject']);
  if (group && workspace && project) {
    return { group: canonicalPath(group), workspace, project };
  }
  return structuralMembership(repo);
}

// The nearest .workspaces/<name> (or .worktrees/<name>) above whose parent declares a project at exactly this path, if inspectMember
// accepts the clone. A broken group .workler declares nothing here; add reports it.
function structuralMembership(repo: string): GroupMembership | undefined {
  const resolved = path.resolve(repo);
  let current = resolved;
  while (true) {
    const workspacesDir = path.dirname(current);
    if (workspacesDir === current) {
      return undefined;
    }
    const group = path.dirname(workspacesDir);
    if (isWorkspacesDirName(path.basename(workspacesDir)) && group !== workspacesDir) {
      let projects: string[] = [];
      try {
        projects = groupProjects(group);
      } catch (error) {
        if (!(error instanceof WorklerError) || error.code !== 'CONFIG_INVALID') {
          throw error;
        }
      }
      const project = projects.find((candidate) => pathsReferToSameLocation(memberPath(current, candidate), resolved));
      if (project !== undefined && inspectMember(current, project).state === 'clone') {
        return { group: canonicalPath(group), workspace: path.basename(current), project };
      }
    }
    current = workspacesDir;
  }
}

function findAncestor(start: string, check: (dir: string) => string | undefined): string | undefined {
  let current = path.resolve(start);
  while (true) {
    const found = check(current);
    if (found !== undefined) {
      return found;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function workspaceParentOf(repo: string): string | undefined {
  const workspacesDir = path.dirname(repo);
  if (!isWorkspacesDirName(path.basename(workspacesDir))) {
    return undefined;
  }
  // A linked `git worktree` is never listed or removed as a Workler clone.
  if (!hasIndependentGitDirectory(repo)) {
    return undefined;
  }
  const parent = path.dirname(workspacesDir);
  if (isGitTopLevel(parent) || fs.existsSync(path.join(parent, CONFIG_FILE))) {
    return parent;
  }
  return undefined;
}

function findGroupRootBelow(start: string, gitRoot: string): string | undefined {
  let current = path.resolve(start);
  while (!pathsReferToSameLocation(current, gitRoot)) {
    if (hasGroupConfig(current)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
  return undefined;
}

function findNearestExplicitRoot(start: string): string | undefined {
  return findAncestor(start, (dir) => {
    if (fs.existsSync(path.join(dir, CONFIG_FILE))) {
      return dir;
    }
    if (!isWorkspacesDirName(path.basename(dir))) {
      return undefined;
    }
    const root = path.dirname(dir);
    return isGitTopLevel(root) || fs.existsSync(path.join(root, CONFIG_FILE)) ? root : undefined;
  });
}

export function isWorkspacesDirName(name: string): boolean {
  return WORKSPACES_DIR_NAMES.includes(name);
}

export function entryExists(filePath: string | Buffer): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/** `filePath` with its nearest existing ancestor resolved through links; `missing` holds the parts below it. */
export function canonicalPathOfMaybeMissing(filePath: string): { path: string; anchor: string; missing: string[] } {
  let anchor = path.resolve(filePath);
  const missing: string[] = [];
  while (!entryExists(anchor)) {
    const parent = path.dirname(anchor);
    if (parent === anchor) break;
    missing.unshift(path.basename(anchor));
    anchor = parent;
  }
  return { path: path.join(canonicalPath(anchor), ...missing), anchor, missing };
}

/**
 * The workspaces folder name a project uses for new workspaces and its lock: `.worktrees` when that
 * already exists, otherwise `.workspaces`. Reads only; both folders are listed either way.
 */
export function workspacesDirName(root: string): string {
  return entryExists(path.join(root, LEGACY_WORKSPACES_DIR)) ? LEGACY_WORKSPACES_DIR : WORKSPACES_DIR;
}

export function workspacesDirPath(root: string): string {
  return path.join(root, workspacesDirName(root));
}

/** Each workspaces folder the project has, the one in use first. */
export function existingWorkspacesDirs(root: string): string[] {
  const used = workspacesDirName(root);
  return [used, ...WORKSPACES_DIR_NAMES.filter((name) => name !== used)]
    .map((name) => path.join(root, name))
    .filter((dir) => fs.existsSync(dir));
}

/**
 * A workspaces folder bounds clone creation and recursive removal; a symlink or junction there would escape the project.
 * @throws WorklerError SETUP_FAILED
 */
export function assertSafeWorkspacesDirectory(root: string): void {
  for (const name of WORKSPACES_DIR_NAMES) {
    const workspacesPath = path.join(root, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(workspacesPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new WorklerError(
        'SETUP_FAILED',
        `refusing to use symlinked ${name} directory: ${workspacesPath}`,
        { root, path: workspacesPath },
      );
    }
    if (!stat.isDirectory()) {
      throw new WorklerError(
        'SETUP_FAILED',
        `${name} is not a directory: ${workspacesPath}`,
        { root, path: workspacesPath },
      );
    }
  }
}

export function listWorkspaces(root: string): Workspace[] {
  const result: Workspace[] = [{ name: MAIN_WORKSPACE_NAME, path: root }];
  assertSafeWorkspacesDirectory(root);

  const projects = groupProjects(root);
  const recorded = projects.length > 0 ? [] : targetWorkspaces(root);
  const targets = recorded.filter((workspace) => workspace.state === 'clone');
  const found: Workspace[] = [];
  for (const workspacesPath of existingWorkspacesDirs(root)) {
    const entries = fs.readdirSync(workspacesPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const workspacePath = path.join(workspacesPath, entry.name);

      // A group workspace has no git config to record a name.
      if (projects.length > 0) {
        if (isGroupWorkspaceDirectory(workspacePath, projects)) {
          found.push({ name: entry.name, path: workspacePath });
        }
        continue;
      }

      // Not `git rev-parse`: for a plain directory it would answer for the main
      // repository and list a phantom "main".
      if (!hasIndependentGitDirectory(workspacePath)) {
        continue;
      }
      // A recorded target, or a repository put where a folder above one was, is never a default workspace,
      // unless it is this source's own clone made there, which may host a nested target.
      const canonical = canonicalPath(workspacePath);
      if (recorded.some((target) => isAtOrBelow(target.path, canonical)) && !isOwnDefaultClone(root, workspacePath)) {
        continue;
      }

      // The folder names a default workspace; a workler.name that differs (edited, or a copied clone) does not.
      found.push({ name: entry.name, path: workspacePath });
    }
  }
  found.push(...targets.map(({ name, path: targetPath }) => ({ name, path: targetPath })));
  found.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return [...result, ...found];
}

function isOwnDefaultClone(root: string, workspacePath: string): boolean {
  const identity = recordedIdentity(workspacePath);
  return identity !== undefined &&
    identity.target === undefined &&
    identity.name === path.basename(workspacePath) &&
    pathsReferToSameLocation(identity.root, root);
}

/** A workspace `add` made at a `target` path, as its source records it. */
export interface TargetWorkspace extends Workspace {
  /**
   * `clone`: the recorded clone is there. `missing`: nothing is there. `foreign`: something else is there.
   * `elsewhere`: the clone of another checkout sharing this Git config (a linked `git worktree`); its name is taken.
   */
  state: 'clone' | 'missing' | 'foreign' | 'elsewhere';
}

// git config --null prints "<key>\n<value>\0"; the subsection (the name) may hold dots and spaces.
export function targetWorkspaces(root: string): TargetWorkspace[] {
  // `git config --local` in a plain folder would read an enclosing repository's config.
  if (!isGitTopLevel(root)) {
    return [];
  }
  const listed = gitMaybeUntrimmed(root, ['config', '--local', '--null', '--get-regexp', `^${TARGET_WORKSPACE_SECTION}\\..*\\.path$`]);
  if (!listed) {
    return [];
  }
  const result: TargetWorkspace[] = [];
  for (const record of listed.split('\0')) {
    const newline = record.indexOf('\n');
    if (newline === -1) {
      continue;
    }
    const key = record.slice(0, newline);
    const name = key.slice(TARGET_WORKSPACE_SECTION.length + 1, -'.path'.length);
    const targetPath = record.slice(newline + 1);
    if (!name || !path.isAbsolute(targetPath) || result.some((known) => known.name === name)) {
      continue;
    }
    result.push({ name, path: targetPath, state: targetState(root, name, targetPath) });
  }
  return result;
}

function targetState(root: string, name: string, targetPath: string): TargetWorkspace['state'] {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return 'missing';
    throw error;
  }
  if (!stat.isDirectory() || !hasIndependentGitDirectory(targetPath)) {
    return 'foreign';
  }
  const identity = recordedIdentity(targetPath);
  if (identity === undefined || identity.name !== name || identity.target !== targetPath || !isAtRecordedPath(targetPath, targetPath)) {
    return 'foreign';
  }
  return pathsReferToSameLocation(identity.root, root) ? 'clone' : 'elsewhere';
}

// The recorded path is canonical from creation. Resolving it again would follow a link put in place
// of a parent folder since, and accept a clone that was moved.
function isAtRecordedPath(recorded: string, dir: string): boolean {
  return sameSpelling(canonicalPath(dir), recorded);
}

/** True when `candidate`, which may no longer exist, names the canonical `recorded` path. */
export function namesRecordedPath(candidate: string, recorded: string): boolean {
  return sameSpelling(canonicalPathOfMaybeMissing(candidate).path, recorded);
}

/** `child` is `parent` or below it; both canonical. */
export function isAtOrBelow(child: string, parent: string): boolean {
  return sameSpelling(child, parent) || sameSpelling(child.slice(0, parent.length + 1), parent + path.sep);
}

function sameSpelling(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function recordedIdentity(repo: string): { root: string; name: string; target?: string } | undefined {
  const listed = gitMaybeUntrimmed(repo, ['config', '--local', '--null', '--get-regexp', '^workler\\.(root|name|path)$']);
  const values = new Map<string, string>();
  for (const record of (listed ?? '').split('\0')) {
    const newline = record.indexOf('\n');
    if (newline !== -1) {
      values.set(record.slice(0, newline), record.slice(newline + 1));
    }
  }
  const root = values.get('workler.root') || undefined;
  const name = values.get('workler.name')?.trim();
  if (!root || !name) {
    return undefined;
  }
  const target = values.get('workler.path');
  return { root, name, ...(target ? { target } : {}) };
}

export function recordTargetWorkspace(root: string, name: string, targetPath: string): void {
  git(root, ['config', '--local', `${TARGET_WORKSPACE_SECTION}.${name}.path`, targetPath]);
}

/** Throws when Git cannot write the config, so a caller never reports a record as dropped that is still there. */
export function forgetTargetWorkspace(root: string, name: string): void {
  git(root, ['config', '--local', '--remove-section', `${TARGET_WORKSPACE_SECTION}.${name}`]);
}

/** Where a Workler clone came from. */
export interface WorkspaceIdentity {
  /** The source repository, canonical. */
  root: string;
  /** The workspace name in the source (`workler list`, `remove <name>`). */
  name: string;
  /** The clone, canonical. */
  path: string;
  /** Made with a `target` path rather than in the source's workspaces folder. */
  target: boolean;
  /** Set for a member of a project group workspace: the group root, which removes it with its workspace. */
  group?: string;
}

/**
 * The source and name of the Workler clone at exactly `dir`, or undefined when `dir` is not one: a main
 * project, a group workspace folder, a copied or moved clone, or an unrelated repository. Reads only.
 */
export function identifyWorkspace(dir: string): WorkspaceIdentity | undefined {
  const resolved = path.resolve(dir);
  // Its own .git directory makes `dir` a repository top level.
  if (!hasIndependentGitDirectory(resolved)) {
    return undefined;
  }
  const identity = recordedIdentity(resolved);
  if (identity === undefined || identity.name === MAIN_WORKSPACE_NAME) {
    return undefined;
  }
  const { parent, memberOf } = resolveParent(resolved);
  if (parent === undefined || !pathsReferToSameLocation(parent, identity.root)) {
    return undefined;
  }
  const source = canonicalPath(parent);
  const clone = canonicalPath(resolved);
  const target = identity.target !== undefined;
  // A copy of a workspace in the same folder carries the original's name.
  if (!target && memberOf === undefined && path.basename(clone) !== identity.name) {
    return undefined;
  }
  if (target) {
    const listed = targetWorkspaces(source).find((workspace) => workspace.name === identity.name);
    if (listed === undefined || listed.state !== 'clone' || !pathsReferToSameLocation(listed.path, clone)) {
      return undefined;
    }
  }
  return { root: source, name: identity.name, path: clone, target, ...(memberOf ? { group: memberOf.group } : {}) };
}

/** The name `add` recorded for a clone made at a target path, otherwise the directory name. */
export function workspaceName(workspacePath: string): string {
  const identity = recordedIdentity(workspacePath);
  return identity?.target !== undefined ? identity.name : path.basename(workspacePath);
}

/** Names typed or pasted in another Unicode form (macOS keeps NFD from Finder) still match. */
export function sameWorkspaceName(left: string, right: string): boolean {
  return left === right || left.normalize('NFC') === right.normalize('NFC');
}

export function findWorkspace(root: string, name: string): Workspace {
  const workspaces = listWorkspaces(root);
  const workspace = workspaces.find((item) => item.name === name) ?? workspaces.find((item) => sameWorkspaceName(item.name, name));
  if (!workspace) {
    throw new WorklerError('WORKSPACE_NOT_FOUND', `workspace not found: ${name}${didYouMean(workspaces, name)}${insideWorkspaceHint(root)}`, { name });
  }
  return workspace;
}

/** For a not-found message: a listed name that differs only in case. */
export function didYouMean(workspaces: readonly Workspace[], name: string): string {
  const fold = (value: string) => value.normalize('NFC').toLowerCase();
  const near = workspaces.find((workspace) => workspace.name !== MAIN_WORKSPACE_NAME && fold(workspace.name) === fold(name));
  return near === undefined ? '' : ` (did you mean ${near.name}?)`;
}

/** For a not-found message: names run inside a workspace address that workspace's own nested workspaces. */
export function insideWorkspaceHint(root: string): string {
  const parent = parentProject(root);
  return parent === undefined
    ? ''
    : `\n(you are inside the workspace ${root}, where names mean its own nested workspaces; run workler in ${parent} to reach the others)`;
}

// Remembered so a later plain `apply` keeps the copies instead of reporting
// each as a conflict with its link rule.
export function workspaceCopiesLinks(workspacePath: string): boolean {
  return gitMaybe(workspacePath, ['config', '--local', '--type=bool', '--get', 'workler.copyLinks']) === 'true';
}

export function setWorkspaceCopiesLinks(workspacePath: string, copyLinks: boolean): void {
  if (copyLinks) {
    git(workspacePath, ['config', '--local', 'workler.copyLinks', 'true']);
  } else {
    gitConfigUnset(workspacePath, 'workler.copyLinks');
  }
}

// The group folder has no git config, so its own rules' mode lives in every
// member under a separate key: switching one member's mode must not flip the group's.
export function groupWorkspaceCopiesLinks(members: string[]): boolean {
  return members.some(
    (member) => gitMaybe(member, ['config', '--local', '--type=bool', '--get', 'workler.groupCopyLinks']) === 'true',
  );
}

export function setGroupWorkspaceCopiesLinks(members: string[], copyLinks: boolean): void {
  for (const member of members) {
    if (copyLinks) {
      git(member, ['config', '--local', 'workler.groupCopyLinks', 'true']);
    } else {
      gitConfigUnset(member, 'workler.groupCopyLinks');
    }
  }
}

export function validateWorkspaceName(name: string): void {
  if (!name || name === '.' || name === '..') {
    throw new WorklerError('INVALID_NAME', 'workspace name cannot be empty, . or ..');
  }
  if (name === MAIN_WORKSPACE_NAME) {
    throw new WorklerError('INVALID_NAME', `workspace name "${MAIN_WORKSPACE_NAME}" is reserved`);
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new WorklerError('INVALID_NAME', 'workspace name cannot contain path separators; use --branch for branch names with /');
  }
  if (/^[.]+$/.test(name)) {
    throw new WorklerError('INVALID_NAME', 'workspace name cannot be only dots');
  }
}
