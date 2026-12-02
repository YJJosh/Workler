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

export function addLineIfMissing(filePath: string, line: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  let text = '';
  if (fs.existsSync(filePath)) {
    text = fs.readFileSync(filePath, 'utf8');
  }

  const lines = text.split(/\r?\n/).map((item) => item.trim());
  if (lines.includes(line)) {
    return;
  }

  const prefix = text && !text.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(filePath, `${prefix}${line}\n`);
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

// An absolute target inside the tree, made relative to the link's directory.
// Lexical on purpose: resolving could follow further links out of the tree.
function internalLinkTarget(roots: string[], relativeLinkPath: string, target: string): string | undefined {
  if (!path.isAbsolute(target)) {
    return undefined;
  }
  for (const root of roots) {
    const inside = path.relative(root, target);
    if (inside !== '..' && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside)) {
      return path.relative(path.dirname(relativeLinkPath), inside) || '.';
    }
  }
  return undefined;
}

// An absolute target elsewhere in the main project, relative to the project root. A target spelled through another
// alias (macOS /var for /private/var) is matched by where it resolves. Links into the workspaces folder stay.
function projectLinkTarget(projectRoots: string[], target: string): string | undefined {
  if (!path.isAbsolute(target) || projectRoots.length === 0) {
    return undefined;
  }
  const resolved = canonicalPath(target);
  for (const spelling of resolved === target ? [target] : [target, resolved]) {
    for (const root of projectRoots) {
      const inside = path.relative(root, spelling);
      if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) {
        continue;
      }
      return WORKSPACES_DIR_NAMES.includes(inside.split(path.sep)[0]) ? undefined : inside;
    }
  }
  return undefined;
}

/** The main project and the workspace a copy goes to, so links into the project can follow it. */
export interface ProjectPair {
  project: string;
  workspace: string;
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
  if (!fs.lstatSync(copyRoot).isDirectory()) {
    return;
  }
  const roots = rootSpellings(sourceAlias, sourceRoot);
  const projectRoots = pair === undefined ? [] : rootSpellings(pair.project);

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
      const rebased = internal ?? path.join(path.resolve((pair as ProjectPair).workspace), inProject as string);

      let target = rebased;
      let type: fs.symlink.Type | undefined;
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
          target = path.resolve(path.join(finalRoot, relativeDir), rebased);
        }
      }

      // Keep the directory mtime the copy preserved from the source.
      const dirStat = fs.statSync(dir);
      fs.unlinkSync(linkPath);
      fs.symlinkSync(target, linkPath, type);
      fs.utimesSync(dir, dirStat.atime, dirStat.mtime);
    }
  };
  visit('');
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
    leftProject: pair === undefined ? [] : rootSpellings(pair.project),
    rightProject: pair === undefined ? [] : rootSpellings(pair.workspace),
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
      return fs.readlinkSync(left) === fs.readlinkSync(right);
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
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return canonicalFile;
  }
  return relative;
}
