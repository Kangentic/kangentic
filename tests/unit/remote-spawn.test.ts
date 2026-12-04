/**
 * `planRemoteSpawn` with the real quoting and clear helpers (the flow test mocks them). What it
 * protects: a command typed into a host's shell is quoted for THAT shell on Linux, whatever this
 * computer runs, so a Windows client's PowerShell or cmd rules never shape a line a host reads.
 */
import { describe, expect, it } from 'vitest';
import { planRemoteSpawn, consoleCloseIsGracefulOnHost } from '../../src/main/pty/spawn/remote-spawn';
import { TYPED_LINE_BYTE_BUDGET } from '../../src/main/pty/spawn/typed-launch';
import type { AgentParser, SpawnRemote } from '../../src/shared/types';

const remote = (shellName: string): SpawnRemote => ({ hostId: 'host-a', cwd: '/home/dev/api', shellName });
const plan = (shellName: string) => planRemoteSpawn({ taskId: 'task-9', env: undefined, agentParser: undefined }, remote(shellName));
const hostSessionDirectory = '/home/dev/api/.kangentic/sessions/task-9';

describe('the line typed into a host\'s shell', () => {
  it('clears the screen first and leaves a plain command alone in bash, zsh and sh', () => {
    for (const shellName of ['bash', 'zsh', 'sh']) {
      expect(plan(shellName).typedLaunch("claude --model 'opus'", hostSessionDirectory)).toMatchObject({
        typedLine: "clear; claude --model 'opus'",
        launcher: null,
      });
    }
  });

  it('keeps a Windows-looking path argument as written, because only a Windows platform rewrites one', () => {
    expect(plan('bash').typedLaunch('"C:\\tools\\agent.exe" --flag', hostSessionDirectory).typedLine).toBe('clear; "C:\\tools\\agent.exe" --flag');
  });

  it('prefixes a quoted command head with ^ for nushell, as nushell needs to run it as a program', () => {
    expect(plan('nu').typedLaunch('"/opt/claude" --flag', hostSessionDirectory).typedLine).toBe('clear; ^"/opt/claude" --flag');
  });

  it('does not use PowerShell\'s call operator or cmd\'s cls for a Linux login shell', () => {
    const line = plan('fish').typedLaunch('claude', hostSessionDirectory).typedLine;
    expect(line).toBe('clear; claude');
    expect(line).not.toContain('cls');
    expect(line.startsWith('& ')).toBe(false);
  });

  it.each(['csh', 'tcsh'])('uses source to launch a long command in %s', (shellName) => {
    const command = `claude ${'x'.repeat(TYPED_LINE_BYTE_BUDGET)}`;
    const filePath = `${hostSessionDirectory}/launch.csh`;
    const launch = plan(shellName).typedLaunch(command, hostSessionDirectory);

    expect(launch.launcher).toEqual({ filePath, contents: `${command}\n` });
    expect(launch.typedLine).toBe(`clear; source ${filePath}`);
  });
});

describe('the environment of a remote spawn', () => {
  it('tags the task and defaults TERM, and keeps a TERM the adapter set', () => {
    expect(plan('bash').env).toEqual({ KANGENTIC_TASK_ID: 'task-9', TERM: 'xterm-256color' });
    const kept = planRemoteSpawn({ taskId: 'task-9', env: { TERM: 'screen' }, agentParser: undefined }, remote('bash'));
    expect(kept.env.TERM).toBe('screen');
  });

  it('treats an empty TERM as absent, as the local spawn does', () => {
    const emptied = planRemoteSpawn({ taskId: 'task-9', env: { TERM: '' }, agentParser: undefined }, remote('bash'));
    expect(emptied.env.TERM).toBe('xterm-256color');
  });

  it('never grows a WSLENV entry', () => {
    expect(Object.keys(plan('bash').env)).not.toContain('WSLENV');
  });
});

describe('whether closing the console is the agent\'s graceful exit on a host', () => {
  const parserFor = (answers: Partial<Record<NodeJS.Platform, boolean>>) =>
    ({ consoleCloseIsGraceful: (platform: NodeJS.Platform) => answers[platform] === true }) as unknown as AgentParser;

  it('follows the adapter\'s answer for Linux', () => {
    expect(consoleCloseIsGracefulOnHost(parserFor({ linux: true }))).toBe(true);
    expect(consoleCloseIsGracefulOnHost(parserFor({ win32: true, darwin: true }))).toBe(false);
  });

  it('is false for an agent that has no opinion, or none', () => {
    expect(consoleCloseIsGracefulOnHost({} as unknown as AgentParser)).toBe(false);
    expect(consoleCloseIsGracefulOnHost(undefined)).toBe(false);
  });
});
