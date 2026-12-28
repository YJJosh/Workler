import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE, SETUP_RECORD_FILE, SHARED_GROUP_DIR, WORKSPACES_DIR_NAMES } from './constants';
import { WorklerError } from './errors';
import { findSymlinkAncestor, isCorrectSymlink, pathsHaveSameContent, projectPairFor, replaceFile } from './fs-utils';
import { escapeControls, recordedRootChain } from './git';
import { remoteUrlProblem } from './remotes';
import type { RecordedOutputs } from './setup';
import type { ProjectEntry, RemoteEntry, SetupCommand, WorklerConfig, WorklerRule } from './types';

const EXPECTED_SYNTAX =
  'copy <path> | link <path> | seed <path> | project <path> | remote <project path> <url> | setup [--if-missing <path>] <command>  (quote paths that contain spaces, "#" after whitespace starts a comment)';
const SETUP_ACTION = 'setup';
const IF_MISSING_OPTION = '--if-missing';

function parseError(lineNumber: number, column: number, rawLine: string, message: string, expected: string): never {
  // A URL may hold a login, and in a line that does not parse nobody knows where it ends. Setup commands are shown as they are.
  const secret = /^\s*remote/i.test(rawLine) || (/:\/\//.test(rawLine) && !/^\s*setup\s/.test(rawLine)) || (rawLine.includes('@') && !/^\s*(setup|copy|link|seed)\s/.test(rawLine));
  const start = secret ? /^\s*[a-z]+(\s+[\w./-]+(?=\s|$))?(?=\s|$)/i.exec(rawLine)?.[0] ?? '' : rawLine;
  const shown = start.trimEnd() === rawLine.trimEnd() ? rawLine : `${start} ***`;
  throw new WorklerError(
    'CONFIG_INVALID',
    `${CONFIG_FILE}:${lineNumber}:${column}: ${escapeControls(secret ? message.replace(/"[^"]*(:\/\/|@).*/s, '"***"') : message)}\n` +
      `  ${lineNumber} | ${escapeControls(shown)}\n` +
      `  expected: ${expected}`,
    { file: CONFIG_FILE, line: lineNumber, column },
  );
}

// A "#" starts a comment only outside quotes and at the start or after
// whitespace, so file#1.txt keeps its "#".
function stripInlineComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (char === quote) {
        quote = null;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '#' && (index === 0 || /\s/.test(line[index - 1]))) {
      return line.slice(0, index);
    }
  }
  return line;
}

// `line` is comment-stripped; `start` is the 0-based index of the path.
function parseRulePath(line: string, start: number, lineNumber: number, rawLine: string): string {
  const quote = line[start];
  if (quote === '"' || quote === "'") {
    const end = line.indexOf(quote, start + 1);
    if (end === -1) {
      parseError(lineNumber, start + 1, rawLine, `unterminated ${quote}...${quote} quoted path`, `a closing ${quote} before the end of the line`);
    }
    const rest = line.slice(end + 1);
    if (rest.trim()) {
      const extraColumn = end + 2 + (rest.length - rest.trimStart().length);
      parseError(lineNumber, extraColumn, rawLine, `unexpected text after quoted path: "${rest.trim()}"`, 'nothing after the closing quote (or a "# comment")');
    }
    return line.slice(start + 1, end);
  }
  return line.slice(start).trim();
}

interface ParsedSetupLine {
  setup: SetupCommand;
  // 1-based column of the `--if-missing` path, for error messages.
  guardColumn?: number;
}

// The command is taken verbatim from the raw line, with no inline comments:
// cmd.exe has no "#" comments, and in sh only the shell decides what one is.
function parseSetupLine(rawLine: string, actionStart: number, lineNumber: number): ParsedSetupLine {
  let cursor = actionStart + SETUP_ACTION.length;
  // 1-based column after the last thing parsed, for "missing ..." errors.
  let afterLast = cursor + 1;
  const skipWhitespace = (): void => {
    while (cursor < rawLine.length && /\s/.test(rawLine[cursor])) {
      cursor++;
    }
  };
  skipWhitespace();

  let ifMissing: string | undefined;
  let guardColumn: number | undefined;
  const option = rawLine.slice(cursor).match(/^--\S*/)?.[0];
  if (option !== undefined) {
    if (option !== IF_MISSING_OPTION) {
      parseError(lineNumber, cursor + 1, rawLine, `unknown setup option "${option}"`, `${IF_MISSING_OPTION} <path> before the command, or the command itself`);
    }
    cursor += option.length;
    afterLast = cursor + 1;
    skipWhitespace();
    if (cursor >= rawLine.length) {
      parseError(lineNumber, afterLast, rawLine, `missing path after "${IF_MISSING_OPTION}"`, `a path relative to the workspace, then the command`);
    }

    const pathStart = cursor;
    guardColumn = pathStart + 1;
    let parsedPath: string;
    const quote = rawLine[cursor];
    if (quote === '"' || quote === "'") {
      const end = rawLine.indexOf(quote, cursor + 1);
      if (end === -1) {
        parseError(lineNumber, cursor + 1, rawLine, `unterminated ${quote}...${quote} quoted path`, `a closing ${quote} before the command`);
      }
      parsedPath = rawLine.slice(cursor + 1, end);
      cursor = end + 1;
      if (cursor < rawLine.length && !/\s/.test(rawLine[cursor])) {
        parseError(lineNumber, cursor + 1, rawLine, `unexpected text after quoted path: "${rawLine.slice(cursor).match(/^\S+/)?.[0]}"`, 'whitespace, then the command');
      }
    } else {
      parsedPath = rawLine.slice(cursor).match(/^\S+/)?.[0] ?? '';
      cursor += parsedPath.length;
    }
    ifMissing = validateRulePath(parsedPath, lineNumber, pathStart + 1, rawLine);
    afterLast = cursor + 1;
    skipWhitespace();
  }

  const command = rawLine.slice(cursor).trim();
  if (!command) {
    const after = ifMissing === undefined ? SETUP_ACTION : `${IF_MISSING_OPTION} ${ifMissing}`;
    parseError(lineNumber, afterLast, rawLine, `missing command after "${after}"`, 'a shell command, e.g. setup pnpm install');
  }
  if (command.includes('\0')) {
    parseError(lineNumber, cursor + 1, rawLine, 'commands cannot contain a NUL character', 'a shell command without NUL characters');
  }
  return ifMissing === undefined ? { setup: { command, raw: rawLine.trim() } } : { setup: { command, ifMissing, raw: rawLine.trim() }, guardColumn };
}

const REMOTE_ACTION = 'remote';
const REMOTE_SYNTAX = 'remote <project path> <url>  (quote a path or URL that contains spaces or "#")';

interface ParsedRemote extends RemoteEntry {
  lineNumber: number;
  column: number;
  rawLine: string;
}

// `line` is comment-stripped. Unlike in a `project` line, a path with spaces needs quotes: the URL follows it.
function parseRemoteLine(line: string, actionStart: number, lineNumber: number, rawLine: string): ParsedRemote {
  let cursor = actionStart + REMOTE_ACTION.length;
  const next = (what: string): { value: string; column: number } => {
    cursor += line.slice(cursor).length - line.slice(cursor).trimStart().length;
    const column = cursor + 1;
    const quote = line[cursor];
    if (quote === undefined) {
      parseError(lineNumber, column, rawLine, `missing ${what} in a "remote" line`, REMOTE_SYNTAX);
    }
    if (quote !== '"' && quote !== "'") {
      const value = line.slice(cursor).match(/^\S+/)?.[0] ?? '';
      cursor += value.length;
      return { value, column };
    }
    const end = line.indexOf(quote, cursor + 1);
    if (end === -1 || (line[end + 1] !== undefined && !/\s/.test(line[end + 1]))) {
      parseError(lineNumber, column, rawLine, `the quoted ${what} does not end with ${quote} and a space`, REMOTE_SYNTAX);
    }
    const value = line.slice(cursor + 1, end);
    cursor = end + 1;
    return { value, column };
  };
  const target = next('project path');
  const targetPath = validateRulePath(target.value, lineNumber, target.column, rawLine);
  const url = next('URL');
  if (line.slice(cursor).trim()) {
    parseError(lineNumber, cursor + 2, rawLine, 'unexpected text after the URL', REMOTE_SYNTAX);
  }
  const problem = remoteUrlProblem(url.value, true);
  if (problem !== undefined) {
    parseError(lineNumber, url.column, rawLine, `the remote URL of ${targetPath} is not allowed: ${problem}`, 'an https://, ssh:// or git@host:path address');
  }
  return { path: targetPath, url: url.value, lineNumber, column: target.column, rawLine };
}

// Workler writes these into a group workspace folder, so group rules and
// guards may not name them.
const GROUP_WORKSPACE_FILES = [CONFIG_FILE, SETUP_RECORD_FILE];

// Anything below the file counts: a guard at `.workler-setup.json/stamp`
// would put a folder where the record goes.
function reservedGroupFile(targetPath: string): string | undefined {
  const first = targetPath.split('/')[0].toLowerCase();
  return GROUP_WORKSPACE_FILES.find((file) => first === file.toLowerCase());
}

// Remembered until the file turns out to declare projects.
interface ReservedUse {
  lineNumber: number;
  column: number;
  rawLine: string;
  file: string;
  use: 'rule' | 'guard';
}

interface ConfigEntry {
  kind: 'rule' | 'project';
  path: string;
}

// The whole file is still validated, so a broken file fails everywhere.
export function readRules(root: string): WorklerRule[] {
  return readConfig(root).rules;
}

export function readSetupCommands(root: string): SetupCommand[] {
  return readConfig(root).setup;
}

/**
 * Paths `remove` and `clean` do not count as local data: rule outputs that match their source, and seed and guard
 * paths in `produced` (recorded when Workler made them, whatever they hold now). A .workler that does not parse yields none.
 */
export function managedWorkspacePaths(root: string, workspace: string, produced: RecordedOutputs): string[] {
  let config: WorklerConfig;
  try {
    config = readConfig(root);
  } catch (error) {
    if (error instanceof WorklerError && error.code === 'CONFIG_INVALID') {
      return [];
    }
    throw error;
  }
  const paths = new Set<string>();
  for (const rule of config.rules) {
    if (rule.action === 'seed') {
      if (produced.seeds.includes(rule.targetPath)) {
        paths.add(rule.targetPath);
      }
      continue;
    }
    if (ruleOutputInPlace(root, workspace, rule)) {
      paths.add(rule.targetPath);
    }
  }
  for (const command of config.setup) {
    if (command.ifMissing !== undefined && produced.setup.includes(command.ifMissing)) {
      paths.add(command.ifMissing);
    }
  }
  return [...paths];
}

// True only when apply would leave the destination as it is (passes its symlink checks, matches the source).
// An edited copy of .env is data, and so is whatever cannot be inspected.
function ruleOutputInPlace(root: string, workspace: string, rule: WorklerRule): boolean {
  const source = path.join(root, rule.targetPath);
  const destination = path.join(workspace, rule.targetPath);
  try {
    if (findSymlinkAncestor(root, source) !== undefined || !fs.existsSync(source)) {
      return false;
    }
    if (findSymlinkAncestor(workspace, destination) !== undefined) {
      return false;
    }
    if (rule.action === 'link' && isCorrectSymlink(destination, source)) {
      return true;
    }
    fs.lstatSync(destination);
    const content = rule.action === 'link' ? fs.realpathSync(source) : source;
    const pair = rule.action === 'link' ? projectPairFor(root, workspace, content, recordedRootChain(root)) : { project: root, workspace };
    return pathsHaveSameContent(content, destination, source, pair);
  } catch (_) {
    return false;
  }
}

export function readConfig(root: string): WorklerConfig {
  const configPath = path.join(root, CONFIG_FILE);
  if (!fs.existsSync(configPath)) {
    return { rules: [], projects: [], remotes: [], setup: [] };
  }
  if (!fs.statSync(configPath).isFile()) {
    throw new WorklerError('CONFIG_INVALID', `${CONFIG_FILE} is not a file: ${configPath}`, { file: CONFIG_FILE, path: configPath });
  }
  // The file's own path, for a .workler found in a folder above the current one.
  try {
    return parseConfig(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error instanceof WorklerError && error.code === 'CONFIG_INVALID') {
      throw new WorklerError(error.code, `${error.message}\n  in ${configPath}`, { ...error.details, path: configPath });
    }
    throw error;
  }
}

/** @throws WorklerError CONFIG_INVALID */
export function parseConfig(text: string): WorklerConfig {
  const rules: WorklerRule[] = [];
  let reservedUse: ReservedUse | undefined;
  const projects: ProjectEntry[] = [];
  const remotes: ParsedRemote[] = [];
  const setup: SetupCommand[] = [];
  const guards: { path: string; lineNumber: number; column: number; rawLine: string }[] = [];
  const entries: ConfigEntry[] = [];
  const lines = text.split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index];
    const lineNumber = index + 1;
    if (!rawLine.trim() || rawLine.trimStart().startsWith('#')) {
      continue;
    }

    // Decided on the raw line, so comment stripping never touches a command.
    const rawActionStart = rawLine.length - rawLine.trimStart().length;
    const rawAction = rawLine.slice(rawActionStart).match(/^\S+/)?.[0] ?? '';
    if (rawAction === SETUP_ACTION) {
      const parsed = parseSetupLine(rawLine, rawActionStart, lineNumber);
      setup.push(parsed.setup);
      if (parsed.setup.ifMissing !== undefined && parsed.guardColumn !== undefined) {
        guards.push({ path: parsed.setup.ifMissing, lineNumber, column: parsed.guardColumn, rawLine });
      }
      // A guard there would collide with the setup record, or never be missing.
      const reserved = parsed.setup.ifMissing === undefined ? undefined : reservedGroupFile(parsed.setup.ifMissing);
      if (reserved !== undefined && parsed.guardColumn !== undefined && !reservedUse) {
        reservedUse = { lineNumber, column: parsed.guardColumn, rawLine, file: reserved, use: 'guard' };
      }
      continue;
    }

    const line = stripInlineComment(rawLine);
    if (!line.trim()) {
      continue;
    }

    const actionStart = line.length - line.trimStart().length;
    const actionMatch = line.slice(actionStart).match(/^\S+/);
    const action = actionMatch ? actionMatch[0] : '';
    if (action === REMOTE_ACTION) {
      const remote = parseRemoteLine(line, actionStart, lineNumber, rawLine);
      if (remotes.some((earlier) => earlier.path === remote.path)) {
        parseError(lineNumber, remote.column, rawLine, `a second remote for "${remote.path}"`, 'one "remote" line per project');
      }
      remotes.push(remote);
      continue;
    }
    if (action !== 'copy' && action !== 'link' && action !== 'seed' && action !== 'project') {
      parseError(index + 1, actionStart + 1, rawLine, `unknown action "${action}"`, EXPECTED_SYNTAX);
    }

    const afterAction = line.slice(actionStart + action.length);
    const pathStart = actionStart + action.length + (afterAction.length - afterAction.trimStart().length);
    if (!afterAction.trim()) {
      parseError(lineNumber, actionStart + action.length + 1, rawLine, `missing path after "${action}"`, EXPECTED_SYNTAX);
    }

    const parsedPath = parseRulePath(line, pathStart, lineNumber, rawLine);
    const targetPath = validateRulePath(parsedPath, lineNumber, pathStart + 1, rawLine);
    // A clone placed inside another repository's .git could plant hooks there.
    if (action === 'project' && targetPath.split('/').some((part) => /^(\.git|git~\d+)$/i.test(part.replace(/\p{Cf}/gu, '')))) {
      parseError(lineNumber, pathStart + 1, rawLine, `a project cannot be inside .git: "${targetPath}"`, 'a path outside .git');
    }
    const entry: ConfigEntry = { kind: action === 'project' ? 'project' : 'rule', path: targetPath };

    // A group rule for these could only conflict with Workler's own file.
    const reserved = reservedGroupFile(targetPath);
    if (entry.kind === 'rule' && !reservedUse && reserved !== undefined) {
      reservedUse = { lineNumber, column: pathStart + 1, rawLine, file: reserved, use: 'rule' };
    }

    // Overlapping entries would make behaviour and safety depend on line
    // order: a rule for `cache/file` would traverse a link at `cache`.
    for (const existing of entries) {
      if (pathsOverlap(targetPath, existing.path)) {
        parseError(lineNumber, pathStart + 1, rawLine, overlapMessage(entry, existing, targetPath), overlapExpectation(entry, existing));
      }
    }

    entries.push(entry);
    if (action === 'project') {
      projects.push({ path: targetPath, raw: rawLine.trim() });
    } else {
      rules.push({ action, targetPath, raw: rawLine.trim() });
    }
  }

  for (const remote of remotes) {
    if (!projects.some((project) => project.path === remote.path)) {
      parseError(remote.lineNumber, remote.column, remote.rawLine, `there is no "project ${remote.path}" line for this remote`, 'the path of a "project" line, spelled the same');
    }
  }

  if (reservedUse && projects.length > 0) {
    const what = reservedUse.use === 'rule' ? 'manage' : 'guard a setup command with';
    parseError(
      reservedUse.lineNumber,
      reservedUse.column,
      reservedUse.rawLine,
      `a project group cannot ${what} ${reservedUse.file}: Workler writes that file into group workspaces itself`,
      `a path other than ${reservedUse.file}`,
    );
  }

  // A guard into a project must use its spelling: on a case-sensitive file system
  // `PROJECTS/API/generated` lies outside the member that `list` and `remove` credit it to.
  for (const guard of guards) {
    for (const project of projects) {
      if (pathsOverlap(guard.path, project.path) && !spelledLike(guard.path, project.path)) {
        parseError(
          guard.lineNumber,
          guard.column,
          guard.rawLine,
          `setup guard "${guard.path}" spells the project path "${project.path}" differently`,
          `the project line's spelling, ${project.path}`,
        );
      }
    }
  }

  return { rules, projects, remotes: remotes.map(({ path: project, url }) => ({ path: project, url })), setup };
}

// Keeps every other line, comment and line ending as written.
export function writeConfigLines(root: string, update: (lines: string[], newline: string) => string[]): WorklerConfig {
  const configPath = path.join(root, CONFIG_FILE);
  const before = fs.readFileSync(configPath, 'utf8');
  const newline = before.includes('\r\n') ? '\r\n' : '\n';
  const trailing = before.endsWith('\n');
  const lines = (trailing ? before.slice(0, before.endsWith('\r\n') ? -2 : -1) : before).split(/\r?\n/);
  const after = update(lines, newline).join(newline) + (trailing ? newline : '');
  replaceFile(configPath, after);
  try {
    return readConfig(root);
  } catch (error) {
    fs.writeFileSync(configPath, before);
    throw error;
  }
}

/** Same entry, or parent and child. Case-insensitive: `API` and `api` are one folder on a case-insensitive file system. */
export function pathsOverlap(first: string, second: string): boolean {
  const firstParts = first.split('/').map((part) => part.toLowerCase());
  const secondParts = second.split('/').map((part) => part.toLowerCase());
  const shared = Math.min(firstParts.length, secondParts.length);
  const samePrefix = firstParts.slice(0, shared).every((part, index) => part === secondParts[index]);
  return samePrefix && (firstParts.length === shared || secondParts.length === shared);
}

/** The part of `child` strictly inside `parent`, else undefined. Case-sensitive: readConfig makes guards use the project's spelling. */
export function pathBelow(child: string, parent: string): string | undefined {
  const childParts = child.split('/');
  const parentParts = parent.split('/');
  if (childParts.length <= parentParts.length) {
    return undefined;
  }
  const inside = parentParts.every((part, index) => part === childParts[index]);
  return inside ? childParts.slice(parentParts.length).join('/') : undefined;
}

// Compares the shared leading segments, case included.
function spelledLike(first: string, second: string): boolean {
  const firstParts = first.split('/');
  const secondParts = second.split('/');
  const shared = Math.min(firstParts.length, secondParts.length);
  return firstParts.slice(0, shared).every((part, index) => part === secondParts[index]);
}

function overlapMessage(entry: ConfigEntry, existing: ConfigEntry, targetPath: string): string {
  const pair = `"${targetPath}" and "${existing.path}"`;
  if (entry.kind === 'rule' && existing.kind === 'rule') {
    return `rule path overlaps an earlier rule: ${pair}`;
  }
  if (entry.kind === 'project' && existing.kind === 'project') {
    return `project path overlaps an earlier project: ${pair}`;
  }
  return entry.kind === 'project'
    ? `project path overlaps an earlier rule: ${pair}`
    : `rule path overlaps an earlier project: ${pair}`;
}

function overlapExpectation(entry: ConfigEntry, existing: ConfigEntry): string {
  if (entry.kind === 'rule' && existing.kind === 'rule') {
    return 'non-overlapping rule paths (manage either a parent or its child, not both)';
  }
  if (entry.kind === 'project' && existing.kind === 'project') {
    return 'non-overlapping project paths (a project cannot contain another project)';
  }
  return "non-overlapping paths (rules that reach into a project belong in that project's own .workler)";
}

function validateRulePath(targetPath: string, lineNumber: number, column: number, rawLine: string): string {
  if (!targetPath) {
    parseError(lineNumber, column, rawLine, 'empty path', 'a path relative to the project root');
  }
  if (targetPath.includes('\0')) {
    parseError(lineNumber, column, rawLine, 'paths cannot contain a NUL character', 'a filesystem path without NUL characters');
  }
  // Both syntaxes on every host: a committed `C:\\...` or UNC rule must not
  // pass as a relative filename on POSIX.
  if (path.posix.isAbsolute(targetPath) || path.win32.isAbsolute(targetPath)) {
    parseError(lineNumber, column, rawLine, `absolute paths are not allowed: "${targetPath}"`, 'a path relative to the project root');
  }

  const rawParts = targetPath.split(/[\\/]+/).filter(Boolean);
  if (rawParts.includes('..')) {
    parseError(lineNumber, column, rawLine, `paths with ".." are not allowed: "${targetPath}"`, 'a path that stays inside the project root');
  }

  // Drop `.` components before the protected-path checks, so `./.git` is
  // caught and `link .` with --force cannot replace the clone with a symlink.
  const parts = rawParts.filter((part) => part !== '.');
  if (parts.length === 0) {
    parseError(lineNumber, column, rawLine, 'managing the project/workspace root is not allowed', 'a path below the project root');
  }

  // Windows drops trailing dots and spaces (`.git.` opens .git), reads `name:stream` as an NTFS stream and `C:x` as
  // relative to drive C, and `GIT~1` can be the 8.3 alias of .git. Rejected on every host, as Git rejects them.
  const aliased = parts.find((part) => /[. ]$/.test(part) || part.includes(':'));
  if (aliased !== undefined) {
    parseError(lineNumber, column, rawLine, `path parts cannot end with a dot or a space or contain ":": "${aliased}"`, 'a portable path');
  }
  const first = parts[0].toLowerCase();
  if (first === '.git' || /^git~\d+$/.test(first)) {
    parseError(lineNumber, column, rawLine, 'managing .git is not allowed', 'a path outside .git');
  }
  const workspacesDir = workspacesDirNamed(first);
  if (workspacesDir !== undefined) {
    parseError(lineNumber, column, rawLine, `managing ${workspacesDir} is not allowed`, `a path outside ${workspacesDir}`);
  }

  if (isSharedGroupDirName(first)) {
    parseError(lineNumber, column, rawLine, `managing ${SHARED_GROUP_DIR} is not allowed`, `a path outside ${SHARED_GROUP_DIR}`);
  }

  // One spelling, so `a\\b` means the same nested path on POSIX and Windows.
  return parts.join('/');
}

// `first` is lowercase. WORKLE~1 can be its 8.3 alias.
function isSharedGroupDirName(first: string): boolean {
  return first === SHARED_GROUP_DIR || /^workle~\d+$/.test(first);
}

// `first` is lowercase. WORKSP~1 and WORKTR~1 can be the 8.3 aliases of .workspaces and .worktrees.
function workspacesDirNamed(first: string): string | undefined {
  return WORKSPACES_DIR_NAMES.find((name) => name === first || new RegExp(`^${name.slice(1, 7)}~\\d+$`).test(first));
}

/** False when the parser, which has no escapes, cannot read the path back: line breaks, backslashes, both quote kinds. */
export function canWriteConfigPath(value: string): boolean {
  return !/[\r\n\\]/.test(value) && !(value.includes('"') && value.includes("'")) &&
    !value.split('/').some((part) => /[. ]$/.test(part) || part.includes(':')) && !/^git~\d+$/i.test(value.split('/')[0]) &&
    workspacesDirNamed(value.split('/')[0].toLowerCase()) === undefined && !isSharedGroupDirName(value.split('/')[0].toLowerCase());
}

/** Quotes with whichever quote the path lacks, when it needs quoting. */
export function quoteConfigPath(value: string): string {
  if (!/[\s#"']/.test(value)) {
    return value;
  }
  return value.includes('"') ? `'${value}'` : `"${value}"`;
}
