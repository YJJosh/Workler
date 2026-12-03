import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME } from '../constants';
import { resolveWorkspacePath } from '../core/list';
import { findWorklerRoot } from '../workspaces';

export function pathCommand(args: string[]): void {
  const usage = `${PACKAGE_NAME} path <name>[/<project>]`;
  const parsed = parseCommandArgs(args, { command: 'path', usage, minPositionals: 1, maxPositionals: 1 });
  if (parsed.help) {
    console.log(`usage: ${usage}

Prints the absolute path of a workspace ("main" is the project itself).
Under a project group, <name>/<project path> prints one member of the
workspace, for example "feat/projects/api" or "main/projects/api".`);
    return;
  }
  const root = findWorklerRoot(process.cwd());
  console.log(resolveWorkspacePath(root, parsed.positionals[0]));
}
