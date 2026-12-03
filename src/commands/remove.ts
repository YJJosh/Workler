import path from 'node:path';
import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME } from '../constants';
import { removeWorkspace } from '../core/remove';
import { findWorklerRoot } from '../workspaces';

export function removeCommand(args: string[]): void {
  const usage = `${PACKAGE_NAME} remove <name> [--target <path>] [--force]`;
  const parsed = parseCommandArgs(args, {
    command: 'remove',
    usage,
    booleanFlags: ['--force'],
    valueFlags: ['--target'],
    minPositionals: 1,
    maxPositionals: 1,
  });
  if (parsed.help) {
    console.log(`usage: ${usage}

Deletes a workspace only after file checks and an offline commit-preservation
proof against its source repository. Checks all refs, HEAD and reflogs, not
just the current branch. Source local branches/tags and detached HEAD count;
remote-tracking refs and branch-sync mirrors do not. Unknown blocks removal.
Run workler status for commit IDs and exact-commit import advice. Importing
history does not back up dirty, untracked or ignored files. Groups preflight
all members before deletion. Nonempty nested workspaces remain protected.
--force is destructive: bypasses file/history checks and saves nothing.
A workspace made with "add --target" is removed the same way, by name;
--target <path> makes remove refuse unless the workspace is at <path>.
If its folder is already gone, remove only forgets it.`);
    return;
  }

  const root = findWorklerRoot(process.cwd());
  const target = parsed.flags.target as string | undefined;
  if (target === '') {
    throw new Error('--target needs a value');
  }
  const result = removeWorkspace(root, parsed.positionals[0], {
    force: parsed.flags.force === true,
    ...(target === undefined ? {} : { target: path.resolve(target) }),
  });
  console.log(result.missing ? `forgot ${result.name} (nothing is at ${result.path}: moved or deleted)` : `removed ${result.name}`);
}
