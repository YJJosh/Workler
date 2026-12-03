'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { makeTempDir } = require('./helpers');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'install.sh');
const skip = process.platform === 'win32' ? 'install.sh is for macOS and Linux' : false;
const OS_NAME = process.platform === 'darwin' ? 'darwin' : 'linux';
const ARCHIVES = [`workler-${OS_NAME}-x64.tar.gz`, `workler-${OS_NAME}-arm64.tar.gz`];

// A `curl` that serves files from $FIXTURES by the last part of the URL and logs its arguments, one call per line.
const CURL_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_LOG"
out=
url=
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --proto | --proto-redir | --retry | --max-redirs) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
[ -f "$FIXTURES/\${url##*/}" ] || exit 22
cp "$FIXTURES/\${url##*/}" "$out"
`;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function tar(cwd, ...args) {
  const result = spawnSync('tar', args, { cwd, encoding: 'utf8', env: { ...process.env, COPYFILE_DISABLE: '1' } });
  assert.strictEqual(result.status, 0, result.stderr);
}

// A release folder as GitHub serves it: both archives hold a `workler` that prints `version`, plus SHA256SUMS.
function makeRelease(t, { version = '9.9.9', sums } = {}) {
  const root = makeTempDir(t, 'workler-install-');
  const fixtures = path.join(root, 'release');
  const payload = path.join(root, 'payload');
  fs.mkdirSync(fixtures);
  fs.mkdirSync(payload);
  fs.writeFileSync(path.join(payload, 'workler'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(payload, 'LICENSE'), 'license\n');
  for (const archive of ARCHIVES) {
    tar(payload, '-czf', path.join(fixtures, archive), 'workler', 'LICENSE');
  }
  const lines = ARCHIVES.map((archive) => `${sha256(path.join(fixtures, archive))}  ${archive}`);
  fs.writeFileSync(path.join(fixtures, 'SHA256SUMS'), sums ? sums(lines) : `${lines.join('\n')}\n`);

  const stubs = path.join(root, 'stubs');
  fs.mkdirSync(stubs);
  fs.writeFileSync(path.join(stubs, 'curl'), CURL_STUB, { mode: 0o755 });
  return { root, fixtures, stubs, curlLog: path.join(root, 'curl.log'), home: path.join(root, 'home') };
}

function installEnv(release, env) {
  fs.mkdirSync(release.home, { recursive: true });
  return {
    PATH: `${release.stubs}:/usr/bin:/bin`,
    HOME: release.home,
    FIXTURES: release.fixtures,
    CURL_LOG: release.curlLog,
    ...env,
  };
}

function install(release, env = {}, { shell = 'sh', args = [SCRIPT], cwd } = {}) {
  const result = spawnSync(shell, args, { encoding: 'utf8', cwd, env: installEnv(release, env) });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// A folder for PATH with every system tool except `hidden`, so the script sees a machine without them.
function toolsWithout(release, hidden) {
  const tools = path.join(release.root, `tools-without-${hidden.join('-')}`);
  fs.mkdirSync(tools);
  // By name, not existsSync: that follows links, and /bin and /usr/bin can share a dangling one.
  const linked = new Set(hidden);
  for (const folder of ['/usr/bin', '/bin']) {
    for (const name of fs.readdirSync(folder)) {
      if (!linked.has(name)) {
        linked.add(name);
        fs.symlinkSync(path.join(folder, name), path.join(tools, name));
      }
    }
  }
  return tools;
}

// A `wget` that names itself in --help as `banner` and serves files like the curl stub.
function addWget(release, banner) {
  const log = path.join(release.root, 'wget.log');
  const stub = `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
if [ "$1" = --help ]; then
  echo '${banner}' >&2
  exit 1
fi
[ "$1" = -q ] && [ "$2" = -O ] && [ $# -eq 4 ] || exit 2
[ -f "$FIXTURES/\${4##*/}" ] || exit 8
cp "$FIXTURES/\${4##*/}" "$3"
`;
  fs.writeFileSync(path.join(release.stubs, 'wget'), stub, { mode: 0o755 });
  return log;
}

function curlCalls(release) {
  return fs.existsSync(release.curlLog) ? fs.readFileSync(release.curlLog, 'utf8').trim().split('\n') : [];
}

test('install.sh installs the verified executable into ~/.local/bin and leaves nothing else there', { skip }, (t) => {
  const release = makeRelease(t);
  const result = install(release);
  assert.strictEqual(result.status, 0, result.stderr);
  const bin = path.join(release.home, '.local', 'bin');
  assert.deepStrictEqual(fs.readdirSync(bin), ['workler']);
  assert.strictEqual(fs.statSync(path.join(bin, 'workler')).mode & 0o777, 0o755);
  assert.match(result.stdout, /installed workler 9\.9\.9 to /);

  const update = install(makeReleaseInto(t, release, '9.9.10'));
  assert.strictEqual(update.status, 0, update.stderr);
  assert.match(update.stdout, /installed workler 9\.9\.10 to /);
  assert.deepStrictEqual(fs.readdirSync(bin), ['workler']);
});

// A second release that installs into the first one's home folder.
function makeReleaseInto(t, first, version) {
  return { ...makeRelease(t, { version }), home: first.home };
}

test('install.sh downloads the latest or the pinned release from GitHub over HTTPS only', { skip }, (t) => {
  const release = makeRelease(t);
  assert.strictEqual(install(release).status, 0);
  assert.strictEqual(install(release, { WORKLER_VERSION: 'v1.2.3' }).status, 0);
  const calls = curlCalls(release);
  assert.strictEqual(calls.length, 4);
  for (const call of calls) {
    assert.match(call, /--proto =https( |$)/, call);
  }
  assert.match(calls[0], / https:\/\/github\.com\/YJJosh\/Workler\/releases\/latest\/download\/workler-[a-z0-9-]+\.tar\.gz$/);
  assert.match(calls[1], / https:\/\/github\.com\/YJJosh\/Workler\/releases\/latest\/download\/SHA256SUMS$/);
  assert.match(calls[2], / https:\/\/github\.com\/YJJosh\/Workler\/releases\/download\/v1\.2\.3\/workler-[a-z0-9-]+\.tar\.gz$/);
  assert.match(calls[3], / https:\/\/github\.com\/YJJosh\/Workler\/releases\/download\/v1\.2\.3\/SHA256SUMS$/);
});

test('install.sh refuses a version that could change the download URL', { skip }, (t) => {
  const release = makeRelease(t);
  for (const version of ['1.0.0/../../../../evil/repo', '1.0.0?x=1', '1.0.0#x', '1.0.0 x', 'v','$(id)', '1.0.0\n2']) {
    const result = install(release, { WORKLER_VERSION: version });
    assert.strictEqual(result.status, 1, JSON.stringify(version));
    assert.match(result.stderr, /is not a version such as/, JSON.stringify(version));
  }
  assert.deepStrictEqual(curlCalls(release), []);
});

test('install.sh installs nothing when the checksum does not match exactly one SHA256SUMS entry', { skip }, (t) => {
  const zeros = '0'.repeat(64);
  const cases = {
    'a wrong checksum': (lines) => lines.map((line) => `${zeros}  ${line.split('  ')[1]}`).join('\n') + '\n',
    'no entry': () => `${zeros}  other-file.tar.gz\n`,
    'an empty file': () => '',
    'only a longer name ending in the archive name': (lines) => lines.map((line) => line.replace('  ', '  x')).join('\n') + '\n',
    'only a name the archive name is the start of': (lines) => lines.map((line) => `${line}.sig`).join('\n') + '\n',
    'the name with its dots as wildcards': (lines) => lines.map((line) => line.replace(/\.tar\.gz$/, 'xtarxgz')).join('\n') + '\n',
    'a wrong entry before the right one': (lines) => lines.flatMap((line) => [`${zeros}  ${line.split('  ')[1]}`, line]).join('\n') + '\n',
    'the right entry twice': (lines) => [...lines, ...lines].join('\n') + '\n',
    'the right checksum in the name column': (lines) => lines.map((line) => line.split('  ').reverse().join('  ')).join('\n') + '\n',
  };
  for (const [name, sums] of Object.entries(cases)) {
    const release = makeRelease(t, { sums });
    const result = install(release);
    assert.strictEqual(result.status, 1, name);
    assert.match(result.stderr, /^workler install: /, name);
    assert.ok(!fs.existsSync(path.join(release.home, '.local')), `${name}: nothing may be installed`);
  }
});

test('install.sh accepts the binary-mode marker sha256sum writes on some systems', { skip }, (t) => {
  const release = makeRelease(t, { sums: (lines) => lines.map((line) => line.replace('  ', ' *')).join('\n') + '\n' });
  const result = install(release);
  assert.strictEqual(result.status, 0, result.stderr);
});

test('install.sh keeps the installed workler when the download does not run', { skip }, (t) => {
  const release = makeRelease(t);
  assert.strictEqual(install(release).status, 0);
  const broken = makeReleaseInto(t, release, '1.0.0; exit 3');
  const result = install(broken);
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /does not run on this system/);
  const bin = path.join(release.home, '.local', 'bin');
  assert.deepStrictEqual(fs.readdirSync(bin), ['workler']);
  assert.strictEqual(spawnSync(path.join(bin, 'workler'), [], { encoding: 'utf8' }).stdout, '9.9.9\n');
});

test('install.sh does not write through a link or into a folder named workler', { skip }, (t) => {
  const release = makeRelease(t);
  const dir = path.join(release.root, 'custom bin');
  fs.mkdirSync(dir);
  const victim = path.join(release.root, 'victim');
  fs.writeFileSync(victim, 'keep\n');
  fs.symlinkSync(victim, path.join(dir, 'workler'));
  const linked = install(release, { WORKLER_INSTALL_DIR: dir });
  assert.strictEqual(linked.status, 1);
  assert.match(linked.stderr, /is a link/);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep\n');

  fs.unlinkSync(path.join(dir, 'workler'));
  fs.mkdirSync(path.join(dir, 'workler'));
  const folder = install(release, { WORKLER_INSTALL_DIR: dir });
  assert.strictEqual(folder.status, 1);
  assert.match(folder.stderr, /is a folder/);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'workler')), []);
});

test('install.sh runs the same under dash and bash', { skip }, (t) => {
  for (const shell of ['dash', 'bash']) {
    if (spawnSync(shell, ['-c', 'exit 0']).status !== 0) {
      continue;
    }
    const release = makeRelease(t);
    const result = install(release, { WORKLER_INSTALL_DIR: path.join(release.root, `bin ${shell}`) }, { shell });
    assert.strictEqual(result.status, 0, `${shell}: ${result.stderr}`);
    assert.deepStrictEqual(fs.readdirSync(path.join(release.root, `bin ${shell}`)), ['workler']);
  }
});

test('install.sh allows plain HTTP only for a download base on this machine', { skip }, (t) => {
  const release = makeRelease(t);
  assert.strictEqual(install(release, { WORKLER_DOWNLOAD_BASE: 'https://mirror.example/workler/' }).status, 0);
  assert.strictEqual(install(release, { WORKLER_DOWNLOAD_BASE: 'http://127.0.0.1:8765' }).status, 0);
  const calls = curlCalls(release);
  assert.strictEqual(calls.length, 4);
  for (const call of calls.slice(0, 2)) {
    assert.match(call, /--proto =https .* https:\/\/mirror\.example\/workler\/[A-Za-z0-9.-]+$/, call);
  }
  for (const call of calls.slice(2)) {
    assert.match(call, /--proto =https,http .* http:\/\/127\.0\.0\.1:8765\/[A-Za-z0-9.-]+$/, call);
  }
});

test('install.sh refuses BusyBox wget, which does not check TLS certificates, and uses another wget', { skip }, (t) => {
  const busybox = makeRelease(t);
  const env = { PATH: `${busybox.stubs}:${toolsWithout(busybox, ['curl', 'wget'])}` };
  fs.unlinkSync(path.join(busybox.stubs, 'curl'));
  const busyboxLog = addWget(busybox, 'BusyBox v1.38.0 (2026-05-13 02:21:49 UTC) multi-call binary.');
  const refused = install(busybox, env);
  assert.strictEqual(refused.status, 1);
  assert.match(refused.stderr, /BusyBox wget does not check TLS certificates; install curl/);
  assert.strictEqual(fs.readFileSync(busyboxLog, 'utf8'), '--help\n');
  assert.ok(!fs.existsSync(path.join(busybox.home, '.local')));

  // A local test server over plain HTTP has no certificate to check.
  const local = install(busybox, { ...env, WORKLER_DOWNLOAD_BASE: 'http://127.0.0.1:8765' });
  assert.strictEqual(local.status, 0, local.stderr);

  const gnu = makeRelease(t);
  fs.unlinkSync(path.join(gnu.stubs, 'curl'));
  const gnuLog = addWget(gnu, 'GNU Wget 1.21.3, a non-interactive network retriever.');
  const installed = install(gnu, { PATH: `${gnu.stubs}:${toolsWithout(gnu, ['curl', 'wget'])}` });
  assert.strictEqual(installed.status, 0, installed.stderr);
  assert.match(fs.readFileSync(gnuLog, 'utf8'), /-q -O \S+ https:\/\/github\.com\/YJJosh\/Workler\/releases\/latest\/download\/SHA256SUMS\n/);
});

test('install.sh installs nothing when no tool can compute the checksum', { skip }, (t) => {
  const release = makeRelease(t);
  const result = install(release, { PATH: `${release.stubs}:${toolsWithout(release, ['sha256sum', 'shasum'])}` });
  assert.strictEqual(result.status, 1);
  assert.match(result.stderr, /sha256sum or shasum is needed to verify the download/);
  assert.ok(!fs.existsSync(path.join(release.home, '.local')));
});

test('install.sh does not write through a link planted under the name of its staging file', { skip }, (t) => {
  const release = makeRelease(t);
  const dir = path.join(release.root, 'shared-bin');
  fs.mkdirSync(dir);
  const victim = path.join(release.root, 'victim');
  fs.writeFileSync(victim, 'keep\n', { mode: 0o600 });
  // exec keeps the process id, so the link sits where a name built from $$ would be.
  const result = install(
    release,
    { WORKLER_INSTALL_DIR: dir, VICTIM: victim, SCRIPT },
    { args: ['-c', 'ln -s "$VICTIM" "$WORKLER_INSTALL_DIR/.workler.install.$$"; exec sh "$SCRIPT"'] },
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(fs.readFileSync(victim, 'utf8'), 'keep\n');
  assert.strictEqual(fs.statSync(victim).mode & 0o777, 0o600);
  assert.ok(fs.lstatSync(path.join(dir, 'workler')).isFile());
  assert.deepStrictEqual(
    fs.readdirSync(dir).filter((name) => !fs.lstatSync(path.join(dir, name)).isSymbolicLink()),
    ['workler'],
  );
});

test('install.sh under sudo does not install into the home folder of another user', { skip: skip || (process.getuid() === 0 && 'needs a folder root does not own') }, (t) => {
  const release = makeRelease(t);
  fs.writeFileSync(path.join(release.stubs, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
  // To the stubbed root, HOME=/ (owned by root) stands for a home folder that is not its own, as with sudo keeping HOME.
  for (const env of [{ HOME: '/', SUDO_USER: 'alice' }, { HOME: '/', DOAS_USER: 'alice' }]) {
    const result = install(release, env);
    assert.strictEqual(result.status, 1);
    assert.match(result.stderr, /running as root, but .* belongs to another user; run this without sudo/);
  }
  assert.deepStrictEqual(curlCalls(release), []);

  const chosen = path.join(release.root, 'system-bin');
  assert.strictEqual(install(release, { HOME: '/', SUDO_USER: 'alice', WORKLER_INSTALL_DIR: chosen }).status, 0);
  assert.deepStrictEqual(fs.readdirSync(chosen), ['workler']);
  // Root without sudo, as in a CI container whose HOME another user made, is not refused (here it then cannot write /).
  const container = install(release, { HOME: '/' });
  assert.doesNotMatch(container.stderr, /running as root/);
  assert.strictEqual(curlCalls(release).length, 4);
});

test('install.sh installs into a relative folder whose name starts with a dash', { skip }, (t) => {
  const release = makeRelease(t);
  const result = install(release, { WORKLER_INSTALL_DIR: '-bin' }, { cwd: release.root });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.deepStrictEqual(fs.readdirSync(path.join(release.root, '-bin')), ['workler']);
});

test('install.sh cleans up its staging folder when the terminal hangs up', { skip }, async (t) => {
  // dash, the sh of Debian and Ubuntu, runs an EXIT trap only for signals the script traps.
  const shell = spawnSync('dash', ['-c', 'exit 0']).status === 0 ? 'dash' : 'sh';
  const started = path.join(makeTempDir(t), 'started');
  const release = makeRelease(t, { version: `9.9.9; touch '${started}'; sleep 1` });
  const child = spawn(shell, [SCRIPT], { env: installEnv(release, {}), stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  for (let waited = 0; !fs.existsSync(started); waited += 20) {
    assert.ok(waited < 30000 && child.exitCode === null, 'the downloaded workler never started');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  child.kill('SIGHUP');
  assert.deepStrictEqual(await exited, { code: 130, signal: null });
  assert.deepStrictEqual(fs.readdirSync(path.join(release.home, '.local', 'bin')), []);
});

test('install.sh cut short before its last line names main installs nothing', { skip }, (t) => {
  const release = makeRelease(t);
  const script = fs.readFileSync(SCRIPT, 'utf8');
  const lastLine = script.lastIndexOf('main "$@"');
  assert.strictEqual(script.slice(lastLine), 'main "$@"\n');
  const cuts = [lastLine, lastLine + 1, lastLine + 2, lastLine + 3];
  for (let length = 0; length < lastLine; length += 41) {
    cuts.push(length);
  }
  for (const length of cuts) {
    spawnSync('sh', [], { input: script.slice(0, length), env: installEnv(release, {}) });
    assert.ok(!fs.existsSync(path.join(release.home, '.local')), `a script cut after ${length} bytes installed something`);
  }
  assert.deepStrictEqual(curlCalls(release), []);
});

test('install.sh refuses a plain HTTP download base that is not this machine', { skip }, (t) => {
  const release = makeRelease(t);
  for (const base of ['http://mirror.example', 'http://127.0.0.1.evil.example', 'http://localhost@evil.example', 'http://localhost:@evil.example', 'http://127.0.0.1:80@evil.example/', 'http://localhost#@evil.example', 'http://localhost:8765:1', 'ftp://127.0.0.1', '127.0.0.1:8765']) {
    const result = install(release, { WORKLER_DOWNLOAD_BASE: base });
    assert.strictEqual(result.status, 1, base);
    assert.match(result.stderr, /must be an https:\/\/ URL/, base);
  }
  assert.deepStrictEqual(curlCalls(release), []);
  assert.strictEqual(install(release, { WORKLER_DOWNLOAD_BASE: 'http://localhost:8765/' }).status, 0);
});

test('install.sh prints a PATH line that keeps the folder name as plain text', { skip }, (t) => {
  const release = makeRelease(t);
  const dir = path.join(release.root, "it's $(touch made-by-hint) `touch made-too`");
  const result = install(release, { WORKLER_INSTALL_DIR: dir, SHELL: '/bin/sh' });
  assert.strictEqual(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find((text) => text.startsWith('  export PATH='));
  assert.ok(line, result.stdout);
  const first = spawnSync('sh', ['-c', `${line}; printf '%s' "\${PATH%%:*}"`], { cwd: release.root, encoding: 'utf8' });
  assert.strictEqual(first.stdout, dir);
  assert.deepStrictEqual(fs.readdirSync(release.root).filter((name) => name.startsWith('made-')), []);
});
