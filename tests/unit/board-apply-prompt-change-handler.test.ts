/**
 * The BOARD_CONFIG_APPLY_PROMPT_CHANGE IPC handler in board.ts. A change crosses
 * the process boundary as `unknown`, so the handler checks its shape and the
 * project path before the store sees it. What goes wrong without it: a malformed
 * change from a stale or hostile renderer reaching the prompt store.
 *
 * Pattern: capture the function registered via ipcMain.handle and invoke it
 * directly (as board-config-set-stop-script-handler.test.ts does).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
  shell: { openPath: vi.fn(async () => '') },
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: vi.fn(),
  openAttachmentFile: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/automation-run-again', () => ({
  runAutomationAgain: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/strategy-propagation', () => ({
  propagateStrategyToLiveSessions: vi.fn(),
  propagateBoardProfileChange: vi.fn(),
  buildColumnStrategyChanges: vi.fn(() => []),
}));
vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));
vi.mock('../../src/main/board-prompts/prompt-store', () => ({
  applyProjectBoardPromptChange: vi.fn(() => ({ ok: true, files: { team: [], local: [] } })),
  readProjectPromptFiles: vi.fn(),
}));
vi.mock('../../src/main/i18n/main-i18n', () => ({ translateText: vi.fn(() => '') }));

import { registerBoardHandlers } from '../../src/main/ipc/handlers/board';
import { applyProjectBoardPromptChange } from '../../src/main/board-prompts/prompt-store';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { IPC } from '../../src/shared/ipc-channels';

describe('BOARD_CONFIG_APPLY_PROMPT_CHANGE handler', () => {
  const PROJECT_PATH = '/mock/known-project';
  const applyMock = vi.mocked(applyProjectBoardPromptChange);
  const validPrompt = { id: 'daily', name: 'Daily', body: 'Summarize today.', icon: 'layers' };

  beforeEach(() => {
    capturedHandlers.clear();
    applyMock.mockClear();
    registerBoardHandlers({
      projectRepo: { list: () => [{ id: 'project-1', path: PROJECT_PATH }] },
    } as never);
  });

  function invoke(projectPath: unknown, change: unknown): unknown {
    const handler = capturedHandlers.get(IPC.BOARD_CONFIG_APPLY_PROMPT_CHANGE);
    if (!handler) throw new Error(`Handler for ${IPC.BOARD_CONFIG_APPLY_PROMPT_CHANGE} was not registered`);
    return handler(null, projectPath, change);
  }

  it.each([
    ['an unknown kind', { kind: 'rename', id: 'daily' }],
    ['a create with no scope', { kind: 'create', prompt: validPrompt }],
    ['a reorder whose ids are not all strings', { kind: 'reorder', ids: ['daily', 4] }],
    ['a string', 'delete'],
    ['null', null],
  ])('refuses %s with a RefusalError and never reaches the store', (_label, change) => {
    expect(() => invoke(PROJECT_PATH, change)).toThrow(RefusalError);
    expect(() => invoke(PROJECT_PATH, change)).toThrow('Invalid prompt change');
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('refuses a path that is not a registered project, before looking at the change', () => {
    expect(() => invoke('/mock/elsewhere', { kind: 'delete', id: 'daily' })).toThrow(RefusalError);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it('passes a well-formed change through with the project path and returns the store result', () => {
    const change = { kind: 'create', prompt: validPrompt, scope: 'team' };

    const result = invoke(PROJECT_PATH, change);

    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][1]).toBe(PROJECT_PATH);
    expect(applyMock.mock.calls[0][2]).toEqual(change);
    expect(result).toEqual({ ok: true, files: { team: [], local: [] } });
  });
});
