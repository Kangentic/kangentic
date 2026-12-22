/**
 * A real `claude.cmd` on disk, for a test that drives a spawn's builder rather
 * than `buildTypedLaunch` itself: one whose text the shim reader gives up on (the
 * shape Sentry DESKTOP-3Y recurred with on 0.74.0), and one it reads past.
 *
 * The `.ps1` is not named after the shim: `resolveShimLaunch` would swap a
 * `claude.ps1` in for the `.cmd`, and there would be no shim left to test.
 */
import fs from 'node:fs';
import path from 'node:path';
import { batchShimGiveUpDetailOf } from '../../../src/main/agent/shared/npm-shim-target';
import type { AgentStartRefusedError } from '../../../src/main/pty/spawn/agent-start-refused';
import { buildTypedLaunch, launchRefusal } from '../../../src/main/pty/spawn/typed-launch';
import { typedLaunchInput } from '../../../src/main/pty/spawn/typed-launch-input';
import { quoteArg } from '../../../src/main/shared/paths';
import type { SpawnSessionInput } from '../../../src/shared/types';

export const SHIM_SHELL = 'pwsh.exe';

/** The shells whose `.cmd` head goes through cmd. cmd itself takes another path in `buildTypedLaunch`. */
export const SHIM_SHELLS = ['cmd.exe', SHIM_SHELL] as const;

/** About what Claude's own flags take. */
const FLAGS = `--settings ${'s'.repeat(1_513)}`;

const START_LINE = 'powershell -NoProfile -File "%~dp0start-claude.ps1" %*';

export function writeBatchShim(directory: string, kind: 'unreadable' | 'readable'): string {
  const shimPath = path.join(directory, 'claude.cmd');
  const setLines = kind === 'unreadable' ? ['if defined CI set "CLAUDE_SHIM_MODE=ci"'] : [];
  fs.writeFileSync(shimPath, ['@echo off', ...setLines, START_LINE, ''].join('\r\n'));
  fs.writeFileSync(path.join(directory, 'start-claude.ps1'), 'exit 0\r\n');
  return shimPath;
}

/** A built command as an adapter's is: the CLI's quoted path, its flags, then the prompt. */
export function shimCommandOf(options: { agentPath: string; prompt?: string; shell?: string }): string {
  const words = [quoteArg(options.agentPath, options.shell), FLAGS];
  if (options.prompt) words.push('--', quoteArg(options.prompt, options.shell, { multiline: true }));
  return words.join(' ');
}

/** An agent behind the command, so its line is not measured as a raw command's. */
const AGENT_PARSER = {} as NonNullable<SpawnSessionInput['agentParser']>;

/**
 * What `performSpawn` would refuse this command with, or null when it starts. The launch comes from
 * the builder `performSpawn` calls, which reads `process.platform`: the caller sets it to `win32`.
 */
export function shimRefusalOf(command: string, shell: string): AgentStartRefusedError | null {
  // Named, never written: under cmd a launch with no folder is a raw command's, which is typed whole.
  const statusOutputPath = path.join(path.sep, 'projects', 'demo', 'session-1', 'status.json');
  return launchRefusal({
    command,
    shell,
    platform: 'win32',
    typedLaunch: buildTypedLaunch(typedLaunchInput({ agentParser: AGENT_PARSER, statusOutputPath }, command, shell)),
    shimGiveUpDetailOf: (shimPath) => batchShimGiveUpDetailOf(shimPath),
  });
}

/** Passes the 5,691 character check on the prompt alone, and with the flags is past the 7,000 byte line budget. */
export const GAP_PROMPT = `Fix the login flow. ${'a'.repeat(5_600)}`;

/** Far under 5,691 characters and under 7,000 for the whole line, which is past 7,000 only in bytes. */
export const MULTI_BYTE_PROMPT = `Rätta inloggningen. ${'日本語'.repeat(1_000)}`;
