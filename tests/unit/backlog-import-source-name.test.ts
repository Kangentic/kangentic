/**
 * The Name a named source (Script) is saved under: trimmed, cut to 100
 * characters, and when given, never replaced by the adapter's resolveLabel.
 * Harness copied from backlog-board-auth-and-sources.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
  },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}));

vi.mock('node:fs', () => ({
  default: { existsSync: vi.fn(() => false), readFileSync: vi.fn(() => Buffer.from('')), mkdirSync: vi.fn() },
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/backlog-repository', () => ({ BacklogRepository: class {} }));
vi.mock('../../src/main/db/repositories/remote-item-cache-repository', () => ({
  RemoteItemCacheRepository: class {},
}));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({ AttachmentRepository: class {} }));
vi.mock('../../src/main/db/repositories/backlog-attachment-repository', () => ({ BacklogAttachmentRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({ SessionRepository: class {} }));

vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: vi.fn(),
  ensureTaskWorktree: vi.fn(),
  ensureTaskBranchCheckout: vi.fn(),
  notifySpawnBlocked: vi.fn(),
  spawnAgent: vi.fn(),
  createTransitionEngine: vi.fn(),
  cleanupTaskResources: vi.fn(),
  openAttachmentFile: vi.fn(),
}));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  createProgressCallback: vi.fn(),
  clearSpawnProgress: vi.fn(),
}));
vi.mock('../../src/main/ipc/task-lifecycle-lock', () => ({ withTaskLock: vi.fn() }));

interface FakeAdapter {
  resolveLabel: ReturnType<typeof vi.fn>;
}

let registeredAdapter: FakeAdapter;
const storeAdd = vi.hoisted(() => vi.fn());
const storeUpdate = vi.hoisted(() => vi.fn());
const storeUpdateLabel = vi.hoisted(() => vi.fn());

vi.mock('../../src/main/boards', () => ({
  boardRegistry: {
    requireStable: vi.fn(() => registeredAdapter),
    get: vi.fn(() => registeredAdapter),
  },
  ImportSourceStore: class {
    list = vi.fn(() => []);
    add = storeAdd;
    remove = vi.fn();
    update = storeUpdate;
    updateLabel = storeUpdateLabel;
  },
}));
vi.mock('../../src/main/boards/adapters/asana', () => ({ registerAsanaIpcHandlers: vi.fn() }));
vi.mock('../../src/main/boards/adapters/jira', () => ({ registerJiraIpcHandlers: vi.fn() }));
vi.mock('../../src/main/boards/adapters/linear', () => ({ registerLinearIpcHandlers: vi.fn() }));
vi.mock('../../src/main/boards/adapters/trello', () => ({ registerTrelloIpcHandlers: vi.fn() }));

import { registerBacklogHandlers } from '../../src/main/ipc/handlers/backlog';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const context = {
  currentProjectId: 'proj-1',
  currentProjectPath: '/mock/proj',
  boardConfigManager: { getDefaultBaseBranch: () => null },
  configManager: { getEffectiveConfig: () => ({ git: { defaultBaseBranch: 'main' } }) },
} as unknown as IpcContext;

const SCRIPT = 'node scripts/list-changes.js';

function handlerFor(channel: string) {
  const handler = capturedHandlers.get(channel);
  if (!handler) throw new Error(`handler ${channel} not registered`);
  return handler;
}

/** The `name` argument (fifth) the handler gave `ImportSourceStore.add`. */
function savedName(): unknown {
  return storeAdd.mock.calls[0]?.[4];
}

beforeEach(() => {
  vi.clearAllMocks();
  capturedHandlers.clear();
  registeredAdapter = { resolveLabel: vi.fn(async () => 'Resolved name') };
  storeAdd.mockReturnValue({ id: 'source-1', source: 'script', label: 'saved', repository: SCRIPT });
  registerBacklogHandlers(context);
});

describe('BACKLOG_IMPORT_SOURCES_ADD with a name', () => {
  it('saves the trimmed name and does not ask the adapter for a label', async () => {
    await handlerFor(IPC.BACKLOG_IMPORT_SOURCES_ADD)(null, { source: 'script', url: SCRIPT, name: '  X  ' });
    expect(savedName()).toBe('X');
    expect(registeredAdapter.resolveLabel).not.toHaveBeenCalled();
    expect(storeUpdateLabel).not.toHaveBeenCalled();
  });

  it('cuts a 150-character name to 100', async () => {
    await handlerFor(IPC.BACKLOG_IMPORT_SOURCES_ADD)(null, { source: 'script', url: SCRIPT, name: 'n'.repeat(150) });
    expect(savedName()).toBe('n'.repeat(100));
  });

  it('still asks the adapter for a label when there is no name', async () => {
    await handlerFor(IPC.BACKLOG_IMPORT_SOURCES_ADD)(null, { source: 'script', url: SCRIPT });
    expect(savedName()).toBeUndefined();
    expect(registeredAdapter.resolveLabel).toHaveBeenCalledWith(SCRIPT);
  });
});

describe('BACKLOG_IMPORT_SOURCES_UPDATE with a name', () => {
  it('trims before it cuts to 100', async () => {
    storeUpdate.mockReturnValue({ id: 'source-1' });
    await handlerFor(IPC.BACKLOG_IMPORT_SOURCES_UPDATE)(null, {
      id: 'source-1',
      taskLabel: '',
      name: `  ${'y'.repeat(150)}`,
    });
    expect(storeUpdate).toHaveBeenCalledWith('source-1', { taskLabel: '', name: 'y'.repeat(100) });
  });
});
