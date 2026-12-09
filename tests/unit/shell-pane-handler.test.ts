/**
 * The shell pane's one IPC endpoint (#1302). What the renderer sends names the
 * folder main starts a process in, so the handler refuses anything but a project
 * id with a task or a Command Terminal owner, and hands the service only the
 * fields it checked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockHandle, mockStartShellPane } = vi.hoisted(() => ({
  mockHandle: vi.fn<(channel: string, listener: (...args: unknown[]) => unknown) => void>(),
  mockStartShellPane: vi.fn<(context: unknown, projectId: string, owner: unknown) => Promise<unknown>>(),
}));

vi.mock('electron', () => ({ ipcMain: { handle: mockHandle } }));
vi.mock('../../src/main/shell-pane/shell-pane-service', () => ({ startShellPane: mockStartShellPane }));

import { registerShellPaneHandlers } from '../../src/main/ipc/handlers/shell-pane';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { IPC } from '../../src/shared/ipc-channels';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

const context = {} as IpcContext;

function startShell(projectId: unknown, owner: unknown): unknown {
  registerShellPaneHandlers(context);
  const registration = mockHandle.mock.calls.find(([channel]) => channel === IPC.SESSION_SHELL_START);
  if (!registration) throw new Error(`No handler registered for ${IPC.SESSION_SHELL_START}`);
  return registration[1](null, projectId, owner);
}

describe('SESSION_SHELL_START', () => {
  beforeEach(() => {
    mockHandle.mockClear();
    mockStartShellPane.mockReset();
    mockStartShellPane.mockResolvedValue({ id: 'shell-1' });
  });

  it.each([
    { label: 'a task', sent: { kind: 'task', taskId: 'task-1', slot: 'slot-9' }, owner: { kind: 'task', taskId: 'task-1' } },
    { label: 'a Command Terminal', sent: { kind: 'command-terminal', slot: 'slot-1', cwd: '/elsewhere' }, owner: { kind: 'command-terminal', slot: 'slot-1' } },
  ])('starts the shell of $label, passing on only the checked fields', async ({ sent, owner }) => {
    await expect(startShell('project-1', sent)).resolves.toEqual({ id: 'shell-1' });

    expect(mockStartShellPane).toHaveBeenCalledWith(context, 'project-1', owner);
  });

  it.each([
    { label: 'no project id', projectId: undefined, owner: { kind: 'task', taskId: 'task-1' } },
    { label: 'an empty project id', projectId: '', owner: { kind: 'task', taskId: 'task-1' } },
    { label: 'no owner', projectId: 'project-1', owner: null },
    { label: 'an owner that is a string', projectId: 'project-1', owner: 'task-1' },
    { label: 'an unknown kind', projectId: 'project-1', owner: { kind: 'folder', taskId: 'task-1' } },
    { label: 'a task with an empty id', projectId: 'project-1', owner: { kind: 'task', taskId: '' } },
    { label: 'a task with a slot in place of its id', projectId: 'project-1', owner: { kind: 'task', slot: 'slot-1' } },
    { label: 'a Command Terminal with a numeric slot', projectId: 'project-1', owner: { kind: 'command-terminal', slot: 1 } },
    { label: 'a Command Terminal with an empty slot', projectId: 'project-1', owner: { kind: 'command-terminal', slot: '' } },
  ])('refuses $label and starts nothing', ({ projectId, owner }) => {
    expect(() => startShell(projectId, owner)).toThrow(RefusalError);

    expect(mockStartShellPane).not.toHaveBeenCalled();
  });
});
