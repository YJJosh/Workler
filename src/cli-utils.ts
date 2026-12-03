import { PACKAGE_NAME } from './constants';

export function requireValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith('-')) {
    throw new Error(`${option} needs a value`);
  }
  return value;
}

/** Returns true when help was printed, so the caller stops before any discovery. `details` follows the usage line. */
export function assertNoArgs(args: string[], command: string, details?: string): boolean {
  const usage = `${PACKAGE_NAME} ${command}`;
  if (parseCommandArgs(args, { command, usage, minPositionals: 0, maxPositionals: 0 }).help) {
    console.log(`usage: ${usage}${details === undefined ? '' : `\n\n${details}`}`);
    return true;
  }
  return false;
}

export interface CommandArgsSpec {
  command: string;
  usage: string;
  booleanFlags?: string[];
  valueFlags?: string[];
  minPositionals: number;
  maxPositionals: number;
}

export interface ParsedCommandArgs {
  flags: Record<string, string | boolean>;
  positionals: string[];
  help: boolean;
}

/** Never prints or exits: -h/--help anywhere returns `help: true` before the arity check; other failures throw. */
export function parseCommandArgs(args: string[], spec: CommandArgsSpec): ParsedCommandArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  const booleanFlags = spec.booleanFlags ?? [];
  const valueFlags = spec.valueFlags ?? [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    // Everything after `--` is a name, so a workspace whose name starts with "-" can still be addressed.
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }

    if (arg === '-h' || arg === '--help') {
      return { flags, positionals, help: true };
    }

    if (booleanFlags.includes(arg)) {
      flags[arg.slice(2)] = true;
      continue;
    }

    const valueFlag = valueFlags.find((flag) => arg === flag || arg.startsWith(`${flag}=`));
    if (valueFlag) {
      const value = arg === valueFlag ? requireValue(args, ++i, valueFlag) : arg.slice(valueFlag.length + 1);
      if (value === '') {
        throw new Error(`${valueFlag} needs a value`);
      }
      flags[valueFlag.slice(2)] = value;
      continue;
    }

    if (arg.startsWith('-')) {
      throw new Error(`unknown ${spec.command} option: ${arg}`);
    }

    positionals.push(arg);
  }

  if (positionals.length < spec.minPositionals || positionals.length > spec.maxPositionals) {
    throw new Error(`usage: ${spec.usage}`);
  }

  return { flags, positionals, help: false };
}
