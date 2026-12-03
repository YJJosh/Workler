#!/usr/bin/env node
'use strict';
// Builds the standalone `workler` executable for the running OS and CPU: dist/ bundled into one file and injected
// into a copy of the running `node` as a single executable application (SEA). Needs `npm run build` first and the
// exact Node version in scripts/binary-node-version. Writes release/workler-<os>-<arch>.tar.gz (.zip on Windows).

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const NODE_VERSION = fs.readFileSync(path.join(__dirname, 'binary-node-version'), 'utf8').trim();
const OUT_DIR = path.join(ROOT, 'release');
// The fuse Node's SEA loader looks for (Node docs, "Single executable applications").
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const OS_NAMES = { darwin: 'darwin', linux: 'linux', win32: 'windows' };

function fail(message) {
  console.error(`build-binary: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options });
  if (result.error || result.status !== 0) {
    fail(`${command} ${args.join(' ')} failed: ${result.error ? result.error.message : `exit code ${result.status}`}`);
  }
  return result;
}

// Node's own license must ship with a binary that contains Node. Official archives keep it in the install folder.
function nodeLicense() {
  const folder = path.dirname(fs.realpathSync(process.execPath));
  const candidates = process.platform === 'win32' ? [path.join(folder, 'LICENSE')] : [path.join(folder, '..', 'LICENSE')];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    fail(`cannot find Node's LICENSE next to ${process.execPath}; use an official Node.js ${NODE_VERSION} build`);
  }
  return found;
}

// node.exe is Authenticode-signed; the signature cannot survive the injection, and a copy that keeps its certificate
// table is malformed rather than unsigned. Node's docs use `signtool remove /s`; this drops the table the same way.
function removeWindowsSignature(file) {
  const exe = fs.readFileSync(file);
  const header = exe.readUInt32LE(0x3c);
  if (exe.toString('latin1', header, header + 4) !== 'PE\0\0') {
    fail(`${file} is not a PE executable`);
  }
  const optionalHeader = header + 24;
  const pe32Plus = exe.readUInt16LE(optionalHeader) === 0x20b;
  // Data directory 4 is the certificate table; its "address" is a file offset.
  const entry = optionalHeader + (pe32Plus ? 112 : 96) + 4 * 8;
  const offset = exe.readUInt32LE(entry);
  const size = exe.readUInt32LE(entry + 4);
  if (size === 0) {
    return;
  }
  if (offset + size !== exe.length) {
    fail(`the certificate table of ${file} is not at its end`);
  }
  exe.writeUInt32LE(0, entry);
  exe.writeUInt32LE(0, entry + 4);
  fs.writeFileSync(file, exe.subarray(0, offset));
}

async function main() {
  if (process.version !== `v${NODE_VERSION}`) {
    fail(`run this with Node.js ${NODE_VERSION} (scripts/binary-node-version), not ${process.version}`);
  }
  const osName = OS_NAMES[process.platform];
  if (!osName || !['x64', 'arm64'].includes(process.arch)) {
    fail(`no standalone build for ${process.platform}-${process.arch}`);
  }
  const target = `${osName}-${process.arch}`;
  const cli = path.join(ROOT, 'dist', 'cli.js');
  if (!fs.existsSync(cli)) {
    fail('dist/cli.js is missing; run `npm run build` first');
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  const work = path.join(OUT_DIR, `build-${target}`);
  fs.rmSync(work, { recursive: true, force: true });
  const stage = path.join(work, 'stage');
  fs.mkdirSync(stage, { recursive: true });

  const bundle = path.join(work, 'workler.cjs');
  require('esbuild').buildSync({
    entryPoints: [cli],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    logLevel: 'warning',
  });

  const blob = path.join(work, 'sea.blob');
  const seaConfig = path.join(work, 'sea-config.json');
  fs.writeFileSync(
    seaConfig,
    JSON.stringify({
      main: bundle,
      output: blob,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      // NODE_OPTIONS set for the user's own projects must not change or break Workler.
      execArgvExtension: 'none',
    }),
  );
  run(process.execPath, ['--experimental-sea-config', seaConfig]);

  const exe = path.join(stage, process.platform === 'win32' ? 'workler.exe' : 'workler');
  fs.copyFileSync(process.execPath, exe);
  fs.chmodSync(exe, 0o755);
  if (process.platform === 'darwin') {
    run('codesign', ['--remove-signature', exe]);
  } else if (process.platform === 'win32') {
    removeWindowsSignature(exe);
  }
  await require('postject').inject(exe, 'NODE_SEA_BLOB', fs.readFileSync(blob), {
    sentinelFuse: SEA_FUSE,
    machoSegmentName: process.platform === 'darwin' ? 'NODE_SEA' : undefined,
  });
  if (process.platform === 'darwin') {
    // Apple silicon refuses to run unsigned code; an ad-hoc signature is enough for that, not for Gatekeeper.
    run('codesign', ['--sign', '-', '--force', exe]);
    run('codesign', ['--verify', '--strict', exe]);
  }

  const { NODE_OPTIONS, ...env } = process.env;
  const check = spawnSync(exe, ['--version'], { encoding: 'utf8', env });
  if (check.error || check.status !== 0 || check.stdout.trim() !== version || check.stderr !== '') {
    fail(`the built executable printed ${JSON.stringify(check.stdout)} / ${JSON.stringify(check.stderr)}, expected ${version}`);
  }

  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.copyFileSync(nodeLicense(), path.join(stage, 'LICENSE-node'));
  const files = fs.readdirSync(stage).sort();
  const archive = path.join(OUT_DIR, `workler-${target}${process.platform === 'win32' ? '.zip' : '.tar.gz'}`);
  fs.rmSync(archive, { force: true });
  if (process.platform === 'win32') {
    // Windows' own bsdtar writes zip; a Git for Windows `tar` earlier on PATH cannot.
    run(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-cf', archive, '-C', stage, ...files]);
  } else {
    // Owned by root, not the build user, when unpacked as root. COPYFILE_DISABLE keeps macOS tar from adding ._ files.
    const owner = process.platform === 'darwin' ? ['--uid', '0', '--gid', '0'] : ['--owner=0', '--group=0', '--numeric-owner'];
    run('tar', ['-czf', archive, ...owner, '-C', stage, ...files], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  }

  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const mb = (file) => (fs.statSync(file).size / 1024 / 1024).toFixed(1);
  console.log(`built workler ${version} for ${target} with Node.js ${NODE_VERSION}`);
  console.log(`  executable ${path.relative(ROOT, exe)} (${mb(exe)} MB)`);
  console.log(`  archive    ${path.relative(ROOT, archive)} (${mb(archive)} MB)`);
  console.log(`  sha256     ${sha256}`);
}

main().catch((error) => fail(error.stack || String(error)));
