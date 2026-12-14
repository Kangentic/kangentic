/**
 * The board's shortcuts as a Command Terminal runs them
 * (src/renderer/components/command-bar/command-terminal-shortcuts.ts).
 *
 * Every shortcut with a command shows in a terminal (as a header pill and in its
 * ... menu, #1403), and runs in the project root, on the branch the terminals share.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  runCommandTerminalShortcut,
  runnableShortcuts,
} from '../../src/renderer/components/command-bar/command-terminal-shortcuts';
import type { ShortcutConfig } from '../../src/shared/types';

function shortcut(label: string, command = 'run ' + label): ShortcutConfig {
  return { label, command };
}

describe('runnableShortcuts', () => {
  it('keeps the shortcuts that have a command, in saved order, and leaves out one with none', () => {
    const result = runnableShortcuts([shortcut('first'), shortcut('empty', ''), shortcut('second')]);
    expect(result.map((action) => action.label)).toEqual(['first', 'second']);
  });
});

describe('runCommandTerminalShortcut', () => {
  const exec = vi.fn();
  const globalWithWindow = globalThis as unknown as { window?: unknown };
  let originalWindow: unknown;

  beforeEach(() => {
    exec.mockClear();
    originalWindow = globalWithWindow.window;
    globalWithWindow.window = { electronAPI: { shell: { exec } } };
  });

  afterEach(() => {
    globalWithWindow.window = originalWindow;
  });

  it('runs the command in the project root with the template variables resolved', () => {
    runCommandTerminalShortcut({ command: 'open {{cwd}} on {{branchName}} in {{projectPath}}' }, '/mock/project', 'feature/x');
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith('open /mock/project on feature/x in /mock/project', '/mock/project');
  });

  it('resolves the task title to nothing, since a terminal has no task', () => {
    runCommandTerminalShortcut({ command: 'echo [{{taskTitle}}]' }, '/mock/project', 'main');
    expect(exec).toHaveBeenCalledWith('echo []', '/mock/project');
  });

  it('strips shell metacharacters from the branch name', () => {
    runCommandTerminalShortcut({ command: 'git log {{branchName}}' }, '/mock/project', 'x;touch pwned');
    expect(exec).toHaveBeenCalledWith('git log xtouch pwned', '/mock/project');
  });

  it('runs with an empty directory and branch when the project and branch are unknown', () => {
    runCommandTerminalShortcut({ command: 'at [{{cwd}}] [{{branchName}}]' }, null, null);
    expect(exec).toHaveBeenCalledWith('at [] []', '');
  });
});
