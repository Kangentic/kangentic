/**
 * A Design agent Kangentic starts in bypass passes `skipDangerousModePermissionPrompt` in its
 * session `--settings` (Sentry DESKTOP-2J on 0.73.1). Without it Claude stops at its bypass
 * warning, whose default answer exits, runs no hook and never reaches its input box, and the
 * Design agent's start reads as waiting on the user. Measured on Claude Code 2.1.352 with
 * `scripts/probe-claude-startup-screens.js` (cells `bypass-reverted` and `bypass-flag-skip`).
 *
 * What this pins, through the real builder and the real settings file: the key is written only
 * for the option together with bypass, so a board spawn in bypass and a Design agent in another
 * mode still leave the warning to the user's own settings.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CommandBuilder } from '../../src/main/agent/adapters/claude';
import type { CommandOptions } from '../../src/main/agent/agent-adapter';

let workspace: string;
let projectDir: string;

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-claude-bypass-skip-'));
  projectDir = path.join(workspace, 'project');
  const homeDir = path.join(workspace, 'home');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  vi.spyOn(os, 'homedir').mockReturnValue(homeDir);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(workspace, { recursive: true, force: true });
});

function settingsFor(sessionId: string, overrides: Partial<CommandOptions>): Record<string, unknown> {
  const sessionDir = path.join(projectDir, '.kangentic', 'sessions', sessionId);
  new CommandBuilder().buildClaudeCommand({
    cliPath: '/usr/bin/claude',
    taskId: 'bypass-skip-task',
    cwd: projectDir,
    projectRoot: projectDir,
    permissionMode: 'default',
    sessionId,
    statusOutputPath: path.join(sessionDir, 'status.json'),
    eventsOutputPath: path.join(sessionDir, 'events.jsonl'),
    shell: 'bash',
    ...overrides,
  });
  return JSON.parse(fs.readFileSync(path.join(sessionDir, 'settings.json'), 'utf-8')) as Record<string, unknown>;
}

describe('Claude session settings: the bypass warning', () => {
  it('skips the warning for a start that asks to, in bypass', () => {
    const settings = settingsFor('design-bypass', { permissionMode: 'bypassPermissions', skipBypassWarning: true });
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
  });

  it('leaves a board spawn in bypass to the user\'s own settings', () => {
    const settings = settingsFor('board-bypass', { permissionMode: 'bypassPermissions' });
    expect(settings).not.toHaveProperty('skipDangerousModePermissionPrompt');
  });

  it('writes nothing for a start that asks to but runs in another mode', () => {
    const settings = settingsFor('design-default', { permissionMode: 'acceptEdits', skipBypassWarning: true });
    expect(settings).not.toHaveProperty('skipDangerousModePermissionPrompt');
  });
});
