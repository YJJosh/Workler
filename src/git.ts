import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { pathsReferToSameLocation } from './fs-utils';
import { INCOMPLETE_ADD_KEY, WORKSPACES_DIR_NAMES } from './constants';

/** For Workler's own read-only status checks: never start a repository's file-system monitor helper, a program its config names. */
export const NO_FSMONITOR = ['-c', 'core.fsmonitor=false'];

// Set by Git for hooks and aliases, so a Workler started from one would act on the caller's repository instead of
// the one `cwd` names.
const REPOSITORY_VARIABLES = new Set([
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INTERNAL_SUPER_PREFIX',
]);

/** `env` without the variables that point Git at a particular repository. */
export function withoutRepositoryVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (!REPOSITORY_VARIABLES.has(process.platform === 'win32' ? name.toUpperCase() : name)) {
      result[name] = value;
    }
  }
  return result;
}

function runGit(repo: string | null, args: string[], stdio: 'pipe' | 'quiet' | 'inherit', input?: string): SpawnSyncReturns<string> {
  const stdin = input === undefined ? 'ignore' : 'pipe';
  // cwd, not `git -C`: Git for Windows can treat an 8.3 short path and the
  // long-form cwd as different working trees.
  return spawnSync('git', args, {
    cwd: repo ?? undefined,
    env: withoutRepositoryVariables(process.env),
    encoding: 'utf8',
    input,
    // Node's default is too small for large repositories; ENOBUFS is a failure.
    maxBuffer: 64 * 1024 * 1024,
    stdio: stdio === 'pipe' ? [stdin, 'pipe', 'pipe'] : stdio === 'quiet' ? [stdin, 'pipe', 'ignore'] : 'inherit',
  });
}

function gitProcessFailure(result: SpawnSyncReturns<string>): string | undefined {
  if (result.error) {
    return result.error.message;
  }
  if (result.signal) {
    return `terminated by signal ${result.signal}`;
  }
  return undefined;
}

/** `config`: `-c` settings for this call only, left out of the error message. */
export function git(repo: string | null, args: string[], config: Record<string, string> = {}): string {
  const overrides = Object.entries(config).flatMap(([key, value]) => ['-c', `${key}=${value}`]);
  const result = runGit(repo, [...overrides, ...args], 'pipe');

  if (result.status !== 0) {
    const processFailure = gitProcessFailure(result);
    const stderr = result.stderr?.trim() ?? '';
    const stdout = result.stdout?.trim() ?? '';
    const detail = processFailure || stderr || stdout;
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }

  return result.stdout?.trim() ?? '';
}

/** Undefined only when git fails; empty output is ''. */
export function gitMaybe(repo: string | null, args: string[]): string | undefined {
  const result = runGit(repo, args, 'quiet');
  if (result.status !== 0) {
    return undefined;
  }
  return result.stdout?.trim() ?? '';
}

/** For `-z` output, where edge whitespace belongs to a value (`" leading.txt"`). */
export function gitMaybeUntrimmed(repo: string | null, args: string[]): string | undefined {
  const result = runGit(repo, args, 'quiet');
  if (result.status !== 0) {
    return undefined;
  }
  return result.stdout ?? '';
}

/** Like gitMaybe, with `input` on stdin. */
export function gitMaybeInput(repo: string | null, args: string[], input: string): string | undefined {
  const result = runGit(repo, args, 'quiet', input);
  if (result.status !== 0) {
    return undefined;
  }
  return result.stdout?.trim() ?? '';
}

// `git config --unset-all` exits 5 when the key is already absent. Any other
// failure (stale config.lock, read-only config) must surface.
export function gitConfigUnset(repo: string, key: string): void {
  const args = ['config', '--local', '--unset-all', key];
  const result = runGit(repo, args, 'pipe');
  if (result.status !== 0 && result.status !== 5) {
    const detail = gitProcessFailure(result) || (result.stderr?.trim() ?? '');
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

export function gitInherit(repo: string | null, args: string[]): void {
  const result = runGit(repo, args, 'inherit');
  if (result.status !== 0) {
    const detail = gitProcessFailure(result);
    throw new Error(`git ${args.join(' ')} failed${detail ? `: ${detail}` : ''}`);
  }
}

/** The projects `repo` descends from: its recorded `workler.root`, that one's, and so on, nearest first. */
export function recordedRootChain(repo: string): string[] {
  const chain: string[] = [];
  for (let current = repo; chain.length < 32; ) {
    const root = gitMaybe(current, ['config', '--local', '--get', 'workler.root']);
    if (!root || pathsReferToSameLocation(root, current) || chain.some((seen) => pathsReferToSameLocation(seen, root))) {
      break;
    }
    chain.push(root);
    current = root;
  }
  return chain;
}

export function localBranchExists(repo: string, branch: string): boolean {
  // --quiet prints nothing, so success is '' and failure is undefined.
  return gitMaybe(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]) !== undefined;
}

export function gitBranch(repo: string): string {
  const branch = gitMaybe(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) {
    return '?';
  }
  if (branch !== 'HEAD') {
    return branch;
  }
  return gitMaybe(repo, ['rev-parse', '--short', 'HEAD']) || 'detached';
}

export function isGitRepo(dir: string): boolean {
  const detected = gitMaybe(dir, ['rev-parse', '--is-inside-work-tree']);
  if (detected === 'true') return true;

  // Git for Windows sometimes rejects `rev-parse` when a path has long and 8.3
  // forms. Mutating paths run a real Git command next, which reports a broken repo.
  return fs.existsSync(path.join(dir, '.git'));
}

export function ensureGitRepo(dir: string, command: string): void {
  if (!isGitRepo(dir)) {
    throw new Error(`workler ${command} needs a git repository`);
  }
}

export function findGitTopLevel(start: string): string | undefined {
  // Only the line break is Git's: a folder name may end in a space.
  const topLevel = gitMaybeUntrimmed(start, ['rev-parse', '--show-toplevel'])?.replace(/\r?\n$/, '');
  return topLevel ? path.resolve(topLevel) : undefined;
}

export function isGitTopLevel(dir: string): boolean {
  const topLevel = findGitTopLevel(dir);
  return topLevel !== undefined && pathsReferToSameLocation(topLevel, dir);
}

/** A .git directory, not a linked `git worktree`'s file. Filesystem only: `git rev-parse` would answer for an enclosing repo. */
export function hasIndependentGitDirectory(repo: string): boolean {
  try {
    return fs.lstatSync(path.join(repo, '.git')).isDirectory();
  } catch (_) {
    return false;
  }
}

export function gitInfoExcludePath(repo: string): string {
  // --git-path output is relative to git's cwd, which is `repo`.
  return path.resolve(repo, git(repo, ['rev-parse', '--git-path', 'info/exclude']));
}

export function isGitWorkTreeClean(repo: string): boolean {
  // For add's "uncommitted changes" warning. An untracked workspaces folder holds the lock, unexcluded before `init`;
  // --untracked-files=normal and the prefix match cover status.showUntrackedFiles=all. A Git failure is not clean.
  const status = gitMaybe(repo, [...NO_FSMONITOR, 'status', '--porcelain', '--untracked-files=normal']);
  return status !== undefined && status.split('\n').every((line) => line === '' || WORKSPACES_DIR_NAMES.some((name) => line.startsWith(`?? ${name}/`)));
}

/**
 * An entry deletion would destroy, in Git's spelling (a folder ends in `/`). `hidden`: a tracked file whose content
 * differs from the index while skip-worktree or assume-unchanged hides it from `git status`. `worktree`: a linked
 * `git worktree` whose metadata lives in this clone.
 */
export interface LocalDataEntry {
  path: string;
  kind: 'uncommitted' | 'untracked' | 'ignored' | 'hidden' | 'worktree';
}


/**
 * Remove's data-loss guard: tracked/staged changes and untracked or ignored entries (a hand-made .env counts),
 * changes hidden by skip-worktree or assume-unchanged, linked worktrees, and the same inside every initialized
 * submodule, except `managedPaths` (forward-slash, relative to `repo`) and an empty workspaces folder left by the lock.
 * Stops after `limit` entries. Undefined when Git fails, which must never read as clean.
 */
export function gitWorkTreeLocalData(repo: string, managedPaths: readonly string[] = [], limit = Infinity): LocalDataEntry[] | undefined {
  const entries: LocalDataEntry[] = [];
  const add = (found: LocalDataEntry[] | undefined, prefix = ''): boolean => {
    if (found === undefined) {
      return false;
    }
    for (const entry of found) {
      if (entries.length >= limit) break;
      entries.push(prefix === '' ? entry : { ...entry, path: `${prefix}/${entry.path}` });
    }
    return true;
  };
  if (!add(statusLocalData(repo, managedPaths, limit)) || entries.length >= limit) {
    return entries.length >= limit ? entries : undefined;
  }
  if (!add(hiddenChanges(repo)) || !add(linkedWorktrees(repo))) {
    return undefined;
  }
  const modules = submoduleWorkTrees(repo);
  if (modules === undefined) {
    return undefined;
  }
  for (const module of modules) {
    if (entries.length >= limit) break;
    const managed = managedPaths.flatMap((managed) => {
      const below = managed.startsWith(`${module.path}/`) ? managed.slice(module.path.length + 1) : undefined;
      return below === undefined ? [] : [below];
    });
    if (!add(statusLocalData(module.workTree, managed, limit), module.path) || !add(hiddenChanges(module.workTree), module.path)) {
      return undefined;
    }
  }
  return entries;
}

function statusLocalData(repo: string, managedPaths: readonly string[], limit: number): LocalDataEntry[] | undefined {
  // -z: one NUL-terminated record per path, never quoted, whatever the name. The explicit untracked and submodule
  // modes override status.showUntrackedFiles=no (which Git rejects with --ignored) and a .gitmodules `ignore = all`.
  const result = runGit(
    repo,
    [...NO_FSMONITOR, 'status', '--porcelain', '-z', '--ignored=matching', '--untracked-files=normal', '--ignore-submodules=none'],
    'quiet',
  );
  if (result.status !== 0 || gitProcessFailure(result) !== undefined) {
    return undefined;
  }
  const records = (result.stdout ?? '').split('\0');
  const entries: LocalDataEntry[] = [];
  for (let i = 0; i < records.length && entries.length < limit; i += 1) {
    const record = records[i];
    if (record === '') {
      continue;
    }
    const code = record.slice(0, 2);
    if (code !== '??' && code !== '!!') {
      entries.push({ path: record.slice(3), kind: 'uncommitted' });
      // A rename or copy is followed by a record holding the old name.
      if (code.includes('R') || code.includes('C')) {
        i += 1;
      }
      continue;
    }
    const kind = code === '??' ? 'untracked' : 'ignored';
    const isDirectory = record.endsWith('/');
    const entryPath = isDirectory ? record.slice(3, -1) : record.slice(3);
    if (WORKSPACES_DIR_NAMES.includes(entryPath)) {
      // Git lists an excluded directory without looking inside. A link there is the user's, not the lock's folder.
      if (!isDirectory || !isEmptyRealDirectory(path.join(repo, entryPath))) {
        entries.push({ path: record.slice(3), kind });
      }
      continue;
    }
    if (!isManagedEntry(repo, entryPath, isDirectory, managedPaths)) {
      entries.push({ path: record.slice(3), kind });
    }
  }
  return entries;
}

// `git status` skips index entries flagged skip-worktree (S) or assume-unchanged (lowercase tag), so compare those
// files with their index blobs directly. A missing file is a sparse checkout or a deletion, which loses nothing.
function hiddenChanges(repo: string): LocalDataEntry[] | undefined {
  const listed = gitMaybeUntrimmed(repo, [...NO_FSMONITOR, 'ls-files', '-v', '-s', '-z']);
  if (listed === undefined) {
    return undefined;
  }
  const flagged: { path: string; mode: string; oid: string }[] = [];
  for (const record of listed.split('\0')) {
    const match = /^(\S) (\d+) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(record);
    if (match === null || !(match[1] === 'S' || /[a-z]/.test(match[1])) || match[2] === '160000') {
      continue;
    }
    flagged.push({ path: match[4], mode: match[2], oid: match[3] });
  }
  const entries: LocalDataEntry[] = [];
  const files: typeof flagged = [];
  for (const entry of flagged) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(repo, ...entry.path.split('/')));
    } catch (_) {
      continue;
    }
    if (entry.mode === '120000') {
      const same = stat.isSymbolicLink() && gitMaybeInput(repo, [...NO_FSMONITOR, 'hash-object', '--stdin'], fs.readlinkSync(path.join(repo, ...entry.path.split('/')))) === entry.oid;
      if (!same) entries.push({ path: entry.path, kind: 'hidden' });
    } else if (!stat.isFile()) {
      entries.push({ path: entry.path, kind: 'hidden' });
    } else {
      files.push(entry);
    }
  }
  if (files.length > 0) {
    // --stdin-paths applies the path's clean filters (line endings, LFS), as `git add` would.
    const hashes = gitMaybeInput(repo, [...NO_FSMONITOR, 'hash-object', '--stdin-paths'], files.map((file) => file.path).join('\n') + '\n');
    if (hashes === undefined) {
      return undefined;
    }
    const lines = hashes.split('\n');
    files.forEach((file, index) => {
      if (lines[index] !== file.oid) entries.push({ path: file.path, kind: 'hidden' });
    });
  }
  return entries;
}

// Linked `git worktree`s keep their HEAD and index inside this clone's .git, so deleting it breaks them. Only one Git
// marks prunable (its folder is gone and it is not locked, as one on an unmounted drive would be) holds nothing.
function linkedWorktrees(repo: string): LocalDataEntry[] | undefined {
  // Not -z, which needs Git 2.36; records end with a blank line. Before 2.31 nothing is marked prunable, which only
  // makes this stricter.
  const listed = gitMaybeUntrimmed(repo, [...NO_FSMONITOR, 'worktree', 'list', '--porcelain']);
  if (listed === undefined) {
    return undefined;
  }
  const records: string[][] = [[]];
  for (const field of listed.split(/\r?\n/)) {
    if (field === '') {
      records.push([]);
    } else {
      records[records.length - 1].push(field);
    }
  }
  return records
    .filter((record) => record.length > 0)
    .slice(1)
    .filter((record) => !record.some((field) => field === 'prunable' || field.startsWith('prunable ')))
    .map((record) => ({ path: (record.find((field) => field.startsWith('worktree ')) ?? 'worktree ?').slice('worktree '.length), kind: 'worktree' as const }));
}

/** A submodule's repository inside a clone's `.git/modules`, and its checked-out work tree when there is one. */
export interface SubmoduleRepository {
  gitDir: string;
  /** Forward-slash path of the work tree relative to the clone, when it is checked out there. */
  path?: string;
  workTree?: string;
}

/**
 * Every submodule repository under `repo`'s `.git/modules`, nested ones included, also those `git submodule deinit`
 * left without a work tree. Undefined when the folder cannot be read.
 */
export function submoduleRepositories(repo: string): SubmoduleRepository[] | undefined {
  const gitDir = gitMaybe(repo, ['rev-parse', '--absolute-git-dir']);
  if (gitDir === undefined) {
    return undefined;
  }
  const found: SubmoduleRepository[] = [];
  const visit = (dir: string): boolean => {
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    for (const entry of names) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(dir, entry.name);
      // A submodule name may hold slashes, so a folder without HEAD is a level of its name.
      if (!fs.existsSync(path.join(candidate, 'HEAD'))) {
        if (!visit(candidate)) return false;
        continue;
      }
      found.push({ gitDir: candidate, ...submoduleWorkTree(repo, candidate) });
      if (!visit(path.join(candidate, 'modules'))) return false;
    }
    return true;
  };
  return visit(path.join(gitDir, 'modules')) ? found : undefined;
}

function submoduleWorkTree(repo: string, gitDir: string): { path?: string; workTree?: string } {
  const configured = gitMaybe(null, ['config', '--file', path.join(gitDir, 'config'), '--get', 'core.worktree']);
  if (!configured) {
    return {};
  }
  const workTree = path.resolve(gitDir, configured);
  const relative = path.relative(repo, workTree);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(path.join(workTree, '.git'))) {
    return {};
  }
  return { path: relative.split(path.sep).join('/'), workTree };
}

function submoduleWorkTrees(repo: string): { path: string; workTree: string }[] | undefined {
  return submoduleRepositories(repo)?.flatMap((module) =>
    module.path !== undefined && module.workTree !== undefined ? [{ path: module.path, workTree: module.workTree }] : [],
  );
}

/** An `add` that never finished checking out and marking this clone (Ctrl-C during the clone, say). */
export function isIncompleteAdd(repo: string): boolean {
  return gitMaybe(repo, ['config', '--local', '--get', INCOMPLETE_ADD_KEY]) === 'true';
}

/**
 * gitWorkTreeLocalData for `remove`. A clone whose `add` was interrupted before Git wrote its index (Git writes it when
 * the checkout ends) holds only what that checkout wrote, possibly one file half-written: its tracked paths do not
 * count, files the checkout never makes (untracked, ignored) still do.
 */
export function removableLocalData(repo: string, managedPaths: readonly string[], limit: number): LocalDataEntry[] | undefined {
  const index = path.join(repo, '.git', 'index');
  if (!isIncompleteAdd(repo) || fs.existsSync(index)) {
    return gitWorkTreeLocalData(repo, managedPaths, limit);
  }
  // Without an index every file reads as a staged deletion plus an untracked copy; read HEAD's tree for this check,
  // then drop it again so the clone stays as the interrupted add left it.
  if (gitMaybe(repo, ['read-tree', 'HEAD']) === undefined) {
    return gitWorkTreeLocalData(repo, managedPaths, limit);
  }
  try {
    return gitWorkTreeLocalData(repo, managedPaths)?.filter((entry) => entry.kind !== 'uncommitted').slice(0, limit);
  } finally {
    fs.rmSync(index, { force: true });
  }
}

export function isGitWorkTreeFreeOfLocalData(repo: string, managedPaths: readonly string[] = []): boolean {
  const entries = gitWorkTreeLocalData(repo, managedPaths, 1);
  return entries !== undefined && entries.length === 0;
}

/** Entries a refusal lists. Fetch one more to know whether there are more. */
export const LOCAL_DATA_SHOWN = 10;

const LOCAL_DATA_LABELS: Record<LocalDataEntry['kind'], string> = {
  uncommitted: 'uncommitted',
  untracked: 'untracked',
  ignored: 'ignored',
  hidden: 'uncommitted (hidden by skip-worktree or assume-unchanged)',
  worktree: 'linked git worktree',
};

export function describeLocalData(entries: readonly LocalDataEntry[] | undefined): string[] {
  if (entries === undefined) {
    return ['(git status failed, so Workler cannot tell what is there)'];
  }
  const lines = entries.slice(0, LOCAL_DATA_SHOWN).map((entry) => `${LOCAL_DATA_LABELS[entry.kind]}: ${displayPath(entry.path)}`);
  if (entries.length > LOCAL_DATA_SHOWN) {
    lines.push('... and more (git status --ignored lists everything)');
  }
  return lines;
}

// git status -z and readdir return names verbatim: a newline, terminal escape or bidi control could forge or
// reorder message text, so such names get C-style escapes, the way git quotes paths.
const UNSAFE_IN_DISPLAY = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}"\\]/u;

export function displayPath(path: string): string {
  if (!UNSAFE_IN_DISPLAY.test(path)) {
    return path;
  }
  let quoted = '"';
  for (const char of path) {
    if (char === '"' || char === '\\') {
      quoted += `\\${char}`;
    } else if (char === '\n') {
      quoted += '\\n';
    } else if (char === '\t') {
      quoted += '\\t';
    } else if (char === '\r') {
      quoted += '\\r';
    } else if (UNSAFE_IN_DISPLAY.test(char)) {
      const code = char.codePointAt(0) ?? 0;
      quoted += code <= 0xff ? `\\x${code.toString(16).padStart(2, '0')}` : `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      quoted += char;
    }
  }
  return `${quoted}"`;
}

function isUnderManagedPath(entryPath: string, managedPaths: readonly string[]): boolean {
  return managedPaths.some((managed) => entryPath === managed || entryPath.startsWith(`${managed}/`));
}

// Git folds an untracked directory into one record, so a folder above a managed path
// (`config/` holding `config/local.json`) is managed only when everything inside it is.
function isManagedEntry(repo: string, entryPath: string, isDirectory: boolean, managedPaths: readonly string[]): boolean {
  if (isUnderManagedPath(entryPath, managedPaths)) {
    return true;
  }
  if (!isDirectory || !managedPaths.some((managed) => managed.startsWith(`${entryPath}/`))) {
    return false;
  }
  return holdsOnlyManagedPaths(path.join(repo, ...entryPath.split('/')), entryPath, managedPaths);
}

function holdsOnlyManagedPaths(dir: string, relative: string, managedPaths: readonly string[]): boolean {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return false;
  }
  return entries.every((entry) => {
    const entryPath = `${relative}/${entry.name}`;
    if (isUnderManagedPath(entryPath, managedPaths)) {
      return true;
    }
    return (
      entry.isDirectory() &&
      managedPaths.some((managed) => managed.startsWith(`${entryPath}/`)) &&
      holdsOnlyManagedPaths(path.join(dir, entry.name), entryPath, managedPaths)
    );
  });
}

function isEmptyRealDirectory(dir: string): boolean {
  try {
    return fs.lstatSync(dir).isDirectory() && fs.readdirSync(dir).length === 0;
  } catch (_) {
    return false;
  }
}
