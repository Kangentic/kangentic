/**
 * The window can never set an artifact link's `accountId` (task #1248): TASK_CREATE and TASK_UPDATE
 * rebuild each entry as `{ url, name }` before the repository sees it, so a payload that carries
 * one stores no account. Same capture-the-handler pattern as task-update-automations-refusal.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({ SessionRepository: class {} }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({ AttachmentRepository: class {} }));
vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    withLock = vi.fn(async (fn: () => Promise<unknown>) => fn());
    renameBranch = vi.fn(async () => null);
  },
}));

const mockGetProjectRepos = vi.fn();
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: vi.fn(async () => null),
  ensureTaskBranchCheckout: vi.fn(async () => {}),
  notifySpawnBlocked: () => {},
  createTransitionEngine: vi.fn(),
  cleanupTaskResources: vi.fn(async () => {}),
  spawnAgent: vi.fn(async () => {}),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  linkPR: vi.fn(async () => ({ status: 'unchanged', task: null })),
  autoLinkPRForTask: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-home', () => ({ workflowOfTask: vi.fn(() => null) }));
vi.mock('../../src/main/analytics/usage', () => ({ trackMilestone: vi.fn() }));

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

import { registerTaskCrudHandlers } from '../../src/main/ipc/handlers/task-crud';
import { IPC } from '../../src/shared/ipc-channels';

const PUBLISHED_LINK = 'https://claude.ai/artifact/WpdicMm97cV1F6AUGU3RFA';

function createMockContext(): Record<string, unknown> {
  return {
    currentProjectId: 'proj-123',
    currentProjectPath: '/mock/project',
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager: { listSessions: vi.fn(() => []), getActivityCache: vi.fn(() => ({})) },
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null), getBoardProfiles: vi.fn(() => []) },
    terminalSubmitScheduler: { scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-123', path: '/mock/project' })) },
    boardEvents: { emitBoardChanged: vi.fn() },
  };
}

async function call(channel: string, input: Record<string, unknown>): Promise<unknown> {
  const handler = capturedHandlers.get(channel);
  if (!handler) throw new Error(`Handler for ${channel} was not registered`);
  return await handler(null, input, 'proj-123');
}

describe('task window artifact writes carry no accountId', () => {
  let create: ReturnType<typeof vi.fn>;
  let update: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();
    create = vi.fn(() => ({ id: 'task-1', swimlane_id: 'lane-1', artifacts: [] }));
    update = vi.fn((patch: Record<string, unknown>) => ({ id: 'task-1', artifacts: [], ...patch }));
    mockGetProjectRepos.mockReturnValue({
      tasks: {
        create,
        update,
        getById: vi.fn(() => ({ id: 'task-1', description: '', artifacts: [] })),
      },
      swimlanes: { getById: vi.fn(() => null) },
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { add: vi.fn() },
    });
    registerTaskCrudHandlers(createMockContext() as never);
  });

  it('TASK_CREATE rebuilds each artifact as { url, name }', async () => {
    await call(IPC.TASK_CREATE, {
      title: 'Task',
      description: '',
      swimlane_id: 'lane-1',
      artifacts: [{ url: PUBLISHED_LINK, name: 'Published', accountId: 'account-a' }],
      artifactSource: 'publish',
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].artifacts).toEqual([{ url: PUBLISHED_LINK, name: 'Published' }]);
  });

  it('TASK_UPDATE rebuilds each added artifact as { url, name } and forces the user source', async () => {
    await call(IPC.TASK_UPDATE, {
      id: 'task-1',
      artifactChanges: {
        add: [{ url: PUBLISHED_LINK, name: 'Published', accountId: 'account-a' }],
        source: 'publish',
      },
    });

    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].artifactChanges).toEqual({
      add: [{ url: PUBLISHED_LINK, name: 'Published' }],
      source: 'user',
    });
  });
});
