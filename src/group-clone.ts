import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseConfig, readConfig, readSetupCommands } from './config';
import { CLONING_PREFIX, CONFIG_FILE, INCOMPLETE_CLONE_KEY, INSTALLED_LIST_KEY, MAIN_WORKSPACE_NAME, MOVING_FILE, PACKAGE_NAME, SHARED_GROUP_DIR, WORKSPACES_DIR_NAMES } from './constants';
import { inspectProject, lockRootsOf } from './core/project';
import { WorklerError } from './errors';
import { removeTree, renameWithRetry, replaceFile } from './fs-utils';
import {
  displayPath, escapeControls, git, gitAttached, gitConfigUnset, gitMaybe, gitMaybeInput, gitMaybeUntrimmed, hasIndependentGitDirectory, isGitTopLevel, NO_FSMONITOR,
} from './git';
import { memberPath, walkToMember } from './groups';
import { withProjectLocks } from './lock';
import { aheadBehindUpstream, branchInfo, trackedChanges } from './multi-git';
import { displayUrl } from './remotes';
import { runSetupCommands, settleGuards } from './setup';
import type { PendingGuard, SetupOptions } from './setup';
import type { SetupCommand, WorklerConfig } from './types';
import { entryExists } from './workspaces';

// `workler clone`: the only code that clones from a remote. The CLI calls it; the library API does not export it.
// A repository is cloned under a temporary name next to its place and moves there when it is complete. So whatever a cut-off
// run left under that name is Workler's own and can be finished, and a folder with somebody's work never needs a repair.

export interface ProjectCloneResult {
  /** The `project` path. */
  path: string;
  /**
   * 'finished': an interrupted clone was completed. 'no-remote': missing, and the list does not say where to get it.
   * 'would-clone' and 'would-finish' appear in a dry run only.
   */
  status: 'cloned' | 'finished' | 'present' | 'no-remote' | 'failed' | 'would-clone' | 'would-finish';
  /** Why it failed, or something to know about a present one. */
  reason?: string;
}

export interface GroupCloneResult {
  /** The group folder. */
  root: string;
  dryRun: boolean;
  /** What happened, or in a dry run would happen, to the group's .workler. */
  config: 'written' | 'updated' | 'unchanged';
  /** Commits in the shared repository's checkout that are not pushed. */
  unpushed: number;
  projects: ProjectCloneResult[];
  /** On the earlier list and not on the new one. Their folders stay. */
  unlisted: string[];
  /** The group's own setup commands on the new list. */
  groupSetup: SetupCommand[];
}

export interface GroupCloneOptions {
  dryRun?: boolean;
  /** Called before Git starts on a repository. `name` is a project path or `.workler-group`. */
  onClone?: (name: string, url: string, finishing: boolean) => void;
  onConfig?: (result: Pick<GroupCloneResult, 'root' | 'config' | 'unlisted' | 'unpushed'> & { projectCount: number }) => void;
  onProject?: (result: ProjectCloneResult) => void;
}

/** The nearest folder at or above `start` that `workler clone` made, or that holds a hand-made `.workler-group` clone. */
export function findSharedGroup(start: string): string | undefined {
  for (let current = path.resolve(start); ; current = path.dirname(current)) {
    if (hasSharedRepository(current)) {
      return current;
    }
    if (path.dirname(current) === current) {
      return undefined;
    }
  }
}

function hasSharedRepository(root: string): boolean {
  try {
    return fs.lstatSync(path.join(root, SHARED_GROUP_DIR)).isDirectory() && hasIndependentGitDirectory(path.join(root, SHARED_GROUP_DIR));
  } catch (_) {
    return false;
  }
}

/** Clones the shared repository and its projects into `root`, or goes on there when an earlier run with this URL did not finish. */
export function cloneGroup(url: string, root: string, options: GroupCloneOptions = {}): GroupCloneResult {
  if (hasSharedRepository(root)) {
    const origin = originUrl(path.join(root, SHARED_GROUP_DIR));
    if (origin !== url) {
      throw new Error(`${root} already belongs to another shared repository: ${origin === undefined ? '(no origin)' : displayUrl(origin)}`);
    }
    return updateGroup(root, options);
  }
  assertUnused(root);

  if (options.dryRun) {
    const preview = fs.mkdtempSync(path.join(os.tmpdir(), 'workler-clone-'));
    try {
      const shared = path.join(preview, SHARED_GROUP_DIR);
      cloneShared(url, shared, options);
      return applyList(root, shared, 'HEAD', options);
    } finally {
      removeTree(preview);
    }
  }

  const shared = path.join(root, SHARED_GROUP_DIR);
  const sharedExisted = entryExists(shared);
  const lockFolders = WORKSPACES_DIR_NAMES.map((name) => path.join(root, name)).filter((dir) => !entryExists(dir));
  const firstCreated = fs.mkdirSync(root, { recursive: true });
  try {
    return withProjectLocks([root], 'clone', () => {
      cloneShared(url, shared, options);
      return applyList(root, shared, 'HEAD', options);
    });
  } catch (error) {
    if (sharedExisted || !entryExists(shared)) {
      removeEmptyFolders([...lockFolders.filter(entryExists), ...foldersUpTo(root, firstCreated)]);
    }
    throw error;
  }
}

/** Gets the newest list of the group at `root` and clones what is missing. */
export function updateGroup(root: string, options: GroupCloneOptions = {}): GroupCloneResult {
  if (isGitTopLevel(root)) {
    throw new Error(`a project group is a plain folder, but ${root} is a Git repository`);
  }
  const shared = path.join(root, SHARED_GROUP_DIR);
  // A dry run changes no files, and the lock would make a workspaces folder.
  return withProjectLocks(options.dryRun ? [] : lockRootsOf(inspectProject(root)), 'clone', () => {
    if (isMoving(shared)) {
      if (options.dryRun) {
        throw new Error(`the clone in ${shared} was interrupted; run without --dry-run to finish it first`);
      }
      const problem = settle(shared, true);
      if (problem !== undefined) {
        throw new Error(`could not finish cloning the shared repository: ${problem}`);
      }
    }
    return applyList(root, shared, fetchShared(shared), options);
  });
}

function cloneShared(url: string, shared: string, options: GroupCloneOptions): void {
  const staging = stagingOf(shared);
  const begun = entryExists(staging);
  options.onClone?.(SHARED_GROUP_DIR, url, begun);
  const problem = cloneRepository(url, shared, () => {
    try {
      if (isBorn(staging) || !hasRemoteBranches(staging)) {
        if (begun && isBorn(staging)) {
          git(staging, ['merge', '--ff-only', '--no-squash', fetchShared(staging)]);
        }
        readList(staging, 'HEAD');
        setConfig(staging, INSTALLED_LIST_KEY, git(staging, ['rev-parse', 'HEAD']));
      }
    } catch (error) {
      // Most likely the URL of an ordinary repository.
      if (!begun) {
        removeTree(staging);
        throw error;
      }
      throw new Error(`${(error as Error).message}\n  an earlier run began this clone in ${staging}; delete it to clone something else here`);
    }
  });
  if (problem !== undefined) {
    throw new Error(`could not clone the shared repository ${displayUrl(url)}: ${problem}`);
  }
}

// Git's clean-up would still work in a new clone while that moves into place.
const NO_BACKGROUND_WORK = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

/** Fetches, and returns the commit to use: the upstream when the checkout can fast-forward to it, else HEAD. */
function fetchShared(shared: string): string {
  const inShared = `in ${shared}`;
  if (trackedChanges(shared, true) !== false) {
    throw new Error(`there are uncommitted changes ${inShared}\ncommit and push them there, or undo them, then run \`${PACKAGE_NAME} clone\` again`);
  }
  if (!gitAttached(shared, [...NO_BACKGROUND_WORK, 'fetch', '--prune', 'origin'])) {
    throw new Error(`could not get the newest list: git fetch failed ${inShared}`);
  }
  const { branch, detached, unborn } = branchInfo(shared);
  if (detached || gitMaybe(shared, ['rev-parse', '--verify', '--quiet', '@{upstream}^{commit}']) === undefined) {
    if (unborn) {
      return 'HEAD';
    }
    throw new Error(`${detached ? 'no branch is checked out' : `the branch ${branch} follows no branch of origin`} ${inShared}, so there is no newest list to get`);
  }
  if (unborn) {
    return '@{upstream}';
  }
  const counts = aheadBehindUpstream(shared);
  if (counts === undefined) {
    throw new Error(`git cannot compare ${branch} with origin ${inShared}`);
  }
  if (counts.ahead > 0 && counts.behind > 0) {
    throw new Error(`there are commits ${inShared} that are not pushed, and origin has newer ones\nrun \`git pull --rebase\` and \`git push\` there, then run \`${PACKAGE_NAME} clone\` again`);
  }
  return counts.behind > 0 ? '@{upstream}' : 'HEAD';
}

function readList(shared: string, commit: string): WorklerConfig {
  const entry = gitMaybe(shared, ['ls-tree', commit, '--', CONFIG_FILE]);
  const text = entry !== undefined && /^100(644|755) blob /.test(entry) ? gitMaybeUntrimmed(shared, ['show', `${commit}:${CONFIG_FILE}`]) : undefined;
  if (text === undefined) {
    throw new Error(
      `the shared repository has no ${CONFIG_FILE} file\n` +
        `${PACKAGE_NAME} clone needs the small repository that holds a group's ${CONFIG_FILE}; for any other repository use git clone`,
    );
  }
  let config: WorklerConfig;
  try {
    config = parseConfig(text);
  } catch (error) {
    if (error instanceof WorklerError) {
      throw new WorklerError(error.code, `${error.message}\n  in the shared repository`, error.details);
    }
    throw error;
  }
  if (config.projects.length === 0) {
    throw new Error(`the ${CONFIG_FILE} of the shared repository lists no "project" lines, so it is not a project group`);
  }
  // Git prints the folder it clones into as it is, so these would reach the terminal.
  const unsafe = config.projects.find((project) => escapeControls(project.path) !== project.path);
  if (unsafe !== undefined) {
    throw new Error(`a project path in the shared repository holds control characters: ${displayPath(unsafe.path)}`);
  }
  return config;
}

function applyList(root: string, shared: string, commit: string, options: GroupCloneOptions): GroupCloneResult {
  const config = readList(shared, commit);
  const rootConfig = path.join(root, CONFIG_FILE);
  const state = rootConfigState(rootConfig, shared, commit);
  if (state === 'edited' || state === 'older') {
    throw new Error(state === 'edited' ? editedMessage(root) : olderMessage(root));
  }
  const unlisted = state === 'outdated' ? projectPaths(root).filter((project) => !config.projects.some((entry) => entry.path === project)) : [];

  if (!options.dryRun) {
    if (commit !== 'HEAD') {
      git(shared, ['merge', '--ff-only', '--no-squash', '--no-overwrite-ignore', commit]);
    }
    if (state !== 'current') {
      replaceFile(rootConfig, fs.readFileSync(path.join(shared, CONFIG_FILE)));
    }
    const installed = git(shared, ['rev-parse', 'HEAD']);
    if (gitMaybe(shared, ['config', '--local', '--get', INSTALLED_LIST_KEY]) !== installed) {
      setConfig(shared, INSTALLED_LIST_KEY, installed);
    }
  }
  const outcome: GroupCloneResult = {
    root,
    dryRun: options.dryRun === true,
    config: state === 'missing' ? 'written' : state === 'outdated' ? 'updated' : 'unchanged',
    unpushed: commit === 'HEAD' ? aheadBehindUpstream(shared)?.ahead ?? 0 : 0,
    projects: [],
    unlisted,
    groupSetup: config.setup,
  };
  options.onConfig?.({ ...outcome, projectCount: config.projects.length });

  for (const { path: project } of config.projects) {
    const url = config.remotes.find((remote) => remote.path === project)?.url;
    let result: ProjectCloneResult;
    try {
      result = { path: project, ...getProject(root, project, url, options) };
    } catch (error) {
      result = { path: project, status: 'failed', reason: (error as Error).message };
    }
    outcome.projects.push(result);
    options.onProject?.(result);
  }
  return outcome;
}

/**
 * 'outdated': the version Workler left there, or one committed in the shared repository since then, so replacing it
 * loses nothing. 'older': a version from before that, so somebody put it back. 'edited': anything else.
 */
function rootConfigState(rootConfig: string, shared: string, commit: string): 'missing' | 'current' | 'outdated' | 'older' | 'edited' {
  if (!entryExists(rootConfig)) {
    return 'missing';
  }
  if (!fs.lstatSync(rootConfig).isFile()) {
    return 'edited';
  }
  // --path applies the checkout's line-ending rules, so a CRLF copy on Windows has the ID of the LF original.
  // A file committed with CRLF matches as it is.
  const blobs = [[`--path=${CONFIG_FILE}`], ['--no-filters']].map((how) => git(shared, ['hash-object', ...how, '--', rootConfig]));
  const matches = (blob: string | undefined) => blob !== undefined && blobs.includes(blob);
  if (matches(gitMaybe(shared, ['rev-parse', '--verify', '--quiet', `${commit}:${CONFIG_FILE}`]))) {
    return 'current';
  }
  // Without the record the checkout was made by hand, and nobody knows which version the group started from.
  const base = commitId(shared, gitMaybe(shared, ['config', '--local', '--get', INSTALLED_LIST_KEY]));
  if (base !== undefined && matches(gitMaybe(shared, ['rev-parse', '--verify', '--quiet', `${base}:${CONFIG_FILE}`]))) {
    return 'outdated';
  }
  // After `git pull --rebase` only the branch's reflog holds the version that was committed from the root.
  const since: string[] = [];
  for (const entry of gitMaybe(shared, ['log', '--walk-reflogs', '--format=%H', gitMaybe(shared, ['symbolic-ref', '--quiet', 'HEAD']) ?? 'HEAD', '--'])?.split('\n').filter(Boolean) ?? []) {
    if (entry === base) break;
    since.push(entry);
  }
  // Not other branches: one may hold an old version again.
  const among = (...commits: string[]) =>
    git(shared, ['rev-list', '--objects', ...commits, '--', CONFIG_FILE]).split('\n').some((line) => matches(line.split(' ')[0]));
  if (among(commit, ...new Set(since), ...(base === undefined ? [] : [`^${base}`]))) {
    return 'outdated';
  }
  return base !== undefined && among(base) ? 'older' : 'edited';
}

function commitId(repo: string, name: string | undefined): string | undefined {
  return name ? gitMaybe(repo, ['rev-parse', '--verify', '--quiet', `${name}^{commit}`]) : undefined;
}

function olderMessage(root: string): string {
  return [
    `${path.join(root, CONFIG_FILE)} is an older version of the shared list that was put back here, so nothing was changed`,
    `to get the newest list, delete ${CONFIG_FILE} there and run \`${PACKAGE_NAME} clone\` again`,
    `to bring the older version back for everybody, commit and push it in ${SHARED_GROUP_DIR}`,
  ].join('\n');
}

function editedMessage(root: string): string {
  const copy = process.platform === 'win32' ? `copy ${CONFIG_FILE} ${SHARED_GROUP_DIR}\\${CONFIG_FILE}` : `cp ${CONFIG_FILE} ${SHARED_GROUP_DIR}/${CONFIG_FILE}`;
  return [
    `${path.join(root, CONFIG_FILE)} was edited here, and the shared repository does not have that version, so nothing was changed`,
    'to share the edit, run in that folder:',
    `  ${copy}`,
    `  cd ${SHARED_GROUP_DIR}`,
    `  git add ${CONFIG_FILE}`,
    '  git commit -m "Update the project list"',
    '  git pull --rebase',
    '  git push',
    `then run \`${PACKAGE_NAME} clone\` again. To drop the edit instead, delete ${CONFIG_FILE} there and run \`${PACKAGE_NAME} clone\` again`,
  ].join('\n');
}

function projectPaths(root: string): string[] {
  try {
    return readConfig(root).projects.map((entry) => entry.path);
  } catch (error) {
    if (error instanceof WorklerError) {
      return [];
    }
    throw error;
  }
}

function getProject(root: string, project: string, url: string | undefined, options: GroupCloneOptions): Omit<ProjectCloneResult, 'path'> {
  const dir = memberPath(root, project);
  const walk = walkToMember(root, project);
  if (walk.kind === 'link' || walk.kind === 'file') {
    return { status: 'failed', reason: `there is a ${walk.kind === 'link' ? 'symbolic link' : 'file'} at ${displayPath(walk.ancestor ?? project)}` };
  }
  if (walk.kind === 'missing' || fs.readdirSync(dir).length === 0) {
    if (url === undefined) {
      return { status: 'no-remote', reason: `${CONFIG_FILE} has no remote line for it` };
    }
    const parts = project.split('/');
    const outer = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/')).find((parent) => entryExists(path.join(memberPath(root, parent), '.git')));
    if (outer !== undefined) {
      return { status: 'failed', reason: `it would be inside the repository ${displayPath(outer)}; move that one away first` };
    }
    const begun = entryExists(stagingOf(dir));
    if (options.dryRun) {
      return { status: begun ? 'would-finish' : 'would-clone' };
    }
    options.onClone?.(project, url, begun);
    const problem = cloneRepository(url, dir);
    return problem === undefined ? { status: begun ? 'finished' : 'cloned' } : { status: 'failed', reason: problem };
  }
  if (isMoving(dir)) {
    if (options.dryRun) {
      return { status: 'would-finish' };
    }
    const problem = settle(dir, true);
    return problem === undefined ? { status: 'finished' } : { status: 'failed', reason: problem };
  }
  if (!isGitTopLevel(dir)) {
    return { status: 'failed', reason: 'the folder is not empty and Git cannot read a repository in it' };
  }
  const origin = originUrl(dir);
  return url !== undefined && origin !== url
    ? { status: 'present', reason: origin === undefined ? 'it has no origin' : 'its origin is not the URL on the list' }
    : { status: 'present' };
}

function originUrl(repo: string): string | undefined {
  return gitMaybeUntrimmed(repo, ['config', '--local', '--null', '--get-all', 'remote.origin.url'])?.split('\0')[0] || undefined;
}

/** Where the clone of `dir` is made. The name is always the same, so the next run finds what this one left. */
function stagingOf(dir: string): string {
  return path.join(path.dirname(dir), CLONING_PREFIX + path.basename(dir));
}

function isMoving(repo: string): boolean {
  return hasIndependentGitDirectory(repo) && entryExists(path.join(repo, '.git', MOVING_FILE));
}

// What a Git killed before it wrote the marker leaves: a .git without objects or a remote, and no files next to it.
function isBlank(repo: string): boolean {
  const gitDir = path.join(repo, '.git');
  const configFile = path.join(gitDir, 'config');
  return (
    fs.readdirSync(repo).length === 1 &&
    filesBelow(path.join(gitDir, 'objects')).length === 0 &&
    !(fs.existsSync(configFile) && /^\s*\[(remote|workler)\b/m.test(fs.readFileSync(configFile, 'utf8')))
  );
}

// Follows no link, `dir` itself included.
function filesBelow(dir: string): string[] {
  if (!entryExists(dir) || !fs.lstatSync(dir).isDirectory()) {
    return [];
  }
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesBelow(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

// Left by a killed Git. Only for a staging folder: nobody else runs Git there, and the group's lock keeps other Workler runs out.
function removeStaleLocks(repo: string): void {
  const gitDir = path.join(repo, '.git');
  const locks = ['config.lock', 'HEAD.lock', 'index.lock', 'packed-refs.lock', 'shallow.lock'].map((name) => path.join(gitDir, name));
  for (const lock of [...locks, ...['refs', 'reftable'].flatMap((name) => filesBelow(path.join(gitDir, name))).filter((file) => file.endsWith('.lock'))]) {
    if (entryExists(lock) && fs.lstatSync(lock).isFile()) {
      fs.rmSync(lock);
    }
  }
}

// These return the problem, or undefined. Git writes the marker before it downloads, and removes its own folder when it
// fails or gets Ctrl-C; only a killed Git leaves one behind.
function cloneRepository(url: string, dir: string, check?: () => void): string | undefined {
  const staging = stagingOf(dir);
  let problem: string | undefined;
  if (entryExists(staging) && !isEmptyFolder(staging)) {
    if (!isBegun(staging)) {
      return `${staging} is in the way, and it is not a clone that Workler began`;
    }
    const origin = originUrl(staging);
    if (origin !== undefined && origin !== url) {
      return `an earlier run began ${staging} from another address; delete it to start over`;
    }
    problem = finishClone(staging, url);
  } else if (!gitAttached(null, ['clone', '--no-checkout', '--origin', 'origin', '-c', `${INCOMPLETE_CLONE_KEY}=true`, '--', url, staging])) {
    return 'git clone failed (its message is above)';
  } else {
    problem = checkOut(staging);
  }
  if (problem !== undefined) {
    return `${problem}\n  the unfinished clone is ${staging}; the next run goes on there, or delete it to start over`;
  }
  check?.();
  fs.writeFileSync(path.join(staging, '.git', MOVING_FILE), '');
  gitConfigUnset(staging, INCOMPLETE_CLONE_KEY);
  if (entryExists(dir)) {
    // An empty folder, which stays. MOVING_FILE comes along with .git, so a run that stops in between is noticed.
    renameWithRetry(path.join(staging, '.git'), path.join(dir, '.git'));
  } else {
    renameWithRetry(staging, dir);
  }
  return settle(dir);
}

/** The last steps in the repository's own place: they only add what is missing. `resumed`: an earlier run began them. */
function settle(dir: string, resumed = false): string | undefined {
  const staging = stagingOf(dir);
  if (entryExists(staging) && fs.lstatSync(staging).isDirectory() && !entryExists(path.join(staging, '.git'))) {
    // Bytes, because a file name on Linux need not be UTF-8.
    const inFolder = (folder: string, name: string | Buffer) => (typeof name === 'string' ? path.join(folder, name) : Buffer.concat([Buffer.from(folder + path.sep), name]));
    const names: (string | Buffer)[] = process.platform === 'win32' ? fs.readdirSync(staging) : fs.readdirSync(staging, { encoding: 'buffer' });
    for (const name of names) {
      if (entryExists(inFolder(dir, name))) {
        return `${displayPath(name.toString())} is there already; move it away, then run this again`;
      }
      renameWithRetry(inFolder(staging, name), inFolder(dir, name));
    }
    fs.rmdirSync(staging);
  }
  // Somebody deleted the temporary folder before everything had moved.
  const missing = resumed ? changedFiles(dir, '--deleted') : '';
  if (missing === undefined || (missing && gitMaybeInput(dir, ['checkout-index', '-z', '--stdin'], missing) === undefined)) {
    return 'some of its files are missing, and Git cannot write them';
  }
  if (!isBorn(dir) && hasRemoteBranches(dir)) {
    return 'the default branch of the remote does not exist; check out another one there, then run this again';
  }
  fs.rmSync(path.join(dir, '.git', MOVING_FILE));
  return undefined;
}

function isEmptyFolder(dir: string): boolean {
  return fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
}

function isBegun(staging: string): boolean {
  return (
    fs.lstatSync(staging).isDirectory() && hasIndependentGitDirectory(staging) &&
    (isBlank(staging) || isMoving(staging) || gitMaybe(staging, ['config', '--local', '--get', INCOMPLETE_CLONE_KEY]) === 'true')
  );
}

function finishClone(staging: string, url: string): string | undefined {
  removeStaleLocks(staging);
  if (isBlank(staging)) {
    // Not when Git can read it: init would turn a reftable repository into one with another ref format.
    if (!isGitTopLevel(staging)) {
      // Init keeps a HEAD that a killed Git left half-written.
      fs.rmSync(path.join(staging, '.git', 'HEAD'), { force: true });
      git(staging, ['init', '--quiet']);
    }
    setConfig(staging, INCOMPLETE_CLONE_KEY, 'true');
  }
  // Git sets the branch first, and then what it follows. With both, the download is complete, and its commit stays: files
  // of it may be there already.
  if (isBorn(staging) && commitId(staging, '@{upstream}') !== undefined) {
    return checkOut(staging);
  }
  setConfig(staging, 'remote.origin.url', url);
  setConfig(staging, 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
  if (!gitAttached(staging, [...NO_BACKGROUND_WORK, 'fetch', '--prune', '--tags', 'origin'])) {
    return 'git fetch failed (its message is above)';
  }
  if (hasRemoteBranches(staging)) {
    const branch = gitAttached(staging, ['remote', 'set-head', 'origin', '--auto']) && gitMaybe(staging, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'])?.replace(/^refs\/remotes\/origin\//, '');
    if (branch && commitId(staging, `refs/remotes/origin/${branch}`) !== undefined) {
      setConfig(staging, `branch.${branch}.remote`, 'origin');
      setConfig(staging, `branch.${branch}.merge`, `refs/heads/${branch}`);
      git(staging, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
      git(staging, ['update-ref', `refs/heads/${branch}`, `refs/remotes/origin/${branch}`]);
    }
  }
  return checkOut(staging);
}

function hasRemoteBranches(repo: string): boolean {
  return Boolean(gitMaybe(repo, ['for-each-ref', '--count=1', 'refs/remotes/origin/']));
}

// Like `git config`, but a failure names only the key: the value can be a URL with a login.
function setConfig(repo: string, key: string, value: string): void {
  if (gitMaybe(repo, ['config', '--local', '--replace-all', key, value]) === undefined) {
    throw new Error(`git could not set ${key} in ${repo}; if .git/config.lock is there and no Git command runs, delete it`);
  }
}

function isBorn(repo: string): boolean {
  return commitId(repo, 'HEAD') !== undefined;
}

function checkOut(staging: string): string | undefined {
  if (!isBorn(staging)) {
    return undefined;
  }
  // Without an index Git writes every file, also one that an earlier run left cut short.
  fs.rmSync(path.join(staging, '.git', 'index'), { force: true });
  const succeeded = gitAttached(staging, [...NO_FSMONITOR, 'checkout', '--force']);
  if (!succeeded && !fs.existsSync(path.join(staging, '.git', 'index'))) {
    return 'git checkout failed (its message is above)';
  }
  // The exit code does not say whether every file is there: Git can report success although it could not write some (a
  // full disk), and a failure that is only a hook's. Writing the changed ones again does tell.
  const changed = changedFiles(staging, '--modified');
  const rewritten = changed && gitMaybeInput(staging, [...NO_FSMONITOR, 'checkout-index', '--force', '--index', '-z', '--stdin'], changed);
  const missing = changedFiles(staging, succeeded ? '--deleted' : '--modified');
  return changed === undefined || rewritten === undefined || missing !== ''
    ? `Git cannot write some of its files${changed ? `, such as ${displayPath((missing || changed).split('\0')[0])}` : ''}`
    : undefined;
}

// `--modified` lists deleted files too.
function changedFiles(repo: string, kind: '--modified' | '--deleted'): string | undefined {
  return gitMaybeUntrimmed(repo, [...NO_FSMONITOR, 'ls-files', kind, '-z']);
}

// An earlier run that stopped before its clone began leaves only the lock's folder.
function assertUnused(root: string): void {
  if (!entryExists(root)) {
    return;
  }
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`there is a file at ${root}`);
  }
  const used = fs.readdirSync(root).filter((name) => {
    if (name === CLONING_PREFIX + SHARED_GROUP_DIR) {
      return false;
    }
    const entry = path.join(root, name);
    const ours = name === SHARED_GROUP_DIR || WORKSPACES_DIR_NAMES.includes(name);
    return !ours || !fs.lstatSync(entry).isDirectory() || fs.readdirSync(entry).some((file) => !LOCK_FILES.test(file));
  });
  if (used.length > 0) {
    const hint = used.includes(CONFIG_FILE)
      ? `\nto connect an existing group, run \`git clone <url> ${SHARED_GROUP_DIR}\` in it, then \`${PACKAGE_NAME} clone\``
      : '';
    throw new Error(`the folder is not empty: ${root}${hint}`);
  }
}

const LOCK_FILES = /^\.workler\.lock(\.reclaim)?$/;

// `mkdir` created `first` and everything below it down to `folder`.
function foldersUpTo(folder: string, first: string | undefined): string[] {
  if (first === undefined) {
    return [];
  }
  const parent = path.dirname(folder);
  return folder === path.resolve(first) || parent === folder ? [folder] : [folder, ...foldersUpTo(parent, first)];
}

// rmdir, never a recursive delete: a folder that holds anything else stays.
function removeEmptyFolders(folders: string[]): void {
  try {
    folders.forEach((folder) => fs.rmdirSync(folder));
  } catch (_) {
    // Something else is in there.
  }
}

export interface DeclaredSetup {
  /** Undefined for the group's own commands. */
  project?: string;
  commands: SetupCommand[];
  /** Its .workler cannot be read. */
  error?: string;
}

/** The setup commands of the usable projects, in file order, then the group's. */
export function declaredSetup(result: GroupCloneResult): DeclaredSetup[] {
  const usable = result.projects.filter((entry) => ['cloned', 'finished', 'present'].includes(entry.status));
  const declared = [...usable.map((entry): string | undefined => entry.path), undefined].map((project): DeclaredSetup => {
    if (project === undefined) {
      return { commands: result.groupSetup };
    }
    try {
      const dir = memberPath(result.root, project);
      // A link in somebody else's repository could name any file here, and a parse error quotes the line it is about.
      if (entryExists(path.join(dir, CONFIG_FILE)) && !fs.lstatSync(path.join(dir, CONFIG_FILE)).isFile()) {
        return { project, commands: [], error: `${CONFIG_FILE} is not a regular file, so its setup commands are not read` };
      }
      return { project, commands: readSetupCommands(dir) };
    } catch (error) {
      return { project, commands: [], error: (error as Error).message };
    }
  });
  return declared.filter((entry) => entry.commands.length > 0 || entry.error !== undefined);
}

export interface SetupRun {
  project?: string;
  status: 'ok' | 'failed' | 'skipped';
  reason?: string;
}

/**
 * Runs `declared` in the projects' own checkouts. A failing command ends its project's commands, not the other
 * projects'; the group's own run only when everything before succeeded (`complete`: every project is there).
 */
export function runDeclaredSetup(
  root: string,
  declared: DeclaredSetup[],
  complete: boolean,
  options: SetupOptions & { onStart?: (project: string | undefined) => void },
): SetupRun[] {
  const runs: SetupRun[] = [];
  const pending: PendingGuard[] = [];
  for (const { project, error } of declared) {
    const named = project === undefined ? {} : { project };
    if (error !== undefined) {
      runs.push({ ...named, status: 'failed', reason: error });
      continue;
    }
    if (project === undefined && (!complete || runs.some((run) => run.status === 'failed'))) {
      runs.push({ status: 'skipped', reason: 'it needs every project to be there and set up' });
      continue;
    }
    options.onStart?.(project);
    const dir = project === undefined ? root : memberPath(root, project);
    try {
      runSetupCommands({ root: dir, path: dir, name: MAIN_WORKSPACE_NAME, main: true, group: { root, workspacePath: root, ...named } }, options, pending);
      runs.push({ ...named, status: 'ok' });
    } catch (failure) {
      runs.push({ ...named, status: 'failed', reason: (failure as Error).message });
    }
  }
  settleGuards(pending, options);
  return runs;
}
