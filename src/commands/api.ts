import fs from 'node:fs';
import { parseCommandArgs } from '../cli-utils';
import { PACKAGE_NAME } from '../constants';
import { createWorkspace } from '../core/create';
import type { CreateWorkspaceOptions } from '../core/create';
import { listWorkspaceInfos } from '../core/list';
import { inspectProject } from '../core/project';
import { removeWorkspace } from '../core/remove';
import { WorklerError } from '../errors';
import { identifyWorkspace } from '../workspaces';

/** Raised when a method or the reply envelope changes in a way callers must know about. */
export const API_VERSION = 1;

// Named here one by one: a new library export is not callable from outside until someone adds it.
const METHODS: Record<string, (...args: never[]) => unknown> = {
  // Setup commands share stdout by default, which carries the reply here.
  createWorkspace: (root: string, options: CreateWorkspaceOptions) => createWorkspace(root, { ...options, setupStdio: 'pipe', setupStdout: undefined }),
  identifyWorkspace,
  inspectProject,
  listWorkspaces: listWorkspaceInfos,
  removeWorkspace,
};

const USAGE = `${PACKAGE_NAME} api`;

/** One library call for another program: the request is JSON on stdin, the reply one JSON line on stdout. */
export function apiCommand(args: string[]): void {
  if (parseCommandArgs(args, { command: 'api', usage: USAGE, minPositionals: 0, maxPositionals: 0 }).help) {
    console.log(`usage: ${USAGE}

Runs one library operation for another program. Reads a JSON request on stdin:
  {"method": "listWorkspaces", "args": ["/path/to/project"]}
and prints one JSON reply:
  {"ok": true, "value": ...}
  {"ok": false, "code": "WORKSPACE_DIRTY", "message": "...", "details": {...}}
Exits 0 when the operation succeeded and 1 when it failed. "code" and
"details" are null for a failure that is not one of Workler's own.

Methods: ${Object.keys(METHODS).join(', ')}
Their arguments and results are those of the library API. "${PACKAGE_NAME} version --json"
prints the API version a caller can check first.`);
    return;
  }

  let reply: { ok: true; value: unknown } | { ok: false; code: string | null; message: string; details: unknown };
  try {
    const { method, args: methodArgs } = parseRequest(fs.readFileSync(0, 'utf8'));
    reply = { ok: true, value: METHODS[method](...(methodArgs as never[])) ?? null };
  } catch (error) {
    reply = {
      ok: false,
      code: error instanceof WorklerError ? error.code : null,
      message: error instanceof Error ? error.message : String(error),
      details: (error instanceof WorklerError && error.details) || null,
    };
  }
  console.log(JSON.stringify(reply));
  if (!reply.ok) process.exitCode = 1;
}

function parseRequest(text: string): { method: string; args: unknown[] } {
  let request: unknown;
  try {
    request = JSON.parse(text);
  } catch {
    throw new WorklerError('INVALID_OPTIONS', 'the request on stdin is not JSON');
  }
  const { method, args } = (request ?? {}) as { method?: unknown; args?: unknown };
  if (typeof method !== 'string' || !Object.hasOwn(METHODS, method)) {
    throw new WorklerError('INVALID_OPTIONS', `unknown method: ${String(method)}`);
  }
  if (!Array.isArray(args)) {
    throw new WorklerError('INVALID_OPTIONS', '"args" must be an array');
  }
  return { method, args };
}
