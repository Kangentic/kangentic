/**
 * The session reset handler (IPC.SESSION_RESET, src/main/ipc/handlers/sessions.ts) is the agent's
 * reset: it kills the task's agent and removes its ghost rows, and the task's shell pane (#1302)
 * keeps running.
 *
 * What a user loses if it breaks: a Reset session click on a stuck agent also closes the shell
 * they were working in beside it, with whatever it held.
 *
 * Harness: the shape of sessions-port-broker.test.ts (electron, the DB helpers and the
 * transition-engine chain stubbed so registerSessionHandlers runs headless).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type IpcHandler = (...args: unknown[]) => unknown;

const { mockIpcMainOn, mockIpcMainHandle, taskRepo, markRecordExited } = vi.hoisted(() => ({
  mockIpcMainOn: vi.fn<(channel: string, listener: (...args: unknown[]) => unknown) => void>(),
  mockIpcMainHandle: vi.fn<(channel: string, handler: (...args: unknown[]) => unknown) => void>(),
  taskRepo: {
    getById: vi.fn(),
    update: vi.fn(),
  },
  markRecordExited: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mockIpcMainHandle, on: mockIpcMainOn },
  webContents: { fromId: vi.fn() },
  MessageChannelMain: class {},
}));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask = vi.fn(() => ({ id: 'record-1' }));
    compareAndUpdateStatus = vi.fn(() => true);
    updateMetrics = vi.fn();
    insert = vi.fn();
    updateStatus = vi.fn();
    updateGitStats = vi.fn();
    findByAnyId = vi.fn(() => null);
  },
}));
vi.mock('../../src/main/db/repositories/usage-history-repository', () => ({
  UsageHistoryRepository: class {
    insert = vi.fn();
    aggregate = vi.fn(() => []);
  },
}));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    getById = vi.fn(() => null);
  },
}));
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited,
  markRecordSuspended: vi.fn(),
  promoteRecord: vi.fn(),
  recoverStaleSessionId: vi.fn(),
}));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn(), trackMilestone: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/git-stats-capture', () => ({
  captureGitChurn: vi.fn(),
  resolveDefaultBaseBranch: vi.fn(() => 'main'),
}));
vi.mock('../../src/main/agent/shared', () => ({ interpolateTemplate: vi.fn((template: string) => template) }));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn(async () => {}) }));
vi.mock('../../src/main/ipc/handlers/session-reconcile', () => ({
  applySuspendDbWrites: vi.fn(),
  reconcileTaskSessionRef: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: vi.fn(() => ({ tasks: taskRepo })),
  ensureTaskWorktree: vi.fn(async () => {}),
  createTransitionEngine: vi.fn(() => ({})),
  resolveSpawnOverrides: vi.fn(() => ({})),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: vi.fn(() => ({ projectId: 'proj-1', projectPath: '/mock/project' })),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  linkPR: vi.fn(async () => ({ status: 'unchanged', task: null })),
  autoLinkPRForTask: vi.fn(),
  recordPushedBranchForSession: vi.fn(async () => {}),
}));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { getBySessionType: vi.fn(() => undefined) },
}));
vi.mock('../../src/main/agent/message-trail-tracker', () => ({
  MessageTrailTracker: class {
    on = vi.fn();
    snapshot = vi.fn(() => ({}));
  },
}));

import { registerSessionHandlers } from '../../src/main/ipc/handlers/sessions';
import { IPC } from '../../src/shared/ipc-channels';

function findIpcHandleHandler(channel: string): IpcHandler {
  const registration = mockIpcMainHandle.mock.calls.find(([registeredChannel]) => registeredChannel === channel);
  if (!registration) throw new Error(`ipcMain.handle(${channel}) was not registered`);
  return registration[1];
}

describe('SESSION_RESET and the task\'s shell pane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    taskRepo.getById.mockReturnValue({ id: 'task-1', session_id: 'agent-session' });
  });

  it('kills the agent and removes the task\'s sessions with its shell pane kept', async () => {
    const removeByTaskId = vi.fn(async () => undefined);
    const kill = vi.fn();
    const context = {
      currentProjectId: 'proj-1',
      currentProjectPath: '/mock/project',
      mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
      sessionManager: {
        on: vi.fn(),
        off: vi.fn(),
        listSessions: vi.fn(() => []),
        getFocusedSessions: vi.fn(() => new Set<string>()),
        kill,
        removeByTaskId,
      },
      configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
      projectRepo: { getById: vi.fn(() => ({ default_agent: 'claude', path: '/mock/project' })) },
    };
    registerSessionHandlers(context as never);

    await findIpcHandleHandler(IPC.SESSION_RESET)({}, 'task-1', 'proj-1');

    expect(kill).toHaveBeenCalledWith('agent-session');
    expect(removeByTaskId).toHaveBeenCalledWith('task-1', { keepShellPanes: true });
    expect(taskRepo.update).toHaveBeenCalledWith({ id: 'task-1', session_id: null });
  });
});
