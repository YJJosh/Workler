import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME } from '../constants';
import { requireRepositoryOrGroup, lockRootsWithSourcesOf } from '../core/project';
import { git } from '../git';
import { withProjectLocks } from '../lock';
import {
  aheadBehindUpstream,
  branchInfo,
  upstreamRemote,
  fetchSharingPacks,
  listSyncTargets,
  nameWidth,
  targetDisplay,
  trackedChanges,
} from '../multi-git';
import { findWorklerRoot } from '../workspaces';
import type { SyncTarget } from '../multi-git';

export function syncCommand(args: string[]): void {
  const usage = `${PACKAGE_NAME} sync`;
  const parsed = parseCommandArgs(args, {
    command: 'sync',
    usage,
    minPositionals: 0,
    maxPositionals: 0,
  });
  if (parsed.help) {
    console.log(`usage: ${usage}

Fetches origin (with --prune) in the main project and every workspace, then
fast-forwards each current branch that has an upstream. Workspaces with
uncommitted changes are never touched, and diverged branches are never
merged or rebased - both are skipped with a note. Under a project group this
covers every member repository of the group and of its workspaces. Like
fetch, workspaces share main's Git packs through hardlinks.`);
    return;
  }

  const root = findWorklerRoot(process.cwd());
  const info = requireRepositoryOrGroup(root, 'sync');
  withProjectLocks(lockRootsWithSourcesOf(info), 'sync', () => syncAll(root));
}

function syncAll(root: string): void {
  const targets = listSyncTargets(root);
  const width = nameWidth(targets);

  // A failed fetch leaves stale origin/* refs; updating would mask the failure.
  const fetchFailed = new Set<string>();

  console.log('fetching:');
  for (const target of targets) {
    let line: string;
    if (target.broken) {
      line = `skipped (broken: ${target.broken})`;
    } else {
      const result = fetchSharingPacks(root, target);
      line = result.line;
      if (result.failed) {
        fetchFailed.add(target.path);
      }
    }
    console.log(`  ${targetDisplay(target).padEnd(width)}  ${line}`);
  }

  console.log('');
  console.log('updating:');
  let updateFailures = 0;
  for (const target of targets) {
    const result = fetchFailed.has(target.path)
      ? { line: 'skipped (fetch failed)', failed: false }
      : syncTarget(target);
    if (result.failed) updateFailures++;
    console.log(`  ${targetDisplay(target).padEnd(width)}  ${result.line}`);
  }

  const failures = fetchFailed.size + updateFailures;
  if (failures > 0) {
    throw new Error(`${failures} sync operation${failures === 1 ? '' : 's'} failed`);
  }
}

interface SyncResult {
  line: string;
  failed: boolean;
}

function syncTarget(target: SyncTarget): SyncResult {
  if (target.broken) {
    return { line: `skipped (broken: ${target.broken})`, failed: false };
  }

  const head = branchInfo(target.path);
  if (head.detached) {
    return { line: `skipped (detached HEAD at ${head.branch})`, failed: false };
  }
  if (head.unborn) {
    return { line: `skipped (${head.branch} has no commits yet)`, failed: false };
  }
  // Only origin was fetched above; another remote's tracking branch may be stale.
  const remote = upstreamRemote(target.path, head.branch);
  if (remote !== undefined && remote !== 'origin' && remote !== '.') {
    return { line: `skipped (${head.branch} tracks remote ${remote}; workler sync only fetches origin)`, failed: false };
  }

  // Tracked changes block a sync. Untracked files don't: git refuses a merge
  // that would overwrite one.
  const changes = trackedChanges(target.path, true);
  if (changes === undefined) {
    return { line: 'failed: git status could not inspect tracked changes', failed: true };
  }
  if (changes) {
    return { line: 'skipped (uncommitted changes)', failed: false };
  }

  const counts = aheadBehindUpstream(target.path);
  if (!counts) {
    return { line: remote === undefined ? `skipped (no upstream for ${head.branch})` : `skipped (upstream of ${head.branch} is gone)`, failed: false };
  }
  if (counts.behind === 0) {
    return {
      line: counts.ahead > 0 ? `up to date (ahead ${counts.ahead})` : 'up to date',
      failed: false,
    };
  }
  if (counts.ahead > 0) {
    return { line: `diverged, skipped (ahead ${counts.ahead}, behind ${counts.behind})`, failed: false };
  }

  try {
    // Git's merge replaces an ignored file (a copied .env, say) that upstream starts tracking unless told not to.
    // branch.<name>.mergeOptions may ask for a squash, which leaves HEAD behind, or a strategy, which drops --ff-only.
    // --no-squash too, as `-c` cannot name a branch with "=" in it.
    const options = head.branch.includes('=') ? {} : { [`branch.${head.branch}.mergeOptions`]: '' };
    git(target.path, ['merge', '--ff-only', '--no-squash', '--no-overwrite-ignore', '@{upstream}'], options);
    return {
      line: `fast-forwarded ${head.branch} (${counts.behind} commit${counts.behind === 1 ? '' : 's'})`,
      failed: false,
    };
  } catch (error) {
    return { line: `failed: ${(error as Error).message}`, failed: true };
  }
}
