import path from 'node:path';
import { assertNoArgs } from '../cli-utils';
import { PACKAGE_NAME } from '../constants';

function invokedExecutableName(): string {
  const shimName = process.env.WORKLER_INVOKED_AS;
  if (shimName && /^[A-Za-z0-9._-]+$/.test(shimName)) {
    return shimName;
  }

  // Written into shell code unquoted, so only a plain command name is used.
  const scriptName = path.basename(process.argv[1] || '').replace(/\.(js|exe)$/i, '');
  return scriptName && scriptName !== 'cli' && /^[A-Za-z0-9._-]+$/.test(scriptName) ? scriptName : PACKAGE_NAME;
}

export function shellInitCommand(args: string[]): void {
  if (assertNoArgs(args, 'shell-init', `Prints a shell function for bash and zsh: eval "$(${PACKAGE_NAME} shell-init)" in your shell profile,
then "wcd <name>" changes into a workspace (it runs "${PACKAGE_NAME} path <name>" and cd).`)) return;
  const executableName = invokedExecutableName();
  console.log(`wcd() {
  if [ "$#" -eq 0 ]; then
    echo "usage: wcd <workspace>" >&2
    return 2
  fi
  local dest
  dest="$(${executableName} path -- "$1")" || return $?
  cd "$dest"
}`);
}
