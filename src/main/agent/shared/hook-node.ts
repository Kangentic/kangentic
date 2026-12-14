import fs from 'node:fs';
import path from 'node:path';
import which from 'which';
import { execFileAsync } from '../../utility-process/off-main-exec';
import { childProcessEnv } from '../../shared/child-env';
import { appendPathFolder, gitForWindowsBinCandidates, pathKeyOf, windowsPathFolders } from './git-for-windows';

/**
 * Puts the `node` a login shell finds on main's PATH, so the hooks every
 * node-hook adapter installs (`node <bridge>`, `AgentAdapter.hooksRunNode`) find it.
 *
 * Claude Code on Windows runs each hook and its status line in Git Bash
 * (`bash.exe -c`), which reads no profile, so a bare `node` there resolves only
 * on the PATH the session inherited. A node that only the user's bash profile adds
 * is missing there, every hook fails with `/usr/bin/bash: line 1: node: command not
 * found`, and on Windows 10, where the hooks are the only start sign, Kangentic
 * never learns the agent started (Sentry DESKTOP-76, #1021). Measured with Claude
 * Code 2.1.340 under Windows PowerShell 5.1 by `scripts/probe-claude-hook-node.js`:
 * with node's folder only in the profile no hook ran, and with it appended to the
 * PATH PowerShell started with, SessionStart and the status line both ran.
 *
 * macOS and Linux already merge the login shell's PATH at boot (`restoreShellEnv`),
 * so there this only reports. On Windows it asks Git for Windows' own `bash.exe`
 * (never a bare `bash`, which can be WSL's) for its login PATH's node and APPENDS
 * that folder to `process.env.PATH`, so nothing the user already resolves moves.
 * Every local session's environment is built from main's at spawn (`buildSpawnEnv`),
 * so every later spawn carries it.
 *
 * `KANGENTIC_SHELL_ENV=off` skips the shell, as it skips `restoreShellEnv`.
 */

/**
 * Where a bare `node` comes from for a session's hooks, the `node_on_path` tag:
 * `yes` on main's PATH, `login_shell` added from Git Bash's login profile, `no`
 * found nowhere, `unknown` not answered yet (or for a session whose hooks run
 * somewhere else, which the reader decides).
 */
export type HookNodeState = 'yes' | 'login_shell' | 'no' | 'unknown';

/** VS Code's and `restoreShellEnv`'s budget: a profile that runs nvm or a version manager is slow on its first run. */
export const LOGIN_SHELL_TIMEOUT_MS = 10_000;

const START_MARKER = '___KANGENTIC_NODE_BEGIN___';
const END_MARKER = '___KANGENTIC_NODE_END___';

/**
 * Prints the Windows path of the `node` the login shell's PATH holds, between
 * markers, so profile output around it is ignored. `type -P` names a file only,
 * never an alias or a function, and `cygpath -w` turns `/c/...` into `C:\...`.
 */
const LOGIN_SHELL_COMMAND = [
  `printf '%s' '${START_MARKER}'`,
  'node_file=$(type -P node) && cygpath -w "$node_file"',
  `printf '%s' '${END_MARKER}'`,
].join('; ');

/** What the resolver reaches outside itself, replaced in tests. */
export interface HookNodeDependencies {
  platform: NodeJS.Platform;
  environment: NodeJS.ProcessEnv;
  findOnPath: (program: string) => Promise<string | null>;
  runFile: (file: string, args: readonly string[], timeoutMs: number) => Promise<string>;
  exists: (filePath: string) => boolean;
}

/** The real ones, read from this process. Exported so a test can replace one and run the rest. */
export function defaultHookNodeDependencies(): HookNodeDependencies {
  return {
    platform: process.platform,
    environment: process.env,
    findOnPath: (program) => which(program, { nothrow: true }),
    runFile: async (file, args, timeoutMs) => {
      const { stdout } = await execFileAsync(file, args, {
        timeout: timeoutMs,
        env: childProcessEnv({ TERM: 'dumb' }),
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      return stdout;
    },
    exists: fs.existsSync,
  };
}

/** The text between the markers, trimmed, or null when either is missing. */
export function nodePathFromLoginShellOutput(stdout: string): string | null {
  const start = stdout.indexOf(START_MARKER);
  if (start < 0) return null;
  const end = stdout.indexOf(END_MARKER, start + START_MARKER.length);
  if (end < 0) return null;
  const found = stdout.slice(start + START_MARKER.length, end).trim();
  return found === '' ? null : found;
}

/** Git for Windows' `bash.exe`, or null when it is not installed. */
function gitBashOf(dependencies: HookNodeDependencies): string | null {
  const folders = windowsPathFolders(dependencies.environment[pathKeyOf(dependencies.environment)] ?? '');
  return gitForWindowsBinCandidates(dependencies.environment, folders, dependencies.exists)
    .map((folder) => path.win32.join(folder, 'bash.exe'))
    .find((candidate) => dependencies.exists(candidate)) ?? null;
}

/** The folder of the node Git Bash's login shell finds, or null. */
async function loginShellNodeFolder(dependencies: HookNodeDependencies): Promise<string | null> {
  const bash = gitBashOf(dependencies);
  if (!bash) return null;
  const stdout = await dependencies.runFile(bash, ['-ilc', LOGIN_SHELL_COMMAND], LOGIN_SHELL_TIMEOUT_MS);
  const nodeFile = nodePathFromLoginShellOutput(stdout);
  if (!nodeFile || !path.win32.isAbsolute(nodeFile) || !dependencies.exists(nodeFile)) return null;
  return path.win32.dirname(nodeFile);
}

/** Appends `folder` to the environment's PATH under its own spelling, unless it is already there. */
function appendToPath(environment: NodeJS.ProcessEnv, folder: string): void {
  const pathKey = pathKeyOf(environment);
  const current = environment[pathKey] ?? '';
  const already = windowsPathFolders(current).some((existing) => existing.toLowerCase() === folder.toLowerCase());
  if (already) return;
  environment[pathKey] = appendPathFolder(current, folder);
}

/** Runs the lookup once. Never rejects: a failure is `no`. */
export async function resolveHookNodeWith(dependencies: HookNodeDependencies): Promise<HookNodeState> {
  try {
    if (await dependencies.findOnPath('node')) return 'yes';
    if (dependencies.platform !== 'win32' || dependencies.environment.KANGENTIC_SHELL_ENV === 'off') return 'no';
    const folder = await loginShellNodeFolder(dependencies);
    if (!folder) {
      console.log('[hook-node] no node on PATH or in Git Bash\'s login profile');
      return 'no';
    }
    appendToPath(dependencies.environment, folder);
    console.log('[hook-node] added the node Git Bash\'s login profile finds to PATH');
    return 'login_shell';
  } catch {
    // report-ok: a profile that errors, hangs past the budget or prints no marker is the user's
    // setup; the answer is `no`, which every launch report of a node-hook adapter carries.
    console.log('[hook-node] Git Bash\'s login shell did not answer');
    return 'no';
  }
}

let resolution: Promise<HookNodeState> | null = null;
let settled: HookNodeState = 'unknown';

/** Starts the lookup once per run and answers the same promise after. */
export function resolveHookNode(): Promise<HookNodeState> {
  if (!resolution) {
    resolution = resolveHookNodeWith(defaultHookNodeDependencies()).then((state) => {
      settled = state;
      return state;
    });
  }
  return resolution;
}

/** The lookup's answer, or `unknown` while it runs or before it starts. Synchronous, for a spawn's stamp. */
export function hookNodeStateNow(): HookNodeState {
  return settled;
}

/**
 * Waits for the lookup, at most `waitMs`. A spawn of a node-hook adapter waits here
 * before it builds its environment, so a session started while the lookup still runs
 * (a startup recovery) gets the folder too. Resolves either way.
 */
export function awaitHookNode(waitMs: number): Promise<HookNodeState> {
  if (settled !== 'unknown') return Promise.resolve(settled);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<HookNodeState>((resolve) => {
    timer = setTimeout(() => resolve(settled), waitMs);
    timer.unref?.();
  });
  return Promise.race([resolveHookNode(), timeout]).finally(() => clearTimeout(timer));
}

/** For tests: forget the answer so the next call looks again. */
export function resetHookNodeForTests(): void {
  resolution = null;
  settled = 'unknown';
}
