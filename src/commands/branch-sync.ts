import fs from 'node:fs';
import path from 'node:path';
import { parseCommandArgs } from '../cli-utils';
import { GROUP_WORKSPACE_REFS, MAIN_WORKSPACE_NAME, PACKAGE_NAME, ROOT_REMOTE, WORKSPACE_REFS } from '../constants';
import { requireRepositoryOrGroup, lockRootsWithSourcesOf } from '../core/project';
import { canonicalPath, pathsReferToSameLocation } from '../fs-utils';
import { displayPath, git, gitConfigPath, gitMaybe } from '../git';
import { groupRefNamespace } from '../groups';
import { withProjectLocks } from '../lock';
import { listSyncTargets, targetDisplay } from '../multi-git';
import { findWorklerRoot } from '../workspaces';
import type { SyncTarget } from '../multi-git';

// Without --no-tags Git copies every tag that points into the branches. --no-prune-tags overrides fetch.pruneTags, which
// deletes the tags the other side lacks, the empty --refmap keeps configured refspecs out of the fetch, and a fetch in
// submodules would prune by theirs.
const BRANCHES_ONLY = ['--prune', '--no-tags', '--no-prune-tags', '--no-recurse-submodules', '--refmap='];

interface RootBranch {
  branch: string;
  sha: string;
}

export function branchSyncCommand(args: string[]): void {
  const usage = `${PACKAGE_NAME} branch-sync`;
  const parsed = parseCommandArgs(args, {
    command: 'branch-sync',
    usage,
    minPositionals: 0,
    maxPositionals: 0,
  });
  if (parsed.help) {
    console.log(`usage: ${usage}

Syncs local branches between the main project and every workspace:
  - ensures each workspace has a "${ROOT_REMOTE}" remote pointing at the root
  - creates the root's local branches in every workspace, and fast-forwards
    branches that are strictly behind the root
  - mirrors each workspace's local branches into the root as read-only refs
    under ${WORKSPACE_REFS}/<workspace>/<branch>

The branch checked out in a workspace and any branch that has diverged (or
has local-only commits) are never touched; they are skipped with a note.

Under a project group the same happens between every member clone and the
repository it was cloned from, with the mirrors stored there under
${GROUP_WORKSPACE_REFS}/<group>/<workspace>/<branch>, where <group> is the
group folder's name plus a hash of its path: a repository that belongs to
two groups keeps one namespace per group.`);
    return;
  }

  const root = findWorklerRoot(process.cwd());
  const info = requireRepositoryOrGroup(root, 'branch-sync');
  withProjectLocks(lockRootsWithSourcesOf(info), 'branch-sync', () => (info.isGroup ? branchSyncGroup(root) : branchSyncAll(root)));
}

function branchSyncAll(root: string): void {
  const rootBranches = listLocalBranches(root);
  // A repository someone put in the workspaces folder (no workler.root) is no clone of this project: never written to.
  const targets = listSyncTargets(root)
    .filter((target) => target.path !== root)
    .map((target) => (target.broken || gitConfigPath(target.path, 'workler.root') !== undefined ? target : { ...target, broken: 'not a Workler clone (no workler.root)' }));
  const current = new Set(targets.map((target) => target.name));
  let failures = 0;
  if (targets.length === 0) {
    console.log('no workspaces');
    failures += pruneRemovedWorkspaceRefs(root, current, WORKSPACE_REFS);
    if (failures > 0) throw new Error(`${failures} branch-sync operation${failures === 1 ? '' : 's'} failed`);
    return;
  }

  for (const target of targets) {
    console.log(`workspace ${displayPath(target.name)}`);
    if (target.broken) {
      console.log(`  skipped (broken: ${target.broken})`);
      continue;
    }
    try {
      failures += syncWorkspaceBranches(root, target, rootBranches);
    } catch (error) {
      failures++;
      console.log(`  failed: ${printable((error as Error).message)}`);
    }
  }

  console.log(`root refs (read-only, ${WORKSPACE_REFS}/<workspace>/<branch>)`);
  for (const target of targets) {
    const line = mirrorIntoRoot(root, target, WORKSPACE_REFS);
    if (line.startsWith('failed:')) failures++;
    console.log(`  ${displayPath(target.name)}  ${line}`);
  }
  failures += pruneRemovedWorkspaceRefs(root, current, WORKSPACE_REFS);
  if (failures > 0) {
    throw new Error(`${failures} branch-sync operation${failures === 1 ? '' : 's'} failed`);
  }
}

// Each member clone syncs with, and mirrors into, its source repository.
function branchSyncGroup(root: string): void {
  const targets = listSyncTargets(root);
  const sources = targets.filter((target) => target.name === MAIN_WORKSPACE_NAME);
  const members = targets.filter((target) => target.name !== MAIN_WORKSPACE_NAME);
  const current = new Set(members.map((target) => target.name));
  const sourceOf = (member: SyncTarget): SyncTarget | undefined =>
    sources.find((source) => source.project === member.project);
  const skipReason = (member: SyncTarget): string | undefined => {
    if (member.broken) return `broken: ${member.broken}`;
    const source = sourceOf(member);
    if (!source) return 'not a declared project';
    if (source.broken) return `source ${MAIN_WORKSPACE_NAME}/${source.project} is broken: ${source.broken}`;
    return undefined;
  };

  const namespace = groupRefNamespace(root);
  let failures = 0;
  if (members.length === 0) {
    console.log('no workspaces');
  }
  for (const member of members) {
    console.log(`workspace ${targetDisplay(member)}`);
    const skip = skipReason(member);
    if (skip) {
      console.log(`  skipped (${skip})`);
      continue;
    }
    const source = sourceOf(member) as SyncTarget;
    try {
      failures += syncWorkspaceBranches(source.path, member, listLocalBranches(source.path));
    } catch (error) {
      failures++;
      console.log(`  failed: ${printable((error as Error).message)}`);
    }
  }

  console.log(`project refs (read-only, ${namespace}/<workspace>/<branch> in each source repository)`);
  for (const member of members) {
    const skip = skipReason(member);
    const line = skip ? `skipped (${skip})` : mirrorIntoRoot((sourceOf(member) as SyncTarget).path, member, namespace);
    if (line.startsWith('failed:')) failures++;
    console.log(`  ${targetDisplay(member)}  ${line}`);
  }
  for (const source of sources) {
    if (source.broken) continue;
    failures += pruneRemovedWorkspaceRefs(source.path, current, namespace, `${targetDisplay(source)}: `);
  }
  if (failures > 0) {
    throw new Error(`${failures} branch-sync operation${failures === 1 ? '' : 's'} failed`);
  }
}

// Deletes the mirrors of removed workspaces. Broken workspaces still have a
// directory, so they stay in `current` and keep their refs.
function pruneRemovedWorkspaceRefs(root: string, current: Set<string>, namespace: string, label = ''): number {
  const output = git(root, ['for-each-ref', '--format=%(refname)', `${namespace}/`]);
  if (!output) {
    return 0;
  }

  const stale = new Map<string, string[]>();
  for (const ref of output.split('\n')) {
    const rest = ref.slice(`${namespace}/`.length);
    const separator = rest.indexOf('/');
    // Workspace names never contain "/"; branch names may.
    const workspace = separator === -1 ? rest : rest.slice(0, separator);
    if (!current.has(workspace)) {
      const refs = stale.get(workspace) ?? [];
      refs.push(ref);
      stale.set(workspace, refs);
    }
  }

  let failures = 0;
  for (const [workspace, refs] of stale) {
    try {
      for (const ref of refs) {
        // --no-deref: a symbolic ref goes itself, not the branch it names.
        git(root, ['update-ref', '--no-deref', '-d', ref]);
      }
      console.log(`  ${label}pruned ${namespace}/${workspace}/ (workspace removed)`);
    } catch (error) {
      failures++;
      console.log(`  ${label}failed to prune ${namespace}/${workspace}/: ${printable((error as Error).message)}`);
    }
  }
  return failures;
}

function listLocalBranches(repo: string): RootBranch[] {
  const output = git(repo, ['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads']);
  if (!output) {
    return [];
  }
  return output.split('\n').map((line) => {
    const separator = line.lastIndexOf(' ');
    return { branch: line.slice(0, separator), sha: line.slice(separator + 1) };
  });
}

function syncWorkspaceBranches(root: string, target: SyncTarget, rootBranches: RootBranch[]): number {
  ensureRootRemote(target.path, root);

  git(target.path, ['fetch', ...BRANCHES_ONLY, ROOT_REMOTE, `+refs/heads/*:refs/remotes/${ROOT_REMOTE}/*`]);

  if (rootBranches.length === 0) {
    console.log('  (root has no local branches)');
    return 0;
  }

  // Branches checked out in the clone or in any `git worktree` made from it; moving one would leave its index behind.
  const checkedOut = checkedOutBranches(target.path);
  const width = Math.max(...rootBranches.map((entry) => entry.branch.length));

  let failures = 0;
  for (const entry of rootBranches) {
    const line = syncBranch(target.path, entry, checkedOut);
    if (line.startsWith('failed:')) failures++;
    console.log(`  ${entry.branch.padEnd(width)}  ${line}`);
  }
  return failures;
}

function ensureRootRemote(repo: string, root: string): void {
  const canonicalRoot = canonicalPath(root);
  const url = gitMaybe(repo, ['remote', 'get-url', ROOT_REMOTE]);
  if (url === undefined) {
    git(repo, ['remote', 'add', ROOT_REMOTE, canonicalRoot]);
    console.log(`  added remote ${ROOT_REMOTE} -> ${canonicalRoot}`);
  } else if (!pathsReferToSameLocation(url, canonicalRoot)) {
    git(repo, ['remote', 'set-url', ROOT_REMOTE, canonicalRoot]);
    console.log(`  updated remote ${ROOT_REMOTE} -> ${canonicalRoot}`);
  }
}

// Git's errors repeat the workspace folder's name, which may hold control characters or line breaks: one line, never raw.
function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (char) => `\\u${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`);
}

function checkedOutBranches(repo: string): Set<string> {
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  const branches = new Set(listed.split('\n').filter((line) => line.startsWith('branch refs/heads/')).map((line) => line.slice('branch refs/heads/'.length)));
  // A rebase or bisect detaches HEAD but still owns its branch (and a `rebase --update-refs` the branches it will
  // rewrite), as Git's own `branch -f` knows.
  const common = path.resolve(repo, git(repo, ['rev-parse', '--git-common-dir']));
  let linked: string[] = [];
  try {
    linked = fs.readdirSync(path.join(common, 'worktrees')).map((name) => path.join(common, 'worktrees', name));
  } catch (_) {
    // No linked worktrees.
  }
  for (const gitDir of [common, ...linked]) {
    for (const [file, prefix] of [['rebase-merge/head-name', 'refs/heads/'], ['rebase-apply/head-name', 'refs/heads/'], ['BISECT_START', '']]) {
      let value: string;
      try {
        value = fs.readFileSync(path.join(gitDir, file), 'utf8').trim();
      } catch (_) {
        continue;
      }
      if (value.startsWith(prefix)) {
        branches.add(value.slice(prefix.length));
      }
    }
    try {
      // Three lines per entry: the ref, then its old and new commit.
      for (const line of fs.readFileSync(path.join(gitDir, 'rebase-merge', 'update-refs'), 'utf8').split('\n')) {
        if (line.startsWith('refs/heads/')) branches.add(line.slice('refs/heads/'.length));
      }
    } catch (_) {
      // No --update-refs rebase here.
    }
  }
  return branches;
}

function syncBranch(repo: string, rootBranch: RootBranch, checkedOut: Set<string>): string {
  const { branch, sha } = rootBranch;
  const localSha = gitMaybe(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  // Also an unborn branch, which has no ref yet: a worktree on an orphan branch would see its files staged for deletion.
  if (checkedOut.has(branch) && localSha !== sha) {
    return 'skipped (checked out)';
  }

  if (gitMaybe(repo, ['symbolic-ref', '--quiet', `refs/heads/${branch}`]) !== undefined) {
    // Moving it would move the ref it names, which may be checked out or a tag.
    return localSha === sha ? 'up-to-date' : 'skipped (symbolic ref)';
  }
  if (localSha === undefined) {
    try {
      // update-ref, not `git branch`, which would read a branch named `-m` as an option. The empty old value
      // makes Git refuse if the branch appeared since the read.
      git(repo, ['update-ref', `refs/heads/${branch}`, sha, '']);
      return 'created';
    } catch (error) {
      return `failed: ${printable((error as Error).message)}`;
    }
  }
  if (localSha === sha) {
    return 'up-to-date';
  }
  // A branch with local-only commits is never moved.
  if (gitMaybe(repo, ['merge-base', '--is-ancestor', localSha, sha]) === undefined) {
    return 'skipped (diverged)';
  }
  try {
    // The old value makes git refuse if the branch moved since the read.
    git(repo, ['update-ref', `refs/heads/${branch}`, sha, localSha]);
    return 'fast-forwarded';
  } catch (error) {
    return `failed: ${printable((error as Error).message)}`;
  }
}

// Mirrors as namespaced refs only; no local branches are created in the root.
function mirrorIntoRoot(root: string, target: SyncTarget, namespace: string): string {
  if (target.broken) {
    return `skipped (broken: ${target.broken})`;
  }
  try {
    git(root, ['fetch', ...BRANCHES_ONLY, target.path, `+refs/heads/*:${namespace}/${target.name}/*`]);
    const refs = git(root, ['for-each-ref', '--format=%(refname)', `${namespace}/${target.name}`]);
    const count = refs ? refs.split('\n').length : 0;
    return `${count} branch${count === 1 ? '' : 'es'} -> ${namespace}/${target.name}/`;
  } catch (error) {
    return `failed: ${printable((error as Error).message)}`;
  }
}
