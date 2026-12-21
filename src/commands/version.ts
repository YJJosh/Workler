import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME, VERSION } from '../constants';
import { API_VERSION } from './api';

// Bare version, like `npm --version`, so scripts need not parse it.
export function versionCommand(args: string[] = []): void {
  const usage = `${PACKAGE_NAME} version [--json]`;
  const parsed = parseCommandArgs(args, { command: 'version', usage, booleanFlags: ['--json'], minPositionals: 0, maxPositionals: 0 });
  if (parsed.help) {
    console.log(`usage: ${usage}

Prints the installed version.

  --json  print {"version", "api"}; "api" is the version of "${PACKAGE_NAME} api"`);
    return;
  }
  console.log(parsed.flags.json ? JSON.stringify({ version: VERSION, api: API_VERSION }) : VERSION);
}
