/**
 * Deleting a project removes the worktrees a Done move set aside before it
 * removes `<project>/.kangentic/`. `cleanupProject`
 * (src/main/ipc/handlers/projects.ts) returns the folder removal as its last
 * step. That removal awaits `deleteRemovedWorktreesNow`
 * (src/main/git/removed-worktrees.ts) first, so a copy whose link would not
 * come out keeps the whole folder. The local `cleanupProject` below runs both.
 *
 * A `.kangentic/` another program holds is retried for 30 seconds without
 * blocking main, and the answer names a folder that stayed (Sentry DESKTOP-86).
 *
 * `cleanupProject` runs for real here, with every collaborator mocked. The
 * deleter's mock holds its promise open on a gate the test controls, so the
 * ORDER is read without a timer:
 *
 *   - while the gate is shut, the `.kangentic` removal must not have started;
 *   - once the gate opens, the removal follows the deleter's completion.
 *
 * A dropped `await` runs the removal in the same tick the deleter is called, so
 * it shows up while the gate is still shut. A call moved below the removal, or
 * deleted, fails the order and the called-with assertions.
 *
 * A project path that is itself a git worktree (`isInsideWorktree`) keeps its
 * `.kangentic/` and never has removed worktrees of its own, so nothing is
 * deleted there.
 *
 * The same function discards the project's spare worktrees
 * (`discardProjectSpares`, src/main/ipc/helpers/spare-worktrees.ts) inside its
 * git block: after every task worktree is detached, with no task list (the
 * project's rows are going, so no spare folder counts as named), and awaited
 * before the `.kangentic/` removal that would otherwise follow a spare's
 * pnpm links out of the project. The seam is mocked the same gated way.
 *
 * Harness: the mock graph follows project-delete-task-windows.test.ts, which
 * drives the same function.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';

const { callOrder, state } = vi.hoisted(() => ({
  callOrder: [] as string[],
  state: {
    existingPaths: new Set<string>(),
    /** Text `readFileSync` returns, by path. */
    fileContents: new Map<string, string>(),
    /** The project's board tasks, as the repository lists them. */
    tasks: [] as Array<{ id: string; worktree_path: string | null; session_id: string | null }>,
    /** Folders under `.kangentic/worktrees` that no board task names. */
    unlistedWorktrees: [] as string[],
    /** The options each worktree removal was called with, by worktree path. */
    removalOptions: new Map<string, unknown>(),
    /** Paths another program holds: a removal of one throws EPERM until this time on the clock. */
    heldUntil: new Map<string, number>(),
    /** Directories `readdirSync` lists as empty. */
    emptyDirectories: new Set<string>(),
  },
}));

/** What Windows answers when a path another program holds is removed. */
function throwIfHeld(target: string): void {
  if (Date.now() >= (state.heldUntil.get(target) ?? 0)) return;
  throw Object.assign(new Error(`EPERM: operation not permitted, rmdir '${target}'`), { code: 'EPERM', syscall: 'rmdir' });
}

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError,
}));

const deleteRemovedWorktreesNowMock = vi.hoisted(() =>
  vi.fn<(projectPath: string) => Promise<void>>(async () => {}),
);

const readFileTrackingMock = vi.hoisted(() =>
  vi.fn<(cwd: string, relativePath: string) => Promise<'tracked' | 'untracked' | 'unknown'>>(async () => 'untracked'),
);

const removeLocalGitExcludeBlockMock = vi.hoisted(() =>
  vi.fn<(directory: string, marker: string, patterns: string[]) => void>(() => {}),
);

// What git says about kangentic.json, the gate in front of its unlink, and a
// recorder for the exclude cleanup (a no-op here, since /mock holds no repo).
// The rest of the module stays real.
vi.mock('../../src/main/agent/shared/git-exclude', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/agent/shared/git-exclude')>()),
  readFileTracking: readFileTrackingMock,
  removeLocalGitExcludeBlock: removeLocalGitExcludeBlockMock,
}));

const discardProjectSparesMock = vi.hoisted(() =>
  vi.fn<(context: unknown, projectPath: string, tasks: unknown) => Promise<void>>(async () => {}),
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
    // File contents by path, so the project's tracked .gitignore can be given
    // text the retired cleanup would have filtered and rewritten.
    readFileSync: vi.fn((target: string) => {
      const content = state.fileContents.get(target);
      if (content === undefined) {
        const error = new Error('ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      }
      return content;
    }),
    writeFileSync: vi.fn(),
    // No `.claude/` directory unless a test lists one: step 4 skips its removal.
    readdirSync: vi.fn((target: string) => {
      if (state.emptyDirectories.has(target)) return [];
      if (target.endsWith('worktrees')) return state.unlistedWorktrees;
      const error = new Error('ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }),
    // Nothing in a project delete may call it: a blocking removal held main for two seconds.
    rmSync: vi.fn(),
    // Every path in `existingPaths` is an empty directory to the async calls. Each
    // directory that goes through `rmdir` is recorded.
    promises: {
      lstat: vi.fn(async (target: string) => {
        if (!state.existingPaths.has(target)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return { isSymbolicLink: () => false, isDirectory: () => true, mode: 0o777 };
      }),
      readlink: vi.fn(async () => { throw Object.assign(new Error('EINVAL'), { code: 'EINVAL' }); }),
      readdir: vi.fn(async () => []),
      chmod: vi.fn(async () => {}),
      rm: vi.fn(async (target: string) => { state.existingPaths.delete(target); }),
      rmdir: vi.fn(async (target: string) => {
        throwIfHeld(target);
        state.existingPaths.delete(target);
        callOrder.push(`remove:${target}`);
      }),
    },
  },
}));

// The seam under test. The rest of the module stays real, since other modules
// in the graph import its other exports.
vi.mock('../../src/main/git/removed-worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/removed-worktrees')>()),
  deleteRemovedWorktreesNow: deleteRemovedWorktreesNowMock,
}));

// The spare worktrees seam. The rest of the module stays real, since other
// modules in the graph import its other exports.
vi.mock('../../src/main/ipc/helpers/spare-worktrees', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/spare-worktrees')>()),
  discardProjectSpares: discardProjectSparesMock,
}));

// Only a folder no task names is recorded, so the per-task removals' own calls
// stay out of callOrder.
vi.mock('../../src/main/git/worktree-links', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-links')>()),
  clearWorktreeLinks: vi.fn(async (target: string) => {
    if (state.unlistedWorktrees.some((folder) => target.endsWith(folder))) callOrder.push(`clearWorktreeLinks:${target}`);
    return true;
  }),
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

// The queue runs a job at once and records the worktree removal, so the spare
// discard's position among the per-task removals can be read from callOrder.
vi.mock('../../src/main/git/worktree-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-manager')>()),
  WorktreeManager: class {
    static clearQueue = vi.fn();
    withLock = async (job: () => Promise<unknown>) => job();
    removeWorktree = async (worktreePath: string, options?: unknown) => {
      callOrder.push(`removeWorktree:${worktreePath}`);
      state.removalOptions.set(worktreePath, options);
      return true;
    };
  },
  prepareWorktreeForRemoval: vi.fn(async (worktreePath: string) => {
    callOrder.push(`prepare:${worktreePath}`);
  }),
}));

// A real scan lists this computer's processes.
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
    list = () => [];
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = () => state.tasks;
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
import { cleanupProject as cleanupProjectSteps, openProjectByPath, registerProjectHandlers } from '../../src/main/ipc/handlers/projects';
import { settleProjectDeletion, trackProjectDeletion } from '../../src/main/ipc/helpers/project-folder-removal';
import { createProjectFromInput, registerLocalProject } from '../../src/main/ipc/helpers/project-create';
import { describeWorktreeHolders } from '../../src/main/git/zombie-reaper';
import { isShuttingDown } from '../../src/main/shutdown-state';
import { IPC } from '../../src/shared/ipc-channels';
import type { ProjectDeleteResult, ProjectFolderLeft } from '../../src/shared/types';
import { reportedFailures } from './helpers/reported-failures';
import { clearWorktreeLinks } from '../../src/main/git/worktree-links';
import { isGitRepo, isInsideWorktree } from '../../src/main/git/git-checks';
import originalFs from '../../src/main/git/original-fs';
import { prepareWorktreeForRemoval } from '../../src/main/git/worktree-manager';
import { reapTaskLeftovers } from '../../src/main/ipc/helpers';
import { PROJECT_EXCLUDE_MARKER, PROJECT_EXCLUDE_PATTERNS } from '../../src/main/ipc/helpers/project-setup';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const PROJECT_ID = 'project-1';
const PROJECT_PATH = path.resolve(path.join('/', 'mock', 'project-delete-removed-worktrees'));
const KANGENTIC_DIR = path.join(PROJECT_PATH, '.kangentic');
const KANGENTIC_REMOVAL = `remove:${KANGENTIC_DIR}`;

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveFn) => { resolve = resolveFn; });
  return { promise, resolve };
}

function makeContext(): IpcContext {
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
  } as unknown as IpcContext;
}

/** The whole delete of a project's files: every step, then the folder removal it hands back. */
async function cleanupProject(context: IpcContext, projectId: string, projectPath: string): Promise<ProjectFolderLeft | null> {
  const removeFolder = await cleanupProjectSteps(context, projectId, projectPath);
  return removeFolder();
}

const consoleSpies: Array<{ mockRestore: () => void }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  callOrder.length = 0;
  state.existingPaths.clear();
  state.fileContents.clear();
  state.tasks = [];
  state.unlistedWorktrees = [];
  state.removalOptions.clear();
  state.heldUntil.clear();
  state.emptyDirectories.clear();
  // The project folder and its `.kangentic/` both exist, so the folder removal has something to remove.
  state.existingPaths.add(PROJECT_PATH);
  state.existingPaths.add(KANGENTIC_DIR);
  // clearAllMocks keeps implementations, so a gated one from a test would leak.
  deleteRemovedWorktreesNowMock.mockReset();
  deleteRemovedWorktreesNowMock.mockImplementation(async () => {});
  discardProjectSparesMock.mockReset();
  discardProjectSparesMock.mockImplementation(async () => {});
  vi.mocked(isInsideWorktree).mockReturnValue(false);
  vi.mocked(isGitRepo).mockReturnValue(false);
  consoleSpies.push(
    vi.spyOn(console, 'log').mockImplementation(() => {}),
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'error').mockImplementation(() => {}),
  );
});

afterEach(() => {
  for (const spy of consoleSpies.splice(0)) spy.mockRestore();
});

describe('cleanupProject deletes the removed worktrees before it removes .kangentic', () => {
  it('awaits deleteRemovedWorktreesNow for the project path, and only then removes .kangentic', async () => {
    const deleteReached = createDeferred();
    const deleteGate = createDeferred();
    deleteRemovedWorktreesNowMock.mockImplementation(async () => {
      callOrder.push('deleteRemovedWorktreesNow');
      deleteReached.resolve();
      await deleteGate.promise;
      callOrder.push('deleteRemovedWorktreesNow:done');
    });

    const cleanup = cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);
    // Raced against the cleanup itself so that a removed call fails the
    // assertions below instead of hanging here until the test timeout.
    await Promise.race([deleteReached.promise, cleanup]);

    // The deleter is running and its gate is shut: the removal has not started.
    expect(deleteRemovedWorktreesNowMock).toHaveBeenCalledTimes(1);
    expect(deleteRemovedWorktreesNowMock).toHaveBeenCalledWith(PROJECT_PATH);
    expect(callOrder).toEqual(['deleteRemovedWorktreesNow']);

    deleteGate.resolve();
    await cleanup;

    expect(callOrder).toEqual([
      'deleteRemovedWorktreesNow',
      'deleteRemovedWorktreesNow:done',
      KANGENTIC_REMOVAL,
    ]);
  });

  it('does not delete removed worktrees, and leaves .kangentic alone, when the project path is itself a worktree', async () => {
    vi.mocked(isInsideWorktree).mockReturnValue(true);

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(vi.mocked(isInsideWorktree)).toHaveBeenCalledWith(PROJECT_PATH);
    expect(deleteRemovedWorktreesNowMock).not.toHaveBeenCalled();
    // The same fixture removes `.kangentic` in the test above, so this is the
    // worktree guard at work and not a missing directory.
    expect(callOrder).not.toContain(KANGENTIC_REMOVAL);
  });
});

describe('cleanupProject clears the links of a worktree no board task names', () => {
  it('before .kangentic is removed', async () => {
    const worktreesDir = path.join(KANGENTIC_DIR, 'worktrees');
    state.existingPaths.add(worktreesDir);
    state.unlistedWorktrees = ['archived-task'];

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(callOrder).toEqual([
      `clearWorktreeLinks:${path.join(worktreesDir, 'archived-task')}`,
      KANGENTIC_REMOVAL,
    ]);
  });

  it('leaves .kangentic in place when a link will not come out', async () => {
    state.existingPaths.add(path.join(KANGENTIC_DIR, 'worktrees'));
    state.unlistedWorktrees = ['archived-task'];
    vi.mocked(clearWorktreeLinks).mockResolvedValueOnce(false);

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(callOrder).not.toContain(KANGENTIC_REMOVAL);
  });
});

describe('project:delete keeps trying a .kangentic folder another program holds', () => {
  const projectRows = new Set<string>();

  function makeDeleteContext(): IpcContext {
    return {
      ...makeContext(),
      projectRepo: {
        getById: vi.fn((id: string) => (projectRows.has(id) ? { id, path: PROJECT_PATH, remote: null } : undefined)),
        delete: vi.fn((id: string) => { projectRows.delete(id); }),
        list: vi.fn(() => []),
      },
    } as unknown as IpcContext;
  }

  /** Run the delete the way the renderer asks for it, through the registered handler. */
  function requestDelete(context: IpcContext = makeDeleteContext()): Promise<ProjectDeleteResult> {
    registerProjectHandlers(context);
    const registration = vi.mocked(ipcMain.handle).mock.calls.findLast(([channel]) => channel === IPC.PROJECT_DELETE);
    if (!registration) throw new Error('project:delete was not registered');
    return Promise.resolve(registration[1]({} as Electron.IpcMainInvokeEvent, PROJECT_ID));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(isShuttingDown).mockReturnValue(false);
    reportHandledError.mockReset();
    projectRows.clear();
    projectRows.add(PROJECT_ID);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('removes a folder let go after 3 seconds, and reports nothing', async () => {
    state.heldUntil.set(KANGENTIC_DIR, Date.now() + 3_000);

    const answer = requestDelete();
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(answer).resolves.toEqual({ folderLeft: null });
    expect(state.existingPaths.has(KANGENTIC_DIR)).toBe(false);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('names a folder that is never let go, reports it once, and still drops the project', async () => {
    state.heldUntil.set(KANGENTIC_DIR, Number.POSITIVE_INFINITY);
    reportHandledError.mockReturnValue(true);
    vi.stubEnv('NODE_ENV', 'production');
    vi.mocked(describeWorktreeHolders).mockResolvedValueOnce([{ pid: 4242, commandLine: 'editor', fromKangentic: false }]);
    vi.mocked(reapTaskLeftovers).mockResolvedValueOnce({ tasksLeftRunningInWorktree: new Set(['task-1']) });

    const answer = requestDelete();
    await vi.advanceTimersByTimeAsync(5_000);
    // The row is gone long before the wait ends, so no list read brings the project back.
    expect(projectRows.has(PROJECT_ID)).toBe(false);
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(answer).resolves.toEqual({ folderLeft: { path: KANGENTIC_DIR, reported: true } });
    const reports = reportedFailures(reportHandledError);
    expect(reports).toHaveLength(1);
    expect(reports[0].tags).toMatchObject({
      area: 'projects',
      step: 'delete_kangentic_folder',
      ran_for: '5-30s',
      holder_tree: 'outside',
      reap_left_running: 'yes',
    });
    // The errno itself, not the wrapper of the retries, so the event keeps its issue.
    expect(reports[0].fingerprint).toEqual(['handled-env', 'Error', 'EPERM']);
  });

  it('leaves main free between tries, and never deletes a folder with a blocking call', async () => {
    const claudeDir = path.join(PROJECT_PATH, '.claude');
    state.existingPaths.add(claudeDir);
    state.emptyDirectories.add(claudeDir);
    state.heldUntil.set(KANGENTIC_DIR, Number.POSITIVE_INFINITY);
    let ticksWhileWaiting = 0;
    const otherWork = setInterval(() => { ticksWhileWaiting += 1; }, 100);

    const answer = requestDelete();
    await vi.advanceTimersByTimeAsync(20_000);
    clearInterval(otherWork);

    expect(ticksWhileWaiting).toBe(200);
    expect(vi.mocked(originalFs.rmSync)).not.toHaveBeenCalled();
    expect(vi.mocked(originalFs.promises.rm)).toHaveBeenCalledWith(claudeDir, expect.anything());
    await vi.advanceTimersByTimeAsync(20_000);
    await answer;
  });

  it('stops trying when the folder is added again, and says nothing', async () => {
    state.heldUntil.set(KANGENTIC_DIR, Number.POSITIVE_INFINITY);
    const answer = requestDelete();
    await vi.advanceTimersByTimeAsync(5_000);

    let settled = false;
    const settling = settleProjectDeletion(PROJECT_PATH).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(settled).toBe(true);
    await settling;
    await expect(answer).resolves.toEqual({ folderLeft: null });
    expect(reportHandledError).not.toHaveBeenCalled();
    // The new project's files are in there now.
    state.heldUntil.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.existingPaths.has(KANGENTIC_DIR)).toBe(true);
  });

  it('gives up without a report when the app quits meanwhile', async () => {
    state.heldUntil.set(KANGENTIC_DIR, Number.POSITIVE_INFINITY);
    const answer = requestDelete();
    await vi.advanceTimersByTimeAsync(5_000);

    vi.mocked(isShuttingDown).mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(40_000);

    await expect(answer).resolves.toEqual({ folderLeft: null });
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('names a folder it kept because a link inside would not come out', async () => {
    state.existingPaths.add(path.join(KANGENTIC_DIR, 'worktrees'));
    state.unlistedWorktrees = ['archived-task'];
    vi.mocked(clearWorktreeLinks).mockResolvedValueOnce(false);

    await expect(requestDelete()).resolves.toEqual({ folderLeft: { path: KANGENTIC_DIR, reported: false } });

    expect(callOrder).not.toContain(KANGENTIC_REMOVAL);
  });
});

describe('cleanupProject discards the project spare worktrees', () => {
  const TASK_WORKTREE = path.join(KANGENTIC_DIR, 'worktrees', 'task-one');

  it('awaits discardProjectSpares with no task list, after the task worktrees are detached and before .kangentic is removed', async () => {
    vi.mocked(isGitRepo).mockReturnValue(true);
    state.existingPaths.add(TASK_WORKTREE);
    state.tasks = [{ id: 'task-1', worktree_path: TASK_WORKTREE, session_id: null }];
    const discardReached = createDeferred();
    const discardGate = createDeferred();
    discardProjectSparesMock.mockImplementation(async () => {
      callOrder.push('discardProjectSpares');
      discardReached.resolve();
      await discardGate.promise;
      callOrder.push('discardProjectSpares:done');
    });
    const context = makeContext();

    const cleanup = cleanupProject(context, PROJECT_ID, PROJECT_PATH);
    // Raced against the cleanup itself so that a removed call fails the
    // assertions below instead of hanging here until the test timeout.
    await Promise.race([discardReached.promise, cleanup]);
    // Several awaits stand between the discard and the .kangentic removal (the
    // retrieval worker and pty host closes), so a dropped await on the discard
    // would not show until they have run. Every collaborator here resolves in
    // microtasks, so one macrotask turn drains them all and nothing real is
    // waited for: with the await in place the cleanup is parked on the shut
    // gate instead.
    await new Promise<void>((resolve) => setImmediate(resolve));

    // The discard is running and its gate is shut: it came after the task's
    // worktree was prepared and removed, and nothing past it has started.
    expect(discardProjectSparesMock).toHaveBeenCalledTimes(1);
    // A null task list is the delete: the rows are going, so every spare folder
    // is discarded. A real list here would keep the spares a task names.
    expect(discardProjectSparesMock).toHaveBeenCalledWith(context, PROJECT_PATH, null);
    expect(deleteRemovedWorktreesNowMock).not.toHaveBeenCalled();
    expect(callOrder).toEqual([
      `prepare:${TASK_WORKTREE}`,
      `removeWorktree:${TASK_WORKTREE}`,
      'discardProjectSpares',
    ]);

    discardGate.resolve();
    await cleanup;

    expect(callOrder).toEqual([
      `prepare:${TASK_WORKTREE}`,
      `removeWorktree:${TASK_WORKTREE}`,
      'discardProjectSpares',
      'discardProjectSpares:done',
      KANGENTIC_REMOVAL,
    ]);
    expect(deleteRemovedWorktreesNowMock).toHaveBeenCalledWith(PROJECT_PATH);
  });

  it('still discards the spares when a task worktree cannot be detached', async () => {
    vi.mocked(isGitRepo).mockReturnValue(true);
    state.existingPaths.add(TASK_WORKTREE);
    state.tasks = [{ id: 'task-1', worktree_path: TASK_WORKTREE, session_id: null }];
    vi.mocked(prepareWorktreeForRemoval).mockRejectedValueOnce(new Error('worktree is locked'));

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(discardProjectSparesMock).toHaveBeenCalledTimes(1);
    expect(discardProjectSparesMock).toHaveBeenCalledWith(expect.anything(), PROJECT_PATH, null);
  });

  it('removes each task worktree as project_delete, flagging reapLeftRunning only for the task the reap left a process in', async () => {
    const firstWorktree = path.join(KANGENTIC_DIR, 'worktrees', 'task-one');
    const secondWorktree = path.join(KANGENTIC_DIR, 'worktrees', 'task-two');
    vi.mocked(isGitRepo).mockReturnValue(true);
    state.existingPaths.add(firstWorktree);
    state.existingPaths.add(secondWorktree);
    state.tasks = [
      { id: 'task-1', worktree_path: firstWorktree, session_id: null },
      { id: 'task-2', worktree_path: secondWorktree, session_id: null },
    ];
    vi.mocked(reapTaskLeftovers).mockResolvedValueOnce({ tasksLeftRunningInWorktree: new Set(['task-1']) });

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(state.removalOptions.get(firstWorktree)).toEqual({ owner: { id: 'task-1', branch: null }, caller: 'project_delete', reapLeftRunning: true });
    expect(state.removalOptions.get(secondWorktree)).toEqual({ owner: { id: 'task-2', branch: null }, caller: 'project_delete', reapLeftRunning: false });
  });

  it('discards nothing for a folder that is not a git repository, which has no worktrees to hold spares', async () => {
    vi.mocked(isGitRepo).mockReturnValue(false);

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(vi.mocked(isGitRepo)).toHaveBeenCalledWith(PROJECT_PATH);
    expect(discardProjectSparesMock).not.toHaveBeenCalled();
    // The rest of the delete still ran.
    expect(callOrder).toContain(KANGENTIC_REMOVAL);
  });
});

describe('cleanupProject removes its exclude block and leaves the tracked .gitignore alone', () => {
  const GITIGNORE_PATH = path.join(PROJECT_PATH, '.gitignore');
  const TEAM_FILE = path.join(PROJECT_PATH, 'kangentic.json');

  it('removes Kangentic\'s block from .git/info/exclude once, for the project path', async () => {
    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(removeLocalGitExcludeBlockMock).toHaveBeenCalledTimes(1);
    expect(removeLocalGitExcludeBlockMock).toHaveBeenCalledWith(
      PROJECT_PATH,
      PROJECT_EXCLUDE_MARKER,
      PROJECT_EXCLUDE_PATTERNS,
    );
  });

  it('touches neither the exclude file nor kangentic.json when the project path is itself a worktree', async () => {
    vi.mocked(isInsideWorktree).mockReturnValue(true);
    state.existingPaths.add(TEAM_FILE);

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(removeLocalGitExcludeBlockMock).not.toHaveBeenCalled();
    expect(readFileTrackingMock).not.toHaveBeenCalled();
    const unlinkedPaths = vi.mocked(originalFs.unlinkSync).mock.calls.map(([target]) => String(target));
    expect(unlinkedPaths).not.toContain(TEAM_FILE);
    // The DB files are removed whatever the project is, so only the project's own files count.
    expect(unlinkedPaths.filter((target) => target.startsWith(PROJECT_PATH))).toEqual([]);
  });

  it('never reads, rewrites or deletes the tracked .gitignore, even one holding a .kangentic/ line', async () => {
    // The retired cleanup read this file, dropped the .kangentic lines and
    // rewrote it (or unlinked it when nothing was left). The mocks let that
    // path run, so the absence of a write below is not vacuous.
    state.existingPaths.add(GITIGNORE_PATH);
    state.fileContents.set(GITIGNORE_PATH, '.kangentic/\nnode_modules/\n');

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    const writtenPaths = vi.mocked(originalFs.writeFileSync).mock.calls.map(([target]) => String(target));
    const unlinkedPaths = vi.mocked(originalFs.unlinkSync).mock.calls.map(([target]) => String(target));
    const readPaths = vi.mocked(originalFs.readFileSync).mock.calls.map(([target]) => String(target));
    expect(writtenPaths.filter((target) => target.endsWith('.gitignore'))).toEqual([]);
    expect(unlinkedPaths.filter((target) => target.endsWith('.gitignore'))).toEqual([]);
    expect(readPaths.filter((target) => target.endsWith('.gitignore'))).toEqual([]);
  });
});

describe('cleanupProject keeps a kangentic.json the team committed', () => {
  const TEAM_FILE = path.join(PROJECT_PATH, 'kangentic.json');
  const LOCAL_FILE = path.join(PROJECT_PATH, 'kangentic.local.json');

  function unlinkedPaths(): string[] {
    return vi.mocked(originalFs.unlinkSync).mock.calls.map(([target]) => String(target));
  }

  beforeEach(() => {
    state.existingPaths.add(TEAM_FILE);
    readFileTrackingMock.mockReset();
  });

  it('leaves kangentic.json in place when git tracks it, and still removes kangentic.local.json', async () => {
    readFileTrackingMock.mockResolvedValueOnce('tracked');

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(readFileTrackingMock).toHaveBeenCalledWith(PROJECT_PATH, 'kangentic.json');
    expect(unlinkedPaths()).not.toContain(TEAM_FILE);
    expect(unlinkedPaths()).toContain(LOCAL_FILE);
  });

  it('leaves kangentic.json in place when git cannot answer', async () => {
    readFileTrackingMock.mockResolvedValueOnce('unknown');

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(unlinkedPaths()).not.toContain(TEAM_FILE);
  });

  it('removes a kangentic.json git does not track', async () => {
    readFileTrackingMock.mockResolvedValueOnce('untracked');

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(unlinkedPaths()).toContain(TEAM_FILE);
    expect(unlinkedPaths()).toContain(LOCAL_FILE);
  });

  it('asks git nothing when there is no kangentic.json', async () => {
    state.existingPaths.delete(TEAM_FILE);

    await cleanupProject(makeContext(), PROJECT_ID, PROJECT_PATH);

    expect(readFileTrackingMock).not.toHaveBeenCalled();
    expect(unlinkedPaths()).not.toContain(TEAM_FILE);
  });
});

describe('every path that puts a project in a folder settles that folder\'s delete first', () => {
  // Each path is held at its first read of the project list, which comes right after
  // its settle. A delete held open must be aborted, and the path must not have read
  // anything until the delete ended. The sentinel ends the path there.
  const SENTINEL = new Error('first read reached');

  interface Reads { list: ReturnType<typeof vi.fn>; listHidden: ReturnType<typeof vi.fn> }

  function makeAddContext(): { context: IpcContext; reads: Reads } {
    const reads: Reads = {
      list: vi.fn(() => { throw SENTINEL; }),
      listHidden: vi.fn(() => { throw SENTINEL; }),
    };
    const context = { ...makeContext(), projectRepo: reads } as unknown as IpcContext;
    return { context, reads };
  }

  /** A delete of `projectPath` that ends only once the test says so, after its signal aborted. */
  function holdDeletion(projectPath: string): { aborted: () => boolean; end: () => void; ended: Promise<void> } {
    const gate = createDeferred();
    let signalAborted = false;
    const ended = trackProjectDeletion(projectPath, async (signal) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      signalAborted = true;
      await gate.promise;
    });
    return { aborted: () => signalAborted, end: gate.resolve, ended };
  }

  /** Turns of the event loop, for anything that could still run to run. */
  async function settleLoop(): Promise<void> {
    for (let turn = 0; turn < 10; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  const paths: Array<{
    name: string;
    folder: string;
    run: (context: IpcContext, folder: string) => Promise<unknown>;
    firstRead: (reads: Reads) => ReturnType<typeof vi.fn>;
  }> = [
    {
      name: 'registerLocalProject',
      folder: path.resolve(path.join('/', 'mock', 'settle-register')),
      run: (context, folder) => registerLocalProject(context, folder),
      firstRead: (reads) => reads.listHidden,
    },
    {
      name: 'createProjectFromInput (a local project)',
      folder: path.resolve(path.join('/', 'mock', 'settle-create')),
      run: (context, folder) => createProjectFromInput(context, { name: 'Added', path: folder }),
      firstRead: (reads) => reads.list,
    },
    {
      name: 'openProjectByPath',
      folder: path.resolve(path.join('/', 'mock', 'settle-open')),
      run: (context, folder) => openProjectByPath(context, folder),
      firstRead: (reads) => reads.list,
    },
  ];

  it.each(paths)('$name aborts a delete of the folder and reads nothing until it ended', async ({ folder, run, firstRead }) => {
    const deletion = holdDeletion(folder);
    const { context, reads } = makeAddContext();

    const added = run(context, folder);
    const addedOutcome = added.then(() => null, (error: unknown) => error);
    await settleLoop();

    expect(deletion.aborted()).toBe(true);
    expect(firstRead(reads)).not.toHaveBeenCalled();

    deletion.end();
    await deletion.ended;
    expect(await addedOutcome).toBe(SENTINEL);
    expect(firstRead(reads)).toHaveBeenCalledTimes(1);
  });

  it('leaves a delete of another folder running', async () => {
    const deletion = holdDeletion(path.resolve(path.join('/', 'mock', 'settle-other')));
    const { context } = makeAddContext();

    const added = openProjectByPath(context, path.resolve(path.join('/', 'mock', 'settle-open'))).catch((error: unknown) => error);

    expect(await added).toBe(SENTINEL);
    expect(deletion.aborted()).toBe(false);
    deletion.end();
    await settleProjectDeletion(path.resolve(path.join('/', 'mock', 'settle-other')));
    await deletion.ended;
  });
});
