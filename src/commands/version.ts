import { assertNoArgs } from '../cli-utils';
import { VERSION } from '../constants';

// Bare version, like `npm --version`, so scripts need not parse it.
export function versionCommand(args: string[] = []): void {
  if (assertNoArgs(args, 'version', 'Prints the installed version.')) return;
  console.log(VERSION);
}
