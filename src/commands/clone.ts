import path from 'node:path';
import { parseCommandArgs } from '../cli-utils';
import { CONFIG_FILE, PACKAGE_NAME, SHARED_GROUP_DIR } from '../constants';
import { relativeToCwd } from '../fs-utils';
import { displayPath } from '../git';
import { cloneGroup, declaredSetup, findSharedGroup, runDeclaredSetup, updateGroup } from '../group-clone';
import type { DeclaredSetup, GroupCloneOptions, GroupCloneResult, ProjectCloneResult, SetupRun } from '../group-clone';
import { displayUrl, folderNameFor, isRelativePath, remoteUrlProblem } from '../remotes';
import { entryExists } from '../workspaces';
import { printSetupGuardMissing, printSetupHeading, printSetupSkip, setupStdoutMode } from './rule-output';

const USAGE = `${PACKAGE_NAME} clone [<url> [folder]] [--setup] [--dry-run] [--json]`;

export function cloneCommand(args: string[]): void {
  const parsed = parseCommandArgs(args, {
    command: 'clone',
    usage: USAGE,
    booleanFlags: ['--setup', '--dry-run', '--json'],
    minPositionals: 0,
    maxPositionals: 2,
  });
  if (parsed.help) {
    console.log(`usage: ${USAGE}

Gets every repository of a project group. <url> is the small Git repository that
holds the group's ${CONFIG_FILE}; its "remote <path> <url>" lines say where the projects
come from. Makes [folder] (default: the repository's name), keeps the shared
repository in ${SHARED_GROUP_DIR}/, copies its ${CONFIG_FILE} next to it and clones the projects.

Without <url>, inside such a group: gets the newest list and clones what is
missing. Projects that are there are never deleted, moved or reset. Stops when the
group's ${CONFIG_FILE} was edited by hand, and says how to share the edit.
Run it again after a failed or interrupted clone: it goes on where it stopped.

  --setup    then run each project's "setup" commands, and the group's own
             (they come from the cloned repositories; without it nothing runs)
  --dry-run  show what would be cloned; downloads only the list
  --json     print one JSON value; Git's and the commands' output goes to stderr`);
    return;
  }

  const dryRun = parsed.flags['dry-run'] === true;
  const json = parsed.flags.json === true;
  const say = json ? () => {} : (line: string) => console.log(line);
  const options = { dryRun, ...progress(say, dryRun) };
  const { groupSetup, ...result } = clone(parsed.positionals[0], parsed.positionals[1], options);

  const failed = result.projects.filter((project) => project.status === 'failed');
  const missing = result.projects.filter((project) => project.status === 'no-remote');
  const declared = declaredSetup({ ...result, groupSetup });
  const command = `${PACKAGE_NAME} clone --setup`;
  let runs: SetupRun[] | undefined;
  if (parsed.flags.setup === true && !dryRun) {
    runs = runDeclaredSetup(result.root, declared, failed.length + missing.length === 0, {
      setupStdout: json ? 'stderr' : setupStdoutMode(),
      onStart: (project) => say(project === undefined ? 'group setup' : `project ${displayPath(project)}`),
      ...(json ? {} : { onSetupCommand: printSetupHeading, onSetupSkip: printSetupSkip, onSetupGuardMissing: printSetupGuardMissing }),
    });
    for (const run of runs.filter((entry) => entry.status === 'skipped')) {
      say(`skip   group setup (${run.reason})`);
    }
  } else if (dryRun && parsed.flags.setup === true) {
    printDeclared(say, 'would run these setup commands, and those of the projects still to clone:', declared);
  } else if (!dryRun) {
    // Only for new projects: the others were listed when they were cloned.
    const fresh = result.projects.filter((project) => project.status === 'cloned' || project.status === 'finished').map((project) => project.path);
    const waiting = declared.filter((entry) => (entry.project === undefined ? result.config !== 'unchanged' : fresh.includes(entry.project)));
    if (waiting.length > 0) {
      printDeclared(say, 'setup commands that did not run:', waiting);
      say(`they come from the cloned repositories; to run them: ${cdPrefix(result.root)}${command}`);
    }
  }

  if (json) {
    console.log(JSON.stringify({ ...result, setup: declared.map((entry) => describeSetup(entry, runs)) }));
  } else if (failed.length === 0) {
    const count = (...statuses: ProjectCloneResult['status'][]) => result.projects.filter((project) => statuses.includes(project.status)).length;
    say(dryRun
      ? `dry run: ${count('would-clone', 'would-finish')} to clone, ${count('present')} already there`
      : `done   ${count('cloned', 'finished')} cloned, ${count('present')} already there${missing.length > 0 ? `, ${missing.length} without a remote` : ''}`);
    say(`path   ${result.root}`);
  }

  const problems: string[] = [];
  if (failed.length > 0) {
    problems.push(
      `${failed.length} of ${result.projects.length} projects could not be cloned:`,
      ...failed.map((project) => `  ${displayPath(project.path)}: ${project.reason}`),
      `fix the cause and run \`${cdPrefix(result.root)}${PACKAGE_NAME} clone\` to get the rest`,
    );
  }
  const broken = runs?.filter((run) => run.status === 'failed') ?? [];
  problems.push(...broken.map((run) => `${run.project === undefined ? 'group' : displayPath(run.project)}: ${run.reason}`));
  if (problems.length > 0) {
    throw new Error(problems.join('\n'));
  }
}

function clone(url: string | undefined, folder: string | undefined, options: GroupCloneOptions): GroupCloneResult {
  const cwd = process.cwd();
  if (url === undefined) {
    const root = findSharedGroup(cwd);
    if (root === undefined) {
      throw new Error(`there is no ${SHARED_GROUP_DIR} folder here or above, so this is not a cloned group\nto clone one: ${PACKAGE_NAME} clone <url> [folder]`);
    }
    return updateGroup(root, options);
  }
  const problem = remoteUrlProblem(url, false);
  if (problem !== undefined) {
    throw new Error(`cannot clone this address: ${problem}`);
  }
  // Like git clone: an existing local path wins, and is stored absolute.
  const address = isRelativePath(url) || (!url.includes('://') && entryExists(path.resolve(url))) ? path.resolve(url) : url;
  const name = folder ?? folderNameFor(address);
  if (name === undefined) {
    throw new Error(`cannot tell a folder name from this address; run: ${PACKAGE_NAME} clone <url> <folder>`);
  }
  return cloneGroup(address, path.resolve(name), options);
}

function progress(say: (line: string) => void, dryRun: boolean): Omit<GroupCloneOptions, 'dryRun'> {
  return {
    onClone: (name, url, finishing) => {
      if (!dryRun) {
        say(`${finishing ? 'finishing' : 'cloning'} ${displayPath(name)} from ${displayUrl(url)}`);
      }
    },
    onConfig: ({ root, config, unlisted, unpushed, projectCount }) => {
      const would = { written: 'would write', updated: 'would update', unchanged: 'current' }[config];
      const did = { written: 'wrote ', updated: 'updated', unchanged: 'current' }[config];
      say(`${dryRun ? would : did} ${relativeToCwd(path.join(root, CONFIG_FILE))} (${projectCount} project${projectCount === 1 ? '' : 's'})`);
      if (unpushed > 0) {
        say(`note: ${SHARED_GROUP_DIR} has ${unpushed} commit${unpushed === 1 ? '' : 's'} that ${unpushed === 1 ? 'is' : 'are'} not pushed yet`);
      }
      for (const project of unlisted) {
        say(`kept   ${displayPath(project)} (no longer on the list; its folder stays)`);
      }
    },
    onProject: ({ path: project, status, reason }) => {
      const label = {
        cloned: 'cloned', finished: 'cloned', present: 'exists', 'no-remote': 'skip', failed: 'failed', 'would-clone': 'would clone', 'would-finish': 'would finish',
      }[status];
      say(`${label.padEnd(6)} ${displayPath(project)}${reason === undefined ? '' : ` (${reason.split('\n')[0]})`}`);
    },
  };
}

function printDeclared(say: (line: string) => void, heading: string, declared: DeclaredSetup[]): void {
  say(heading);
  for (const { project, commands, error } of declared) {
    const name = project === undefined ? '(group)' : displayPath(project);
    if (error !== undefined) {
      say(`  ${name}: ${error.split('\n')[0]}`);
    }
    for (const { command, ifMissing } of commands) {
      say(`  ${name}: ${printable(command)}${ifMissing === undefined ? '' : ` (only if ${displayPath(ifMissing)} is missing)`}`);
    }
  }
}

function describeSetup(entry: DeclaredSetup, runs: SetupRun[] | undefined) {
  const run = runs?.find((candidate) => candidate.project === entry.project);
  return {
    ...(entry.project === undefined ? {} : { project: entry.project }),
    commands: entry.commands.map((command) => command.command),
    status: run?.status ?? 'not-run',
    ...(run?.reason ?? entry.error ? { reason: run?.reason ?? entry.error } : {}),
  };
}

// Quotes and backslashes are normal in a command; only what could disguise it is escaped.
function printable(command: string): string {
  return displayPath(command.replace(/["\\]/g, '')) === command.replace(/["\\]/g, '') ? command : displayPath(command);
}

function cdPrefix(root: string): string {
  const relative = relativeToCwd(root);
  if (relative === '.') {
    return '';
  }
  const quoted = /^[\w@%+=:,./\\-]+$/.test(relative) ? relative : process.platform === 'win32' ? `"${relative}"` : `'${relative.replace(/'/g, "'\\''")}'`;
  return `cd ${quoted} && `;
}
