import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { canonicalPath, isBelow, pathsReferToSameLocation } from './fs-utils';
import { INCOMPLETE_ADD_KEY, WORKSPACES_DIR_NAMES } from './constants';

/**
 * For Workler's own read-only checks: never start a repository's file-system monitor helper (a program its config
 * names), and never rewrite its index the way `git status` otherwise may.
 */
export const NO_FSMONITOR = ['--no-optional-locks', '-c', 'core.fsmonitor=false'];

// Set by Git for hooks and aliases, so a Workler started from one would act on the caller's repository instead of
// the one `cwd` names. GIT_CONFIG points `git config` alone at another file, so Workler's reads would miss what fetch sees.
const REPOSITORY_VARIABLES = new Set([
  'GIT_CONFIG',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_QUARANTINE_PATH', 'GIT_IMPLICIT_WORK_TREE', 'GIT_INTERNAL_SUPER_PREFIX',
  'GIT_GRAFT_FILE', 'GIT_SHALLOW_FILE', 'GIT_NO_REPLACE_OBJECTS', 'GIT_REPLACE_REF_BASE',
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

let downloads = true;

/** Runs `use` with Git kept from fetching what a partial clone lacks. GIT_ALLOW_PROTOCOL is for Git before 2.45. */
export function withoutDownloads<T>(use: () => T): T {
  const before = downloads;
  downloads = false;
  try {
    return use();
  } finally {
    downloads = before;
  }
}

function runGit(repo: string | null, args: string[], stdio: 'pipe' | 'quiet' | 'inherit' | 'attached', input?: string): SpawnSyncReturns<string> {
  const stdin = input === undefined ? 'ignore' : 'pipe';
  // cwd, not `git -C`: Git for Windows can treat an 8.3 short path and the
  // long-form cwd as different working trees.
  return spawnSync('git', args, {
    cwd: repo ?? undefined,
    env: { ...withoutRepositoryVariables(process.env), ...(downloads ? {} : { GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' }) },
    encoding: 'utf8',
    input,
    // Node's default is too small for large repositories (ls-files of 500,000 paths passes 64 MiB); ENOBUFS is a failure.
    maxBuffer: 512 * 1024 * 1024,
    stdio: stdio === 'pipe' ? [stdin, 'pipe', 'pipe'] : stdio === 'quiet' ? [stdin, 'pipe', 'ignore'] : stdio === 'attached' ? ['inherit', 'ignore', 'inherit'] : 'inherit',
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

/** Runs a `git config` read and returns its exit status with the output: 1 means the key is not set. */
export function gitConfigRead(repo: string, args: string[]): { status: number | null; stdout: string } {
  const result = runGit(repo, ['config', ...args], 'quiet');
  return { status: result.error ? null : result.status, stdout: result.stdout ?? '' };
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

/**
 * Runs a Git command that may ask for a login: it shares the terminal and shows its progress and errors on stderr. Its
 * stdout is dropped, so Workler's stays readable by scripts. False when Git fails.
 */
export function gitAttached(repo: string | null, args: string[]): boolean {
  return runGit(repo, args, 'attached').status === 0;
}

/** A path-valued local config key exactly as written: --null keeps leading and trailing spaces `gitMaybe` would trim. */
export function gitConfigPath(repo: string, key: string): string | undefined {
  const value = gitMaybeUntrimmed(repo, ['config', '--local', '--null', '--get', key]);
  return value ? value.replace(/\0$/, '') || undefined : undefined;
}

/** The projects `repo` descends from: its recorded `workler.root`, that one's, and so on, nearest first. */
export function recordedRootChain(repo: string): string[] {
  const chain: string[] = [];
  for (let current = repo; chain.length < 32; ) {
    const root = gitConfigPath(current, 'workler.root');
    if (!root || pathsReferToSameLocation(root, current) || chain.some((seen) => pathsReferToSameLocation(seen, root))) {
      break;
    }
    chain.push(root);
    current = root;
  }
  return chain;
}

/** How many objects of the commits `revisions` selects the repository lacks. Replace refs do not count: no clone has them. */
export function missingObjects(repo: string, revisions: string[]): number {
  const listed = git(repo, ['--no-replace-objects', 'rev-list', '--objects', '--quiet', '--missing=print', ...revisions, '--']);
  return listed.split('\n').filter((line) => line.startsWith('?')).length;
}

/** The objects of `shas` the repository lacks. */
export function lackedObjects(repo: string, shas: string[]): Set<string> {
  const answers = shas.length === 0 ? '' : gitMaybeInput(repo, ['cat-file', '--batch-check'], `${shas.join('\n')}\n`) ?? '';
  return new Set(answers.split('\n').filter((line) => line.endsWith(' missing')).map((line) => line.slice(0, -' missing'.length)));
}

/** The remote a partial clone gets its missing objects from, by the repository's own config. Undefined for any other. */
export function promisorRemote(repo: string): string | undefined {
  const own = ['config', '--local', '--includes'];
  const keys = gitMaybe(repo, [...own, '--name-only', '--get-regexp', '^remote\\..*\\.promisor$'])?.split('\n') ?? [];
  const key = keys.find((name) => gitMaybe(repo, [...own, '--bool', '--get', name]) === 'true');
  return key?.slice('remote.'.length, -'.promisor'.length) ?? (gitMaybe(repo, [...own, '--get', 'extensions.partialClone']) || undefined);
}

export function isShallow(repo: string): boolean {
  return gitMaybe(repo, ['rev-parse', '--is-shallow-repository']) === 'true';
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
 * changes hidden by skip-worktree or assume-unchanged, files in the folder of a submodule that is not checked out,
 * linked worktrees, and the same inside every initialized submodule, except `managedPaths` (forward-slash, relative to `repo`) and an empty workspaces folder left by the lock.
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
  if (!add(hiddenChanges(repo)) || !add(unusedSubmoduleFolders(repo, managedPaths)) || !add(linkedWorktrees(repo))) {
    return undefined;
  }
  const modules = submoduleRepositories(repo);
  if (modules === undefined) {
    return undefined;
  }
  for (const module of modules) {
    if (entries.length >= limit) break;
    if (!add(linkedWorktrees(module.gitDir, module.gitDir))) {
      return undefined;
    }
    if (module.path === undefined || module.workTree === undefined) {
      continue;
    }
    const prefix = module.path;
    const managed = managedPaths.flatMap((managed) => (managed.startsWith(`${prefix}/`) ? [managed.slice(prefix.length + 1)] : []));
    if (
      !add(statusLocalData(module.workTree, managed, limit), prefix) ||
      !add(hiddenChanges(module.workTree), prefix) ||
      !add(unusedSubmoduleFolders(module.workTree, managed), prefix)
    ) {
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
// `hash-object --stdin-paths` reads one path per line and unquotes one that starts with a double quote.
function unsafeForStdinPaths(file: string): boolean {
  return /[\r\n]/.test(file) || file.startsWith('"');
}

// True when a folder on the way to `file` holds an entry whose name is not UTF-8 but decodes to that part of `file`,
// as Git's output did: the entry may be `file` under its real bytes.
function undecodableOnPath(repo: string, file: string): boolean {
  let dir = repo;
  for (const part of file.split('/')) {
    if (part.includes('\uFFFD')) {
      let names: Buffer[];
      try {
        names = fs.readdirSync(dir, { encoding: 'buffer' });
      } catch (_) {
        return false;
      }
      if (names.some((name) => name.toString('utf8') === part && !name.equals(Buffer.from(part, 'utf8')))) {
        return true;
      }
    }
    dir = path.join(dir, part);
  }
  return false;
}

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
  // Git compares the executable bit unless core.fileMode is off (the default on Windows).
  const fileModes = flagged.length > 0 && process.platform !== 'win32' && gitMaybe(repo, ['config', '--bool', 'core.fileMode']) !== 'false';
  for (const entry of flagged) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(repo, ...entry.path.split('/')));
    } catch (error) {
      // Only a file that is really gone is missing. An unreadable folder hides the file, and a name that is not UTF-8
      // comes back from Git with U+FFFD and cannot be looked up: unknown.
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'ENOENT' || code === 'ENOTDIR') && !undecodableOnPath(repo, entry.path)) {
        continue;
      }
      return undefined;
    }
    if (fileModes && stat.isFile() && (entry.mode === '100755') !== ((stat.mode & 0o100) !== 0)) {
      entries.push({ path: entry.path, kind: 'hidden' });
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
  // --stdin-paths applies the path's clean filters (line endings, LFS), as `git add` would. It reads one path per
  // line, so a name holding a line break is hashed on its own, as an argument.
  const batch = files.filter((file) => !unsafeForStdinPaths(file.path));
  if (batch.length > 0) {
    const hashes = gitMaybeInput(repo, [...NO_FSMONITOR, 'hash-object', '--stdin-paths'], batch.map((file) => file.path).join('\n') + '\n');
    if (hashes === undefined) {
      return undefined;
    }
    const lines = hashes.split('\n');
    batch.forEach((file, index) => {
      if (lines[index] !== file.oid) entries.push({ path: file.path, kind: 'hidden' });
    });
  }
  for (const file of files.filter((candidate) => unsafeForStdinPaths(candidate.path))) {
    const hash = gitMaybe(repo, [...NO_FSMONITOR, 'hash-object', '--', file.path]);
    if (hash === undefined) {
      return undefined;
    }
    if (hash !== file.oid) entries.push({ path: file.path, kind: 'hidden' });
  }
  return entries;
}

// `git status` never looks into the folder of a submodule that is not checked out.
function unusedSubmoduleFolders(repo: string, managedPaths: readonly string[]): LocalDataEntry[] | undefined {
  const entries: LocalDataEntry[] = [];
  const links = submodulePaths(repo);
  if (links === undefined) {
    return undefined;
  }
  for (const link of links) {
    const dir = path.join(repo, ...link.split('/'));
    let used: boolean;
    try {
      if (!fs.lstatSync(dir).isDirectory()) {
        // `git status` shows a file or link in its place, except under a hiding index flag.
        if (!isManagedEntry(repo, link, false, managedPaths)) entries.push({ path: link, kind: 'hidden' });
        continue;
      }
      used = holdsFiles(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code === 'ENOENT' || code === 'ENOTDIR') && !undecodableOnPath(repo, link)) continue;
      return undefined;
    }
    if (used && !isGitTopLevel(dir) && !isManagedEntry(repo, link, true, managedPaths)) {
      entries.push({ path: `${link}/`, kind: 'untracked' });
    }
  }
  return entries;
}

// Empty folders are no data, as for `git status`.
function holdsFiles(dir: string): boolean {
  return fs.readdirSync(dir, { withFileTypes: true }).some((entry) => !entry.isDirectory() || holdsFiles(path.join(dir, entry.name)));
}

// Forward-slash paths of the submodules in the index. Undefined when Git fails.
function submodulePaths(workTree: string): string[] | undefined {
  const listed = gitMaybeUntrimmed(workTree, [...NO_FSMONITOR, 'ls-files', '-s', '-z']);
  return listed?.split('\0').flatMap((entry) => /^160000 [0-9a-f]+ \d\t([\s\S]+)$/.exec(entry)?.[1] ?? []);
}

// Linked `git worktree`s keep their HEAD and index inside the repository's Git folder, so deleting it breaks them. Only
// one Git marks prunable (its folder is gone and it is not locked, as one on an unmounted drive would be) holds nothing.
function linkedWorktrees(cwd: string, gitDir?: string): LocalDataEntry[] | undefined {
  const base = [...NO_FSMONITOR, ...(gitDir === undefined ? [] : gitDirOnly(gitDir)), 'worktree', 'list', '--porcelain'];
  // -z (Git 2.36) keeps a path with a line break whole; older Git only has lines.
  const nul = gitMaybeUntrimmed(cwd, [...base, '-z']);
  const listed = nul ?? gitMaybeUntrimmed(cwd, base);
  if (listed === undefined) {
    return undefined;
  }
  const records: string[][] = [[]];
  for (const field of listed.split(nul === undefined ? /\r?\n/ : '\0')) {
    if (field === '') {
      records.push([]);
    } else {
      records[records.length - 1].push(field);
    }
  }
  // Line mode cannot tell a field from a path holding a line break, so there nothing is taken as prunable.
  return records
    .filter((record) => record.length > 0)
    .slice(1)
    .filter((record) => nul === undefined || !record.some((field) => field === 'prunable' || field.startsWith('prunable ')))
    .map((record) => ({ path: (record.find((field) => field.startsWith('worktree ')) ?? 'worktree ?').slice('worktree '.length), kind: 'worktree' as const }));
}

/**
 * Global options for a command on a submodule's Git folder alone. --work-tree overrides the folder's core.worktree,
 * which still names the old place after `git rm` of the submodule; Git refuses to start when it cannot chdir there.
 */
export function gitDirOnly(gitDir: string): string[] {
  return [`--git-dir=${gitDir}`, `--work-tree=${gitDir}`];
}

/** A submodule's repository inside a clone, and its checked-out work tree when there is one. */
export interface SubmoduleRepository {
  gitDir: string;
  /** Forward-slash path of the work tree relative to the clone, when it is checked out there. */
  path?: string;
  workTree?: string;
}

/**
 * Every submodule repository of `repo`, nested ones included: those in a `.git/modules` folder (also ones `git
 * submodule deinit` left without a work tree) and checked-out ones that keep their own `.git` folder. Undefined when
 * a folder or Git cannot be read.
 */
export function submoduleRepositories(repoInput: string): SubmoduleRepository[] | undefined {
  // Canonical, like the Git folders Git reports, so relative paths never climb out through a symlinked /tmp.
  const repo = canonicalPath(repoInput);
  const gitDir = gitMaybe(repo, ['rev-parse', '--absolute-git-dir']);
  if (gitDir === undefined) {
    return undefined;
  }
  const found: SubmoduleRepository[] = [];
  const seen = new Set<string>();
  const record = (module: SubmoduleRepository): boolean => {
    const key = canonicalPath(module.gitDir);
    if (seen.has(key)) return false;
    seen.add(key);
    found.push(module);
    return true;
  };
  const visitModules = (dir: string): boolean => {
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
        if (!visitModules(candidate)) return false;
        continue;
      }
      const module = { gitDir: candidate, ...submoduleWorkTree(repo, candidate) };
      if (record(module) && !visitRepository(module.workTree, candidate)) return false;
    }
    return true;
  };
  // Gitlinks whose folder holds its own .git directory (cloned in place, or by Git before 1.7.8) are in no modules folder.
  const visitEmbedded = (workTree: string): boolean => {
    const links = submodulePaths(workTree);
    if (links === undefined) {
      return false;
    }
    for (const link of links) {
      const moduleTree = path.join(workTree, ...link.split('/'));
      let dotGit: fs.Stats;
      try {
        dotGit = fs.lstatSync(path.join(moduleTree, '.git'));
      } catch (_) {
        continue;
      }
      // A .git file names the Git folder: usually one in a modules folder (already seen), or one elsewhere
      // (`clone --separate-git-dir`), whose work tree still holds files the workspace deletes.
      const moduleGitDir = dotGit.isDirectory() ? path.join(moduleTree, '.git') : gitMaybe(moduleTree, ['rev-parse', '--absolute-git-dir']);
      if (moduleGitDir === undefined) {
        return false;
      }
      const relative = path.relative(repo, moduleTree);
      const module = { gitDir: moduleGitDir, path: relative.split(path.sep).join('/'), workTree: moduleTree };
      if (record(module) && !visitRepository(moduleTree, moduleGitDir)) return false;
    }
    return true;
  };
  const visitRepository = (workTree: string | undefined, repositoryGitDir: string): boolean =>
    visitModules(path.join(repositoryGitDir, 'modules')) && (workTree === undefined || visitEmbedded(workTree));
  return visitRepository(repo, gitDir) ? found : undefined;
}

function submoduleWorkTree(repo: string, gitDir: string): { path?: string; workTree?: string } {
  const configured = gitMaybeUntrimmed(null, ['config', '--file', path.join(gitDir, 'config'), '--null', '--get', 'core.worktree'])?.replace(/\0$/, '');
  if (!configured) {
    return {};
  }
  const workTree = canonicalPath(path.resolve(gitDir, configured));
  const relative = path.relative(repo, workTree);
  // The checkout there must be this repository's, not another one that took its place.
  if (relative === '' || !isBelow(relative) || !fs.existsSync(path.join(workTree, '.git')) ||
      !pathsReferToSameLocation(gitMaybe(workTree, ['rev-parse', '--absolute-git-dir']) ?? '', gitDir)) {
    return {};
  }
  return { path: relative.split(path.sep).join('/'), workTree };
}

/** An `add` that never finished checking out and marking this clone (Ctrl-C during the clone, say). */
export function isIncompleteAdd(repo: string): boolean {
  return gitMaybe(repo, ['config', '--local', '--get', INCOMPLETE_ADD_KEY]) === 'true';
}

/**
 * gitWorkTreeLocalData for `remove`. A clone whose `add` was interrupted before Git wrote its index (Git writes it when
 * the checkout ends) is compared with HEAD directly, without writing an index: a tracked file counts while it is
 * missing, equal to HEAD or a prefix of it (the file the checkout was writing); anything else is local data.
 */
export function removableLocalData(repo: string, managedPaths: readonly string[], limit: number): LocalDataEntry[] | undefined {
  if (!isIncompleteAdd(repo) || fs.existsSync(path.join(repo, '.git', 'index'))) {
    return gitWorkTreeLocalData(repo, managedPaths, limit);
  }
  const entries = incompleteCloneLocalData(repo, managedPaths);
  const worktrees = linkedWorktrees(repo);
  return entries === undefined || worktrees === undefined ? undefined : [...entries, ...worktrees].slice(0, limit);
}

/**
 * For a clone without an index: entries that are not a file of HEAD, or the start of one. `anyPartial`: any number of
 * files may be cut short, as after a full disk; otherwise only the newest.
 */
export function incompleteCloneLocalData(repo: string, managedPaths: readonly string[], anyPartial = false): LocalDataEntry[] | undefined {
  // HEAD is unborn when the clone stopped before its fetch finished; then nothing is tracked yet.
  const tree = gitMaybe(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']) === undefined ? '' : gitMaybeUntrimmed(repo, ['ls-tree', '-r', '-z', 'HEAD']);
  // Without an index every file is "other"; no --exclude-standard, so ignored files are listed too.
  const others = gitMaybeUntrimmed(repo, [...NO_FSMONITOR, 'ls-files', '-z', '--others']);
  if (tree === undefined || others === undefined) {
    return undefined;
  }
  const tracked = new Map<string, { mode: string; oid: string }>();
  for (const record of tree.split('\0')) {
    const match = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
    if (match !== null) tracked.set(match[3], { mode: match[1], oid: match[2] });
  }
  const entries: LocalDataEntry[] = [];
  const toHash: { path: string; oid: string; mode: string }[] = [];
  const fileModes = process.platform !== 'win32' && gitMaybe(repo, ['config', '--bool', 'core.fileMode']) !== 'false';
  for (const file of others.split('\0').filter(Boolean)) {
    if (isUnderManagedPath(file, managedPaths)) continue;
    const head = tracked.get(file);
    if (head === undefined) {
      entries.push({ path: file, kind: 'untracked' });
    } else if (head.mode === '120000') {
      // A regular file where HEAD has a link is data too (or Windows with core.symlinks off, where both read the same).
      const entry = path.join(repo, ...file.split('/'));
      const content = fs.lstatSync(entry).isSymbolicLink() ? Buffer.from(fs.readlinkSync(entry)) : fs.readFileSync(entry);
      if (!sameAsBlob(repo, content, head.oid)) entries.push({ path: file, kind: 'uncommitted' });
    } else if (!fs.lstatSync(path.join(repo, ...file.split('/'))).isFile() ||
        (fileModes && (head.mode === '100755') !== ((fs.lstatSync(path.join(repo, ...file.split('/'))).mode & 0o100) !== 0))) {
      // A link or folder where HEAD has a file was not written by the checkout.
      entries.push({ path: file, kind: 'uncommitted' });
    } else {
      toHash.push({ path: file, oid: head.oid, mode: head.mode });
    }
  }
  const batch = toHash.filter((file) => !unsafeForStdinPaths(file.path));
  const hashes = batch.length === 0 ? '' : gitMaybeInput(repo, [...NO_FSMONITOR, 'hash-object', '--stdin-paths'], batch.map((file) => file.path).join('\n') + '\n');
  if (hashes === undefined) {
    return undefined;
  }
  const lines = hashes.split('\n');
  const differing = batch.filter((file, index) => lines[index] !== file.oid);
  for (const file of toHash.filter((candidate) => unsafeForStdinPaths(candidate.path))) {
    const hash = gitMaybe(repo, [...NO_FSMONITOR, 'hash-object', '--', file.path]);
    if (hash === undefined) {
      return undefined;
    }
    if (hash !== file.oid) differing.push(file);
  }
  // Git writes one file at a time, so only one can be half-written: the newest. Any other short file was edited.
  const partial: { path: string; mtime: number }[] = [];
  for (const file of differing) {
    const entry = path.join(repo, ...file.path.split('/'));
    let content: Buffer;
    try {
      content = fs.readFileSync(entry);
    } catch (_) {
      return undefined;
    }
    if (!sameAsBlob(repo, content, file.oid, true)) {
      entries.push({ path: file.path, kind: 'uncommitted' });
    } else if (!sameAsBlob(repo, content, file.oid)) {
      partial.push({ path: file.path, mtime: fs.statSync(entry).mtimeMs });
    }
  }
  if (anyPartial) {
    return entries;
  }
  partial.sort((left, right) => right.mtime - left.mtime);
  entries.push(...partial.slice(1).map((file) => ({ path: file.path, kind: 'uncommitted' as const })));
  return entries;
}

// `prefix`: also true while `content` is the start of the blob, as a file Git was still writing is.
function sameAsBlob(repo: string, content: Buffer, oid: string, prefix = false): boolean {
  const blob = spawnSync('git', ['cat-file', 'blob', oid], {
    cwd: repo, env: withoutRepositoryVariables(process.env), maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (blob.status !== 0 || !Buffer.isBuffer(blob.stdout)) {
    return false;
  }
  return prefix ? content.length <= blob.stdout.length && blob.stdout.subarray(0, content.length).equals(content) : blob.stdout.equals(content);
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

/** For text that is shown unquoted: a .workler line or command from somebody else. Tabs stay. */
export function escapeControls(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (char) => (char === '\t' ? char : `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`));
}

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
