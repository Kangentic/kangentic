/**
 * `spawnOffMainCli`: a child process with streamed stdio, started in the pty
 * host when one is registered. An agent CLI's headless run (an Ask answer, a
 * task summary, an auto-name, a warm answer session) was the first, and git, a
 * script and `ssh` run the same way. On Windows libuv runs CreateProcess
 * synchronously on the calling thread, and these runs come in bursts: the
 * summary backfill spawned the CLI 39 times in 100 s, 13 to 67 ms each on main.
 *
 * The run is a command, not a request, so the handle comes back at once, as
 * `child_process.spawn`'s does, and a spawn that fails in the host reaches it
 * as an `error` event. Once posted it never falls back to a local spawn: a
 * second run would be a second paid answer. With no spawner registered (unit
 * tests, startup before the host exists) the caller spawns locally.
 * `spawnOffMain` (`off-main-spawn.ts`) is that pair in one call.
 */

import type { EventEmitter } from 'node:events';
import { describeSpawnCaller } from '../diagnostics/spawn-caller';
import type { CliStopMode } from '../pty/host/protocol';
import { withoutOwnProcessVariables } from '../shared/child-env';

export type { CliStopMode };

/** A run's stdout or stderr: `data` events carrying Buffers. */
export interface CliOutput extends EventEmitter {
  /** Drain without a `data` listener (a run whose output nobody reads). */
  resume(): unknown;
}

/** The stdin half the CLI runs use: write the prompt, then end it. */
export interface CliStdin extends EventEmitter {
  write(chunk: string): boolean;
  end(chunk?: string): void;
}

/**
 * The part of `ChildProcessWithoutNullStreams` the CLI runs use. A local
 * child process satisfies it as it is; `RemoteCliProcess` (`pty-host-client.ts`)
 * is the host's.
 *
 * Events, as `child_process` emits them: `spawn`, `error`, `exit` (code,
 * signal), then `close` (code, signal) once stdio has ended, after the last
 * `data` on `stdout` and `stderr` (Buffers).
 */
export interface CliChildProcess extends EventEmitter {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly stdout: CliOutput;
  readonly stderr: CliOutput;
  readonly stdin: CliStdin;
  kill(signal?: NodeJS.Signals | number): boolean;
  /** A process running elsewhere stops itself there (`stopCli`): its whole
   *  tree with the grace when no mode is given (`CliStopMode`). */
  stopTree?(mode?: CliStopMode): void;
}

export interface OffMainCliOptions {
  cwd: string;
  /** Run through the platform shell: a Windows `.cmd` or `.bat` shim. */
  shell: boolean;
  /** The whole environment the child gets. */
  env: Record<string, string>;
  /** Lead a process group of its own (POSIX), so a stop reaches its children. */
  detached: boolean;
  /** `ignore` gives the run no pipes at all. Piped when omitted. */
  stdio?: 'pipe' | 'ignore';
  /** Windows: false shows the run's console window. Hidden when omitted. */
  windowsHide?: boolean;
  /** The app never stops this run by itself: not at quit, and not when its
   *  host is lost (`PtyHostCliSpawnParams.outlivesApp`). */
  outlivesApp?: boolean;
  /** A file opened as the run's stdin in place of a pipe. */
  stdinFile?: string;
  /** The command is a user's own (a script, a shortcut command), which the
   *  host never refuses to start (`PtyHostCliSpawnParams.userCommand`). */
  userCommand?: boolean;
  /** Windows: pass `args` as written (`PtyHostCliSpawnParams.windowsVerbatimArguments`). */
  windowsVerbatimArguments?: boolean;
  /** Dev builds: who asked for the run, set by `spawnOffMainCli` for the
   *  host's spawn span (`spawn-caller.ts`). */
  caller?: string;
}

export type OffMainCliSpawner = (command: string, args: string[], options: OffMainCliOptions) => CliChildProcess;

let spawner: OffMainCliSpawner | null = null;

export function setOffMainCliSpawner(next: OffMainCliSpawner | null): void {
  spawner = next;
}

/**
 * The run in the pty host, or null when no host is registered (spawn locally).
 * The env it ships never carries Crashpad's pipe name, whatever the caller
 * built (child-env.ts): the run is an agent CLI or git, and either can start
 * anything.
 */
export function spawnOffMainCli(command: string, args: string[], options: OffMainCliOptions): CliChildProcess | null {
  if (!spawner) return null;
  const caller = __KANGENTIC_DEV__ ? describeSpawnCaller() : undefined;
  return spawner(command, args, { ...options, env: withoutOwnProcessVariables(options.env), ...(caller ? { caller } : {}) });
}

/**
 * Stop a run `spawnOffMainCli` returned, where it runs (`CliStopMode`, the
 * tree with the grace when no mode is given). A handle with no `stopTree` is
 * killed instead.
 */
export function stopHostedCli(child: CliChildProcess, mode?: CliStopMode): void {
  if (child.stopTree) child.stopTree(mode);
  else child.kill();
}
