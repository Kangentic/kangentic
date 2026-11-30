/**
 * How the Script import source runs the saved command: the same shell a
 * terminal uses, off main, with stdout collected as JSON. A remote project
 * runs on its host instead, through the helper's `runCommand` (not the
 * run-script wrapper, which discards output).
 */

import { resolveShellLaunch } from '../../../pty/spawn/shell-launch';
import { ShellResolver } from '../../../pty/spawn/shell-resolver';
import { agentPathsForProjectPath } from '../../../remote/host-paths';
import { hostAccessFor } from '../../../remote/host-transfer';
import { childProcessEnv } from '../../../shared/child-env';
import { spawnOffMain } from '../../../utility-process/off-main-spawn';

/** How long the import waits for the script before it is stopped. */
export const SCRIPT_IMPORT_TIMEOUT_MS = 15_000;

/**
 * A reply frame is 256 KiB. Past that the host refuses the run, and a local
 * run is stopped the same way rather than truncated as success.
 */
export const SCRIPT_IMPORT_MAX_STDOUT_BYTES = 256 * 1024;

/** How much of the end of stderr a run keeps, for the error a failed script shows. */
export const SCRIPT_IMPORT_STDERR_TAIL_BYTES = 4 * 1024;

/** How many of stderr's last lines a failed script's error quotes. */
const STDERR_LINES_SHOWN = 3;

/**
 * The last non-blank lines a script wrote to stderr, joined for an error
 * line, or empty when it wrote none. ANSI color codes are taken out, since
 * the Import dialog shows plain text.
 */
export function stderrTailLines(stderr: string | undefined): string {
  if (!stderr) return '';
  const plain = stderr.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const lines = plain.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  return lines.slice(-STDERR_LINES_SHOWN).join(' ');
}

/** What a run says when the script printed more than an import can read. */
export const SCRIPT_OUTPUT_TOO_LARGE_MESSAGE = 'The script printed more than an import can read.';

export interface ImportScriptRunResult {
  code: number | null;
  stdout: string;
  timedOut: boolean;
  error?: string;
  /**
   * True when the shell itself could not be started here (a missing or
   * unrunnable shell), which is not an outcome of the script.
   */
  startFailed?: boolean;
  /** The end of what the script wrote to stderr (`SCRIPT_IMPORT_STDERR_TAIL_BYTES`). */
  stderr?: string;
}

export interface ImportScriptRunner {
  getShell(): Promise<string>;
  isRemote(projectPath: string): boolean;
  runLocal(options: {
    exe: string;
    args: string[];
    /** cmd takes the script as written (`ScriptInvocation.windowsVerbatimArguments`). */
    windowsVerbatimArguments?: boolean;
    cwd: string;
    timeoutMs: number;
  }): Promise<ImportScriptRunResult>;
  runOnHost(options: {
    projectPath: string;
    script: string;
    timeoutMs: number;
  }): Promise<ImportScriptRunResult>;
}

let shellLookup: (() => Promise<string>) | null = null;
const defaultShellResolver = new ShellResolver();

/**
 * The shell `sessionManager.getShell` would return. Set once at startup so
 * this adapter does not hold the session manager.
 */
export function setImportScriptShellLookup(lookup: (() => Promise<string>) | null): void {
  shellLookup = lookup;
}

export async function resolveImportScriptShell(): Promise<string> {
  if (shellLookup) return shellLookup();
  return defaultShellResolver.getDefaultShell();
}

export function isRemoteImportScriptProject(projectPath: string): boolean {
  return agentPathsForProjectPath(projectPath).hostId !== null;
}

export async function runImportScriptLocal(options: {
  exe: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  cwd: string;
  timeoutMs: number;
}): Promise<ImportScriptRunResult> {
  const { exe, args, windowsVerbatimArguments, cwd, timeoutMs } = options;
  return new Promise((resolve) => {
    const launch = resolveShellLaunch({ file: exe, args });
    const run = spawnOffMain(launch.file, launch.args, {
      cwd,
      env: childProcessEnv(),
      stdio: 'pipe',
      detached: process.platform !== 'win32',
      userCommand: true,
      ...(windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    });
    const child = run.child;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrTail = '';
    let settled = false;

    const finish = (result: ImportScriptRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const stopTree = (): void => {
      try {
        run.stop('treeNow');
      } catch {
        // report-ok: already gone between the deadline and the kill, which is what the stop wanted.
      }
    };

    const timer = setTimeout(() => {
      stopTree();
      finish({ code: null, stdout: Buffer.concat(stdoutChunks).toString('utf8'), timedOut: true });
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer | string) => {
      // Once the run has its result, what the script still flushes is dropped,
      // so an overflow stops the tree once rather than once per chunk.
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buffer.length;
      if (stdoutBytes > SCRIPT_IMPORT_MAX_STDOUT_BYTES) {
        stopTree();
        finish({
          code: null,
          stdout: '',
          timedOut: false,
          error: SCRIPT_OUTPUT_TOO_LARGE_MESSAGE,
        });
        return;
      }
      stdoutChunks.push(buffer);
    });
    // Drained so a chatty script cannot fill the pipe and block, keeping only
    // the end, which is where a failing script says why.
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderrTail = (stderrTail + (Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)).slice(-SCRIPT_IMPORT_STDERR_TAIL_BYTES);
    });
    child.stdin.end();

    child.on('error', (spawnError: Error) => {
      finish({
        code: null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        timedOut: false,
        error: spawnError.message,
        startFailed: true,
      });
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish({
        code: code ?? (signal ? 1 : 0),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        timedOut: false,
        stderr: stderrTail,
      });
    });
  });
}

export async function runImportScriptOnHost(options: {
  projectPath: string;
  script: string;
  timeoutMs: number;
}): Promise<ImportScriptRunResult> {
  const paths = agentPathsForProjectPath(options.projectPath);
  const hostId = paths.hostId;
  if (!hostId) {
    return { code: null, stdout: '', timedOut: false, error: 'This project has no host.' };
  }
  const access = hostAccessFor(hostId);
  if (!access) {
    return {
      code: null,
      stdout: '',
      timedOut: false,
      error: 'This project\'s host is not available, so the script did not run.',
    };
  }
  try {
    const result = await access.runCommand({
      file: 'sh',
      args: ['-c', options.script],
      cwd: paths.toAgent(options.projectPath),
      timeoutMs: options.timeoutMs,
    });
    // The helper's own cap ("The program printed more than 8 MB") or a reply
    // over the frame's byte limit: both mean the output was too large.
    if (result.error && /printed more than|byte limit/i.test(result.error)) {
      return { code: null, stdout: '', timedOut: false, error: SCRIPT_OUTPUT_TOO_LARGE_MESSAGE };
    }
    return {
      code: result.code,
      stdout: result.stdout,
      timedOut: result.timedOut,
      error: result.error,
      stderr: result.stderr?.slice(-SCRIPT_IMPORT_STDERR_TAIL_BYTES),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The frame codec's refusal of a reply too large for one frame.
    if (/over the \d+ byte limit/i.test(message)) {
      return { code: null, stdout: '', timedOut: false, error: SCRIPT_OUTPUT_TOO_LARGE_MESSAGE };
    }
    throw error;
  }
}

export const liveImportScriptRunner: ImportScriptRunner = {
  getShell: resolveImportScriptShell,
  isRemote: isRemoteImportScriptProject,
  runLocal: runImportScriptLocal,
  runOnHost: runImportScriptOnHost,
};
