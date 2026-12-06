'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { api, caught, CLI, git, makeRepo, makeProject, ok, recordedPaths, runCli, withEnv } = require('./helpers');
const { makeGroup } = require('./group-helpers');

// node itself works under sh and cmd.exe alike; quoted because its path may contain spaces (Program Files).
const NODE = `"${process.execPath}"`;

const GROUP_VARIABLES = ['WORKLER_GROUP', 'WORKLER_GROUP_WORKSPACE_PATH', 'WORKLER_PROJECT'];

// Appends `label|cwd|WORKLER_*` (plus the group variables with `group`) as one line to <cwd>/setup.log,
// after creating `makeDir` or `makeFile` as a guarded command would.
function logCommand(label, { group = false, makeDir, makeFile } = {}) {
  const variables = ['WORKLER_WORKSPACE', 'WORKLER_WORKSPACE_PATH', 'WORKLER_ROOT', ...(group ? GROUP_VARIABLES : [])];
  const fields = `['${label}', process.cwd(), ${variables.map((name) => `process.env.${name}`).join(', ')}]`;
  const make = makeDir
    ? `fs.mkdirSync('${makeDir}', {recursive: true}); `
    : makeFile
      ? `fs.mkdirSync(require('path').dirname('${makeFile}'), {recursive: true}); fs.writeFileSync('${makeFile}', ''); `
      : '';
  return `${NODE} -e "const fs = require('fs'); ${make}fs.appendFileSync('setup.log', ${fields}.join('|') + String.fromCharCode(10))"`;
}

function exitCommand(code) {
  return `${NODE} -e "process.exit(${code})"`;
}

function readLog(workspacePath) {
  return fs
    .readFileSync(path.join(workspacePath, 'setup.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('|'));
}

function logLabels(dir) {
  return fs.existsSync(path.join(dir, 'setup.log')) ? readLog(dir).map((fields) => fields[0]) : [];
}

test('setup lines parse in order, keep the command verbatim, and ignore full-line comments only', (t) => {
  const workler = [
    '# full-line comment',
    'copy .env   # inline comment on a rule',
    `setup ${logCommand('one')}`,
    '  # indented full-line comment',
    `\tsetup\t${logCommand('two')}   `,
    'setup echo "a # b" # not a comment: handed to the shell as written',
    '',
  ].join('\n');
  const root = makeRepo(t, { workler });

  const plan = api.planWorkspaceCreation(root, { name: 'feat' });
  assert.deepStrictEqual(
    plan.setup.map((command) => command.command),
    [logCommand('one'), logCommand('two'), 'echo "a # b" # not a comment: handed to the shell as written'],
  );
  assert.strictEqual(plan.setup[1].raw, `setup\t${logCommand('two')}`);

  const dry = ok(runCli(root, 'add', 'feat', '--dry-run'));
  const lines = dry.stdout.split('\n');
  const ruleLine = lines.findIndex((line) => line.startsWith('would  copy .env'));
  const setupLines = lines.filter((line) => line.startsWith('would  setup '));
  assert.ok(ruleLine >= 0);
  assert.strictEqual(setupLines.length, 3);
  assert.ok(lines.indexOf(setupLines[0]) > ruleLine);
  assert.strictEqual(setupLines[2], 'would  setup echo "a # b" # not a comment: handed to the shell as written');
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'feat')));
});

test('setup config errors are reported with line and column before anything is cloned', (t) => {
  const root = makeRepo(t, { workler: 'copy .env\nsetup   \n' });

  assert.throws(
    () => api.createWorkspace(root, { name: 'feat' }),
    (error) => error.code === 'CONFIG_INVALID' && error.details.line === 2 && error.details.column === 6,
  );
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'feat')));

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 1);
  assert.match(add.stderr, /^workler: \.workler:2:6: missing command after "setup"$/m);
  assert.match(add.stderr, /^ {2}expected: a shell command, e\.g\. setup pnpm install$/m);

  for (const [workler, pattern, column] of [
    ['setup#x echo\n', /unknown action "setup#x"/],
    ['setup --if-missing\n', /missing path after "--if-missing"/, 19],
    ['setup --if-missing node_modules\n', /missing command after "--if-missing node_modules"/, 32],
    ['setup --if-missing ../x pnpm install\n', /paths with "\.\." are not allowed/, 20],
    ['setup --if-missing "unterminated pnpm install\n', /unterminated "\.\.\." quoted path/, 20],
    ['setup --if-missing "a b"c pnpm install\n', /unexpected text after quoted path: "c"/],
    ['setup --if-mising node_modules pnpm install\n', /unknown setup option "--if-mising"/, 7],
  ]) {
    fs.writeFileSync(path.join(root, '.workler'), workler);
    assert.throws(
      () => api.planWorkspaceCreation(root, { name: 'feat' }),
      (error) => {
        assert.strictEqual(error.code, 'CONFIG_INVALID', workler);
        assert.match(error.message, pattern);
        if (column !== undefined) assert.strictEqual(error.details.column, column, error.message);
        return true;
      },
    );
  }

  // Backslashes are separators; `./` is dropped; the path keeps its case.
  fs.writeFileSync(path.join(root, '.workler'), 'setup --if-missing .\\Deps\\cache pnpm install\n');
  assert.deepStrictEqual(api.planWorkspaceCreation(root, { name: 'feat' }).setup[0].ifMissing, 'Deps/cache');
  fs.writeFileSync(path.join(root, '.workler'), 'setup echo --if-missing\n');
  assert.deepStrictEqual(api.planWorkspaceCreation(root, { name: 'feat' }).setup[0], { command: 'echo --if-missing', raw: 'setup echo --if-missing' });
});

test('add runs the setup commands in order, in the new workspace, with WORKLER_* set, and keeps its stdout clean', (t) => {
  const polluting = `${NODE} -e "console.log('polluted')"`;
  const root = makeProject(t, { workler: `copy .env\nsetup ${polluting}\nsetup ${logCommand('one')}\nsetup ${logCommand('two')}\n` });

  const headings = [];
  const ws = api.createWorkspace(root, {
    name: 'feat',
    setupStdio: 'pipe',
    onSetupCommand: (command, index, total) => headings.push(`${index + 1}/${total} ${command.command}`),
  });
  assert.strictEqual(ws.setup.commandCount, 3);
  assert.deepStrictEqual(ws.setup.results.map((result) => result.status), ['ok', 'ok', 'ok']);
  assert.deepStrictEqual(headings, [`1/3 ${polluting}`, `2/3 ${logCommand('one')}`, `3/3 ${logCommand('two')}`]);
  assert.deepStrictEqual(readLog(ws.path), [
    ['one', ws.path, 'feat', ws.path, root],
    ['two', ws.path, 'feat', ws.path, root],
  ]);
  assert.ok(fs.existsSync(path.join(ws.path, '.env')));
  assert.ok(!fs.existsSync(path.join(root, 'setup.log')));

  const add = ok(runCli(root, 'add', 'cli'));
  const lines = add.stdout.split('\n');
  const copied = lines.findIndex((line) => line.startsWith('copied .env '));
  const first = lines.indexOf(`setup  ${polluting}`);
  const second = lines.indexOf(`setup  ${logCommand('one')}`);
  const done = lines.indexOf('done   cli');
  assert.ok(copied >= 0 && first > copied && second > first && done > second, add.stdout);
  assert.match(add.stdout, /^path {3}.*cli$/m);
  // add sends command output to stderr while its stdout is a pipe.
  assert.doesNotMatch(add.stdout, /^polluted$/m);
  assert.match(add.stderr, /^polluted$/m);
});

test('a failing setup command keeps the workspace, exits non-zero, hints at workler setup, and tells API consumers what was created', (t) => {
  const failing = `${NODE} -e "console.error('boom'); process.exit(3)"`;
  const root = makeProject(t, { workler: `copy .env\nsetup ${logCommand('one')}\nsetup ${failing}\nsetup ${logCommand('never')}\n` });

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 1);
  assert.match(add.stdout, /^setup {2}.*process\.exit\(3\)/m);
  assert.ok(!add.stdout.includes('done   feat'));
  assert.match(add.stderr, /^workler: setup command failed in .*feat: .*process\.exit\(3\)"? \(exit code 3\)$/m);
  assert.match(add.stderr, /^the workspace was kept; fix the problem and re-run `workler setup feat`$/m);

  const wsPath = path.join(root, '.workspaces', 'feat');
  assert.ok(fs.existsSync(path.join(wsPath, '.git')));
  assert.strictEqual(git(wsPath, 'config', '--get', 'workler.name'), 'feat');
  assert.deepStrictEqual(logLabels(wsPath), ['one']);
  assert.ok(!fs.existsSync(api.projectLockPath(root)));

  const error = caught(() => api.createWorkspace(root, { name: 'feat2', setupStdio: 'pipe' }));
  assert.strictEqual(error.code, 'SETUP_COMMAND_FAILED');
  const created = path.join(root, '.workspaces', 'feat2');
  assert.strictEqual(error.details.name, 'feat2');
  assert.strictEqual(error.details.path, created);
  assert.strictEqual(error.details.exitCode, 3);
  assert.strictEqual(error.details.index, 1);
  assert.strictEqual(error.details.commandCount, 3);
  assert.deepStrictEqual(error.details.results.map((result) => result.status), ['ok', 'failed']);
  assert.strictEqual(error.details.results[1].stderr.trim(), 'boom');
  const workspace = error.details.workspace;
  assert.deepStrictEqual(
    [workspace.name, workspace.path, workspace.root, workspace.branch, workspace.detached, workspace.rules.ruleCount],
    ['feat2', created, root, 'feat2', false, 1],
  );
  assert.ok(!('setup' in workspace), 'the setup outcome is in details.results, not on the workspace');
  assert.ok(fs.existsSync(path.join(created, '.env')));
});

test('a command that cannot be started reports the results of the commands before it', (t) => {
  // Moving the workspace away before the third command makes its spawn fail with ENOENT.
  // The hook runs between commands: Windows refuses to rename a running process's cwd.
  const root = makeProject(t, { workler: `setup ${logCommand('one')}\nsetup ${logCommand('two')}\nsetup ${logCommand('never')}\n` });
  const target = path.join(root, '.workspaces', 'feat');
  assert.throws(
    () =>
      api.createWorkspace(root, {
        name: 'feat',
        onSetupCommand: (_command, index) => {
          if (index === 2) fs.renameSync(target, `${target}-moved`);
        },
      }),
    (error) => {
      assert.strictEqual(error.code, 'SETUP_COMMAND_FAILED', error.message);
      assert.match(error.message, /^setup command could not be started in .*feat: /);
      assert.match(error.message, /the workspace was kept; fix the problem and re-run `workler setup feat`$/);
      assert.strictEqual(error.details.index, 2);
      assert.strictEqual(error.details.commandCount, 3);
      assert.deepStrictEqual(error.details.results.map((result) => result.status), ['ok', 'ok']);
      return true;
    },
  );
  assert.deepStrictEqual(readLog(`${target}-moved`).map((fields) => fields[0]), ['one', 'two']);
});

test('--no-setup, setup: false and WORKLER_NO_SETUP skip the commands for add, never for workler setup', (t) => {
  const root = makeProject(t, { workler: `setup ${logCommand('one')}\nsetup ${logCommand('two')}\n` });

  const add = ok(runCli(root, 'add', 'quiet', '--no-setup'));
  assert.ok(!add.stdout.includes('setup  '));
  const lines = add.stdout.split('\n');
  const skipped = lines.indexOf('skip   setup (2 commands, --no-setup)');
  assert.ok(skipped >= 0 && skipped < lines.indexOf('done   quiet'), add.stdout);
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'quiet', 'setup.log')));

  const dry = ok(runCli(root, 'add', 'dry', '--dry-run', '--no-setup'));
  assert.match(dry.stdout, /^skip {3}setup \(2 commands, --no-setup\)$/m);
  assert.ok(!dry.stdout.includes('would  setup'));

  const ws = api.createWorkspace(root, { name: 'api-quiet', setup: false });
  assert.strictEqual(ws.setup, undefined);
  assert.ok(!fs.existsSync(path.join(ws.path, 'setup.log')));
  assert.throws(() => api.createWorkspace(root, { name: 'x', setup: 'no' }), (e) => e.code === 'INVALID_OPTIONS');

  withEnv(t, { WORKLER_NO_SETUP: '1' });
  const envAdd = ok(runCli(root, 'add', 'feat'));
  assert.match(envAdd.stdout, /^skip {3}setup \(2 commands, WORKLER_NO_SETUP\)$/m);
  assert.ok(!envAdd.stdout.includes('setup  '));
  const feat = path.join(root, '.workspaces', 'feat');
  assert.ok(!fs.existsSync(path.join(feat, 'setup.log')));

  ok(runCli(root, 'setup', 'feat'));
  assert.deepStrictEqual(logLabels(feat), ['one', 'two']);

  assert.match(runCli(root, 'add', 'both', '--no-setup').stdout, /^skip {3}setup \(2 commands, --no-setup\)$/m);
  assert.match(runCli(root, 'add', 'dry', '--dry-run').stdout, /^skip {3}setup \(2 commands, WORKLER_NO_SETUP\)$/m);

  process.env.WORKLER_NO_SETUP = '0';
  const zero = ok(runCli(root, 'add', 'zero'));
  assert.ok(!zero.stdout.includes('skip   setup'), zero.stdout);
  assert.deepStrictEqual(logLabels(path.join(root, '.workspaces', 'zero')), ['one', 'two']);

  // The API reads no environment: it runs unless told not to.
  process.env.WORKLER_NO_SETUP = 'yes';
  const apiWs = api.createWorkspace(root, { name: 'api' });
  assert.strictEqual(apiWs.setup.commandCount, 2);
  assert.deepStrictEqual(logLabels(apiWs.path), ['one', 'two']);
});

test('workler setup and setupWorkspace re-run the commands for an existing workspace and refuse main', (t) => {
  const root = makeProject(t, { workler: `setup ${logCommand('one')}\n` });
  const ws = api.createWorkspace(root, { name: 'feat', setup: false });

  const byName = ok(runCli(root, 'setup', 'feat'));
  assert.match(byName.stdout, /^setup {2}/m);
  assert.match(byName.stdout, /^done {3}feat$/m);
  assert.deepStrictEqual(readLog(ws.path), [['one', ws.path, 'feat', ws.path, root]]);

  ok(runCli(ws.path, 'setup'));
  assert.strictEqual(readLog(ws.path).length, 2);

  const headings = [];
  const result = api.setupWorkspace(root, 'feat', { onSetupCommand: (command) => headings.push(command.command) });
  assert.deepStrictEqual([result.name, result.path, result.root, result.setup.commandCount], ['feat', ws.path, root, 1]);
  assert.deepStrictEqual(headings, [logCommand('one')]);
  assert.strictEqual(readLog(ws.path).length, 3);

  const fromMain = runCli(root, 'setup');
  assert.strictEqual(fromMain.status, 1);
  assert.match(fromMain.stderr, /^workler: setup needs a workspace name when run from the main project$/m);
  assert.throws(() => api.setupWorkspace(root, 'main'), (e) => e.code === 'MAIN_WORKSPACE');
  const missing = runCli(root, 'setup', 'nope');
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /^workler: workspace not found: nope$/m);
  assert.throws(() => api.setupWorkspace(root, 'feat', { setupStdout: 'file' }), (e) => e.code === 'INVALID_OPTIONS');

  fs.writeFileSync(path.join(root, '.workler'), `setup ${exitCommand(2)}\n`);
  const failed = runCli(root, 'setup', 'feat');
  assert.strictEqual(failed.status, 1);
  assert.match(failed.stderr, /\(exit code 2\)$/m);
  assert.match(failed.stderr, /re-run `workler setup feat`$/m);

  fs.writeFileSync(path.join(root, '.workler'), 'copy .env\n');
  assert.strictEqual(ok(runCli(root, 'setup', 'feat')).stdout, 'no setup commands\n');

  fs.writeFileSync(path.join(root, '.env'), 'A=1\n');
  const plain = ok(runCli(root, 'add', 'plain'));
  assert.doesNotMatch(plain.stdout, /no setup commands/);
  assert.match(plain.stdout, /done {3}plain\npath {3}[^\n]+\n$/);
});

test('nested workspaces run the setup commands checked out in their immediate parent', (t) => {
  // .workler is committed, so the parent workspace carries the same lines.
  const root = makeProject(t, { workler: `setup ${logCommand('one')}\n` });
  const featureA = api.createWorkspace(root, { name: 'feature-a', setup: false });

  const agent1 = api.createWorkspace(featureA.path, { name: 'agent-1' });
  assert.strictEqual(agent1.setup.commandCount, 1);
  assert.deepStrictEqual(readLog(agent1.path), [['one', agent1.path, 'agent-1', agent1.path, featureA.path]]);

  // The parent's checkout counts: an uncommitted edit there changes what its nested
  // workspaces run.
  fs.writeFileSync(path.join(featureA.path, '.workler'), `setup ${logCommand('edited')}\n`);
  const agent2 = api.createWorkspace(featureA.path, { name: 'agent-2' });
  assert.deepStrictEqual(readLog(agent2.path).map((fields) => fields[0]), ['edited']);
  const sibling = api.createWorkspace(root, { name: 'feature-b' });
  assert.deepStrictEqual(readLog(sibling.path).map((fields) => fields[0]), ['one']);
});

test('the init and group starter templates parse and declare no setup commands', (t) => {
  const root = makeRepo(t, { includeWorkler: false });
  api.initProject(root);
  assert.deepStrictEqual(api.planWorkspaceCreation(root, { name: 'feat' }).setup, []);
  assert.deepStrictEqual(api.createWorkspace(root, { name: 'feat' }).setup, { commandCount: 0, results: [] });

  const group = makeGroup(t, { declare: false });
  api.initProject(group);
  const plan = api.planWorkspaceCreation(group, { name: 'feat' });
  assert.deepStrictEqual(plan.setup, []);
  assert.deepStrictEqual(plan.projects.map((member) => member.setup), [[], [], []]);
});

test('setup --if-missing <path> runs the command only while the path is absent', (t) => {
  const workler = [
    'link node_modules',
    `setup --if-missing node_modules ${logCommand('install', { makeDir: 'node_modules' })}`,
    `setup --if-missing "with space/marker.txt" ${logCommand('quoted', { makeFile: 'with space/marker.txt' })}`,
    `setup ${logCommand('always')}`,
    '',
  ].join('\n');
  // makeRepo creates node_modules in the root because the file mentions it,
  // so the link rule resolves and the guarded install must be skipped.
  const root = makeProject(t, { workler });

  const plan = api.planWorkspaceCreation(root, { name: 'feat' });
  assert.deepStrictEqual(
    plan.setup.map((command) => [command.ifMissing, command.command]),
    [
      ['node_modules', logCommand('install', { makeDir: 'node_modules' })],
      ['with space/marker.txt', logCommand('quoted', { makeFile: 'with space/marker.txt' })],
      [undefined, logCommand('always')],
    ],
  );

  const dry = ok(runCli(root, 'add', 'feat', '--dry-run'));
  assert.match(dry.stdout, /^would {2}setup .*install.* \(only if node_modules is missing\)$/m);
  assert.match(dry.stdout, /^would {2}setup .*quoted.* \(only if with space\/marker\.txt is missing\)$/m);

  const skipped = [];
  const ws = api.createWorkspace(root, { name: 'feat', onSetupSkip: (command, index, total) => skipped.push(`${index + 1}/${total} ${command.ifMissing}`) });
  assert.deepStrictEqual(skipped, ['1/3 node_modules']);
  assert.deepStrictEqual(
    ws.setup.results.map((result) => [result.status, result.ifMissing]),
    [['skipped', 'node_modules'], ['ok', undefined], ['ok', undefined]],
  );
  assert.deepStrictEqual(readLog(ws.path).map((fields) => fields[0]), ['quoted', 'always']);
  assert.ok(fs.existsSync(path.join(ws.path, 'with space', 'marker.txt')));
  const record = git(ws.path, 'config', '--get-all', 'workler.setupOutput');
  assert.match(record, /^\d+:\d+:\d+ with space\/marker\.txt$/, 'the path, behind the identity of the entry the command made');
  assert.deepStrictEqual(recordedPaths([record]), ['with space/marker.txt']);

  const rerun = ok(runCli(root, 'setup', 'feat'));
  assert.match(rerun.stdout, /^skip {3}setup .*install.* \(node_modules exists\)$/m);
  assert.match(rerun.stdout, /^skip {3}setup .*quoted.* \(with space\/marker\.txt exists\)$/m);
  assert.match(rerun.stdout, /^done {3}feat$/m);
  assert.deepStrictEqual(readLog(ws.path).map((fields) => fields[0]), ['quoted', 'always', 'always']);

  fs.rmSync(path.join(ws.path, 'node_modules'), { force: true, recursive: true });
  const afterRemoval = api.setupWorkspace(root, 'feat');
  assert.strictEqual(afterRemoval.setup.results[0].status, 'ok');
  assert.deepStrictEqual(readLog(ws.path).map((fields) => fields[0]), ['quoted', 'always', 'always', 'install', 'always']);
  assert.ok(fs.statSync(path.join(ws.path, 'node_modules')).isDirectory());
  assert.deepStrictEqual(recordedPaths(git(ws.path, 'config', '--get-all', 'workler.setupOutput').split(/\r?\n/)), ['with space/marker.txt', 'node_modules']);

  // Without node_modules in the root the link rule finds no source, so the workspace's guard runs the install.
  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
  const fresh = api.createWorkspace(root, { name: 'fresh' });
  assert.strictEqual(fresh.setup.results[0].status, 'ok');
  assert.deepStrictEqual(readLog(fresh.path).map((fields) => fields[0]), ['install', 'quoted', 'always']);
});

test('a guarded command that created its path before failing says the re-run would skip it', (t) => {
  const halfInstall = `${NODE} -e "require('fs').mkdirSync('node_modules'); process.exit(7)"`;
  const root = makeProject(t, { workler: `setup --if-missing node_modules ${halfInstall}\n` });

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 1);
  assert.match(add.stderr, /exit code 7/);
  assert.match(add.stderr, /node_modules now exists, so `workler setup` would skip this command; remove it before re-running/);
  const ws = path.join(root, '.workspaces', 'feat');
  assert.ok(fs.existsSync(path.join(ws, 'node_modules')));

  const again = ok(runCli(root, 'setup', 'feat'));
  assert.match(again.stdout, /^skip   setup .* \(node_modules exists\)$/m);

  fs.rmSync(path.join(ws, 'node_modules'), { recursive: true });
  assert.throws(
    () => api.setupWorkspace(root, 'feat'),
    (error) => error.code === 'SETUP_COMMAND_FAILED' && error.details.leftBehind === 'node_modules' && error.details.exitCode === 7,
  );
});

test('a guarded command that exits 0 without creating its path is reported, and nothing is recorded', (t) => {
  // The guard names another folder than the one the command writes to, a usual slip.
  const wrongFolder = `${NODE} -e "require('fs').mkdirSync('venv')"`;
  const root = makeProject(t, { workler: `setup --if-missing .venv ${wrongFolder}\n` });

  const add = ok(runCli(root, 'add', 'feat'));
  assert.match(
    add.stdout,
    /^warning: \.venv is still missing after `.*` succeeded, so it will run again on every setup; the guard and the command both start from the folder the command runs in$/m,
  );
  const ws = path.join(root, '.workspaces', 'feat');
  assert.ok(fs.existsSync(path.join(ws, 'venv')));
  assert.throws(() => git(ws, 'config', '--get-all', 'workler.setupOutput'), 'nothing on record');

  fs.rmSync(path.join(ws, 'venv'), { recursive: true });
  const seen = [];
  const again = api.setupWorkspace(root, 'feat', { onSetupGuardMissing: (command, index, total) => seen.push(`${index + 1}/${total} ${command.ifMissing}`) });
  assert.deepStrictEqual(seen, ['1/1 .venv']);
  assert.deepStrictEqual(again.setup.results.map((result) => [result.status, result.ifMissing, result.guardMissing]), [['ok', '.venv', true]]);
});

test('a guard is judged once every setup line has run, and a path a later line creates or replaces lets normal remove succeed', (t) => {
  // Line 1 exits 0 without making `marker`; line 2 creates it. Line 4 replaces what line 3 made.
  const noop = `${NODE} -e "0"`;
  const makeMarker = `${NODE} -e "require('fs').mkdirSync('marker', { recursive: true })"`;
  const root = makeProject(t, {
    workler:
      `setup --if-missing marker ${noop}\n` +
      `setup ${makeMarker}\n` +
      `setup --if-missing replaced ${NODE} -e "require('fs').mkdirSync('replaced')"\n` +
      `setup ${NODE} -e "const fs = require('fs'); fs.rmSync('replaced', { recursive: true }); fs.mkdirSync('replaced')"\n`,
  });
  const add = ok(runCli(root, 'add', 'feat'));
  assert.doesNotMatch(add.stdout + add.stderr, /still missing/);
  const again = ok(runCli(root, 'setup', 'feat'));
  assert.strictEqual((again.stdout.match(/^skip   setup /gm) ?? []).length, 2, again.stdout);
  ok(runCli(root, 'remove', 'feat'));
  assert.ok(!fs.existsSync(path.join(root, '.workspaces', 'feat')));

  // The reverse: a later line removes the guarded path.
  const removeMarker = `${NODE} -e "require('fs').rmSync('marker', { recursive: true })"`;
  const undone = makeProject(t, { workler: `setup --if-missing marker ${makeMarker}\nsetup ${removeMarker}\n` });
  const undoneAdd = ok(runCli(undone, 'add', 'feat'));
  assert.match(undoneAdd.stdout, /^warning: marker is still missing after `.*` succeeded/m);
  const undoneSeen = [];
  const undoneAgain = api.setupWorkspace(undone, 'feat', { onSetupGuardMissing: (command, index, total) => undoneSeen.push(`${index + 1}/${total} ${command.ifMissing}`) });
  assert.deepStrictEqual(undoneSeen, ['1/2 marker']);
  assert.deepStrictEqual(undoneAgain.setup.results.map((result) => [result.status, result.guardMissing]), [['ok', true], ['ok', undefined]]);
});

test('a guard that is a link to a missing target stops the run instead of counting as absent', (t) => {
  // existsSync follows a link to a deleted target and says "absent", but an install
  // would collide with the stale link.
  const root = makeProject(t, { workler: `link node_modules\nsetup --if-missing node_modules ${logCommand('install')}\n` });
  // makeProject already creates node_modules; give it content so the link has a real target.
  fs.writeFileSync(path.join(root, 'node_modules', 'marker'), 'x');

  const add = ok(runCli(root, 'add', 'feat'));
  assert.match(add.stdout, /^skip   setup .* \(node_modules exists\)$/m);
  const ws = path.join(root, '.workspaces', 'feat');
  assert.ok(fs.lstatSync(path.join(ws, 'node_modules')).isSymbolicLink());

  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
  const rerun = runCli(root, 'setup', 'feat');
  assert.strictEqual(rerun.status, 1);
  assert.match(rerun.stderr, /node_modules is a link whose target no longer exists/);
  assert.match(rerun.stderr, /remove the link or restore its target, then re-run `workler setup feat`/);
  assert.ok(!fs.existsSync(path.join(ws, 'setup.log')), 'the guarded command must not have run');
});

test("add at a group root runs each member's setup commands in its clone, then the group's own", (t) => {
  const root = makeGroup(t, {
    rules: {
      'projects/api': `setup ${logCommand('api', { group: true })}\n`,
      tools: `setup ${logCommand('tools-1', { group: true })}\nsetup ${logCommand('tools-2', { group: true })}\n`,
    },
    groupRules: `setup ${logCommand('group', { group: true })}\n`,
  });

  const events = [];
  const result = api.createWorkspace(root, {
    name: 'feat',
    onProjectSetup: (project, count, skipped) => events.push(`project ${project} ${count}${skipped ? ` (${skipped})` : ''}`),
    onGroupSetup: (count) => events.push(`group ${count}`),
    onSetupCommand: (command, index, total) => events.push(`run ${index + 1}/${total}`),
  });
  assert.deepStrictEqual(events, [
    'project projects/api 1',
    'run 1/1',
    'project projects/web 0',
    'project tools 2',
    'run 1/2',
    'run 2/2',
    'group 1',
    'run 1/1',
  ]);
  const feat = result.path;
  assert.strictEqual(result.setup.commandCount, 1);
  assert.deepStrictEqual(
    result.projects.map((project) => project.setup.commandCount),
    [1, 0, 2],
  );

  // A member runs in its clone with its source as WORKLER_ROOT; the group's own lines
  // run in the workspace folder with the group root as WORKLER_ROOT and no WORKLER_PROJECT.
  const apiClone = path.join(feat, 'projects', 'api');
  assert.deepStrictEqual(readLog(apiClone), [
    ['api', apiClone, 'feat', apiClone, path.join(root, 'projects', 'api'), root, feat, 'projects/api'],
  ]);
  assert.deepStrictEqual(logLabels(path.join(feat, 'tools')), ['tools-1', 'tools-2']);
  assert.deepStrictEqual(readLog(feat), [['group', feat, 'feat', feat, root, root, feat, '']]);
  assert.deepStrictEqual(logLabels(path.join(feat, 'projects', 'web')), []);
  assert.deepStrictEqual(logLabels(root), []);

  const add = ok(runCli(root, 'add', 'feat2'));
  const lines = add.stdout.split('\n');
  const after = lines.slice(lines.indexOf('no workspace rules') + 1);
  assert.deepStrictEqual(
    after.map((line) => line.replace(/^setup {2}.*/, 'setup')),
    ['project projects/api', 'setup', 'project tools', 'setup', 'setup', 'group setup', 'setup', 'done   feat2', `path   ${path.join(root, '.workspaces', 'feat2')}`, ''],
  );

  // A nested group workspace runs the lines from the copied .workler and the clones' committed files.
  const nested = api.createWorkspace(feat, { name: 'agent' });
  assert.strictEqual(nested.setup.commandCount, 1);
  assert.deepStrictEqual(readLog(nested.path)[0].slice(4), [feat, feat, nested.path, '']);
  assert.deepStrictEqual(logLabels(path.join(nested.path, 'projects', 'api')), ['api']);
});

test('a failing member command stops the whole run, names the project, and the retry hint keeps the address', (t) => {
  const root = makeGroup(t, {
    projects: ['projects/api', 'tools'],
    rules: { 'projects/api': `setup ${exitCommand(3)}\n`, tools: `setup ${logCommand('tools', { group: true })}\n` },
    groupRules: `setup ${logCommand('group', { group: true })}\n`,
  });

  const add = runCli(root, 'add', 'feat');
  assert.strictEqual(add.status, 1);
  assert.match(add.stderr, /^workler: projects\/api: setup command failed in .*api: .*process\.exit\(3\)"? \(exit code 3\)$/m);
  assert.match(add.stderr, /^the workspace was kept; fix the problem and re-run `workler setup feat`$/m);
  const feat = path.join(root, '.workspaces', 'feat');
  assert.ok(fs.existsSync(path.join(feat, 'tools', '.git')));
  assert.deepStrictEqual(logLabels(path.join(feat, 'tools')), []);
  assert.deepStrictEqual(logLabels(feat), []);

  const direct = runCli(root, 'setup', 'feat/projects/api');
  assert.strictEqual(direct.status, 1);
  assert.match(direct.stderr, /^the workspace was kept; fix the problem and re-run `workler setup feat\/projects\/api`$/m);
  const inMember = runCli(path.join(feat, 'projects', 'api'), 'setup');
  assert.strictEqual(inMember.status, 1);
  assert.match(inMember.stderr, /re-run `workler setup feat\/projects\/api`$/m);

  const error = caught(() => api.createWorkspace(root, { name: 'feat2' }));
  assert.strictEqual(error.code, 'SETUP_COMMAND_FAILED');
  assert.strictEqual(error.details.project, 'projects/api');
  assert.strictEqual(error.details.name, 'feat2');
  assert.strictEqual(error.details.exitCode, 3);
  assert.strictEqual(error.details.path, path.join(root, '.workspaces', 'feat2', 'projects', 'api'));
  assert.strictEqual(error.details.workspace.path, path.join(root, '.workspaces', 'feat2'));
  assert.deepStrictEqual(error.details.workspace.projects.map((member) => member.project), ['projects/api', 'tools']);
  assert.ok(error.details.workspace.projects.every((member) => !('setup' in member)));

  assert.strictEqual(caught(() => api.setupWorkspace(root, 'feat')).details.workspace, undefined);
});

test("setup commands inherit neither group variables nor the caller's package-manager variables", (t) => {
  // `npm run` sets lowercase npm_config_* and INIT_CWD for its script; an installer in setup must see the
  // workspace. A user's own uppercase settings (NPM_CONFIG_REGISTRY, PNPM_HOME) pass through.
  const outside = { npm_config_example: 'from-npm', INIT_CWD: '/elsewhere', WORKLER_TEST_UNRELATED: 'kept', NPM_CONFIG_REGISTRY: 'https://registry.example', PNPM_HOME: '/pnpm' };
  withEnv(t, { ...outside, ...Object.fromEntries(GROUP_VARIABLES.map((name) => [name, 'stale'])) });
  const fields = `[${Object.keys(outside).map((name) => `process.env.${name}`).join(', ')}]`;
  const logOutside = `${NODE} -e "require('fs').appendFileSync('setup.log', ${fields}.map(String).join('|') + String.fromCharCode(10))"`;
  const seen = ['undefined', 'undefined', 'kept', 'https://registry.example', '/pnpm'];

  // A plain project, as when a member's command runs `workler add` elsewhere: the new workspace is no group member.
  const root = makeProject(t, { workler: `setup ${logCommand('plain', { group: true })}\nsetup ${logOutside}\n` });
  const ws = api.createWorkspace(root, { name: 'feat' });
  assert.deepStrictEqual(readLog(ws.path), [['plain', ws.path, 'feat', ws.path, root, '', '', ''], seen]);
  ok(runCli(root, 'add', 'cli'));
  const cli = path.join(root, '.workspaces', 'cli');
  assert.deepStrictEqual(readLog(cli), [['plain', cli, 'cli', cli, root, '', '', ''], seen]);

  const group = makeGroup(t, {
    projects: ['tools'],
    rules: { tools: `setup ${logCommand('tools', { group: true })}\n` },
    groupRules: `setup ${logCommand('group', { group: true })}\n`,
  });
  const feat = api.createWorkspace(group, { name: 'feat' }).path;
  assert.deepStrictEqual(readLog(feat), [['group', feat, 'feat', feat, group, group, feat, '']]);
  assert.deepStrictEqual(readLog(path.join(feat, 'tools'))[0].slice(5), [group, feat, 'tools']);
});

test('setupStdio "pipe" hands the API each command\'s output and keeps the caller\'s streams clean', (t) => {
  const noisy = `${NODE} -e "console.log('out'); console.error('err')"`;
  const root = makeProject(t, { workler: `setup ${noisy}\nsetup ${logCommand('one')}\n` });

  const chunks = [];
  const ws = api.createWorkspace(root, {
    name: 'feat',
    setupStdio: 'pipe',
    onSetupOutput: (chunk, stream, command, index) => chunks.push([chunk.trim(), stream, command.command, index]),
  });
  assert.deepStrictEqual(chunks, [
    ['out', 'stdout', noisy, 0],
    ['err', 'stderr', noisy, 0],
  ]);
  assert.deepStrictEqual(ws.setup.results.map((result) => [result.status, result.stdout.trim(), result.stderr.trim()]), [
    ['ok', 'out', 'err'],
    ['ok', '', ''],
  ]);
  fs.writeFileSync(path.join(root, '.workler'), `setup ${logCommand('one')}\n`);
  assert.strictEqual('stdout' in api.setupWorkspace(root, 'feat').setup.results[0], false);
  fs.writeFileSync(path.join(root, '.workler'), `setup ${noisy}\nsetup ${logCommand('one')}\n`);

  for (const options of [{ setupStdio: 'tty' }, { onSetupOutput: () => {} }]) {
    assert.throws(() => api.createWorkspace(root, { name: 'x', ...options }), (e) => e.code === 'INVALID_OPTIONS', JSON.stringify(options));
  }
  assert.throws(() => api.setupWorkspace(root, 'feat', { onSetupOutput: () => {} }), (e) => e.code === 'INVALID_OPTIONS');

  // A consumer in a child process shows whether anything reached its own stdout or stderr.
  const index = path.join(path.dirname(CLI), 'index.js');
  const script = `require(${JSON.stringify(index)}).createWorkspace(${JSON.stringify(root)}, { name: 'child', setupStdio: 'pipe' }); console.log('consumer done');`;
  const child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  ok(child);
  assert.strictEqual(child.stdout.trim(), 'consumer done');
  assert.strictEqual(child.stderr, '');
  assert.deepStrictEqual(readLog(path.join(root, '.workspaces', 'child')).map((fields) => fields[0]), ['one']);
});

test('setup at a group root addresses the whole workspace or one member, like apply', (t) => {
  const root = makeGroup(t, {
    projects: ['projects/api', 'tools'],
    rules: { 'projects/api': `setup ${logCommand('api', { group: true })}\n` },
    groupRules: `setup ${logCommand('group', { group: true })}\n`,
  });
  const feat = api.createWorkspace(root, { name: 'feat', setup: false }).path;
  const apiClone = path.join(feat, 'projects', 'api');
  const counts = () => [logLabels(apiClone).length, logLabels(feat).length];
  assert.deepStrictEqual(counts(), [0, 0]);

  const whole = ok(runCli(root, 'setup', 'feat'));
  assert.match(whole.stdout, /^project projects\/api$/m);
  assert.match(whole.stdout, /^group setup$/m);
  assert.match(whole.stdout, /^done {3}feat$/m);
  assert.deepStrictEqual(counts(), [1, 1]);

  const one = ok(runCli(root, 'setup', 'feat/projects/api'));
  assert.doesNotMatch(one.stdout, /group setup/);
  assert.match(one.stdout, /^project projects\/api$/m);
  assert.match(one.stdout, /^done {3}feat\/projects\/api$/m);
  assert.deepStrictEqual(counts(), [2, 1]);

  ok(runCli(apiClone, 'setup'));
  assert.deepStrictEqual(counts(), [3, 1]);
  ok(runCli(feat, 'setup'));
  assert.deepStrictEqual(counts(), [4, 2]);

  assert.strictEqual(ok(runCli(root, 'setup', 'feat/tools')).stdout, 'no setup commands\n');
  const nope = runCli(root, 'setup', 'feat/nope');
  assert.strictEqual(nope.status, 1);
  assert.match(nope.stderr, /project not found/);
  assert.strictEqual(runCli(root, 'setup', 'main/projects/api').status, 1);
  assert.strictEqual(runCli(root, 'setup').status, 1);

  const memberEvents = [];
  const memberResult = api.setupWorkspace(root, 'feat/projects/api', {
    onProjectSetup: (project, count, skipped) => memberEvents.push(['project', project, count, skipped]),
    onGroupSetup: (count) => memberEvents.push(['group', count]),
  });
  assert.deepStrictEqual(
    [memberResult.project, memberResult.path, memberResult.root, memberResult.setup.commandCount, memberResult.projects],
    ['projects/api', apiClone, path.join(root, 'projects', 'api'), 1, undefined],
  );
  assert.deepStrictEqual(memberEvents, [['project', 'projects/api', 1, undefined]]);

  fs.rmSync(path.join(feat, 'tools'), { recursive: true });
  const partial = ok(runCli(root, 'setup', 'feat'));
  assert.match(partial.stdout, /^project tools: skipped \(not cloned\)$/m);
  assert.strictEqual(fs.existsSync(path.join(feat, 'tools')), false);
  const missing = runCli(root, 'setup', 'feat/tools');
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /project tools in workspace feat is not cloned/);
  const result = api.setupWorkspace(root, 'feat');
  assert.deepStrictEqual([result.path, result.root, result.project, result.setup.commandCount], [feat, root, undefined, 1]);
  assert.deepStrictEqual(result.projects.map((member) => [member.project, member.setup?.commandCount, member.skipped]), [
    ['projects/api', 1, undefined],
    ['tools', undefined, 'not cloned'],
  ]);

  fs.rmSync(path.join(root, 'projects', 'api'), { recursive: true });
  const gone = ok(runCli(root, 'setup', 'feat'));
  assert.match(gone.stdout, /^project projects\/api: skipped \(source main\/projects\/api is missing\)$/m);
  const inMember = runCli(apiClone, 'setup');
  assert.strictEqual(inMember.status, 1);
  assert.match(inMember.stderr, /source main\/projects\/api is missing/);
});
