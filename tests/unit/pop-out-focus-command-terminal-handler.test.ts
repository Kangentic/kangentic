/**
 * POPOUT_FOCUS for a Command Terminal reveal (src/main/ipc/handlers/pop-out.ts):
 * a renderer asks the detached window to show one terminal. Main answers false
 * for anything that is not a live Command Terminal of the project the main
 * window shows, asked by the main window, and hands the session to the window
 * manager only then.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (event: unknown, ...args: unknown[]) => unknown;

const handlers = vi.hoisted(() => new Map<string, Handler>());
const manager = vi.hoisted(() => ({
  open: vi.fn(),
  close: vi.fn(),
  focus: vi.fn(),
  has: vi.fn(),
  listOpenKeys: vi.fn(),
  awaitAdoption: vi.fn(),
  setPrewarmDemand: vi.fn(),
  clearPrewarmDemand: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: Handler) => { handlers.set(channel, handler); } },
}));
vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({ popOutWindowManager: manager }));

import { IPC } from '../../src/shared/ipc-channels';
import { registerPopOutHandlers } from '../../src/main/ipc/handlers/pop-out';

const PROJECT_ID = 'project-1';
const mainContents = { id: 1 };
const otherContents = { id: 2 };

function liveTerminal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'session-1', projectId: PROJECT_ID, transient: true, commandTerminalSlot: 'slot-1', status: 'running', ...overrides,
  };
}

describe('POPOUT_FOCUS for a command-terminal reveal', () => {
  const sessions = new Map<string, Record<string, unknown>>();
  const context = {
    mainWindow: { webContents: mainContents },
    currentProjectId: PROJECT_ID as string | null,
    sessionManager: { getSession: (id: string) => sessions.get(id) },
  };

  beforeAll(() => {
    registerPopOutHandlers(context as never);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    sessions.clear();
    sessions.set('session-1', liveTerminal());
    context.currentProjectId = PROJECT_ID;
    manager.focus.mockReturnValue(true);
  });

  function focus(params: Record<string, unknown>, sender: unknown = mainContents, kind = 'command-terminal'): unknown {
    return handlers.get(IPC.POPOUT_FOCUS)!({ sender }, kind, { projectId: PROJECT_ID, projectName: 'Demo', ...params });
  }

  it('hands a live Command Terminal of the current project to the window manager and returns its answer', () => {
    expect(focus({ focusSessionId: 'session-1' })).toBe(true);
    expect(manager.focus).toHaveBeenCalledExactlyOnceWith(
      'command-terminal',
      expect.objectContaining({ projectId: PROJECT_ID, focusSessionId: 'session-1' }),
      sessions.get('session-1'),
    );

    manager.focus.mockReturnValue(false);
    expect(focus({ focusSessionId: 'session-1' })).toBe(false);
  });

  it('a queued terminal counts as live', () => {
    sessions.set('session-1', liveTerminal({ status: 'queued' }));
    expect(focus({ focusSessionId: 'session-1' })).toBe(true);
    expect(manager.focus).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a sender that is not the main window', () => focus({ focusSessionId: 'session-1' }, otherContents)],
    ['a project that is not the current one', () => { context.currentProjectId = 'project-2'; return focus({ focusSessionId: 'session-1' }); }],
    ['no current project', () => { context.currentProjectId = null; return focus({ focusSessionId: 'session-1' }); }],
    ['an unknown session', () => focus({ focusSessionId: 'missing' })],
    ['a session of another project', () => { sessions.set('session-1', liveTerminal({ projectId: 'project-2' })); return focus({ focusSessionId: 'session-1' }); }],
    ['a session with no terminal slot', () => { sessions.set('session-1', liveTerminal({ commandTerminalSlot: undefined })); return focus({ focusSessionId: 'session-1' }); }],
    ['a session that is not a Command Terminal (a task agent)', () => { sessions.set('session-1', liveTerminal({ transient: false })); return focus({ focusSessionId: 'session-1' }); }],
    ['a workflow agent, transient with a workflow id', () => { sessions.set('session-1', liveTerminal({ workflowId: 'workflow-1' })); return focus({ focusSessionId: 'session-1' }); }],
    ['an exited session', () => { sessions.set('session-1', liveTerminal({ status: 'exited' })); return focus({ focusSessionId: 'session-1' }); }],
  ])('returns false and focuses nothing for %s', (_case, ask) => {
    expect(ask()).toBe(false);
    expect(manager.focus).not.toHaveBeenCalled();
  });

  it('keeps the plain focus (no session) for a command-terminal ask with no focusSessionId, from any sender', () => {
    expect(focus({}, otherContents)).toBe(true);
    expect(manager.focus).toHaveBeenCalledExactlyOnceWith('command-terminal', expect.not.objectContaining({ focusSessionId: expect.anything() }));
  });

  it('keeps the plain focus for another kind', () => {
    handlers.get(IPC.POPOUT_FOCUS)!({ sender: otherContents }, 'stats', {});
    expect(manager.focus).toHaveBeenCalledExactlyOnceWith('stats', {});
  });
});
