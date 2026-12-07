import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, MAIN_WORKSPACE_NAME, PACKAGE_NAME, TARGET_WORKSPACE_SECTION, WORKSPACES_DIR_NAMES } from '../constants';
import { WorklerError } from '../errors';
import { canonicalPath, pathsReferToSameLocation, removeTree } from '../fs-utils';
import { managedWorkspacePaths, pathBelow, readRules } from '../config';
import { describeLocalData, displayPath, LOCAL_DATA_SHOWN, removableLocalData, type LocalDataEntry } from '../git';
import { ancestorReason, foreignMemberReason, groupWorkspaceExtras, inspectMember, memberPath, sourceBrokenReason, workspaceProjects } from '../groups';
import { assessHistory, describeHistory, historyAdvice, historyLabel } from '../history';
import { withProjectLocks } from '../lock';
import { recordedOutputs } from '../setup';
import { canonicalPathOfMaybeMissing, didYouMean, forgetTargetWorkspace, insideWorkspaceHint, listWorkspaces, namesRecordedPath, sameWorkspaceName, targetWorkspaces, validateWorkspaceName } from '../workspaces';
import { forgetOwnObjects } from '../packs';
import { lockRootsOf, requireProject } from './project';

export interface RemoveWorkspaceOptions {
  /** Remove even with local files or unpreserved or unknown history; saves nothing. */
  force?: boolean;
  /** Absolute path the workspace must be at; WORKSPACE_NOT_FOUND when `name` is somewhere else. */
  target?: string;
}

export interface RemoveWorkspaceResult {
  name: string;
  /** The path that was removed. */
  path: string;
  /** True when a workspace made at a `target` path was already gone, and only its record was dropped. */
  missing?: boolean;
}

export function removeWorkspace(
  rootInput: string,
  name: string,
  options: RemoveWorkspaceOptions = {},
): RemoveWorkspaceResult {
  if (typeof name !== 'string') {
    throw new WorklerError('INVALID_NAME', 'workspace name must be a string');
  }
  if (
    !options ||
    typeof options !== 'object' ||
    (options.force !== undefined && typeof options.force !== 'boolean') ||
    (options.target !== undefined && (typeof options.target !== 'string' || !path.isAbsolute(options.target)))
  ) {
    throw new WorklerError(
      'INVALID_OPTIONS',
      'removeWorkspace options must be an object with an optional boolean force and an optional absolute target path',
    );
  }
  // Both checks come before validateWorkspaceName, whose errors are worded for
  // `add`. A name with "/" usually means a nested workspace or group member.
  if (name === MAIN_WORKSPACE_NAME) {
    throw new WorklerError('MAIN_WORKSPACE', 'refusing to remove main workspace');
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new WorklerError(
      'INVALID_NAME',
      'remove takes a workspace name as `workler list` shows it, without / or \\: remove a nested workspace from inside its parent, and a project-group workspace only as a whole',
    );
  }
  validateWorkspaceName(name);

  const info = requireProject(rootInput);

  return withProjectLocks(lockRootsOf(info), `remove ${name}`, () => {
    // Exact names first, across records and clones alike: Linux file systems can hold both Unicode forms of one name
    // as two folders, and another form is only a fallback when nothing has the exact name.
    const records = targetWorkspaces(info.root).filter((candidate) => candidate.state !== 'elsewhere');
    const listed = listWorkspaces(info.root);
    const anyExact = records.some((candidate) => candidate.name === name) || listed.some((candidate) => candidate.name === name);
    const matches = (candidate: { name: string }) => (anyExact ? candidate.name === name : sameWorkspaceName(candidate.name, name));
    const recorded = records.find(matches);
    const atTarget = (found: string) => options.target === undefined || namesRecordedPath(options.target, canonicalPath(found));
    const named = listed.filter(matches);
    const workspace = named.find((candidate) => atTarget(candidate.path)) ?? (options.target === undefined ? named[0] : undefined);
    const recordAsked = recorded !== undefined && recorded.state !== 'clone' && (options.target === undefined ? workspace === undefined : atTarget(recorded.path));
    if (recorded !== undefined && recordAsked) {
      if (recorded.state === 'missing') {
        forgetTargetWorkspace(info.root, recorded.name);
        forgetOwnObjects(info.root, canonicalPathOfMaybeMissing(recorded.path).path);
        return { name, path: recorded.path, missing: true };
      }
      // Never deleted, even with --force: the recorded path holds something Workler did not make.
      throw new WorklerError(
        'NOT_A_WORKSPACE',
        `not the clone Workler made for ${name}: ${recorded.path}\n` +
          'it was replaced, or another repository is there; move or delete that folder yourself, then run remove again ' +
          `(or, if that path should never have been recorded, drop the record: git config --remove-section ${TARGET_WORKSPACE_SECTION}.${recorded.name})`,
        { name, path: recorded.path },
      );
    }
    // By the names readdir returns: on macOS and Windows `Feat` would open the workspace `feat`.
    const folder = options.target === undefined && named.length === 0
      ? WORKSPACES_DIR_NAMES.map((dir) => path.join(info.root, dir)).filter((dir) => listsEntry(dir, name)).map((dir) => path.join(dir, name)).find(isDirectory)
      : undefined;
    if (workspace === undefined && folder !== undefined) {
      throw new WorklerError(
        'WORKSPACE_NOT_FOUND',
        `${folder} is not a Workler clone (a plain folder, or a linked git worktree: \`git worktree remove\` that one), so remove never deletes it; delete it yourself`,
        { name, path: folder },
      );
    }
    if (workspace === undefined) {
      throw new WorklerError(
        'WORKSPACE_NOT_FOUND',
        options.target === undefined || named.length === 0
          ? `workspace not found: ${name}${didYouMean(listed, name)}${insideWorkspaceHint(info.root)}`
          : `workspace ${name} is at ${named[0].path}, not ${options.target}`,
        { name, ...(options.target === undefined ? {} : { target: options.target }) },
      );
    }
    const targeted = recorded !== undefined && pathsReferToSameLocation(recorded.path, workspace.path);
    // Both lists: the workspace's own members, and any repository the group lists now that
    // sits in the workspace, such as one its setup cloned before it was declared.
    const own = info.isGroup ? workspaceProjects(workspace.path, info.projects) : [];
    const projects = [...own, ...info.projects.filter((project) => !own.includes(project))];

    if (options.force !== true) {
      if (info.isGroup) {
        const found = groupLocalData(workspace.path, info.root, projects);
        if (found.length > 0) {
          const lines = found.flatMap((item) => [`  ${item.reason}`, ...('entries' in item ? describeLocalData(item.entries).map((line) => `    ${line}`) : [])]);
          throw new WorklerError(
            'WORKSPACE_DIRTY',
            `workspace has local changes: ${workspace.path}\n` + lines.join('\n') + '\nUse --force to remove anyway.',
            { name, path: workspace.path, reasons: found.map((item) => item.reason) },
          );
        }
      } else {
        const managed = managedWorkspacePaths(info.root, workspace.path, recordedOutputs(workspace.path, 'clone'));
        const entries = removableLocalData(workspace.path, managed, LOCAL_DATA_SHOWN + 1);
        if (entries === undefined || entries.length > 0) {
          throw new WorklerError(
            'WORKSPACE_DIRTY',
            `workspace has local changes: ${workspace.path}\n` +
              describeLocalData(entries).map((line) => `  ${line}`).join('\n') +
              staleCopyHint(info.root, name, entries) +
              '\nUse --force to remove anyway.',
            { name, path: workspace.path, ...(entries === undefined ? {} : { entries }) },
          );
        }
      }
      // A clone made with --target from inside this workspace lives outside it and would lose its source.
      const clones = info.isGroup
        ? projects.filter((project) => inspectMember(workspace.path, project).state === 'clone').map((project) => memberPath(workspace.path, project))
        : [workspace.path];
      const nested = clones.flatMap((clone) => targetWorkspaces(clone).filter((target) => target.state === 'clone'));
      if (nested.length > 0) {
        throw new WorklerError(
          'WORKSPACE_DIRTY',
          `workspace has nested workspaces made with --target: ${workspace.path}\n` +
            nested.map((target) => `  ${displayPath(target.name)}: ${displayPath(target.path)}`).join('\n') +
            '\nRemove them first (workler remove <name> from inside this workspace), or use --force to remove anyway.',
          { name, path: workspace.path, nested: nested.map((target) => target.path) },
        );
      }
      // Preflight ALL group members before deleting anything. Never count a
      // mirror in the source (branch-sync prunes those after removal).
      const repositories = info.isGroup
        ? projects.filter((project) => inspectMember(workspace.path, project).state !== 'missing')
            .map((project) => ({ source: memberPath(info.root, project), clone: memberPath(workspace.path, project), project }))
        : [{ source: info.root, clone: workspace.path, project: undefined }];
      const history = repositories.map((repo) => ({ ...repo, assessment:
        repo.project !== undefined && sourceBrokenReason(info.root, repo.project) !== undefined
          ? { state: 'unknown' as const, reason: 'source repository is missing, broken or linked' }
          : assessHistory(repo.source, repo.clone),
      }));
      const blocked = history.filter((repo) => repo.assessment.state !== 'safe');
      if (blocked.length > 0) {
        const lines = blocked.slice(0, 10).flatMap((repo) => [
          `  ${historyLabel(repo.project ?? name)}: ${describeHistory(repo.assessment)}`,
          ...(repo.assessment.commits ?? []).map((commit) => `    ${commit}`),
          ...historyAdvice(repo.source, repo.clone, repo.assessment).map((line) => `  ${line}`),
        ]);
        if (blocked.length > 10) lines.push('  ... and more members; inspect workler status');
        throw new WorklerError('WORKSPACE_HISTORY',
          `refusing to remove workspace with unpreserved or unknown Git history: ${historyLabel(workspace.path)}\n` +
          lines.join('\n') + '\nUse --force only to destroy this workspace without preserving its files or history.',
          { name, path: workspace.path, history });
      }
    }

    // A targeted clone was checked to be the recorded one; any other workspace sits in a workspaces folder.
    if (!targeted && !WORKSPACES_DIR_NAMES.some((dir) => isInside(path.join(info.root, dir), workspace.path))) {
      throw new Error(`refusing to remove path outside the workspaces folder: ${workspace.path}`);
    }
    const removedPath = canonicalPath(workspace.path);
    // A copy or seed keeps read-only folders (a Go module cache) read-only.
    removeTree(workspace.path);
    const sources = info.isGroup
      ? projects.filter((project) => sourceBrokenReason(info.root, project) === undefined).map((project) => memberPath(info.root, project))
      : [info.root];
    for (const source of sources) {
      forgetOwnObjects(source, removedPath);
    }
    // Only the record of the path just removed; one for another path keeps protecting it.
    if (targeted) {
      forgetTargetWorkspace(info.root, recorded.name);
    }
    return { name, path: workspace.path };
  });
}

// A copy-rule output that stopped matching its source counts as local data: edited here, or the source changed.
function staleCopyHint(root: string, name: string, entries: readonly LocalDataEntry[] | undefined): string {
  let copies: string[];
  try {
    copies = readRules(root).filter((rule) => rule.action === 'copy').map((rule) => rule.targetPath);
  } catch (_) {
    return '';
  }
  const stale = (entries ?? []).some((entry) => {
    const entryPath = entry.path.replace(/\/$/, '');
    return copies.some((copy) => entryPath === copy || entryPath.startsWith(`${copy}/`) || copy.startsWith(`${entryPath}/`));
  });
  return stale
    ? `\n  (copy rule outputs that differ from their source: edited here, or changed in main since; if you have no edits to keep, \`${PACKAGE_NAME} apply ${name} --force\` refreshes them)`
    : '';
}

function listsEntry(dir: string, name: string): boolean {
  try {
    return fs.readdirSync(dir).includes(name);
  } catch (_) {
    return false;
  }
}

function isDirectory(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isDirectory();
  } catch (_) {
    return false;
  }
}

function isInside(root: string, child: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(child));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

interface GroupLocalData {
  reason: string;
  // Set for a member clone with local data; the value is undefined when Git failed.
  entries?: LocalDataEntry[] | undefined;
}

// Everything deletion would destroy: member local data beyond rule outputs, members that are not
// clones, and entries no project or group rule accounts for, including an edited .workler copy.
function groupLocalData(workspacePath: string, groupRoot: string, projects: string[]): GroupLocalData[] {
  const reasons: GroupLocalData[] = [];
  // Already reported by the member loop; the extras walk would repeat them.
  const covered = new Set<string>();
  // May include guard paths inside a member.
  const groupManaged = managedWorkspacePaths(groupRoot, workspacePath, recordedOutputs(workspacePath, 'folder'));
  for (const project of projects) {
    const member = memberPath(workspacePath, project);
    const check = inspectMember(workspacePath, project);
    if (check.state === 'missing') {
      continue;
    }
    covered.add(check.ancestor ?? project);
    if (check.state === 'link') {
      reasons.push({ reason: `${project}: ${ancestorReason(check) ?? 'a symbolic link, not a clone'}` });
      continue;
    }
    if (check.state === 'foreign') {
      reasons.push({ reason: `${project}: ${foreignMemberReason(project)}` });
      continue;
    }
    if (check.state !== 'clone') {
      reasons.push({ reason: `${project}: ${ancestorReason(check) ?? 'not a Git clone (unknown contents)'}` });
      continue;
    }
    const entries = removableLocalData(member, memberManagedPaths(groupRoot, project, member, groupManaged), LOCAL_DATA_SHOWN + 1);
    if (entries === undefined || entries.length > 0) {
      reasons.push({ reason: `${project}: uncommitted changes or untracked files`, entries });
    }
  }
  for (const extra of groupWorkspaceExtras(workspacePath, groupRoot, projects, groupManaged)) {
    if (covered.has(extra)) {
      continue;
    }
    reasons.push({ reason: extra === CONFIG_FILE ? configCopyReason(workspacePath) : `${displayPath(extra)}: not part of a declared project` });
  }
  return reasons;
}

/**
 * Paths in a member clone that are not local data: its source's rule outputs, its recorded setup outputs
 * and `groupManaged` paths inside it (made relative). A broken or linked source exempts nothing.
 */
export function memberManagedPaths(groupRoot: string, project: string, member: string, groupManaged: readonly string[] = []): string[] {
  const own =
    sourceBrokenReason(groupRoot, project) === undefined
      ? managedWorkspacePaths(memberPath(groupRoot, project), member, recordedOutputs(member, 'clone'))
      : [];
  const fromGroup = groupManaged.flatMap((managed) => {
    const below = pathBelow(managed, project);
    return below === undefined ? [] : [below];
  });
  return [...new Set([...own, ...fromGroup])];
}

// groupWorkspaceExtras already decided the .workler is local data.
function configCopyReason(workspacePath: string): string {
  try {
    const stat = fs.lstatSync(path.join(workspacePath, CONFIG_FILE));
    if (stat.isSymbolicLink()) {
      return `${CONFIG_FILE}: a symbolic link, not the generated copy of the group's ${CONFIG_FILE}`;
    }
    if (!stat.isFile()) {
      return `${CONFIG_FILE}: not a regular file, so not the generated copy of the group's ${CONFIG_FILE}`;
    }
  } catch (_) {
    // Unreadable: the generic wording below still holds.
  }
  return `${CONFIG_FILE}: differs from the group's ${CONFIG_FILE} and from the copy add made (edited here)`;
}
