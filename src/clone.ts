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

// Set to a non-empty value other than "0" to skip cloning, so tests reach the copy path on any file system.
const NO_CLONE_VARIABLE = 'WORKLER_TEST_NO_CLONE';

function cloningDisabled(): boolean {
  const value = process.env[NO_CLONE_VARIABLE];
  return value !== undefined && value !== '' && value !== '0';
}

// A single file up to this size is copied on macOS rather than cloned.
const SMALL_FILE_BYTES = 1024 * 1024;

// Linux FICLONE and libuv report these when the file system or the pair of locations cannot share blocks.
const CANNOT_CLONE = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EINVAL', 'ENOSYS', 'ENOTTY']);

/**
 * Copies `source` (file, folder or symlink, never followed) to `destination`, which must not exist. Symlinks are
 * kept verbatim; modes and timestamps are kept. Errors other than "cannot clone here" propagate.
 */
export function copyTree(source: string, destination: string): TreeCopy {
  const disabled = cloningDisabled() ? `cloning disabled by ${NO_CLONE_VARIABLE}` : undefined;
  if (process.platform === 'win32') {
    return walkCopy(source, destination, disabled ?? 'no clone support on Windows');
  }
  if (disabled !== undefined) {
    return walkCopy(source, destination, disabled);
  }
  if (process.platform === 'darwin') {
    // Starting osascript takes ~25 ms, far longer than copying a small file or remaking a link.
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink() || (stat.isFile() && stat.size <= SMALL_FILE_BYTES)) {
      return walkCopy(source, destination, stat.isFile() ? 'small file' : undefined);
    }
    const failure = cloneWithClonefile(source, destination);
    if (failure === undefined) {
      const scan = restoreFolderTimes(source, destination);
      const result: CopyResult = scan.files === 0 ? copiedResult(0, 0) : { method: 'cloned', cloned: scan.files, copied: 0 };
      return { result, venvs: scan.venvs };
    }
    return walkCopy(source, destination, failure);
  }
  return walkCopy(source, destination);
}

function copiedResult(cloned: number, copied: number, reason?: string): CopyResult {
  if (cloned + copied === 0) {
    return { method: 'copied', cloned: 0, copied: 0, reason: 'no files to clone' };
  }
  const method = copied === 0 ? 'cloned' : cloned === 0 ? 'copied' : 'mixed';
  return { method, cloned, copied, ...(method === 'cloned' || reason === undefined ? {} : { reason }) };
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

// Node cannot clone on macOS (FICLONE_FORCE is ENOSYS; `cp -c` and FICLONE copy in full silently). clonefile(2)
// clones a whole tree in one call, writes nothing on failure, and JavaScript for Automation reaches it without a dependency.
const CLONEFILE_SCRIPT = `function run(argv) {
  ObjC.bindFunction('clonefile', ['int', ['char *', 'char *', 'unsigned int']]);
  ObjC.bindFunction('__error', ['int *', []]);
  return $.clonefile(argv[0], argv[1], 1) === 0 ? 'cloned' : 'errno ' + $.__error()[0];
}`;

// Far above what a clone takes (20,000 files in under a second); past it a stuck osascript is given up on.
const CLONEFILE_TIMEOUT_MS = 10 * 60 * 1000;

const DARWIN_EXDEV = 18;
const DARWIN_ENOTSUP = 45;
const DARWIN_ENOSYS = 78;
const DARWIN_EOPNOTSUPP = 102;

// Undefined when cloned; otherwise why not, with nothing left at `destination`. Any other clonefile error (EACCES,
// ENOSPC, EEXIST) is thrown: an ordinary copy would only fail the same way, later.
function cloneWithClonefile(source: string, destination: string): string | undefined {
  // Paths go in as arguments, never into the script text. Flag 1 is CLONE_NOFOLLOW: a symlink source stays a link.
  const run = spawnSync('osascript', ['-l', 'JavaScript', '-e', CLONEFILE_SCRIPT, source, destination], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: CLONEFILE_TIMEOUT_MS,
  });
  const output = run.stdout?.trim() ?? '';
  if (output === 'cloned' && run.status === 0) {
    return undefined;
  }
  const errno = /^errno (\d+)$/.exec(output);
  if (run.error || run.status !== 0 || errno === null) {
    const detail = run.error?.message ?? (run.stderr?.trim() || `exit code ${run.status}`);
    removeLeftover(destination);
    return `osascript could not call clonefile (${detail.split('\n')[0]})`;
  }
  const code = Number(errno[1]);
  if ([DARWIN_EXDEV, DARWIN_ENOTSUP, DARWIN_EOPNOTSUPP, DARWIN_ENOSYS].includes(code)) {
    removeLeftover(destination);
  }
  if (code === DARWIN_EXDEV) {
    return 'another volume, or a file system without clones';
  }
  if (code === DARWIN_ENOTSUP || code === DARWIN_EOPNOTSUPP || code === DARWIN_ENOSYS) {
    return 'the file system cannot clone';
  }
  throw Object.assign(new Error(`${errnoName(code)}: cannot clone ${source} to ${destination}`), { code: errnoName(code) });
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
  const root = fs.lstatSync(destination);
  if (root.isDirectory()) {
    visit('');
  } else if (root.isFile()) {
    scan.files = 1;
  } else if (!root.isSymbolicLink()) {
    throw specialFileError(destination);
  }
  return scan;
}

// Sockets, FIFOs and devices: Node cannot make them, and a copy holding them would never match its source.
function specialFileError(entry: string): Error {
  return new Error(`cannot copy ${entry}: not a file, folder or symbolic link`);
}

function noteEntry(scan: Scan, relative: string, entry: fs.Dirent): void {
  if (!entry.isFile() && !entry.isDirectory() && !entry.isSymbolicLink()) {
    throw specialFileError(path.join(relative, entry.name));
  }
  if (entry.isFile()) {
    scan.files++;
    if (entry.name === 'pyvenv.cfg') {
      scan.venvs.push(relative.split(path.sep).join('/'));
    }
  }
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
  return { result: copiedResult(state.cloned, state.copied, state.reason), venvs: state.venvs };
}

function copyEntry(source: string, destination: string, relative: string, state: WalkState): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    copyLink(source, destination);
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
    throw specialFileError(source);
  }
  copyFile(source, destination, state);
  if (relative !== '' && path.basename(source) === 'pyvenv.cfg') {
    state.venvs.push(path.posix.dirname(relative) === '.' ? '' : path.posix.dirname(relative));
  }
  fs.utimesSync(destination, stat.atime, stat.mtime);
}

// The link as written. On Windows a folder link with an absolute target (every junction, such as pnpm's) is made
// a junction, and a relative one falls back to a junction where symlinks need Developer Mode or an elevated shell.
function copyLink(source: string, destination: string): void {
  const target = fs.readlinkSync(source);
  if (process.platform === 'win32' && path.isAbsolute(target) && isDirectoryTarget(source)) {
    fs.symlinkSync(target, destination, 'junction');
    return;
  }
  // Windows: the type comes from the source, since a relative target may not be copied yet.
  const directory = process.platform === 'win32' && isDirectoryTarget(source);
  try {
    fs.symlinkSync(target, destination, directory ? 'dir' : undefined);
  } catch (error) {
    // A junction whose target is gone still has an absolute target; it can only be remade as a junction.
    const dangling = process.platform === 'win32' && path.isAbsolute(target) && !fs.existsSync(source);
    if (!(directory || dangling) || (error as NodeJS.ErrnoException).code !== 'EPERM') {
      throw error;
    }
    fs.symlinkSync(path.resolve(path.dirname(source), target), destination, 'junction');
  }
}

function isDirectoryTarget(link: string): boolean {
  try {
    return fs.statSync(link).isDirectory();
  } catch (_) {
    return false;
  }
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
