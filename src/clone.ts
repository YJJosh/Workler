// Copies a rule's file or folder, cloning (copy-on-write) where the file system can, and reports which
// one it did. A clone shares blocks with its source until either side writes, so it costs no space up front.
// Design notes: docs/guide/rules.md, "Clones and copies".
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How a copied rule's files reached the workspace. */
export interface CopyResult {
  /**
   * 'cloned': every file shares its blocks with the source until one side changes it (APFS, Btrfs, XFS).
   * 'copied': ordinary byte-for-byte copies. 'mixed': some of each.
   */
  method: 'cloned' | 'copied' | 'mixed';
  /** Regular files cloned. */
  cloned: number;
  /** Regular files copied byte for byte. */
  copied: number;
  /** Why files were copied rather than cloned. */
  reason?: string;
}

export interface TreeCopy {
  result: CopyResult;
  /** Folders holding a `pyvenv.cfg`, relative with forward slashes ('' for the copy itself). */
  venvs: string[];
}

/** Set to a non-empty value other than "0" to skip cloning, so tests reach the copy path on any file system. */
const NO_CLONE_VARIABLE = 'WORKLER_TEST_NO_CLONE';

function cloningDisabled(): boolean {
  const value = process.env[NO_CLONE_VARIABLE];
  return value !== undefined && value !== '' && value !== '0';
}

// Linux FICLONE and libuv report these when the file system or the pair of locations cannot share blocks.
const CANNOT_CLONE = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS', 'ENOTTY']);

/**
 * Copies `source` (file, folder or symlink, never followed) to `destination`, which must not exist. Symlinks are
 * kept verbatim; modes and timestamps are kept. Errors other than "cannot clone here" propagate.
 */
export function copyTree(source: string, destination: string): TreeCopy {
  if (process.platform === 'win32') {
    copyWithNode(source, destination);
    const scan = scanCopy(destination);
    return { result: { method: 'copied', cloned: 0, copied: scan.files, reason: 'no clone support on Windows' }, venvs: scan.venvs };
  }
  if (cloningDisabled()) {
    return walkCopy(source, destination, `cloning disabled by ${NO_CLONE_VARIABLE}`);
  }
  if (process.platform === 'darwin') {
    const failure = cloneWithClonefile(source, destination);
    if (failure === undefined) {
      const scan = restoreFolderTimes(source, destination);
      return { result: { method: 'cloned', cloned: scan.files, copied: 0 }, venvs: scan.venvs };
    }
    return walkCopy(source, destination, failure);
  }
  return walkCopy(source, destination);
}

export function describeCopyResult(result: CopyResult): string {
  switch (result.method) {
    case 'cloned':
      return 'cloned';
    case 'copied':
      return result.reason === undefined ? 'copied' : `copied: ${result.reason}`;
    case 'mixed':
      return `mixed: ${formatCount(result.cloned)} cloned, ${formatCount(result.copied)} copied`;
  }
}

function formatCount(count: number): string {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// Node cannot clone on macOS: COPYFILE_FICLONE_FORCE fails with ENOSYS and COPYFILE_FICLONE copies in full, and
// `cp -c` or NSFileManager fall back to copies silently. clonefile(2) clones a whole tree in one call and fails
// without writing anything across volumes or on HFS+. JavaScript for Automation reaches it with no dependency.
const CLONEFILE_SCRIPT = `function run(argv) {
  ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'unsigned int']]);
  ObjC.bindFunction('__error', ['int *', []]);
  return $.clonefile(argv[0], argv[1], 1) === 0 ? '0' : String($.__error()[0]);
}`;

const DARWIN_EEXIST = 17;
const DARWIN_EXDEV = 18;
const DARWIN_ENOTSUP = 45;
const DARWIN_EOPNOTSUPP = 102;

// Undefined when cloned; otherwise why not, with nothing left at `destination`.
function cloneWithClonefile(source: string, destination: string): string | undefined {
  // Paths go in as arguments, never into the script text. Flag 1 is CLONE_NOFOLLOW: a symlink source stays a link.
  const run = spawnSync('osascript', ['-l', 'JavaScript', '-e', CLONEFILE_SCRIPT, source, destination], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = run.stdout?.trim() ?? '';
  if (run.error || run.status !== 0 || !/^\d+$/.test(output)) {
    const detail = run.error?.message ?? (run.stderr?.trim() || `exit code ${run.status}`);
    removeLeftover(destination);
    return `osascript could not call clonefile (${detail.split('\n')[0]})`;
  }
  const errno = Number(output);
  if (errno === 0) {
    return undefined;
  }
  if (errno === DARWIN_EEXIST) {
    throw new Error(`cannot copy to ${destination}: it already exists`);
  }
  removeLeftover(destination);
  if (errno === DARWIN_EXDEV) {
    return 'another volume, or a file system without clones';
  }
  if (errno === DARWIN_ENOTSUP || errno === DARWIN_EOPNOTSUPP) {
    return 'the file system cannot clone';
  }
  return `clonefile failed with ${errnoName(errno)}`;
}

function errnoName(errno: number): string {
  const name = Object.entries(os.constants.errno).find(([, value]) => value === errno)?.[0];
  return name ?? `errno ${errno}`;
}

// `destination` is a fresh staging name, so whatever a failed clone left there is its own.
function removeLeftover(destination: string): void {
  fs.rmSync(destination, { recursive: true, force: true });
}

interface Scan {
  files: number;
  venvs: string[];
}

// clonefile(2) keeps file times but gives folders the time of the clone; the copy keeps the source's.
function restoreFolderTimes(source: string, destination: string): Scan {
  const scan: Scan = { files: 0, venvs: [] };
  const visit = (relative: string): void => {
    const copied = path.join(destination, relative);
    for (const entry of fs.readdirSync(copied, { withFileTypes: true })) {
      noteEntry(scan, relative, entry);
      if (entry.isDirectory()) {
        visit(path.join(relative, entry.name));
      }
    }
    try {
      const stat = fs.lstatSync(path.join(source, relative));
      if (stat.isDirectory()) {
        fs.utimesSync(copied, stat.atime, stat.mtime);
      }
    } catch (error) {
      // The source folder went away after it was cloned: the clone's own time stays.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  };
  if (fs.lstatSync(destination).isDirectory()) {
    visit('');
  } else if (fs.lstatSync(destination).isFile()) {
    scan.files = 1;
  }
  return scan;
}

function noteEntry(scan: Scan, relative: string, entry: fs.Dirent): void {
  if (entry.isFile()) {
    scan.files++;
    if (entry.name === 'pyvenv.cfg') {
      scan.venvs.push(relative.split(path.sep).join('/'));
    }
  }
}

function scanCopy(destination: string): Scan {
  const scan: Scan = { files: 0, venvs: [] };
  const visit = (relative: string): void => {
    for (const entry of fs.readdirSync(path.join(destination, relative), { withFileTypes: true })) {
      noteEntry(scan, relative, entry);
      if (entry.isDirectory()) {
        visit(path.join(relative, entry.name));
      }
    }
  };
  const stat = fs.lstatSync(destination);
  if (stat.isDirectory()) {
    visit('');
  } else if (stat.isFile()) {
    scan.files = 1;
  }
  return scan;
}

function copyWithNode(source: string, destination: string): void {
  fs.cpSync(source, destination, {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    // Newer Node's native copy follows Windows junctions; any filter forces the lstat-based JS path, which
    // keeps them as links.
    filter: () => true,
    // Otherwise Node makes relative links (node_modules/.bin) absolute, pointing back into the source.
    verbatimSymlinks: true,
  });
}

interface WalkState {
  // Undefined while files are still tried as clones.
  reason?: string;
  cloned: number;
  copied: number;
  venvs: string[];
}

// lstat-based, so no link is ever followed. Each file is a reflink where the file system allows (Linux Btrfs,
// XFS); plain COPYFILE_FICLONE would fall back to a full copy silently and hide which one happened.
function walkCopy(source: string, destination: string, reason?: string): TreeCopy {
  const state: WalkState = { reason, cloned: 0, copied: 0, venvs: [] };
  copyEntry(source, destination, '', state);
  const method = state.copied === 0 && state.cloned > 0 ? 'cloned' : state.cloned === 0 ? 'copied' : 'mixed';
  const why = state.reason ?? (state.cloned + state.copied === 0 ? 'no files to clone' : undefined);
  return {
    result: { method, cloned: state.cloned, copied: state.copied, ...(method === 'cloned' || why === undefined ? {} : { reason: why }) },
    venvs: state.venvs,
  };
}

function copyEntry(source: string, destination: string, relative: string, state: WalkState): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
    return;
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination);
    for (const name of fs.readdirSync(source)) {
      copyEntry(path.join(source, name), path.join(destination, name), relative === '' ? name : `${relative}/${name}`, state);
    }
    // Last, so a read-only source folder still lets its entries in.
    fs.chmodSync(destination, stat.mode & 0o7777);
    fs.utimesSync(destination, stat.atime, stat.mtime);
    return;
  }
  if (!stat.isFile()) {
    throw new Error(`cannot copy ${source}: not a file, folder or symbolic link`);
  }
  copyFile(source, destination, state);
  if (path.basename(source) === 'pyvenv.cfg') {
    state.venvs.push(path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative));
  }
  fs.utimesSync(destination, stat.atime, stat.mtime);
}

function copyFile(source: string, destination: string, state: WalkState): void {
  if (state.reason === undefined) {
    try {
      fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE_FORCE | fs.constants.COPYFILE_EXCL);
      state.cloned++;
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!CANNOT_CLONE.has(code)) {
        throw error;
      }
      state.reason = cloneFailureReason(code);
      // libuv may leave the empty file it opened.
      fs.rmSync(destination, { force: true });
    }
  }
  fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
  state.copied++;
}

function cloneFailureReason(code: string): string {
  switch (code) {
    case 'EXDEV':
      return 'source and workspace are on different file systems';
    case 'ENOTSUP':
    case 'EOPNOTSUPP':
      return 'the file system cannot clone';
    default:
      return 'no clone support here';
  }
}
