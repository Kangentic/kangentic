/**
 * A task's attachment added or removed from the desktop window announces on the board bus. A paired phone reads
 * a card's attachment count off its board snapshot, which it fetches again only when the bus says something
 * changed, so before this the count stayed stale until something unrelated fired.
 *
 * Pattern: capture the function registered via ipcMain.handle and invoke it directly (as
 * board-config-last-warnings-handler.test.ts does), with a real bus listener standing in for a phone.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();
const attachments = {
  add: vi.fn(() => ({ id: 'att-1', task_id: 'task-1' })),
  getById: vi.fn(() => ({ id: 'att-1', task_id: 'task-1' })),
  remove: vi.fn(),
};

const backlogAttachments = {
  add: vi.fn(() => ({ id: 'batt-1' })),
  getById: vi.fn<(id: string) => { id: string; backlog_task_id: string } | undefined>(),
  remove: vi.fn(),
};

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/backlog-attachment-repository', () => ({
  BacklogAttachmentRepository: class {
    add = backlogAttachments.add;
    getById = backlogAttachments.getById;
    remove = backlogAttachments.remove;
  },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
  shell: { openPath: vi.fn(async () => '') },
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: vi.fn(() => ({ attachments })),
  openAttachmentFile: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/automation-run-again', () => ({ runAutomationAgain: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/strategy-propagation', () => ({
  propagateStrategyToLiveSessions: vi.fn(),
  propagateBoardProfileChange: vi.fn(),
  buildColumnStrategyChanges: vi.fn(() => []),
}));
vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));

import { registerBoardHandlers } from '../../src/main/ipc/handlers/board';
import { registerBacklogHandlers } from '../../src/main/ipc/handlers/backlog';
import { BoardEventBus, type BoardChangedEvent } from '../../src/main/mobile-bridge/board-event-bus';
import { IPC } from '../../src/shared/ipc-channels';

describe('ATTACHMENT_ADD and ATTACHMENT_REMOVE announce on the board bus', () => {
  let heard: BoardChangedEvent[];

  beforeEach(() => {
    capturedHandlers.clear();
    heard = [];
    const boardEvents = new BoardEventBus();
    boardEvents.onBoardChanged((event) => heard.push(event));
    registerBoardHandlers({ currentProjectId: 'proj-1', currentProjectPath: '/mock/proj', boardEvents } as never);
  });

  function handlerFor(channel: string): (...args: unknown[]) => unknown {
    const handler = capturedHandlers.get(channel);
    if (!handler) throw new Error(`Handler for ${channel} was not registered`);
    return handler;
  }

  it('an add names the task whose count changed', () => {
    handlerFor(IPC.ATTACHMENT_ADD)(null, { task_id: 'task-1', filename: 'a.png', data: 'AQID', media_type: 'image/png' });
    expect(heard).toEqual([{ projectId: 'proj-1', change: 'task-updated', ids: ['task-1'] }]);
  });

  it('a remove names the task the attachment belonged to', () => {
    handlerFor(IPC.ATTACHMENT_REMOVE)(null, 'att-1');
    expect(attachments.remove).toHaveBeenCalledWith('att-1');
    expect(heard).toEqual([{ projectId: 'proj-1', change: 'task-updated', ids: ['task-1'] }]);
  });
});

describe('ATTACHMENT_ADD and ATTACHMENT_REMOVE tell the main window of a write from another window', () => {
  const MAIN_WINDOW_ID = 1;
  let sendToMainWindow: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    capturedHandlers.clear();
    sendToMainWindow = vi.fn();
    const mainWindow = {
      isDestroyed: () => false,
      webContents: { id: MAIN_WINDOW_ID, isDestroyed: () => false, send: sendToMainWindow },
    };
    registerBoardHandlers({ currentProjectId: 'proj-1', currentProjectPath: '/mock/proj', boardEvents: new BoardEventBus(), mainWindow } as never);
  });

  function eventFrom(senderId: number): { sender: { id: number; isDestroyed: () => boolean } } {
    return { sender: { id: senderId, isDestroyed: () => false } };
  }

  function handlerFor(channel: string): (...args: unknown[]) => unknown {
    const handler = capturedHandlers.get(channel);
    if (!handler) throw new Error(`Handler for ${channel} was not registered`);
    return handler;
  }

  const addInput = { task_id: 'task-1', filename: 'a.png', data: 'AQID', media_type: 'image/png' };

  it('an add from the pop-out Agent Monitor pushes the project id to the main window', () => {
    handlerFor(IPC.ATTACHMENT_ADD)(eventFrom(2), addInput);
    expect(sendToMainWindow).toHaveBeenCalledWith(IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-1');
  });

  it('a remove from the pop-out Agent Monitor pushes the project id to the main window', () => {
    handlerFor(IPC.ATTACHMENT_REMOVE)(eventFrom(2), 'att-1');
    expect(sendToMainWindow).toHaveBeenCalledWith(IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-1');
  });

  it('a write from the main window itself pushes nothing, since its own board updates', () => {
    handlerFor(IPC.ATTACHMENT_ADD)(eventFrom(MAIN_WINDOW_ID), addInput);
    handlerFor(IPC.ATTACHMENT_REMOVE)(eventFrom(MAIN_WINDOW_ID), 'att-1');
    expect(sendToMainWindow).not.toHaveBeenCalled();
  });

  it('a call with no event pushes nothing', () => {
    handlerFor(IPC.ATTACHMENT_ADD)(null, addInput);
    handlerFor(IPC.ATTACHMENT_REMOVE)(null, 'att-1');
    expect(sendToMainWindow).not.toHaveBeenCalled();
  });
});

describe('BACKLOG_ATTACHMENT_ADD and BACKLOG_ATTACHMENT_REMOVE announce on the board bus', () => {
  let heard: BoardChangedEvent[];

  beforeEach(() => {
    capturedHandlers.clear();
    backlogAttachments.add.mockClear();
    backlogAttachments.remove.mockClear();
    heard = [];
    const boardEvents = new BoardEventBus();
    boardEvents.onBoardChanged((event) => heard.push(event));
    registerBacklogHandlers({ currentProjectId: 'proj-1', currentProjectPath: '/mock/proj', boardEvents } as never);
  });

  function handlerFor(channel: string): (...args: unknown[]) => unknown {
    const handler = capturedHandlers.get(channel);
    if (!handler) throw new Error(`Handler for ${channel} was not registered`);
    return handler;
  }

  it('an add names the backlog item whose count changed', () => {
    handlerFor(IPC.BACKLOG_ATTACHMENT_ADD)(null, { backlog_task_id: 'item-1', filename: 'a.png', data: 'AQID', media_type: 'image/png' });
    expect(backlogAttachments.add).toHaveBeenCalledWith('/mock/proj', 'item-1', 'a.png', 'AQID', 'image/png');
    expect(heard).toEqual([{ projectId: 'proj-1', change: 'backlog-changed', ids: ['item-1'] }]);
  });

  it('a remove names the backlog item the attachment belonged to, read before the row is gone', () => {
    backlogAttachments.getById.mockReturnValueOnce({ id: 'batt-1', backlog_task_id: 'item-1' });
    handlerFor(IPC.BACKLOG_ATTACHMENT_REMOVE)(null, 'batt-1');
    expect(backlogAttachments.remove).toHaveBeenCalledWith('batt-1');
    expect(heard).toEqual([{ projectId: 'proj-1', change: 'backlog-changed', ids: ['item-1'] }]);
  });

  it('a remove of an unknown attachment announces nothing', () => {
    backlogAttachments.getById.mockReturnValueOnce(undefined);
    handlerFor(IPC.BACKLOG_ATTACHMENT_REMOVE)(null, 'missing');
    expect(heard).toEqual([]);
  });
});
