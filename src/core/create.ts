import fs from 'node:fs';
import path from 'node:path';
import { readConfig, readRules, readSetupCommands } from '../config';
import { CONFIG_FILE, INCOMPLETE_ADD_KEY, PACKAGE_NAME, ROOT_REMOTE, WORKSPACES_DIR_NAMES } from '../constants';
import { WorklerError } from '../errors';
import { addLineIfMissing, assertInside, canonicalPath } from '../fs-utils';
import { findGitTopLevel, git, gitConfigUnset, isGitTopLevel, isIncompleteAdd, gitInfoExcludePath, gitMaybe, hasIndependentGitDirectory, isGitWorkTreeClean, isShallow, lackedObjects, localBranchExists, missingObjects, promisorRemote, withoutDownloads } from '../git';
import { CONFIG_COPY_HASH_KEY, configCopyHash, forProject, memberPath, sourceBrokenReason } from '../groups';
import { withProjectLocks } from '../lock';
import { validateBranchName, validateNewWorkspaceName, validateStartRef, validateWorkspaceRefName } from '../names';
import { dropCopiedKeeps, forgetOwnObjects, markClonePacks, OWN_OBJECTS_KEY, recordOwnObjects } from '../packs';
import { applyRules } from '../rules';
import type { ApplyRulesOutcome, RuleApplyResult } from '../rules';
import type { SetupOutcome } from '../setup';
import type { SetupCommand } from '../types';
import {
  canonicalPathOfMaybeMissing,
  entryExists,
  forgetTargetWorkspace,
  isAtOrBelow,
  isWorkspacesDirName,
  groupWorkspaceParent,
  listWorkspaces,
  recordTargetWorkspace,
  setGroupWorkspaceCopiesLinks,
  setWorkspaceCopiesLinks,
  targetWorkspaces,
  workspacesDirName,
} from '../workspaces';
import { lockRootsWithSourcesOf, requireProject } from './project';
import type { ProjectInfo } from './project';
import { runWorkspaceSetup, validateWorkspaceSetupOptions } from './setup';
import type { WorkspaceSetupOptions } from './setup';

export interface CreateWorkspaceOptions extends WorkspaceSetupOptions {
  name: string;
  /** Start of a new branch named `branch` or the workspace name: branch, tag or commit; origin/* also sets upstream. Not with `checkout`. */
  base?: string;
  /** Without `base`, an existing branch is reused or a new one starts at HEAD; with `base` it must be new. Not with `checkout`. */
  branch?: string;
  /** Existing ref to check out; tags and commits are detached. Not with `base` or `branch`. */
  checkout?: string;
  /**
   * Absolute path for the clone instead of `<workspaces folder>/<name>`. Nothing may exist there; its parent may,
   * holding sibling clones that stay untouched. Inside a Git work tree it must be below that repository's
   * `.workspaces/` or `.worktrees/`. Recorded in the source, so `listWorkspaces`, `removeWorkspace` and
   * branch-sync find it by `name`. A Git repository only: INVALID_OPTIONS for a project group.
   */
  target?: string;
  /** Replace conflicting rule destinations, like `add --force`. */
  force?: boolean;
  /** Copy what `link` rules would symlink; remembered for later `apply` runs. */
  copyLinks?: boolean;
  /**
   * Hardlink Git objects with the source (default true). False clones with `git clone --no-hardlinks` and records in
   * the source that `fetch` and `sync` never share its packs with this workspace, so nothing written in the
   * workspace's `.git/objects` reaches the source's.
   */
  hardlinks?: boolean;
  /** Run the .workler `setup` commands at the end (default true). A failure throws SETUP_COMMAND_FAILED and keeps the workspace. */
  setup?: boolean;
  /** Human-readable progress lines. */
  onProgress?: (message: string) => void;
  /** Called as each rule resolves. */
  onRuleResult?: (result: RuleApplyResult) => void;
}

/** Planned against the main project, so refs mean what the user sees there; run in the clone, where its branches are origin/*. */
export type CheckoutPlan =
  // startPoint: a sha resolved in the main project; absent means HEAD.
  // startPointLabel: the name the user typed.
  | { kind: 'create-branch'; branch: string; startPoint?: string; startPointLabel?: string; upstream?: string }
  // Upstream is copied only when the root's origin has the same branch.
  | { kind: 'checkout-branch'; branch: string; sha: string; upstream?: string; upstreamSha?: string }
  | { kind: 'detach'; sha: string; ref: string };

export interface MemberPlan {
  /** The declared project path (`projects/api`). */
  project: string;
  /** The source repository, <group>/<project>. */
  root: string;
  /** <group>/.workspaces/<name>/<project>. */
  target: string;
  checkout: CheckoutPlan;
  setup: SetupCommand[];
}

export interface WorkspacePlan {
  root: string;
  name: string;
  /** <root>/.workspaces/<name> (or .worktrees/<name>), or the `target` option, canonical. */
  target: string;
  /** True when made at the `target` option's path. */
  targeted?: boolean;
  /** Absent for a project group; see `projects`. */
  checkout?: CheckoutPlan;
  /** Project group only: one plan per declared project, in file order. */
  projects?: MemberPlan[];
  /** For a group: the group's own commands, which run after every member's. */
  setup: SetupCommand[];
  warnings: string[];
}

export interface MemberCreateResult {
  project: string;
  /** The source repository the member was cloned from. */
  root: string;
  path: string;
  branch?: string;
  head?: string;
  detached: boolean;
  rules: ApplyRulesOutcome;
  /** Undefined when `setup: false`. */
  setup?: SetupOutcome;
}

export interface CreateWorkspaceResult {
  name: string;
  path: string;
  root: string;
  /** Undefined when detached; for a group, set only when all members agree. */
  branch?: string;
  /** Full HEAD sha; absent for a group workspace. */
  head?: string;
  /** For a group: every member is detached. */
  detached: boolean;
  copyLinks: boolean;
  /** For a group: the group's own rules; members' rules are in `projects`. */
  rules: ApplyRulesOutcome;
  /** Project group only: one result per declared project, in file order. */
  projects?: MemberCreateResult[];
  /** For a group: the group's own commands. Undefined when `setup: false`. */
  setup?: SetupOutcome;
}

/** `details.workspace` on SETUP_COMMAND_FAILED: the created workspace without setup outcomes, for a retry with `setupWorkspace`. */
export type CreatedWorkspace = Omit<CreateWorkspaceResult, 'setup' | 'projects'> & {
  projects?: Omit<MemberCreateResult, 'setup'>[];
};

function createdWorkspace(result: CreateWorkspaceResult): CreatedWorkspace {
  const { setup: _setup, projects, ...rest } = result;
  if (projects === undefined) {
    return rest;
  }
  return { ...rest, projects: projects.map(({ setup: _memberSetup, ...member }) => member) };
}

function validateOptions(options: CreateWorkspaceOptions): void {
  if (!options || typeof options !== 'object') {
    throw new WorklerError('INVALID_OPTIONS', 'createWorkspace options must be an object');
  }
  if (typeof options.name !== 'string') {
    throw new WorklerError('INVALID_OPTIONS', 'workspace name must be a string');
  }
  for (const key of ['base', 'branch', 'checkout', 'target'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'string') {
      throw new WorklerError('INVALID_OPTIONS', `${key} must be a string when provided`);
    }
  }
  for (const key of ['force', 'copyLinks', 'hardlinks', 'setup'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') {
      throw new WorklerError('INVALID_OPTIONS', `${key} must be a boolean when provided`);
    }
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== 'function') {
    throw new WorklerError('INVALID_OPTIONS', 'onProgress must be a function when provided');
  }
  if (options.onRuleResult !== undefined && typeof options.onRuleResult !== 'function') {
    throw new WorklerError('INVALID_OPTIONS', 'onRuleResult must be a function when provided');
  }
  validateWorkspaceSetupOptions(options);
  if (options.target !== undefined && (!path.isAbsolute(options.target) || options.target.includes('\0'))) {
    throw new WorklerError('INVALID_OPTIONS', `target must be an absolute path: ${options.target}`, { target: options.target });
  }

  if (options.branch && options.checkout) {
    throw new WorklerError('INVALID_OPTIONS', '--branch and --checkout cannot be used together');
  }
  if (options.base && options.checkout) {
    throw new WorklerError(
      'INVALID_OPTIONS',
      '[base] and --checkout cannot be used together (--checkout <ref> already names what to check out)',
    );
  }

  // Names and refs are validated before the clone exists, so a name git
  // rejects never leaves a clone on disk.
  validateNewWorkspaceName(options.name);
  // Before the branch check, whose message would suggest --branch for a name that cannot work either way.
  validateWorkspaceRefName(options.name);
  if (options.branch !== undefined) {
    validateBranchName(options.branch, '--branch');
  }
  if (options.base !== undefined) {
    validateStartRef(options.base, 'base');
  }
  if (options.checkout !== undefined) {
    validateStartRef(options.checkout, '--checkout');
  }
  if (!options.branch && !options.checkout) {
    validateBranchName(options.name, 'workspace name (used as the branch name)');
  }
}

// Checked for group members too, so a group never accepts a repository that
// `add` would refuse directly.
export function assertRepositoryDeclaresNoProjects(root: string): void {
  if (!fs.existsSync(path.join(root, CONFIG_FILE))) {
    return;
  }
  if (readConfig(root).projects.length > 0) {
    throw new WorklerError(
      'CONFIG_INVALID',
      `${CONFIG_FILE} in a Git repository cannot declare "project" entries: ${root}\n` +
        'a project group is a plain folder (not a Git repository) that lists the repositories below it',
      { root },
    );
  }
}

function requireCloneableProject(rootInput: string): ProjectInfo {
  const info = requireProject(rootInput);
  if (info.gitRepo) {
    assertRepositoryDeclaresNoProjects(info.root);
    return info;
  }
  if (info.isGroup) {
    return info;
  }
  if (info.configError) {
    // Throws the original CONFIG_INVALID; inspectProject only kept the message.
    readConfig(info.root);
  }
  throw new WorklerError(
    'NOT_A_GIT_REPO',
    `${PACKAGE_NAME} add needs a git repository, or a project group (a ${CONFIG_FILE} with "project <path>" entries)`,
    { root: info.root },
  );
}

/** Plans without touching disk, for dry runs; createWorkspace re-plans under the lock. */
export function planWorkspaceCreation(rootInput: string, options: CreateWorkspaceOptions): WorkspacePlan {
  validateOptions(options);
  const info = requireCloneableProject(rootInput);
  assertTargetAllowed(info, options);
  return info.isGroup ? planGroupLocked(info.root, info.projects, options) : planLocked(info.root, options);
}

function assertTargetAllowed(info: ProjectInfo, options: CreateWorkspaceOptions): void {
  if (options.target !== undefined && info.isGroup) {
    throw new WorklerError(
      'INVALID_OPTIONS',
      'target is not supported for a project group; its workspaces are folders in its own workspaces folder',
      { root: info.root, target: options.target },
    );
  }
}

function workspaceTarget(root: string, name: string): string {
  assertNameFree(root, name);
  for (const dir of WORKSPACES_DIR_NAMES) {
    const existing = path.join(root, dir, name);
    if (entryExists(existing)) {
      throw new WorklerError('WORKSPACE_EXISTS', `workspace already exists: ${existing}`, { name, path: existing });
    }
  }
  const workspacesDir = path.join(root, workspacesDirName(root));
  const target = path.join(workspacesDir, name);
  assertInside(workspacesDir, target, `workspace path escaped ${path.basename(workspacesDir)}`);
  return target;
}

// One name per source: branch-sync mirrors a workspace under refs/workler/<name>/. A recorded
// target whose folder is gone frees its name; `add` drops that record. Compared ignoring case and Unicode
// form, since macOS and Windows file systems (folders and loose refs alike) treat such names as one.
function assertNameFree(root: string, name: string): void {
  const fold = (value: string) => value.normalize('NFC').toLowerCase();
  const taken =
    listWorkspaces(root).find((workspace) => fold(workspace.name) === fold(name)) ??
    targetWorkspaces(root).find((workspace) => fold(workspace.name) === fold(name) && workspace.state !== 'missing');
  if (taken !== undefined) {
    const differs = taken.name === name ? '' : `; ${taken.name} differs only in case or Unicode form, which macOS and Windows treat as the same name`;
    const interrupted = entryExists(path.join(taken.path, '.git')) && isIncompleteAdd(taken.path)
      ? `\nan earlier add of ${taken.name} was interrupted; \`${PACKAGE_NAME} remove ${taken.name}\` deletes it`
      : '';
    throw new WorklerError('WORKSPACE_EXISTS', `workspace already exists: ${taken.name} (${taken.path})${differs}${interrupted}`, { name, path: taken.path });
  }
}

interface ResolvedTarget {
  path: string;
  /** The repository whose work tree holds the target, if any. */
  enclosing?: string;
  /** That repository's workspaces folder name the target sits in. */
  workspacesDir?: string;
}

// The nearest existing ancestor is resolved through links, so the recorded path is where the clone really is.
function resolveTarget(root: string, name: string, target: string): ResolvedTarget {
  assertNameFree(root, name);
  const { path: resolved, anchor, missing: rest } = canonicalPathOfMaybeMissing(target);
  if (rest.length === 0) {
    throw new WorklerError('WORKSPACE_EXISTS', `target already exists: ${target}`, { name, path: target });
  }
  // Git trims such a path when it reports a top level, and Windows cannot create it.
  if (rest.some((part) => /[. ]$/.test(part))) {
    throw new WorklerError('INVALID_OPTIONS', `target folder names cannot end with a dot or a space: ${target}`, { target });
  }
  let anchorIsDirectory = false;
  try {
    anchorIsDirectory = fs.statSync(anchor).isDirectory();
  } catch (_) {
    // A broken link on the way is not a folder to create the target in.
  }
  if (!anchorIsDirectory) {
    throw new WorklerError('INVALID_OPTIONS', `target is below something that is not a folder: ${anchor}`, { target, path: anchor });
  }
  const refuse = (why: string) => new WorklerError('INVALID_OPTIONS', `target ${why}: ${resolved}`, { target, path: resolved });
  if (
    resolved.split(path.sep).some((part) => part.toLowerCase() === '.git') ||
    gitMaybe(canonicalPath(anchor), ['rev-parse', '--is-inside-git-dir']) === 'true'
  ) {
    throw refuse('is inside a Git directory');
  }
  // A project group would adopt a clone in its workspaces folder as a member of its own workspace.
  for (let dir = resolved; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (isWorkspacesDirName(path.basename(dir)) && isPlainWorklerRoot(path.dirname(dir))) {
      throw refuse(`is inside the workspaces folder of the project group or .workler folder ${path.dirname(dir)}`);
    }
  }
  const top = findGitTopLevel(canonicalPath(anchor));
  if (top === undefined) {
    return { path: resolved };
  }
  // A clone elsewhere in a work tree would be untracked data there, at risk from `git clean`.
  const enclosing = canonicalPath(top);
  const parts = path.relative(enclosing, resolved).split(path.sep);
  // A folder directly in the workspaces folder is where default workspaces go. The folder must be the
  // one the repository uses: making the other one would move its lock to a new file mid-operation.
  const used = workspacesDirName(enclosing);
  if (parts.length < 3 || parts[0] !== used) {
    throw refuse(
      `is inside the Git work tree ${enclosing}; use a path at least two folders below its ${used}/ folder ` +
        `(${used}/<folder>/<clone>), or outside any repository`,
    );
  }
  return { path: resolved, enclosing, workspacesDir: parts[0] };
}

// A plain folder with a .workler lists every repository in its workspaces folder as its own.
function isPlainWorklerRoot(dir: string): boolean {
  return fs.existsSync(path.join(dir, CONFIG_FILE)) && !isGitTopLevel(dir);
}

function warnIfLinkedSource(root: string, warnings: string[], label: string): void {
  if (!hasIndependentGitDirectory(root)) {
    warnings.push(`${label} uses a linked Git directory; the offline removal history proof does not support this layout, so normal removal will refuse. Use an independent source checkout.`);
  }
}

function planLocked(root: string, options: CreateWorkspaceOptions): WorkspacePlan {
  return planSingle(root, options).plan;
}

function planSingle(root: string, options: CreateWorkspaceOptions): { plan: WorkspacePlan; placed?: ResolvedTarget } {
  return withoutDownloads(() => planSingleOffline(root, options));
}

function planSingleOffline(root: string, options: CreateWorkspaceOptions): { plan: WorkspacePlan; placed?: ResolvedTarget } {
  const placed = options.target === undefined ? undefined : resolveTarget(root, options.name, options.target);
  const target = placed === undefined ? workspaceTarget(root, options.name) : placed.path;

  // A bad rule or ref fails here, before a clone could be left behind.
  applyRules(root, target, { force: options.force === true, copyLinks: options.copyLinks === true, dryRun: true });

  const checkout = planCheckout(root, options);

  const warnings: string[] = [];
  warnIfLinkedSource(root, warnings, 'source');
  if (!isGitWorkTreeClean(root)) {
    warnings.push('main project has uncommitted changes; the clone will only contain committed tracked files');
  }

  const plan: WorkspacePlan = {
    root,
    name: options.name,
    target,
    ...(placed === undefined ? {} : { targeted: true }),
    checkout,
    setup: readSetupCommands(root),
    warnings,
  };
  return { plan, placed };
}

// All-or-nothing: a problem in any member fails before anything is cloned.
function planGroupLocked(root: string, projects: string[], options: CreateWorkspaceOptions): WorkspacePlan {
  return withoutDownloads(() => planGroupOffline(root, projects, options));
}

function planGroupOffline(root: string, projects: string[], options: CreateWorkspaceOptions): WorkspacePlan {
  const target = workspaceTarget(root, options.name);

  applyRules(root, target, { force: options.force === true, copyLinks: options.copyLinks === true, dryRun: true });

  const warnings: string[] = [];
  const members: MemberPlan[] = [];
  for (const project of projects) {
    const memberRoot = memberPath(root, project);
    const memberTarget = memberPath(target, project);
    forProject(project, () => {
      // A symlink on the way would make the group clone from, and sync into,
      // a repository elsewhere.
      const unusable = sourceBrokenReason(root, project);
      if (unusable !== undefined) {
        throw new WorklerError(
          'NOT_A_GIT_REPO',
          `declared project is ${unusable}: ${memberRoot}\n` +
            `put the repository there as a real folder, or fix the "project ${project}" line in ${CONFIG_FILE}`,
          { root: memberRoot, project },
        );
      }
      assertRepositoryDeclaresNoProjects(memberRoot);
      applyRules(memberRoot, memberTarget, { force: options.force === true, copyLinks: options.copyLinks === true, dryRun: true });
      const checkout = planCheckout(memberRoot, options);
      warnIfLinkedSource(memberRoot, warnings, project);
      if (!isGitWorkTreeClean(memberRoot)) {
        warnings.push(`${project} has uncommitted changes; its clone will only contain committed tracked files`);
      }
      members.push({ project, root: memberRoot, target: memberTarget, checkout, setup: readSetupCommands(memberRoot) });
    });
  }

  return { root, name: options.name, target, projects: members, setup: readSetupCommands(root), warnings };
}

export function createWorkspace(rootInput: string, options: CreateWorkspaceOptions): CreateWorkspaceResult {
  validateOptions(options);
  const info = requireCloneableProject(rootInput);
  const root = info.root;
  const progress = options.onProgress ?? (() => {});

  assertTargetAllowed(info, options);
  const result = withProjectLocks(lockRootsWithSourcesOf(info), `add ${options.name}`, () =>
    info.isGroup ? createGroupLocked(root, info.projects, options, progress) : createSingleLocked(root, options, progress),
  );

  // Setup can run for minutes, so it runs after the locks are released.
  if (options.setup !== false) {
    let outcome;
    try {
      outcome = runWorkspaceSetup(info, { name: result.name, path: result.path }, options);
    } catch (error) {
      if (error instanceof WorklerError && error.code === 'SETUP_COMMAND_FAILED') {
        throw new WorklerError(error.code, error.message, { ...error.details, workspace: createdWorkspace(result) });
      }
      throw error;
    }
    result.setup = outcome.setup;
    for (const member of outcome.projects ?? []) {
      const created = result.projects?.find((candidate) => candidate.project === member.project);
      if (created) {
        created.setup = member.setup;
      }
    }
  }
  return result;
}

function createSingleLocked(
  root: string,
  options: CreateWorkspaceOptions,
  progress: (message: string) => void,
): CreateWorkspaceResult {
  const { plan, placed } = planSingle(root, options);
  for (const warning of plan.warnings) {
    progress(`warning: ${warning}`);
  }

  if (placed?.enclosing !== undefined) {
    addLineIfMissing(gitInfoExcludePath(placed.enclosing), `${placed.workspacesDir}/`);
  } else if (placed === undefined) {
    // A workspace hosting nested workspaces never ran `init`.
    addLineIfMissing(gitInfoExcludePath(root), `${workspacesDirName(root)}/`);
  }
  // A record whose folder is gone, with this name or a path overlapping the new one, would hide the new
  // workspace or turn foreign once the new clone fills its path.
  const newPath = canonicalPathOfMaybeMissing(plan.target).path;
  for (const record of targetWorkspaces(root)) {
    if (
      record.state === 'missing' &&
      (record.name === options.name || isAtOrBelow(record.path, newPath) || isAtOrBelow(newPath, record.path))
    ) {
      forgetTargetWorkspace(root, record.name);
      forgetOwnObjects(root, canonicalPathOfMaybeMissing(record.path).path);
    }
  }

  fs.mkdirSync(path.dirname(plan.target), { recursive: true });
  const hardlinks = options.hardlinks !== false;
  setOwnObjects(root, newPath, hardlinks);
  // Recorded first, and the clone marked by `git clone -c` from its first config write, so whatever
  // a failed clone leaves is still this workspace for `remove`.
  const marks: string[] = [];
  if (placed !== undefined) {
    recordTargetWorkspace(root, options.name, plan.target);
    for (const [key, value] of [['workler.root', canonicalPath(root)], ['workler.name', options.name], ['workler.path', plan.target]]) {
      marks.push('-c', `${key}=${value}`);
    }
  }

  progress(`cloning ${root}`);
  progress(`     to ${plan.target}`);
  try {
    cloneFromPath(root, plan.target, hardlinks, marks);
  } catch (error) {
    const left = fs.existsSync(plan.target);
    if (placed !== undefined && !left) {
      forgetTargetWorkspace(root, options.name);
    }
    if (!left) {
      forgetOwnObjects(root, newPath);
    }
    const partial = left
      ? `\nthe partial clone was left in place; \`${PACKAGE_NAME} remove ${options.name}\` deletes it`
      : '';
    throw new WorklerError(
      'SETUP_FAILED',
      `clone failed for ${plan.target}: ${(error as Error).message}${partial}`,
      { name: options.name, path: plan.target, cause: (error as Error).message },
    );
  }

  let rules: ApplyRulesOutcome;
  try {
    executeCheckout(root, plan.target, plan.checkout as CheckoutPlan, progress);
    configureWorkspace(root, plan.target, options.name);
    gitConfigUnset(plan.target, INCOMPLETE_ADD_KEY);
    if (options.copyLinks === true) {
      setWorkspaceCopiesLinks(plan.target, true);
    }
    rules = applyRules(root, plan.target, {
      force: options.force === true,
      copyLinks: options.copyLinks === true,
      dryRun: false,
      onResult: options.onRuleResult,
    });
  } catch (error) {
    throw new WorklerError(
      'SETUP_FAILED',
      unfinishedMessage(error, plan.target, options.name),
      { name: options.name, path: plan.target, cause: (error as Error).message, ...conflictDetails(error) },
    );
  }

  const head = headState(plan.target);
  return {
    name: options.name,
    path: plan.target,
    root,
    ...head,
    copyLinks: options.copyLinks === true,
    rules,
  };
}

// The RULE_CONFLICT details, kept for API callers when the error is wrapped.
function conflictDetails(error: unknown): { conflicts?: unknown[] } {
  if (!(error instanceof WorklerError) || error.code !== 'RULE_CONFLICT' || error.details === undefined) {
    return {};
  }
  const conflicts = error.details.conflicts;
  return { conflicts: Array.isArray(conflicts) ? conflicts : [error.details] };
}

// A rule conflict leaves a finished clone the user can repair; anything earlier leaves one marked incomplete.
function unfinishedMessage(error: unknown, target: string, name: string): string {
  const message = (error as Error).message;
  if (error instanceof WorklerError && error.code === 'RULE_CONFLICT') {
    return `could not apply the rules in ${target}: ${message}\n` +
      `the workspace was kept; resolve the conflict and run \`${PACKAGE_NAME} apply ${name}\`, or \`${PACKAGE_NAME} remove ${name} --force\``;
  }
  return `could not finish ${target}: ${message}\nthe partial clone was left in place; \`${PACKAGE_NAME} remove ${name}\` deletes it`;
}

// No --local: with it Git fails when hardlinks are impossible (another volume, "Invalid cross-device
// link"); a plain path still hardlinks objects where it can and copies them otherwise.
function cloneFromPath(source: string, target: string, hardlinks: boolean, options: string[] = []): void {
  // --origin: a global clone.defaultRemoteName would otherwise name the source remote something else.
  const ownObjects = hardlinks ? [] : ['--no-hardlinks', '-c', `${OWN_OBJECTS_KEY}=false`];
  git(null, ['clone', '--origin', 'origin', '-c', `${INCOMPLETE_ADD_KEY}=true`, ...ownObjects, ...options, source, target]);
  if (hardlinks) {
    markClonePacks(source, target);
  } else {
    dropCopiedKeeps(target);
  }
}

// Before the clone, so a clone left by a failed add never shares the source's packs; a new add at the path resets it.
function setOwnObjects(source: string, target: string, hardlinks: boolean): void {
  forgetOwnObjects(source, target);
  if (!hardlinks) {
    recordOwnObjects(source, target);
  }
}

function headState(repo: string): { branch?: string; head?: string; detached: boolean } {
  const abbrev = gitMaybe(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const detached = !abbrev || abbrev === 'HEAD';
  return { branch: detached ? undefined : abbrev, head: gitMaybe(repo, ['rev-parse', 'HEAD']), detached };
}

// True for <group>/.workspaces/<name> of a group root, not a group that only sits in a folder named
// .workspaces. A parent whose .workler does not parse is no group root.
function isNestedGroupWorkspace(root: string): boolean {
  try {
    return groupWorkspaceParent(root) !== undefined;
  } catch {
    return false;
  }
}

// The copied .workler makes the workspace a group root of its own. A failure
// midway keeps the partial workspace for `remove --force`.
function createGroupLocked(
  root: string,
  projects: string[],
  options: CreateWorkspaceOptions,
  progress: (message: string) => void,
): CreateWorkspaceResult {
  const plan = planGroupLocked(root, projects, options);
  for (const warning of plan.warnings) {
    progress(`warning: ${warning}`);
  }

  // No info/exclude without a repository; .gitignore matters when the group
  // sits in an outer repository. A nested group workspace is ignored already.
  if (!isNestedGroupWorkspace(root)) {
    addLineIfMissing(path.join(root, '.gitignore'), `${workspacesDirName(root)}/`);
  }

  fs.mkdirSync(plan.target, { recursive: true });
  fs.copyFileSync(path.join(root, CONFIG_FILE), path.join(plan.target, CONFIG_FILE));

  const configHash = configCopyHash(fs.readFileSync(path.join(plan.target, CONFIG_FILE)));
  const results: MemberCreateResult[] = [];
  for (const member of plan.projects ?? []) {
    results.push(createMember(root, member, options, progress, configHash));
  }

  let rules: ApplyRulesOutcome;
  try {
    if (readRules(root).length > 0) {
      progress('group rules');
    }
    rules = applyRules(root, plan.target, {
      force: options.force === true,
      copyLinks: options.copyLinks === true,
      dryRun: false,
      onResult: options.onRuleResult,
    });
  } catch (error) {
    throw new WorklerError(
      'SETUP_FAILED',
      unfinishedMessage(error, plan.target, options.name),
      { name: options.name, path: plan.target, cause: (error as Error).message, ...conflictDetails(error) },
    );
  }

  const branches = new Set(results.map((result) => (result.detached ? undefined : result.branch)));
  const sameBranch = branches.size === 1 && !results[0].detached;
  return {
    name: options.name,
    path: plan.target,
    root,
    branch: sameBranch ? results[0].branch : undefined,
    detached: results.every((result) => result.detached),
    copyLinks: options.copyLinks === true,
    rules,
    projects: results,
  };
}

function createMember(
  group: string,
  member: MemberPlan,
  options: CreateWorkspaceOptions,
  progress: (message: string) => void,
  configHash: string,
): MemberCreateResult {
  const leftInPlace = `the partial workspace was left in place; \`${PACKAGE_NAME} remove ${options.name}\` deletes it`;
  fs.mkdirSync(path.dirname(member.target), { recursive: true });

  progress(`project ${member.project}`);
  progress(`cloning ${member.root}`);
  progress(`     to ${member.target}`);
  const hardlinks = options.hardlinks !== false;
  const ownPath = canonicalPathOfMaybeMissing(member.target).path;
  try {
    setOwnObjects(member.root, ownPath, hardlinks);
    cloneFromPath(member.root, member.target, hardlinks);
  } catch (error) {
    if (!fs.existsSync(member.target)) {
      forgetOwnObjects(member.root, ownPath);
    }
    throw new WorklerError(
      'SETUP_FAILED',
      `${member.project}: clone failed for ${member.target}: ${(error as Error).message}\n${leftInPlace}`,
      { name: options.name, path: member.target, project: member.project, cause: (error as Error).message },
    );
  }

  let rules: ApplyRulesOutcome;
  try {
    executeCheckout(member.root, member.target, member.checkout, progress);
    configureWorkspace(member.root, member.target, options.name);
    git(member.target, ['config', '--local', 'workler.group', canonicalPath(group)]);
    git(member.target, ['config', '--local', 'workler.groupProject', member.project]);
    git(member.target, ['config', '--local', CONFIG_COPY_HASH_KEY, configHash]);
    gitConfigUnset(member.target, INCOMPLETE_ADD_KEY);
    if (options.copyLinks === true) {
      setWorkspaceCopiesLinks(member.target, true);
      // The group folder has no git config, so each member remembers its mode.
      setGroupWorkspaceCopiesLinks([member.target], true);
    }
    rules = applyRules(member.root, member.target, {
      force: options.force === true,
      copyLinks: options.copyLinks === true,
      dryRun: false,
      onResult: options.onRuleResult,
    });
  } catch (error) {
    throw new WorklerError(
      'SETUP_FAILED',
      `${member.project}: ${unfinishedMessage(error, member.target, options.name)}`,
      { name: options.name, path: member.target, project: member.project, cause: (error as Error).message, ...conflictDetails(error) },
    );
  }

  return { project: member.project, root: member.root, path: member.target, ...headState(member.target), rules };
}

function planCheckout(root: string, options: CreateWorkspaceOptions): CheckoutPlan {
  const plan = planCheckoutKind(root, options);
  if (plan.kind === 'create-branch') {
    assertNoBranchPathClash(root, plan.branch);
  }
  assertCheckoutComplete(root, plan.kind === 'create-branch' ? plan.startPoint : plan.sha);
  return plan;
}

// `git checkout` can succeed without the files whose content is missing. Downloading that content is up to the user.
function assertCheckoutComplete(root: string, commit: string | undefined): void {
  const head = revParseCommit(root, 'HEAD');
  // The clone checks out the source's HEAD before the planned commit.
  const commits = [...new Set([head, commit])].filter((sha) => sha !== undefined);
  const shallow = isShallow(root);
  if (commits.length === 0 && !shallow) {
    return;
  }
  // Git copies a complete repository as it is, but a shallow one object by object, with all its history.
  const cloned = [...(head === undefined ? [] : [head]), '--branches', '--tags'];
  const missing = missingObjects(root, shallow ? cloned : ['--no-walk', ...commits]);
  if (missing > 0) {
    const promisor = promisorRemote(root);
    throw new WorklerError(
      'MISSING_OBJECTS',
      `${root} ${promisor === undefined ? 'lacks' : 'is a partial clone and lacks'} ${missing} Git object${missing === 1 ? '' : 's'} ` +
        'the workspace needs, so files would be missing in it\n' +
        `run \`git fetch --refetch --no-filter ${promisor ?? 'origin'}\` there to download them, then try again. ` +
        'If it fetches only some branches, add the name of the branch you need',
      { root, missing },
    );
  }
  // A clone of a shallow repository gets only what its HEAD, branches and tags reach.
  if (commit !== undefined && shallow && git(root, ['--no-replace-objects', 'rev-list', '-1', commit, '--not', ...cloned, '--']) !== '') {
    throw new WorklerError(
      'MISSING_OBJECTS',
      `${root} is a shallow clone, and no local branch or tag there holds commit ${commit}, so a clone of it would not get the commit\n` +
        `run \`git branch <name> ${commit}\` or \`git fetch --unshallow\` there, then try again`,
      { root, commit },
    );
  }
}

// The clone keeps the source's current branch; Git stores branches as files and folders, so `main/topic` cannot
// sit next to `main`, and checkout would fail only after the clone exists.
function assertNoBranchPathClash(root: string, branch: string): void {
  // Full name: --short answers `heads/main` when a tag is also named main.
  const current = gitMaybe(root, ['symbolic-ref', '--quiet', 'HEAD'])?.replace(/^refs\/heads\//, '');
  if (current !== undefined && current !== branch && (branch.startsWith(`${current}/`) || current.startsWith(`${branch}/`))) {
    throw new WorklerError(
      'BRANCH_EXISTS',
      `branch "${branch}" cannot be created next to the branch "${current}" the clone starts on; Git cannot have both a branch and a folder of branches with one name`,
      { branch },
    );
  }
}

// `main~1` or `main^0` resolve under refs/heads/ too, but name a commit, not a branch.
function isBranchRef(ref: string): boolean {
  return gitMaybe(null, ['check-ref-format', ref]) !== undefined;
}

function planCheckoutKind(root: string, options: CreateWorkspaceOptions): CheckoutPlan {
  // --checkout never creates a branch.
  if (options.checkout) {
    const existing = planExistingBranch(root, options.checkout);
    if (existing) {
      return existing;
    }
    const sha = revParseCommit(root, options.checkout);
    if (sha === undefined) {
      throw new WorklerError(
        'BAD_REF',
        `--checkout ${options.checkout}: not a branch, tag, or commit in the main project`,
        { ref: options.checkout },
      );
    }
    return { kind: 'detach', sha, ref: options.checkout };
  }

  // `add <name> <base> --branch <branch>`, for branch names with "/".
  if (options.branch && options.base) {
    if (
      localBranchExists(root, options.branch) ||
      revParseCommit(root, `refs/remotes/origin/${options.branch}`) !== undefined
    ) {
      throw branchExistsError(options.branch);
    }
    return planNewBranchFromBase(root, options.branch, options.base);
  }

  if (options.branch) {
    return planExistingBranch(root, options.branch) ?? { kind: 'create-branch', branch: options.branch };
  }

  const branch = options.name;
  if (localBranchExists(root, branch) || revParseCommit(root, `refs/remotes/origin/${branch}`) !== undefined) {
    throw branchExistsError(branch);
  }
  if (!options.base) {
    return { kind: 'create-branch', branch };
  }
  return planNewBranchFromBase(root, branch, options.base);
}

function branchExistsError(branch: string): WorklerError {
  return new WorklerError(
    'BRANCH_EXISTS',
    `branch "${branch}" already exists; use --checkout ${branch} to put this workspace on the existing branch, ` +
      'or --branch <other> to pick a different branch name',
    { branch },
  );
}

function planNewBranchFromBase(root: string, branch: string, base: string): CheckoutPlan {
  // Only origin/* bases track: other remotes are not carried into the clone.
  const remoteSha = isBranchRef(`refs/remotes/${base}`) ? revParseCommit(root, `refs/remotes/${base}`) : undefined;
  if (remoteSha !== undefined) {
    const upstream = base.startsWith('origin/') ? base : undefined;
    return { kind: 'create-branch', branch, startPoint: remoteSha, startPointLabel: base, upstream };
  }
  const sha = revParseCommit(root, base);
  if (sha === undefined) {
    throw new WorklerError(
      'BAD_REF',
      `base "${base}" is not a branch, tag, or commit in the main project`,
      { ref: base },
    );
  }
  return { kind: 'create-branch', branch, startPoint: sha, startPointLabel: base };
}

// Local in the main project, or on its origin (then a tracking branch is created).
function planExistingBranch(root: string, branch: string): CheckoutPlan | undefined {
  // origin/HEAD usually exists, but --checkout HEAD or @ must detach.
  if (branch === 'HEAD' || branch === '@' || !isBranchRef(`refs/heads/${branch}`)) {
    return undefined;
  }
  const localSha = revParseCommit(root, `refs/heads/${branch}`);
  if (localSha !== undefined) {
    const upstreamSha = revParseCommit(root, `refs/remotes/origin/${branch}`);
    return {
      kind: 'checkout-branch',
      branch,
      sha: localSha,
      upstream: upstreamSha === undefined ? undefined : `origin/${branch}`,
      upstreamSha,
    };
  }
  const sha = revParseCommit(root, `refs/remotes/origin/${branch}`);
  if (sha !== undefined) {
    return { kind: 'create-branch', branch, startPoint: sha, startPointLabel: `origin/${branch}`, upstream: `origin/${branch}` };
  }
  return undefined;
}

function executeCheckout(root: string, repo: string, plan: CheckoutPlan, progress: (message: string) => void): void {
  if (plan.kind === 'checkout-branch') {
    const tracking = plan.upstream ? ` (tracking ${plan.upstream})` : '';
    progress(`checkout branch ${plan.branch}${tracking}`);
    if (localBranchExists(repo, plan.branch)) {
      git(repo, ['checkout', plan.branch]);
      // Pin to the planned sha in case the source moved during the clone.
      git(repo, ['reset', '--hard', plan.sha]);
    } else {
      // Not from the local clone's synthetic origin/<branch>.
      git(repo, ['checkout', '--no-track', '-b', plan.branch, plan.sha]);
    }
    if (plan.upstream && plan.upstreamSha) {
      git(repo, ['config', `branch.${plan.branch}.remote`, 'origin']);
      git(repo, ['config', `branch.${plan.branch}.merge`, `refs/heads/${plan.upstream.slice('origin/'.length)}`]);
      if (!absentCommits(root, repo, [plan.upstreamSha]).has(plan.upstreamSha)) {
        git(repo, ['update-ref', `refs/remotes/${plan.upstream}`, plan.upstreamSha]);
      }
    } else {
      // Drop the local clone's synthetic origin tracking.
      gitMaybe(repo, ['config', '--unset-all', `branch.${plan.branch}.remote`]);
      gitMaybe(repo, ['config', '--unset-all', `branch.${plan.branch}.merge`]);
    }
    return;
  }

  if (plan.kind === 'detach') {
    progress(`checkout ${plan.ref} (detached HEAD, not on a branch)`);
    git(repo, ['checkout', '--detach', plan.sha]);
    return;
  }

  const tracking = plan.upstream ? ` (tracking ${plan.upstream})` : '';
  if (plan.startPoint) {
    progress(`create branch ${plan.branch} from ${plan.startPointLabel}${tracking}`);
    git(repo, ['checkout', '--no-track', '-b', plan.branch, plan.startPoint]);
  } else {
    progress(`create branch ${plan.branch} from HEAD`);
    git(repo, ['checkout', '-b', plan.branch]);
  }
  if (plan.upstream) {
    // Via config: the upstream ref may not exist in the clone yet.
    git(repo, ['config', `branch.${plan.branch}.remote`, 'origin']);
    git(repo, ['config', `branch.${plan.branch}.merge`, `refs/heads/${plan.upstream.slice('origin/'.length)}`]);
    if (plan.startPoint) {
      // The local clone made origin/* from the main project's local branches;
      // pin the real remote state so status shows no bogus ahead/behind.
      git(repo, ['update-ref', `refs/remotes/${plan.upstream}`, plan.startPoint]);
    }
  }
}

function revParseCommit(repo: string, ref: string): string | undefined {
  return gitMaybe(repo, ['rev-parse', '--verify', `${ref}^{commit}`]);
}

function configureWorkspace(root: string, target: string, name: string): void {
  // The immediate parent: for a nested workspace, the enclosing workspace.
  const canonicalRoot = canonicalPath(root);
  git(target, ['config', '--local', 'workler.root', canonicalRoot]);
  git(target, ['config', '--local', 'workler.name', name]);

  // Clones do not inherit .git/info/exclude, and may host nested workspaces; an older Workler there uses .worktrees.
  for (const dir of WORKSPACES_DIR_NAMES) {
    addLineIfMissing(gitInfoExcludePath(target), `${dir}/`);
  }

  // A local clone points origin at the main checkout, so `push origin` would push into it: inherit
  // the main project's real origin, or have none. The way back is always the workler-root remote.
  const rootOriginUrls = gitConfigValues(root, 'remote.origin.url').map((url) => inheritedRemoteUrl(root, url));
  const rootRemotes = gitMaybe(root, ['remote']);
  if (rootRemotes === undefined) {
    throw new Error('git could not list remotes in the main project');
  }
  const rootHasOrigin = rootRemotes.split('\n').includes('origin');
  if (rootOriginUrls.length > 0) {
    setGitConfigValues(target, 'remote.origin.url', rootOriginUrls);
    // Without the pushurl, pushes would go to the fetch URL.
    const pushUrls = gitConfigValues(root, 'remote.origin.pushurl').map((url) => inheritedRemoteUrl(root, url));
    setGitConfigValues(target, 'remote.origin.pushurl', pushUrls);
    // Main's extra refspecs and tag choice, or `fetch --prune` would delete refs main fetches with its own (origin/pr/7).
    // Added to the clone's own all-branches refspec, which a single-branch main lacks but the workspace's pushed branch
    // needs; only ones that write below refs/remotes/origin/: `+refs/*:refs/*` would prune the clone's branches.
    const own = gitConfigValues(target, 'remote.origin.fetch', true);
    for (const spec of gitConfigValues(root, 'remote.origin.fetch', true)) {
      if (/^\+?[^:^]+:refs\/remotes\/origin\/./.test(spec) && !own.includes(spec)) {
        git(target, ['config', '--add', 'remote.origin.fetch', spec]);
      }
    }
    setGitConfigValues(target, 'remote.origin.tagOpt', gitConfigValues(root, 'remote.origin.tagOpt', true));
    reconcileOriginRefs(root, target);
  } else if (rootHasOrigin) {
    throw new Error('the main project has an origin remote but it has no URL');
  } else if (gitMaybe(target, ['remote', 'get-url', 'origin']) !== undefined) {
    git(target, ['remote', 'remove', 'origin']);
  }
  setRemote(target, ROOT_REMOTE, canonicalRoot);
}

// Of these commits, the ones a clone of a shallow `root` did not get. The next fetch brings their branches.
function absentCommits(root: string, target: string, shas: string[]): Set<string> {
  return isShallow(root) ? withoutDownloads(() => lackedObjects(target, shas)) : new Set();
}

// Replaces the local clone's origin/* (made from the source's local branches)
// with the root's real origin refs, offline.
function reconcileOriginRefs(root: string, target: string): void {
  const prefix = 'refs/remotes/origin/';
  const refs = (repo: string): Map<string, string> => {
    const output = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', prefix]);
    const result = new Map<string, string>();
    for (const line of output.split('\n').filter(Boolean)) {
      const separator = line.lastIndexOf(' ');
      const ref = line.slice(0, separator);
      if (ref !== `${prefix}HEAD`) {
        result.set(ref, line.slice(separator + 1));
      }
    }
    return result;
  };

  const desired = refs(root);
  for (const ref of refs(target).keys()) {
    git(target, ['update-ref', '--no-deref', '-d', ref]);
  }
  // origin/HEAD is symbolic and handled on its own.
  gitMaybe(target, ['update-ref', '--no-deref', '-d', `${prefix}HEAD`]);
  const absent = absentCommits(root, target, [...desired.values()]);
  for (const [ref, sha] of desired) {
    if (!absent.has(sha)) {
      git(target, ['update-ref', ref, sha]);
    }
  }
  const rootHead = gitMaybe(root, ['symbolic-ref', '--quiet', `${prefix}HEAD`]);
  const headSha = rootHead && desired.get(rootHead);
  if (rootHead && headSha && !absent.has(headSha)) {
    git(target, ['symbolic-ref', `${prefix}HEAD`, rootHead]);
  }

  // Keep the cloned branch's tracking only when its upstream really exists.
  const branches = git(target, ['for-each-ref', '--format=%(refname:strip=2)', 'refs/heads/']);
  for (const branch of branches.split('\n').filter(Boolean)) {
    if (gitMaybe(target, ['config', '--get', `branch.${branch}.remote`]) !== 'origin') {
      continue;
    }
    const merge = gitMaybe(target, ['config', '--get', `branch.${branch}.merge`]);
    const upstreamRef = merge?.startsWith('refs/heads/')
      ? `${prefix}${merge.slice('refs/heads/'.length)}`
      : undefined;
    if (!upstreamRef || !desired.has(upstreamRef)) {
      gitMaybe(target, ['config', '--unset-all', `branch.${branch}.remote`]);
      gitMaybe(target, ['config', '--unset-all', `branch.${branch}.merge`]);
    }
  }
}

// `local`: the repository's own config only, so a global setting is not copied into another repository's config.
function gitConfigValues(repo: string, key: string, local = false): string[] {
  const output = gitMaybe(repo, ['config', ...(local ? ['--local', '--includes'] : []), '--null', '--get-all', key]);
  return output === undefined ? [] : output.split('\0').filter((value) => value.length > 0);
}

function setGitConfigValues(repo: string, key: string, values: string[]): void {
  // --unset-all fails when the key is absent, which is fine here.
  gitMaybe(repo, ['config', '--unset-all', key]);
  for (const value of values) {
    git(repo, ['config', '--add', key, value]);
  }
}

function inheritedRemoteUrl(root: string, url: string): string {
  if (
    path.isAbsolute(url) ||
    url.startsWith('~') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url) || // https://, ssh://, file://, ...
    /^[A-Za-z][A-Za-z0-9+.-]*::/.test(url) || // ext:: and other remote helpers
    /^(?:[^/\\@]+@)?(?:\[[^\]]+\]|[^/\\:]+):/.test(url) // scp-style host:path (including bracketed IPv6)
  ) {
    return url;
  }
  // Git resolves a relative remote against each repository's working tree,
  // and the clone lives elsewhere.
  return path.resolve(fs.realpathSync.native(root), url);
}

function setRemote(repo: string, name: string, url: string): void {
  const existing = gitMaybe(repo, ['remote', 'get-url', name]);
  if (existing === undefined) {
    git(repo, ['remote', 'add', name, url]);
  } else if (existing !== url) {
    git(repo, ['remote', 'set-url', name, url]);
  }
}
