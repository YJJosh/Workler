import fs from 'node:fs';
import path from 'node:path';
import { MAIN_WORKSPACE_NAME } from './constants';
import { canonicalPath } from './fs-utils';
import { displayPath, git, gitMaybe, isIncompleteAdd, NO_FSMONITOR } from './git';
import { groupProjects, isGroupWorkspaceDirectory, memberBrokenReason, memberPath, sourceBrokenReason, workspaceProjects } from './groups';
import { fetchWithSharedPacks } from './packs';
import { existingWorkspacesDirs, isAtOrBelow, listWorkspaces, targetWorkspaces } from './workspaces';
import type { Workspace } from './types';

export interface SyncTarget extends Workspace {
  /** Why the directory is not a usable git repository, for display. */
  broken?: string;
  /** Under a group root: the declared project; `name` is the workspace or "main". */
  project?: string;
  /** Under a group root: the group workspace folder, or the group root for "main". */
  folder?: string;
}

/** `broken` of a clone whose `add` was interrupted: plain `remove` deletes it. */
export const INCOMPLETE_ADD = 'incomplete: its add was interrupted; remove it and add it again';
/** `broken` of a workspace made at a `target` whose folder is gone: `remove` only forgets it. */
export const TARGET_MISSING = 'missing (moved or deleted)';
/** `broken` of a workspace made at a `target` where something else now sits: never deleted. */
export const TARGET_FOREIGN = 'not the recorded clone (replaced or unrelated)';

export function targetLabel(target: SyncTarget): string {
  return target.project === undefined ? target.name : `${target.name}/${target.project}`;
}

/** targetLabel for the terminal: a folder name with control characters is quoted, never printed raw. */
export function targetDisplay(target: SyncTarget): string {
  return displayPath(targetLabel(target));
}

// Unlike listWorkspaces(), flags directories that are not clones, so a broken
// workspace does not vanish from `status`.
export function listSyncTargets(root: string): SyncTarget[] {
  const projects = groupProjects(root);
  const targets = projects.length > 0 ? listGroupSyncTargets(root, projects) : listRepositorySyncTargets(root);

  // A directory can have .git and still be unreadable (e.g. corrupted).
  for (const target of targets) {
    if (!target.broken && gitMaybe(target.path, ['rev-parse', '--git-dir']) === undefined) {
      target.broken = 'git cannot read this repository';
    } else if (!target.broken && target.name !== MAIN_WORKSPACE_NAME && isIncompleteAdd(target.path)) {
      target.broken = INCOMPLETE_ADD;
    }
  }
  return targets;
}

function listRepositorySyncTargets(root: string): SyncTarget[] {
  const targets: SyncTarget[] = listWorkspaces(root).map((workspace) => ({ ...workspace }));
  const known = new Set(targets.map((target) => target.path));
  const recorded = targetWorkspaces(root).filter((target) => target.state !== 'elsewhere');
  const holdsRecordedTarget = (dir: string) => recorded.some((target) => isAtOrBelow(target.path, canonicalPath(dir)));

  for (const workspacesPath of existingWorkspacesDirs(root)) {
    for (const entry of fs.readdirSync(workspacesPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const workspacePath = path.join(workspacesPath, entry.name);
      if (!known.has(workspacePath)) {
        try {
          // A linked `git worktree` has a .git file; it is not a Workler clone.
          if (!fs.lstatSync(path.join(workspacePath, '.git')).isDirectory()) {
            continue;
          }
        } catch (_) {
          if (!holdsRecordedTarget(workspacePath) && !isFolderOfClones(workspacePath)) {
            targets.push({ name: entry.name, path: workspacePath, broken: 'missing .git (not a clone)' });
          }
        }
      }
    }
  }

  // Listed while broken, so branch-sync keeps their mirrors and `remove` can forget them.
  for (const target of recorded) {
    if (target.state !== 'clone') {
      targets.push({
        name: target.name,
        path: target.path,
        broken: target.state === 'missing' ? TARGET_MISSING : TARGET_FOREIGN,
      });
    }
  }

  const [main, ...rest] = targets;
  rest.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  return main ? [main, ...rest] : rest;
}

// A folder of folders holds `target` clones (<folder>/<repo>), or held them; a failed `add` leaves
// an empty folder or a partial clone. An empty one is still reported.
function isFolderOfClones(dir: string): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return false;
  }
  return entries.length > 0 && entries.every((entry) => entry.isDirectory());
}

// The sources as "main", then every member of every group workspace. Missing
// members and stray directories are flagged, not hidden.
function listGroupSyncTargets(root: string, projects: string[]): SyncTarget[] {
  const targets: SyncTarget[] = [];
  for (const project of projects) {
    const source = memberPath(root, project);
    targets.push({
      name: MAIN_WORKSPACE_NAME,
      path: source,
      project,
      folder: root,
      broken: sourceBrokenReason(root, project),
    });
  }

  const workspaces: Array<{ name: string; path: string }> = [];
  for (const workspacesPath of existingWorkspacesDirs(root)) {
    for (const entry of fs.readdirSync(workspacesPath, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        workspaces.push({ name: entry.name, path: path.join(workspacesPath, entry.name) });
      }
    }
  }
  workspaces.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  for (const workspace of workspaces) {
    const workspacePath = workspace.path;
    const members = workspaceProjects(workspacePath, projects);
    if (!isGroupWorkspaceDirectory(workspacePath, members)) {
      targets.push({ name: workspace.name, path: workspacePath, folder: workspacePath, broken: 'not a group workspace (no declared project is cloned here)' });
      continue;
    }
    for (const project of members) {
      const member = memberPath(workspacePath, project);
      targets.push({
        name: workspace.name,
        path: member,
        project,
        folder: workspacePath,
        broken: memberBrokenReason(workspacePath, project),
      });
    }
  }
  return targets;
}

export interface BranchInfo {
  detached: boolean;
  /** Branch name, or the short commit SHA when detached. */
  branch: string;
  /** A branch with no commits yet. */
  unborn?: boolean;
}

// symbolic-ref, not `rev-parse --abbrev-ref`, which answers `heads/main` when a tag is also named `main`.
export function branchInfo(repo: string): BranchInfo {
  const ref = gitMaybe(repo, ['symbolic-ref', '--quiet', 'HEAD']);
  if (ref?.startsWith('refs/heads/')) {
    const unborn = gitMaybe(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']) === undefined;
    return { detached: false, branch: ref.slice('refs/heads/'.length), ...(unborn ? { unborn } : {}) };
  }
  return { detached: true, branch: gitMaybe(repo, ['rev-parse', '--short', 'HEAD']) || '?' };
}

/** The remote `branch` tracks (`.` for a local branch), or undefined when it tracks nothing. */
export function upstreamRemote(repo: string, branch: string): string | undefined {
  return gitMaybe(repo, ['config', '--get', `branch.${branch}.remote`]) || undefined;
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

/** Undefined when there is no upstream, or HEAD is detached or unborn. */
export function aheadBehindUpstream(repo: string): AheadBehind | undefined {
  const counts = gitMaybe(repo, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
  if (counts === undefined) {
    return undefined;
  }
  const [ahead, behind] = counts.split(/\s+/).map(Number);
  return { ahead, behind };
}

export function describeAheadBehind(counts: AheadBehind): string {
  if (counts.ahead === 0 && counts.behind === 0) {
    return 'up to date';
  }
  const parts: string[] = [];
  if (counts.ahead > 0) {
    parts.push(`ahead ${counts.ahead}`);
  }
  if (counts.behind > 0) {
    parts.push(`behind ${counts.behind}`);
  }
  return parts.join(', ');
}

/**
 * Tracked files only: copy rules create untracked files and a fast-forward never overwrites those. Undefined when Git
 * fails. `forMerge`: a submodule checked out at another commit than its recorded one (as a fast-forward that moved the
 * pointer leaves it) does not count, since a merge never touches the submodule's files; a staged pointer still does.
 */
export function trackedChanges(repo: string, forMerge = false): boolean | undefined {
  const status = gitMaybe(repo, [...NO_FSMONITOR, 'status', '--porcelain', '--untracked-files=no', ...(forMerge ? ['--ignore-submodules=all'] : [])]);
  if (status === undefined || status !== '' || !forMerge) {
    return status === undefined ? undefined : status !== '';
  }
  const staged = gitMaybe(repo, [...NO_FSMONITOR, 'diff', '--cached', '--name-only', '--ignore-submodules=none']);
  return staged === undefined ? undefined : staged !== '';
}

export interface FetchResult {
  line: string;
  /** True only when a fetch was attempted and failed; no origin is not a failure. */
  failed: boolean;
}

/**
 * Never throws, so one bad remote does not stop the loop over the others. `config`: `-c` settings for this fetch,
 * such as when Git's automatic maintenance afterwards may run.
 */
export function fetchOrigin(repo: string, config: Record<string, string> = {}): FetchResult {
  const remotes = gitMaybe(repo, ['remote']);
  if (remotes === undefined) {
    return { line: 'failed: git could not list remotes', failed: true };
  }
  if (!remotes.split('\n').includes('origin')) {
    return { line: 'skipped (no origin remote)', failed: false };
  }
  try {
    // Let fetch report an origin with a missing or bad URL; `remote get-url`
    // would make that look like no origin.
    git(repo, ['fetch', '--prune', 'origin'], config);
    return { line: 'fetched origin', failed: false };
  } catch (error) {
    return { line: `failed: ${(error as Error).message}`, failed: true };
  }
}

// Git's automatic maintenance after a fetch otherwise detaches and keeps repacking in the background.
const FOREGROUND_MAINTENANCE = { 'maintenance.autoDetach': 'false', 'gc.autoDetach': 'false' };
const NO_MAINTENANCE = { 'maintenance.auto': 'false', 'gc.auto': '0' };

/**
 * fetchOrigin with Git packs shared: main's own maintenance finishes before its fetch returns, so its packs hold still
 * while workspaces link them; a workspace shares its source's packs around its own fetch. Call it for main first.
 */
export function fetchSharingPacks(root: string, target: SyncTarget): FetchResult {
  if (target.name === MAIN_WORKSPACE_NAME) {
    return fetchOrigin(target.path, FOREGROUND_MAINTENANCE);
  }
  if (target.project !== undefined && sourceBrokenReason(root, target.project) !== undefined) {
    return fetchOrigin(target.path);
  }
  const source = target.project === undefined ? root : memberPath(root, target.project);
  const { fetched, line } = fetchWithSharedPacks(source, target.path, (quiet) => fetchOrigin(target.path, quiet ? NO_MAINTENANCE : {}));
  if (line === undefined) {
    return fetched;
  }
  // Git's error can span lines, so the note goes first then.
  return { ...fetched, line: fetched.failed ? `${line}; ${fetched.line}` : `${fetched.line}; ${line}` };
}

export function nameWidth(targets: SyncTarget[]): number {
  return Math.max(4, ...targets.map((target) => targetDisplay(target).length));
}
