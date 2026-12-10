// Finds the newest Workler release and downloads release files, for `workler update` and the new-version notice.
// Plain node:https, not fetch: fetch warns on Node 18 and follows a redirect from https to http.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { PACKAGE_NAME, VERSION } from './constants';

// Set to true by scripts/build-binary.cjs (esbuild `define`); undeclared in the npm package.
declare const __WORKLER_STANDALONE__: boolean | undefined;

const RELEASES_URL = 'https://github.com/YJJosh/Workler/releases';
const NPM_LATEST_URL = `https://registry.npmjs.org/${PACKAGE_NAME}/latest`;
/** Test-only: a loopback server that stands in for both GitHub releases (`/releases`) and npm (`/npm`). */
const TEST_SERVER_ENV = 'WORKLER_TEST_UPDATE_SERVER';
const MAX_REDIRECTS = 5;
const STABLE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * `standalone`: the binary from GitHub Releases, which `workler update` replaces.
 * `npm`, `pnpm`, `yarn`, `bun`: a global install by that package manager. `project`: a dependency in a project's
 * node_modules, which that project pins. `npx`: a throwaway npx copy. `source`: a build from a Git checkout.
 */
export type InstallKind = 'standalone' | 'npm' | 'pnpm' | 'yarn' | 'bun' | 'project' | 'npx' | 'source';

export function installKind(): InstallKind {
  if (typeof __WORKLER_STANDALONE__ !== 'undefined' && __WORKLER_STANDALONE__) {
    return 'standalone';
  }
  return installKindAt(__dirname);
}

/** The kind of a JavaScript install whose files are in `dir`; `sep` for paths of another platform in tests. */
export function installKindAt(dir: string, exists: (file: string) => boolean = fs.existsSync, sep: string = path.sep): InstallKind {
  const parts = dir.split(sep);
  const outermost = parts.indexOf('node_modules');
  if (outermost < 0) {
    return 'source';
  }
  if (parts.includes('_npx')) {
    return 'npx';
  }
  // The global folders of pnpm (<home>/global/<n>), Yarn (<data>/yarn/global, or Yarn\Data\global on Windows) and Bun
  // (~/.bun/install/global) hold a package.json like a project's. pnpm nests further node_modules, so the outermost
  // one decides.
  const above = (steps: number) => (parts[outermost - steps] ?? '').toLowerCase();
  const [last, parent, grand] = [above(1), above(2), above(3)];
  if (parent === 'global' && /^\d+$/.test(last)) {
    return 'pnpm';
  }
  if (last === 'global' && (parent === 'yarn' || (parent === 'data' && grand === 'yarn'))) {
    return 'yarn';
  }
  if (last === 'global' && parent === 'install' && grand === '.bun') {
    return 'bun';
  }
  // npm's global node_modules (<prefix>/lib/node_modules, or <prefix>\node_modules on Windows) has no package.json
  // beside it; a project's has.
  const owner = parts.slice(0, outermost).join(sep) || sep;
  return exists(path.join(owner, 'package.json')) ? 'project' : 'npm';
}

/** The update command for `kind`, as the user types it. */
export function updateCommandFor(kind: InstallKind): string {
  if (kind === 'standalone') return `${PACKAGE_NAME} update`;
  if (kind === 'source') return 'git pull && npm run build';
  if (kind === 'npx') return `npx ${PACKAGE_NAME}@latest`;
  if (kind === 'project') return `your package manager, in the project that depends on it (npm install ${PACKAGE_NAME}@latest)`;
  if (kind === 'pnpm') return `pnpm add -g ${PACKAGE_NAME}@latest`;
  if (kind === 'yarn') return `yarn global add ${PACKAGE_NAME}@latest`;
  if (kind === 'bun') return `bun add -g ${PACKAGE_NAME}@latest`;
  return `npm install -g ${PACKAGE_NAME}@latest`;
}

/** Undefined unless `value` is a stable `X.Y.Z` version, the only kind prepare-release.yml publishes. */
export function parseVersion(value: unknown): [number, number, number] | undefined {
  const match = typeof value === 'string' ? STABLE_VERSION.exec(value) : null;
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

/** True when `candidate` is a valid version newer than `current`. */
export function isNewer(candidate: unknown, current: string = VERSION): boolean {
  const next = parseVersion(candidate);
  const now = parseVersion(current);
  if (!next || !now) return false;
  for (let i = 0; i < 3; i++) {
    if (next[i] !== now[i]) return next[i] > now[i];
  }
  return false;
}

function testServer(): URL | undefined {
  const value = process.env[TEST_SERVER_ENV];
  if (!value) return undefined;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password) {
    throw new Error(`${TEST_SERVER_ENV} must be a loopback http(s) URL`);
  }
  return url;
}

export function releasesUrl(): string {
  const server = testServer();
  return server ? new URL('releases', server.href.replace(/\/?$/, '/')).href : RELEASES_URL;
}

function npmLatestUrl(): string {
  const server = testServer();
  return server ? new URL(`npm/${PACKAGE_NAME}/latest`, server.href.replace(/\/?$/, '/')).href : NPM_LATEST_URL;
}

// Every hop stays on https; plain http only reaches the loopback test server.
function assertAllowed(url: URL): void {
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && testServer() && ['127.0.0.1', 'localhost'].includes(url.hostname)) return;
  throw new Error(`refusing to download from ${url.href}: not https`);
}

interface Response {
  status: number;
  location?: string;
  body: http.IncomingMessage;
}

// proxyEnv (Node 24.5+) makes the agent honour HTTPS_PROXY and NO_PROXY; older Node ignores the option.
const agentOptions = { keepAlive: false, proxyEnv: process.env } as https.AgentOptions;
let agents: { http: http.Agent; https: https.Agent } | undefined;

function request(url: URL, timeoutMs: number): Promise<Response> {
  assertAllowed(url);
  agents ??= { http: new http.Agent(agentOptions), https: new https.Agent(agentOptions) };
  const client = url.protocol === 'https:' ? https : http;
  const agent = url.protocol === 'https:' ? agents.https : agents.http;
  return new Promise((resolve, reject) => {
    const req = client.get(url, { agent, headers: { 'user-agent': `${PACKAGE_NAME}/${VERSION}` } }, (res) => {
      resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: res });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`no answer from ${url.host} within ${timeoutMs / 1000}s`)));
    req.on('error', reject);
  });
}

async function follow(start: string, timeoutMs: number): Promise<{ url: URL; response: Response }> {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await request(url, timeoutMs);
    if (response.status >= 300 && response.status < 400 && response.location) {
      response.body.resume();
      url = new URL(response.location, url);
      continue;
    }
    if (response.status !== 200) {
      response.body.resume();
      throw new Error(`${url.href} answered HTTP ${response.status}`);
    }
    return { url, response };
  }
  throw new Error(`too many redirects from ${start}`);
}

// The request timeout only catches a stalled connection; `deadlineMs` also stops one that trickles bytes.
function readLimited(body: http.IncomingMessage, maxBytes: number, deadlineMs: number, onChunk?: (chunk: Buffer) => void): Promise<Buffer[]> {
  let deadline: NodeJS.Timeout | undefined;
  return new Promise<Buffer[]>((resolve, reject) => {
    // Rejects before destroying: destroy() emits 'aborted' first, which would replace the real reason.
    const fail = (error: Error) => {
      reject(error);
      body.destroy();
    };
    deadline = setTimeout(() => fail(new Error(`download took longer than ${Math.round(deadlineMs / 1000)}s`)), deadlineMs);
    const chunks: Buffer[] = [];
    let size = 0;
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(new Error(`download is larger than ${maxBytes} bytes`));
        return;
      }
      try {
        if (onChunk) onChunk(chunk);
        else chunks.push(chunk);
      } catch (error) {
        // A full disk, for example: a throw here would escape the promise and skip the caller's cleanup.
        fail(error as Error);
      }
    });
    body.on('end', () => resolve(chunks));
    body.on('error', reject);
    body.on('aborted', () => reject(new Error('download cut short')));
  }).finally(() => clearTimeout(deadline));
}

/** The body of `url` as text, at most `maxBytes` long; `timeoutMs` limits each wait and the whole body. */
export async function fetchText(url: string, maxBytes: number, timeoutMs: number): Promise<string> {
  const { response } = await follow(url, timeoutMs);
  return Buffer.concat(await readLimited(response.body, maxBytes, timeoutMs)).toString('utf8');
}

/**
 * Streams `url` into `file` (created new, mode 0600) and returns its sha256 in lowercase hex. `timeoutMs` limits each
 * wait for data; `deadlineMs` limits the whole body.
 */
export async function download(url: string, file: string, maxBytes: number, timeoutMs: number, deadlineMs: number): Promise<string> {
  const { response } = await follow(url, timeoutMs);
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    await readLimited(response.body, maxBytes, deadlineMs, (chunk) => {
      hash.update(chunk);
      fs.writeSync(fd, chunk);
    });
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * The newest stable version: from where GitHub's `releases/latest` redirects for the standalone binary (no API rate
 * limit), and from npm for every other install, since npm publishes a few minutes after the GitHub release.
 */
export async function latestVersion(kind: InstallKind, timeoutMs: number): Promise<string> {
  if (kind !== 'standalone') {
    const parsed = JSON.parse(await fetchText(npmLatestUrl(), 1024 * 1024, timeoutMs)) as { version?: unknown };
    if (!parseVersion(parsed.version)) {
      throw new Error(`npm reports no stable ${PACKAGE_NAME} version`);
    }
    return parsed.version as string;
  }
  const base = new URL(releasesUrl());
  const latest = new URL(`${base.href.replace(/\/?$/, '/')}latest`);
  const response = await request(latest, timeoutMs);
  response.body.resume();
  const target = response.location ? new URL(response.location, latest) : undefined;
  const prefix = `${base.pathname.replace(/\/?$/, '/')}tag/v`;
  const version = target && target.origin === base.origin && target.pathname.startsWith(prefix) ? target.pathname.slice(prefix.length) : '';
  if (response.status < 300 || response.status >= 400 || !parseVersion(version)) {
    throw new Error(`could not read the latest release from ${latest.href} (HTTP ${response.status})`);
  }
  return version;
}
