// Replaces the running standalone binary with a release from GitHub, with the same checks as scripts/install.sh
// and install.ps1: the archive's sha256 must match SHA256SUMS, and the new binary must run before it replaces the old.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { download, fetchText, releasesUrl } from './release';

const ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
const SUMS_MAX_BYTES = 64 * 1024;
const NETWORK_TIMEOUT_MS = 30_000;
const WINDOWS = process.platform === 'win32';
const STAGE_PREFIX = '.workler.update.';

export function archiveName(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  const os = platform === 'win32' ? 'windows' : platform;
  return `workler-${os}-${arch}${platform === 'win32' ? '.zip' : '.tar.gz'}`;
}

/** The one sha256 SHA256SUMS lists for `name` (as `name` or binary-mode `*name`); throws on none or several. */
export function expectedSha256(sums: string, name: string): string {
  const found = sums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields.length === 2 && (fields[1] === name || fields[1] === `*${name}`))
    .map((fields) => fields[0].toLowerCase());
  if (found.length !== 1 || !/^[0-9a-f]{64}$/.test(found[0])) {
    throw new Error(`SHA256SUMS needs exactly one sha256 for ${name}, found ${found.length}`);
  }
  return found[0];
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Antivirus scanners on Windows briefly hold a new or just-run exe open, which makes a rename fail with EPERM/EBUSY.
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!WINDOWS || attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw error;
      sleepMs(250);
    }
  }
}

function assertMayReplace(target: string): void {
  const dir = path.dirname(target);
  // Root would leave a root-owned binary in a folder a user owns, as install.sh refuses to do under sudo.
  if (process.getuid?.() === 0) {
    const owners = [fs.statSync(target).uid, fs.statSync(dir).uid];
    if (owners.some((uid) => uid !== 0)) {
      throw new Error(`${target} belongs to another user; run workler update as that user, not as root`);
    }
  }
}

function extract(archive: string, into: string, binaryName: string): string {
  // Windows' own bsdtar reads zip; a Git for Windows `tar` earlier on PATH cannot.
  const tar = WINDOWS ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const result = spawnSync(tar, [WINDOWS ? '-xf' : '-xzf', archive, '-C', into, binaryName], { encoding: 'utf8', windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`could not unpack ${path.basename(archive)}: ${result.error?.message ?? result.stderr.trim()}`);
  }
  const extracted = path.join(into, binaryName);
  if (!fs.lstatSync(extracted).isFile()) {
    throw new Error(`${path.basename(archive)} holds no ${binaryName} file`);
  }
  return extracted;
}

function swapInto(staged: string, target: string): void {
  if (!WINDOWS) {
    // One rename: the path always names a whole binary, and the running process keeps its old file.
    fs.renameSync(staged, target);
    return;
  }
  // Windows refuses to overwrite or delete a running exe but allows a rename, so the old one moves aside first. Old
  // copies still running from earlier updates cannot be deleted yet; a later update removes them.
  const dir = path.dirname(target);
  const base = path.basename(target);
  for (const name of fs.readdirSync(dir)) {
    // Only the names this and install.ps1 give: <exe>.<pid>.old.
    if (name.startsWith(`${base}.`) && /^\d+\.old$/.test(name.slice(base.length + 1))) {
      removeQuietly(path.join(dir, name));
    }
  }
  const old = `${target}.${process.pid}.old`;
  renameWithRetry(target, old);
  try {
    renameWithRetry(staged, target);
  } catch (error) {
    try {
      renameWithRetry(old, target);
    } catch {
      throw new Error(`${(error as Error).message}; the previous workler is at ${old}, rename it back to ${target}`);
    }
    throw error;
  }
  removeQuietly(old);
}

function removeQuietly(file: string, folder = false): void {
  try {
    fs.rmSync(file, { recursive: folder, force: true, maxRetries: WINDOWS ? 5 : 0 });
  } catch {
    // In use: Windows keeps a running exe, or one a virus scanner holds, until it is let go; a later update retries.
  }
}

/**
 * Downloads release `version` for this platform, checks it and replaces `target` (default: this binary).
 * Throws before changing anything when a download, the checksum, unpacking or the test run fails.
 */
export async function installRelease(version: string, target: string = fs.realpathSync(process.execPath)): Promise<void> {
  assertMayReplace(target);
  const dir = path.dirname(target);
  const archive = archiveName();
  let stage: string;
  try {
    removeStaleStages(dir);
    // Beside the target, so the final rename stays on one file system; private, so nothing can be planted in it.
    stage = fs.mkdtempSync(path.join(dir, STAGE_PREFIX));
  } catch (error) {
    throw new Error(`cannot write to ${dir} (${(error as NodeJS.ErrnoException).code}); update as the user who installed workler, or reinstall with the install script`);
  }
  try {
    const base = `${releasesUrl()}/download/v${version}`;
    console.log(`downloading ${base}/${archive}`);
    const sums = await fetchText(`${base}/SHA256SUMS`, SUMS_MAX_BYTES, NETWORK_TIMEOUT_MS);
    const expected = expectedSha256(sums, archive);
    const archivePath = path.join(stage, archive);
    const actual = await download(`${base}/${archive}`, archivePath, ARCHIVE_MAX_BYTES, NETWORK_TIMEOUT_MS, 10 * 60_000);
    if (actual !== expected) {
      throw new Error(`checksum mismatch for ${archive}: expected ${expected}, got ${actual}`);
    }
    console.log(`verified sha256 ${actual}`);

    const unpacked = path.join(stage, 'x');
    fs.mkdirSync(unpacked);
    const staged = extract(archivePath, unpacked, WINDOWS ? 'workler.exe' : 'workler');
    fs.chmodSync(staged, 0o755);
    const probe = spawnSync(staged, ['--version'], { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, WORKLER_NO_UPDATE_CHECK: '1' } });
    if (probe.error || probe.status !== 0 || probe.stdout.trim() !== version) {
      throw new Error(`the downloaded workler does not run on this system or is not ${version}; ${target} is unchanged`);
    }
    swapInto(staged, target);
  } finally {
    removeQuietly(stage, true);
  }
}

// An update cut short (Ctrl+C, a closed terminal) leaves its staging folder; an hour is far past any live update.
function removeStaleStages(dir: string): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      const stage = path.join(dir, name);
      const stat = name.startsWith(STAGE_PREFIX) ? fs.lstatSync(stage) : undefined;
      if (stat?.isDirectory() && Date.now() - stat.mtimeMs > 60 * 60 * 1000) {
        removeQuietly(stage, true);
      }
    }
  } catch {
    // A folder that cannot be listed, or an entry already gone: the cleanup is optional.
  }
}
