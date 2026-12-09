/**
 * The saved-prompt library as the MCP command context reads and writes it
 * (`getBoardPromptLibrary` / `setBoardPromptLibrary` in
 * src/main/agent/mcp-project-context.ts).
 *
 * What a user loses without this: an agent that saves a prompt "to project B"
 * writes it into the project on screen, wipes the project's other settings
 * because the write replaced the whole override file, or tells the user the
 * prompt is saved while the Prompts menu never refreshes (or refreshes for a
 * write that never reached disk).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const broadcastMock = vi.hoisted(() => vi.fn());

// Stubs for the Electron and native imports of mcp-project-context.ts. Same
// set as tests/unit/mcp-project-context-display-config.test.ts.
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/ipc/helpers', () => ({
  autoSpawnForTask: vi.fn(() => Promise.resolve()),
  reapTaskLeftovers: vi.fn(() => Promise.resolve({ tasksLeftRunningInWorktree: new Set<string>() })),
}));
vi.mock('../../src/main/ipc/helpers/task-windows', () => ({ closeTaskWindows: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn(() => Promise.resolve()) }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos: vi.fn(() => ({})) }));
vi.mock('../../src/main/automations/turn-end/deliver-message', () => ({
  deliverMessageAfterMove: vi.fn(() => Promise.resolve()),
}));
vi.mock('../../src/main/git/worktree-manager', () => ({
  prepareWorktreeForRemoval: vi.fn(() => Promise.resolve()),
  WorktreeManager: vi.fn(),
}));
vi.mock('../../src/main/diagnostics/ipc-recorder', () => ({ recordPush: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/strategy-propagation', () => ({
  propagateBoardProfileChange: vi.fn(),
  propagateStrategyToLiveSessions: vi.fn(),
  buildColumnStrategyChanges: vi.fn(() => []),
}));
vi.mock('../../src/main/ipc/handlers/task-runtime-override', () => ({ applyTaskSettingsToLiveSession: vi.fn() }));
vi.mock('../../src/main/ipc/task-lifecycle-lock', () => ({
  withTaskLock: vi.fn((_taskId: string, work: () => Promise<unknown>) => work()),
}));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: vi.fn() } }));
vi.mock('../../src/main/ipc/helpers/task-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/task-report')>()),
  readTaskReport: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/git-diff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/handlers/git-diff')>()),
  readTaskChanges: vi.fn(),
}));
vi.mock('../../src/main/agent/mcp-http/project-resolver', () => ({
  RequestResolver: function RequestResolver() { /* unused here */ },
}));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({
  broadcast: (...args: unknown[]) => broadcastMock(...args),
}));

import { buildCommandContextForProject } from '../../src/main/agent/mcp-project-context';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { BoardPromptLibrary } from '../../src/shared/board/board-prompts';
import type { Project } from '../../src/shared/types';

const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVE_PATH = '/projects/active';
const TARGET_PATH = '/projects/target';
const MAIN_WINDOW = { isDestroyed: () => false };

const NEW_LIBRARY: BoardPromptLibrary = { custom: [{ id: 'ship', name: 'Ship it', body: 'Ship the branch.', icon: 'rocket' }] };

function makeProject(id: string, projectPath: string): Project {
  return { id, name: id, path: projectPath, default_agent: 'claude' } as Project;
}

function setUp(options: { persists?: boolean; overrides?: Record<string, Record<string, unknown> | undefined> } = {}) {
  const projects = [makeProject(ACTIVE_ID, ACTIVE_PATH), makeProject(TARGET_ID, TARGET_PATH)];
  const configManager = {
    loadProjectOverrides: vi.fn((projectPath: string) => options.overrides?.[projectPath]),
    saveProjectOverrides: vi.fn(() => options.persists ?? true),
  };
  const ipcContext = {
    currentProjectId: ACTIVE_ID,
    mainWindow: MAIN_WINDOW,
    projectRepo: { getById: vi.fn((id: string) => projects.find((project) => project.id === id)) },
    configManager,
  } as unknown as IpcContext;
  const context = buildCommandContextForProject(ipcContext, TARGET_ID);
  if (!context) throw new Error('expected a command context for a known project');
  return { context, configManager };
}

describe('buildCommandContextForProject: the saved prompt library', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the named project library, not the active project one', () => {
    const library: BoardPromptLibrary = { custom: [{ id: 'mine', name: 'Mine', body: 'x' }] };
    const { context, configManager } = setUp({ overrides: { [TARGET_PATH]: { boardPrompts: library }, [ACTIVE_PATH]: { boardPrompts: { custom: [] } } } });

    expect(context.getBoardPromptLibrary()).toEqual(library);
    expect(configManager.loadProjectOverrides).toHaveBeenCalledWith(TARGET_PATH);
    expect(configManager.loadProjectOverrides).not.toHaveBeenCalledWith(ACTIVE_PATH);
  });

  it('reads nothing when the project has no overrides file yet', () => {
    const { context } = setUp();

    expect(context.getBoardPromptLibrary()).toBeUndefined();
  });

  it('writes to the named project and keeps every sibling config key', () => {
    const { context, configManager } = setUp({
      overrides: { [TARGET_PATH]: { backlog: { priorities: [] }, boardPrompts: { custom: [] }, stopScript: 'stop.sh' } },
    });

    expect(context.setBoardPromptLibrary(NEW_LIBRARY)).toBe(true);

    expect(configManager.saveProjectOverrides).toHaveBeenCalledTimes(1);
    expect(configManager.saveProjectOverrides).toHaveBeenCalledWith(TARGET_PATH, {
      backlog: { priorities: [] },
      stopScript: 'stop.sh',
      boardPrompts: NEW_LIBRARY,
    });
  });

  it('creates the overrides from the library alone when the project had none', () => {
    const { context, configManager } = setUp();

    context.setBoardPromptLibrary(NEW_LIBRARY);

    expect(configManager.saveProjectOverrides).toHaveBeenCalledWith(TARGET_PATH, { boardPrompts: NEW_LIBRARY });
  });

  it('tells every window to re-read config once the write persisted', () => {
    const { context } = setUp();

    context.setBoardPromptLibrary(NEW_LIBRARY);

    expect(broadcastMock).toHaveBeenCalledTimes(1);
    expect(broadcastMock).toHaveBeenCalledWith(MAIN_WINDOW, IPC.CONFIG_CHANGED);
  });

  it('broadcasts nothing and reports the failure when the write did not persist', () => {
    const { context } = setUp({ persists: false });

    expect(context.setBoardPromptLibrary(NEW_LIBRARY)).toBe(false);

    expect(broadcastMock).not.toHaveBeenCalled();
  });
});
