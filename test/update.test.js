'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { BIN, CLI, makeTempDir } = require('./helpers');

const DIST = path.join(__dirname, '..', 'dist');
const { fetchText, isNewer, latestVersion } = require(path.join(DIST, 'release.js'));
const { archiveName, expectedSha256 } = require(path.join(DIST, 'self-update.js'));
const { noticeAllowed } = require(path.join(DIST, 'update-notice.js'));
const { version: VERSION } = require('../package.json');

// Serves `routes` (path -> { status, location?, body? }) on a loopback port; closed after the test.
async function serve(t, routes) {
  const server = http.createServer((req, res) => {
    const route = routes[req.url];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(route.status ?? 200, route.location ? { location: route.location } : {});
    res.end(route.body ?? '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

// Async, so the in-process server keeps answering while the CLI runs.
function runAsync(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function isolatedEnv(t, server) {
  const home = makeTempDir(t, 'workler-home-');
  return { WORKLER_TEST_UPDATE_SERVER: server, HOME: home, XDG_CACHE_HOME: home, LOCALAPPDATA: home, USERPROFILE: home };
}

test('versions compare numerically and only stable X.Y.Z counts', () => {
  assert.strictEqual(isNewer('0.10.0', '0.9.9'), true);
  assert.strictEqual(isNewer('1.0.0', '1.0.0'), false);
  assert.strictEqual(isNewer('0.5.0', '0.6.0'), false);
  assert.strictEqual(isNewer('9.0.0-rc.1', '0.6.0'), false);
  assert.strictEqual(isNewer('v9.0.0', '0.6.0'), false);
});

test('SHA256SUMS must list the archive exactly once', () => {
  const sum = 'a'.repeat(64);
  assert.strictEqual(expectedSha256(`${sum}  workler-linux-x64.tar.gz\r\n${'b'.repeat(64)}  other\n`, 'workler-linux-x64.tar.gz'), sum);
  assert.strictEqual(expectedSha256(`${sum.toUpperCase()} *x.zip\n`, 'x.zip'), sum);
  assert.throws(() => expectedSha256('', 'x.zip'), /exactly one/);
  assert.throws(() => expectedSha256(`${sum}  x.zip\n${sum}  x.zip\n`, 'x.zip'), /exactly one/);
  assert.strictEqual(archiveName('win32', 'x64'), 'workler-windows-x64.zip');
});

test('the notice stays quiet for scripts, CI, opt-outs and machine-read commands', () => {
  const base = { command: 'status', args: [], env: {}, interactive: true, root: false, kind: 'standalone' };
  assert.strictEqual(noticeAllowed(base), true);
  for (const change of [
    { interactive: false },
    { root: true },
    { kind: 'source' },
    { kind: 'project' },
    { kind: 'npx' },
    { env: { CI: 'true' } },
    { env: { WORKLER_NO_UPDATE_CHECK: '1' } },
    { env: { NO_UPDATE_NOTIFIER: '' } },
    { command: 'path' },
    { command: 'shell-init' },
    { command: '--version' },
    { command: 'update' },
    { args: ['--json'] },
    { args: ['--help'] },
  ]) {
    assert.strictEqual(noticeAllowed({ ...base, ...change }), false, JSON.stringify(change));
  }
  assert.strictEqual(noticeAllowed({ ...base, env: { CI: 'false' } }), true);
});

test('the latest release is read from the GitHub redirect and from npm, and redirects must stay on https', async (t) => {
  const server = await serve(t, {
    '/releases/latest': { status: 302, location: '/releases/tag/v9.1.2' },
    '/npm/workler/latest': { body: JSON.stringify({ version: '9.1.3' }) },
  });
  const saved = process.env.WORKLER_TEST_UPDATE_SERVER;
  process.env.WORKLER_TEST_UPDATE_SERVER = server;
  t.after(() => (saved === undefined ? delete process.env.WORKLER_TEST_UPDATE_SERVER : (process.env.WORKLER_TEST_UPDATE_SERVER = saved)));
  assert.strictEqual(await latestVersion('standalone', 5000), '9.1.2');
  assert.strictEqual(await latestVersion('npm', 5000), '9.1.3');

  const evil = await serve(t, {
    '/releases/latest': { status: 302, location: '/releases/tag/v9.1.2-evil' },
    '/npm/workler/latest': { status: 302, location: 'http://example.invalid/x' },
    '/big': { body: 'x'.repeat(100) },
  });
  process.env.WORKLER_TEST_UPDATE_SERVER = evil;
  await assert.rejects(latestVersion('standalone', 5000), /could not read the latest release/);
  await assert.rejects(latestVersion('npm', 5000), /not https/);
  await assert.rejects(fetchText(`${evil}/big`, 10, 5000), /larger than 10 bytes/);
});

test('update --check reports a newer release', async (t) => {
  const server = await serve(t, {
    '/releases/latest': { status: 302, location: '/releases/tag/v999.0.0' },
    '/npm/workler/latest': { body: JSON.stringify({ version: '999.0.0' }) },
  });
  const result = await runAsync(BIN ?? process.execPath, [...(BIN ? [] : [CLI]), 'update', '--check'], isolatedEnv(t, server));
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`workler 999\\.0\\.0 is available \\(you have ${VERSION.replace(/\./g, '\\.')}\\)`));
});

// The swap itself needs a standalone binary: CI runs this against each one through WORKLER_TEST_BIN.
test('update --force swaps in a verified binary and a bad checksum changes nothing', { skip: BIN ? false : 'needs WORKLER_TEST_BIN' }, async (t) => {
  const dir = makeTempDir(t, 'workler-update-');
  const name = process.platform === 'win32' ? 'workler.exe' : 'workler';
  const installed = path.join(dir, 'bin', name);
  fs.mkdirSync(path.dirname(installed));
  fs.copyFileSync(BIN, installed);
  fs.chmodSync(installed, 0o755);

  const pack = path.join(dir, 'pack');
  fs.mkdirSync(pack);
  fs.copyFileSync(BIN, path.join(pack, name));
  const archive = path.join(dir, archiveName());
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
  const packed = spawnSync(tar, [process.platform === 'win32' ? '-a' : '-z', '-cf', archive, '-C', pack, name]);
  assert.strictEqual(packed.status, 0, String(packed.stderr));
  const bytes = fs.readFileSync(archive);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');

  const routes = {
    '/releases/latest': { status: 302, location: `/releases/tag/v${VERSION}` },
    [`/releases/download/v${VERSION}/${archiveName()}`]: { body: bytes },
    [`/releases/download/v${VERSION}/SHA256SUMS`]: { body: `${'0'.repeat(64)}  ${archiveName()}\n` },
  };
  const env = isolatedEnv(t, await serve(t, routes));
  const before = fs.statSync(installed);

  const bad = await runAsync(installed, ['update', '--force'], env);
  assert.strictEqual(bad.status, 1);
  assert.match(bad.stderr, /checksum mismatch/);
  assert.strictEqual(fs.statSync(installed).ino, before.ino);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(installed)), [name]);

  routes[`/releases/download/v${VERSION}/SHA256SUMS`].body = `${sha}  ${archiveName()}\n`;
  const good = await runAsync(installed, ['update', '--force'], env);
  assert.strictEqual(good.status, 0, good.stderr);
  assert.match(good.stdout, /reinstalled workler/);
  assert.notStrictEqual(fs.statSync(installed).ino, before.ino);
  assert.strictEqual(spawnSync(installed, ['--version'], { encoding: 'utf8' }).stdout.trim(), VERSION);
  // Windows keeps the running old binary as workler.exe.<pid>.old until a later update removes it.
  assert.deepStrictEqual(fs.readdirSync(path.dirname(installed)).filter((file) => !file.endsWith('.old')), [name]);
});
