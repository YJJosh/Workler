import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACES_DIR_NAMES } from './constants';

/** One spelling across symlinks, macOS /var -> /private/var and Windows 8.3 short names; a missing path resolves lexically. */
export function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync.native(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function pathsReferToSameLocation(left: string, right: string): boolean {
  const leftCanonical = canonicalPath(left);
  const rightCanonical = canonicalPath(right);
  return process.platform === 'win32'
    ? leftCanonical.toLowerCase() === rightCanonical.toLowerCase()
    : leftCanonical === rightCanonical;
}

export function assertInside(root: string, child: string, message: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(child));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(message);
  }
}

/**
 * The first symlink or junction ancestor through which `child` could escape `root` before a destructive
 * action. `child` itself is not checked, so a rule may replace a symlink at its own target path.
 */
export function findSymlinkAncestor(root: string, child: string): string | undefined {
  assertInside(root, child, 'path escaped its expected root');
  const relative = path.relative(path.resolve(root), path.resolve(child));
  const parts = relative.split(path.sep).filter(Boolean);
  let current = path.resolve(root);

  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        return current;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }
  return undefined;
}

// Windows: antivirus scanners and the search indexer briefly hold freshly written files open, so moving them fails
// with EPERM, EACCES or EBUSY for a moment; npm's graceful-fs retries the same way.
export function renameWithRetry(from: string | Buffer, to: string | Buffer): void {
  const deadline = Date.now() + 3000;
  for (let wait = 10; ; wait = Math.min(wait * 2, 250)) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EACCES' && process.platform === 'darwin' && renameReadOnlyFolder(from, to)) {
        return;
      }
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || Date.now() >= deadline) {
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
}

// macOS 15 refuses (EACCES) to rename a folder its owner cannot write, even within one parent; macOS 26 allows it.
// False, with nothing changed, when `from` is not such a folder or cannot be made writable.
function renameReadOnlyFolder(from: string | Buffer, to: string | Buffer): boolean {
  let mode: number;
  try {
    const stat = fs.lstatSync(from);
    if (!stat.isDirectory() || (stat.mode & 0o200) !== 0) {
      return false;
    }
    mode = stat.mode & 0o7777;
    fs.chmodSync(from, mode | 0o200);
  } catch (_) {
    return false;
  }
  try {
    fs.renameSync(from, to);
  } catch (error) {
    fs.chmodSync(from, mode);
    throw error;
  }
  try {
    fs.chmodSync(to, mode);
  } catch (_) {
    // The move is done; the folder only stays writable.
  }
  return true;
}

/**
 * Moves a finished staging entry to `destination` without replacing anything that appeared there meanwhile; the entry
 * keeps its identity. Throws EEXIST.
 */
export function installNew(staged: string, destination: string): void {
  const stat = fs.lstatSync(staged);
  if (stat.isFile()) {
    let linked = false;
    try {
      fs.linkSync(staged, destination);
      linked = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw error;
      }
      // No hardlinks on this file system (FAT, some network shares).
    }
    if (linked) {
      try {
        fs.unlinkSync(staged);
      } catch (_) {
        // The file is in place; only its staging name stays behind.
      }
      return;
    }
  }
  // A folder, a link (Node's link() would follow it on macOS) or a file without hardlinks: checked, then moved. Node has
  // no rename that refuses to replace, and renaming onto an empty folder fails for a read-only folder on macOS.
  if (entryExists(destination)) {
    throw Object.assign(new Error(`EEXIST: ${destination} appeared while it was being copied`), { code: 'EEXIST' });
  }
  renameWithRetry(staged, destination);
}

function entryExists(entry: string): boolean {
  try {
    fs.lstatSync(entry);
    return true;
  } catch (_) {
    return false;
  }
}

/** Deletes a tree Workler made (a workspace, a staging or backup entry), making read-only folders in it writable first if needed. */
export function removeTree(entry: string): void {
  try {
    fs.rmSync(entry, { recursive: true, force: true });
    return;
  } catch (_) {
    // Retried below once every folder is writable.
  }
  const makeWritable = (current: string): void => {
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory()) {
      return;
    }
    fs.chmodSync(current, stat.mode | 0o700);
    for (const name of fs.readdirSync(current)) {
      makeWritable(path.join(current, name));
    }
  };
  makeWritable(entry);
  fs.rmSync(entry, { recursive: true, force: true });
}

/** Replaces or creates a file in one step, keeping the permissions of the one it replaces. */
export function replaceFile(filePath: string, content: string | Buffer): void {
  const staged = `${filePath}.${randomUUID()}.tmp`;
  const mode = entryExists(filePath) ? fs.statSync(filePath).mode & 0o777 : undefined;
  try {
    fs.writeFileSync(staged, content, { flag: 'wx', ...(mode === undefined ? {} : { mode }) });
    if (mode !== undefined) {
      fs.chmodSync(staged, mode);
    }
    renameWithRetry(staged, filePath);
  } catch (error) {
    fs.rmSync(staged, { force: true });
    throw error;
  }
}

/** False, with nothing written, when `filePath` is a link to nothing: writing would create a file wherever it points. */
export function addLineIfMissing(filePath: string, line: string): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (isBrokenSymlink(filePath)) {
    return false;
  }

  let text = '';
  if (fs.existsSync(filePath)) {
    text = fs.readFileSync(filePath, 'utf8');
  }

  const lines = text.split(/\r?\n/).map((item) => item.trim());
  if (lines.includes(line)) {
    return true;
  }

  const prefix = text && !text.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(filePath, `${prefix}${line}\n`);
  return true;
}

export function isBrokenSymlink(filePath: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (_) {
    return false;
  }
  return stat.isSymbolicLink() && !fs.existsSync(filePath);
}

export function isCorrectSymlink(destination: string, source: string): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(destination);
  } catch (_) {
    return false;
  }

  if (!stat.isSymbolicLink()) {
    return false;
  }

  const linkTarget = fs.readlinkSync(destination);
  const resolved = path.resolve(path.dirname(destination), linkTarget);
  return path.resolve(resolved) === path.resolve(source);
}

function filesHaveSameContent(left: string, right: string): boolean {
  const bufferSize = 64 * 1024;
  const leftBuffer = Buffer.alloc(bufferSize);
  const rightBuffer = Buffer.alloc(bufferSize);
  const leftFd = fs.openSync(left, 'r');

  try {
    const rightFd = fs.openSync(right, 'r');
    try {
      while (true) {
        const leftRead = fs.readSync(leftFd, leftBuffer, 0, bufferSize, null);
        const rightRead = fs.readSync(rightFd, rightBuffer, 0, bufferSize, null);
        if (leftRead !== rightRead) {
          return false;
        }
        if (leftRead === 0) {
          return true;
        }
        if (!leftBuffer.subarray(0, leftRead).equals(rightBuffer.subarray(0, rightRead))) {
          return false;
        }
      }
    } finally {
      fs.closeSync(rightFd);
    }
  } finally {
    fs.closeSync(leftFd);
  }
}

// An absolute link into the tree may use the alias or the canonical spelling.
function rootSpellings(...roots: string[]): string[] {
  return [...new Set(roots.flatMap((root) => [path.resolve(root), canonicalPath(root)]))];
}

// `target` with the folders above its last part resolved (macOS /var is /private/var), the part itself kept: a link
// there may lead anywhere. A missing tail stays as written below its nearest existing folder.
function folderSpelling(target: string): string {
  let anchor = path.dirname(path.resolve(target));
  const missing = [path.basename(target)];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(anchor), ...missing);
    } catch (_) {
      const parent = path.dirname(anchor);
      if (parent === anchor) {
        return path.resolve(target);
      }
      missing.unshift(path.basename(anchor));
      anchor = parent;
    }
  }
}

// The part of `target` below one of `roots`, tried as written and then as resolved; undefined when outside.
function placeBelow(roots: string[], target: string): string | undefined {
  if (!path.isAbsolute(target) || roots.length === 0) {
    return undefined;
  }
  for (const spelling of new Set([target, folderSpelling(target)])) {
    for (const root of roots) {
      const inside = path.relative(root, spelling);
      if (isBelow(inside)) {
        return inside;
      }
    }
  }
  // The full resolution only counts when it lands on a root itself: an alias of the project folder.
  const whole = canonicalPath(target);
  return roots.some((root) => path.relative(root, whole) === '') ? '' : undefined;
}

/** `relative` (from path.relative) stays at or below its starting folder: not `..`, not `../x`, not absolute. */
export function isBelow(relative: string): boolean {
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// An absolute target inside the tree, made relative to the link's directory.
function internalLinkTarget(roots: string[], relativeLinkPath: string, target: string): string | undefined {
  const inside = placeBelow(roots, target);
  return inside === undefined ? undefined : path.relative(path.dirname(relativeLinkPath), inside) || '.';
}

// An absolute target elsewhere in the main project, relative to the project root. Links into the workspaces folder
// lead to other workspaces and stay.
function projectLinkTarget(projectRoots: string[], target: string): string | undefined {
  const inside = placeBelow(projectRoots, target);
  if (inside === undefined) {
    return undefined;
  }
  return WORKSPACES_DIR_NAMES.includes(inside.split(path.sep)[0].toLowerCase()) ? undefined : inside;
}

/** The main project and the workspace a copy goes to, so links into the project can follow it. */
export interface ProjectPair {
  project: string;
  workspace: string;
  /** Another spelling of the project, such as where a linked parent's folder really lives. */
  projectAlias?: string;
}

/**
 * The pair for a rule whose files come from `content`. When `project` is a workspace whose link led into a project it
 * descends from (`ancestors`, nearest first), the nearest one holding `content` also counts as the project.
 */
export function projectPairFor(project: string, workspace: string, content: string, ancestors: string[]): ProjectPair {
  if (placeBelow(rootSpellings(project), content) !== undefined) {
    return { project, workspace };
  }
  const owner = ancestors.find((ancestor) => placeBelow(rootSpellings(ancestor), content) !== undefined);
  return owner === undefined ? { project, workspace } : { project, workspace, projectAlias: owner };
}

function projectSpellings(pair: ProjectPair | undefined, side: 'project' | 'workspace'): string[] {
  if (pair === undefined) {
    return [];
  }
  return side === 'workspace' ? rootSpellings(pair.workspace) : rootSpellings(pair.project, ...(pair.projectAlias === undefined ? [] : [pair.projectAlias]));
}

/**
 * Re-aims absolute links at the copy, so the copy never writes the source's files: links into the copied tree
 * become relative, and links elsewhere into `pair.project` point at the same place in `pair.workspace`.
 * `finalRoot` is where a staged copy ends up: Windows junctions store absolute targets only.
 */
export function rebaseInternalLinks(
  sourceRoot: string,
  copyRoot: string,
  finalRoot: string,
  sourceAlias: string = sourceRoot,
  pair?: ProjectPair,
): void {
  const roots = rootSpellings(sourceAlias, sourceRoot);
  const projectRoots = projectSpellings(pair, 'project');
  const rootStat = fs.lstatSync(copyRoot);
  if (rootStat.isSymbolicLink() && pair !== undefined) {
    // The rule's source is itself a link: only a target elsewhere in the project can be re-aimed.
    const inProject = projectLinkTarget(projectRoots, fs.readlinkSync(copyRoot));
    if (inProject !== undefined) {
      relink(copyRoot, path.join(canonicalPath(pair.workspace), inProject), path.dirname(finalRoot));
    }
    return;
  }
  if (!rootStat.isDirectory()) {
    return;
  }

  const visit = (relativeDir: string): void => {
    const dir = path.join(copyRoot, relativeDir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relativePath = path.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        visit(relativePath);
        continue;
      }
      if (!entry.isSymbolicLink()) {
        continue;
      }

      const linkPath = path.join(copyRoot, relativePath);
      const current = fs.readlinkSync(linkPath);
      const internal = internalLinkTarget(roots, relativePath, current);
      const inProject = internal === undefined && pair !== undefined ? projectLinkTarget(projectRoots, current) : undefined;
      if (internal === undefined && inProject === undefined) {
        continue;
      }
      const rebased = internal ?? path.join(canonicalPath((pair as ProjectPair).workspace), inProject as string);
      relink(linkPath, rebased, path.join(finalRoot, relativeDir));
    }
  };
  visit('');
}

// Replaces the link at `linkPath` with one to `target` (relative to `finalDir`, where the link ends up), keeping
// its folder's time and mode: a copy keeps read-only folders read-only.
function relink(linkPath: string, target: string, finalDir: string): void {
  let type: fs.symlink.Type | undefined;
  let written = target;
  if (process.platform === 'win32') {
    // Asked of the link as copied: the new target may not exist in the workspace.
    let isDirectory = false;
    try {
      isDirectory = fs.statSync(linkPath).isDirectory();
    } catch (_) {
      // Broken link: nothing to tell a directory from a file by.
    }
    if (isDirectory) {
      type = 'junction';
      written = path.resolve(finalDir, target);
    }
  }
  const dir = path.dirname(linkPath);
  const dirStat = fs.statSync(dir);
  const readOnly = process.platform !== 'win32' && (dirStat.mode & 0o200) === 0;
  if (readOnly) {
    fs.chmodSync(dir, dirStat.mode | 0o200);
  }
  try {
    fs.unlinkSync(linkPath);
    fs.symlinkSync(written, linkPath, type);
  } finally {
    if (readOnly) {
      fs.chmodSync(dir, dirStat.mode);
    }
    fs.utimesSync(dir, dirStat.atime, dirStat.mtime);
  }
}

// Internal links compare by where they land, and links into the project by where they land in it, so both match
// their rebased copy. On Windows, older Node versions add a trailing separator to junction targets.
function comparableLinkTarget(roots: string[], projectRoots: string[], relativeLinkPath: string, linkPath: string): string {
  const target = fs.readlinkSync(linkPath);
  const internal = internalLinkTarget(roots, relativeLinkPath, target);
  if (internal !== undefined) {
    return internal;
  }
  const inProject = projectLinkTarget(projectRoots, target);
  if (inProject !== undefined) {
    return `\0project${path.sep}${inProject}`;
  }
  return process.platform === 'win32' && path.isAbsolute(target) ? path.resolve(target) : target;
}

/**
 * `leftAlias`: the path `left` was reached by, used to classify internal links. With `pair`, a link on the left
 * into `pair.project` matches one on the right to the same place in `pair.workspace`.
 */
export function pathsHaveSameContent(left: string, right: string, leftAlias: string = left, pair?: ProjectPair): boolean {
  return treesHaveSameContent(left, right, '', {
    left: rootSpellings(leftAlias, left),
    right: rootSpellings(right),
    leftProject: projectSpellings(pair, 'project'),
    rightProject: projectSpellings(pair, 'workspace'),
  });
}

interface ComparedRoots {
  left: string[];
  right: string[];
  leftProject: string[];
  rightProject: string[];
}

function treesHaveSameContent(leftRoot: string, rightRoot: string, relativePath: string, roots: ComparedRoots): boolean {
  const left = path.join(leftRoot, relativePath);
  const right = path.join(rightRoot, relativePath);
  let leftStat: fs.Stats;
  let rightStat: fs.Stats;

  try {
    leftStat = fs.lstatSync(left);
    rightStat = fs.lstatSync(right);
  } catch (_) {
    return false;
  }

  if (leftStat.isSymbolicLink() || rightStat.isSymbolicLink()) {
    if (!leftStat.isSymbolicLink() || !rightStat.isSymbolicLink()) {
      return false;
    }
    // The compared roots themselves have no enclosing tree to be inside of.
    if (relativePath === '') {
      return comparableLinkTarget([], roots.leftProject, relativePath, left) === comparableLinkTarget([], roots.rightProject, relativePath, right);
    }
    return (
      comparableLinkTarget(roots.left, roots.leftProject, relativePath, left) ===
      comparableLinkTarget(roots.right, roots.rightProject, relativePath, right)
    );
  }

  if (leftStat.isFile() || rightStat.isFile()) {
    if (!leftStat.isFile() || !rightStat.isFile()) {
      return false;
    }
    if (leftStat.size !== rightStat.size) {
      return false;
    }
    // No mtime shortcut: tools like `touch -r` restore timestamps, and
    // applyCopy relies on this to detect conflicts.
    return filesHaveSameContent(left, right);
  }

  if (leftStat.isDirectory() || rightStat.isDirectory()) {
    if (!leftStat.isDirectory() || !rightStat.isDirectory()) {
      return false;
    }

    const leftEntries = fs.readdirSync(left).sort();
    const rightEntries = fs.readdirSync(right).sort();
    if (leftEntries.length !== rightEntries.length) {
      return false;
    }

    for (let index = 0; index < leftEntries.length; index++) {
      if (leftEntries[index] !== rightEntries[index]) {
        return false;
      }
      const entryPath = path.join(relativePath, leftEntries[index]);
      if (!treesHaveSameContent(leftRoot, rightRoot, entryPath, roots)) {
        return false;
      }
    }

    return true;
  }

  return false;
}

export function relativeToCwd(filePath: string): string {
  // Windows 8.3 names and macOS /var -> /private/var would otherwise turn a
  // path below the cwd into an absolute one.
  const canonical = (value: string): string => {
    try {
      return fs.realpathSync.native(value);
    } catch {
      return path.resolve(value);
    }
  };

  const canonicalFile = canonical(filePath);
  const relative = path.relative(canonical(process.cwd()), canonicalFile);
  if (!relative) {
    return '.';
  }
  if (!isBelow(relative)) {
    return canonicalFile;
  }
  return relative;
}
