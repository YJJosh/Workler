import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACES_DIR_NAMES } from './constants';
import { LockError } from './errors';
import type { LockHolder } from './errors';
import { assertSafeWorkspacesDirectory, workspacesDirPath } from './workspaces';

// A JSON file created with O_EXCL in the project's workspaces folder (workspacesDirName). listWorkspaces
// only reads directories, so it never shows up as a workspace.

const LOCK_FILE_NAME = '.workler.lock';
// A new lock is briefly empty or partial while its owner writes it, so
// malformed content is reclaimed only after this age.
const MALFORMED_LOCK_STALE_MS = 30_000;

/** In the folder `workspacesDirName` picks, so every Workler version that agrees on the folder shares the lock. */
export function projectLockPath(root: string): string {
  return path.join(workspacesDirPath(root), LOCK_FILE_NAME);
}

export interface ProjectLock {
  path: string;
  release(): void;
}

function readLockHolder(lockPath: string): LockHolder | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (typeof parsed?.pid === 'number' && typeof parsed?.hostname === 'string') {
      return {
        pid: parsed.pid,
        hostname: parsed.hostname,
        operation: typeof parsed.operation === 'string' ? parsed.operation : 'unknown',
        createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : 'unknown',
        token: typeof parsed.token === 'string' ? parsed.token : undefined,
      };
    }
  } catch (_) {
    // Unreadable or torn lock file: treated as stale below.
  }
  return undefined;
}

// Stale only when the owner is provably dead. Another host's lock cannot be
// checked, so it is never stale.
function isStale(lockPath: string, holder: LockHolder | undefined): boolean {
  if (!holder) {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs >= MALFORMED_LOCK_STALE_MS;
    } catch {
      return true;
    }
  }
  if (holder.hostname !== os.hostname()) {
    return false;
  }
  try {
    // Signal 0 probes for existence without sending anything.
    process.kill(holder.pid, 0);
    return false;
  } catch (error) {
    // ESRCH: no such process. EPERM: exists but owned by someone else.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

// Two processes can both judge one dead lock stale; deleting by path after that would let the slower one delete the
// lock the faster one just took. A second `wx` file serializes reclaiming, and the holder is re-read inside it. The
// guard names its holder like the lock does, so only a dead holder's guard is cleared.
function removeIfStillStale(lockPath: string, seen: LockHolder | undefined): boolean {
  const guard = `${lockPath}.reclaim`;
  const token = randomUUID();
  const mine = JSON.stringify({ pid: process.pid, hostname: os.hostname(), operation: 'reclaim', createdAt: new Date().toISOString(), token });
  for (let attempt = 0; ; attempt++) {
    try {
      fs.writeFileSync(guard, mine, { flag: 'wx' });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) {
        return false;
      }
      const holder = readLockHolder(guard);
      if (!isStale(guard, holder) || readLockHolder(guard)?.token !== holder?.token) {
        return false;
      }
      fs.rmSync(guard, { force: true });
    }
  }
  try {
    const current = readLockHolder(lockPath);
    if (current?.token !== seen?.token || !isStale(lockPath, current)) {
      return !fs.existsSync(lockPath);
    }
    fs.rmSync(lockPath, { force: true });
    return true;
  } finally {
    if (readLockHolder(guard)?.token === token) {
      fs.rmSync(guard, { force: true });
    }
  }
}

export function acquireProjectLock(root: string, operation: string): ProjectLock {
  let lock: ProjectLock | undefined = acquireLockFile(root, operation);
  try {
    // An older Workler creates .worktrees/ for its own lock; once that exists, the lock lives there.
    if (projectLockPath(root) !== lock.path) {
      const moved: ProjectLock = lock;
      lock = undefined;
      moved.release();
      lock = acquireLockFile(root, operation);
    }
    // A live lock in the other folder was taken before the folder in use changed; it still counts.
    for (const name of WORKSPACES_DIR_NAMES) {
      const other = path.join(root, name, LOCK_FILE_NAME);
      if (other === lock.path || !fs.existsSync(other)) {
        continue;
      }
      const holder = readLockHolder(other);
      if (!isStale(other, holder) || !removeIfStillStale(other, holder)) {
        throw new LockError(other, readLockHolder(other) ?? holder);
      }
    }
    return lock;
  } catch (error) {
    lock?.release();
    throw error;
  }
}

function acquireLockFile(root: string, operation: string): ProjectLock {
  const lockPath = projectLockPath(root);
  // init locks before the workspaces folder exists. Reject existing symlinks or junctions
  // before mkdir; checking again afterwards narrows the substitution race.
  assertSafeWorkspacesDirectory(root);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  assertSafeWorkspacesDirectory(root);

  const holder: LockHolder = {
    pid: process.pid,
    hostname: os.hostname(),
    operation,
    createdAt: new Date().toISOString(),
    token: randomUUID(),
  };

  // After reclaiming a stale lock, a second EEXIST means a live process won.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeSync(fd, JSON.stringify(holder, null, 2));
      } finally {
        fs.closeSync(fd);
      }
      return {
        path: lockPath,
        release() {
          // Never unlink a lock another process took after ours was removed.
          // A token, not the PID, since PIDs repeat across PID namespaces.
          const current = readLockHolder(lockPath);
          if (current?.token === holder.token) {
            fs.rmSync(lockPath, { force: true });
          }
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const existing = readLockHolder(lockPath);
      if (attempt === 0 && isStale(lockPath, existing) && removeIfStillStale(lockPath, existing)) {
        continue;
      }
      throw new LockError(lockPath, readLockHolder(lockPath) ?? existing);
    }
  }
  // Unreachable: the loop either returns or throws.
  throw new LockError(lockPath, readLockHolder(lockPath));
}

export function withProjectLock<T>(root: string, operation: string, fn: () => T): T {
  const lock = acquireProjectLock(root, operation);
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** Takes the locks outermost first and releases them in reverse order. */
export function withProjectLocks<T>(roots: readonly string[], operation: string, fn: () => T): T {
  const first = roots[0];
  if (first === undefined) {
    return fn();
  }
  return withProjectLock(first, operation, () => withProjectLocks(roots.slice(1), operation, fn));
}
