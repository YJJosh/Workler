#!/usr/bin/env node
import { runCommand } from './commands';
import { PACKAGE_NAME } from './constants';
import { afterCommand } from './update-notice';

function fail(error: unknown): never {
  console.error(`${PACKAGE_NAME}: ${(error as Error).message}`);
  process.exit(1);
}

function main(): void {
  const args = process.argv.slice(2);
  const command = args.shift();

  let pending: Promise<void> | void;
  try {
    pending = runCommand(command, args);
  } catch (error) {
    fail(error);
  }
  if (pending) {
    pending.catch(fail);
  } else {
    afterCommand(command, args);
  }
}

main();
