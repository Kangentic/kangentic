/**
 * The account notice reaches Claude through the real `buildClaudeCommand` (task #1248): a local CLI's
 * SessionStart event hook carries the replyJson directive, a WSL or SSH CLI gets a second SessionStart
 * entry that is a transport reply of kind `session-start-context`, and a session that was not moved
 * gets neither. `claude-session-start-context.test.ts` calls `buildHooks` directly, so it stays green
 * if the command builder stops passing the option on.
 *
 * What a user loses if this goes: a moved agent is never told its old account's artifacts are out of
 * reach. Test tier: Unit (vitest). Files go under `os.tmpdir()`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const factsRef = vi.hoisted(() => ({
  current: {
    distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc: '', uncRoot: '\\\\wsl.localhost\\Ubuntu',
    interactivePath: '/home/dev/.local/bin:/usr/bin', env: {}, networkingMode: 'nat' as const,
  },
}));

vi.mock('../../src/main/agent/shared/cli-target', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/agent/shared/cli-target')>();
  return {
    ...original,
    resolveCliTarget: async (cliPath: string | null | undefined, adapterSupportsWsl: boolean) =>
      original.resolveCliTarget(cliPath, adapterSupportsWsl, { platform: 'win32', resolveFacts: async () => factsRef.current }),
  };
});

import { CommandBuilder } from '../../src/main/agent/adapters/claude/command-builder';
import { claudeSessionStartContextReply } from '../../src/main/agent/adapters/claude/hook-manager';
import { replyJson } from '../../src/main/agent/shared/directive-builders';
import type { CliTarget } from '../../src/main/agent/shared/cli-target';

const NOTICE = 'Moved to dev.second@example.com. Artifacts of the old account cannot be reached.';
const WSL_CLI_PATH = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\bin\\claude';

let projectDirectory: string;
let distroHome: string;
let target: CliTarget;

beforeEach(() => {
  projectDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-ssc-project-'));
  distroHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-ssc-home-'));
  factsRef.current = { ...factsRef.current, homeUnc: distroHome };
  target = { kind: 'wsl', distro: 'Ubuntu', linuxCliPath: '/home/dev/.local/bin/claude', facts: factsRef.current };
});

afterEach(() => {
  fs.rmSync(projectDirectory, { recursive: true, force: true });
  fs.rmSync(distroHome, { recursive: true, force: true });
});

function sessionStartCommands(sessionId: string, options: { sessionStartContext?: string; wsl?: boolean }): string[] {
  const directory = path.join(projectDirectory, '.kangentic', 'sessions', sessionId);
  new CommandBuilder().buildClaudeCommand({
    cliPath: options.wsl ? WSL_CLI_PATH : 'claude',
    taskId: 'task-1',
    cwd: projectDirectory,
    projectRoot: projectDirectory,
    permissionMode: 'default',
    shell: options.wsl ? 'wsl -d Ubuntu' : 'bash',
    statusOutputPath: path.join(directory, 'status.json'),
    eventsOutputPath: path.join(directory, 'events.jsonl'),
    mcpServerEnabled: false,
    ...(options.wsl ? { cliTarget: target } : {}),
    ...(options.sessionStartContext ? { sessionStartContext: options.sessionStartContext } : {}),
  });
  const settings = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf-8')) as {
    hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  return settings.hooks.SessionStart.flatMap((entry) => entry.hooks.map((hook) => hook.command));
}

describe('buildClaudeCommand with a sessionStartContext', () => {
  it('local CLI: the SessionStart event hook carries the replyJson directive', () => {
    const commands = sessionStartCommands('local-with', { sessionStartContext: NOTICE });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain(replyJson(claudeSessionStartContextReply(NOTICE)));
  });

  it('local CLI: without the option there is one SessionStart entry and no directive', () => {
    const commands = sessionStartCommands('local-without', {});
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain(replyJson(claudeSessionStartContextReply(NOTICE)));
    expect(commands[0]).not.toContain('replyJson');
  });

  it('WSL CLI: a second SessionStart entry is the transport reply, and the event entry has no directive', () => {
    const commands = sessionStartCommands('wsl-with', { sessionStartContext: NOTICE, wsl: true });
    expect(commands).toHaveLength(2);

    const replyCommand = commands[1];
    const tokens = replyCommand.split(' ');
    const replyIndex = tokens.lastIndexOf('reply');
    expect(tokens[replyIndex + 1]).toBe('session-start-context');
    const spec = JSON.parse(Buffer.from(tokens[replyIndex + 2], 'base64').toString('utf8')) as unknown;
    expect(spec).toEqual({ reply: claudeSessionStartContextReply(NOTICE) });

    expect(commands[0]).not.toContain('session-start-context');
    expect(commands[0]).not.toContain(replyJson(claudeSessionStartContextReply(NOTICE)));
  });

  it('WSL CLI: without the option there is a single SessionStart entry', () => {
    const commands = sessionStartCommands('wsl-without', { wsl: true });
    expect(commands).toHaveLength(1);
    expect(commands[0]).not.toContain('session-start-context');
  });
});
