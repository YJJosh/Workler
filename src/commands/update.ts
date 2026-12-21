import fs from 'node:fs';
import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME, VERSION } from '../constants';
import { installKind, isNewer, latestVersion, updateCommandFor } from '../release';
import { installRelease } from '../self-update';
import { recordLatest } from '../update-notice';

const USAGE = `${PACKAGE_NAME} update [--check [--json] | --force]`;
const LOOKUP_TIMEOUT_MS = 15_000;

/** Returns a promise once it starts working; help returns nothing. */
export function updateCommand(args: string[]): Promise<void> | undefined {
  const parsed = parseCommandArgs(args, { command: 'update', usage: USAGE, booleanFlags: ['--check', '--json', '--force'], minPositionals: 0, maxPositionals: 0 });
  if (parsed.help) {
    console.log(`usage: ${USAGE}

Updates the standalone ${PACKAGE_NAME} binary to the latest release: downloads it from
GitHub, checks its sha256 against the release's SHA256SUMS, test-runs it, then
replaces this binary. For an npm install it prints the npm command instead.

  --check  only report whether a newer version exists
  --json   with --check: print one JSON value instead of text
  --force  reinstall even when this version is the latest`);
    return undefined;
  }
  if ((parsed.flags.check && parsed.flags.force) || (parsed.flags.json && !parsed.flags.check)) {
    throw new Error(`usage: ${USAGE}`);
  }
  return runUpdate(Boolean(parsed.flags.check), Boolean(parsed.flags.force), Boolean(parsed.flags.json));
}

async function runUpdate(checkOnly: boolean, force: boolean, json: boolean): Promise<void> {
  const kind = installKind();
  let latest: string;
  try {
    latest = await latestVersion(kind, LOOKUP_TIMEOUT_MS);
  } catch (error) {
    throw new Error(`could not look up the latest version: ${(error as Error).message}`);
  }
  recordLatest(kind, latest);
  const newer = isNewer(latest);

  if (checkOnly && json) {
    console.log(JSON.stringify({ current: VERSION, latest, updateAvailable: newer, install: kind === 'standalone' ? 'binary' : kind }));
    return;
  }
  if (checkOnly) {
    console.log(newer ? `${PACKAGE_NAME} ${latest} is available (you have ${VERSION}); run: ${updateCommandFor(kind)}` : `${PACKAGE_NAME} ${VERSION} is up to date`);
    return;
  }
  if (!newer && !force) {
    console.log(`${PACKAGE_NAME} ${VERSION} is up to date`);
    return;
  }
  if (kind !== 'standalone') {
    // An npm or source install belongs to its package manager or Git; replacing files here could corrupt it.
    const how = kind === 'source' ? 'runs from a source checkout' : kind === 'project' ? 'is a project dependency' : kind === 'npx' ? 'runs through npx' : `was installed with ${kind}`;
    const state = newer ? `${latest} is available, but this copy` : `this copy`;
    console.error(`${PACKAGE_NAME}: ${state} ${how}; update with: ${updateCommandFor(kind)}`);
    process.exitCode = 1;
    return;
  }
  const target = fs.realpathSync(process.execPath);
  await installRelease(latest, target);
  console.log(latest === VERSION ? `reinstalled ${PACKAGE_NAME} ${latest} at ${target}` : `installed ${PACKAGE_NAME} ${latest} at ${target} (was ${VERSION})`);
}
