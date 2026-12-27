// Lets a workspace share the main project's Git packs through hardlinks instead of storing its own copies.
// Each shared pack carries a Workler-marked .keep, so Git never rewrites it; see docs/guide/sync.md, "Shared packs".
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathsReferToSameLocation } from './fs-utils';
import { git, gitConfigPath, gitConfigRead, gitConfigUnset, gitMaybe, gitMaybeUntrimmed } from './git';
import { isAtOrBelow } from './workspaces';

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
  if (exists(path.join(objects, 'info', 'alternates')) || exists(path.join(objects, 'info', 'http-alternates'))) {
    return 'uses alternates';
  }
  // A shallow repository's packs can hold commits whose parents it lacks, which would corrupt a full clone.
  if (gitMaybe(repo, ['rev-parse', '--is-shallow-repository']) !== 'false') {
    return 'is shallow';
  }
  return partialClone(repo, objects);
}

// Git reads `extensions.*` only from repository config, and a global promisor flag alone drops no object; a partial-clone
// filter at any scope makes the next fetch partial. Like Git, any true promisor value counts; unreadable config refuses.
function partialClone(repo: string, objects: string): string | undefined {
  let packNames: string[];
  try {
    packNames = fs.readdirSync(path.join(objects, 'pack'));
  } catch (_) {
    packNames = [];
  }
  if (packNames.some((name) => /^pack-[0-9a-f]+\.promisor$/.test(name))) {
    return 'is a partial clone';
  }
  const extension = repositoryConfig(repo, ['--get-all', 'extensions.partialclone']);
  const promisors = repositoryConfig(repo, ['--bool', '--get-regexp', '^remote\\..*\\.promisor$']);
  const filters = gitConfigRead(repo, ['--null', '--get-regexp', '^remote\\..*\\.partialclonefilter$']);
  if ([extension, promisors, filters].some((read) => read.status !== 0 && read.status !== 1)) {
    return 'has Git config that cannot be read';
  }
  if (extension.values.length > 0 || promisors.values.some((entry) => entry.endsWith('\ntrue'))) {
    return 'is a partial clone';
  }
  return filters.status === 0 ? 'fetches with a partial-clone filter' : undefined;
}

// The values set in the repository's own config (`local` or `worktree` scope), read with --show-scope rather than by
// hiding global config, which would also hide its safe.directory. Git before 2.26 lacks --show-scope (exit 129) and
// gets every scope's values, which only refuses more.
function repositoryConfig(repo: string, args: string[]): { status: number | null; values: string[] } {
  const scoped = gitConfigRead(repo, ['--show-scope', '--null', ...args]);
  if (scoped.status === 129) {
    const all = gitConfigRead(repo, ['--null', ...args]);
    return { status: all.status, values: all.stdout.split('\0').slice(0, -1) };
  }
  const fields = scoped.stdout.split('\0');
  const values: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    if (fields[index] === 'local' || fields[index] === 'worktree') {
      values.push(fields[index + 1]);
    }
  }
  return { status: scoped.status, values };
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
    // A local clone links every file in objects/, so a maintenance.lock main held at that moment would block the
    // clone's own maintenance and pack sharing for good; no Git process in the new clone can hold it yet.
    if (workspaceObjects !== undefined && mainObjects !== undefined && !pathsReferToSameLocation(mainObjects, workspaceObjects)) {
      try {
        fs.rmSync(path.join(workspaceObjects, 'maintenance.lock'), { force: true });
      } catch (_) {
        // Pack marking below still runs; a lock left here only holds sharing back.
      }
    }
    if (mainObjects === undefined || workspaceObjects === undefined || pathsReferToSameLocation(mainObjects, workspaceObjects) ||
        cannotShare(main, mainObjects) !== undefined || cannotShare(workspace, workspaceObjects) !== undefined) {
      return;
    }
    for (const pack of listPacks(path.join(mainObjects, 'pack')) ?? []) {
      const target: Pack = { hash: pack.hash, dir: path.join(workspaceObjects, 'pack') };
      if (!exists(packFile(target, 'keep')) && sameFile(packFile(pack, 'pack'), packFile(target, 'pack')) && sameFile(packFile(pack, 'idx'), packFile(target, 'idx'))) {
        fs.writeFileSync(packFile(target, 'keep'), KEEP_MARKER, { flag: 'wx' });
      }
    }
  } catch (_) {
    // Sharing is an optimisation; the clone is complete without it.
  }
}

// An `add --no-hardlinks` workspace is recorded in the source's config, which nothing in the workspace can change, and
// marked in its own, which survives a renamed folder. Either one keeps packs unshared.
const OWN_OBJECTS_SECTION = 'workler-objects';
/** The workspace's own mark of `add --no-hardlinks`. */
export const OWN_OBJECTS_KEY = 'workler.hardlinks';

function ownObjectsRecords(source: string): string[] {
  const listed = gitMaybeUntrimmed(source, ['config', '--local', '--null', '--get-regexp', `^${OWN_OBJECTS_SECTION}\\..*\\.hardlinks$`]);
  return (listed ?? '').split('\0')
    .map((record) => record.slice(0, record.includes('\n') ? record.indexOf('\n') : record.length))
    .filter((key) => key.length > `${OWN_OBJECTS_SECTION}..hardlinks`.length)
    .map((key) => key.slice(OWN_OBJECTS_SECTION.length + 1, -'.hardlinks'.length));
}

/**
 * Records in `source` that the workspace at `workspacePath` (canonical; it may not exist yet) keeps its own objects:
 * `fetch` and `sync` then never hardlink the source's packs into it. Throws when Git cannot write the config.
 */
export function recordOwnObjects(source: string, workspacePath: string): void {
  git(source, ['config', '--local', `${OWN_OBJECTS_SECTION}.${workspacePath}.hardlinks`, 'false']);
}

/** Drops the records for `workspacePath` (canonical) and every path below it. Never throws. */
export function forgetOwnObjects(source: string, workspacePath: string): void {
  for (const recorded of ownObjectsRecords(source)) {
    if (isAtOrBelow(recorded, workspacePath)) {
      gitMaybe(source, ['config', '--local', '--remove-section', `${OWN_OBJECTS_SECTION}.${recorded}`]);
    }
  }
}

/** Drops the Workler .keep files `git clone --no-hardlinks` copied, so the clone may repack its own copies. Never throws. */
export function dropCopiedKeeps(workspace: string): void {
  try {
    const objects = objectsDir(workspace);
    if (objects === undefined) {
      return;
    }
    const packDir = path.join(objects, 'pack');
    for (const name of fs.readdirSync(packDir)) {
      if (/^pack-[0-9a-f]+\.keep$/.test(name) && isWorklerKeep(path.join(packDir, name))) {
        fs.unlinkSync(path.join(packDir, name));
      }
    }
  } catch (_) {
    // A kept pack only stays whole in the clone; nothing is shared through it.
  }
}

const PENDING_REPACK_KEY = 'workler.repackPending';
const WORKLER_LOCK_PREFIX = 'workler ';
// Git ignores a gc.pid older than this (builtin/gc.c); Workler treats a lock it cannot check the same way.
const STALE_LOCK_MS = 12 * 60 * 60 * 1000;

// Held while packs are linked and repacked: Git's maintenance lock keeps `git maintenance` (and auto-maintenance)
// out, and a running `git gc` announces itself in gc.pid. A string says why not.
function lockMaintenance(gitDir: string, objects: string): (() => void) | string {
  const lock = path.join(objects, 'maintenance.lock');
  try {
    if (holderAlive(path.join(gitDir, 'gc.pid'), '')) {
      return 'git gc is running in the workspace';
    }
    if (readText(lock).startsWith(WORKLER_LOCK_PREFIX) && !holderAlive(lock, WORKLER_LOCK_PREFIX)) {
      fs.rmSync(lock, { force: true });
    }
    fs.writeFileSync(lock, `${WORKLER_LOCK_PREFIX}${process.pid} ${os.hostname()}\n`, { flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EEXIST' ? 'Git maintenance is running in the workspace' : `could not take Git's maintenance lock (${code ?? (error as Error).message})`;
  }
  return () => {
    try {
      fs.rmSync(lock, { force: true });
    } catch (_) {
      // Left behind, it is recognised as Workler's and cleared once this process is gone.
    }
  };
}

// For a `<prefix><pid> <host>` file (Git's gc.pid has no prefix): alive for 12 hours at most, and on this host only
// while that process runs (a reused pid ends with the 12 hours). False when the file does not exist.
function holderAlive(file: string, prefix: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (_) {
    return false;
  }
  if (Date.now() - stat.mtimeMs >= STALE_LOCK_MS) {
    return false;
  }
  const match = new RegExp(`^${prefix}(\\d+) (\\S+)`).exec(readText(file));
  if (match === null || match[2] !== os.hostname()) {
    return true;
  }
  try {
    process.kill(Number(match[1]), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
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
  if (typeof unlock === 'string') {
    return { fetched: fetch(false), line: `packs not shared: ${unlock}` };
  }
  try {
    // Set before any pack changes, so an interrupted run still repacks next time.
    const wasPending = gitMaybe(workspace, ['config', '--local', '--get', PENDING_REPACK_KEY]) === 'true';
    if (!wasPending && gitMaybe(workspace, ['config', '--local', PENDING_REPACK_KEY, 'true']) === undefined) {
      return { fetched: fetch(false), line: 'packs not shared: Git could not write the workspace config' };
    }
    const share = linkMainPacks(ready.mainPacks, path.join(ready.workspaceObjects, 'pack'));
    const fetched = fetch(true);
    let repackProblem: string | undefined;
    if (share.shared + share.released > 0 || wasPending) {
      repackProblem = repackShared(workspace, unmarkedLinks(ready.mainPacks, path.join(ready.workspaceObjects, 'pack')));
    } else {
      gitMaybe(workspace, ['config', '--local', '--unset', PENDING_REPACK_KEY]);
    }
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
  const recordedRoot = gitConfigPath(workspace, 'workler.root');
  if (recordedRoot === undefined || !pathsReferToSameLocation(recordedRoot, main) ||
      ownObjectsRecords(main).some((recorded) => pathsReferToSameLocation(recorded, workspace)) ||
      gitMaybe(workspace, ['config', '--local', '--get', OWN_OBJECTS_KEY]) === 'false') {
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
      // A pack the workspace already has stays as it is: marking a pack a running repack has listed would let that
      // repack delete it. `add` marks clone-time hardlinks before anything else uses the clone.
      if (exists(packFile(target, 'pack'))) {
        continue;
      }
      // Only before the first link: the repack that follows drops the workspace's own copies of what the pack holds.
      const intact = isIntact(pack);
      if (intact === undefined) {
        continue;
      }
      if (!intact) {
        result.note = `main's pack ${pack.hash.slice(0, 12)} is damaged; run "git fsck" in main`;
        continue;
      }
      if (linkPack(pack, target)) {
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

// Hardlinks of main's packs without a Workler .keep (clone-time links in a workspace made before .keep files): the
// repack keeps them whole for this run only, since a lasting .keep could race a repack Git is running.
function unmarkedLinks(mainPacks: Pack[], workspacePackDir: string): string[] {
  return mainPacks
    .filter((pack) => {
      const target: Pack = { hash: pack.hash, dir: workspacePackDir };
      return !exists(packFile(target, 'keep')) && sameFile(packFile(pack, 'pack'), packFile(target, 'pack'));
    })
    .map((pack) => `pack-${pack.hash}.pack`);
}

// A pack ends in the hash of everything before it. So do its .idx and .rev, right after a copy of the pack's hash.
// Undefined when main deleted the pack meanwhile. One command checks a pack once, however many workspaces take it.
function isIntact(pack: Pack): boolean | undefined {
  try {
    const extensions = ['pack', 'idx', ...(exists(packFile(pack, 'rev')) ? ['rev'] : [])];
    // The files, not only their paths: a repack can put others there. No ctime, which a hardlink changes.
    const key = extensions.map((extension) => {
      const file = packFile(pack, extension);
      const { ino, size, mtimeMs } = fs.statSync(file);
      return `${file} ${ino} ${size} ${mtimeMs}`;
    }).join('\n');
    let intact = checkedPacks.get(key);
    if (intact === undefined) {
      const [packHash, ...others] = extensions.map((extension) => trailingHash(pack, extension));
      intact = packHash !== undefined && others.every((hash) => hash !== undefined && hash.previous.equals(packHash.own));
      checkedPacks.set(key, intact);
    }
    return intact;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

const checkedPacks = new Map<string, boolean>();

// The file's last hash when it matches the content before it, and the bytes in front of that. Throws when the file cannot be read.
function trailingHash(pack: Pack, extension: string): { own: Buffer; previous: Buffer } | undefined {
  const length = pack.hash.length / 2;
  const digest = crypto.createHash(length === 20 ? 'sha1' : 'sha256');
  // The bytes not hashed yet stay at the front of the buffer.
  const buffer = Buffer.allocUnsafe(4 * 1024 * 1024);
  let kept = 0;
  const fd = fs.openSync(packFile(pack, extension), 'r');
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, kept, buffer.length - kept, null);
      if (read === 0) break;
      const filled = kept + read;
      const end = Math.max(0, filled - 2 * length);
      digest.update(buffer.subarray(0, end));
      buffer.copyWithin(0, end, filled);
      kept = filled - end;
    }
  } finally {
    fs.closeSync(fd);
  }
  const tail = buffer.subarray(0, kept);
  const previous = tail.subarray(0, -length);
  const own = tail.subarray(-length);
  return digest.update(previous).digest().equals(own) ? { own, previous } : undefined;
}

// .keep first, since Git up to 2.42 lists packs by their .pack and deletes unkept ones it folded; .idx last, since newer
// Git lists packs by it. A pack main deleted meanwhile is skipped; other failures remove this pack's files and throw.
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

// Repacks the workspace's own objects, leaving kept packs and `keep` whole. `-A` turns unreachable objects loose with
// their pack's age instead of dropping them, so Git's own gc prunes them on its usual schedule.
function repackShared(workspace: string, keep: string[]): string | undefined {
  try {
    git(workspace, ['repack', '-A', '-d', '-q', '--no-write-bitmap-index', '--no-pack-kept-objects', ...keep.map((name) => `--keep-pack=${name}`)]);
    gitConfigUnset(workspace, PENDING_REPACK_KEY);
    return undefined;
  } catch (error) {
    // The first line of Git's own error, without the command line in front of it.
    const reason = (error as Error).message.split('\n')[0].replace(/^git repack\b.*? failed:? ?/, '').trim();
    return reason ? `repack failed (${reason})` : 'repack failed';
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
