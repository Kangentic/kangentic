/**
 * Where the task leftover reap is wired, and where it deliberately is not.
 *
 * A terminal transition kills every process carrying the task's
 * `KANGENTIC_TASK_ID` tag through `reapTaskLeftovers` (src/main/ipc/helpers/
 * task-cleanup.ts). The reap's own logic is covered by task-reap-plan,
 * task-tagged-reap, task-process-readers and session-reap-real-processes; this
 * file pins the CALLS and their ORDER:
 *
 *   1. `cleanupTaskSession` / `cleanupTaskResources` (task-cleanup.ts, REAL):
 *      the reap runs AFTER every session of the task has exited (the kill and
 *      `removeByTaskId`), so no young agent is force-killed outside its exit
 *      grace, and BEFORE the worktree removal. It runs even when the task has
 *      no live session: an earlier session (suspended at a Code Review entry,
 *      say) may have left a dev server running.
 *   2. `handleTaskMove`'s Done branch (task-move.ts, REAL, the reap mocked at
 *      the barrel): suspend -> reap -> deleteTaskWorktree, including a Done
 *      move whose session had already ended before the move. A removal that
 *      fails schedules its retries (`scheduleDoneWorktreeRemovalRetry`),
 *      right after it and for that task; a removal that succeeds schedules none.
 *   3. The deliberate negatives: a move into an auto_spawn=false column and
 *      the Stop / Pause handlers (SESSION_KILL, SESSION_SUSPEND) never reap, and
 *      never start a project's Stop script. The user chose to keep a parked
 *      task's dev server running.
 *   4. `PROJECT_DELETE` reaps after its sessions' exits and before removing
 *      worktrees (static line-order scan; the handler's mock graph is large).
 *
 *   5. The distros a reap also runs in (`wslCliDistrosOf`, REAL, in the "real
 *      wslCliDistrosOf" block): the session records' `cli_target` distros reach
 *      `reapTaskProcesses`, merged after a caller's own, on Windows only; the
 *      startup sweep gets the same lookup through `leftoverSweepOptions`.
 *
 * The same terminal transitions close the task's windows (`closeTaskWindows`,
 * src/main/ipc/helpers/task-windows.ts: its pop-outs and its offscreen lane),
 * and the same negatives leave them open. The close sits after the sessions
 * have ended, so a Browser pop-out's closing guest is never handed off to a
 * lane for a live agent, and before the reap. Its own behavior is pinned in
 * task-windows.test.ts; this file pins where it is called. `cleanupProject`'s
 * window closing, on its missing-folder, tasks-read and read-failed paths, is
 * driven at runtime in project-delete-task-windows.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Task, Swimlane } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { TaskRepository } from '../../src/main/db/repositories/task-repository';

// ---------------------------------------------------------------------------
// Shared call-order tracker. Reset per test.
// ---------------------------------------------------------------------------

const { callOrder, mockGetOpenProjectDb, mockListCliTargetsOfTasks, mockListForTaskNewestFirst, latestSession, mockSpawnWithAbort } = vi.hoisted(() => ({
  callOrder: [] as string[],
  // The Stop script's one way to start, so a test can hold or fail it.
  mockSpawnWithAbort: vi.fn(async (_target: unknown, _options: unknown): Promise<{ stdout: string; stderr: string }> => ({ stdout: '', stderr: '' })),
  // The task's newest session record, as `getLatestForTask` answers it. Null
  // (no record) unless a test sets one; a held pause keeps a move from spawning.
  latestSession: { record: null as unknown },
  // The WSL distro lookup (`wslCliDistrosOf` in task-cleanup.ts): the project's
  // open database, and the `cli_target` rows its sessions recorded.
  mockGetOpenProjectDb: vi.fn((_projectId: string): unknown => null),
  mockListCliTargetsOfTasks: vi.fn((_taskIds: readonly string[]): string[] => []),
  // The task's session records, newest first (`stopTaskBackgroundSessions`).
  mockListForTaskNewestFirst: vi.fn((_taskId: string): unknown[] => []),
}));

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

// A paused workflow, for the idle-pause cases. Off by default: every other test
// runs its tasks in no workflow, and the real reads answer that.
const workflowHome = vi.hoisted(() => ({ pausedWorkflow: false }));
vi.mock('../../src/main/workflows/workflow-home', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/workflows/workflow-home')>();
  const pausedWorkflow = { id: 'workflow-1', title: 'Paused workflow', state: 'paused' };
  return {
    ...actual,
    workflowOfTask: (...args: Parameters<typeof actual.workflowOfTask>) => (
      workflowHome.pausedWorkflow ? pausedWorkflow : actual.workflowOfTask(...args)
    ),
    taskWorkflowState: (...args: Parameters<typeof actual.taskWorkflowState>) => (
      workflowHome.pausedWorkflow ? 'paused' : actual.taskWorkflowState(...args)
    ),
    isTaskWorkflowPaused: (...args: Parameters<typeof actual.isTaskWorkflowPaused>) => (
      workflowHome.pausedWorkflow || actual.isTaskWorkflowPaused(...args)
    ),
  };
});
// A workflow recovery armed for the task, for the idle-pause cases. Off by
// default, so every other test reads the real state (nothing armed).
const workflowRecovery = vi.hoisted(() => ({ underRecovery: false }));
vi.mock('../../src/main/workflows/workflow-recovery-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/workflows/workflow-recovery-state')>();
  return {
    ...actual,
    isUnderWorkflowRecovery: (taskId: string) => workflowRecovery.underRecovery || actual.isUnderWorkflowRecovery(taskId),
  };
});
// A paused workflow lets a person's move through (`workflowMoveRefusal`). The
// real check reads the columns through a repository this harness stubs, so it
// answers that here; every other test runs the real check on a task in no workflow.
vi.mock('../../src/main/workflows/workflow-lock-check', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/workflows/workflow-lock-check')>();
  return {
    ...actual,
    checkWorkflowMove: (...args: Parameters<typeof actual.checkWorkflowMove>) => (
      workflowHome.pausedWorkflow ? null : actual.checkWorkflowMove(...args)
    ),
  };
});

vi.mock('../../src/main/git/spawn-with-abort', () => ({
  spawnWithAbort: (target: unknown, options: unknown) => {
    callOrder.push('stopScript');
    return mockSpawnWithAbort(target, options);
  },
  TREE_EXIT_WAIT_MS: 5000,
}));

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({ diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })) })),
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({ prepare: vi.fn(() => ({ all: vi.fn(() => []) })) })),
  getOpenProjectDb: (projectId: string) => mockGetOpenProjectDb(projectId),
}));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // No own-record row, so the capture sites fall back to getLatestForTask.
    findByAnyId = vi.fn(() => undefined);
    listCliTargetsOfTasks = (taskIds: readonly string[]) => mockListCliTargetsOfTasks(taskIds);
    listForTaskNewestFirst = (taskId: string) => mockListForTaskNewestFirst(taskId);
    getLatestForTask = vi.fn(() => latestSession.record);
    getSummaryForTask = vi.fn(() => null);
    updateGitStats = vi.fn();
    updateAppliedSettings = vi.fn();
    deleteByTaskId = vi.fn();
  },
}));
vi.mock('../../src/main/db/repositories/usage-history-repository', () => ({ UsageHistoryRepository: class {} }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({ AttachmentRepository: class {} }));

// WorktreeManager + prepareWorktreeForRemoval: shared by cleanupTaskResources
// (Section 1, real) and by task-move.ts's static
// `WorktreeManager.scheduleBackgroundPrune` reference (Section 2).
const mockRemoveWorktree = vi.fn(async (): Promise<boolean> => true);
const mockPrepareWorktreeForRemoval = vi.fn(async (): Promise<void> => {});
vi.mock('../../src/main/git/worktree-manager', () => ({
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  prepareWorktreeForRemoval: (...args: [string, string]) => {
    callOrder.push('prepare');
    return mockPrepareWorktreeForRemoval(...args);
  },
  WorktreeManager: class {
    withLock = vi.fn(async (job: () => Promise<unknown>) => {
      callOrder.push('withLock');
      return job();
    });
    removeWorktree = (...args: [string, unknown]) => {
      callOrder.push('removeWorktree');
      return mockRemoveWorktree(...args);
    };
    pruneWorktrees = vi.fn(async () => {});
    removeBranch = vi.fn(async () => {});
    static scheduleBackgroundPrune = vi.fn();
  },
}));

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/pr/pr-linking', () => ({ autoLinkPRForTask: vi.fn() }));
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  emitSpawnWaiting: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
  getInFlightSpawnProgress: vi.fn(() => ({})),
}));
vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));
vi.mock('../../src/main/ipc/handlers/backlog', () => ({ abortBacklogPromotion: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));
vi.mock('../../src/main/agent/shared', () => ({
  interpolateTemplate: vi.fn((template: string) => template),
  interpolateTaskTemplate: vi.fn((template: string) => template),
  resolveTaskTemplateVars: vi.fn(() => ({})),
  resolveBridgeScript: vi.fn(() => '/mock/bridge.js'),
  execVersion: vi.fn(async () => '1.0.0'),
}));

// Section 2's seam: task-move.ts imports reapTaskLeftovers / deleteTaskWorktree
// from this barrel, so mocking it here observes the CALL and its position.
const mockReapTaskLeftovers = vi.fn(async (..._reapArguments: unknown[]): Promise<{ tasksLeftRunningInWorktree: ReadonlySet<string> }> => {
  callOrder.push('reap');
  return { tasksLeftRunningInWorktree: new Set<string>() };
});
const mockDeleteTaskWorktree = vi.fn(async (): Promise<boolean> => {
  callOrder.push('deleteWorktree');
  return true;
});
// The Done move's scheduled retries of a failed worktree removal. Mocked, so
// the test observes the CALL (its arguments and position); the timer and the
// retry itself are pinned in leftover-worktree-retry.test.ts.
const mockScheduleDoneWorktreeRemovalRetry = vi.fn((..._retryArguments: unknown[]): void => {
  callOrder.push('scheduleRetry');
});
const mockGetProjectRepos = vi.fn();
const mockEnsureTaskWorktree = vi.fn(async () => null);
const mockEnsureTaskBranchCheckout = vi.fn(async () => {});
const mockSpawnAgent = vi.fn(async () => {});
const mockCreateTransitionEngine = vi.fn(() => ({}));

vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  createTransitionEngine: (...args: unknown[]) => mockCreateTransitionEngine(...args),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: (...args: unknown[]) => mockDeleteTaskWorktree(...args),
  autoSpawnForTask: vi.fn(async () => {}),
  reapTaskLeftovers: (...args: unknown[]) => mockReapTaskLeftovers(...args),
  scheduleDoneWorktreeRemovalRetry: (...args: unknown[]) => mockScheduleDoneWorktreeRemovalRetry(...args),
  reportAutomationFailures: vi.fn(),
}));

// Both task-move.ts and task-cleanup.ts import the window close from its own
// module, so one mock observes it in Section 1 and Section 2 alike.
const mockCloseTaskWindows = vi.fn((..._closeArguments: unknown[]): void => {
  callOrder.push('closeWindows');
});
vi.mock('../../src/main/ipc/helpers/task-windows', () => ({
  closeTaskWindows: (...args: unknown[]) => mockCloseTaskWindows(...args),
}));

// Settings > Artifacts > When moved to Done (#1370): the Done branch's removal,
// observed for its call and position. The removal itself is pinned in
// local-artifact-service.test.ts.
const mockRemoveTaskArtifactsOnDone = vi.fn(async (..._removalArguments: unknown[]): Promise<void> => {
  callOrder.push('removeArtifacts');
});
vi.mock('../../src/main/artifacts/local/local-artifact-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/artifacts/local/local-artifact-service')>()),
  removeTaskArtifactsOnDone: (...args: unknown[]) => mockRemoveTaskArtifactsOnDone(...args),
}));

// A task's Design agent (#1370) runs under its own made-up task id, so a task's
// teardown ends it through endDesignAgentFor. Observed for its call and place
// (not recorded in callOrder, which the ordering cases below pin exactly); the
// real function still runs.
const mockEndDesignAgentFor = vi.fn();
vi.mock('../../src/main/artifacts/design-agent', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/artifacts/design-agent')>();
  return {
    ...original,
    endDesignAgentFor: (...args: Parameters<typeof original.endDesignAgentFor>) => {
      mockEndDesignAgentFor(...args);
      return original.endDesignAgentFor(...args);
    },
  };
});

// ---------------------------------------------------------------------------
// Imports under test (after all mocks)
// ---------------------------------------------------------------------------

import { cleanupTaskSession, cleanupTaskResources, reapTaskLeftovers, leftoverSweepOptions } from '../../src/main/ipc/helpers/task-cleanup';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { ClaudeStatusParser } from '../../src/main/agent/adapters/claude/status-parser';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import { claudeSessionStartLine } from './helpers/claude-session-start';
import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { clearSpawnProgress } from '../../src/main/transition-engine/spawn-progress';
import { IPC } from '../../src/shared/ipc-channels';
import { resetStopScriptFailureReportsForTests } from '../../src/main/stop-script/stop-script-failure';

// ---------------------------------------------------------------------------
// Shared factories
// ---------------------------------------------------------------------------

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-aaa00001',
    display_id: 1,
    title: 'My Task',
    description: '',
    swimlane_id: 'lane-todo',
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    attachment_count: 0,
    archived_at: null,
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeSwimlane(id: string, overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id,
    name: `Lane ${id}`,
    role: null,
    position: 0,
    color: '#888',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: true,
    auto_command: null,
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

interface MockSessionManager {
  probeTaskProcesses: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  awaitExit: ReturnType<typeof vi.fn>;
  remove: ReturnType<typeof vi.fn>;
  removeByTaskId: ReturnType<typeof vi.fn>;
  killByTaskId: ReturnType<typeof vi.fn>;
  listSessions: ReturnType<typeof vi.fn>;
  suspend: ReturnType<typeof vi.fn>;
  getSession: ReturnType<typeof vi.fn>;
  findLiveSessionByTaskId: ReturnType<typeof vi.fn>;
  reapTaskProcesses: ReturnType<typeof vi.fn>;
  listShellPanesOfTask: ReturnType<typeof vi.fn>;
  endShellPane: ReturnType<typeof vi.fn>;
}

function makeSessionManager(): MockSessionManager {
  return {
    probeTaskProcesses: vi.fn(async () => []),
    kill: vi.fn(() => { callOrder.push('kill'); }),
    awaitExit: vi.fn(async () => {}),
    remove: vi.fn(),
    removeByTaskId: vi.fn(async () => { callOrder.push('removeByTaskId'); }),
    killByTaskId: vi.fn(),
    listSessions: vi.fn(() => []),
    suspend: vi.fn(async () => { callOrder.push('suspend'); }),
    // The task's shell pane (#1302): one per test that sets it, ended at Done before the reap.
    listShellPanesOfTask: vi.fn(() => []),
    endShellPane: vi.fn(async () => { callOrder.push('endShellPane'); }),
    drainQueue: vi.fn(),
    columnBlocks: vi.fn(() => false),
    holdColumnSlot: vi.fn(() => () => undefined),
    // Phase 1 reconciles task.session_id against the registry before the
    // Priority ladder; a live row for the pointed-at id keeps these fixtures
    // on the branches they exercise.
    getSession: vi.fn((id: string) => ({ id, status: 'running' })),
    findLiveSessionByTaskId: vi.fn(() => null),
    // Section 1 only: the real reapTaskLeftovers calls this. Section 2's
    // reapTaskLeftovers is the barrel mock, which never reaches it.
    reapTaskProcesses: vi.fn(async () => { callOrder.push('reap'); return []; }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  callOrder.length = 0;
  latestSession.record = null;
  mockRemoveWorktree.mockClear();
  mockRemoveWorktree.mockResolvedValue(true);
  mockPrepareWorktreeForRemoval.mockClear();
  mockPrepareWorktreeForRemoval.mockResolvedValue(undefined);
  // Back to "no project database open, no session recorded a distro", so the
  // cases that do not look at distros keep reaping with `wslDistros: []`.
  mockGetOpenProjectDb.mockReset();
  mockGetOpenProjectDb.mockReturnValue(null);
  mockListCliTargetsOfTasks.mockReset();
  mockListCliTargetsOfTasks.mockReturnValue([]);
  mockListForTaskNewestFirst.mockReset();
  mockListForTaskNewestFirst.mockReturnValue([]);
});

// ---------------------------------------------------------------------------
// Section 1: cleanupTaskSession / cleanupTaskResources ordering
// (src/main/ipc/helpers/task-cleanup.ts, real implementation)
// ---------------------------------------------------------------------------

/** What `reapTaskLeftovers` reads besides the session manager: the setting, and the window its toast goes to. */
function reapSettings(stopLeftoverProcesses = true) {
  return {
    configManager: { load: vi.fn(() => ({ stopLeftoverProcesses })), getEffectiveConfig: vi.fn(() => ({ git: { autoCleanup: false } })) },
    // No Stop script unless a test sets one, so every case above behaves as a
    // project that never set one.
    boardConfigManager: { getStopScriptForPath: vi.fn((_projectPath: string): string | null => null) },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
  };
}

describe('cleanupTaskSession / cleanupTaskResources ordering (real task-cleanup.ts)', () => {
  it('reaps after the session is killed and every session of the task has exited', async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: null,
      ...reapSettings(),
    } as unknown as IpcContext;
    const task = { id: 'task-1', session_id: 'pty-live-1', worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, null, null);

    expect(callOrder).toEqual(['kill', 'removeByTaskId', 'closeWindows', 'reap']);
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledWith(null, [{ id: 'task-1', worktreePath: null }], { stop: true, onLateEntries: expect.any(Function), onIncomplete: expect.any(Function), wslDistros: [], caller: 'task_cleanup' });
  });

  it("ends the task's Design agent against its own project, after its sessions are removed and before its windows close", async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      currentProjectId: 'proj-ambient',
      currentProjectPath: null,
      ...reapSettings(),
    } as unknown as IpcContext;
    const task = { id: 'task-design', session_id: null, worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, 'proj-explicit', null);

    expect(mockEndDesignAgentFor).toHaveBeenCalledWith(context, 'proj-explicit', 'task-design');
    expect(sessionManager.removeByTaskId.mock.invocationCallOrder[0])
      .toBeLessThan(mockEndDesignAgentFor.mock.invocationCallOrder[0]);
    // A Designer still in its turn could open its hidden page again after the windows closed it.
    expect(mockEndDesignAgentFor.mock.invocationCallOrder[0])
      .toBeLessThan(mockCloseTaskWindows.mock.invocationCallOrder[0]);
  });

  it("closes the task's windows against its own project, after its sessions are gone and before the reap", async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      // Ambient project differs: the close must use the one the caller passed.
      currentProjectId: 'proj-ambient',
      currentProjectPath: null,
      ...reapSettings(),
    } as unknown as IpcContext;
    const task = { id: 'task-1w', session_id: 'pty-live-1w', worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, 'proj-explicit', null);

    expect(callOrder).toEqual(['kill', 'removeByTaskId', 'closeWindows', 'reap']);
    expect(mockCloseTaskWindows).toHaveBeenCalledTimes(1);
    expect(mockCloseTaskWindows).toHaveBeenCalledWith('proj-explicit', 'task-1w');
  });

  it("closes the task's windows against the ambient project when the caller passes none", async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      // No explicit project below: the close falls back to this one.
      currentProjectId: 'proj-ambient',
      currentProjectPath: null,
      ...reapSettings(),
    } as unknown as IpcContext;
    const task = { id: 'task-1a', session_id: 'pty-live-1a', worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, null, null);

    expect(callOrder).toEqual(['kill', 'removeByTaskId', 'closeWindows', 'reap']);
    expect(mockCloseTaskWindows).toHaveBeenCalledTimes(1);
    expect(mockCloseTaskWindows).toHaveBeenCalledWith('proj-ambient', 'task-1a');
  });

  it('still reaps when the task has no live session: an earlier session may have left a dev server', async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: null,
      ...reapSettings(),
    } as unknown as IpcContext;
    const worktreePath = '/mock/project/.kangentic/worktrees/task-1b';
    const task = { id: 'task-1b', session_id: null, worktree_path: worktreePath, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, null, null);

    expect(sessionManager.kill).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['removeByTaskId', 'closeWindows', 'reap']);
    // The project and the worktree go with the id: only processes working
    // inside them are reaped.
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledWith(null, [{ id: 'task-1b', worktreePath }], { stop: true, onLateEntries: expect.any(Function), onIncomplete: expect.any(Function), wslDistros: [], caller: 'task_cleanup' });
  });

  it('kills nothing when the user turned "Stop leftover processes" off, and still reports', async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: null,
      ...reapSettings(false),
    } as unknown as IpcContext;
    const task = { id: 'task-1d', session_id: null, worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskSession(context, task, tasks, null, null);

    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledWith(null, [{ id: 'task-1d', worktreePath: null }], { stop: false, onLateEntries: expect.any(Function), onIncomplete: expect.any(Function), wslDistros: [], caller: 'task_cleanup' });
  });

  it('never fails the teardown when the reap throws', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.reapTaskProcesses.mockRejectedValueOnce(new Error('host gone'));
    const context = { sessionManager, currentProjectId: null, currentProjectPath: null, ...reapSettings() } as unknown as IpcContext;
    const task = { id: 'task-1c', session_id: null, worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});

    // A reap that failed knows nothing, so it names no task as left running.
    const verdict = await cleanupTaskSession(context, task, tasks, null, null);
    expect(verdict.tasksLeftRunningInWorktree.size).toBe(0);
  });

  it('reaps leftover processes before removing the worktree', async () => {
    const sessionManager = makeSessionManager();
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: '/mock/project',
      ...reapSettings(),
    } as unknown as IpcContext;
    const task = {
      id: 'task-2',
      session_id: 'pty-live-2',
      worktree_path: '/mock/project/.kangentic/worktrees/task-2',
      branch_name: null,
    };
    const tasks = {
      getById: vi.fn(() => task),
      update: vi.fn(),
      setWorktreeSkipReason: vi.fn(),
    } as unknown as TaskRepository;

    await cleanupTaskResources(context, task, tasks, null, '/mock/project');

    expect(callOrder).toEqual(['kill', 'removeByTaskId', 'closeWindows', 'reap', 'prepare', 'withLock', 'removeWorktree']);
  });

  // Sentry DESKTOP-3P: a process the reap kept working in the worktree holds it on
  // Windows, so the removal after it fails as an expected outcome. The reap's own
  // entries decide, through the real reapTaskLeftovers, what the removal is told.
  it.each([
    ['kept on purpose', 'kept', 'worktree', true],
    ['the reap could not stop', 'failed', 'worktree', true],
    ['stopped', 'stopped', 'worktree', false],
    ['kept in the project folder, outside the worktree', 'kept', 'project', false],
  ] as const)('tells the removal whether a process the reap %s still works in the worktree', async (_label, outcome, place, leftRunning) => {
    const sessionManager = makeSessionManager();
    sessionManager.reapTaskProcesses.mockImplementationOnce(async () => {
      callOrder.push('reap');
      return [{ taskId: 'task-kept', pid: 4242, startKey: 'k', label: 'node (vite)', outcome, reason: null, because: null, place }];
    });
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: '/mock/project',
      ...reapSettings(),
    } as unknown as IpcContext;
    const worktreePath = '/mock/project/.kangentic/worktrees/task-kept';
    const task = { id: 'task-kept', session_id: null, worktree_path: worktreePath, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn(), setWorktreeSkipReason: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskResources(context, task, tasks, null, '/mock/project');

    expect(mockRemoveWorktree).toHaveBeenCalledWith(worktreePath, { owner: { id: 'task-kept', branch: null }, removalProfile: 'moderate', caller: 'cleanup', reapLeftRunning: leftRunning });
  });

  it('tells the removal nothing was left when the reap failed, so a failure still reports', async () => {
    const sessionManager = makeSessionManager();
    sessionManager.reapTaskProcesses.mockRejectedValueOnce(new Error('host gone'));
    vi.spyOn(console, 'warn').mockImplementationOnce(() => {});
    const context = { sessionManager, currentProjectId: null, currentProjectPath: '/mock/project', ...reapSettings() } as unknown as IpcContext;
    const worktreePath = '/mock/project/.kangentic/worktrees/task-unknown';
    const task = { id: 'task-unknown', session_id: null, worktree_path: worktreePath, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn(), setWorktreeSkipReason: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskResources(context, task, tasks, null, '/mock/project');

    expect(mockRemoveWorktree).toHaveBeenCalledWith(worktreePath, { owner: { id: 'task-unknown', branch: null }, removalProfile: 'moderate', caller: 'cleanup', reapLeftRunning: false });
  });
});

// ---------------------------------------------------------------------------
// Section 1a: the project's Stop script, before the reap of every terminal
// transition (`stopBeforeReap`, reached through the real `reapTaskLeftovers`, so a
// transition that reaps gets it, and a new one needs no wiring). Bounded, and it
// never stops the reap. A project that sets none makes no host call at all.
// ---------------------------------------------------------------------------

describe('the project Stop script before the reap (real reapTaskLeftovers)', () => {
  const PROJECT_PATH = '/mock/project';
  const SCRIPT = 'npm run stop';
  const RUNNING = [{ pid: 501, startKey: 'k-501', label: 'node (vite)' }];
  let folder: string;

  function makeStopContext(script: string | null = SCRIPT, stopLeftoverProcesses = true) {
    const sessionManager = makeSessionManager();
    const settings = reapSettings(stopLeftoverProcesses);
    settings.boardConfigManager.getStopScriptForPath.mockReturnValue(script);
    const context = {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: null,
      projectRepo: { list: vi.fn(() => [{ id: 'proj-stop', path: PROJECT_PATH }]) },
      ...settings,
    } as unknown as IpcContext;
    return { context, sessionManager, send: settings.mainWindow.webContents.send };
  }

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-stop-before-reap-'));
    mockSpawnWithAbort.mockReset();
    mockSpawnWithAbort.mockResolvedValue({ stdout: '', stderr: '' });
    resetStopScriptFailureReportsForTests();
  });

  afterEach(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('makes no host call and runs nothing for a project that set no script', async () => {
    const { context, sessionManager } = makeStopContext(null);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s1', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(sessionManager.probeTaskProcesses).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('runs the script in the worktree, on the terminal budget, and then reaps', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s2', processes: RUNNING, connected: false }]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s2', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(callOrder).toEqual(['stopScript', 'reap']);
    expect(sessionManager.probeTaskProcesses).toHaveBeenCalledWith(PROJECT_PATH, [{ id: 'task-s2', worktreePath: folder }], { connections: false });
    const [target, options] = mockSpawnWithAbort.mock.calls[0] as [{ command: string; cwd: string }, { timeoutMs: number }];
    expect(target).toMatchObject({ command: SCRIPT, cwd: folder });
    expect(options.timeoutMs).toBeLessThanOrEqual(30_000);
  });

  it('runs it in the project folder for a task with no worktree, or whose worktree is gone', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s3', processes: RUNNING, connected: false }]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s3', worktree_path: path.join(folder, 'gone') }], { caller: 'task_cleanup' });

    expect((mockSpawnWithAbort.mock.calls[0][0] as { cwd: string }).cwd).toBe(PROJECT_PATH);
  });

  it('runs no script for a task that left nothing running', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s4', processes: [], connected: false }]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s4', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(callOrder).toEqual(['reap']);
  });

  it('runs no script when the host could not tell, and still reaps', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue(null);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s5', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(callOrder).toEqual(['reap']);
  });

  it('runs even with a client connected: at a terminal transition that is no evidence', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s6', processes: RUNNING, connected: true }]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s6', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(callOrder).toEqual(['stopScript', 'reap']);
  });

  it('runs nothing with "Stop leftover processes" off', async () => {
    const { context, sessionManager } = makeStopContext(SCRIPT, false);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s7', worktree_path: folder }], { caller: 'task_cleanup' });

    expect(sessionManager.probeTaskProcesses).not.toHaveBeenCalled();
    expect(mockSpawnWithAbort).not.toHaveBeenCalled();
  });

  it('runs nothing for a Command Terminal', async () => {
    const { context, sessionManager } = makeStopContext();

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'terminal-1', worktree_path: null }], { caller: 'task_cleanup', skipStopScript: true });

    expect(sessionManager.probeTaskProcesses).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('goes on to the reap after a failed run, and pushes it for the toast', async () => {
    const { context, sessionManager, send } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s8', processes: RUNNING, connected: false }]);
    mockSpawnWithAbort.mockRejectedValue(new Error('stop script exited with code 2: boom'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s8', worktree_path: folder, title: 'Fix login' }], { caller: 'task_cleanup' });

    expect(callOrder).toEqual(['stopScript', 'reap']);
    expect(send).toHaveBeenCalledWith(IPC.STOP_SCRIPT_FAILED, {
      projectId: 'proj-stop',
      taskId: 'task-s8',
      taskTitle: 'Fix login',
      failure: { kind: 'exit-code', exitCode: 2, detail: 'boom' },
    });
    warn.mockRestore();
  });

  it('runs once per folder, so tasks sharing the project folder do not run it twice', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([
      { taskId: 'task-s9', processes: RUNNING, connected: false },
      { taskId: 'task-s10', processes: RUNNING, connected: false },
    ]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s9', worktree_path: null }, { id: 'task-s10', worktree_path: null }], { caller: 'task_cleanup' });

    expect(mockSpawnWithAbort).toHaveBeenCalledTimes(1);
  });

  it('hands a superseding move\'s signal to the script, which reads as no failure', async () => {
    const { context, sessionManager, send } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s11', processes: RUNNING, connected: false }]);
    const controller = new AbortController();
    mockSpawnWithAbort.mockImplementation(async (_target, options) => {
      controller.abort();
      expect((options as { signal?: AbortSignal }).signal?.aborted).toBe(true);
      throw new Error('stop script aborted (external abort) (child process killed)');
    });

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s11', worktree_path: folder }], { caller: 'task_cleanup', signal: controller.signal });

    expect(callOrder).toEqual(['stopScript', 'reap']);
    expect(send).not.toHaveBeenCalledWith(IPC.STOP_SCRIPT_FAILED, expect.anything());
  });

  it('never fails the teardown when the probe itself throws', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockRejectedValue(new Error('host gone'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-s12', worktree_path: folder }], { caller: 'task_cleanup' })).resolves.toMatchObject({ tasksLeftRunningInWorktree: new Set() });

    expect(callOrder).toEqual(['reap']);
    warn.mockRestore();
  });

  it('carries a superseding move\'s signal from cleanupTaskResources (a move to To Do) to the script', async () => {
    const { context, sessionManager } = makeStopContext();
    sessionManager.probeTaskProcesses.mockResolvedValue([{ taskId: 'task-s13', processes: RUNNING, connected: false }]);
    const controller = new AbortController();
    let signalAbortedInsideScript: boolean | undefined;
    mockSpawnWithAbort.mockImplementation(async (_target, options) => {
      controller.abort();
      signalAbortedInsideScript = (options as { signal?: AbortSignal }).signal?.aborted;
      throw new Error('stop script aborted (external abort) (child process killed)');
    });
    const task = { id: 'task-s13', session_id: null, worktree_path: null, branch_name: null };
    const tasks = { getById: vi.fn(() => task), update: vi.fn(), setWorktreeSkipReason: vi.fn() } as unknown as TaskRepository;

    await cleanupTaskResources(context, task, tasks, null, PROJECT_PATH, { signal: controller.signal });

    // A signal dropped on the way would leave the script's own signal un-aborted.
    expect(signalAbortedInsideScript).toBe(true);
    expect(callOrder).toContain('reap');
  });
});

// ---------------------------------------------------------------------------
// Section 1a-bis: source scans for the Stop script's two wiring points that no
// unit can drive cheaply: the Command Terminal's reaper opts out, and the host
// memory sampler's tick drives the held-off recheck.
// ---------------------------------------------------------------------------

describe('Stop script wiring (static scans)', () => {
  const readSource = (relativePath: string): string => fs.readFileSync(path.join(__dirname, '../../', relativePath), 'utf8');

  it('the Command Terminal\'s leftover reaper passes skipStopScript, so a terminal runs no project script', () => {
    const registerAll = readSource('src/main/ipc/register-all.ts');
    const start = registerAll.indexOf('new CommandTerminalLeftoverReaper(');
    expect(start).toBeGreaterThan(-1);
    const reaperRegion = registerAll.slice(start, registerAll.indexOf('.start()', start));

    expect(reaperRegion).toContain('reapTaskLeftovers(');
    expect(reaperRegion).toMatch(/reapTaskLeftovers\([\s\S]*skipStopScript: true/);
    // The one opt-out: every other caller of the reap runs the script.
    expect(registerAll.match(/skipStopScript/g)).toHaveLength(1);
  });

  it('the Command Terminal\'s reap closure names its caller and forwards the hold reporter', () => {
    const registerAll = readSource('src/main/ipc/register-all.ts');
    const start = registerAll.indexOf('new CommandTerminalLeftoverReaper(');
    expect(start).toBeGreaterThan(-1);
    const reaperRegion = registerAll.slice(start, registerAll.indexOf('.start()', start));
    const reapCall = reaperRegion.slice(reaperRegion.indexOf('reapTaskLeftovers('));

    // The closure takes the reporter as its fourth parameter, and hands it on.
    expect(reaperRegion).toMatch(/reap: async \(projectPath, task, wslDistros, reportHold\)/);
    expect(reapCall).toMatch(/caller: 'command_terminal'/);
    expect(reapCall).toMatch(/\breportHold\b/);
  });

  it('every linkPR call site names a caller from the PRLookupCaller set', () => {
    const connectorSource = readSource('src/main/pr/shared/pr-connector.ts');
    const declaration = connectorSource.match(/export type PRLookupCaller = ([^;]+);/);
    expect(declaration).not.toBeNull();
    const allowed = [...declaration![1].matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);
    expect(allowed.length).toBeGreaterThan(0);

    const sourceFiles: string[] = [];
    const walk = (folder: string): void => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const entryPath = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(entryPath);
        else if (/\.tsx?$/.test(entry.name)) sourceFiles.push(entryPath);
      }
    };
    walk(path.join(__dirname, '../../src/main'));

    /** The text of every `linkPR(` call in a file, from its name to the matching close paren. */
    const callsIn = (source: string): string[] => {
      const calls: string[] = [];
      for (const match of source.matchAll(/(?<![\w.])linkPR\(/g)) {
        const before = source.slice(Math.max(0, match.index - 20), match.index);
        if (/function\s+$/.test(before)) continue;
        let depth = 0;
        let end = match.index + match[0].length - 1;
        for (; end < source.length; end += 1) {
          if (source[end] === '(') depth += 1;
          else if (source[end] === ')') {
            depth -= 1;
            if (depth === 0) break;
          }
        }
        calls.push(source.slice(match.index, end + 1));
      }
      return calls;
    };

    const calls = sourceFiles.flatMap((file) => callsIn(fs.readFileSync(file, 'utf8')));
    // The nine known sites, so a scan that stopped matching fails instead of passing empty.
    expect(calls.length).toBeGreaterThanOrEqual(9);
    for (const call of calls) {
      const named = call.match(/caller: '([a-z_]+)'/);
      expect(named, call).not.toBeNull();
      expect(allowed, call).toContain(named![1]);
    }
    // Positive control: a call with no caller reads as one the scan would fail.
    expect(callsIn('await linkPR(context, { taskId });')[0]).not.toMatch(/caller: '/);
  });

  it('a move to To Do hands its signal to cleanupTaskResources, which reaches the reap and the script', () => {
    const moveSource = readSource('src/main/ipc/handlers/task-move.ts');
    const calls = moveSource.match(/await cleanupTaskResources\([^;]*\);/g) ?? [];

    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) expect(call).toMatch(/\{\s*signal\b/);
    // And the Done move's own reap carries it too.
    const doneReaps = moveSource.match(/await reapTaskLeftovers\([^;]*\);/g) ?? [];
    expect(doneReaps.length).toBeGreaterThan(0);
    for (const call of doneReaps) {
      expect(call).toMatch(/\{ signal\b/);
      expect(call).toMatch(/caller: 'done_move'/);
    }
  });

  /** Whether the sampler callback in index.ts ticks the held-off stops inside its own try. */
  function samplerTicksHeldOffStops(source: string): boolean {
    const start = source.indexOf('onSample: (sample) => {');
    if (start === -1) return false;
    const end = source.indexOf('workflowMemoryGate.onSample(', start);
    if (end === -1) return false;
    return /try \{[^}]*tickHeldOffStops\(stopContext\)/.test(source.slice(start, end));
  }

  it('the host memory sampler\'s onSample drives tickHeldOffStops, which is the recheck\'s only timer', () => {
    const indexSource = readSource('src/main/index.ts');

    expect(indexSource).toContain("import { tickHeldOffStops } from './stop-script/parked-stop-service';");
    expect(samplerTicksHeldOffStops(indexSource)).toBe(true);
    // Positive control: with the call taken out, the same check reads false.
    expect(samplerTicksHeldOffStops(indexSource.replace('tickHeldOffStops(stopContext)', 'void stopContext'))).toBe(false);
    // Nothing else in main ticks it, so no second timer was added.
    expect(indexSource.match(/tickHeldOffStops\(/g)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Section 1b: the WSL distros a reap also runs in (`wslCliDistrosOf`)
//
// The in-distro reap runs in each distro a task's CLI ran in, which only the
// task's session records know (`sessions.cli_target`). Every case above passes
// `wslDistros: []`, so none of them notices a reap that stops asking the
// records. Here the records name a distro, and the REAL wslCliDistrosOf reads
// them through the project's open database. It reads them on Windows only.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// A conversation the agent CLI moved into its own background session (Claude
// Code's `/bg`) outlives the task's PTY. A terminal transition stops it through
// the CLI's own stop BEFORE the reap, which would otherwise kill it with no exit
// of its own (measured on 2.1.316: `claude stop` ran its SessionEnd hook).
// ---------------------------------------------------------------------------

describe('a conversation in the agent CLI\'s own background session stops before the reap', () => {
  const RECORD_ID = 'record-bg-0001';
  const MOVED = '0005843e-b5d5-4bc9-8a45-38ae97f6cdc2';
  const CLI_PATH = 'C:\\Users\\dev\\.local\\bin\\claude.exe';
  /** The conversation a record stored before a background move, in the stale-id cases. */
  const STALE = '6e21471d-887a-42d3-97d3-fcfedac9dd51';
  /** Only passed through to the move check, never read from disk. */
  const RECORD_CWD = '/mock/project/.kangentic/worktrees/bg-1';
  let projectPath: string;
  let adapter: AgentAdapter;
  let detect: ReturnType<typeof vi.fn>;
  let confirmsBackgroundMove: ReturnType<typeof vi.fn>;
  let stopBackgroundSession: ReturnType<typeof vi.fn>;

  function writeEvents(lines: string[], recordId = RECORD_ID): void {
    const sessionDir = path.join(projectPath, '.kangentic', 'sessions', recordId);
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'events.jsonl'), lines.map((line) => line + '\n').join(''), 'utf8');
  }

  /** A distinct, UUID-shaped conversation id per index. */
  function conversationId(index: number): string {
    return `0000000${index}-b5d5-4bc9-8a45-38ae97f6cdc2`;
  }

  /** A session record as the repository hands it back, stored on `agentSessionId`. */
  function recordOf(recordId: string, agentSessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { id: recordId, task_id: 'task-bg-1', agent_session_id: agentSessionId, session_type: 'claude_agent', ...extra };
  }

  /** Events showing the record's own stored conversation in a background session (a `fork` SessionStart naming it). */
  function writeMovedRecordEvents(recordId: string, agentSessionId: string): void {
    writeEvents([claudeSessionStartLine(agentSessionId, 'fork', 2)], recordId);
  }

  /** The `agentSessionId` of every `stopBackgroundSession` call so far, sorted (stops run two at a time, so their order varies). */
  function stoppedConversationIds(): string[] {
    return stopBackgroundSession.mock.calls
      .map((call) => (call[0] as { agentSessionId: string }).agentSessionId)
      .sort();
  }

  function makeContext(sessionManager: MockSessionManager, stopLeftoverProcesses = true): IpcContext {
    return {
      sessionManager,
      currentProjectId: null,
      currentProjectPath: null,
      projectRepo: { list: vi.fn(() => [{ id: 'proj-bg', path: projectPath }]) },
      configManager: {
        load: vi.fn(() => ({ stopLeftoverProcesses })),
        getEffectiveConfig: vi.fn(() => ({ agent: { cliPaths: {} }, git: { autoCleanup: false } })),
      },
      mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    } as unknown as IpcContext;
  }

  beforeEach(() => {
    projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-bg-reap-'));
    mockGetOpenProjectDb.mockImplementation((projectId: string) => (projectId === 'proj-bg' ? { name: 'open-project-db' } : null));
    mockListForTaskNewestFirst.mockReturnValue([
      { id: RECORD_ID, task_id: 'task-bg-1', agent_session_id: MOVED, session_type: 'claude_agent' },
    ]);
    stopBackgroundSession = vi.fn(async () => { callOrder.push('stopBackgroundSession'); return true; });
    detect = vi.fn(async () => ({ found: true, path: CLI_PATH, version: '2.1.316' }));
    // Not a move by default; the stale-id cases say what the CLI's record shows.
    confirmsBackgroundMove = vi.fn(async () => false);
    adapter = {
      name: 'claude',
      runtime: {
        statusFile: {
          parseStatus: () => null,
          parseEvent: () => null,
          isFullRewrite: true,
          parseSessionStart: ClaudeStatusParser.parseSessionStart,
          confirmsBackgroundMove,
        },
      },
      detect,
      stopBackgroundSession,
    } as unknown as AgentAdapter;
    vi.spyOn(agentRegistry, 'getBySessionType').mockImplementation((sessionType) => (sessionType === 'claude_agent' ? adapter : undefined));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(projectPath, { recursive: true, force: true });
  });

  it('stops the background session holding the conversation, then reaps', async () => {
    writeEvents([claudeSessionStartLine('6e21471d-887a-42d3-97d3-fcfedac9dd51', 'resume', 1), claudeSessionStartLine(MOVED, 'fork', 2)]);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stopBackgroundSession).toHaveBeenCalledWith({ agentSessionId: MOVED, cliPath: CLI_PATH });
    expect(callOrder).toEqual(['stopBackgroundSession', 'reap']);
  });

  it('stops it with "Stop leftover processes" off too: it is the task\'s own agent, not a leftover', async () => {
    writeEvents([claudeSessionStartLine('6e21471d-887a-42d3-97d3-fcfedac9dd51', 'startup', 1), claudeSessionStartLine(MOVED, 'fork', 2)]);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager, false), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledWith(projectPath, expect.anything(), expect.objectContaining({ stop: false }));
  });

  it('runs no CLI for a conversation that never moved into a background session', async () => {
    writeEvents([claudeSessionStartLine(MOVED, 'resume', 1)]);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stopBackgroundSession).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('checks only each task\'s 3 newest records', async () => {
    const indexes = [1, 2, 3, 4, 5];
    // Newest first, each moved into a background session under its own stored id.
    for (const index of indexes) writeMovedRecordEvents(`record-bg-${index}`, conversationId(index));
    mockListForTaskNewestFirst.mockReturnValue(indexes.map((index) => recordOf(`record-bg-${index}`, conversationId(index))));
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stoppedConversationIds()).toEqual([1, 2, 3].map((index) => conversationId(index)));
    expect(callOrder).toEqual(['stopBackgroundSession', 'stopBackgroundSession', 'stopBackgroundSession', 'reap']);
  });

  it('stops a conversation two records name once', async () => {
    writeMovedRecordEvents('record-bg-a', MOVED);
    writeMovedRecordEvents('record-bg-b', MOVED);
    mockListForTaskNewestFirst.mockReturnValue([recordOf('record-bg-a', MOVED), recordOf('record-bg-b', MOVED)]);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    expect(stopBackgroundSession).toHaveBeenCalledWith({ agentSessionId: MOVED, cliPath: CLI_PATH });
    expect(callOrder).toEqual(['stopBackgroundSession', 'reap']);
  });

  it('goes ahead at the deadline, starts no stop still queued, and leaves no rejection behind', async () => {
    const indexes = [1, 2, 3];
    for (const index of indexes) writeMovedRecordEvents(`record-bg-${index}`, conversationId(index));
    mockListForTaskNewestFirst.mockReturnValue(indexes.map((index) => recordOf(`record-bg-${index}`, conversationId(index))));
    const inFlight: Array<() => void> = [];
    stopBackgroundSession.mockImplementation(() => new Promise<boolean>((resolve) => { inFlight.push(() => resolve(true)); }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    // setImmediate and performance.now stay real, so file reads and the checks' microtasks keep running.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
    /**
     * Yields until `condition` holds or `limitMs` of real time pass, and returns the real time spent.
     * Bounded by time, not by a count of turns: each stop reads its record's events from disk first,
     * and on a loaded CI runner 500 turns ran out before the reads came back.
     */
    const yieldUntil = async (condition: () => boolean, limitMs: number): Promise<number> => {
      const startedAt = performance.now();
      while (!condition() && performance.now() - startedAt < limitMs) await yieldToEventLoop();
      return performance.now() - startedAt;
    };
    try {
      const sessionManager = makeSessionManager();
      const reap = reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });
      const firstTwoStartedMs = await yieldUntil(() => stopBackgroundSession.mock.calls.length >= 2, 10_000);
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(20_000);
      await reap;
      expect(callOrder).toEqual(['reap']);
      expect(warn.mock.calls.some(([line]) => String(line).includes('(2 still stopping, 1 not started)'))).toBe(true);

      // A stop that finishes after the deadline frees a slot. The queued stop must not take it:
      // the reap has already gone ahead, and this would run the CLI against a task it just cleaned up.
      // Several times as long as the first two took to start, since a started stop reads the
      // record's events from disk first: a short wait here passes with `queue.clear()` deleted.
      inFlight[0]();
      await yieldUntil(() => stopBackgroundSession.mock.calls.length >= 3, Math.min(Math.max(4 * firstTwoStartedMs, 250), 5_000));
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.off('unhandledRejection', onUnhandled);
    }
  }, 30_000);

  it('detects the CLI once per adapter however many records need a stop', async () => {
    const indexes = [1, 2, 3];
    for (const index of indexes) writeMovedRecordEvents(`record-bg-${index}`, conversationId(index));
    mockListForTaskNewestFirst.mockReturnValue(indexes.map((index) => recordOf(`record-bg-${index}`, conversationId(index))));
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    // Three distinct conversations stopped, through one detection.
    expect(stopBackgroundSession).toHaveBeenCalledTimes(3);
    expect(detect).toHaveBeenCalledTimes(1);
    expect(callOrder.at(-1)).toBe('reap');
  });

  it('stops nothing when the CLI is not found, and still reaps', async () => {
    writeEvents([claudeSessionStartLine(MOVED, 'fork', 2)]);
    detect.mockResolvedValue({ found: false });
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    // The record's events do show a move, so the CLI was looked for.
    expect(detect).toHaveBeenCalledTimes(1);
    expect(stopBackgroundSession).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('still reaps when the stop throws', async () => {
    writeEvents([claudeSessionStartLine(MOVED, 'fork', 2)]);
    stopBackgroundSession.mockImplementation(async () => {
      callOrder.push('stopBackgroundSession');
      throw new Error('claude stop failed');
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(stopBackgroundSession).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
    expect(callOrder).toEqual(['stopBackgroundSession', 'reap']);
  });

  it('still reaps when detecting the CLI throws', async () => {
    writeEvents([claudeSessionStartLine(MOVED, 'fork', 2)]);
    detect.mockRejectedValue(new Error('spawn failed'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    expect(detect).toHaveBeenCalledTimes(1);
    expect(stopBackgroundSession).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('skips an adapter that cannot stop a background session, and still reaps', async () => {
    writeEvents([claudeSessionStartLine(MOVED, 'fork', 2)]);
    delete adapter.stopBackgroundSession;
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    // No CLI is looked for either.
    expect(detect).not.toHaveBeenCalled();
    expect(stopBackgroundSession).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('follows a record stored on a stale id to the background session the CLI confirms it moved to', async () => {
    writeEvents([claudeSessionStartLine(STALE, 'resume', 1), claudeSessionStartLine(MOVED, 'fork', 2)]);
    mockListForTaskNewestFirst.mockReturnValue([
      recordOf(RECORD_ID, STALE, { cwd: RECORD_CWD, cli_target: '{"kind":"wsl","distro":"Ubuntu"}' }),
    ]);
    confirmsBackgroundMove.mockResolvedValue(true);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    // The move check gets the record's cwd and its parsed target, not the raw column.
    expect(confirmsBackgroundMove).toHaveBeenCalledWith({
      cwd: RECORD_CWD,
      fromAgentSessionId: STALE,
      toAgentSessionId: MOVED,
      cliTarget: { kind: 'wsl', distro: 'Ubuntu' },
    });
    expect(stopBackgroundSession).toHaveBeenCalledWith({ agentSessionId: MOVED, cliPath: CLI_PATH });
    expect(callOrder).toEqual(['stopBackgroundSession', 'reap']);
  });

  it('stops nothing for a record stored on a stale id when the CLI says the other session is a /fork copy', async () => {
    writeEvents([claudeSessionStartLine(STALE, 'resume', 1), claudeSessionStartLine(MOVED, 'fork', 2)]);
    mockListForTaskNewestFirst.mockReturnValue([recordOf(RECORD_ID, STALE, { cwd: RECORD_CWD })]);
    confirmsBackgroundMove.mockResolvedValue(false);
    const sessionManager = makeSessionManager();

    await reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });

    // Asked, with no target for a record that ran on this machine, and refused.
    expect(confirmsBackgroundMove).toHaveBeenCalledWith({
      cwd: RECORD_CWD,
      fromAgentSessionId: STALE,
      toAgentSessionId: MOVED,
      cliTarget: null,
    });
    expect(stopBackgroundSession).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['reap']);
  });

  it('runs no more than 2 stops at once over a bulk reap', async () => {
    const tasks = [1, 2, 3, 4].map((index) => ({ id: `task-bg-${index}`, worktree_path: null }));
    const recordByTask = new Map<string, Record<string, unknown>>();
    tasks.forEach((task, position) => {
      const index = position + 1;
      writeMovedRecordEvents(`record-bg-t${index}`, conversationId(index));
      recordByTask.set(task.id, recordOf(`record-bg-t${index}`, conversationId(index), { task_id: task.id }));
    });
    mockListForTaskNewestFirst.mockImplementation((taskId: string) => [recordByTask.get(taskId)]);

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    let inFlight = 0;
    let peak = 0;
    stopBackgroundSession.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await gate;
      inFlight -= 1;
      return true;
    });
    const sessionManager = makeSessionManager();

    const reaping = reapTaskLeftovers(makeContext(sessionManager), projectPath, tasks, { caller: 'task_cleanup' });
    try {
      await vi.waitFor(() => expect(stopBackgroundSession.mock.calls.length).toBeGreaterThanOrEqual(2));
      // Intentional fixed wait: a third stop that must NOT start cannot be polled
      // for. Each stop begins only after real file reads, so this is the budget
      // an unbounded fan-out needs to get its other two in flight.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);
      expect(inFlight).toBe(2);
    } finally {
      releaseGate();
    }
    await reaping;

    expect(stopBackgroundSession).toHaveBeenCalledTimes(4);
    expect(peak).toBe(2);
    expect(inFlight).toBe(0);
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledTimes(1);
  });

  // The stops race one deadline, twice a single stop's own 10 s budget, so a
  // supervisor that never answers holds a bulk delete for 20 s, not for a
  // budget per record. At the deadline the queue is cleared, so a stop still
  // waiting for a slot never starts once the reap has gone ahead.
  it('goes ahead with the reap 20 s after stops that never answer, and starts no queued stop after it', async () => {
    const indexes = [1, 2, 3];
    for (const index of indexes) writeMovedRecordEvents(`record-bg-${index}`, conversationId(index));
    mockListForTaskNewestFirst.mockReturnValue(indexes.map((index) => recordOf(`record-bg-${index}`, conversationId(index))));
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    stopBackgroundSession.mockImplementation(async () => {
      callOrder.push('stopBackgroundSession');
      await gate;
      return true;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sessionManager = makeSessionManager();

    // Only the deadline's timer is faked. setImmediate and Date stay real, so the
    // file reads behind each stop run as they do in production, and `pause`
    // keeps the real timer for waiting on them.
    const realSetTimeout = globalThis.setTimeout;
    const pause = (milliseconds: number): Promise<void> => new Promise((resolve) => { realSetTimeout(resolve, milliseconds); });
    const untilTrue = async (condition: () => boolean): Promise<void> => {
      const giveUpAt = Date.now() + 2500;
      while (!condition() && Date.now() < giveUpAt) await pause(5);
    };

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const reaping = reapTaskLeftovers(makeContext(sessionManager), projectPath, [{ id: 'task-bg-1', worktree_path: null }], { caller: 'task_cleanup' });
      // Two slots, two stops in flight, the third record queued behind them.
      await untilTrue(() => stopBackgroundSession.mock.calls.length >= 2);
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(19_999);
      expect(sessionManager.reapTaskProcesses).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await untilTrue(() => sessionManager.reapTaskProcesses.mock.calls.length > 0);
      expect(sessionManager.reapTaskProcesses).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['stopBackgroundSession', 'stopBackgroundSession', 'reap']);

      // The stops that never answered finish late and free their slots. The
      // third stop must not take one. Intentional fixed wait: a stop that must
      // NOT start cannot be polled for, and each one begins only after real file
      // reads, so this is the budget a stop left in the queue would need.
      releaseGate();
      await pause(200);
      expect(stopBackgroundSession).toHaveBeenCalledTimes(2);
      await reaping;
    } finally {
      releaseGate();
      vi.useRealTimers();
    }
  });
});

describe('the distros a reap also runs in (real wslCliDistrosOf)', () => {
  const PROJECT_PATH = '/mock/project';
  const PROJECT_DB = { name: 'open-project-db' };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

  function fakePlatform(platform: NodeJS.Platform): void {
    Object.defineProperty(process, 'platform', { ...originalPlatform, value: platform });
  }

  /** A session record's `cli_target` column, as the repository hands it back. */
  function recordedTarget(distro: string, extra: Record<string, string> = {}): string {
    return JSON.stringify({ kind: 'wsl', distro, ...extra });
  }

  function makeReapContext(sessionManager: MockSessionManager): IpcContext {
    return {
      sessionManager,
      currentProjectId: null,
      // A different project from the one the reap is asked about, so a lookup
      // that read the ambient path would miss the project below.
      currentProjectPath: '/mock/ambient-project',
      projectRepo: {
        list: vi.fn(() => [
          { id: 'proj-other', path: '/mock/other-project' },
          { id: 'proj-wsl', path: PROJECT_PATH },
        ]),
      },
      ...reapSettings(),
    } as unknown as IpcContext;
  }

  function makeTasksStub(task: { id: string }): TaskRepository {
    return { getById: vi.fn(() => task), update: vi.fn() } as unknown as TaskRepository;
  }

  /** The `wslDistros` the last host reap was asked for. */
  function reapedDistros(sessionManager: MockSessionManager): string[] {
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledTimes(1);
    return (sessionManager.reapTaskProcesses.mock.calls[0] as unknown as [unknown, unknown, { wslDistros: string[] }])[2].wslDistros;
  }

  beforeEach(() => {
    fakePlatform('win32');
    // Only the open project's database answers; any other id has none open.
    mockGetOpenProjectDb.mockImplementation((projectId: string) => (projectId === 'proj-wsl' ? PROJECT_DB : null));
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
  });

  it('cleanupTaskSession reaps in the distro a session of the task ran its CLI in', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    const task = { id: 'task-wsl-1', session_id: null, worktree_path: null, branch_name: null };
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    await cleanupTaskSession(context, task, makeTasksStub(task), null, PROJECT_PATH);

    // The records are read through the project that owns the path, for this task.
    expect(mockListCliTargetsOfTasks).toHaveBeenCalledWith(['task-wsl-1']);
    expect(sessionManager.reapTaskProcesses).toHaveBeenCalledWith(
      PROJECT_PATH,
      [{ id: 'task-wsl-1', worktreePath: null }],
      { stop: true, onLateEntries: expect.any(Function), onIncomplete: expect.any(Function), wslDistros: ['Ubuntu'], caller: 'task_cleanup' },
    );
  });

  // A Command Terminal's reaper runs a reap that did not finish once more, since nothing else
  // reaps its tag (Sentry DESKTOP-71), so it is told once, whichever way the reap fell short.
  it('tells the caller once when the host reap did not finish or the reap threw, and never after a reap that did', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const task = { id: 'terminal-incomplete', worktree_path: null };
    mockListCliTargetsOfTasks.mockReturnValue([]);
    let incompleteCalls = 0;
    const onIncomplete = (): void => { incompleteCalls += 1; };

    const hostFellShort = makeSessionManager();
    hostFellShort.reapTaskProcesses.mockImplementationOnce(async (_projectPath: unknown, _tasks: unknown, options: { onIncomplete?: () => void }) => {
      options.onIncomplete?.();
      // A throw after the host's own signal still tells the caller once.
      throw new Error('after the signal');
    });
    await reapTaskLeftovers(makeReapContext(hostFellShort), PROJECT_PATH, [task], { caller: 'task_cleanup', onIncomplete });
    expect(incompleteCalls).toBe(1);

    const threw = makeSessionManager();
    threw.reapTaskProcesses.mockRejectedValueOnce(new Error('reap threw'));
    await reapTaskLeftovers(makeReapContext(threw), PROJECT_PATH, [task], { caller: 'task_cleanup', onIncomplete });
    expect(incompleteCalls).toBe(2);

    await reapTaskLeftovers(makeReapContext(makeSessionManager()), PROJECT_PATH, [task], { caller: 'task_cleanup', onIncomplete });
    expect(incompleteCalls).toBe(2);
    warn.mockRestore();
  });

  it('merges the distros the caller supplies with the ones the session records name, the caller\'s first', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    const task = { id: 'task-wsl-2', worktree_path: null, title: 'Fix login' };
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    await reapTaskLeftovers(context, PROJECT_PATH, [task], { caller: 'task_cleanup', wslDistros: ['Debian'] });

    expect(reapedDistros(sessionManager)).toEqual(['Debian', 'Ubuntu']);
  });

  it('keeps the distros the caller supplies when no session record names one', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-wsl-3', worktree_path: null }], { caller: 'task_cleanup', wslDistros: ['Debian'] });

    expect(reapedDistros(sessionManager)).toEqual(['Debian']);
  });

  it('names a distro once when several records of the task carry it, and skips a record that names none', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    mockListCliTargetsOfTasks.mockReturnValue([
      // One session recorded its homes, an older one did not: two rows, one distro.
      recordedTarget('Ubuntu', { homeLinux: '/home/dev' }),
      recordedTarget('Ubuntu'),
      'not json',
      recordedTarget('Debian'),
    ]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-wsl-4', worktree_path: null }], { caller: 'task_cleanup' });

    expect(reapedDistros(sessionManager)).toEqual(['Ubuntu', 'Debian']);
  });

  it('reads no record off Windows: a CLI path into a distro cannot exist there', async () => {
    fakePlatform('linux');
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-wsl-5', worktree_path: null }], { caller: 'task_cleanup' });

    expect(mockListCliTargetsOfTasks).not.toHaveBeenCalled();
    expect(reapedDistros(sessionManager)).toEqual([]);
  });

  it('reaps in no distro, and opens nothing, when no project has the path the reap is asked about', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    await reapTaskLeftovers(context, '/mock/unlisted-project', [{ id: 'task-wsl-6', worktree_path: null }], { caller: 'task_cleanup' });

    expect(mockGetOpenProjectDb).not.toHaveBeenCalled();
    expect(mockListCliTargetsOfTasks).not.toHaveBeenCalled();
    expect(reapedDistros(sessionManager)).toEqual([]);
  });

  it('reaps in no distro when the project\'s database is not open, rather than opening it', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    mockGetOpenProjectDb.mockReturnValue(null);
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-wsl-7', worktree_path: null }], { caller: 'task_cleanup' });

    expect(mockGetOpenProjectDb).toHaveBeenCalledWith('proj-wsl');
    expect(mockListCliTargetsOfTasks).not.toHaveBeenCalled();
    expect(reapedDistros(sessionManager)).toEqual([]);
  });

  it('still reaps, in the caller\'s distros, when the records cannot be read', async () => {
    const sessionManager = makeSessionManager();
    const context = makeReapContext(sessionManager);
    mockListCliTargetsOfTasks.mockImplementation(() => { throw new Error('database is locked'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await reapTaskLeftovers(context, PROJECT_PATH, [{ id: 'task-wsl-8', worktree_path: null }], { caller: 'task_cleanup', wslDistros: ['Debian'] });

    expect(reapedDistros(sessionManager)).toEqual(['Debian']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read the distros'), expect.any(Error));
    warn.mockRestore();
  });

  it('hands the startup sweep the distros the swept tasks ran a CLI in, read against the project it sweeps', () => {
    const context = makeReapContext(makeSessionManager());
    mockListCliTargetsOfTasks.mockReturnValue([recordedTarget('Ubuntu')]);

    // The sweep names its own project; the context's ambient one is another.
    const distros = leftoverSweepOptions(context, PROJECT_PATH).wslDistrosOf?.(['archived-1', 'todo-1']);

    expect(mockListCliTargetsOfTasks).toHaveBeenCalledWith(['archived-1', 'todo-1']);
    expect(distros).toEqual(['Ubuntu']);
  });
});

// ---------------------------------------------------------------------------
// Section 2: handleTaskMove's Done branch, and the auto_spawn=false negative
// (src/main/ipc/handlers/task-move.ts, real implementation; the reap helper is
// mocked at the barrel per the comment above the mock declaration).
// ---------------------------------------------------------------------------

const SOURCE_LANE_ID = 'lane-doing';
const DONE_LANE_ID = 'lane-done';
const PARKED_LANE_ID = 'lane-parked';

interface MockContext {
  currentProjectId: string;
  currentProjectPath: string;
  boardEvents: { emitBoardChanged: ReturnType<typeof vi.fn> };
  mainWindow: { isDestroyed: ReturnType<typeof vi.fn>; webContents: { send: ReturnType<typeof vi.fn> } };
  sessionManager: MockSessionManager;
  configManager: { getEffectiveConfig: ReturnType<typeof vi.fn> };
  boardConfigManager: { getDefaultBaseBranch: ReturnType<typeof vi.fn> };
  terminalSubmitScheduler: { cancel: ReturnType<typeof vi.fn>; scheduleKeystrokes: ReturnType<typeof vi.fn> };
  projectRepo: { getById: ReturnType<typeof vi.fn> };
}

function makeTaskMoveContext(
  taskRepo: { getById: ReturnType<typeof vi.fn>; move: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; archive: ReturnType<typeof vi.fn> },
  swimlaneRepo: { getById: ReturnType<typeof vi.fn> },
): MockContext {
  const context: MockContext = {
    currentProjectId: 'proj-test',
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager: makeSessionManager(),
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-test', name: 'Test Project', default_agent: 'claude' })) },
  };

  mockGetProjectRepos.mockReturnValue({
    tasks: taskRepo,
    swimlanes: swimlaneRepo,
    actions: { getTransitionsFor: vi.fn(() => []) },
    attachments: { getPathsForTask: vi.fn(() => []), deleteByTaskId: vi.fn() },
  });

  return context;
}

function makeTaskRepo(task: Task) {
  return {
    getById: vi.fn(() => ({ ...task })),
    move: vi.fn(),
    update: vi.fn(),
    archive: vi.fn(),
    // Not used by anything this file asserts, but both paths under test clear
    // the skip reason on their way through, so the stub has to answer it.
    setWorktreeSkipReason: vi.fn(),
  };
}

function makeSwimlaneRepo(lanes: Swimlane[]) {
  const laneMap = new Map(lanes.map((lane) => [lane.id, lane]));
  return { listAll: vi.fn(() => lanes), getById: vi.fn((id: string) => laneMap.get(id) ?? null) };
}

describe('handleTaskMove Done branch: suspend -> close windows -> reap -> deleteTaskWorktree', () => {
  it('closes the windows and reaps the task after suspending its session and before deleting the worktree', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-1',
      swimlane_id: SOURCE_LANE_ID,
      session_id: 'pty-active-done',
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-1',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    // The close follows the suspend: a Browser pop-out closing while the
    // session still ran would be handed off to a lane. No artifact removal:
    // When moved to Done defaults to Keep.
    expect(callOrder).toEqual(['suspend', 'closeWindows', 'reap', 'deleteWorktree']);
    expect(mockRemoveTaskArtifactsOnDone).not.toHaveBeenCalled();
    expect(mockCloseTaskWindows).toHaveBeenCalledWith('proj-test', 'task-done-1');
    // The move's signal goes with it, so a second move of the task cancels the
    // project's Stop script rather than waiting out its bound in the task lock.
    expect(mockReapTaskLeftovers).toHaveBeenCalledWith(context, '/mock/project', [expect.objectContaining({ id: 'task-done-1', worktree_path: '/mock/project/.kangentic/worktrees/task-done-1' })], { signal: expect.any(AbortSignal), caller: 'done_move' });
  });

  it('ends the task\'s shell pane before the reap, which a live shell would shield from it (#1302)', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-shell',
      swimlane_id: SOURCE_LANE_ID,
      session_id: 'pty-active-done-shell',
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-shell',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);
    context.sessionManager.listShellPanesOfTask.mockReturnValue([{ id: 'shell-of-task-done' }]);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    expect(context.sessionManager.listShellPanesOfTask).toHaveBeenCalledWith('task-done-shell');
    expect(context.sessionManager.endShellPane).toHaveBeenCalledWith('shell-of-task-done');
    expect(callOrder).toEqual(['suspend', 'closeWindows', 'endShellPane', 'reap', 'deleteWorktree']);
  });

  // A Designer still in its turn would open its hidden page again after the windows closed (#1517).
  it('ends the task\'s Design agent after the suspend and before it closes the windows and reaps', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-designer',
      swimlane_id: SOURCE_LANE_ID,
      session_id: 'pty-active-done-designer',
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-designer',
    });
    const context = makeTaskMoveContext(makeTaskRepo(task), makeSwimlaneRepo([sourceLane, doneLane]));

    await handleTaskMove(context as never, { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 }, 'renderer');

    expect(mockEndDesignAgentFor).toHaveBeenCalledWith(context, 'proj-test', 'task-done-designer');
    const [suspended] = context.sessionManager.suspend.mock.invocationCallOrder;
    const [designerEnded] = mockEndDesignAgentFor.mock.invocationCallOrder;
    const [windowsClosed] = mockCloseTaskWindows.mock.invocationCallOrder;
    const [reaped] = mockReapTaskLeftovers.mock.invocationCallOrder;
    expect(suspended).toBeLessThan(designerEnded);
    expect(designerEnded).toBeLessThan(windowsClosed);
    expect(windowsClosed).toBeLessThan(reaped);
  });

  it('removes the task\'s artifacts after the reap only when When moved to Done says Delete', async () => {
    for (const onDone of ['delete', 'keep'] as const) {
      callOrder.length = 0;
      mockRemoveTaskArtifactsOnDone.mockClear();
      const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
      const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
      const task = makeTask({
        id: `task-done-artifacts-${onDone}`,
        swimlane_id: SOURCE_LANE_ID,
        session_id: `pty-active-artifacts-${onDone}`,
        worktree_path: `/mock/project/.kangentic/worktrees/task-done-artifacts-${onDone}`,
      });
      const taskRepo = makeTaskRepo(task);
      const context = makeTaskMoveContext(taskRepo, makeSwimlaneRepo([sourceLane, doneLane]));
      context.configManager.getEffectiveConfig.mockReturnValue({ git: { defaultBaseBranch: 'main' }, artifacts: { onDone } });

      await handleTaskMove(context as never, { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 }, 'renderer');

      if (onDone === 'delete') {
        expect(callOrder).toEqual(['suspend', 'closeWindows', 'reap', 'deleteWorktree', 'removeArtifacts']);
        expect(mockRemoveTaskArtifactsOnDone).toHaveBeenCalledWith('proj-test', '/mock/project', taskRepo, task.id);
      } else {
        expect(mockRemoveTaskArtifactsOnDone).not.toHaveBeenCalled();
      }
    }
  });

  it('closes the windows and reaps on Done even when the session ended before the move (a Code Review entry suspended it)', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-2',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-2',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    expect(callOrder).toEqual(['closeWindows', 'reap', 'deleteWorktree']);
    expect(mockCloseTaskWindows).toHaveBeenCalledWith('proj-test', 'task-done-2');
    expect(mockReapTaskLeftovers).toHaveBeenCalledWith(context, '/mock/project', [expect.objectContaining({ id: 'task-done-2', worktree_path: '/mock/project/.kangentic/worktrees/task-done-2' })], { signal: expect.any(AbortSignal), caller: 'done_move' });
  });

  it('closes the windows against the explicit project the caller passed, not the ambient one', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-explicit',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-explicit',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    // The ambient project is 'proj-test'. A renderer move stamps the project the
    // drop happened in, which the user may have left by the time the move runs.
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
      'proj-explicit',
    );

    expect(mockCloseTaskWindows).toHaveBeenCalledTimes(1);
    expect(mockCloseTaskWindows).toHaveBeenCalledWith('proj-explicit', 'task-done-explicit');
    expect(mockCloseTaskWindows).not.toHaveBeenCalledWith('proj-test', 'task-done-explicit');
  });

  it('schedules the delayed removal retry when the worktree removal failed, right after it and for that task', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-3',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-3',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);
    // A holder still closing files in the directory: the removal reports failure.
    mockDeleteTaskWorktree.mockImplementationOnce(async () => {
      callOrder.push('deleteWorktree');
      return false;
    });

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    expect(callOrder).toEqual(['closeWindows', 'reap', 'deleteWorktree', 'scheduleRetry']);
    expect(mockScheduleDoneWorktreeRemovalRetry).toHaveBeenCalledTimes(1);
    expect(mockScheduleDoneWorktreeRemovalRetry).toHaveBeenCalledWith(context, '/mock/project', 'task-done-3', undefined, { reapLeftRunning: false });
  });

  // Sentry DESKTOP-3P: a process the reap kept in the worktree holds it, and the
  // removal's failure was reported as a defect. The Done move hands the reap's
  // verdict to the removal and to its delayed retry.
  it.each([
    ['kept a process in the worktree', true],
    ['left nothing in the worktree', false],
  ])('tells the worktree removal and its retry whether the reap %s', async (_label, leftRunning) => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-kept',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-kept',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);
    mockReapTaskLeftovers.mockImplementationOnce(async () => {
      callOrder.push('reap');
      return { tasksLeftRunningInWorktree: new Set(leftRunning ? ['task-done-kept'] : []) };
    });
    mockDeleteTaskWorktree.mockImplementationOnce(async () => {
      callOrder.push('deleteWorktree');
      return false;
    });

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    expect(mockDeleteTaskWorktree).toHaveBeenCalledWith(
      context,
      expect.objectContaining({ id: 'task-done-kept' }),
      taskRepo,
      '/mock/project',
      { caller: 'done_fallback', reapLeftRunning: leftRunning },
    );
    expect(mockScheduleDoneWorktreeRemovalRetry).toHaveBeenCalledWith(context, '/mock/project', 'task-done-kept', undefined, { reapLeftRunning: leftRunning });
  });

  it('schedules no removal retry when the worktree was removed', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({
      id: 'task-done-4',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-done-4',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    // The removal ran and succeeded (the mock's default answer), so there is nothing to retry.
    expect(mockDeleteTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockScheduleDoneWorktreeRemovalRetry).not.toHaveBeenCalled();
  });
});

describe('handleTaskMove: auto_spawn=false negative (Priority 2.5)', () => {
  it('suspends the session but does NOT reap or close its windows - the task is parked, and its dev server keeps running', async () => {
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: null });
    const parkedLane = makeSwimlane(PARKED_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({
      id: 'task-parked-1',
      swimlane_id: SOURCE_LANE_ID,
      session_id: 'pty-active-parked',
      worktree_path: '/mock/project/.kangentic/worktrees/task-parked-1',
    });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, parkedLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: PARKED_LANE_ID, targetPosition: 0 },
      'renderer',
    );

    // The path actually ran (suspend fired for the live session)...
    expect(callOrder).toContain('suspend');
    // ...but never reaped. A future accidental wiring of the reap into this
    // branch would turn this red.
    expect(mockReapTaskLeftovers).not.toHaveBeenCalled();
    expect(mockDeleteTaskWorktree).not.toHaveBeenCalled();
    // A parked task keeps its pop-outs: the user may still be testing in them.
    expect(mockCloseTaskWindows).not.toHaveBeenCalled();
  });
});

// #929. A move starts no paused agent: only the user's Resume does. The
// destination's enter rows still run, with the agent paused, so a row that
// needs no agent runs and one that needs the agent waits for a Resume there.
// The same shape as Priority 2.5: no worktree work and no spawn. The one
// exception is the owner's move of an idle-paused task, which starts it.
describe('handleTaskMove: a task whose agent is paused (Priority 4)', () => {
  const REVIEW_LANE_ID = 'lane-review';
  const HELD_PAUSE_RECORD = { id: 'rec-paused', status: 'suspended', suspended_by: 'user' };
  let executeTransition: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Each trigger the engine runs and each label clear lands in `callOrder`,
    // so a test can tell WHICH clear fired: the exit group's own `finally` also
    // clears the label on this path, so a bare "was cleared" cannot.
    executeTransition = vi.fn(async (_task: unknown, _lane: unknown, trigger: string) => {
      callOrder.push(`transition:${trigger}`);
      return { outcomes: [], failures: [], startedAgent: false };
    });
    mockCreateTransitionEngine.mockImplementation(() => ({ executeTransition }));
    vi.mocked(clearSpawnProgress).mockImplementation(() => { callOrder.push('clearSpawnProgress'); });
  });

  afterEach(() => {
    mockCreateTransitionEngine.mockImplementation(() => ({}));
    vi.mocked(clearSpawnProgress).mockImplementation(() => {});
  });

  interface PausedMoveScenario {
    /** The column the task leaves. Defaults to an ordinary column. */
    sourceLane?: Swimlane;
    taskOverrides?: Partial<Task>;
    destinationOverrides?: Partial<Swimlane>;
    /** Who moved it. Defaults to the phone, a person. */
    origin?: Parameters<typeof handleTaskMove>[2];
    moveOptions?: Parameters<typeof handleTaskMove>[5];
  }

  async function movePausedTask(record: unknown, scenario: PausedMoveScenario = {}) {
    latestSession.record = record;
    const sourceLane = scenario.sourceLane ?? makeSwimlane(SOURCE_LANE_ID, { role: null });
    const reviewLane = makeSwimlane(REVIEW_LANE_ID, { role: null, auto_spawn: true, ...scenario.destinationOverrides });
    const task = makeTask({
      id: 'task-paused-1',
      swimlane_id: sourceLane.id,
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-paused-1',
      ...scenario.taskOverrides,
    });
    // The move lands the row in its destination, as the database does, so
    // Phase 3's re-check finds the task there and reaches `spawnAgent`.
    const taskRepo = {
      ...makeTaskRepo(task),
      move: vi.fn((moveInput: { targetSwimlaneId: string }) => { task.swimlane_id = moveInput.targetSwimlaneId; }),
      clearArchived: vi.fn(),
    };
    const context = makeTaskMoveContext(taskRepo, makeSwimlaneRepo([sourceLane, reviewLane]));

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: REVIEW_LANE_ID, targetPosition: 0 },
      scenario.origin ?? 'mobile',
      undefined,
      undefined,
      scenario.moveOptions,
    );
    return { task, reviewLane, taskRepo, context };
  }

  const IDLE_PAUSE_RECORD = { id: 'rec-idle', status: 'suspended', suspended_by: 'auto' };

  /** The move held the pause: no worktree, no spawn, the enter rows run with the agent paused. */
  function expectHeld(task: Task, reviewLane: Swimlane): void {
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockEnsureTaskWorktree).not.toHaveBeenCalled();
    expect(executeTransition).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
      reviewLane,
      'enter',
      expect.objectContaining({ agentPaused: true }),
    );
  }

  /** The move ended the idle pause: the spawn plan ran and `spawnAgent` was told to lift it. */
  function expectStarted(task: Task): void {
    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ id: task.id }),
      liftsIdlePause: true,
    }));
    expect(executeTransition).not.toHaveBeenCalledWith(
      expect.anything(), expect.anything(), 'enter', expect.objectContaining({ agentPaused: true }),
    );
  }

  it.each([['user'], ['low_memory']])('starts no agent for a %s pause and runs the enter rows with the agent paused', async (suspendedBy) => {
    const { task, reviewLane } = await movePausedTask({ id: 'rec-paused', status: 'suspended', suspended_by: suspendedBy });

    expectHeld(task, reviewLane);
  });

  it.each([['mobile'], ['renderer']] as const)('starts the agent of an idle-paused task a person moved (%s)', async (origin) => {
    const { task } = await movePausedTask(IDLE_PAUSE_RECORD, { origin });

    expectStarted(task);
  });

  // A Command Terminal's move reaches the move with this same answer, already
  // true (#1150); `mcp-project-context.test.ts` pins that hand-off.
  it('starts the agent of an idle-paused task an agent moved at the owner\'s request', async () => {
    const { task } = await movePausedTask(IDLE_PAUSE_RECORD, {
      origin: 'agent',
      moveOptions: { ownerRequested: Promise.resolve(true) },
    });

    expectStarted(task);
  });

  it('keeps the idle pause for an agent\'s move in a turn the board started', async () => {
    const { task, reviewLane } = await movePausedTask(IDLE_PAUSE_RECORD, {
      origin: 'agent',
      moveOptions: { ownerRequested: Promise.resolve(false) },
    });

    expectHeld(task, reviewLane);
  });

  it.each([['automation'], ['auto-move'], ['workflow']] as const)('keeps the idle pause for a move the board made (%s)', async (origin) => {
    const { task, reviewLane } = await movePausedTask(IDLE_PAUSE_RECORD, { origin });

    expectHeld(task, reviewLane);
  });

  it('keeps the idle pause of a task whose last start never reached an agent', async () => {
    const { task, reviewLane } = await movePausedTask({ ...IDLE_PAUSE_RECORD, launch_failed_at: '2026-11-19T00:00:00.000Z' });

    expectHeld(task, reviewLane);
  });

  it('keeps the idle pause of a card in a paused workflow, even for a person\'s move', async () => {
    workflowHome.pausedWorkflow = true;
    try {
      const { task, reviewLane } = await movePausedTask(IDLE_PAUSE_RECORD, {
        taskOverrides: { workflow_id: 'workflow-1' } as Partial<Task>,
      });

      expectHeld(task, reviewLane);
    } finally {
      workflowHome.pausedWorkflow = false;
    }
  });

  it('keeps the idle pause of a card a workflow recovery owns, even for a person\'s move', async () => {
    workflowRecovery.underRecovery = true;
    try {
      const { task, reviewLane } = await movePausedTask(IDLE_PAUSE_RECORD);

      expectHeld(task, reviewLane);
    } finally {
      workflowRecovery.underRecovery = false;
    }
  });

  it('never lifts an idle pause on a recovery move out of Done', async () => {
    // A move out of Done is a recovery move (`suppressAutoCommand`), so the
    // pause does not hold it and the owner's lift is not asked for.
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const { task } = await movePausedTask(IDLE_PAUSE_RECORD, {
      sourceLane: doneLane,
      taskOverrides: { worktree_path: null, archived_at: '2025-01-02T00:00:00.000Z' },
    });

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ id: task.id }),
      suppressAutoCommand: true,
    }));
    expect(mockSpawnAgent).not.toHaveBeenCalledWith(expect.objectContaining({ liftsIdlePause: true }));
  });

  it('takes the spawn path as before when the last suspend holds nothing (a system suspend)', async () => {
    const { task } = await movePausedTask({ id: 'rec-moved', status: 'suspended', suspended_by: 'system' });

    // Phase 2's worktree work is the spawn plan's: the paused branch returns
    // before it. The row lands in the new column, so Phase 3 reaches `spawnAgent`.
    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining({ id: task.id }) }));
    expect(executeTransition).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'enter', expect.anything());
  });

  it('retires the spawn-progress label and arms the enter group with nothing delivered', async () => {
    const { task, reviewLane, context } = await movePausedTask(HELD_PAUSE_RECORD);

    expect(executeTransition).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
      reviewLane,
      'enter',
      // The branch injected no column message, so no row counts as delivered.
      expect.objectContaining({ agentPaused: true, alreadyDelivered: undefined }),
    );
    expect(clearSpawnProgress).toHaveBeenCalledWith(context.mainWindow, task.id);
    // Two clears sit between the exit group and the enter group: the exit
    // group's own `finally`, then this branch's. Dropping the branch's leaves
    // the label an earlier step set to strand until its 120s TTL, since this
    // move never reaches Phase 3's clear.
    const exitIndex = callOrder.indexOf('transition:exit');
    const enterIndex = callOrder.indexOf('transition:enter');
    expect(exitIndex).toBeGreaterThan(-1);
    expect(enterIndex).toBeGreaterThan(exitIndex);
    expect(callOrder.slice(exitIndex + 1, enterIndex)).toEqual(['clearSpawnProgress', 'clearSpawnProgress']);
  });

  // The Resume of a held pause starts THIS column's agent, so the overrides
  // that were picked for the task's old agent must not carry across to it. The
  // clear runs before the held-pause branch returns, or a task paused through
  // an agent change would keep the old agent's model name for that Resume.
  it.each([
    ['model_override', { model_override: 'claude-sonnet-4-6' }],
    ['effort_override', { effort_override: 'high' }],
  ])('clears the %s of a held-pause task moved to a column with another agent, and still starts no agent', async (_overrideField, taskOverrides) => {
    // The project default is claude and the task has no agent of its own, so it
    // is a Claude task moving into a Codex column.
    const { task, reviewLane, taskRepo } = await movePausedTask(HELD_PAUSE_RECORD, {
      taskOverrides,
      destinationOverrides: { agent_override: 'codex' },
    });

    expect(taskRepo.update).toHaveBeenCalledWith({ id: task.id, model_override: null, effort_override: null });
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(mockEnsureTaskWorktree).not.toHaveBeenCalled();
    expect(executeTransition).toHaveBeenCalledWith(
      expect.objectContaining({ id: task.id }),
      reviewLane,
      'enter',
      expect.objectContaining({ agentPaused: true }),
    );
  });

  it('keeps the overrides of a held-pause task moved to a column with the same agent', async () => {
    const { taskRepo } = await movePausedTask(HELD_PAUSE_RECORD, {
      taskOverrides: { model_override: 'claude-sonnet-4-6' },
      destinationOverrides: { agent_override: 'claude' },
    });

    expect(taskRepo.update).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('restores a held-pause task moved out of Done: the worktree is made and the agent spawn is asked, not held', async () => {
    // Done removed the worktree and archived the task. This is the recovery
    // move, so the plan runs, as an unarchive does: `spawnAgent` is handed
    // `suppressAutoCommand` and starts nothing for a paused agent by itself
    // (its own held-pause check, not this branch's).
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const { task } = await movePausedTask(HELD_PAUSE_RECORD, {
      sourceLane: doneLane,
      taskOverrides: { worktree_path: null, archived_at: '2025-01-02T00:00:00.000Z' },
    });

    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledWith(expect.objectContaining({
      task: expect.objectContaining({ id: task.id }),
      suppressAutoCommand: true,
    }));
    // Phase 1 does not arm a paused enter group here: the entry goes to
    // `spawnAgent` with the plan instead.
    expect(executeTransition).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'enter',
      expect.objectContaining({ agentPaused: true }),
    );
  });
});

describe('handleTaskMove: a reorder within Done closes nothing', () => {
  it('leaves the windows alone when the task stays in its column', async () => {
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({ id: 'task-done-reorder', swimlane_id: DONE_LANE_ID, archived_at: '2025-01-02T00:00:00.000Z' });
    const taskRepo = makeTaskRepo(task);
    const swimlaneRepo = makeSwimlaneRepo([doneLane]);
    const context = makeTaskMoveContext(taskRepo, swimlaneRepo);

    await handleTaskMove(
      context as never,
      { taskId: task.id, targetSwimlaneId: DONE_LANE_ID, targetPosition: 1 },
      'renderer',
    );

    expect(taskRepo.move).toHaveBeenCalled();
    expect(mockCloseTaskWindows).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Section 3: the Stop / Pause negative, proven by static source scan.
//
// The task detail header's Pause/Resume toggle calls SESSION_SUSPEND (parks the
// session, keeps the task and worktree); SESSION_KILL is reachable from the two
// task-delete flows, whose cleanup reaps through cleanupTaskSession, never
// from the handler itself. Extraction is bounded by the NEXT
// `ipcMain.handle(` registration, and each extraction asserts an anchor unique
// to that handler's body, so a mis-extraction fails loudly instead of passing
// the "does not contain" check on an empty slice.
// ---------------------------------------------------------------------------

function extractHandlerBody(source: string, channelConstant: string): string {
  const marker = `ipcMain.handle(IPC.${channelConstant},`;
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const nextHandlerStart = source.indexOf('ipcMain.handle(', start + marker.length);
  return nextHandlerStart === -1 ? source.slice(start) : source.slice(start, nextHandlerStart);
}

describe('Stop and Pause never reap (SESSION_KILL and SESSION_SUSPEND)', () => {
  let sessionsSource: string;

  beforeEach(() => {
    const sessionsPath = path.join(__dirname, '../../src/main/ipc/handlers/sessions.ts');
    sessionsSource = fs.readFileSync(sessionsPath, 'utf8');
  });

  it('SESSION_KILL never references reapTaskLeftovers / reapTaskProcesses', () => {
    const handlerRegion = extractHandlerBody(sessionsSource, 'SESSION_KILL');
    expect(handlerRegion).toContain('getSessionTaskId');
    expect(handlerRegion).not.toMatch(/reapTaskLeftovers|reapTaskProcesses|startParkedStop/);
  });

  it('SESSION_SUSPEND (the Pause toggle) never references reapTaskLeftovers / reapTaskProcesses', () => {
    // The handler delegates to `pauseTaskSession` (session-pause.ts), checked below.
    const handlerRegion = extractHandlerBody(sessionsSource, 'SESSION_SUSPEND');
    expect(handlerRegion).toContain('pauseTaskSession');
    expect(handlerRegion).not.toMatch(/reapTaskLeftovers|reapTaskProcesses|startParkedStop/);
  });

  it('only the idle timeout starts a Stop script', () => {
    // Beside its one caller in the idle continuation, sessions.ts names it in
    // its import alone, so no other handler in the file can start one.
    expect(sessionsSource.match(/startParkedStop\(/g)).toHaveLength(1);
    const idleRegion = sessionsSource.slice(sessionsSource.indexOf("on('idle-timeout'"));
    expect(idleRegion.slice(0, idleRegion.indexOf('startParkedStop('))).toContain("suspendedBy: 'auto'");

    // The move that parks a task in an auto_spawn=false column names it nowhere.
    const moveSource = fs.readFileSync(path.join(__dirname, '../../src/main/ipc/handlers/task-move.ts'), 'utf8');
    expect(moveSource).not.toContain('startParkedStop');
  });

  it("pauseTaskSession (the desktop Pause's, the phone's pause-session's and Pause workflow's shared path) never references reapTaskLeftovers / reapTaskProcesses", () => {
    const pauseSource = fs.readFileSync(path.join(__dirname, '../../src/main/ipc/handlers/session-pause.ts'), 'utf8');
    expect(pauseSource).toContain('applySuspendDbWrites');
    expect(pauseSource).not.toMatch(/reapTaskLeftovers|reapTaskProcesses|startParkedStop/);

    // The phone's handler adds nothing to the shared path, a reap included.
    const phoneSource = fs.readFileSync(path.join(__dirname, '../../src/main/mobile-bridge/handlers/pause-session.ts'), 'utf8');
    expect(phoneSource).toContain('pauseTaskSession');
    expect(phoneSource).not.toMatch(/reapTaskLeftovers|reapTaskProcesses|startParkedStop/);

    // Pause workflow pauses each task through the same path, and reaps nothing either.
    const workflowSource = fs.readFileSync(path.join(__dirname, '../../src/main/workflows/workflow-service.ts'), 'utf8');
    expect(workflowSource).toContain("import { pauseTaskSession } from '../ipc/handlers/session-pause';");
    const pauseWorkflow = workflowSource.slice(workflowSource.indexOf('export async function pauseWorkflow('));
    expect(pauseWorkflow.slice(0, pauseWorkflow.indexOf('\nexport '))).not.toMatch(/reapTaskLeftovers|reapTaskProcesses/);
  });
});

// ---------------------------------------------------------------------------
// Section 4: PROJECT_DELETE reaps between the session exits and the worktree
// removal (line-order scan of cleanupProject in handlers/projects.ts).
// ---------------------------------------------------------------------------

describe('PROJECT_DELETE reaps every task, archived ones included', () => {
  it('reaps after the sessions are removed and their in-flight spawns are cancelled and awaited, and before any worktree is detached', () => {
    const projectsSource = fs.readFileSync(path.join(__dirname, '../../src/main/ipc/handlers/projects.ts'), 'utf8');
    const bodyStart = projectsSource.indexOf('export async function cleanupProject(');
    expect(bodyStart).toBeGreaterThan(-1);
    const body = projectsSource.slice(bodyStart);
    const exitsAwaited = body.indexOf('await Promise.all(sessionExits)');
    // removeByTaskId cancels a spawn still in flight (no session_id names it
    // yet) and waits for it, so no PTY starts in a worktree about to be reaped.
    const spawnsCancelled = body.indexOf('context.sessionManager.removeByTaskId(');
    const reap = body.indexOf('await reapTaskLeftovers(');
    const worktreeRemoval = body.indexOf('worktreeManager.removeWorktree(');
    expect(exitsAwaited).toBeGreaterThan(-1);
    expect(spawnsCancelled).toBeGreaterThan(exitsAwaited);
    expect(reap).toBeGreaterThan(spawnsCancelled);
    expect(worktreeRemoval).toBeGreaterThan(reap);
    // The cancel is awaited, not fired and forgotten, before the reap starts.
    expect(body.slice(exitsAwaited, reap)).toContain('await Promise.all(allTasks.map((task) => context.sessionManager.removeByTaskId(task.id)))');
    // Archived tasks are reaped too, against the project being deleted: only
    // processes working inside it are killed.
    const reapRegion = body.slice(exitsAwaited, worktreeRemoval);
    expect(reapRegion).toContain("await reapTaskLeftovers(context, projectPath, [...allTasks, ...archivedTasks], { caller: 'project_delete' })");
  });

  it("closes every task's windows once no session is left, and before the reap", () => {
    const projectsSource = fs.readFileSync(path.join(__dirname, '../../src/main/ipc/handlers/projects.ts'), 'utf8');
    const bodyStart = projectsSource.indexOf('export async function cleanupProject(');
    expect(bodyStart).toBeGreaterThan(-1);
    const body = projectsSource.slice(bodyStart);
    const spawnsCancelled = body.indexOf('await Promise.all(allTasks.map((task) => context.sessionManager.removeByTaskId(task.id)))');
    const windowsClosed = body.indexOf('closeTaskWindows(projectId, task.id)');
    const reap = body.indexOf('await reapTaskLeftovers(');
    expect(spawnsCancelled).toBeGreaterThan(-1);
    // After the sessions: a Browser pop-out closing never hands off to a lane.
    expect(windowsClosed).toBeGreaterThan(spawnsCancelled);
    expect(reap).toBeGreaterThan(windowsClosed);
  });

  // A new worktree's setup script runs after the per-project git queue, and a
  // removal INSIDE the queue refuses a path a creation still holds. So the
  // delete waits for that creation first, outside the queue, and only then
  // takes the queue to detach the worktree. Dropping the call leaves the
  // worktree behind for a creation still running; dropping the await, or
  // moving the call inside `withLock`, brings the refusal back.
  it('waits for a creation still setting a worktree up after the reap, outside the git queue, before it detaches that worktree', () => {
    const projectsSource = fs.readFileSync(path.join(__dirname, '../../src/main/ipc/handlers/projects.ts'), 'utf8');
    const bodyStart = projectsSource.indexOf('export async function cleanupProject(');
    expect(bodyStart).toBeGreaterThan(-1);
    const fromBody = projectsSource.slice(bodyStart);
    // Bound the scan to cleanupProject itself: the next top-level export ends it.
    const nextExport = fromBody.indexOf('\nexport ', 1);
    const body = nextExport === -1 ? fromBody : fromBody.slice(0, nextExport);

    const reap = body.indexOf('await reapTaskLeftovers(');
    const creationWait = body.indexOf("await prepareWorktreeForRemoval(task.worktree_path, 'thorough')");
    const queuedRemoval = body.indexOf('worktreeManager.withLock(');
    const worktreeRemoval = body.indexOf('worktreeManager.removeWorktree(');
    expect(reap).toBeGreaterThan(-1);
    expect(creationWait).toBeGreaterThan(-1);
    expect(queuedRemoval).toBeGreaterThan(-1);
    expect(worktreeRemoval).toBeGreaterThan(-1);

    expect(creationWait).toBeGreaterThan(reap);
    // Outside the queue: the wait comes before the lock is taken, not inside it.
    expect(queuedRemoval).toBeGreaterThan(creationWait);
    expect(worktreeRemoval).toBeGreaterThan(queuedRemoval);
  });
});
