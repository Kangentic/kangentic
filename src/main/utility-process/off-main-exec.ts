/**
 * `execAsync` and `execFileAsync`: drop-ins for `promisify(exec)` and
 * `promisify(execFile)` that run the child in the pty host when one is
 * registered, so the spawn's CreateProcess (synchronous on the calling thread
 * on Windows, 15 to 30 ms each) does not block main.
 *
 * Measured at startup, agent detection alone ran 30 such spawns on main, 17
 * of them 16 ms or longer, while the board was already on screen. The
 * resolved value and the rejection match `promisify`: `{ stdout, stderr }` as
 * strings, and an Error carrying `code`, `killed`, `signal`, `stdout`,
 * `stderr` and `cmd`.
 *
 * With no executor registered (unit tests, the retrieval worker, the pty host
 * itself, startup before the host exists) the child runs here instead, exactly
 * as before.
 */

import { exec, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HostExecFailure, HostExecOptions, HostExecRequest, HostExecResult } from '../pty/host/protocol';
import { PtyHostExitedError, PtyHostTimeoutError } from '../pty/host/pty-host-request-errors';
import { describeSpawnCaller } from '../diagnostics/spawn-caller';
import { withoutOwnProcessVariables } from '../shared/child-env';

export interface OffMainExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  windowsHide?: boolean;
  encoding?: 'utf8' | 'utf-8';
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
}

/** Runs a request in the pty host. Rejects only when the host cannot be
 *  reached; a child that fails resolves with `ok: false`. */
export type OffMainExecutor = (request: HostExecRequest, timeoutMs: number) => Promise<HostExecResult>;

let executor: OffMainExecutor | null = null;

/** Route `execAsync` and `execFileAsync` through `next`, or back to local
 *  spawns with null. Set once the pty host transport exists. */
export function setOffMainExecutor(next: OffMainExecutor | null): void {
  executor = next;
}

// Promisified per call, not at load: a module that only ever runs execFile
// should not need exec to exist (unit tests mock one or the other). The
// caller's options pass through as the `promisify` call it replaced had them,
// except the env, which always comes without Crashpad's pipe name
// (child-env.ts); utf8 is already the default encoding.
function localExec(command: string, options: OffMainExecOptions): Promise<ExecOutput> {
  return promisify(exec)(command, toLocalOptions(options)) as Promise<ExecOutput>;
}

function localExecFile(file: string, args: string[], options: OffMainExecOptions): Promise<ExecOutput> {
  return promisify(execFile)(file, args, toLocalOptions(options)) as Promise<ExecOutput>;
}

function toLocalOptions(options: OffMainExecOptions): OffMainExecOptions {
  return { ...options, env: childEnvironment(options) };
}

/** The caller's env, or main's current one, without Crashpad's pipe name and
 *  with unset entries dropped, so the host can receive it as plain data. */
function childEnvironment(options: OffMainExecOptions): Record<string, string> {
  return withoutOwnProcessVariables(options.env ?? process.env);
}

/** Longest a request may wait on the host when the child has no timeout of
 *  its own (a large git read), before main gives up on it. */
const UNBOUNDED_EXEC_BUDGET_MS = 10 * 60_000;
/** Slack over the child's own timeout for the round trip. */
const EXEC_BUDGET_MARGIN_MS = 5_000;

function toHostOptions(options: OffMainExecOptions): HostExecOptions {
  // The host forked with main's environment at startup; PATH and the rest
  // can change after that, so every request carries main's current one.
  return {
    cwd: options.cwd,
    env: childEnvironment(options),
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: options.windowsHide,
  };
}

function toError(failure: HostExecFailure): Error {
  const error = new Error(failure.message) as Error & {
    code?: number | string;
    killed?: boolean;
    signal?: string | null;
    stdout?: string;
    stderr?: string;
    cmd?: string;
  };
  error.code = failure.exitCode ?? failure.code;
  error.killed = failure.killed;
  error.signal = failure.signal;
  error.stdout = failure.stdout;
  error.stderr = failure.stderr;
  if (failure.cmd !== undefined) error.cmd = failure.cmd;
  return error;
}

/**
 * How a rejected run ended, as one fixed word. The words are
 * `ToolFailureCause`'s (`pty/process-tag/process-scan.ts`), which the host's own tools
 * report by, plus `host_unavailable` for a pty host that gave no answer and
 * `other` for anything that is not a run's rejection.
 */
export type ExecFailureKind = 'timeout' | 'signal' | 'exit_code' | 'spawn_error' | 'host_unavailable' | 'other';

/** How a rejected run ended, with its exit code when it has one. */
export interface ExecRunFailure {
  kind: ExecFailureKind;
  /** The child's exit code. Only for `exit_code`. */
  exitCode: number | null;
}

/**
 * Read what `execAsync` or `execFileAsync` rejected with. A report cannot send
 * the rejection's text (it holds the command line and whatever the child
 * printed), so this is what tells a timeout from an exit or a program that
 * would not start. Sentry DESKTOP-4E had none of it.
 *
 * The order matters. A run past its timeout has a signal too, and only the
 * timer sets `killed`. Node also kills a child whose output passes `maxBuffer`
 * and sets `killed` there, so that code is read first.
 */
export function execRunFailureOf(error: unknown): ExecRunFailure {
  if (error instanceof PtyHostTimeoutError || error instanceof PtyHostExitedError) return { kind: 'host_unavailable', exitCode: null };
  if (!(error instanceof Error)) return { kind: 'other', exitCode: null };
  const failure = error as Error & { code?: unknown; killed?: unknown; signal?: unknown };
  if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { kind: 'other', exitCode: null };
  if (failure.killed === true) return { kind: 'timeout', exitCode: null };
  if (typeof failure.signal === 'string') return { kind: 'signal', exitCode: null };
  if (typeof failure.code === 'number') return { kind: 'exit_code', exitCode: failure.code };
  if (typeof failure.code === 'string') return { kind: 'spawn_error', exitCode: null };
  return { kind: 'other', exitCode: null };
}

/**
 * Run the request in the host. A request the host cannot answer (it hung
 * past the budget, or died with the request in hand) rejects like a failed
 * child rather than running again here: the child may already have run, and
 * some callers write (`git worktree remove --force`, `branch -D`, an `az`
 * update). Every caller already handles a failed run. A host that is merely
 * restarting holds the request and answers it once it is back.
 */
async function runRemote(run: OffMainExecutor, request: HostExecRequest): Promise<ExecOutput> {
  const budgetMs = request.options.timeout && request.options.timeout > 0
    ? request.options.timeout + EXEC_BUDGET_MARGIN_MS
    : UNBOUNDED_EXEC_BUDGET_MS;
  const result = await run(request, budgetMs);
  if (result.ok) return { stdout: result.stdout, stderr: result.stderr };
  throw toError(result.error);
}

export function execAsync(command: string, options: OffMainExecOptions = {}): Promise<ExecOutput> {
  const run = executor;
  if (!run) return localExec(command, options);
  const caller = __KANGENTIC_DEV__ ? describeSpawnCaller() : undefined;
  return runRemote(run, { kind: 'exec', command, options: toHostOptions(options), ...(caller ? { caller } : {}) });
}

export function execFileAsync(file: string, args: readonly string[] = [], options: OffMainExecOptions = {}): Promise<ExecOutput> {
  const run = executor;
  if (!run) return localExecFile(file, [...args], options);
  const caller = __KANGENTIC_DEV__ ? describeSpawnCaller() : undefined;
  return runRemote(run, { kind: 'execFile', file, args: [...args], options: toHostOptions(options), ...(caller ? { caller } : {}) });
}
