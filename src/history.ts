import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalPath, pathsReferToSameLocation } from './fs-utils';
import { displayPath, gitDirOnly, submoduleRepositories, type SubmoduleRepository } from './git';
import { memberPath, sourceBrokenReason } from './groups';
import { INCOMPLETE_ADD, TARGET_MISSING } from './multi-git';
import type { SyncTarget } from './multi-git';

/** Commit preservation, NOT working-tree cleanliness or a backup guarantee. */
export interface HistoryAssessment {
  state: 'safe' | 'unsafe' | 'unknown';
  /** Exact count of commits not preserved in the source. */
  unpreservedCount?: number;
  /** At most five full commit IDs, as examples. */
  commits?: string[];
  reason?: string;
  /** Set when the commits are in a submodule (its path, or its name under .git/modules) and on none of its remote-tracking branches. */
  submodule?: string;
  /** True when every unpreserved commit is on the upstream of the source's current branch, so fast-forwarding it preserves them. */
  onSourceRemotes?: boolean;
}

const OUTPUT_LIMIT = 32 * 1024 * 1024;
const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Independent of Git environment overrides, with no network, replacements or
// optional writes. A timeout/output limit is an inspection failure, not proof.
function inspect(repo: string, args: string[], input?: string, allowed = [0], keepSpaces = false): string {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('GIT_')) delete env[key];
  }
  const result = spawnSync('git', ['--no-replace-objects', '-c', 'core.commitGraph=false', ...args], {
    cwd: repo,
    env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '' },
    encoding: 'utf8', input, maxBuffer: OUTPUT_LIMIT, timeout: 30_000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // Git can return success while warning that pruned reflog commits were
  // omitted. Any diagnostic makes this proof incomplete; never call it safe.
  if (result.error || result.signal || result.stderr.trim() || result.status === null || !allowed.includes(result.status)) {
    throw new Error('Git inspection failed (or exceeded the 30s / 32 MiB per-command limit)');
  }
  return keepSpaces ? result.stdout.replace(/\r?\n$/, '') : result.stdout.trim();
}

function realDirectory(dir: string): boolean {
  const stat = fs.lstatSync(dir);
  return stat.isDirectory() && !stat.isSymbolicLink();
}

// A source ref/object reached through a symlink into the workspace would vanish on deletion despite looking
// reachable. Refuse linked Git history metadata without following it, and bound filesystem inspection.
function unlinkedMetadata(dotGit: string): void {
  const started = Date.now();
  let entries = 0;
  const pending = ['objects', 'refs', 'logs', 'HEAD', 'packed-refs', 'reftable'].map((entry) => path.join(dotGit, entry));
  while (pending.length) {
    if (++entries > 1_000_000 || Date.now() - started > 30_000) throw new Error('Git metadata inspection exceeded its 30s / one million entries limit');
    const current = pending.pop()!;
    let stat: fs.Stats;
    try { stat = fs.lstatSync(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error('linked Git history metadata cannot be assessed');
    if (stat.isDirectory()) {
      const dir = fs.opendirSync(current);
      try {
        let entry: fs.Dirent | null;
        while ((entry = dir.readSync()) !== null) {
          if (++entries > 1_000_000 || Date.now() - started > 30_000) throw new Error('Git metadata inspection exceeded its 30s / one million entries limit');
          if (entry.isSymbolicLink()) throw new Error('linked Git history metadata cannot be assessed');
          if (entry.isDirectory()) pending.push(path.join(current, entry.name));
        }
      } finally { dir.closeSync(); }
    }
  }
  // Git accepts paths in reftable's tables.list. Reject indirections
  // outside this directory even when every metadata entry is a regular file.
  const tables = path.join(dotGit, 'reftable', 'tables.list');
  let stat: fs.Stats;
  try { stat = fs.lstatSync(tables); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isFile() || stat.size > OUTPUT_LIMIT) throw new Error('reftable table list cannot be inspected safely');
  if (/[\\/]/.test(fs.readFileSync(tables, 'utf8'))) throw new Error('external reftable table paths cannot be assessed');
}

function inspectRepository(repo: string): string[] {
  const dotGit = path.join(repo, '.git');
  if (!realDirectory(repo) || !realDirectory(dotGit) || !realDirectory(path.join(dotGit, 'objects')) ||
      !pathsReferToSameLocation(inspect(repo, ['rev-parse', '--show-toplevel'], undefined, [0], true), repo)) {
    throw new Error('source and workspace must be independent repository directories, not linked checkouts');
  }
  for (const entry of ['commondir', 'shallow', 'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates']) {
    // lstat catches dangling links too. An unreadable path fails closed.
    try {
      fs.lstatSync(path.join(dotGit, entry));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new Error('shallow, grafted, shared or alternate object stores are not supported by the history proof');
  }
  if (inspect(repo, ['rev-parse', '--is-shallow-repository']) !== 'false') {
    throw new Error('shallow history cannot be assessed');
  }
  unlinkedMetadata(dotGit);
  // Parse --null records and let Git read booleans: a valueless promisor is
  // true, and an explicit false is not a partial clone.
  const config = inspect(repo, ['config', '--includes', '--null', '--list']).split('\0');
  const hasPromisor = config.some((entry) => /^remote\.[\s\S]*\.promisor(?:\n|$)/i.test(entry));
  const promisors = new Map<string, string>();
  if (hasPromisor) {
    const records = inspect(repo,
      ['config', '--includes', '--null', '--bool', '--get-regexp', '^remote\\..*\\.promisor$'], undefined, [0, 1]);
    for (const record of records.split('\0').filter(Boolean)) {
      const separator = record.lastIndexOf('\n');
      promisors.set(record.slice(0, separator), record.slice(separator + 1));
    }
  }
  const enabledPromisor = [...promisors.values()].includes('true');
  if (enabledPromisor || config.some((entry) => /^extensions\.partialclone(?:\n|$)/i.test(entry))) {
    throw new Error('partial clones cannot be assessed offline');
  }
  const refs = inspect(repo, ['for-each-ref', '--format=%(refname) %(symref)']).split('\n').filter(Boolean);
  if (refs.some((ref) => ref.startsWith('refs/replace/'))) {
    throw new Error('replace refs cannot be assessed');
  }
  return refs;
}

function ids(output: string): string[] {
  if (!output) return [];
  const lines = output.split('\n');
  if (!lines.every((line) => OID.test(line))) throw new Error('missing objects or unexpected Git history output');
  return lines;
}

function walk(repo: string, revisions: string[]): string[] {
  const input = revisions.join('\n') + '\n';
  // Missing trees or blobs must fail the proof even when commits are readable.
  inspect(repo, ['rev-list', '--objects', '--quiet', '--stdin'], input);
  return ids(inspect(repo, ['rev-list', '--stdin'], input));
}

/**
 * Read-only, offline proof against source refs that survive workspace deletion: local branches, tags and a
 * detached HEAD. Remote refs, stash, reflogs, symbolic refs and Workler mirrors do not count.
 */
export function assessHistory(source: string, workspace: string): HistoryAssessment {
  try {
    const sourceRefs = inspectRepository(source);
    inspectRepository(workspace);
    // Ref names cannot contain spaces. A nonempty second field is a symbolic
    // alias, not an independent durable ref. trim() also handles the last row.
    const revisions = sourceRefs.filter((ref) => !ref.trim().includes(' ') && /^(refs\/heads\/|refs\/tags\/)/.test(ref)).map((ref) => ref.trim());
    const symbolic = inspect(source, ['symbolic-ref', '-q', 'HEAD'], undefined, [0, 1]);
    if (!symbolic) revisions.push('HEAD');
    const preserved = new Set(revisions.length === 0 ? [] : walk(source, revisions));
    // --all includes HEAD, all namespaces and tags; --reflog adds old stash
    // entries and commits orphaned by reset/amend, including old reflog OIDs.
    const candidates = ids(inspect(workspace, ['rev-list', '--all', '--reflog']));
    inspect(workspace, ['rev-list', '--objects', '--quiet', '--all', '--reflog']);
    const missing = candidates.filter((commit) => !preserved.has(commit));
    if (missing.length > 0) {
      // Only the upstream of the source's current branch: fast-forwarding is what preserves those.
      // for-each-ref, not `@{upstream}`, which older Git reports on stderr when there is none.
      const upstreamRef = symbolic ? inspect(source, ['for-each-ref', '--format=%(upstream)', symbolic]) : '';
      const upstream = upstreamRef ? inspect(source, ['rev-parse', '--verify', '--quiet', upstreamRef], undefined, [0, 1]) : '';
      // And the source branch must be behind it, not diverged, for `merge --ff-only` to work.
      const behind = OID.test(upstream) && inspect(source, ['rev-list', '--count', `${upstream}..HEAD`]) === '0';
      const onUpstream = behind && new Set(walk(source, [upstream]));
      return {
        state: 'unsafe', unpreservedCount: missing.length, commits: missing.slice(0, 5),
        ...(onUpstream && missing.every((commit) => onUpstream.has(commit)) ? { onSourceRemotes: true } : {}),
      };
    }
    return assessSubmodules(source, workspace);
  } catch (error) {
    // Never include raw stderr, config, ref names or paths in this diagnostic.
    const reason = error instanceof Error && !('code' in error) ? error.message : 'repository files could not be inspected';
    return { state: 'unknown', reason };
  }
}

// Submodule commits come from and go back to the submodule's own remote, not the source, so a commit counts as
// preserved when one of its remote-tracking branches has it, or the source's own copy of that submodule reaches it (a
// pin on a tag or below a shallow tip). Covers repositories `git submodule deinit` left behind.
function assessSubmodules(source: string, workspace: string): HistoryAssessment {
  const modules = submoduleRepositories(workspace);
  if (modules === undefined) {
    throw new Error('submodule repositories could not be listed');
  }
  for (const module of modules) {
    // A Git folder outside the workspace (`clone --separate-git-dir`) survives its deletion.
    if (!isBelowPath(path.relative(canonicalPath(workspace), module.gitDir))) {
      continue;
    }
    const label = module.path ?? path.relative(path.join(canonicalPath(workspace), '.git', 'modules'), module.gitDir).split(path.sep).join('/');
    const candidates = ids(inspect(module.gitDir, [...gitDirOnly(module.gitDir), 'rev-list', '--reflog', '--all', '--not', '--remotes']));
    const inSource = candidates.length === 0 ? new Set<string>() : sourceSubmoduleCommits(source, workspace, module);
    const commits = candidates.filter((commit) => !inSource.has(commit));
    if (commits.length > 0) {
      return { state: 'unsafe', unpreservedCount: commits.length, commits: commits.slice(0, 5), submodule: label };
    }
  }
  return { state: 'safe' };
}

// What the source's own copy of the same submodule reaches from its refs and HEAD, with every object present. Empty
// when it has none, or when that copy is not an independent repository outside the workspace.
function sourceSubmoduleCommits(source: string, workspace: string, module: SubmoduleRepository): Set<string> {
  const workspaceRoot = canonicalPath(workspace);
  const relative = path.relative(path.join(workspaceRoot, '.git'), module.gitDir);
  const candidates = [
    ...(relative.startsWith('modules') ? [path.join(source, '.git', relative)] : []),
    // A checkout's .git may be a folder or a file naming one in the source's modules folder.
    ...(module.path !== undefined && fs.existsSync(path.join(source, ...module.path.split('/'), '.git'))
      ? [inspect(path.join(source, ...module.path.split('/')), ['rev-parse', '--absolute-git-dir'])]
      : []),
  ];
  const sourceGitDir = canonicalPath(path.join(source, '.git'));
  const gitDir = candidates.map((candidate) => canonicalPath(candidate)).find((candidate) => {
    try {
      const inWorkspace = path.relative(workspaceRoot, candidate);
      return candidate !== sourceGitDir && !isBelowPath(inWorkspace) && realDirectory(candidate) && fs.existsSync(path.join(candidate, 'HEAD')) &&
        !fs.existsSync(path.join(candidate, 'objects', 'info', 'alternates')) && !fs.existsSync(path.join(candidate, 'objects', 'info', 'http-alternates'));
    } catch (_) {
      return false;
    }
  });
  if (gitDir === undefined) {
    return new Set();
  }
  // The same limits as the top-level proof: no shared stores, grafts or linked metadata, and only durable refs.
  if (['commondir', 'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates'].some((entry) => entryPresent(path.join(gitDir, entry)))) {
    return new Set();
  }
  unlinkedMetadata(gitDir);
  const durable = [...gitDirOnly(gitDir), 'rev-list', 'HEAD', '--branches', '--tags'];
  const reached = ids(inspect(gitDir, durable));
  // Missing trees or blobs fail this, which throws and makes the assessment unknown.
  inspect(gitDir, [...gitDirOnly(gitDir), 'rev-list', '--objects', '--quiet', 'HEAD', '--branches', '--tags']);
  return new Set(reached);
}

function entryPresent(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function isBelowPath(relative: string): boolean {
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function targetHistory(root: string, target: SyncTarget): HistoryAssessment | undefined {
  // An absent member or target clone has no history to delete, but it is not "safe" either.
  if (
    target.name === 'main' ||
    (target.project !== undefined && target.broken === 'missing (not cloned)') ||
    (target.project === undefined && target.broken === TARGET_MISSING) ||
    target.broken === INCOMPLETE_ADD
  ) return undefined;
  if (target.broken) return { state: 'unknown', reason: 'workspace repository is missing or broken' };
  if (target.project !== undefined && sourceBrokenReason(root, target.project) !== undefined) {
    return { state: 'unknown', reason: 'source repository is missing, broken or linked' };
  }
  return assessHistory(target.project === undefined ? root : memberPath(root, target.project), target.path);
}

export function describeHistory(history: HistoryAssessment): string {
  if (history.state === 'safe') return 'preserved in source';
  if (history.state === 'unknown') return `unknown: ${history.reason}`;
  if (history.submodule !== undefined) {
    return `${history.unpreservedCount} commit(s) in submodule ${historyLabel(history.submodule)} on none of its remote-tracking branches`;
  }
  return `${history.unpreservedCount} commit(s) not preserved in source`;
}

// A single terminal-safe, copyable Bash/Git Bash word, including control and
// bidi characters. ANSI-C quoting is intentional; not PowerShell/cmd syntax.
function bashWord(value: string): string {
  let escaped = '';
  for (const char of value) {
    if (char === "'" || char === '\\') escaped += `\\${char}`;
    else if (/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(char)) {
      escaped += [...Buffer.from(char)].map((byte) => `\\${byte.toString(8).padStart(3, '0')}`).join('');
    } else escaped += char;
  }
  return `$'${escaped}'`;
}

export function historyAdvice(source: string, workspace: string, history: HistoryAssessment): string[] {
  const commit = history.commits?.[0];
  if (!commit) return ['Inspect/repair the repositories and rerun workler status; history preservation is unknown.'];
  if (history.submodule !== undefined) {
    return ['Push those commits from the submodule to its remote (or keep them on a branch there), then rerun workler status.'];
  }
  if (history.onSourceRemotes) {
    return [
      "These commits are on the upstream of the source's current branch, which that branch is behind.",
      `Fast-forward the source, for example: git -C ${bashWord(source)} merge --ff-only @{upstream}, or workler sync while main is clean.`,
    ];
  }
  if (source.length + workspace.length > 4000) return ['Import the listed commits into durable source branches (see workler remove documentation), then rerun status.'];
  return [
    `Example: preserve ${commit} in an unused source branch (choose another branch name if needed). Bash / Git Bash:`,
    `git -C ${bashWord(source)} fetch --no-tags -- ${bashWord(workspace)} ${bashWord(`${commit}:refs/heads/keep-${commit.slice(0, 12)}`)}`,
    'Rerun workler status for remaining commits. Importing history does NOT back up dirty, untracked or ignored files.',
  ];
}

export function historyLabel(value: string): string {
  const characters = Array.from(value);
  return displayPath(characters.length > 200 ? characters.slice(0, 200).join('') + '...' : value);
}
