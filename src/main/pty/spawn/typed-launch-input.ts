import path from 'node:path';
import type { SpawnSessionInput } from '../../../shared/types';
import { batchShimEnvironmentOf, directLaunchOfBatchShim } from '../../agent/shared/npm-shim-target';
import { accountHomeEnvOf } from './account-home-env';
import { buildTypedLaunch, type TypedLaunchInput } from './typed-launch';

/** What of a spawn decides how its line is typed. */
type TypedLaunchSource = Pick<SpawnSessionInput, 'agentParser' | 'env' | 'statusOutputPath' | 'eventsOutputPath'>;

/**
 * What `buildTypedLaunch` needs for this spawn. The session's folder comes from
 * its output paths; a session with neither (a raw `SESSION_SPAWN`) has none.
 */
export function typedLaunchInput(input: TypedLaunchSource, command: string, shell: string): TypedLaunchInput {
  const outputPath = input.statusOutputPath || input.eventsOutputPath;
  // Built only for a `.cmd` head, and once however often the launch asks.
  let shimEnvironment: Record<string, string> | null = null;
  return {
    command,
    shell,
    platform: process.platform,
    sessionDirectory: outputPath ? path.dirname(outputPath) : null,
    batchShimLaunch: (shimPath) => directLaunchOfBatchShim(shimPath, { environment: (shimEnvironment ??= batchShimEnvironmentOf(input.env)) }),
    // An account's home variable, set again after the shell's startup files (Sentry DESKTOP-4R).
    reassertEnv: accountHomeEnvOf(input),
    // Only an agent's line moves off a `.cmd` head for an operator cmd would act on (DESKTOP-4Z).
    rawCommand: !input.agentParser,
  };
}

/** What a launch does at a `.cmd` shim it cannot read past: refused by the spawn, or run through it. */
export type UnreadShimStart = 'refused' | 'runs';

/**
 * What the spawn will do with a built command whose `.cmd` shim it had to get
 * past and could not read, or null when it is not at one: the line is short
 * enough, the shim can be read past, or there is no shim.
 *
 * Asked by whoever built the command with a prompt on it, while the prompt can
 * still be typed in instead. It builds the launch `performSpawn` will build, so
 * the two cannot measure the line differently. They did: a prompt was allowed on
 * the line by its own length in characters, and the launch then refused for the
 * whole line's length in bytes (Sentry DESKTOP-3Y on 0.74.0).
 */
export function unreadShimStartOf(input: TypedLaunchSource & {
  // Required, since without one the line would be measured as a raw command's.
  agentParser: NonNullable<SpawnSessionInput['agentParser']>;
  command: string;
  shell: string;
  /** The agent runs on an SSH host, which is always Linux and has no `.cmd`. */
  onHost: boolean;
}): UnreadShimStart | null {
  if (input.onHost) return null;
  const typedLaunch = buildTypedLaunch(typedLaunchInput(input, input.command, input.shell));
  if (typedLaunch.refusedShimPath !== null) return 'refused';
  return typedLaunch.throughUnreadShim ? 'runs' : null;
}
