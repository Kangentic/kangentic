/**
 * What `project:delete` answers for a remote project's local shell folder.
 *
 * A remote project's folder on this computer is Kangentic's own stand-in, never the user's, so a
 * delete removes it too (`admin.removeShellFolder`). A `.kangentic` that stayed is inside that folder,
 * so the shell folder is not tried again and the answer names the `.kangentic`. An unknown id has
 * nothing to remove and answers with nothing left.
 *
 * What a user loses if this breaks: a deleted remote project's shell folder left on disk with no word
 * of it, a retry that deletes a `.kangentic` another program still holds, or a toast naming the wrong folder.
 *
 * The handler runs for real. The folder removal step (`removeProjectFolder`) is a mock the test
 * answers, so no timer or disk is read. The mock graph follows project-delete-removed-worktrees.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';

const state = vi.hoisted(() => ({
  existingPaths: new Set<string>(),
}));

const removeProjectFolderMock = vi.hoisted(() =>
  vi.fn<(removal: unknown, signal?: AbortSignal) => Promise<{ path: string; reported: boolean } | null>>(async () => null),
);

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
}));

vi.mock('../../src/main/git/original-fs', () => ({
  default: {
    existsSync: vi.fn((target: string) => state.existingPaths.has(target)),
    unlinkSync: vi.fn(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
    readFileSync: vi.fn(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn(() => {
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
    rmSync: vi.fn(),
    promises: {
      lstat: vi.fn(async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); }),
      readlink: vi.fn(async () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); }),
      readdir: vi.fn(async () => []),
      chmod: vi.fn(async () => {}),
      rm: vi.fn(async () => {}),
      rmdir: vi.fn(async () => {}),
    },
  },
}));

// The step that removes `.kangentic`, answered by each test. The tracker stays real.
vi.mock('../../src/main/ipc/helpers/project-folder-removal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/project-folder-removal')>()),
  removeProjectFolder: removeProjectFolderMock,
}));

vi.mock('../../src/main/git/removed-worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/removed-worktrees')>()),
  deleteRemovedWorktreesNow: vi.fn(async () => false),
}));

vi.mock('../../src/main/ipc/helpers/spare-worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/spare-worktrees')>()),
  discardProjectSpares: vi.fn(async () => {}),
}));

vi.mock('../../src/main/git/worktree-links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-links')>()),
  clearWorktreeLinks: vi.fn(async () => true),
}));

vi.mock('../../src/main/agent/shared/git-exclude', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/shared/git-exclude')>()),
  readFileTracking: vi.fn(async () => 'untracked'),
  removeLocalGitExcludeBlock: vi.fn(),
}));

vi.mock('../../src/main/ipc/handlers/project-relocate', () => ({
  relocateProject: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/session-startup', () => ({
  resumeSuspendedSessions: vi.fn(async () => {}),
  autoSpawnTasks: vi.fn(async () => {}),
}));

vi.mock('../../src/main/transition-engine/resource-cleanup', () => ({
  cleanupStaleResourcesAsync: vi.fn(async () => {}),
  sweepAutomationRuns: vi.fn(() => 0),
}));

vi.mock('../../src/main/git/worktree-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-manager')>()),
  WorktreeManager: class {
    static clearQueue = vi.fn();
    withLock = async (job: () => Promise<unknown>) => job();
    removeWorktree = async () => true;
  },
  prepareWorktreeForRemoval: vi.fn(async () => {}),
}));

vi.mock('../../src/main/git/zombie-reaper', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/zombie-reaper')>()),
  describeWorktreeHolders: vi.fn(async () => []),
}));

vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => false),
  isInsideWorktree: vi.fn(() => false),
  isKangenticWorktree: vi.fn(() => false),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    list: vi.fn(() => []),
    get: vi.fn(),
    getOrThrow: vi.fn(),
  },
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
  getExistingProjectDb: vi.fn(() => ({})),
  closeProjectDb: vi.fn(),
}));

vi.mock('../../src/main/config/apply-runtime-config', () => ({
  applyRuntimeConfig: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers', () => ({
  ensureLocalIgnores: vi.fn(async () => {}),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  leftoverSweepOptions: vi.fn(() => ({ stoppingEnabled: () => true, onReport: () => {} })),
}));

vi.mock('../../src/main/ipc/helpers/task-windows', () => ({
  closeTaskWindows: vi.fn(),
  closeProjectTaskWindows: vi.fn(),
}));

vi.mock('../../src/main/ipc/helpers/project-entry-search', () => ({
  searchProjectEntries: vi.fn(),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
}));

vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));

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
  retrievalClient: {
    call: vi.fn(async () => ({ breakdowns: {}, unreadable: [] })),
    closeProject: vi.fn(async () => undefined),
  },
}));

vi.mock('../../src/main/ipc/helpers/tool-breakdown-repair', () => ({
  repairToolBreakdownDurations: vi.fn(async () => ({ completed: true, scanned: 0, repaired: 0, unreadable: 0 })),
}));

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    listAll = () => [];
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = () => [];
    listArchived = () => [];
    countAll = () => 0;
  },
}));

vi.mock('../../src/main/workflows/workflow-project-delete', () => ({
  detachProjectFromWorkflows: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-agent')>()),
  endWorkflowAgentsOfProject: vi.fn(async () => {}),
}));

import { ipcMain } from 'electron';
import { deleteProject, registerProjectHandlers } from '../../src/main/ipc/handlers/projects';
import { IPC, PROJECT_BEING_DELETED_PREFIX } from '../../src/shared/ipc-channels';
import type { ProjectDeleteResult, ProjectFolderLeft } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const PROJECT_ID = 'remote-project-1';
const SHELL_PATH = path.resolve(path.join('/', 'mock', 'remote-shell-folder'));
const KANGENTIC_DIR = path.join(SHELL_PATH, '.kangentic');

const removeShellFolder = vi.fn<(folderPath: string) => Promise<ProjectFolderLeft | null>>(async () => null);
const projectRows = new Set<string>();

function makeContext(options: { remote: boolean }): IpcContext {
  return {
    boardConfigManager: { detach: vi.fn() },
    sessionManager: {
      closeProjectInPtyHost: vi.fn(async () => undefined),
      kill: vi.fn(),
      awaitExit: vi.fn(async () => {}),
      remove: vi.fn(),
      removeByTaskId: vi.fn(async () => {}),
      listSessions: vi.fn(() => []),
    },
    currentProjectId: null,
    currentProjectPath: null,
    recoveredProjects: new Set<string>(),
    snapshottedProjects: new Set<string>(),
    remoteHosting: { admin: { removeShellFolder } },
    projectRepo: {
      getById: vi.fn((id: string) => (projectRows.has(id)
        ? { id, path: SHELL_PATH, remote: options.remote ? { hostId: 'host-1', path: '/home/dev/api' } : null }
        : undefined)),
      delete: vi.fn((id: string) => { projectRows.delete(id); }),
      list: vi.fn(() => []),
    },
  } as unknown as IpcContext;
}

/** Run the delete the way the renderer asks for it, through the registered handler. */
function requestDelete(context: IpcContext, projectId: string = PROJECT_ID): Promise<ProjectDeleteResult> {
  registerProjectHandlers(context);
  const registration = vi.mocked(ipcMain.handle).mock.calls.findLast(([channel]) => channel === IPC.PROJECT_DELETE);
  if (!registration) throw new Error('project:delete was not registered');
  return Promise.resolve(registration[1]({} as Electron.IpcMainInvokeEvent, projectId));
}

const consoleSpies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  state.existingPaths.clear();
  state.existingPaths.add(SHELL_PATH);
  state.existingPaths.add(KANGENTIC_DIR);
  projectRows.clear();
  projectRows.add(PROJECT_ID);
  removeProjectFolderMock.mockReset();
  removeProjectFolderMock.mockResolvedValue(null);
  removeShellFolder.mockReset();
  removeShellFolder.mockResolvedValue(null);
  consoleSpies.push(
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  );
});

afterEach(() => {
  for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

describe('project:delete answers for a remote project\'s shell folder', () => {
  it('answers with nothing left for an id no project has, and removes nothing', async () => {
    const context = makeContext({ remote: true });

    await expect(requestDelete(context, 'no-such-project')).resolves.toEqual({ folderLeft: null });

    expect(removeProjectFolderMock).not.toHaveBeenCalled();
    expect(removeShellFolder).not.toHaveBeenCalled();
  });

  it('never removes the shell folder when its .kangentic stayed, and names that folder', async () => {
    const stayed = { path: KANGENTIC_DIR, reported: true };
    removeProjectFolderMock.mockResolvedValue(stayed);

    await expect(requestDelete(makeContext({ remote: true }))).resolves.toEqual({ folderLeft: stayed });

    expect(removeShellFolder).not.toHaveBeenCalled();
  });

  it('removes the shell folder once .kangentic went, and answers with the shell folder that stayed', async () => {
    const stayed = { path: SHELL_PATH, reported: false };
    removeShellFolder.mockResolvedValue(stayed);

    await expect(requestDelete(makeContext({ remote: true }))).resolves.toEqual({ folderLeft: stayed });

    expect(removeShellFolder).toHaveBeenCalledTimes(1);
    expect(removeShellFolder).toHaveBeenCalledWith(SHELL_PATH);
  });

  it('removes the shell folder once .kangentic went, and answers with nothing left when it went too', async () => {
    removeShellFolder.mockResolvedValue(null);

    await expect(requestDelete(makeContext({ remote: true }))).resolves.toEqual({ folderLeft: null });

    expect(removeShellFolder).toHaveBeenCalledWith(SHELL_PATH);
  });

  it('runs one delete for two that overlap, and refuses to open the project meanwhile', async () => {
    let finishRemoval: (left: ProjectFolderLeft | null) => void = () => {};
    removeProjectFolderMock.mockImplementation(() => new Promise((resolve) => { finishRemoval = resolve; }));
    const context = makeContext({ remote: false });
    const listed: boolean[] = [];

    const byAgent = deleteProject(context, PROJECT_ID, () => listed.push(projectRows.has(PROJECT_ID)));
    const byUser = requestDelete(context);
    const open = vi.mocked(ipcMain.handle).mock.calls.findLast(([channel]) => channel === IPC.PROJECT_OPEN)![1];
    // The row is still there while the delete stops the project's sessions.
    expect(projectRows.has(PROJECT_ID)).toBe(true);
    await expect(open({} as Electron.IpcMainInvokeEvent, PROJECT_ID)).rejects.toThrow(PROJECT_BEING_DELETED_PREFIX);

    // Told once the row is gone, while the folder's removal still waits.
    await vi.waitFor(() => expect(removeProjectFolderMock).toHaveBeenCalled());
    expect(listed).toEqual([false]);
    finishRemoval(null);

    await expect(Promise.all([byAgent, byUser])).resolves.toEqual([{ folderLeft: null }, { folderLeft: null }]);
    expect(removeProjectFolderMock).toHaveBeenCalledTimes(1);
  });

  it('leaves a local project\'s folder alone: no shell folder removal runs', async () => {
    await expect(requestDelete(makeContext({ remote: false }))).resolves.toEqual({ folderLeft: null });

    expect(removeShellFolder).not.toHaveBeenCalled();
  });
});
