/**
 * Deleting a project leaves the open board connected to its board files, unless
 * the deleted project is the open one (GitHub #1361).
 *
 * One BoardConfigManager serves the app and is attached to the open project.
 * `cleanupProject` (src/main/ipc/handlers/projects.ts) used to detach it on every
 * delete, so deleting another project cost the open board its watchers and its
 * write-back. A column edit then reached only the database, and the next open
 * applied the old kangentic.json over it.
 *
 * `cleanupProject` and the manager run for real here, over an in-memory SQLite
 * database per project and real board files in a temp folder. What a delete does to
 * sessions, git and the filesystem is mocked, as in project-delete-task-windows.test.ts.
 * The edits go through `attach()` and `writeBack()`, the Column Manager's path.
 * `writeBackForProject()` names its project, so it works on a detached manager too.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

const state = vi.hoisted(() => ({
  existingPaths: new Set<string>(),
  databases: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

// The delete's own filesystem calls. The manager uses node:fs, which stays real.
vi.mock('../../src/main/git/original-fs', () => {
  const missing = (): never => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  return {
    default: {
      existsSync: vi.fn((target: string) => state.existingPaths.has(target)),
      unlinkSync: vi.fn(missing),
      readdirSync: vi.fn(missing),
      readFileSync: vi.fn(missing),
      writeFileSync: vi.fn(),
    },
  };
});

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn((projectId: string) => state.databases.get(projectId)),
  getExistingProjectDb: vi.fn((projectId: string) => state.databases.get(projectId) ?? null),
  closeProjectDb: vi.fn(),
}));

vi.mock('../../src/main/ipc/handlers/project-relocate', () => ({ relocateProject: vi.fn() }));

vi.mock('../../src/main/transition-engine/session-startup', () => ({
  resumeSuspendedSessions: vi.fn(async () => {}),
  autoSpawnTasks: vi.fn(async () => {}),
}));

vi.mock('../../src/main/transition-engine/resource-cleanup', () => ({
  cleanupStaleResourcesAsync: vi.fn(async () => {}),
  sweepAutomationRuns: vi.fn(() => 0),
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    static clearQueue = vi.fn();
  },
}));

vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => false),
  isInsideWorktree: vi.fn(() => false),
  isKangenticWorktree: vi.fn(() => false),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { list: vi.fn(() => []), get: vi.fn(), getOrThrow: vi.fn() },
}));

vi.mock('../../src/main/config/apply-runtime-config', () => ({ applyRuntimeConfig: vi.fn() }));

vi.mock('../../src/main/ipc/helpers', () => ({
  ensureLocalIgnores: vi.fn(async () => {}),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  leftoverSweepOptions: vi.fn(() => ({ stoppingEnabled: () => true, onReport: () => {} })),
}));

vi.mock('../../src/main/ipc/helpers/task-windows', () => ({
  closeTaskWindows: vi.fn(),
  closeProjectTaskWindows: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers/project-entry-search', () => ({ searchProjectEntries: vi.fn() }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));

vi.mock('../../src/main/pr/pr-refresh-scheduler', () => ({
  prRefreshScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/git/git-fetch-scheduler', () => ({
  gitFetchScheduler: { startForProject: vi.fn(), stop: vi.fn() },
}));

vi.mock('../../src/main/retrieval/retrieval-service', () => ({
  retrievalService: { startForProject: vi.fn(), stop: vi.fn(), reconcileEmbedWorker: vi.fn() },
}));

vi.mock('../../src/main/retrieval/retrieval-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/retrieval/retrieval-client')>()),
  retrievalClient: { call: vi.fn(), closeProject: vi.fn(async () => undefined) },
}));

vi.mock('../../src/main/workflows/workflow-project-delete', () => ({ detachProjectFromWorkflows: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-agent')>()),
  endWorkflowAgentsOfProject: vi.fn(async () => {}),
}));
vi.mock('../../src/main/artifacts/design-agent', () => ({ endDesignAgentsOfProject: vi.fn(async () => {}) }));

import { cleanupProject } from '../../src/main/ipc/handlers/projects';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { LOCAL_FILE, TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { BoardConfig } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

const OPEN_PROJECT_ID = 'project-open';
const OTHER_PROJECT_ID = 'project-other';
const OTHER_PROJECT_PATH = path.resolve(path.join('/', 'mock', 'project-delete-open-board'));

/** The write-back's own debounce, plus a margin. */
const WRITE_BACK_WAIT_MS = 600;
/** Past the watcher's poll and debounce, for a machine whose fs.watch says nothing. */
const WATCHER_WAIT = { timeout: 6000, interval: 50 };

function teamFile(): BoardConfig {
  return {
    version: 1,
    columns: [
      { id: 'lane-todo', name: 'To Do', role: 'todo' },
      { id: 'lane-build', name: 'Build' },
      { id: 'lane-done', name: 'Done', role: 'done' },
    ],
    actions: [],
    transitions: [],
  };
}

describe('deleting a project and the open board\'s files', () => {
  const databases: Database.Database[] = [];
  const consoleSpies: Array<{ mockRestore: () => void }> = [];
  const send = vi.fn<(channel: string, ...args: unknown[]) => void>();
  const mainWindow = { isDestroyed: () => false, webContents: { send } } as unknown as IpcContext['mainWindow'];
  let projectDir: string;
  let swimlanes: SwimlaneRepository;
  let manager: BoardConfigManager;
  let context: IpcContext;

  function openDatabase(projectId: string): Database.Database {
    const database = openTestDatabase();
    runProjectMigrations(database);
    databases.push(database);
    state.databases.set(projectId, database);
    return database;
  }

  /** What a project open does with the board files: attach, apply, export. */
  function openBoard(): void {
    manager = new BoardConfigManager({ ephemeral: false });
    manager.attach(OPEN_PROJECT_ID, projectDir, mainWindow);
    manager.applyConfigOnOpen();
    manager.exportFromDb();
  }

  const teamPath = () => path.join(projectDir, TEAM_FILE);
  const localPath = () => path.join(projectDir, LOCAL_FILE);
  const writeJson = (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
  const fileColumnNames = () =>
    (JSON.parse(fs.readFileSync(teamPath(), 'utf-8')) as BoardConfig).columns.map((column) => column.name);
  const boardColumnNames = () => swimlanes.listAll().map((lane) => lane.name);

  /** What the Column Manager's save does: write the rows, then schedule the write-back. */
  function renameBuildAndAddReview(): void {
    swimlanes.update({ id: 'lane-build', name: 'Implement' });
    swimlanes.create({ name: 'Review' });
    manager.writeBack();
  }

  const EDITED_COLUMNS = ['To Do', 'Implement', 'Review', 'Done'];

  beforeEach(() => {
    vi.clearAllMocks();
    consoleSpies.push(
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    );
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'project-delete-open-board-'));
    writeJson(teamPath(), teamFile());
    state.existingPaths.clear();
    state.existingPaths.add(OTHER_PROJECT_PATH);
    swimlanes = new SwimlaneRepository(openDatabase(OPEN_PROJECT_ID));
    openDatabase(OTHER_PROJECT_ID);
  });

  afterEach(() => {
    manager.detach();
    vi.useRealTimers();
    state.databases.clear();
    for (const database of databases.splice(0)) database.close();
    for (const spy of consoleSpies.splice(0)) spy.mockRestore();
    // Retried, because on Windows a just-closed watcher can hold a handle briefly.
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** The app as it is with the project open. Its manager is the one `openBoard` attached. */
  function makeContext(): IpcContext {
    return {
      boardConfigManager: manager,
      sessionManager: {
        closeProjectInPtyHost: vi.fn(async () => undefined),
        removeByTaskId: vi.fn(async () => {}),
        listSessions: vi.fn(() => []),
      },
      currentProjectId: OPEN_PROJECT_ID,
      currentProjectPath: projectDir,
      recoveredProjects: new Set<string>(),
      snapshottedProjects: new Set<string>(),
    } as unknown as IpcContext;
  }

  describe('another project is deleted, then a column is renamed and an empty one added', () => {
    beforeEach(() => {
      // The write-back waits out a debounce. Nothing in the delete runs on a timer.
      vi.useFakeTimers();
      openBoard();
      context = makeContext();
    });

    it('writes both edits to kangentic.json', async () => {
      await cleanupProject(context, OTHER_PROJECT_ID, OTHER_PROJECT_PATH);

      renameBuildAndAddReview();
      vi.advanceTimersByTime(WRITE_BACK_WAIT_MS);

      expect(fileColumnNames()).toEqual(EDITED_COLUMNS);
    });

    it('keeps both edits on the board when the project is opened again', async () => {
      await cleanupProject(context, OTHER_PROJECT_ID, OTHER_PROJECT_PATH);

      renameBuildAndAddReview();
      vi.advanceTimersByTime(WRITE_BACK_WAIT_MS);
      expect(boardColumnNames()).toEqual(EDITED_COLUMNS);

      manager.detach();
      openBoard();

      expect(boardColumnNames()).toEqual(EDITED_COLUMNS);
    });

    it('writes an edit still waiting for its write-back when the delete starts', async () => {
      renameBuildAndAddReview();
      await cleanupProject(context, OTHER_PROJECT_ID, OTHER_PROJECT_PATH);
      vi.advanceTimersByTime(WRITE_BACK_WAIT_MS);

      expect(fileColumnNames()).toEqual(EDITED_COLUMNS);
    });
  });

  describe('another project is deleted, then a board file is edited outside the app', () => {
    beforeEach(() => {
      manager = new BoardConfigManager({ ephemeral: false });
      manager.attach(OPEN_PROJECT_ID, projectDir, mainWindow);
      // No export, because its write would open a one-second window that ignores team-file changes.
      manager.applyConfigOnOpen();
      context = makeContext();
    });

    it('offers a kangentic.json change to the open board', async () => {
      await cleanupProject(context, OTHER_PROJECT_ID, OTHER_PROJECT_PATH);

      const edited = teamFile();
      edited.columns[1].name = 'Renamed outside';
      writeJson(teamPath(), edited);

      await vi.waitFor(
        () => expect(send).toHaveBeenCalledWith(IPC.BOARD_CONFIG_CHANGED, OPEN_PROJECT_ID),
        WATCHER_WAIT,
      );
    }, 10_000);

    it('applies a kangentic.local.json change to the open board', async () => {
      await cleanupProject(context, OTHER_PROJECT_ID, OTHER_PROJECT_PATH);

      writeJson(localPath(), { columns: [{ id: 'lane-build', description: 'only here' }] });

      await vi.waitFor(
        () => expect(send).toHaveBeenCalledWith(IPC.BOARD_CONFIG_LOCAL_APPLIED, OPEN_PROJECT_ID),
        WATCHER_WAIT,
      );
      expect(swimlanes.getById('lane-build')!.description).toBe('only here');
    }, 10_000);
  });

  it('lets go of the board at once when the open project itself is deleted', async () => {
    openBoard();
    context = makeContext();
    expect(manager.exists()).toBe(true);

    const deletion = cleanupProject(context, OPEN_PROJECT_ID, projectDir);
    // Checked before the delete first waits. The board's watchers and any pending write-back
    // must be gone before its files and database are.
    expect(manager.exists()).toBe(false);

    await deletion;
    expect(context.currentProjectId).toBeNull();
  });
});
