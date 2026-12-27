import path from 'node:path';
import { quoteConfigPath } from '../config';
import { CONFIG_FILE } from '../constants';
import { discoverProjects, initProject } from '../core/project';
import { WorklerError } from '../errors';
import { relativeToCwd } from '../fs-utils';
import { findGitTopLevel, isGitTopLevel } from '../git';
import { hasGroupConfig } from '../groups';
import { assertNoArgs } from '../cli-utils';

export function initCommand(args: string[]): void {
  if (assertNoArgs(args, 'init', `Prepares the project: writes a commented starter ${CONFIG_FILE} when there is none, creates
the workspaces folder and ignores it (.git/info/exclude, or .gitignore outside Git).
In a plain folder holding several repositories it writes "project" lines for them,
making the folder a project group, and a "remote" line for each one whose origin
other people can use, also when the file exists already. Safe to run again; optional before "add".`)) return;

  const cwd = process.cwd();
  // A plain folder that holds or declares repositories is a group, even
  // inside an unrelated outer repository.
  const gitRoot = findGitTopLevel(cwd);
  const groupFolder = Boolean(gitRoot) && !isGitTopLevel(cwd) && (declaresProjects(cwd) || discoverProjects(cwd).length > 0);
  const root = gitRoot && !groupFolder ? gitRoot : cwd;
  const result = initProject(root);

  if (result.configCreated) {
    console.log(`created ${relativeToCwd(result.configPath)}`);
  } else {
    console.log(`exists  ${relativeToCwd(result.configPath)}`);
    if (result.configError) {
      console.log(`warning: ${relativeToCwd(result.configPath)} does not parse and was left as is: ${result.configError}`);
    }
  }
  for (const project of result.projects) {
    console.log(`project ${quoteConfigPath(project)}`);
  }
  for (const remote of result.remotes.filter((entry) => result.addedRemotes.includes(entry.path))) {
    console.log(`remote  ${quoteConfigPath(remote.path)} ${remote.url}`);
  }
  for (const project of result.omittedRemotes) {
    console.log(`no remote line for ${quoteConfigPath(project.path)}: ${project.reason}`);
  }
  for (const project of result.unwritableProjects) {
    console.log(`skipped ${project}: cannot be written to ${CONFIG_FILE} (a path may not hold both " and ', a backslash, or a line break); rename it to declare it`);
  }
  for (const project of result.overlappingProjects) {
    console.log(`skipped ${project.path}: overlaps ${quoteConfigPath(project.overlaps)} (paths in ${CONFIG_FILE} are compared case-insensitively, and a project cannot contain another); rename one of them to declare both`);
  }
  const undeclared = result.discoveredProjects.filter((project) => !result.projects.includes(project));
  if (!result.configCreated && undeclared.length > 0) {
    // Quoted exactly as the file needs them, so the lines paste as they are.
    console.log(`hint: Git repositories below this folder are not declared in ${CONFIG_FILE}; add these lines to manage them as a group:`);
    for (const project of undeclared) {
      console.log(`  project ${quoteConfigPath(project)}`);
    }
  }

  console.log(`ready   ${relativeToCwd(result.workspacesPath)}`);

  if (result.gitRepo && result.excludePath) {
    console.log(`ignored ${path.basename(result.workspacesPath)}/ in ${relativeToCwd(result.excludePath)}`);
  } else if (result.projects.length > 0 && result.gitignorePath) {
    console.log(`ignored ${path.basename(result.workspacesPath)}/ in ${relativeToCwd(result.gitignorePath)}`);
  } else if (result.gitRepo || result.gitignorePath === undefined) {
    console.log(`warning: ${result.gitRepo ? '.git/info/exclude' : '.gitignore'} is a link to nothing, so ${path.basename(result.workspacesPath)}/ was not added to it; add it yourself`);
  } else {
    console.log('warning: current folder is not a git repo yet; wrote .gitignore instead of .git/info/exclude');
  }
}

// A .workler that does not parse declares nothing; `initProject` reports it.
function declaresProjects(dir: string): boolean {
  try {
    return hasGroupConfig(dir);
  } catch (error) {
    if (error instanceof WorklerError && error.code === 'CONFIG_INVALID') return false;
    throw error;
  }
}
