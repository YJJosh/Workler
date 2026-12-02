// Lets a workspace share the main project's Git packs through hardlinks instead of storing its own copies.
// Each shared pack carries a Workler-marked .keep, so Git never rewrites it; see docs/guide/sync.md, "Shared packs".
import fs from 'node:fs';
import path from 'node:path';
import { pathsReferToSameLocation } from './fs-utils';
import { git, gitConfigUnset, gitMaybe } from './git';

// What Workler writes into its .keep files; Git ignores a .keep's content. Other .keep files are never touched.
const KEEP_MARKER = 'workler: shared with the main project\n';

export interface PackShare {
  /** Packs hardlinked from main, including clone-time hardlinks that got a Workler .keep. */
  shared: number;
  /** Size of those packs in bytes. */
  bytes: number;
  /** Workler .keep files dropped because main no longer has their pack, so a repack folds its objects in. */
  released: number;
  /** Why nothing (more) was shared. */
  note?: string;
}

/** What sharing did around one workspace fetch. */
export interface SharedFetch<T> {
  fetched: T;
  /** A short note for the workspace's output line, when anything happened or sharing was skipped. */
  line?: string;
}

interface Pack {
  hash: string;
  dir: string;
}

function packFile(pack: Pack, extension: string): string {
  return path.join(pack.dir, `pack-${pack.hash}.${extension}`);
}

function objectsDir(repo: string): string | undefined {
  const objects = gitMaybe(repo, ['rev-parse', '--git-path', 'objects']);
  return objects === undefined ? undefined : path.resolve(repo, objects);
}

function exists(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch (_) {
    return false;
  }
}

// Partial clones fetch missing objects on demand and alternates borrow another store: either way a pack's
// objects are not all there, and remove's history proof refuses both.
function cannotShare(repo: string, objects: string): string | undefined {
  if (exists(path.join(objects, 'info', 'alternates'))) {
    return 'uses alternates';
  }
  if (gitMaybe(repo, ['config', '--get', 'extensions.partialclone'])) {
    return 'is a partial clone';
  }
  const promisors = gitMaybe(repo, ['config', '--bool', '--get-regexp', '^remote\\..*\\.promisor$']) ?? '';
  if (promisors.split('\n').some((line) => line.endsWith(' true'))) {
    return 'is a partial clone';
  }
  return undefined;
}

function isWorklerKeep(file: string): boolean {
  try {
    return fs.readFileSync(file, 'utf8') === KEEP_MARKER;
  } catch (_) {
    return false;
  }
}

// Packs Git can read (`.idx` present) that are not promisor or cruft packs: a cruft pack holds unreachable
// objects only, and its `.mtimes` must not be shared. Undefined when the folder cannot be read.
function listPacks(dir: string): Pack[] | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return undefined;
  }
  const present = new Set(names);
  return names
    .map((name) => /^pack-([0-9a-f]{40}|[0-9a-f]{64})\.pack$/.exec(name)?.[1])
    .filter((hash): hash is string => hash !== undefined)
    .filter((hash) => present.has(`pack-${hash}.idx`) && !present.has(`pack-${hash}.promisor`) && !present.has(`pack-${hash}.mtimes`))
    .map((hash) => ({ hash, dir }));
}

function sameFile(left: string, right: string): boolean {
  try {
    const a = fs.statSync(left, { bigint: true });
    const b = fs.statSync(right, { bigint: true });
    return a.dev === b.dev && a.ino === b.ino;
  } catch (_) {
    return false;
  }
}

/**
 * Marks the packs a fresh `git clone` hardlinked from `main` as shared. Call it right after the clone, while no other
 * Git process can be using it: marking a pack Git is already repacking would let that repack delete it. Never throws.
 */
export function markClonePacks(main: string, workspace: string): void {
  try {
    const mainObjects = objectsDir(main);
    const workspaceObjects = objectsDir(workspace);
    if (mainObjects === undefined || workspaceObjects === undefined) {
      return;
    }
    for (const pack of listPacks(path.join(mainObjects, 'pack')) ?? []) {
      markIfLinked(pack, { hash: pack.hash, dir: path.join(workspaceObjects, 'pack') });
    }
  } catch (_) {
    // Sharing is an optimisation; the clone is complete without it.
  }
}

function markIfLinked(source: Pack, target: Pack): boolean {
  if (exists(packFile(target, 'keep')) || !sameFile(packFile(source, 'pack'), packFile(target, 'pack')) || !sameFile(packFile(source, 'idx'), packFile(target, 'idx'))) {
    return false;
  }
  fs.writeFileSync(packFile(target, 'keep'), KEEP_MARKER, { flag: 'wx' });
  return true;
}

const PENDING_REPACK_KEY = 'workler.repackPending';
const WORKLER_LOCK_PREFIX = 'workler ';
// Git gives up on a gc.pid older than this (builtin/gc.c); a crashed Workler's lock is cleared after the same time.
const STALE_LOCK_MS = 12 * 60 * 60 * 1000;

// Git's maintenance lock keeps `git maintenance` (and so auto-maintenance) out while packs are linked and repacked;
// a running `git gc` announces itself in gc.pid. Undefined when either is busy.
function lockMaintenance(gitDir: string, objects: string): (() => void) | undefined {
  const lock = path.join(objects, 'maintenance.lock');
  if (ageMs(path.join(gitDir, 'gc.pid')) < STALE_LOCK_MS) {
    return undefined;
  }
  // A lock a crashed Workler left behind; Git's own locks are never removed.
  if (ageMs(lock) >= STALE_LOCK_MS && readText(lock).startsWith(WORKLER_LOCK_PREFIX)) {
    fs.rmSync(lock, { force: true });
  }
  try {
    fs.writeFileSync(lock, `${WORKLER_LOCK_PREFIX}${process.pid}\n`, { flag: 'wx' });
  } catch (_) {
    return undefined;
  }
  return () => fs.rmSync(lock, { force: true });
}

// Infinity when the file does not exist.
function ageMs(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch (_) {
    return Infinity;
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

/**
 * Runs `fetch` for a workspace with main's packs shared first, so the fetch stores only what main lacks, then repacks
 * so the workspace drops its own copies of shared objects. `fetch(true)` must not start Git's automatic maintenance,
 * which would race the repack. Sharing problems become a note; only `fetch` may throw.
 */
export function fetchWithSharedPacks<T>(main: string, workspace: string, fetch: (quiet: boolean) => T): SharedFetch<T> {
  const ready = shareTarget(main, workspace);
  if (typeof ready === 'string') {
    return { fetched: fetch(false), line: ready === '' ? undefined : `packs not shared: ${ready}` };
  }
  const unlock = lockMaintenance(ready.gitDir, ready.workspaceObjects);
  if (unlock === undefined) {
    return { fetched: fetch(false), line: 'packs not shared: Git maintenance is running in the workspace' };
  }
  try {
    const share = linkMainPacks(ready.mainPacks, path.join(ready.workspaceObjects, 'pack'));
    const fetched = fetch(true);
    const pending = gitMaybe(workspace, ['config', '--local', '--get', PENDING_REPACK_KEY]) === 'true';
    const repackProblem = share.shared + share.released > 0 || pending ? repackShared(workspace) : undefined;
    return { fetched, line: describePackShare(share, repackProblem) };
  } finally {
    unlock();
  }
}

interface ShareTarget {
  gitDir: string;
  workspaceObjects: string;
  mainPacks: Pack[];
}

// The checks before anything is linked; a string says why not ('' for a repository that is no workspace of `main`).
function shareTarget(main: string, workspace: string): ShareTarget | string {
  const recordedRoot = gitMaybe(workspace, ['config', '--local', '--get', 'workler.root']);
  if (recordedRoot === undefined || !pathsReferToSameLocation(recordedRoot, main)) {
    return '';
  }
  const mainObjects = objectsDir(main);
  const workspaceObjects = objectsDir(workspace);
  const gitDir = gitMaybe(workspace, ['rev-parse', '--absolute-git-dir']);
  if (mainObjects === undefined || workspaceObjects === undefined || gitDir === undefined) {
    return 'Git could not locate the object stores';
  }
  if (pathsReferToSameLocation(mainObjects, workspaceObjects)) {
    return 'main and the workspace use the same object store';
  }
  const format = (repo: string) => gitMaybe(repo, ['rev-parse', '--show-object-format']);
  if (format(main) !== format(workspace)) {
    return 'main and the workspace use different object formats';
  }
  for (const [label, repo, objects] of [['main', main, mainObjects], ['the workspace', workspace, workspaceObjects]] as const) {
    const reason = cannotShare(repo, objects);
    if (reason !== undefined) {
      return `${label} ${reason}`;
    }
  }
  const mainPacks = listPacks(path.join(mainObjects, 'pack'));
  if (mainPacks === undefined) {
    return "main's pack folder cannot be read";
  }
  return { gitDir, workspaceObjects, mainPacks };
}

// Releases Workler .keep files whose pack main no longer has, repairs links an earlier run left unfinished, and links
// or marks the rest.
function linkMainPacks(mainPacks: Pack[], workspacePackDir: string): PackShare {
  const result: PackShare = { shared: 0, bytes: 0, released: 0 };
  const byHash = new Map(mainPacks.map((pack) => [pack.hash, pack]));
  try {
    for (const name of fs.readdirSync(workspacePackDir)) {
      const hash = /^pack-([0-9a-f]+)\.keep$/.exec(name)?.[1];
      if (hash === undefined || !isWorklerKeep(path.join(workspacePackDir, name))) {
        continue;
      }
      const target: Pack = { hash, dir: workspacePackDir };
      const source = byHash.get(hash);
      const unfinished = !exists(packFile(target, 'idx'));
      if (source !== undefined && !unfinished) {
        continue;
      }
      // An unfinished link has no .idx, so Git never saw its .pack; the files are Workler's alone.
      if (unfinished) {
        fs.rmSync(packFile(target, 'pack'), { force: true });
        fs.rmSync(packFile(target, 'rev'), { force: true });
      }
      fs.unlinkSync(packFile(target, 'keep'));
      if (source === undefined) {
        result.released++;
      }
    }

    for (const pack of mainPacks) {
      const target: Pack = { hash: pack.hash, dir: workspacePackDir };
      const linked = exists(packFile(target, 'pack')) ? markIfLinked(pack, target) : linkPack(pack, target);
      if (linked) {
        result.shared++;
        result.bytes += fs.statSync(packFile(target, 'pack')).size;
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { ...result, note: code === 'EXDEV' ? 'the workspace is on another volume' : `could not link (${code ?? (error as Error).message})` };
  }
  return result;
}

// The .keep comes first: Git up to 2.42 lists packs by their .pack file and deletes unkept ones a repack folded in,
// so a .pack must never be visible without it. The .idx comes last, since newer Git lists packs by it. A pack main
// deleted meanwhile is skipped; any other failure removes this pack's files and is thrown.
function linkPack(source: Pack, target: Pack): boolean {
  const made: string[] = [];
  try {
    fs.writeFileSync(packFile(target, 'keep'), KEEP_MARKER, { flag: 'wx' });
    made.push(packFile(target, 'keep'));
    for (const extension of ['pack', 'rev', 'idx']) {
      if (extension === 'rev' && !exists(packFile(source, 'rev'))) {
        continue;
      }
      fs.linkSync(packFile(source, extension), packFile(target, extension));
      made.push(packFile(target, extension));
    }
    return true;
  } catch (error) {
    for (const file of made.reverse()) {
      fs.rmSync(file, { force: true });
    }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

/**
 * Repacks the workspace's own objects without the shared ones, which stay in their kept packs. `-k` keeps
 * unreachable objects instead of dropping them, so nothing the workspace could reach before is lost. A repack that
 * does not finish is retried on the next fetch.
 */
function repackShared(workspace: string): string | undefined {
  try {
    git(workspace, ['config', '--local', PENDING_REPACK_KEY, 'true']);
    git(workspace, ['repack', '-a', '-d', '-k', '-q', '--no-write-bitmap-index', '--no-pack-kept-objects']);
    gitConfigUnset(workspace, PENDING_REPACK_KEY);
    return undefined;
  } catch (_) {
    return 'repack failed';
  }
}

function describePackShare(share: PackShare, repackProblem?: string): string | undefined {
  const parts: string[] = [];
  if (share.shared > 0) {
    parts.push(`shared ${share.shared} pack${share.shared === 1 ? '' : 's'}, ${formatBytes(share.bytes)}`);
  }
  if (share.released > 0) {
    parts.push(`stopped sharing ${share.released} pack${share.released === 1 ? '' : 's'} that main no longer has`);
  }
  if (share.note !== undefined) {
    parts.push(`${share.shared > 0 ? 'could not share more packs' : 'packs not shared'}: ${share.note}`);
  }
  if (repackProblem !== undefined) {
    parts.push(repackProblem);
  }
  return parts.length === 0 ? undefined : parts.join('; ');
}

function formatBytes(bytes: number): string {
  if (bytes >= 999_500_000) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 999_500) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}
