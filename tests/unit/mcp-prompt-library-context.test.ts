/**
 * A project's saved prompts as the MCP command context reads and writes them
 * (`getBoardPromptFiles` / `applyBoardPromptChange` in
 * src/main/agent/mcp-project-context.ts, over src/main/board-prompts/prompt-store.ts).
 *
 * What a user loses without this: an agent that saves a prompt "to project B"
 * writes it into the project on screen, saves a Team prompt into the Personal
 * file, loses prompts saved before #1403, or tells the user the prompt is saved
 * while the Prompts menu never refreshes (or refreshes for a write that never
 * reached disk). The prompt store and the rules run for real; only the two board
 * files and the old settings file are in-memory stand-ins.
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
import type { BoardPromptEntry } from '../../src/shared/board/board-prompts';
import type { Project } from '../../src/shared/types';

const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
const TARGET_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVE_PATH = '/projects/active';
const TARGET_PATH = '/projects/target';
const MAIN_WINDOW = { isDestroyed: () => false };

const NEW_PROMPT = { id: 'ship', name: 'Ship it', body: 'Ship the branch.', icon: 'rocket' };

function makeProject(id: string, projectPath: string): Project {
  return { id, name: id, path: projectPath, default_agent: 'claude' } as Project;
}

interface BoardFiles { team: BoardPromptEntry[]; local: BoardPromptEntry[] | undefined }

function setUp(options: { files?: Record<string, BoardFiles>; overrides?: Record<string, Record<string, unknown> | undefined> } = {}) {
  const projects = [makeProject(ACTIVE_ID, ACTIVE_PATH), makeProject(TARGET_ID, TARGET_PATH)];
  const files = options.files ?? {};
  const boardConfigManager = {
    getPromptEntriesForPath: vi.fn((projectPath: string) => files[projectPath] ?? { team: [], local: undefined }),
    setPrompts: vi.fn((entries: BoardPromptEntry[], target: 'team' | 'local', projectPath: string) => {
      const current = files[projectPath] ?? { team: [], local: undefined };
      files[projectPath] = { ...current, [target]: entries };
    }),
  };
  const configManager = {
    loadProjectOverrides: vi.fn((projectPath: string) => options.overrides?.[projectPath] ?? null),
    saveProjectOverrides: vi.fn(() => true),
  };
  const ipcContext = {
    currentProjectId: ACTIVE_ID,
    mainWindow: MAIN_WINDOW,
    projectRepo: { getById: vi.fn((id: string) => projects.find((project) => project.id === id)) },
    boardConfigManager,
    configManager,
  } as unknown as IpcContext;
  const context = buildCommandContextForProject(ipcContext, TARGET_ID);
  if (!context || !context.getBoardPromptFiles || !context.applyBoardPromptChange) throw new Error('expected a prompt-capable command context');
  return { context, boardConfigManager, configManager, files };
}

describe('buildCommandContextForProject: the saved prompts', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reads the named project files, not the active project ones', () => {
    const mine: BoardPromptEntry = { id: 'mine', name: 'Mine', message: 'x' };
    const { context, boardConfigManager } = setUp({ files: {
      [TARGET_PATH]: { team: [mine], local: [] },
      [ACTIVE_PATH]: { team: [], local: [] },
    } });

    expect(context.getBoardPromptFiles?.()).toEqual({ team: [mine], local: [] });
    expect(boardConfigManager.getPromptEntriesForPath).toHaveBeenCalledWith(TARGET_PATH);
    expect(boardConfigManager.getPromptEntriesForPath).not.toHaveBeenCalledWith(ACTIVE_PATH);
  });

  it('reads the pre-#1403 settings as Personal prompts while the Personal file has no prompts key', () => {
    const { context, boardConfigManager, configManager } = setUp({ overrides: { [TARGET_PATH]: { boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Saved before', icon: 'rocket' }] } } } });

    const files = context.getBoardPromptFiles?.();
    expect(files?.team).toEqual([]);
    expect(files?.local?.[0]).toEqual({ id: 'old', name: 'Old', icon: 'rocket', message: 'Saved before' });
    // A read never writes: the move happens on the first edit only.
    expect(boardConfigManager.setPrompts).not.toHaveBeenCalled();
    expect(configManager.saveProjectOverrides).not.toHaveBeenCalled();
  });

  it('writes a Team prompt to the Team file of the named project and tells every window', () => {
    const { context, boardConfigManager } = setUp();

    const result = context.applyBoardPromptChange?.({ kind: 'create', prompt: NEW_PROMPT, scope: 'team' });

    expect(result?.ok).toBe(true);
    expect(boardConfigManager.setPrompts).toHaveBeenCalledTimes(1);
    expect(boardConfigManager.setPrompts).toHaveBeenCalledWith(
      [{ id: 'ship', name: 'Ship it', icon: 'rocket', message: 'Ship the branch.' }], 'team', TARGET_PATH,
    );
    expect(broadcastMock).toHaveBeenCalledTimes(1);
    expect(broadcastMock).toHaveBeenCalledWith(MAIN_WINDOW, IPC.BOARD_CONFIG_PROMPTS_CHANGED, TARGET_PATH);
  });

  it('writes a Personal prompt to the Personal file and leaves the Team file alone', () => {
    const { context, boardConfigManager } = setUp({ files: { [TARGET_PATH]: { team: [], local: [] } } });

    context.applyBoardPromptChange?.({ kind: 'create', prompt: NEW_PROMPT, scope: 'personal' });

    expect(boardConfigManager.setPrompts).toHaveBeenCalledTimes(1);
    expect(boardConfigManager.setPrompts.mock.calls[0][1]).toBe('local');
  });

  it('moves the old settings into the Personal file on the first edit and clears the old key, keeping the other settings', () => {
    const { context, boardConfigManager, configManager } = setUp({ overrides: { [TARGET_PATH]: {
      stopScript: 'stop.sh',
      boardPrompts: { custom: [{ id: 'old', name: 'Old', body: 'Saved before', icon: 'rocket' }] },
    } } });

    context.applyBoardPromptChange?.({ kind: 'create', prompt: NEW_PROMPT, scope: 'personal' });

    const localWrite = boardConfigManager.setPrompts.mock.calls.find((call) => call[1] === 'local');
    expect((localWrite?.[0] as Array<{ name?: string }>).map((entry) => entry.name)).toContain('Old');
    expect(configManager.saveProjectOverrides).toHaveBeenCalledWith(TARGET_PATH, { stopScript: 'stop.sh' });

    // The Personal file now has a prompts key, so a later read takes it and does
    // not convert the old settings again, even though this stand-in still holds
    // the old key: a second conversion would drop the prompt just saved.
    const names = (context.getBoardPromptFiles?.().local ?? []).map((entry) => ('name' in entry ? entry.name : undefined));
    expect(names.filter((name) => name === 'Old')).toHaveLength(1);
    expect(names).toContain('Ship it');
  });

  it('writes and broadcasts nothing when the change is refused', () => {
    const { context, boardConfigManager } = setUp();

    const result = context.applyBoardPromptChange?.({ kind: 'delete', id: 'no-such-prompt' });

    expect(result).toEqual({ ok: false, reason: 'stale' });
    expect(boardConfigManager.setPrompts).not.toHaveBeenCalled();
    expect(broadcastMock).not.toHaveBeenCalled();
  });
});
