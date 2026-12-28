import { addCommand } from './add';
import { apiCommand } from './api';
import { applyCommand } from './apply';
import { branchSyncCommand } from './branch-sync';
import { cloneCommand } from './clone';
import { fetchCommand } from './fetch';
import { helpCommand } from './help';
import { statusCommand } from './status';
import { syncCommand } from './sync';
import { initCommand } from './init';
import { listCommand } from './list';
import { pathCommand } from './path';
import { removeCommand } from './remove';
import { setupCommand } from './setup';
import { shellInitCommand } from './shell-init';
import { updateCommand } from './update';
import { versionCommand } from './version';
import { UPDATE_CHECK_COMMAND, runBackgroundCheck } from '../update-notice';
import { PACKAGE_NAME } from '../constants';

/** Returns a promise only for commands that do network work; everything else finishes synchronously. */
export function runCommand(command: string | undefined, args: string[]): Promise<void> | void {
  switch (command) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      // `help add` and `--help add` are `add --help`; `help help` and `help --help` are plain help.
      if (args.length === 0 || (args.length === 1 && ['help', '-h', '--help'].includes(args[0]))) {
        helpCommand();
      } else if (args.length === 1 && !args[0].startsWith('-') && args[0] !== UPDATE_CHECK_COMMAND) {
        return runCommand(args[0], ['--help']);
      } else {
        throw new Error(`usage: ${PACKAGE_NAME} help [command]`);
      }
      break;
    case '-v':
    case '--version':
    case 'version':
      versionCommand(args);
      break;
    case 'init':
      initCommand(args);
      break;
    case 'add':
      addCommand(args);
      break;
    case 'api':
      apiCommand(args);
      break;
    case 'apply':
      applyCommand(args);
      break;
    case 'clone':
      cloneCommand(args);
      break;
    case 'list':
    case 'ls':
      listCommand(args);
      break;
    case 'path':
      pathCommand(args);
      break;
    case 'remove':
    case 'rm':
      removeCommand(args);
      break;
    case 'setup':
      setupCommand(args);
      break;
    case 'shell-init':
      shellInitCommand(args);
      break;
    case 'status':
      statusCommand(args);
      break;
    case 'fetch':
      fetchCommand(args);
      break;
    case 'sync':
      syncCommand(args);
      break;
    case 'branch-sync':
      branchSyncCommand(args);
      break;
    case 'update':
      return updateCommand(args);
    case UPDATE_CHECK_COMMAND:
      return runBackgroundCheck();
    default:
      throw new Error(`unknown command: ${command}\nRun: ${PACKAGE_NAME} help`);
  }
}
