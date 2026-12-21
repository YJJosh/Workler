// The "new version available" notice. A detached child looks up the latest version at most once a day and caches
// it; commands only read that cache, so they never wait on the network and never fail because of it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_NAME, VERSION } from './constants';
import { installKind, isNewer, latestVersion, parseVersion, updateCommandFor } from './release';
import type { InstallKind } from './release';

const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 5_000;
export const UPDATE_CHECK_COMMAND = '__update-check';

// Commands whose output is read by scripts or shells, or that are about versions anyway.
const QUIET_COMMANDS = new Set([undefined, 'help', '-h', '--help', 'version', '-v', '--version', 'path', 'shell-init', 'api', 'update', UPDATE_CHECK_COMMAND]);

interface UpdateCache {
  checkedAt?: number;
  latest?: string;
  notifiedAt?: number;
}

function enabled(value: string | undefined): boolean {
  return value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';
}

export interface NoticeContext {
  command: string | undefined;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  interactive: boolean;
  root: boolean;
  kind: InstallKind;
}

/** False wherever a notice could land in machine-read output or is unwanted. */
export function noticeAllowed({ command, args, env, interactive, root, kind }: NoticeContext): boolean {
  return (
    interactive &&
    !root &&
    (kind === 'standalone' || kind === 'npm') &&
    !enabled(env.WORKLER_NO_UPDATE_CHECK) &&
    env.NO_UPDATE_NOTIFIER === undefined &&
    !enabled(env.CI) &&
    !QUIET_COMMANDS.has(command) &&
    !args.some((arg) => arg === '--json' || arg === '-h' || arg === '--help')
  );
}

/** Undefined when no usable cache folder exists. */
export function cacheFile(kind: InstallKind, env: NodeJS.ProcessEnv = process.env): string | undefined {
  let dir: string | undefined;
  if (process.platform === 'win32') {
    dir = env.LOCALAPPDATA;
  } else if (process.platform === 'darwin') {
    dir = path.join(os.homedir(), 'Library', 'Caches');
  } else {
    // The XDG spec says to ignore a relative XDG_CACHE_HOME.
    dir = env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : path.join(os.homedir(), '.cache');
  }
  return dir && path.isAbsolute(dir) ? path.join(dir, PACKAGE_NAME, `update-check-${kind}.json`) : undefined;
}

function readCache(file: string): UpdateCache {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as UpdateCache;
    return {
      checkedAt: typeof parsed.checkedAt === 'number' ? parsed.checkedAt : undefined,
      latest: parseVersion(parsed.latest) ? parsed.latest : undefined,
      notifiedAt: typeof parsed.notifiedAt === 'number' ? parsed.notifiedAt : undefined,
    };
  } catch {
    return {};
  }
}

function writeCache(file: string, cache: UpdateCache): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
  fs.renameSync(temp, file);
}

// A time in the future (a clock set back) counts as long ago, so a bad clock cannot silence the check for good.
function due(at: number | undefined, now: number): boolean {
  return at === undefined || now - at >= DAY_MS || at > now;
}

/** Records a successful lookup, from `update` or the background check. */
export function recordLatest(kind: InstallKind, latest: string): void {
  if (process.getuid?.() === 0) return;
  try {
    const file = cacheFile(kind);
    if (file) writeCache(file, { ...readCache(file), checkedAt: Date.now(), latest });
  } catch {
    // The cache is only a hint.
  }
}

function startBackgroundCheck(kind: InstallKind): void {
  // The standalone binary runs its own code on any arguments; under Node the CLI script comes first.
  const args = kind === 'standalone' ? [UPDATE_CHECK_COMMAND] : [path.join(__dirname, 'cli.js'), UPDATE_CHECK_COMMAND];
  // cwd: on Windows the child would otherwise keep the user's folder in use while it runs.
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.tmpdir() });
  child.on('error', () => {});
  child.unref();
}

/** After a successful command: prints the notice at most once a day and starts the daily lookup. Never throws. */
export function afterCommand(command: string | undefined, args: readonly string[]): void {
  try {
    const kind = installKind();
    const context: NoticeContext = {
      command,
      args,
      env: process.env,
      interactive: Boolean(process.stdout.isTTY && process.stderr.isTTY),
      root: process.getuid?.() === 0,
      kind,
    };
    if (!noticeAllowed(context)) return;
    const file = cacheFile(kind);
    if (!file) return;
    const cache = readCache(file);
    const now = Date.now();
    const notify = Boolean(cache.latest && isNewer(cache.latest) && due(cache.notifiedAt, now));
    const check = due(cache.checkedAt, now);
    if (!notify && !check) return;
    // Written first: a cache that cannot be written means no notice and no lookup, not one on every command. Claiming
    // checkedAt before the lookup starts keeps an offline machine at one lookup a day.
    writeCache(file, { ...cache, notifiedAt: notify ? now : cache.notifiedAt, checkedAt: check ? now : cache.checkedAt });
    if (notify) console.error(`${PACKAGE_NAME} ${cache.latest} is available (you have ${VERSION}); run: ${updateCommandFor(kind)}`);
    if (check) startBackgroundCheck(kind);
  } catch {
    // The notice is only a hint.
  }
}

/** The detached lookup `afterCommand` starts. */
export async function runBackgroundCheck(): Promise<void> {
  // A hard stop: DNS can hang longer than the request timeout covers.
  setTimeout(() => process.exit(0), 2 * CHECK_TIMEOUT_MS).unref();
  try {
    const kind = installKind();
    recordLatest(kind, await latestVersion(kind, CHECK_TIMEOUT_MS));
  } catch {
    // Offline or blocked: the claimed checkedAt waits a day before the next try.
  }
}
