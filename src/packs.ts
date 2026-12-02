// Lets a workspace share the main project's Git packs through hardlinks instead of storing its own copies.
// Each shared pack carries a Workler-marked .keep, so Git never rewrites it; see docs/guide/sync.md, "Shared packs".
import fs from 'node:fs';
import path from 'node:path';
import { gitMaybe } from './git';

/** The text of the .keep files Workler writes; Git ignores what a .keep holds. Others' .keep files stay untouched. */
const KEEP_MARKER = 'workler: shared with the main project\n';

export interface PackShare {
  /** Packs newly hardlinked from main, or clone-time hardlinks now kept. */
  shared: number;
  /** Size of those packs in bytes. */
  bytes: number;
  /** Workler .keep files dropped because main no longer has their pack, so a repack folds its objects in. */
  released: number;
  /** Why nothing was shared. */
  note?: string;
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
// objects only, and its `.mtimes` must not be shared.
function listPacks(dir: string): Pack[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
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
    const a = fs.statSync(left);
    const b = fs.statSync(right);
    return a.dev === b.dev && a.ino === b.ino;
  } catch (_) {
    return false;
  }
}

/**
 * Hardlinks main's packs that `workspace` lacks into it and marks them with a Workler .keep, and drops Workler .keep
 * files whose pack main no longer has. Never throws: a problem leaves the workspace's store as it was, with a note.
 */
export function shareMainPacks(main: string, workspace: string): PackShare {
  const result: PackShare = { shared: 0, bytes: 0, released: 0 };
  const mainObjects = objectsDir(main);
  const workspaceObjects = objectsDir(workspace);
  if (mainObjects === undefined || workspaceObjects === undefined) {
    return { ...result, note: 'Git could not locate the object stores' };
  }
  const format = (repo: string) => gitMaybe(repo, ['rev-parse', '--show-object-format']);
  if (format(main) !== format(workspace)) {
    return { ...result, note: 'main uses another object format' };
  }
  for (const [label, repo, objects] of [['main', main, mainObjects], ['the workspace', workspace, workspaceObjects]] as const) {
    const reason = cannotShare(repo, objects);
    if (reason !== undefined) {
      return { ...result, note: `${label} ${reason}` };
    }
  }

  const mainPackDir = path.join(mainObjects, 'pack');
  const workspacePackDir = path.join(workspaceObjects, 'pack');
  const mainPacks = listPacks(mainPackDir);
  const mainHashes = new Set(mainPacks.map((pack) => pack.hash));

  try {
    for (const name of fs.readdirSync(workspacePackDir)) {
      const hash = /^pack-([0-9a-f]+)\.keep$/.exec(name)?.[1];
      const keep = path.join(workspacePackDir, name);
      if (hash !== undefined && !mainHashes.has(hash) && isWorklerKeep(keep)) {
        fs.unlinkSync(keep);
        result.released++;
      }
    }

    for (const pack of mainPacks) {
      const target: Pack = { hash: pack.hash, dir: workspacePackDir };
      if (exists(packFile(target, 'keep'))) {
        continue;
      }
      if (exists(packFile(target, 'pack'))) {
        // A clone-time hardlink: keeping it stops a gc in the workspace from rewriting the shared file.
        if (sameFile(packFile(pack, 'pack'), packFile(target, 'pack')) && sameFile(packFile(pack, 'idx'), packFile(target, 'idx'))) {
          fs.writeFileSync(packFile(target, 'keep'), KEEP_MARKER, { flag: 'wx' });
          result.shared++;
          result.bytes += fs.statSync(packFile(target, 'pack')).size;
        }
        continue;
      }
      if (linkPack(pack, target)) {
        result.shared++;
        result.bytes += fs.statSync(packFile(target, 'pack')).size;
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const note = code === 'EXDEV' ? 'the workspace is on another volume' : `could not link (${code ?? (error as Error).message})`;
    return { ...result, note };
  }
  return result;
}

// Git sees a pack through its .idx, so the .idx comes last, after the .keep that protects it. A pack main deleted
// meanwhile is skipped; any other failure removes this pack's links and is thrown.
function linkPack(source: Pack, target: Pack): boolean {
  const made: string[] = [];
  const link = (extension: string): void => {
    fs.linkSync(packFile(source, extension), packFile(target, extension));
    made.push(packFile(target, extension));
  };
  try {
    link('pack');
    if (exists(packFile(source, 'rev'))) {
      link('rev');
    }
    fs.writeFileSync(packFile(target, 'keep'), KEEP_MARKER, { flag: 'wx' });
    made.push(packFile(target, 'keep'));
    link('idx');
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
 * unreachable objects instead of dropping them, so nothing the workspace could reach before is lost.
 */
export function repackShared(workspace: string): string | undefined {
  const result = gitMaybe(workspace, ['repack', '-a', '-d', '-k', '-q', '--no-write-bitmap-index', '--no-pack-kept-objects']);
  return result === undefined ? 'repack failed' : undefined;
}

export function describePackShare(share: PackShare, repackProblem?: string): string | undefined {
  const parts: string[] = [];
  if (share.shared > 0) {
    parts.push(`shared ${share.shared} pack${share.shared === 1 ? '' : 's'}, ${formatBytes(share.bytes)}`);
  }
  if (share.released > 0) {
    parts.push(`stopped sharing ${share.released} pack${share.released === 1 ? '' : 's'} main dropped`);
  }
  if (share.note !== undefined) {
    parts.push(`packs not shared: ${share.note}`);
  }
  if (repackProblem !== undefined) {
    parts.push(repackProblem);
  }
  return parts.length === 0 ? undefined : parts.join('; ');
}

function formatBytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${Math.max(1, Math.round(bytes / 1e3))} kB`;
}
